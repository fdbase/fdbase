package wireclient

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"go/parser"
	"go/token"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestImportPurity_ZeroInternalOrPGX(t *testing.T) {
	fset := token.NewFileSet()
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("readdir: %v", err)
	}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		f, err := parser.ParseFile(fset, e.Name(), nil, parser.ImportsOnly)
		if err != nil {
			t.Fatalf("parse %s: %v", e.Name(), err)
		}
		for _, imp := range f.Imports {
			p, _ := strconv.Unquote(imp.Path.Value)
			if strings.Contains(p, "/internal/") || strings.HasSuffix(p, "/internal") {
				t.Fatalf("%s must not import internal package %q", e.Name(), p)
			}
			if strings.Contains(p, "github.com/jackc/pgx") {
				t.Fatalf("%s must not import pgx package %q", e.Name(), p)
			}
		}
	}
}

func TestDispatchAndProtocolHelpers(t *testing.T) {
	var nilErr *RPCError
	if nilErr.Error() != "" {
		t.Fatalf("nil RPCError.Error() = %q", nilErr.Error())
	}
	if s := (&RPCError{Code: CodeInvalidParams, Message: "bad"}).Error(); !strings.Contains(s, "-32602") {
		t.Fatalf("RPCError.Error() = %q", s)
	}
	jr := JSONResponse(http.StatusCreated, map[string]any{"ok": true})
	if jr.StatusCode != http.StatusCreated || jr.Headers["Content-Type"] != "application/json" || !strings.Contains(string(jr.Body), `"ok":true`) {
		t.Fatalf("unexpected JSONResponse: %+v", jr)
	}

	c := New(Config{Slug: "demo-plug", Version: "1.0.0"})
	ctx := context.Background()

	// Unregistered handlers return CodeMethodNotFound.
	for _, m := range []string{MethodHTTPInvoke, MethodSearchQuery, MethodResourceResolve, MethodEventDeliver, MethodCommandInvoke, "custom.missing"} {
		if _, rpcErr := c.Dispatch(ctx, m, json.RawMessage(`{}`)); rpcErr == nil || rpcErr.Code != CodeMethodNotFound {
			t.Fatalf("unregistered %s: want -32601, got %v", m, rpcErr)
		}
	}

	// Default health handler works out of the box.
	hRaw, rpcErr := c.Dispatch(ctx, MethodPluginHealth, nil)
	if rpcErr != nil || !strings.Contains(string(hRaw), `"healthy":true`) {
		t.Fatalf("default health: raw=%s err=%v", hRaw, rpcErr)
	}

	// Register all structured handlers.
	var receivedEvt string
	c.HandleHTTP(func(_ context.Context, req HTTPInvokeParams) (HTTPInvokeResult, error) {
		if req.Path == "/err" {
			return HTTPInvokeResult{}, &RPCError{Code: CodeInvalidParams, Message: "bad path"}
		}
		if req.Path == "/panic" {
			panic("boom")
		}
		return JSONResponse(http.StatusOK, map[string]string{"method": req.Method, "path": req.Path}), nil
	}).HandleTool(extsdk.ToolSpec{
		Name:        "demo_echo",
		Description: "echo",
		RiskLevel:   extsdk.RiskL0,
	}, func(_ context.Context, inv extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		if inv.SpaceSlug == "cancel" {
			return nil, context.Canceled
		}
		return &extsdk.ToolResult{Content: "echo:" + string(inv.Arguments)}, nil
	}).HandleTools([]extsdk.ToolSpec{
		{Name: "demo_fail", Description: "fail", RiskLevel: extsdk.RiskL0},
	}, func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return nil, errors.New("tool exploded")
	}).HandleSearch("ext:demo-plug", func(_ context.Context, _ extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
		return &extsdk.SearchResponse{
			Hits:      []extsdk.SearchHit{{URI: "fdb://eng/ext:demo-plug/doc/1", Title: q.Query}},
			TotalHint: 1,
		}, nil
	}).HandleResource([]string{"ext:demo-plug"}, func(_ context.Context, _ extsdk.Principal, uri string) (*extsdk.ResolvedResource, error) {
		return &extsdk.ResolvedResource{URI: uri, Title: "Doc 1"}, nil
	}).HandleCommand("ping", func(_ context.Context, req CommandInvokeParams) (CommandInvokeResult, error) {
		return CommandInvokeResult{OK: true, Output: "pong:" + strings.Join(req.Args, ",")}, nil
	}).HandleCommand("", func(_ context.Context, req CommandInvokeParams) (CommandInvokeResult, error) {
		return CommandInvokeResult{OK: true, Output: "fallback:" + req.Command}, nil
	}).HandleEvent(func(_ context.Context, evt *extsdk.DomainEvent) error {
		if evt != nil {
			receivedEvt = evt.Type
		}
		return nil
	}).HandleHealth(func(_ context.Context) extsdk.HealthStatus {
		return extsdk.HealthStatus{Healthy: true, State: "ready", Message: "custom ok"}
	}).HandleMethod("custom.hello", func(_ context.Context, params json.RawMessage) (json.RawMessage, error) {
		return json.RawMessage(`{"hello":true}`), nil
	})
	// Empty names are safely ignored.
	c.HandleTool(extsdk.ToolSpec{}, nil)
	c.HandleMethod("   ", nil)

	// Not connected errors for Call/Notify/Close.
	if _, err := c.Call(ctx, MethodPluginHealth, nil); !errors.Is(err, ErrNotConnected) {
		t.Fatalf("Call while disconnected: want ErrNotConnected, got %v", err)
	}
	if err := c.Notify(ctx, MethodPluginHealth, nil); !errors.Is(err, ErrNotConnected) {
		t.Fatalf("Notify while disconnected: want ErrNotConnected, got %v", err)
	}
	if err := c.Close(); err != nil {
		t.Fatalf("Close while disconnected: %v", err)
	}

	// Verify auto-inferred register params.
	rp := c.buildRegisterParams(extsdk.TransportReverseWS)
	if rp.PluginSlug != "demo-plug" || len(rp.Tools) != 2 || rp.SearchProvider != "ext:demo-plug" || len(rp.ResourceProviders) != 1 {
		t.Fatalf("unexpected register params: %+v", rp)
	}
	if len(rp.Capabilities) < 7 {
		t.Fatalf("expected auto-inferred capabilities, got %v", rp.Capabilities)
	}

	// tool.list
	listRaw, rpcErr := c.Dispatch(ctx, MethodToolList, nil)
	if rpcErr != nil || !strings.Contains(string(listRaw), "demo_echo") {
		t.Fatalf("tool.list: raw=%s err=%v", listRaw, rpcErr)
	}

	// tool.invoke + tool.call + errors
	invRaw, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "demo_echo", Arguments: json.RawMessage(`"hi"`)})
	resRaw, rpcErr := c.Dispatch(ctx, MethodToolCall, invRaw)
	if rpcErr != nil || !strings.Contains(string(resRaw), `echo:\"hi\"`) {
		t.Fatalf("tool.call: raw=%s err=%v", resRaw, rpcErr)
	}
	cancelInv, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "demo_echo", SpaceSlug: "cancel"})
	if _, rpcErr := c.Dispatch(ctx, MethodToolInvoke, cancelInv); rpcErr == nil || rpcErr.Code != CodeCanceled {
		t.Fatalf("canceled tool: want -32800, got %v", rpcErr)
	}
	failInv, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "demo_fail"})
	if _, rpcErr := c.Dispatch(ctx, MethodToolInvoke, failInv); rpcErr == nil || rpcErr.Code != CodeInternalError {
		t.Fatalf("failed tool: want -32603, got %v", rpcErr)
	}
	unkInv, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "nope"})
	if _, rpcErr := c.Dispatch(ctx, MethodToolInvoke, unkInv); rpcErr == nil || rpcErr.Code != CodeMethodNotFound {
		t.Fatalf("unknown tool: want -32601, got %v", rpcErr)
	}

	// http.invoke + typed error + panic recovery
	httpOK, _ := json.Marshal(HTTPInvokeParams{Method: http.MethodGet, Path: "/ok"})
	if raw, rpcErr := c.Dispatch(ctx, MethodHTTPInvoke, httpOK); rpcErr != nil || !strings.Contains(string(raw), `"/ok"`) {
		t.Fatalf("http.invoke ok: raw=%s err=%v", raw, rpcErr)
	}
	httpErr, _ := json.Marshal(HTTPInvokeParams{Method: http.MethodGet, Path: "/err"})
	if _, rpcErr := c.Dispatch(ctx, MethodHTTPInvoke, httpErr); rpcErr == nil || rpcErr.Code != CodeInvalidParams {
		t.Fatalf("http.invoke typed err: want -32602, got %v", rpcErr)
	}
	httpPanic, _ := json.Marshal(HTTPInvokeParams{Method: http.MethodGet, Path: "/panic"})
	if _, rpcErr := c.Dispatch(ctx, MethodHTTPInvoke, httpPanic); rpcErr == nil || rpcErr.Code != CodeInternalError || !strings.Contains(rpcErr.Message, "panic") {
		t.Fatalf("http.invoke panic: want -32603 panic, got %v", rpcErr)
	}

	// search.query, resource.resolve, command.invoke (named + fallback), event.deliver, custom method
	sqRaw, _ := json.Marshal(SearchQueryParams{Query: extsdk.SearchQuery{Query: "needle"}})
	if raw, rpcErr := c.Dispatch(ctx, MethodSearchQuery, sqRaw); rpcErr != nil || !strings.Contains(string(raw), "needle") {
		t.Fatalf("search.query: raw=%s err=%v", raw, rpcErr)
	}
	rrRaw, _ := json.Marshal(ResourceResolveParams{URI: "fdb://eng/ext:demo-plug/doc/1"})
	if raw, rpcErr := c.Dispatch(ctx, MethodResourceResolve, rrRaw); rpcErr != nil || !strings.Contains(string(raw), "Doc 1") {
		t.Fatalf("resource.resolve: raw=%s err=%v", raw, rpcErr)
	}
	cmdPing, _ := json.Marshal(CommandInvokeParams{Command: "ping", Args: []string{"a", "b"}})
	if raw, rpcErr := c.Dispatch(ctx, MethodCommandInvoke, cmdPing); rpcErr != nil || !strings.Contains(string(raw), "pong:a,b") {
		t.Fatalf("command.invoke ping: raw=%s err=%v", raw, rpcErr)
	}
	cmdOther, _ := json.Marshal(CommandInvokeParams{Command: "other"})
	if raw, rpcErr := c.Dispatch(ctx, MethodCommandInvoke, cmdOther); rpcErr != nil || !strings.Contains(string(raw), "fallback:other") {
		t.Fatalf("command.invoke fallback: raw=%s err=%v", raw, rpcErr)
	}
	ev, err := extsdk.NewDomainEvent("e1", "resource.upserted", "test", "org1", "sp1", "fdb://sp1/ext:demo-plug/doc/1", map[string]any{"k": "v"})
	if err != nil {
		t.Fatalf("NewDomainEvent: %v", err)
	}
	evRaw, _ := json.Marshal(EventDeliverParams{Event: ev})
	if raw, rpcErr := c.Dispatch(ctx, MethodEventDeliver, evRaw); rpcErr != nil || receivedEvt != "resource.upserted" || !strings.Contains(string(raw), `"ok":true`) {
		t.Fatalf("event.deliver: raw=%s evt=%q err=%v", raw, receivedEvt, rpcErr)
	}
	if raw, rpcErr := c.Dispatch(ctx, "custom.hello", nil); rpcErr != nil || !strings.Contains(string(raw), `"hello":true`) {
		t.Fatalf("custom.hello: raw=%s err=%v", raw, rpcErr)
	}

	// Invalid JSON params for every structured method.
	for _, m := range []string{MethodToolInvoke, MethodHTTPInvoke, MethodSearchQuery, MethodResourceResolve, MethodCommandInvoke, MethodEventDeliver} {
		if _, rpcErr := c.Dispatch(ctx, m, json.RawMessage(`{bad`)); rpcErr == nil || rpcErr.Code != CodeInvalidParams {
			t.Fatalf("%s invalid JSON: want -32602, got %v", m, rpcErr)
		}
	}
}

