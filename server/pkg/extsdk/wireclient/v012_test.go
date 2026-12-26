package wireclient

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestFrame_TraceparentFastRoundTripAndAttachmentsDispatch(t *testing.T) {
	tp := "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
	f := Frame{
		JSONRPC:     JSONRPCVersion,
		ID:          42,
		Method:      MethodHostDBQuery,
		Params:      json.RawMessage(`{"sql":"SELECT 1"}`),
		Traceparent: tp,
	}
	if !canMarshalFrameFast(f) {
		t.Fatal("expected Frame with valid ASCII Traceparent to use fast path")
	}
	raw, err := marshalFrame(f)
	if err != nil {
		t.Fatalf("marshalFrame: %v", err)
	}
	var decoded Frame
	if !unmarshalFrameFast(raw, &decoded) {
		t.Fatalf("unmarshalFrameFast failed for %s", raw)
	}
	if decoded.Traceparent != tp || decoded.Method != MethodHostDBQuery || decoded.ID != 42 {
		t.Fatalf("decoded mismatch: %+v", decoded)
	}

	// Verify DispatchFrame propagates Attachments and Traceparent into context.
	c := New(Config{Slug: "att-plugin", Version: "0.12.0"})
	var gotAtts []AttachmentRef
	var gotTP string
	c.HandleTool(extsdk.ToolSpec{Name: "inspect", RiskLevel: extsdk.RiskL0}, func(ctx context.Context, inv extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		gotAtts = AttachmentsFromContext(ctx)
		gotTP = TraceparentFromContext(ctx)
		return &extsdk.ToolResult{Content: "ok"}, nil
	})
	params, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "inspect"})
	res, rpcErr := c.DispatchFrame(context.Background(), Frame{
		JSONRPC: JSONRPCVersion,
		ID:      7,
		Method:  MethodToolInvoke,
		Params:  params,
		Attachments: []AttachmentRef{
			{URI: "fdb://sp/vfs/file/a.pdf", SHA256: "abc", SizeBytes: 123},
		},
		Traceparent: tp,
	})
	if rpcErr != nil || len(res) == 0 {
		t.Fatalf("DispatchFrame failed: res=%s err=%v", res, rpcErr)
	}
	if len(gotAtts) != 1 || gotAtts[0].URI != "fdb://sp/vfs/file/a.pdf" || gotTP != tp {
		t.Fatalf("context propagation failed: atts=%+v tp=%q", gotAtts, gotTP)
	}
}

