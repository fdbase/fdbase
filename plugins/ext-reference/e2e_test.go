package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type mockHostPeer struct {
	writeFn func(wireFrame) error
	closeFn func() error
	regCh   chan wireRegisterParams
	respMu  sync.Mutex
	respMap map[uint64]chan wireFrame
}

func (m *mockHostPeer) call(t *testing.T, id uint64, method string, params any) wireFrame {
	t.Helper()
	var raw json.RawMessage
	if params != nil {
		b, err := json.Marshal(params)
		if err != nil {
			t.Fatalf("marshal %s: %v", method, err)
		}
		raw = b
	}
	ch := make(chan wireFrame, 1)
	m.respMu.Lock()
	m.respMap[id] = ch
	m.respMu.Unlock()

	if err := m.writeFn(wireFrame{JSONRPC: wireJSONRPCVersion, ID: id, Method: method, Params: raw}); err != nil {
		t.Fatalf("write %s: %v", method, err)
	}
	select {
	case resp := <-ch:
		return resp
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for response to %s", method)
		return wireFrame{}
	}
}

func (m *mockHostPeer) handleIncoming(f wireFrame) {
	if f.Method == "" && f.ID != 0 {
		m.respMu.Lock()
		ch := m.respMap[f.ID]
		delete(m.respMap, f.ID)
		m.respMu.Unlock()
		if ch != nil {
			ch <- f
		}
		return
	}
	switch f.Method {
	case methodPluginRegister:
		var rp wireRegisterParams
		_ = json.Unmarshal(f.Params, &rp)
		m.regCh <- rp
		_ = m.writeFn(wireFrame{JSONRPC: wireJSONRPCVersion, ID: f.ID, Result: json.RawMessage(`{"accepted":true,"plugin_slug":"ext-reference","protocol_version":"fdbase.wire/v2"}`)})
	case methodPluginHealth:
		_ = m.writeFn(wireFrame{JSONRPC: wireJSONRPCVersion, ID: f.ID, Result: json.RawMessage(`{"ok":true}`)})
	}
}