type mockHost struct {
	writeFn  func(Frame) error
	writeRaw func([]byte) error
	regCh    chan RegisterParams
	hbCount  atomic.Int32
	respMu   sync.Mutex
	respMap  map[uint64]chan Frame
	notifCh  chan Frame
}

func (m *mockHost) handle(f Frame) {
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
	case MethodPluginRegister:
		var rp RegisterParams
		_ = json.Unmarshal(f.Params, &rp)
		select {
		case m.regCh <- rp:
		default:
		}
		_ = m.writeFn(Frame{
			JSONRPC: JSONRPCVersion,
			ID:      f.ID,
			Result:  json.RawMessage(`{"accepted":true,"plugin_slug":"` + rp.PluginSlug + `","protocol_version":"fdbase.wire/v2"}`),
		})
	case MethodPluginHealth:
		m.hbCount.Add(1)
		_ = m.writeFn(Frame{
			JSONRPC: JSONRPCVersion,
			ID:      f.ID,
			Result:  json.RawMessage(`{"ok":true}`),
		})
	default:
		if f.ID != 0 {
			_ = m.writeFn(Frame{
				JSONRPC: JSONRPCVersion,
				ID:      f.ID,
				Result:  json.RawMessage(`{"echo_method":"` + f.Method + `"}`),
			})
		} else {
			select {
			case m.notifCh <- f:
			default:
			}
		}
	}
}

