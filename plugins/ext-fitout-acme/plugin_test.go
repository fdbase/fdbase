package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestAcmeFitoutPlugin_ConfigAndManifestValidation(t *testing.T) {
	for _, bad := range []string{"public", "app_UPPER", "app_1bad", "app_a;DROP TABLE users"} {
		if _, err := NewAcmeFitoutPlugin(Config{SchemaName: bad}); err == nil {
			t.Fatalf("expected invalid schema error for %q", bad)
		}
	}

	sockPath := filepath.Join(t.TempDir(), "acme.sock")
	pUDS, err := NewAcmeFitoutPlugin(Config{SocketPath: sockPath})
	if err != nil {
		t.Fatalf("NewAcmeFitoutPlugin(uds): %v", err)
	}
	if pUDS.cfg.Slug != "acme-fitout" || pUDS.cfg.SchemaName != "app_acme_fitout" || pUDS.cfg.Transport != string(extsdk.TransportUnixSocket) {
		t.Fatalf("unexpected defaults: %+v", pUDS.cfg)
	}
	mUDS := pUDS.ManifestV2()
	if !strings.HasPrefix(mUDS.Runtime.Endpoint, "unix://") {
		t.Fatalf("expected unix:// endpoint prefix, got %q", mUDS.Runtime.Endpoint)
	}
	if err := mUDS.Validate(); err != nil {
		t.Fatalf("ManifestV2.Validate(uds): %v", err)
	}

	pWS, err := NewAcmeFitoutPlugin(Config{
		Slug:       "acme-fitout",
		Version:    "1.1.0",
		SchemaName: "app_acme_fitout",
		Transport:  "reverse_ws",
		Endpoint:   "ws://127.0.0.1:8080/api/v1/ext/wire/ws",
	})
	if err != nil {
		t.Fatalf("NewAcmeFitoutPlugin(ws): %v", err)
	}
	if err := pWS.ManifestV2().Validate(); err != nil {
		t.Fatalf("ManifestV2.Validate(ws): %v", err)
	}

	var nilErr *wireRPCError
	if nilErr.Error() != "" {
		t.Fatalf("nil wireRPCError.Error() = %q", nilErr.Error())
	}
	if got := (&wireRPCError{Code: codeInvalidParams, Message: "bad"}).Error(); !strings.Contains(got, "-32602") {
		t.Fatalf("unexpected wireRPCError.Error(): %q", got)
	}
}

