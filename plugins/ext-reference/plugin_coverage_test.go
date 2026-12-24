package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk/wireclient"
)

func TestReferencePlugin_DefaultsAndUnitPaths(t *testing.T) {
	pWS := NewReferencePlugin(Config{})
	if pWS.cfg.Slug != "ext-reference" || pWS.cfg.Version != "0.3.0" || pWS.cfg.Transport != string(extsdk.TransportReverseWS) {
		t.Fatalf("unexpected default WS config: %+v", pWS.cfg)
	}
	pUDS := NewReferencePlugin(Config{
		SocketPath: "/tmp/ref.sock",
		Docs: []ReferenceDoc{{
			ID:        "custom-1",
			SpaceSlug: "sales",
			Title:     "Custom Guide",
			Body:      "Alpha Beta Gamma",
			UpdatedAt: time.Now().UTC(),
		}},
	})
	if pUDS.cfg.Transport != string(extsdk.TransportUnixSocket) {
		t.Fatalf("expected unix_socket inference, got %q", pUDS.cfg.Transport)
	}
	if m := pUDS.ManifestV2(); m.Runtime.Endpoint != "unix:///tmp/ref.sock" {
		t.Fatalf("unexpected UDS manifest endpoint: %q", m.Runtime.Endpoint)
	}

	ctx := context.Background()
	resList, rpcErr := pUDS.dispatch(ctx, wireclient.MethodToolList, nil)
	if rpcErr != nil {
		t.Fatalf("tool.list error: %v", rpcErr)
	}
	var specs []extsdk.ToolSpec
	if err := json.Unmarshal(resList, &specs); err != nil || len(specs) != 2 {
		t.Fatalf("tool.list decode = (%+v, %v)", specs, err)
	}

	docInv, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "ext_ref_doc_get", Arguments: json.RawMessage(`{"id":"custom-1"}`)})
	resDoc, rpcErr := pUDS.dispatch(ctx, wireclient.MethodToolCall, docInv)
	if rpcErr != nil || !strings.Contains(string(resDoc), "Custom Guide") {
		t.Fatalf("ext_ref_doc_get hit = (%s, %v)", string(resDoc), rpcErr)
	}

	missInv, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "ext_ref_doc_get", Arguments: json.RawMessage(`{"id":"missing"}`)})
	resMiss, rpcErr := pUDS.dispatch(ctx, wireclient.MethodToolInvoke, missInv)
	if rpcErr != nil {
		t.Fatalf("ext_ref_doc_get miss rpcErr = %v", rpcErr)
	}
	var missOut extsdk.ToolResult
	if err := json.Unmarshal(resMiss, &missOut); err != nil || !missOut.IsError {
		t.Fatalf("expected IsError=true for missing doc, got %+v err=%v", missOut, err)
	}

	badIDInv, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "ext_ref_doc_get", Arguments: json.RawMessage(`{"id":"  "}`)})
	if _, rpcErr := pUDS.dispatch(ctx, wireclient.MethodToolInvoke, badIDInv); rpcErr == nil || rpcErr.Code != wireclient.CodeInvalidParams {
		t.Fatalf("expected CodeInvalidParams for empty id, got %v", rpcErr)
	}

	delayInv, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "ext_ref_echo", Arguments: json.RawMessage(`{"message":"delayed","delay_ms":5}`)})
	resDelay, rpcErr := pUDS.dispatch(ctx, wireclient.MethodToolInvoke, delayInv)
	if rpcErr != nil || !strings.Contains(string(resDelay), "echo: delayed") {
		t.Fatalf("ext_ref_echo delayed = (%s, %v)", string(resDelay), rpcErr)
	}

	unkToolInv, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "nonexistent"})
	if _, rpcErr := pUDS.dispatch(ctx, wireclient.MethodToolInvoke, unkToolInv); rpcErr == nil || rpcErr.Code != wireclient.CodeMethodNotFound {
		t.Fatalf("expected CodeMethodNotFound for unknown tool, got %v", rpcErr)
	}

	for _, m := range []string{wireclient.MethodToolInvoke, wireclient.MethodSearchQuery, wireclient.MethodResourceResolve, wireclient.MethodEventDeliver} {
		if _, rpcErr := pUDS.dispatch(ctx, m, json.RawMessage(`{bad`)); rpcErr == nil || rpcErr.Code != wireclient.CodeInvalidParams {
			t.Fatalf("%s expected CodeInvalidParams for bad JSON, got %v", m, rpcErr)
		}
	}

	if _, rpcErr := pUDS.dispatch(ctx, "evil.method", nil); rpcErr == nil || rpcErr.Code != wireclient.CodeMethodNotFound {
		t.Fatalf("expected CodeMethodNotFound for unknown method, got %v", rpcErr)
	}

	pMulti := NewReferencePlugin(Config{})
	sFiltered := pMulti.handleSearch(extsdk.SearchQuery{SpaceSlugs: []string{"engineering"}})
	if len(sFiltered.Hits) != 1 || sFiltered.Hits[0].SpaceSlug != "engineering" {
		t.Fatalf("space filter mismatch: %+v", sFiltered.Hits)
	}
	sLimited := pMulti.handleSearch(extsdk.SearchQuery{Limit: 1})
	if len(sLimited.Hits) != 1 {
		t.Fatalf("limit=1 mismatch: %+v", sLimited.Hits)
	}

	if _, rpcErr := pMulti.handleResolve("not-a-uri"); rpcErr == nil || rpcErr.Code != wireclient.CodeInvalidParams {
		t.Fatalf("expected CodeInvalidParams for invalid URI, got %v", rpcErr)
	}
	if _, rpcErr := pMulti.handleResolve("fdb://ops/ext-reference/doc/missing"); rpcErr == nil || rpcErr.Code != wireclient.CodeInvalidParams {
		t.Fatalf("expected CodeInvalidParams for missing doc URI, got %v", rpcErr)
	}

	if err := NewReferencePlugin(Config{Transport: string(extsdk.TransportUnixSocket)}).Run(ctx); err == nil {
		t.Fatal("expected error for missing UDS socket")
	}
	if err := NewReferencePlugin(Config{Transport: string(extsdk.TransportUnixSocket), SocketPath: "/nonexistent/missing.sock"}).Run(ctx); err == nil {
		t.Fatal("expected error for unreachable UDS socket")
	}
	if err := NewReferencePlugin(Config{Transport: string(extsdk.TransportReverseWS)}).Run(ctx); err == nil {
		t.Fatal("expected error for missing WS endpoint")
	}
	if err := NewReferencePlugin(Config{Transport: string(extsdk.TransportReverseWS), Endpoint: "ws://127.0.0.1:1/bad"}).Run(ctx); err == nil {
		t.Fatal("expected error for unreachable WS endpoint")
	}
}