func (m *mockHost) call(t *testing.T, id uint64, method string, params any) Frame {
	t.Helper()
	var raw json.RawMessage
	if params != nil {
		raw, _ = json.Marshal(params)
	}
	ch := make(chan Frame, 1)
	m.respMu.Lock()
	m.respMap[id] = ch
	m.respMu.Unlock()
	if err := m.writeFn(Frame{JSONRPC: JSONRPCVersion, ID: id, Method: method, Params: raw}); err != nil {
		t.Fatalf("host write %s: %v", method, err)
	}
	select {
	case resp := <-ch:
		return resp
	case <-time.After(3 * time.Second):
		t.Fatalf("host timed out waiting for %s", method)
		return Frame{}
	}
}

func runTransportSuite(t *testing.T, transport string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	host := &mockHost{
		regCh:   make(chan RegisterParams, 2),
		respMap: make(map[uint64]chan Frame),
		notifCh: make(chan Frame, 4),
	}

	var cfg Config
	switch transport {
	case string(extsdk.TransportUnixSocket):
		dir, err := os.MkdirTemp("/tmp", "wc-uds-*")
		if err != nil {
			t.Fatalf("mkdirtemp: %v", err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(dir) })
		sock := filepath.Join(dir, "w.sock")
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
			tr := NewUDSTransport(conn, DefaultMaxFrameBytes, DefaultReadTimeout)
			defer func() { _ = tr.Close() }()
			host.writeRaw = func(b []byte) error { return tr.WriteFrame(context.Background(), b) }
			host.writeFn = func(f Frame) error {
				b, _ := json.Marshal(f)
				return tr.WriteFrame(context.Background(), b)
			}
			for {
				raw, err := tr.ReadFrame(context.Background())
				if err != nil {
					return
				}
				var f Frame
				if json.Unmarshal(raw, &f) == nil {
					host.handle(f)
				}
			}
		}()

		cfg = Config{
			Slug:              "sdk-test",
			Version:           "1.0.0",
			Transport:         string(extsdk.TransportUnixSocket),
			SocketPath:        sock,
			HeartbeatInterval: 50 * time.Millisecond,
		}

	case string(extsdk.TransportReverseWS):
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get(HeaderPluginToken) != "ws-secret" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
			if err != nil {
				return
			}
			tr := NewWSTransport(conn, DefaultMaxFrameBytes)
			defer func() { _ = tr.Close() }()
			var wmu sync.Mutex
			host.writeRaw = func(b []byte) error {
				wmu.Lock()
				defer wmu.Unlock()
				return tr.WriteFrame(r.Context(), b)
			}
			host.writeFn = func(f Frame) error {
				b, _ := json.Marshal(f)
				return host.writeRaw(b)
			}
			for {
				raw, err := tr.ReadFrame(r.Context())
				if err != nil {
					return
				}
				var f Frame
				if json.Unmarshal(raw, &f) == nil {
					host.handle(f)
				}
			}
		}))
		t.Cleanup(srv.Close)

		cfg = Config{
			Slug:              "sdk-test",
			Version:           "1.0.0",
			Transport:         string(extsdk.TransportReverseWS),
			Endpoint:          "ws" + strings.TrimPrefix(srv.URL, "http"),
			Token:             "ws-secret",
			HeartbeatInterval: 50 * time.Millisecond,
		}

	case string(extsdk.TransportStreamableHTTP):
		outCh := make(chan []byte, 64)
		closed := make(chan struct{})
		var once sync.Once
		closeSess := func() { once.Do(func() { close(closed) }) }
		t.Cleanup(closeSess)

		host.writeRaw = func(b []byte) error {
			select {
			case outCh <- b:
				return nil
			case <-closed:
				return io.EOF
			}
		}
		host.writeFn = func(f Frame) error {
			b, _ := json.Marshal(f)
			return host.writeRaw(b)
		}

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get(HeaderPluginToken) != "http-secret" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			switch r.Method {
			case http.MethodGet:
				w.Header().Set("Content-Type", "text/event-stream")
				w.Header().Set(HeaderWireSession, "sess-1")
				w.WriteHeader(http.StatusOK)
				fl := w.(http.Flusher)
				fl.Flush()
				for {
					select {
					case <-r.Context().Done():
						return
					case <-closed:
						return
					case raw := <-outCh:
						_, _ = fmt.Fprintf(w, "event: frame\ndata: %s\n\n", string(raw))
						fl.Flush()
					}
				}
			case http.MethodPost:
				body, _ := io.ReadAll(r.Body)
				var f Frame
				if json.Unmarshal(body, &f) == nil {
					host.handle(f)
				}
				w.WriteHeader(http.StatusAccepted)
			case http.MethodDelete:
				closeSess()
				w.WriteHeader(http.StatusNoContent)
			}
		}))
		t.Cleanup(srv.Close)

		cfg = Config{
			Slug:              "sdk-test",
			Version:           "1.0.0",
			Transport:         string(extsdk.TransportStreamableHTTP),
			Endpoint:          srv.URL,
			Token:             "http-secret",
			HeartbeatInterval: 50 * time.Millisecond,
		}
	}

	var readyCalled atomic.Bool
	cfg.OnReady = func(res RegisterResult) {
		if res.Accepted && res.PluginSlug == "sdk-test" {
			readyCalled.Store(true)
		}
	}

	c := New(cfg)
	c.HandleHTTP(func(_ context.Context, req HTTPInvokeParams) (HTTPInvokeResult, error) {
		return JSONResponse(http.StatusOK, map[string]string{"route": req.Path}), nil
	}).HandleTool(extsdk.ToolSpec{
		Name:      "slow_echo",
		RiskLevel: extsdk.RiskL0,
	}, func(ctx context.Context, inv extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		var args struct {
			Msg     string `json:"msg"`
			DelayMS int    `json:"delay_ms"`
		}
		_ = json.Unmarshal(inv.Arguments, &args)
		if args.DelayMS > 0 {
			timer := time.NewTimer(time.Duration(args.DelayMS) * time.Millisecond)
			defer timer.Stop()
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-timer.C:
			}
		}
		return &extsdk.ToolResult{Content: "ok:" + args.Msg}, nil
	}).HandleCommand("status", func(_ context.Context, req CommandInvokeParams) (CommandInvokeResult, error) {
		return CommandInvokeResult{OK: true, Output: "green"}, nil
	})

	done := make(chan error, 1)
	go func() { done <- c.Run(ctx) }()

	select {
	case <-c.Ready():
	case <-time.After(3 * time.Second):
		t.Fatal("client did not become ready")
	}
	if !readyCalled.Load() {
		t.Fatal("expected OnReady callback to be invoked")
	}

	// Outbound Call and Notify to host.
	outRaw, err := c.Call(ctx, "host.ping", map[string]string{"k": "v"})
	if err != nil || !strings.Contains(string(outRaw), "host.ping") {
		t.Fatalf("client.Call: raw=%s err=%v", outRaw, err)
	}
	if err := c.Notify(ctx, "host.log", map[string]string{"msg": "hi"}); err != nil {
		t.Fatalf("client.Notify: %v", err)
	}
	select {
	case nf := <-host.notifCh:
		if nf.Method != "host.log" {
			t.Fatalf("unexpected notification: %+v", nf)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("host did not receive notification")
	}

	// Inbound HTTP, tool, command, and rpc.cancel.
	hResp := host.call(t, 10, MethodHTTPInvoke, HTTPInvokeParams{Method: http.MethodGet, Path: "/ping"})
	if hResp.Error != nil || !strings.Contains(string(hResp.Result), `"/ping"`) {
		t.Fatalf("http.invoke failed: %+v", hResp)
	}
	cResp := host.call(t, 11, MethodCommandInvoke, CommandInvokeParams{Command: "status"})
	if cResp.Error != nil || !strings.Contains(string(cResp.Result), `"green"`) {
		t.Fatalf("command.invoke failed: %+v", cResp)
	}

	// rpc.cancel aborts slow_echo.
	slowCh := make(chan Frame, 1)
	host.respMu.Lock()
	host.respMap[12] = slowCh
	host.respMu.Unlock()
	slowParams, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "slow_echo", Arguments: json.RawMessage(`{"msg":"wait","delay_ms":4000}`)})
	_ = host.writeFn(Frame{JSONRPC: JSONRPCVersion, ID: 12, Method: MethodToolInvoke, Params: slowParams})
	time.Sleep(25 * time.Millisecond)
	cancelParams, _ := json.Marshal(CancelParams{ID: 12, Reason: "abort"})
	_ = host.writeFn(Frame{JSONRPC: JSONRPCVersion, Method: MethodRPCCancel, Params: cancelParams})
	select {
	case resp := <-slowCh:
		if resp.Error == nil || resp.Error.Code != CodeCanceled {
			t.Fatalf("expected CodeCanceled, got %+v", resp)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("slow_echo did not cancel")
	}

	// Wait for at least 1 periodic plugin.health heartbeat.
	deadline := time.Now().Add(2 * time.Second)
	for host.hbCount.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	if host.hbCount.Load() == 0 {
		t.Fatal("expected >= 1 plugin.health heartbeat")
	}

	cancel()
	if err := <-done; err != nil {
		t.Fatalf("client.Run returned error on cancel: %v", err)
	}
}