func TestClient_V012_HandlersAndTypedHostRPCs(t *testing.T) {
	c := New(Config{Slug: "v012-ext", Version: "0.12.0"})
	c.HandleConnectorDiscoverSchema(func(_ context.Context, _ extsdk.Principal, req extsdk.DiscoverSchemaRequest) (*extsdk.DiscoverSchemaResponse, error) {
		return &extsdk.DiscoverSchemaResponse{
			SourceSystem: "feishu_bitable",
			Tables: []extsdk.TableSchemaDescriptor{{
				SourceTable: "tbl_1",
				Name:        "Orders",
				Fields:      []extsdk.FieldSchemaDescriptor{{Key: "title", Name: "Title", Type: "text"}},
			}},
		}, nil
	})
	c.HandleTriggerEnable(func(_ context.Context, p extsdk.WireTriggerLifecycleParams) (*extsdk.WireTriggerLifecycleResult, error) {
		return &extsdk.WireTriggerLifecycleResult{OK: true, TriggerID: p.TriggerID, SubscriptionID: "sub-1"}, nil
	})
	c.HandleTriggerDisable(func(_ context.Context, p extsdk.WireTriggerLifecycleParams) (*extsdk.WireTriggerLifecycleResult, error) {
		return &extsdk.WireTriggerLifecycleResult{OK: true, TriggerID: p.TriggerID}, nil
	})
	c.HandleTriggerPoll(func(_ context.Context, p extsdk.WireTriggerPollParams) (*extsdk.WireTriggerPollResult, error) {
		return &extsdk.WireTriggerPollResult{
			Events: []extsdk.WireTriggerPollEvent{{EventType: "ext.v012-ext.tick", DedupeKey: "k1"}},
		}, nil
	})
	c.HandleToolOptions(func(_ context.Context, p extsdk.WireToolOptionsParams) (*extsdk.WireToolOptionsResult, error) {
		return &extsdk.WireToolOptionsResult{
			Options: []extsdk.WireToolOptionItem{{Label: "General", Value: "C1"}},
		}, nil
	})

	// Check auto-discovered capabilities in buildRegisterParams.
	reg := c.buildRegisterParams(extsdk.TransportUnixSocket)
	capSet := map[string]bool{}
	for _, capName := range reg.Capabilities {
		capSet[capName] = true
	}
	for _, want := range []string{MethodConnectorDiscoverSchema, MethodTriggerEnable, MethodTriggerDisable, MethodTriggerPoll, MethodToolOptions} {
		if !capSet[want] {
			t.Fatalf("expected capability %q in register params, got %v", want, reg.Capabilities)
		}
	}

	// Dispatch all 5 new Host->Plugin handlers.
	discRaw, _ := json.Marshal(ConnectorDiscoverSchemaParams{
		Request: extsdk.DiscoverSchemaRequest{ConnectorID: "c1", SpaceSlug: "ops", Secrets: map[string]string{"token": "s3cr3t"}},
	})
	if out, err := c.Dispatch(context.Background(), MethodConnectorDiscoverSchema, discRaw); err != nil || !strings.Contains(string(out), "feishu_bitable") {
		t.Fatalf("discover_schema failed: out=%s err=%v", out, err)
	}
	trgRaw, _ := json.Marshal(extsdk.WireTriggerLifecycleParams{WorkflowID: "wf1", TriggerID: "t1"})
	if out, err := c.Dispatch(context.Background(), MethodTriggerEnable, trgRaw); err != nil || !strings.Contains(string(out), "sub-1") {
		t.Fatalf("trigger.enable failed: out=%s err=%v", out, err)
	}
	if out, err := c.Dispatch(context.Background(), MethodTriggerDisable, trgRaw); err != nil || !strings.Contains(string(out), `"ok":true`) {
		t.Fatalf("trigger.disable failed: out=%s err=%v", out, err)
	}
	pollRaw, _ := json.Marshal(extsdk.WireTriggerPollParams{WorkflowID: "wf1", TriggerID: "t1"})
	if out, err := c.Dispatch(context.Background(), MethodTriggerPoll, pollRaw); err != nil || !strings.Contains(string(out), "ext.v012-ext.tick") {
		t.Fatalf("trigger.poll failed: out=%s err=%v", out, err)
	}
	optRaw, _ := json.Marshal(extsdk.WireToolOptionsParams{ToolName: "send", FieldName: "channel"})
	if out, err := c.Dispatch(context.Background(), MethodToolOptions, optRaw); err != nil || !strings.Contains(string(out), "C1") {
		t.Fatalf("tool.options failed: out=%s err=%v", out, err)
	}

	// Full live WS round-trip testing all typed Plugin->Host RPC helpers AND default auto-reconnect.
	var methodsSeen []string
	var mu sync.Mutex
	var connCount atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		tr := NewWSTransport(conn, DefaultMaxFrameBytes)
		defer tr.Close()
		seq := connCount.Add(1)
		for {
			raw, err := tr.ReadFrame(r.Context())
			if err != nil {
				return
			}
			var f Frame
			if err := unmarshalFrame(raw, &f); err != nil {
				return
			}
			var resp Frame
			resp.JSONRPC = JSONRPCVersion
			resp.ID = f.ID
			switch f.Method {
			case MethodPluginRegister:
				resp.Result = json.RawMessage(`{"accepted":true,"plugin_slug":"v012-ext"}`)
				if seq == 1 {
					// Send ack then close to verify reconnect-by-default works without setting Reconnect:true!
					b, _ := marshalFrame(resp)
					_ = tr.WriteFrame(r.Context(), b)
					return
				}
			default:
				mu.Lock()
				methodsSeen = append(methodsSeen, f.Method)
				mu.Unlock()
				switch f.Method {
				case MethodEventEmit:
					resp.Result = json.RawMessage(`{"accepted":true,"event_id":"e1","event_type":"ext.v012-ext.hi"}`)
				case MethodHostKVSet, MethodHostKVGet, MethodHostKVDelete:
					resp.Result = json.RawMessage(`{"found":true,"deleted":true,"key":"k","value_b64":"aGk="}`)
				case MethodHostFileUploadInline, MethodHostFileCommit:
					resp.Result = json.RawMessage(`{"uri":"fdb://sp/vfs/file/a.txt","mime_type":"text/plain","size_bytes":2,"sha256":"abc"}`)
				case MethodHostFilePresignUpload:
					resp.Result = json.RawMessage(`{"upload_id":"u1","upload_url":"https://s3.local/u1","method":"PUT","blob_key":"b1"}`)
				case MethodHostLLMInvoke:
					resp.Result = json.RawMessage(`{"content":"hello","finish_reason":"stop"}`)
				case MethodHostCredentialRefresh:
					resp.Result = json.RawMessage(`{"credential_id":"c1","access_token":"tok1","token_type":"Bearer"}`)
				case MethodHostVaultPut, MethodHostVaultGet, MethodHostVaultDelete:
					resp.Result = json.RawMessage(`{"found":true,"deleted":true,"key":"api_key","value":"val"}`)
				case MethodHostDBQuery:
					resp.Result = json.RawMessage(`{"columns":["id"],"rows":[{"id":1}]}`)
				case MethodHostDBExec:
					resp.Result = json.RawMessage(`{"rows_affected":1}`)
				case MethodHostDBTxBatch:
					resp.Result = json.RawMessage(`{"results":[{"rows_affected":2}]}`)
				case MethodHostOntologyQuery:
					resp.Result = json.RawMessage(`{"records":[{"id":"o1","properties":{"name":"A"}}],"total":1}`)
				case MethodHostOntologyGet:
					resp.Result = json.RawMessage(`{"found":true,"record":{"id":"o1","properties":{"name":"A"}}}`)
				case MethodHostOntologyMutate:
					resp.Result = json.RawMessage(`{"object_id":"o1"}`)
				case MethodHostCASPutStream:
					resp.Result = json.RawMessage(`{"already_exists":false,"upload_url":"http://127.0.0.1/cas","method":"PUT","sha256":"abc"}`)
				default:
					resp.Result = json.RawMessage(`{}`)
				}
			}
			b, _ := marshalFrame(resp)
			_ = tr.WriteFrame(r.Context(), b)
		}
	}))
	defer srv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Use DefaultConfig / RunWithReconnect to verify reconnect-by-default without manual Reconnect:true!
	cfg := DefaultConfig("v012-ext", "0.12.0")
	cfg.Endpoint = "ws" + strings.TrimPrefix(srv.URL, "http")
	cfg.HeartbeatInterval = -1
	cfg.ReconnectInitialDelay = 15 * time.Millisecond
	cfg.ReconnectMaxDelay = 30 * time.Millisecond
	liveClient := New(cfg)
	runDone := make(chan error, 1)
	go func() { runDone <- liveClient.RunWithReconnect(ctx) }()

	deadline := time.Now().Add(3 * time.Second)
	for connCount.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	if connCount.Load() < 2 {
		t.Fatalf("expected default auto-reconnect to reach connection #2, got %d", connCount.Load())
	}
	// Wait briefly for session #2 handshake completion.
	time.Sleep(30 * time.Millisecond)

	tctx := WithTraceparent(ctx, "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01")
	if _, err := liveClient.EventEmit(tctx, extsdk.WireEventEmitParams{EventType: "ext.v012-ext.hi"}); err != nil {
		t.Fatalf("EventEmit: %v", err)
	}
	if _, err := liveClient.HostKVSet(tctx, extsdk.WireHostKVParams{Key: "k", ValueB64: "aGk="}); err != nil {
		t.Fatalf("HostKVSet: %v", err)
	}
	if _, err := liveClient.HostKVGet(tctx, extsdk.WireHostKVParams{Key: "k"}); err != nil {
		t.Fatalf("HostKVGet: %v", err)
	}
	if _, err := liveClient.HostKVDelete(tctx, extsdk.WireHostKVParams{Key: "k"}); err != nil {
		t.Fatalf("HostKVDelete: %v", err)
	}
	if _, err := liveClient.HostFileUploadInline(tctx, extsdk.WireHostFileUploadInlineParams{Filename: "a.txt", MimeType: "text/plain", ContentB64: "aGk="}); err != nil {
		t.Fatalf("HostFileUploadInline: %v", err)
	}
	if _, err := liveClient.HostFilePresignUpload(tctx, extsdk.WireHostFilePresignParams{Filename: "b.bin", MimeType: "application/octet-stream", SizeBytes: 10}); err != nil {
		t.Fatalf("HostFilePresignUpload: %v", err)
	}
	if _, err := liveClient.HostFileCommitUpload(tctx, extsdk.WireHostFileCommitParams{UploadID: "u1"}); err != nil {
		t.Fatalf("HostFileCommitUpload: %v", err)
	}
	if _, err := liveClient.HostLLMInvoke(tctx, extsdk.WireHostLLMInvokeParams{Messages: []extsdk.WireHostLLMMessage{{Role: "user", Content: "hi"}}}); err != nil {
		t.Fatalf("HostLLMInvoke: %v", err)
	}
	if _, err := liveClient.HostCredentialRefresh(tctx, extsdk.WireHostCredentialRefreshParams{CredentialID: "c1"}); err != nil {
		t.Fatalf("HostCredentialRefresh: %v", err)
	}
	if _, err := liveClient.HostVaultPut(tctx, extsdk.WireHostVaultParams{Key: "api_key", Value: "val"}); err != nil {
		t.Fatalf("HostVaultPut: %v", err)
	}
	if _, err := liveClient.HostVaultGet(tctx, extsdk.WireHostVaultParams{Key: "api_key"}); err != nil {
		t.Fatalf("HostVaultGet: %v", err)
	}
	if _, err := liveClient.HostVaultDelete(tctx, extsdk.WireHostVaultParams{Key: "api_key"}); err != nil {
		t.Fatalf("HostVaultDelete: %v", err)
	}
	if _, err := liveClient.HostDBQuery(tctx, extsdk.WireHostDBQueryParams{OrgID: "o1", SQL: "SELECT 1"}); err != nil {
		t.Fatalf("HostDBQuery: %v", err)
	}
	if _, err := liveClient.HostDBExec(tctx, extsdk.WireHostDBExecParams{OrgID: "o1", SQL: "INSERT INTO t VALUES (1)"}); err != nil {
		t.Fatalf("HostDBExec: %v", err)
	}
	if _, err := liveClient.HostDBTxBatch(tctx, extsdk.WireHostDBTxBatchParams{OrgID: "o1", Statements: []extsdk.WireHostDBTxStatement{{SQL: "UPDATE t SET a=1"}}}); err != nil {
		t.Fatalf("HostDBTxBatch: %v", err)
	}
	if _, err := liveClient.HostOntologyQuery(tctx, extsdk.OntologyQueryRequest{SpaceSlug: "ops", Namespace: "pm", ObjectType: "task", ResourceType: "task"}); err != nil {
		t.Fatalf("HostOntologyQuery: %v", err)
	}
	if _, err := liveClient.HostOntologyGet(tctx, extsdk.OntologyGetRequest{SpaceSlug: "ops", Namespace: "pm", ObjectType: "task", ResourceType: "task", ObjectID: "o1"}); err != nil {
		t.Fatalf("HostOntologyGet: %v", err)
	}
	if _, err := liveClient.HostOntologyMutate(tctx, extsdk.OntologyMutateRequest{
		SpaceSlug: "ops", Namespace: "pm", ObjectType: "task", ResourceType: "task",
		Operation: extsdk.OntologyMutateCreate, Patch: map[string]any{"title": "hi"},
		Principal: extsdk.Principal{UserID: "u1"},
	}); err != nil {
		t.Fatalf("HostOntologyMutate: %v", err)
	}
	if _, err := liveClient.HostCASPutStream(tctx, extsdk.WireHostCASPutStreamParams{MimeType: "application/pdf", SHA256: strings.Repeat("a", 64), SizeBytes: 10}); err != nil {
		t.Fatalf("HostCASPutStream: %v", err)
	}

	cancel()
	if err := <-runDone; err != nil {
		t.Fatalf("Run returned error on cancel: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(methodsSeen) != 19 {
		t.Fatalf("expected 19 typed Host-RPC calls, got %d (%v)", len(methodsSeen), methodsSeen)
	}
}