func TestAcmeFitoutPlugin_ManifestHTTPAndTool(t *testing.T) {
	p, err := NewAcmeFitoutPlugin(Config{
		Slug:       "acme-fitout",
		Version:    "1.1.0",
		SchemaName: "app_acme_fitout",
		Transport:  "reverse_ws",
		Endpoint:   "ws://127.0.0.1:8080/api/v1/ext/wire/ws",
	})
	if err != nil {
		t.Fatalf("NewAcmeFitoutPlugin: %v", err)
	}
	ctx := context.Background()

	pingRes := p.handleHTTP(ctx, wireHTTPInvokeParams{Method: http.MethodGet, Path: "/ping"})
	if pingRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /ping, got %d: %s", pingRes.StatusCode, pingRes.Body)
	}

	listRes := p.handleHTTP(ctx, wireHTTPInvokeParams{Method: http.MethodGet, Path: "/records"})
	if listRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on empty GET /records, got %d", listRes.StatusCode)
	}

	if r := p.handleHTTP(ctx, wireHTTPInvokeParams{Method: http.MethodPost, Path: "/records", Body: json.RawMessage(`{bad`)}); r.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid json: want 400, got %d", r.StatusCode)
	}
	if r := p.handleHTTP(ctx, wireHTTPInvokeParams{Method: http.MethodPost, Path: "/records", Body: json.RawMessage(`{"title":"   "}`)}); r.StatusCode != http.StatusBadRequest {
		t.Fatalf("empty title: want 400, got %d", r.StatusCode)
	}

	postRes := p.handleHTTP(ctx, wireHTTPInvokeParams{
		Method: http.MethodPost,
		Path:   "/records",
		Body:   json.RawMessage(`{"title":"Q4 Enterprise Deal","stage":"qualified"}`),
	})
	if postRes.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 on POST /records, got %d: %s", postRes.StatusCode, postRes.Body)
	}
	postDefault := p.handleHTTP(ctx, wireHTTPInvokeParams{
		Method: http.MethodPost,
		Path:   "/records",
		Body:   json.RawMessage(`{"title":"Inbound Lead"}`),
	})
	if postDefault.StatusCode != http.StatusCreated || !strings.Contains(string(postDefault.Body), `"stage":"new"`) {
		t.Fatalf("expected default stage=new on POST /records, got %d: %s", postDefault.StatusCode, postDefault.Body)
	}

	listRes = p.handleHTTP(ctx, wireHTTPInvokeParams{Method: http.MethodGet, Path: "/records"})
	if listRes.StatusCode != http.StatusOK || !strings.Contains(string(listRes.Body), "Inbound Lead") {
		t.Fatalf("unexpected GET /records: %d %s", listRes.StatusCode, listRes.Body)
	}

	if r := p.handleHTTP(ctx, wireHTTPInvokeParams{Method: http.MethodDelete, Path: "/records"}); r.StatusCode != http.StatusNotFound {
		t.Fatalf("DELETE /records: want 404, got %d", r.StatusCode)
	}
	if r := p.handleHTTP(ctx, wireHTTPInvokeParams{Method: http.MethodGet, Path: "/unknown"}); r.StatusCode != http.StatusNotFound {
		t.Fatalf("GET /unknown: want 404, got %d", r.StatusCode)
	}

	if raw, rpcErr := p.dispatch(ctx, methodPluginHealth, nil); rpcErr != nil || !strings.Contains(string(raw), `"healthy":true`) {
		t.Fatalf("plugin.health failed: raw=%s err=%v", raw, rpcErr)
	}
	if raw, rpcErr := p.dispatch(ctx, methodToolList, nil); rpcErr != nil || !strings.Contains(string(raw), "acme_fitout_summary") {
		t.Fatalf("tool.list failed: raw=%s err=%v", raw, rpcErr)
	}

	invRaw, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "acme_fitout_summary"})
	resRaw, rpcErr := p.dispatch(ctx, methodToolInvoke, invRaw)
	if rpcErr != nil {
		t.Fatalf("tool.invoke failed: %v", rpcErr)
	}
	var tr extsdk.ToolResult
	if err := json.Unmarshal(resRaw, &tr); err != nil {
		t.Fatalf("decode tool result: %v", err)
	}
	if tr.Content != "schema=app_acme_fitout records=2" {
		t.Fatalf("unexpected tool result content: %q", tr.Content)
	}

	if _, rpcErr := p.dispatch(ctx, methodToolCall, json.RawMessage(`{bad`)); rpcErr == nil || rpcErr.Code != codeInvalidParams {
		t.Fatalf("invalid tool.call params: want -32602, got %v", rpcErr)
	}
	unknownInv, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "nonexistent"})
	if _, rpcErr := p.dispatch(ctx, methodToolInvoke, unknownInv); rpcErr == nil || rpcErr.Code != codeMethodNotFound {
		t.Fatalf("unknown tool: want -32601, got %v", rpcErr)
	}
	if _, rpcErr := p.dispatch(ctx, methodHTTPInvoke, json.RawMessage(`{bad`)); rpcErr == nil || rpcErr.Code != codeInvalidParams {
		t.Fatalf("invalid http.invoke params: want -32602, got %v", rpcErr)
	}
	httpParams, _ := json.Marshal(wireHTTPInvokeParams{Method: http.MethodGet, Path: "/ping"})
	if raw, rpcErr := p.dispatch(ctx, methodHTTPInvoke, httpParams); rpcErr != nil || !strings.Contains(string(raw), `"status_code":200`) {
		t.Fatalf("http.invoke /ping failed: raw=%s err=%v", raw, rpcErr)
	}
	if _, rpcErr := p.dispatch(ctx, "unknown.method", nil); rpcErr == nil || rpcErr.Code != codeMethodNotFound {
		t.Fatalf("unknown method: want -32601, got %v", rpcErr)
	}
}