func TestClient_AllThreeTransports(t *testing.T) {
	t.Run("unix_socket", func(t *testing.T) { runTransportSuite(t, string(extsdk.TransportUnixSocket)) })
	t.Run("reverse_ws", func(t *testing.T) { runTransportSuite(t, string(extsdk.TransportReverseWS)) })
	t.Run("streamable_http", func(t *testing.T) { runTransportSuite(t, string(extsdk.TransportStreamableHTTP)) })
}

func TestClient_ReconnectBackoffAndEdgeFrames(t *testing.T) {
	var (
		connNum     atomic.Int32
		parseErrs   atomic.Int32
		invVerErrs  atomic.Int32
		dupIDErrs   atomic.Int32
		overCapErrs atomic.Int32
		discCount   atomic.Int32
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		tr := NewWSTransport(conn, DefaultMaxFrameBytes)
		defer func() { _ = tr.Close() }()
		seq := connNum.Add(1)
		var wmu sync.Mutex
		sendRaw := func(b []byte) {
			wmu.Lock()
			defer wmu.Unlock()
			_ = tr.WriteFrame(r.Context(), b)
		}
		for {
			raw, err := tr.ReadFrame(r.Context())
			if err != nil {
				return
			}
			var f Frame
			if json.Unmarshal(raw, &f) != nil {
				continue
			}
			if f.Error != nil {
				switch {
				case f.Error.Code == CodeParseError:
					parseErrs.Add(1)
				case f.ID == 50 && f.Error.Code == CodeInvalidRequest:
					invVerErrs.Add(1)
				case f.ID == 60 && f.Error.Code == CodeInvalidRequest:
					dupIDErrs.Add(1)
				case f.ID == 61 && f.Error.Code == CodeInternalError:
					overCapErrs.Add(1)
				}
				if seq == 1 && parseErrs.Load() >= 1 && invVerErrs.Load() >= 1 && dupIDErrs.Load() >= 1 && overCapErrs.Load() >= 1 {
					return // force disconnect to trigger reconnect!
				}
				continue
			}
			if f.Method == MethodPluginRegister {
				ack, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: f.ID, Result: json.RawMessage(`{"accepted":true,"plugin_slug":"reconn"}`)})
				sendRaw(ack)
				if seq == 1 {
					go func() {
						// Malformed JSON, empty frame, invalid version, dup in-flight ID, and concurrency overflow (max=1).
						sendRaw([]byte(`{bad-json`))
						sendRaw([]byte(`{"jsonrpc":"2.0"}`))
						sendRaw([]byte(`{"jsonrpc":"1.0","id":50,"method":"tool.list"}`))
						slowP, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "hold"})
						f60, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: 60, Method: MethodToolInvoke, Params: slowP})
						f61, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: 61, Method: MethodToolInvoke, Params: slowP})
						f62, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: 62, Method: MethodToolInvoke, Params: slowP})
						sendRaw(f60)
						time.Sleep(15 * time.Millisecond)
						sendRaw(f60) // duplicate ID (slot 2 available, so hits dup check)
						sendRaw(f62) // occupies slot 2
						time.Sleep(15 * time.Millisecond)
						sendRaw(f61) // over concurrency limit=2
					}()
				}
			}
		}
	}))
	defer srv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	c := New(Config{
		Slug:                  "reconn",
		Transport:             string(extsdk.TransportReverseWS),
		Endpoint:              "ws" + strings.TrimPrefix(srv.URL, "http"),
		HeartbeatInterval:     -1,
		MaxConcurrentRequests: 2,
		Reconnect:             true,
		ReconnectInitialDelay: 20 * time.Millisecond,
		ReconnectMaxDelay:     40 * time.Millisecond,
		OnDisconnect: func(_ error) {
			discCount.Add(1)
		},
	})
	c.HandleTool(extsdk.ToolSpec{Name: "hold", RiskLevel: extsdk.RiskL0}, func(ctx context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	})

	done := make(chan error, 1)
	go func() { done <- c.Run(ctx) }()

	deadline := time.Now().Add(4 * time.Second)
	for connNum.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	if connNum.Load() < 2 {
		t.Fatalf("expected reconnect to establish session 2, got %d", connNum.Load())
	}
	if parseErrs.Load() < 1 || invVerErrs.Load() < 1 || dupIDErrs.Load() < 1 || overCapErrs.Load() < 1 {
		t.Fatalf("expected edge frame errors: parse=%d invVer=%d dup=%d overCap=%d",
			parseErrs.Load(), invVerErrs.Load(), dupIDErrs.Load(), overCapErrs.Load())
	}
	if discCount.Load() < 1 {
		t.Fatal("expected OnDisconnect callback")
	}

	cancel()
	if err := <-done; err != nil {
		t.Fatalf("reconnect Run error: %v", err)
	}
}

