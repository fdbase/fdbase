package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/jackc/pgx/v5/pgxpool"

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
		if err := json.Unmarshal(respRaw, &resp); err != nil {
			hostDone <- fmt.Errorf("unmarshal response: %w", err)
			return
		}
		if resp.ID != 42 || resp.Error != nil {
			hostDone <- fmt.Errorf("unexpected response: id=%d err=%v", resp.ID, resp.Error)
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
		if err := json.Unmarshal(respRaw, &resp); err != nil {
			hostDone <- fmt.Errorf("unmarshal ws response: %w", err)
			return
		}
		if resp.ID != 7 || resp.Error != nil {
			hostDone <- fmt.Errorf("unexpected ws response: id=%d err=%v", resp.ID, resp.Error)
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

func TestAcmeFitoutPlugin_WireErrorPathsAndUDSFraming(t *testing.T) {
	ctx := context.Background()

	// Invalid UDS socket & unreachable WS dial errors.
	pBadUDS, err := NewAcmeFitoutPlugin(Config{SocketPath: filepath.Join(t.TempDir(), "nonexistent.sock")})
	if err != nil {
		t.Fatalf("NewAcmeFitoutPlugin: %v", err)
	}
	if err := pBadUDS.Run(ctx); err == nil {
		t.Fatalf("expected error dialing nonexistent UDS socket")
	}

	pBadWS, err := NewAcmeFitoutPlugin(Config{Transport: "reverse_ws", Endpoint: "ws://127.0.0.1:1/invalid"})
	if err != nil {
		t.Fatalf("NewAcmeFitoutPlugin: %v", err)
	}
	dialCtx, dialCancel := context.WithTimeout(ctx, 2*time.Second)
	defer dialCancel()
	if err := pBadWS.Run(dialCtx); err == nil {
		t.Fatalf("expected error dialing closed WS endpoint")
	}

	// Bad DatabaseURL fails initDB cleanly.
	pBadDB, err := NewAcmeFitoutPlugin(Config{
		SocketPath:  filepath.Join(t.TempDir(), "x.sock"),
		DatabaseURL: "postgres://127.0.0.1:1/invalid?connect_timeout=1",
	})
	if err != nil {
		t.Fatalf("NewAcmeFitoutPlugin: %v", err)
	}
	dbCtx, dbCancel := context.WithTimeout(ctx, 2*time.Second)
	defer dbCancel()
	if err := pBadDB.Run(dbCtx); err == nil {
		t.Fatalf("expected initDB error for unreachable postgres")
	}

	// UDS framing edge cases: zero-length and oversized frame headers + cancelled context.
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()
	link1 := newUDSLink(c1)

	go func() {
		var hdr [4]byte
		binary.BigEndian.PutUint32(hdr[:], 0)
		_, _ = c2.Write(hdr[:])
	}()
	if _, err := link1.ReadFrame(ctx); err == nil || !strings.Contains(err.Error(), "invalid frame length") {
		t.Fatalf("zero-length frame: want invalid frame length, got %v", err)
	}

	go func() {
		var hdr [4]byte
		binary.BigEndian.PutUint32(hdr[:], defaultMaxFrameBytes+1)
		_, _ = c2.Write(hdr[:])
	}()
	if _, err := link1.ReadFrame(ctx); err == nil || !strings.Contains(err.Error(), "invalid frame length") {
		t.Fatalf("oversized frame: want invalid frame length, got %v", err)
	}

	cancelCtx, cancelRead := context.WithCancel(ctx)
	cancelRead()
	if _, err := link1.ReadFrame(cancelCtx); err == nil {
		t.Fatalf("expected error on cancelled ReadFrame context")
	}

	// Register RPC error path + malformed/notification/http.invoke frames over UDS.
	tmpDir, err := os.MkdirTemp("/tmp", "acme-err-*")
	if err != nil {
		t.Fatalf("mkdir temp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmpDir) })
	sockErr := filepath.Join(tmpDir, "err.sock")
	lnErr, err := net.Listen("unix", sockErr)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}
	defer func() { _ = lnErr.Close() }()

	go func() {
		conn, err := lnErr.Accept()
		if err != nil {
			return
		}
		link := newUDSLink(conn)
		defer func() { _ = link.Close() }()
		hCtx, hCancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer hCancel()
		raw, err := link.ReadFrame(hCtx)
		if err != nil {
			return
		}
		var reg wireFrame
		_ = json.Unmarshal(raw, &reg)
		rej, _ := json.Marshal(wireFrame{
			JSONRPC: wireJSONRPCVersion,
			ID:      reg.ID,
			Error:   &wireRPCError{Code: codeInvalidRequest, Message: "registration rejected"},
		})
		_ = link.WriteFrame(hCtx, rej)
	}()

	pRej, err := NewAcmeFitoutPlugin(Config{SocketPath: sockErr})
	if err != nil {
		t.Fatalf("NewAcmeFitoutPlugin: %v", err)
	}
	if err := pRej.Run(ctx); err == nil || !strings.Contains(err.Error(), "registration rejected") {
		t.Fatalf("expected registration rejected error, got %v", err)
	}

	// Full UDS session exercising invalid JSON, notification (ID=0), POST /records & tool.call.
	sockFull := filepath.Join(tmpDir, "full.sock")
	lnFull, err := net.Listen("unix", sockFull)
	if err != nil {
		t.Fatalf("listen unix full: %v", err)
	}
	defer func() { _ = lnFull.Close() }()

	hostDone := make(chan error, 1)
	go func() {
		conn, err := lnFull.Accept()
		if err != nil {
			hostDone <- err
			return
		}
		link := newUDSLink(conn)
		defer func() { _ = link.Close() }()
		hCtx, hCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer hCancel()

		raw, err := link.ReadFrame(hCtx)
		if err != nil {
			hostDone <- err
			return
		}
		var reg wireFrame
		if err := json.Unmarshal(raw, &reg); err != nil {
			hostDone <- err
			return
		}
		ack, _ := json.Marshal(wireFrame{JSONRPC: wireJSONRPCVersion, ID: reg.ID, Result: json.RawMessage(`{"ok":true}`)})
		if err := link.WriteFrame(hCtx, ack); err != nil {
			hostDone <- err
			return
		}
		// Malformed JSON frame (must be skipped cleanly).
		_ = link.WriteFrame(hCtx, []byte(`{not-json`))
		// Notification with ID=0 (dispatched, no reply).
		notif, _ := json.Marshal(wireFrame{JSONRPC: wireJSONRPCVersion, Method: methodPluginHealth})
		_ = link.WriteFrame(hCtx, notif)

		// http.invoke POST /records.
		postParams, _ := json.Marshal(wireHTTPInvokeParams{
			Method: http.MethodPost,
			Path:   "/records",
			Body:   json.RawMessage(`{"title":"Wire Deal","stage":"won"}`),
		})
		postReq, _ := json.Marshal(wireFrame{JSONRPC: wireJSONRPCVersion, ID: 101, Method: methodHTTPInvoke, Params: postParams})
		if err := link.WriteFrame(hCtx, postReq); err != nil {
			hostDone <- err
			return
		}
		respRaw, err := link.ReadFrame(hCtx)
		if err != nil {
			hostDone <- err
			return
		}
		var resp wireFrame
		if err := json.Unmarshal(respRaw, &resp); err != nil || resp.ID != 101 || resp.Error != nil {
			hostDone <- fmt.Errorf("unexpected post response: err=%v id=%d rpcErr=%v", err, resp.ID, resp.Error)
			return
		}
		hostDone <- nil
	}()

	pFull, err := NewAcmeFitoutPlugin(Config{SocketPath: sockFull})
	if err != nil {
		t.Fatalf("NewAcmeFitoutPlugin: %v", err)
	}
	runCtx, cancel := context.WithCancel(ctx)
	runErrCh := make(chan error, 1)
	go func() { runErrCh <- pFull.Run(runCtx) }()
	select {
	case <-pFull.Ready():
	case <-time.After(3 * time.Second):
		cancel()
		t.Fatalf("timed out waiting for Ready()")
	}
	if err := <-hostDone; err != nil {
		cancel()
		t.Fatalf("host failed: %v", err)
	}
	cancel()
	if err := <-runErrCh; err != nil {
		t.Fatalf("pFull.Run returned error: %v", err)
	}
}

func TestAcmeFitoutPlugin_IsolatedPG17SchemaCRUD(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 isolated schema CRUD test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	schemaName := "app_acme_fitout_ut"
	roleName := "role_" + schemaName

	adminPool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New: %v", err)
	}
	t.Cleanup(adminPool.Close)

	for _, stmt := range []string{
		fmt.Sprintf(`CREATE SCHEMA IF NOT EXISTS %s`, schemaName),
		fmt.Sprintf(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '%s') THEN CREATE ROLE %s NOLOGIN; END IF; END $$`, roleName, roleName),
		fmt.Sprintf(`GRANT USAGE, CREATE ON SCHEMA %s TO %s`, schemaName, roleName),
		fmt.Sprintf(`GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA %s TO %s`, schemaName, roleName),
		fmt.Sprintf(`GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA %s TO %s`, schemaName, roleName),
	} {
		if _, err := adminPool.Exec(ctx, stmt); err != nil {
			t.Fatalf("provision isolated schema (%s): %v", stmt, err)
		}
	}
	t.Cleanup(func() {
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cleanCancel()
		_, _ = adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP SCHEMA IF EXISTS %s CASCADE`, schemaName))
		_, _ = adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP ROLE IF EXISTS %s`, roleName))
	})

	p, err := NewAcmeFitoutPlugin(Config{
		SchemaName:  schemaName,
		DatabaseURL: dsn,
	})
	if err != nil {
		t.Fatalf("NewAcmeFitoutPlugin: %v", err)
	}
	if err := p.initDB(ctx); err != nil {
		t.Fatalf("initDB: %v", err)
	}
	t.Cleanup(func() {
		if p.pool != nil {
			p.pool.Close()
		}
	})

	rec, err := p.createRecord(ctx, "PG17 Deal", "closing")
	if err != nil {
		t.Fatalf("createRecord PG17: %v", err)
	}
	if rec.ID <= 0 || rec.Title != "PG17 Deal" || rec.Stage != "closing" {
		t.Fatalf("unexpected created PG17 record: %+v", rec)
	}

	recs, err := p.listRecords(ctx)
	if err != nil {
		t.Fatalf("listRecords PG17: %v", err)
	}
	if len(recs) != 1 || recs[0].Title != "PG17 Deal" {
		t.Fatalf("unexpected listed PG17 records: %+v", recs)
	}
}