func TestCASClient_HeadPutGetDeleteAndOriginPin(t *testing.T) {
	store := map[string][]byte{}
	var mu sync.Mutex
	var gotToken string

	evil := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("cross-origin redirect should never reach evil host")
		w.WriteHeader(http.StatusOK)
	}))
	defer evil.Close()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		gotToken = r.Header.Get(HeaderPluginToken)
		mu.Unlock()
		if strings.HasSuffix(r.URL.Path, strings.Repeat("f", 64)) {
			http.Redirect(w, r, evil.URL+"/steal", http.StatusFound)
			return
		}
		key := r.URL.Path
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case http.MethodHead:
			data, ok := store[key]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("Content-Type", "text/plain")
			w.Header().Set("Content-Length", "5")
			_ = data
			w.WriteHeader(http.StatusOK)
		case http.MethodPut:
			b, err := io.ReadAll(r.Body)
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			store[key] = b
			w.WriteHeader(http.StatusCreated)
		case http.MethodGet:
			data, ok := store[key]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write(data)
		case http.MethodDelete:
			delete(store, key)
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer srv.Close()

	cas, err := NewCASClient(CASClientConfig{BaseURL: srv.URL, Token: "tok-secret"})
	if err != nil {
		t.Fatalf("NewCASClient: %v", err)
	}
	payload := []byte("hello")
	sum := sha256.Sum256(payload)
	hexSum := hex.EncodeToString(sum[:])

	st, err := cas.Head(context.Background(), "org1", hexSum)
	if err != nil || st.Exists {
		t.Fatalf("expected missing object, got %+v err=%v", st, err)
	}
	n, err := cas.Put(context.Background(), "org1", hexSum, "text/plain", bytes.NewReader(payload))
	if err != nil || n != 5 {
		t.Fatalf("CAS Put failed: n=%d err=%v", n, err)
	}
	mu.Lock()
	tokSeen := gotToken
	mu.Unlock()
	if tokSeen != "tok-secret" {
		t.Fatalf("expected plugin token header, got %q", tokSeen)
	}
	// Mismatched hash must fail before completing.
	if _, err := cas.Put(context.Background(), "org1", strings.Repeat("0", 64), "text/plain", bytes.NewReader(payload)); err == nil {
		t.Fatal("expected sha256 mismatch error")
	}
	st, err = cas.Head(context.Background(), "org1", hexSum)
	if err != nil || !st.Exists {
		t.Fatalf("expected existing object, got %+v err=%v", st, err)
	}
	rc, ct, err := cas.Get(context.Background(), "org1", hexSum)
	if err != nil {
		t.Fatalf("CAS Get failed: %v", err)
	}
	gotBody, _ := io.ReadAll(rc)
	rc.Close()
	if string(gotBody) != "hello" || ct != "text/plain" {
		t.Fatalf("CAS Get mismatch: body=%q ct=%q", gotBody, ct)
	}
	// Cross-origin redirect must be blocked!
	if _, _, err := cas.Get(context.Background(), "org1", strings.Repeat("f", 64)); err == nil {
		t.Fatal("expected cross-origin redirect to be blocked")
	}
	if err := cas.Delete(context.Background(), "org1", hexSum); err != nil {
		t.Fatalf("CAS Delete failed: %v", err)
	}
}