func TestClient_RegisterRejectedAndDialErrors(t *testing.T) {
	ctx := context.Background()

	// Unsupported transport & missing endpoints.
	if err := New(Config{Transport: "bogus"}).Run(ctx); err == nil {
		t.Fatal("expected unsupported transport error")
	}
	if err := New(Config{Transport: string(extsdk.TransportUnixSocket)}).Run(ctx); err == nil {
		t.Fatal("expected missing socket error")
	}
	if err := New(Config{Transport: string(extsdk.TransportReverseWS)}).Run(ctx); err == nil {
		t.Fatal("expected missing ws endpoint error")
	}
	if err := New(Config{Transport: string(extsdk.TransportStreamableHTTP)}).Run(ctx); err == nil {
		t.Fatal("expected missing http endpoint error")
	}

	// Host rejects plugin.register.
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
		var f Frame
		_ = json.Unmarshal(data, &f)
		rej, _ := json.Marshal(Frame{
			JSONRPC: JSONRPCVersion,
			ID:      f.ID,
			Error:   &RPCError{Code: CodeInvalidParams, Message: "denied"},
		})
		_ = conn.Write(r.Context(), websocket.MessageText, rej)
	}))
	defer srv.Close()

	c := New(Config{
		Slug:      "rej",
		Transport: string(extsdk.TransportReverseWS),
		Endpoint:  "ws" + strings.TrimPrefix(srv.URL, "http"),
	})
	if err := c.Run(ctx); err == nil || !strings.Contains(err.Error(), "denied") {
		t.Fatalf("expected register rejection error, got %v", err)
	}
}