func TestAcmeFitoutPlugin_UDSRunLifecycle(t *testing.T) {
	tmpDir, err := os.MkdirTemp("/tmp", "acme-uds-*")
	if err != nil {
		t.Fatalf("mkdir temp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmpDir) })
	sockPath := filepath.Join(tmpDir, "w.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}
	defer func() { _ = ln.Close() }()

	hostDone := make(chan error, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			hostDone <- err
			return
		}
		link := newUDSLink(conn)
		defer func() { _ = link.Close() }()

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		raw, err := link.ReadFrame(ctx)
		if err != nil {
			hostDone <- err
			return
		}
		var reg wireFrame
		if err := json.Unmarshal(raw, &reg); err != nil {
			hostDone <- err
			return
		}
		ack, _ := json.Marshal(wireFrame{
			JSONRPC: wireJSONRPCVersion,
			ID:      reg.ID,
			Result:  json.RawMessage(`{"registered":true}`),
		})
		if err := link.WriteFrame(ctx, ack); err != nil {
			hostDone <- err
			return
		}

		req, _ := json.Marshal(wireFrame{
			JSONRPC: wireJSONRPCVersion,
			ID:      42,
			Method:  methodPluginHealth,
		})
		if err := link.WriteFrame(ctx, req); err != nil {
			hostDone <- err
			return
		}
		respRaw, err := link.ReadFrame(ctx)
		if err != nil {
			hostDone <- err
			return
		}
		var resp wireFrame
		if err := json.Unmarshal(respRaw, &resp); err != nil || resp.ID != 42 || resp.Error != nil {
			hostDone <- err
			return
		}
		hostDone <- nil
	}()

	p, err := NewAcmeFitoutPlugin(Config{SocketPath: sockPath})
	if err != nil {
		t.Fatalf("NewAcmeFitoutPlugin: %v", err)
	}

	runCtx, cancel := context.WithCancel(context.Background())
	runErrCh := make(chan error, 1)
	go func() {
		runErrCh <- p.Run(runCtx)
	}()

	select {
	case <-p.Ready():
	case <-time.After(3 * time.Second):
		cancel()
		t.Fatalf("timed out waiting for plugin.Ready()")
	}

	if err := <-hostDone; err != nil {
		cancel()
		t.Fatalf("mock UDS host failed: %v", err)
	}

	cancel()
	if err := <-runErrCh; err != nil {
		t.Fatalf("plugin.Run returned error on clean cancel: %v", err)
	}
}

func TestAcmeFitoutPlugin_WSRunLifecycle(t *testing.T) {
	hostDone := make(chan error, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(headerPluginToken) != "tok-123" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			hostDone <- err
			return
		}
		link := &wsLink{conn: conn}
		defer func() { _ = link.Close() }()

		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()

		raw, err := link.ReadFrame(ctx)
		if err != nil {
			hostDone <- err
			return
		}
		var reg wireFrame
		if err := json.Unmarshal(raw, &reg); err != nil {
			hostDone <- err
			return
		}
		ack, _ := json.Marshal(wireFrame{
			JSONRPC: wireJSONRPCVersion,
			ID:      reg.ID,
			Result:  json.RawMessage(`{"registered":true}`),
		})
		if err := link.WriteFrame(ctx, ack); err != nil {
			hostDone <- err
			return
		}

		// Send rpc.cancel (notification) + tool.list request.
		cancelNotif, _ := json.Marshal(wireFrame{JSONRPC: wireJSONRPCVersion, Method: methodRPCCancel})
		_ = link.WriteFrame(ctx, cancelNotif)

		req, _ := json.Marshal(wireFrame{JSONRPC: wireJSONRPCVersion, ID: 7, Method: methodToolList})
		if err := link.WriteFrame(ctx, req); err != nil {
			hostDone <- err
			return
		}
		respRaw, err := link.ReadFrame(ctx)
		if err != nil {
			hostDone <- err
			return
		}
		var resp wireFrame
		if err := json.Unmarshal(respRaw, &resp); err != nil || resp.ID != 7 || resp.Error != nil {
			hostDone <- err
			return
		}
		hostDone <- nil
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	p, err := NewAcmeFitoutPlugin(Config{
		Transport: "reverse_ws",
		Endpoint:  wsURL,
		Token:     "tok-123",
	})
	if err != nil {
		t.Fatalf("NewAcmeFitoutPlugin: %v", err)
	}

	runCtx, cancel := context.WithCancel(context.Background())
	runErrCh := make(chan error, 1)
	go func() { runErrCh <- p.Run(runCtx) }()

	select {
	case <-p.Ready():
	case <-time.After(3 * time.Second):
		cancel()
		t.Fatalf("timed out waiting for WS plugin.Ready()")
	}
	if err := <-hostDone; err != nil {
		cancel()
		t.Fatalf("mock WS host failed: %v", err)
	}
	cancel()
	if err := <-runErrCh; err != nil {
		t.Fatalf("WS plugin.Run returned error: %v", err)
	}
}