func runReferencePluginContractSuite(t *testing.T, transport string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	host := &mockHostPeer{
		regCh:   make(chan wireRegisterParams, 1),
		respMap: make(map[uint64]chan wireFrame),
	}

	var cfg Config
	if transport == string(extsdk.TransportUnixSocket) {
		dir, err := os.MkdirTemp("/tmp", "fdbref-")
		if err != nil {
			t.Fatalf("mkdirtemp: %v", err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(dir) })
		sock := filepath.Join(dir, "ref.sock")
		ln, err := net.Listen("unix", sock)
		if err != nil {
			t.Fatalf("listen unix: %v", err)
		}
		t.Cleanup(func() { _ = ln.Close() })

		go func() {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			defer func() { _ = conn.Close() }()
			rd := bufio.NewReader(conn)
			wr := bufio.NewWriter(conn)
			var wmu sync.Mutex
			host.writeFn = func(f wireFrame) error {
				raw, _ := json.Marshal(f)
				wmu.Lock()
				defer wmu.Unlock()
				var hdr [4]byte
				binary.BigEndian.PutUint32(hdr[:], uint32(len(raw)))
				if _, err := wr.Write(hdr[:]); err != nil {
					return err
				}
				if _, err := wr.Write(raw); err != nil {
					return err
				}
				return wr.Flush()
			}
			host.closeFn = conn.Close
			for {
				var hdr [4]byte
				if _, err := io.ReadFull(rd, hdr[:]); err != nil {
					return
				}
				buf := make([]byte, binary.BigEndian.Uint32(hdr[:]))
				if _, err := io.ReadFull(rd, buf); err != nil {
					return
				}
				var f wireFrame
				if json.Unmarshal(buf, &f) == nil {
					host.handleIncoming(f)
				}
			}
		}()

		cfg = Config{
			Slug:              "ext-reference",
			Transport:         string(extsdk.TransportUnixSocket),
			SocketPath:        sock,
			HeartbeatInterval: 100 * time.Millisecond,
		}
	} else if transport == string(extsdk.TransportStreamableHTTP) {
		outCh := make(chan []byte, 64)
		sessClosed := make(chan struct{})
		var closeOnce sync.Once
		closeSess := func() { closeOnce.Do(func() { close(sessClosed) }) }
		t.Cleanup(closeSess)

		host.writeFn = func(f wireFrame) error {
			raw, _ := json.Marshal(f)
			select {
			case outCh <- raw:
				return nil
			case <-sessClosed:
				return io.EOF
			}
		}
		host.closeFn = func() error { closeSess(); return nil }

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get(headerPluginToken) != "ref-secret" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			switch r.Method {
			case http.MethodGet:
				flusher, _ := w.(http.Flusher)
				w.Header().Set("Content-Type", "text/event-stream")
				w.Header().Set(headerWireSession, "mock-sse-sess")
				w.WriteHeader(http.StatusOK)
				flusher.Flush()
				for {
					select {
					case <-r.Context().Done():
						return
					case <-sessClosed:
						return
					case raw := <-outCh:
						_, _ = fmt.Fprintf(w, "event: frame\ndata: %s\n\n", string(raw))
						flusher.Flush()
					}
				}
			case http.MethodPost:
				if r.Header.Get(headerWireSession) != "mock-sse-sess" {
					http.Error(w, "bad session", http.StatusNotFound)
					return
				}
				body, _ := io.ReadAll(r.Body)
				var f wireFrame
				if json.Unmarshal(body, &f) == nil {
					host.handleIncoming(f)
				}
				w.WriteHeader(http.StatusAccepted)
			case http.MethodDelete:
				closeSess()
				w.WriteHeader(http.StatusNoContent)
			}
		}))
		t.Cleanup(srv.Close)

		cfg = Config{
			Slug:              "ext-reference",
			Transport:         string(extsdk.TransportStreamableHTTP),
			Endpoint:          srv.URL,
			Token:             "ref-secret",
			HeartbeatInterval: 100 * time.Millisecond,
		}
	} else {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get(headerPluginToken) != "ref-secret" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
			if err != nil {
				return
			}
			defer func() { _ = conn.CloseNow() }()
			var wmu sync.Mutex
			host.writeFn = func(f wireFrame) error {
				raw, _ := json.Marshal(f)
				wmu.Lock()
				defer wmu.Unlock()
				return conn.Write(r.Context(), websocket.MessageText, raw)
			}
			host.closeFn = conn.CloseNow
			for {
				_, data, err := conn.Read(r.Context())
				if err != nil {
					return
				}
				var f wireFrame
				if json.Unmarshal(data, &f) == nil {
					host.handleIncoming(f)
				}
			}
		}))
		t.Cleanup(srv.Close)

		cfg = Config{
			Slug:              "ext-reference",
			Transport:         string(extsdk.TransportReverseWS),
			Endpoint:          "ws" + strings.TrimPrefix(srv.URL, "http"),
			Token:             "ref-secret",
			HeartbeatInterval: 100 * time.Millisecond,
		}
	}

	plug := NewReferencePlugin(cfg)
	done := make(chan error, 1)
	go func() { done <- plug.Run(ctx) }()

	// 1. plugin.register
	select {
	case rp := <-host.regCh:
		if rp.PluginSlug != "ext-reference" || len(rp.Tools) != 2 || rp.SearchProvider != "ext:ext-reference" {
			t.Fatalf("unexpected register params: %+v", rp)
		}
		if rp.Manifest == nil || rp.Manifest.SchemaVersion != extsdk.SchemaVersionV2 {
			t.Fatalf("expected ManifestV2 in register params, got %+v", rp.Manifest)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for plugin.register")
	}

	// 2. plugin.health
	hResp := host.call(t, 10, methodPluginHealth, nil)
	var st extsdk.HealthStatus
	if err := json.Unmarshal(hResp.Result, &st); err != nil || !st.Healthy || st.State != "ready" {
		t.Fatalf("unexpected plugin.health: %+v err=%v", hResp, err)
	}

	// 3. tool.invoke
	tResp := host.call(t, 11, methodToolInvoke, extsdk.ToolInvocation{
		ToolName:  "ext_ref_echo",
		Arguments: json.RawMessage(`{"message":"hello-wire"}`),
		SpaceSlug: "engineering",
	})
	var toolOut extsdk.ToolResult
	if err := json.Unmarshal(tResp.Result, &toolOut); err != nil || toolOut.Content != "echo: hello-wire" {
		t.Fatalf("unexpected tool.invoke: %+v err=%v", tResp, err)
	}

	// 4. search.query
	sResp := host.call(t, 12, methodSearchQuery, wireSearchQueryParams{
		Query: extsdk.SearchQuery{Query: "Cordis"},
	})
	var searchOut extsdk.SearchResponse
	if err := json.Unmarshal(sResp.Result, &searchOut); err != nil || len(searchOut.Hits) != 1 || searchOut.Hits[0].SpaceSlug != "ops" {
		t.Fatalf("unexpected search.query: %+v err=%v", sResp, err)
	}

	// 5. resource.resolve
	rResp := host.call(t, 13, methodResourceResolve, wireResourceResolveParams{
		URI: searchOut.Hits[0].URI,
	})
	var resolved extsdk.ResolvedResource
	if err := json.Unmarshal(rResp.Result, &resolved); err != nil || resolved.Title != "Sidecar Lifecycle Runbook" {
		t.Fatalf("unexpected resource.resolve: %+v err=%v", rResp, err)
	}

	// 6. event.deliver
	ev, _ := extsdk.NewDomainEvent("ev-1", "resource.upserted", "test", "org-1", "space-1", searchOut.Hits[0].URI, map[string]any{"k": "v"})
	eResp := host.call(t, 14, methodEventDeliver, wireEventDeliverParams{Event: ev})
	if eResp.Error != nil {
		t.Fatalf("event.deliver error: %+v", eResp.Error)
	}
	if types := plug.DeliveredEventTypes(); len(types) != 1 || types[0] != "resource.upserted" {
		t.Fatalf("unexpected delivered event types: %v", types)
	}

	// 7. rpc.cancel aborts a slow tool.invoke cleanly.
	slowCh := make(chan wireFrame, 1)
	host.respMu.Lock()
	host.respMap[15] = slowCh
	host.respMu.Unlock()
	slowParams, _ := json.Marshal(extsdk.ToolInvocation{
		ToolName:  "ext_ref_echo",
		Arguments: json.RawMessage(`{"message":"slow","delay_ms":5000}`),
	})
	if err := host.writeFn(wireFrame{JSONRPC: wireJSONRPCVersion, ID: 15, Method: methodToolInvoke, Params: slowParams}); err != nil {
		t.Fatalf("write slow tool.invoke: %v", err)
	}
	time.Sleep(25 * time.Millisecond)
	cancelParams, _ := json.Marshal(wireCancelParams{ID: 15, Reason: "test cancel"})
	if err := host.writeFn(wireFrame{JSONRPC: wireJSONRPCVersion, Method: methodRPCCancel, Params: cancelParams}); err != nil {
		t.Fatalf("write rpc.cancel: %v", err)
	}
	select {
	case resp := <-slowCh:
		if resp.Error == nil || resp.Error.Code != codeCanceled {
			t.Fatalf("expected rpc.cancel error %d, got %+v", codeCanceled, resp)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("slow tool.invoke did not abort on rpc.cancel")
	}

	cancel()
	if err := <-done; err != nil {
		t.Fatalf("plugin Run returned error: %v", err)
	}
}

func TestReferencePlugin_UDS_ReverseWS_And_StreamableHTTP(t *testing.T) {
	t.Run("unix_socket", func(t *testing.T) {
		runReferencePluginContractSuite(t, string(extsdk.TransportUnixSocket))
	})
	t.Run("reverse_ws", func(t *testing.T) {
		runReferencePluginContractSuite(t, string(extsdk.TransportReverseWS))
	})
	t.Run("streamable_http", func(t *testing.T) {
		runReferencePluginContractSuite(t, string(extsdk.TransportStreamableHTTP))
	})
	t.Run("uds_link_ctx_cancel_and_incremental_large_frame", func(t *testing.T) {
		c1, c2 := net.Pipe()
		defer c1.Close()
		defer c2.Close()
		l1 := newUDSLink(c1)
		l2 := newUDSLink(c2)

		// Context cancellation never hangs.
		for i := 0; i < 15; i++ {
			cctx, ccancel := context.WithCancel(context.Background())
			errCh := make(chan error, 1)
			go func() {
				_, err := l2.ReadFrame(cctx)
				errCh <- err
			}()
			ccancel()
			select {
			case err := <-errCh:
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("expected context.Canceled, got %v", err)
				}
			case <-time.After(1 * time.Second):
				t.Fatal("udsLink.ReadFrame hung on canceled ctx")
			}
		}

		// Large frame (>128 KiB) uses incremental bytes.Buffer path cleanly.
		big := bytes.Repeat([]byte("A"), 200*1024)
		wDone := make(chan error, 1)
		go func() { wDone <- l1.WriteFrame(context.Background(), big) }()
		got, err := l2.ReadFrame(context.Background())
		if err != nil || len(got) != len(big) {
			t.Fatalf("large ReadFrame = (%d, %v)", len(got), err)
		}
		if err := <-wDone; err != nil {
			t.Fatalf("large WriteFrame: %v", err)
		}
	})
}
