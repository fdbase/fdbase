package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestReferencePlugin_HTTPStreamClientAndSSECoverage(t *testing.T) {
	// 1. dialHTTPStreamLink validation & error paths.
	if _, err := dialHTTPStreamLink(context.Background(), "   ", ""); err == nil {
		t.Fatal("expected error for empty endpoint")
	}
	if _, err := dialHTTPStreamLink(nil, "://bad-url", ""); err == nil { //nolint:staticcheck
		t.Fatal("expected error for malformed URL")
	}
	if _, err := dialHTTPStreamLink(context.Background(), "http://127.0.0.1:1/unreachable", "tok"); err == nil {
		t.Fatal("expected error for unreachable endpoint")
	}

	errSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/status-500":
			http.Error(w, "upstream down", http.StatusInternalServerError)
		case "/no-session":
			w.WriteHeader(http.StatusOK)
		case "/post-fail":
			if r.Method == http.MethodGet {
				w.Header().Set("Content-Type", "text/event-stream")
				w.Header().Set(headerWireSession, "sess-fail")
				w.WriteHeader(http.StatusOK)
				w.(http.Flusher).Flush()
				_, _ = io.WriteString(w, "event: ping\ndata: {}\n\n")
				_, _ = io.WriteString(w, ": comment\n\n")
				_, _ = io.WriteString(w, "event: frame\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n\n")
				w.(http.Flusher).Flush()
				<-r.Context().Done()
				return
			}
			if r.Method == http.MethodDelete {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			http.Error(w, "post denied", http.StatusForbidden)
		}
	}))
	defer errSrv.Close()

	if _, err := dialHTTPStreamLink(context.Background(), errSrv.URL+"/status-500", "tok"); err == nil || !strings.Contains(err.Error(), "HTTP 500") {
		t.Fatalf("expected HTTP 500 error, got %v", err)
	}
	if _, err := dialHTTPStreamLink(context.Background(), errSrv.URL+"/no-session", "tok"); err == nil || !strings.Contains(err.Error(), headerWireSession) {
		t.Fatalf("expected missing session header error, got %v", err)
	}

	// Valid dial -> ReadFrame skips ping & comment and returns real frame; WriteFrame error branches.
	link, err := dialHTTPStreamLink(context.Background(), errSrv.URL+"/post-fail", "secret-tok")
	if err != nil {
		t.Fatalf("dialHTTPStreamLink(/post-fail): %v", err)
	}
	data, err := link.ReadFrame(nil) //nolint:staticcheck
	if err != nil || !strings.Contains(string(data), `"id":1`) {
		t.Fatalf("ReadFrame(nil): data=%q err=%v", data, err)
	}
	cctx, ccancel := context.WithCancel(context.Background())
	ccancel()
	if _, err := link.ReadFrame(cctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled from ReadFrame, got %v", err)
	}
	link.maxBytes = 16
	if err := link.WriteFrame(context.Background(), make([]byte, 17)); err == nil {
		t.Fatal("expected oversized WriteFrame error")
	}
	if err := link.WriteFrame(nil, []byte(`{"a":1}`)); err == nil || !strings.Contains(err.Error(), "HTTP 403") { //nolint:staticcheck
		t.Fatalf("expected HTTP 403 WriteFrame error, got %v", err)
	}
	_ = link.Close()
	if err := link.WriteFrame(context.Background(), []byte(`{"a":1}`)); !errors.Is(err, io.EOF) {
		t.Fatalf("expected io.EOF on closed WriteFrame, got %v", err)
	}

	// 2. readSSEBlock & readBoundedSSELine edge paths.
	ev, got, err := readSSEBlock(bufio.NewReader(strings.NewReader(": keepalive\n\nevent: frame\ndata: line1\ndata: line2\n\n")), 1024)
	if err != nil || ev != "frame" || string(got) != "line1\nline2" {
		t.Fatalf("multiline SSE mismatch: ev=%q got=%q err=%v", ev, got, err)
	}
	if _, _, err := readSSEBlock(bufio.NewReader(strings.NewReader(": eof-only")), 1024); !errors.Is(err, io.EOF) {
		t.Fatalf("expected io.EOF after comment, got %v", err)
	}
	if _, _, err := readSSEBlock(bufio.NewReader(strings.NewReader("\n")), 1024); !errors.Is(err, io.EOF) {
		t.Fatalf("expected io.EOF after empty line, got %v", err)
	}
	evEOF, gotEOF, err := readSSEBlock(bufio.NewReader(strings.NewReader("event: frame\ndata: {\"tail\":1}")), 1024)
	if err != nil || evEOF != "frame" || string(gotEOF) != `{"tail":1}` {
		t.Fatalf("EOF trailing data mismatch: ev=%q got=%q err=%v", evEOF, gotEOF, err)
	}
	if _, _, err := readSSEBlock(bufio.NewReader(strings.NewReader("data: 123456\n\n")), 4); err == nil {
		t.Fatal("expected single-line maxBytes error")
	}
	if _, _, err := readSSEBlock(bufio.NewReader(strings.NewReader("data: 123\ndata: 456\n\n")), 5); err == nil {
		t.Fatal("expected multiline maxBytes error")
	}
	// Long line spanning bufio.Reader internal buffer (ErrBufferFull) + EOF mid-line + maxLine exceeded.
	longBody := strings.Repeat("x", 64)
	evLong, gotLong, err := readSSEBlock(bufio.NewReaderSize(strings.NewReader("event: frame\ndata: "+longBody+"\n\n"), 16), 256)
	if err != nil || evLong != "frame" || string(gotLong) != longBody {
		t.Fatalf("ErrBufferFull line mismatch: ev=%q len=%d err=%v", evLong, len(gotLong), err)
	}
	_, gotLongEOF, err := readSSEBlock(bufio.NewReaderSize(strings.NewReader("data: "+longBody), 16), 256)
	if err != nil || string(gotLongEOF) != longBody {
		t.Fatalf("ErrBufferFull EOF line mismatch: len=%d err=%v", len(gotLongEOF), err)
	}
	if _, _, err := readSSEBlock(bufio.NewReaderSize(strings.NewReader("data: "+strings.Repeat("z", 200)+"\n"), 16), 32); err == nil {
		t.Fatal("expected readBoundedSSELine maxLine error")
	}
}