func TestTransports_UDSAndHTTPStreamEdgeCases(t *testing.T) {
	// 1. UDS large frame (>128KiB), maxBytes check, zero-length rejection, canceled ctx.
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()
	u1 := NewUDSTransport(c1, 0, 0)
	u2 := NewUDSTransport(c2, 0, 0)
	if u1.Kind() != extsdk.TransportUnixSocket {
		t.Fatalf("unexpected UDS kind %q", u1.Kind())
	}

	big := bytes.Repeat([]byte("X"), udsInlineAllocThreshold+4096)
	wDone := make(chan error, 1)
	go func() {
		wctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		wDone <- u1.WriteFrame(wctx, big)
	}()
	rctx, rcancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer rcancel()
	got, err := u2.ReadFrame(rctx)
	if err != nil || !bytes.Equal(got, big) {
		t.Fatalf("UDS >128KiB roundtrip failed: len=%d err=%v", len(got), err)
	}
	if err := <-wDone; err != nil {
		t.Fatalf("UDS WriteFrame: %v", err)
	}

	// Canceled ctx returns immediately.
	cctx, ccancel := context.WithCancel(context.Background())
	ccancel()
	if _, err := u2.ReadFrame(cctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	if err := u1.WriteFrame(cctx, []byte("a")); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected WriteFrame context.Canceled, got %v", err)
	}

	// Zero length rejected.
	go func() {
		var hdr [4]byte
		binary.BigEndian.PutUint32(hdr[:], 0)
		_, _ = c1.Write(hdr[:])
	}()
	if _, err := u2.ReadFrame(context.Background()); err == nil || !strings.Contains(err.Error(), "invalid frame length") {
		t.Fatalf("expected invalid frame length, got %v", err)
	}

	// Oversized WriteFrame rejected.
	smallUDS := NewUDSTransport(c1, 8, time.Second)
	if err := smallUDS.WriteFrame(context.Background(), make([]byte, 9)); err == nil {
		t.Fatal("expected oversized WriteFrame error")
	}

	// 2. HTTP Stream error paths & SSE parser edge cases.
	if _, err := DialHTTPStream(context.Background(), "://bad", "", 0); err == nil {
		t.Fatal("expected malformed URL error")
	}
	errSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/500":
			http.Error(w, "boom", http.StatusInternalServerError)
		case "/nosess":
			w.WriteHeader(http.StatusOK)
		case "/post403":
			if r.Method == http.MethodGet {
				w.Header().Set("Content-Type", "text/event-stream")
				w.Header().Set(HeaderWireSession, "s-err")
				w.WriteHeader(http.StatusOK)
				w.(http.Flusher).Flush()
				_, _ = io.WriteString(w, "event: ping\ndata: {}\n\n: comment\n\nevent: frame\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n\n")
				w.(http.Flusher).Flush()
				<-r.Context().Done()
				return
			}
			if r.Method == http.MethodDelete {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			http.Error(w, "denied", http.StatusForbidden)
		}
	}))
	defer errSrv.Close()

	if _, err := DialHTTPStream(context.Background(), errSrv.URL+"/500", "tok", 0); err == nil || !strings.Contains(err.Error(), "HTTP 500") {
		t.Fatalf("expected HTTP 500 error, got %v", err)
	}
	if _, err := DialHTTPStream(context.Background(), errSrv.URL+"/nosess", "tok", 0); err == nil || !strings.Contains(err.Error(), HeaderWireSession) {
		t.Fatalf("expected missing session header error, got %v", err)
	}

	hs, err := DialHTTPStream(context.Background(), errSrv.URL+"/post403", "tok", 0)
	if err != nil {
		t.Fatalf("DialHTTPStream: %v", err)
	}
	if hs.Kind() != extsdk.TransportStreamableHTTP {
		t.Fatalf("unexpected HTTP kind %q", hs.Kind())
	}
	frameBytes, err := hs.ReadFrame(nil) //nolint:staticcheck
	if err != nil || !strings.Contains(string(frameBytes), `"id":1`) {
		t.Fatalf("HTTP ReadFrame: data=%q err=%v", frameBytes, err)
	}
	if _, err := hs.ReadFrame(cctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("HTTP ReadFrame canceled: %v", err)
	}
	hs.maxBytes = 10
	if err := hs.WriteFrame(context.Background(), make([]byte, 11)); err == nil {
		t.Fatal("expected oversized HTTP WriteFrame error")
	}
	if err := hs.WriteFrame(nil, []byte(`{"a":1}`)); err == nil || !strings.Contains(err.Error(), "HTTP 403") { //nolint:staticcheck
		t.Fatalf("expected HTTP 403 error, got %v", err)
	}
	_ = hs.Close()
	if err := hs.WriteFrame(context.Background(), []byte(`{"a":1}`)); !errors.Is(err, io.EOF) {
		t.Fatalf("expected io.EOF after Close, got %v", err)
	}

	// SSE parser edge cases.
	ev, data, err := readSSEBlock(bufio.NewReader(strings.NewReader(": hi\n\nevent: frame\ndata: a\ndata: b\n\n")), 1024)
	if err != nil || ev != "frame" || string(data) != "a\nb" {
		t.Fatalf("multiline SSE mismatch: ev=%q data=%q err=%v", ev, data, err)
	}
	if _, _, err := readSSEBlock(bufio.NewReader(strings.NewReader("data: 123456\n\n")), 4); err == nil {
		t.Fatal("expected single-line maxBytes error")
	}
	if _, _, err := readSSEBlock(bufio.NewReader(strings.NewReader("data: 123\ndata: 456\n\n")), 5); err == nil {
		t.Fatal("expected multiline maxBytes error")
	}
	longBody := strings.Repeat("x", 64)
	if _, gotLong, err := readSSEBlock(bufio.NewReaderSize(strings.NewReader("data: "+longBody), 16), 256); err != nil || string(gotLong) != longBody {
		t.Fatalf("ErrBufferFull EOF mismatch: len=%d err=%v", len(gotLong), err)
	}
	if _, _, err := readSSEBlock(bufio.NewReaderSize(strings.NewReader("data: "+strings.Repeat("z", 200)+"\n"), 16), 32); err == nil {
		t.Fatal("expected line overflow error")
	}
}