func TestReferencePlugin_CLIAndEnvHelpers(t *testing.T) {
	t.Setenv("FDBASE_TEST_ENV_KEY", "custom-val")
	if got := envDefault("FDBASE_TEST_ENV_KEY", "fallback"); got != "custom-val" {
		t.Fatalf("envDefault set = %q", got)
	}
	if got := envDefault("FDBASE_TEST_UNSET_KEY", "fallback"); got != "fallback" {
		t.Fatalf("envDefault unset = %q", got)
	}
	var errBuf bytes.Buffer
	if code := runCLI(context.Background(), []string{"--unknown-flag"}, &errBuf); code != 2 {
		t.Fatalf("runCLI bad flag code = %d, want 2", code)
	}
	errBuf.Reset()
	if code := runCLI(context.Background(), []string{"--transport", "unix_socket", "--socket", ""}, &errBuf); code != 1 {
		t.Fatalf("runCLI missing socket code = %d, want 1", code)
	}
}

func TestReferencePlugin_ErrorPathsReconnectAndConcurrency(t *testing.T) {
	t.Run("register_rejected", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
			if err != nil {
				return
			}
			defer conn.CloseNow()
			_, data, err := conn.Read(r.Context())
			if err != nil {
				return
			}
			var f wireclient.Frame
			_ = json.Unmarshal(data, &f)
			resp, _ := json.Marshal(wireclient.Frame{
				JSONRPC: wireclient.JSONRPCVersion,
				ID:      f.ID,
				Error:   &wireclient.RPCError{Code: wireclient.CodeInvalidParams, Message: "rejected by host"},
			})
			_ = conn.Write(r.Context(), websocket.MessageText, resp)
		}))
		defer srv.Close()

		plug := NewReferencePlugin(Config{
			Transport: string(extsdk.TransportReverseWS),
			Endpoint:  "ws" + strings.TrimPrefix(srv.URL, "http"),
		})
		if err := plug.Run(context.Background()); err == nil || !strings.Contains(err.Error(), "rejected by host") {
			t.Fatalf("expected register rejection error, got %v", err)
		}
	})

	t.Run("parse_error_heartbeat_fail_concurrency_and_reconnect", func(t *testing.T) {
		dir, err := os.MkdirTemp("/tmp", "fdbref-reconn-")
		if err != nil {
			t.Fatalf("mkdirtemp: %v", err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(dir) })
		sock := filepath.Join(dir, "r.sock")
		ln, err := net.Listen("unix", sock)
		if err != nil {
			t.Fatalf("listen: %v", err)
		}
		defer ln.Close()

		var (
			connSeq     atomic.Int32
			parseErrHit atomic.Int32
			echoReplies atomic.Int32
			failHB      atomic.Bool
		)
		failHB.Store(true)

		go func() {
			for {
				conn, err := ln.Accept()
				if err != nil {
					return
				}
				seq := connSeq.Add(1)
				go func(c net.Conn, num int32) {
					defer c.Close()
					rd := bufio.NewReader(c)
					wr := bufio.NewWriter(c)
					var wmu sync.Mutex
					writeRaw := func(raw []byte) {
						wmu.Lock()
						defer wmu.Unlock()
						var hdr [4]byte
						binary.BigEndian.PutUint32(hdr[:], uint32(len(raw)))
						_, _ = wr.Write(hdr[:])
						_, _ = wr.Write(raw)
						_ = wr.Flush()
					}
					writeFrame := func(f wireclient.Frame) {
						b, _ := json.Marshal(f)
						writeRaw(b)
					}
					for {
						var hdr [4]byte
						if _, err := io.ReadFull(rd, hdr[:]); err != nil {
							return
						}
						buf := make([]byte, binary.BigEndian.Uint32(hdr[:]))
						if _, err := io.ReadFull(rd, buf); err != nil {
							return
						}
						var f wireclient.Frame
						if err := json.Unmarshal(buf, &f); err != nil {
							continue
						}
						if f.Error != nil && f.Error.Code == wireclient.CodeParseError {
							parseErrHit.Add(1)
							continue
						}
						if f.Method == "" && f.ID >= 100 && f.ID < 200 {
							echoReplies.Add(1)
							continue
						}
						switch f.Method {
						case wireclient.MethodPluginRegister:
							writeFrame(wireclient.Frame{JSONRPC: wireclient.JSONRPCVersion, ID: f.ID, Result: json.RawMessage(`{"accepted":true}`)})
							if num == 1 {
								writeRaw([]byte(`{not-json`))
								for i := uint64(100); i < 108; i++ {
									p, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "ext_ref_echo", Arguments: json.RawMessage(`{"message":"conc"}`)})
									writeFrame(wireclient.Frame{JSONRPC: wireclient.JSONRPCVersion, ID: i, Method: wireclient.MethodToolInvoke, Params: p})
								}
								slowP, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "ext_ref_echo", Arguments: json.RawMessage(`{"message":"slow","delay_ms":5000}`)})
								writeFrame(wireclient.Frame{JSONRPC: wireclient.JSONRPCVersion, ID: 999, Method: wireclient.MethodToolInvoke, Params: slowP})
							}
						case wireclient.MethodPluginHealth:
							if failHB.Load() {
								writeFrame(wireclient.Frame{JSONRPC: wireclient.JSONRPCVersion, ID: f.ID, Error: &wireclient.RPCError{Code: wireclient.CodeInternalError, Message: "hb fail"}})
							} else {
								writeFrame(wireclient.Frame{JSONRPC: wireclient.JSONRPCVersion, ID: f.ID, Result: json.RawMessage(`{"ok":true}`)})
							}
						}
					}
				}(conn, seq)
			}
		}()

		p1 := NewReferencePlugin(Config{
			Transport:         string(extsdk.TransportUnixSocket),
			SocketPath:        sock,
			HeartbeatInterval: 60 * time.Millisecond,
		})
		done1 := make(chan error, 1)
		go func() { done1 <- p1.Run(context.Background()) }()

		select {
		case <-p1.Ready():
		case <-time.After(2 * time.Second):
			t.Fatal("p1 did not become Ready")
		}

		select {
		case <-done1:
		case <-time.After(3 * time.Second):
			t.Fatal("p1 did not exit after heartbeat error")
		}
		if parseErrHit.Load() < 1 {
			t.Fatal("expected parse error frame reply on malformed JSON")
		}
		if echoReplies.Load() < 8 {
			t.Fatalf("expected 8 concurrent echo replies, got %d", echoReplies.Load())
		}

		failHB.Store(false)
		ctx2, cancel2 := context.WithCancel(context.Background())
		var cliErr bytes.Buffer
		cliDone := make(chan int, 1)
		go func() {
			cliDone <- runCLI(ctx2, []string{"--transport", "unix_socket", "--socket", sock, "--heartbeat", "40ms"}, &cliErr)
		}()

		deadline := time.Now().Add(2 * time.Second)
		for connSeq.Load() < 2 && time.Now().Before(deadline) {
			time.Sleep(15 * time.Millisecond)
		}
		if connSeq.Load() < 2 {
			t.Fatal("reconnected session 2 did not connect")
		}
		time.Sleep(70 * time.Millisecond)
		cancel2()
		if code := <-cliDone; code != 0 {
			t.Fatalf("runCLI reconnect exited with %d: %s", code, cliErr.String())
		}
	})
}