func TestReferencePlugin_HTTPStreamFullLifecycleReconnectAndWireEdges(t *testing.T) {
	// Non-"ext-" slug resourceProviderNames & handleRequest with non-zero ID.
	pCustom := NewReferencePlugin(Config{Slug: "custom-plugin"})
	provs := pCustom.resourceProviderNames()
	if len(provs) != 1 || provs[0] != "ext:custom-plugin" {
		t.Fatalf("unexpected resourceProviderNames: %v", provs)
	}
	var gotReply wireFrame
	pCustom.handleRequest(context.Background(), wireFrame{JSONRPC: wireJSONRPCVersion, ID: 77, Method: methodToolList}, func(_ context.Context, f wireFrame) error {
		gotReply = f
		return nil
	})
	if gotReply.ID != 77 || gotReply.Error != nil || len(gotReply.Result) == 0 {
		t.Fatalf("handleRequest reply mismatch: %+v", gotReply)
	}

	// UDS link >128KB slow path, nil ctx, canceled ctx, deadline ctx.
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()
	u1 := newUDSLink(c1)
	u2 := newUDSLink(c2)
	bigPayload := bytes.Repeat([]byte("A"), udsInlineAllocThreshold+2048)
	writeDone := make(chan error, 1)
	go func() {
		wctx, wcancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer wcancel()
		writeDone <- u1.WriteFrame(wctx, bigPayload)
	}()
	rctx, rcancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer rcancel()
	readBig, err := u2.ReadFrame(rctx)
	if err != nil || !bytes.Equal(readBig, bigPayload) {
		t.Fatalf("UDS >128KB roundtrip failed: len=%d err=%v", len(readBig), err)
	}
	if err := <-writeDone; err != nil {
		t.Fatalf("UDS WriteFrame: %v", err)
	}
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := u2.ReadFrame(canceledCtx); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled from udsLink.ReadFrame, got %v", err)
	}

	// Full Streamable HTTP server simulating handshake, invalid jsonrpc version, duplicate in-flight ID,
	// id-less frame, disconnect, and clean reconnect!
	type mockSession struct {
		mu    sync.Mutex
		send  chan string
		close chan struct{}
	}
	var (
		mu         sync.Mutex
		sessions   = map[string]*mockSession{}
		connCount  atomic.Int32
		invVerSeen atomic.Int32
		dupIDSeen  atomic.Int32
	)
	streamSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			seq := connCount.Add(1)
			sid := "s-" + string(rune('0'+seq))
			ms := &mockSession{send: make(chan string, 32), close: make(chan struct{})}
			mu.Lock()
			sessions[sid] = ms
			mu.Unlock()

			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set(headerWireSession, sid)
			w.WriteHeader(http.StatusOK)
			fl := w.(http.Flusher)
			fl.Flush()
			for {
				select {
				case <-r.Context().Done():
					return
				case <-ms.close:
					return
				case block := <-ms.send:
					_, _ = io.WriteString(w, block)
					fl.Flush()
				}
			}
		case http.MethodPost:
			sid := r.Header.Get(headerWireSession)
			mu.Lock()
			ms := sessions[sid]
			mu.Unlock()
			if ms == nil {
				http.Error(w, "not found", http.StatusNotFound)
				return
			}
			body, _ := io.ReadAll(r.Body)
			var f wireFrame
			_ = json.Unmarshal(body, &f)
			switch {
			case f.Method == methodPluginRegister:
				ack, _ := json.Marshal(wireFrame{JSONRPC: wireJSONRPCVersion, ID: f.ID, Result: json.RawMessage(`{"accepted":true}`)})
				ms.send <- "event: frame\ndata: " + string(ack) + "\n\n"
				if sid == "s-1" {
					// Send id-less frame, invalid jsonrpc version frame, and duplicate in-flight request ID.
					ms.send <- "event: frame\ndata: {\"jsonrpc\":\"2.0\"}\n\n"
					ms.send <- "event: frame\ndata: {\"jsonrpc\":\"1.0\",\"id\":55,\"method\":\"tool.list\"}\n\n"
					slowP, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "ext_ref_echo", Arguments: json.RawMessage(`{"message":"s","delay_ms":400}`)})
					f1, _ := json.Marshal(wireFrame{JSONRPC: wireJSONRPCVersion, ID: 88, Method: methodToolInvoke, Params: slowP})
					ms.send <- "event: frame\ndata: " + string(f1) + "\n\n"
					ms.send <- "event: frame\ndata: " + string(f1) + "\n\n"
				}
			case f.ID == 55 && f.Error != nil && f.Error.Code == codeInvalidRequest:
				invVerSeen.Add(1)
			case f.ID == 88 && f.Error != nil && f.Error.Code == codeInvalidRequest:
				dupIDSeen.Add(1)
				// Force server-side drop to exercise disconnect -> reconnect.
				close(ms.close)
			case f.Method == methodPluginHealth:
				ack, _ := json.Marshal(wireFrame{JSONRPC: wireJSONRPCVersion, ID: f.ID, Result: json.RawMessage(`{"ok":true}`)})
				ms.send <- "event: frame\ndata: " + string(ack) + "\n\n"
			}
			w.WriteHeader(http.StatusAccepted)
		case http.MethodDelete:
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer streamSrv.Close()

	// Session 1 over Streamable HTTP: exercises invalid version, dup in-flight ID, and server-side drop.
	p1 := NewReferencePlugin(Config{
		Slug:              "ext-reference",
		Transport:         string(extsdk.TransportStreamableHTTP),
		Endpoint:          streamSrv.URL,
		Token:             "tok-stream",
		HeartbeatInterval: time.Hour,
	})
	if err := p1.Run(context.Background()); err != nil {
		t.Fatalf("streamable_http session 1 unexpected err: %v", err)
	}
	if invVerSeen.Load() < 1 || dupIDSeen.Load() < 1 {
		t.Fatalf("expected invalid version (%d) and dup ID (%d) error replies", invVerSeen.Load(), dupIDSeen.Load())
	}

	// Session 2 reconnect over Streamable HTTP + graceful cancel.
	ctx2, cancel2 := context.WithCancel(context.Background())
	p2 := NewReferencePlugin(Config{
		Slug:              "ext-reference",
		Transport:         string(extsdk.TransportStreamableHTTP),
		Endpoint:          streamSrv.URL,
		Token:             "tok-stream",
		HeartbeatInterval: 40 * time.Millisecond,
	})
	done2 := make(chan error, 1)
	go func() { done2 <- p2.Run(ctx2) }()
	select {
	case <-p2.Ready():
	case <-time.After(2 * time.Second):
		t.Fatal("p2 did not become ready on Streamable HTTP reconnect")
	}
	time.Sleep(60 * time.Millisecond)
	cancel2()
	if err := <-done2; err != nil {
		t.Fatalf("streamable_http reconnect session 2 err: %v", err)
	}
}