func TestHTTPInvokeResult_BodyTextAndBodyBase64(t *testing.T) {
	// 1. TextResponse & BodyText wire JSON parity (RFC 5545 ICS calendar feed)
	ics := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//FDBase//Calendar//EN\r\nEND:VCALENDAR\r\n"
	textRes := TextResponse(http.StatusOK, "text/calendar; charset=utf-8", ics)
	if textRes.StatusCode != http.StatusOK || textRes.Headers["Content-Type"] != "text/calendar; charset=utf-8" || textRes.BodyText != ics || textRes.BodyBase64 != "" {
		t.Fatalf("unexpected TextResponse: %+v", textRes)
	}
	rawText, err := json.Marshal(textRes)
	if err != nil {
		t.Fatalf("marshal TextResponse: %v", err)
	}
	if !strings.Contains(string(rawText), `"body_text"`) || strings.Contains(string(rawText), `"body_base64"`) {
		t.Fatalf("expected body_text and omitempty body_base64 in JSON, got %s", rawText)
	}
	var decodedText HTTPInvokeResult
	if err := json.Unmarshal(rawText, &decodedText); err != nil {
		t.Fatalf("unmarshal TextResponse: %v", err)
	}
	if decodedText.BodyText != ics || decodedText.BodyBase64 != "" {
		t.Fatalf("round-trip BodyText mismatch: %+v", decodedText)
	}

	// Default Content-Type for TextResponse when omitted
	defaultText := TextResponse(http.StatusOK, "", "hello")
	if defaultText.Headers["Content-Type"] != "text/plain; charset=utf-8" {
		t.Fatalf("expected default text/plain Content-Type, got %q", defaultText.Headers["Content-Type"])
	}

	// 2. BytesResponse & BodyBase64 wire JSON parity (embedded binary static asset)
	woff2Magic := []byte{0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x02, 0xff}
	binRes := BytesResponse(http.StatusOK, "font/woff2", woff2Magic)
	if binRes.StatusCode != http.StatusOK || binRes.Headers["Content-Type"] != "font/woff2" || binRes.BodyText != "" {
		t.Fatalf("unexpected BytesResponse: %+v", binRes)
	}
	rawBin, err := json.Marshal(binRes)
	if err != nil {
		t.Fatalf("marshal BytesResponse: %v", err)
	}
	if !strings.Contains(string(rawBin), `"body_base64"`) || strings.Contains(string(rawBin), `"body_text"`) {
		t.Fatalf("expected body_base64 and omitempty body_text in JSON, got %s", rawBin)
	}
	var decodedBin HTTPInvokeResult
	if err := json.Unmarshal(rawBin, &decodedBin); err != nil {
		t.Fatalf("unmarshal BytesResponse: %v", err)
	}
	gotBytes, err := base64.StdEncoding.DecodeString(decodedBin.BodyBase64)
	if err != nil {
		t.Fatalf("decode BodyBase64: %v", err)
	}
	if !bytes.Equal(gotBytes, woff2Magic) {
		t.Fatalf("round-trip BodyBase64 mismatch: got %x want %x", gotBytes, woff2Magic)
	}

	// Default Content-Type for BytesResponse when omitted
	defaultBin := BytesResponse(http.StatusOK, "", []byte{1, 2, 3})
	if defaultBin.Headers["Content-Type"] != "application/octet-stream" {
		t.Fatalf("expected default application/octet-stream Content-Type, got %q", defaultBin.Headers["Content-Type"])
	}

	// 3. End-to-end Client.Dispatch for MethodHTTPInvoke returning BodyText & BodyBase64
	c := New(Config{Slug: "ext-cal", Version: "1.0.0"})
	c.HandleHTTP(func(_ context.Context, req HTTPInvokeParams) (HTTPInvokeResult, error) {
		switch req.Path {
		case "/feed.ics":
			return TextResponse(http.StatusOK, "text/calendar; charset=utf-8", ics), nil
		case "/assets/icon.bin":
			return BytesResponse(http.StatusOK, "application/octet-stream", woff2Magic), nil
		default:
			return JSONResponse(http.StatusNotFound, map[string]string{"error": "not found"}), nil
		}
	})

	icsParams, _ := json.Marshal(HTTPInvokeParams{Method: http.MethodGet, Path: "/feed.ics"})
	icsRaw, rpcErr := c.Dispatch(context.Background(), MethodHTTPInvoke, icsParams)
	if rpcErr != nil {
		t.Fatalf("Dispatch /feed.ics: %v", rpcErr)
	}
	var icsOut HTTPInvokeResult
	if err := json.Unmarshal(icsRaw, &icsOut); err != nil {
		t.Fatalf("unmarshal /feed.ics: %v", err)
	}
	if icsOut.StatusCode != http.StatusOK || icsOut.BodyText != ics {
		t.Fatalf("unexpected /feed.ics result: %+v", icsOut)
	}

	binParams, _ := json.Marshal(HTTPInvokeParams{Method: http.MethodGet, Path: "/assets/icon.bin"})
	binRaw, rpcErr := c.Dispatch(context.Background(), MethodHTTPInvoke, binParams)
	if rpcErr != nil {
		t.Fatalf("Dispatch /assets/icon.bin: %v", rpcErr)
	}
	var binOut HTTPInvokeResult
	if err := json.Unmarshal(binRaw, &binOut); err != nil {
		t.Fatalf("unmarshal /assets/icon.bin: %v", err)
	}
	decodedDispatchBytes, err := base64.StdEncoding.DecodeString(binOut.BodyBase64)
	if err != nil || !bytes.Equal(decodedDispatchBytes, woff2Magic) {
		t.Fatalf("unexpected /assets/icon.bin result: %+v err=%v", binOut, err)
	}
}
