package wire

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type memHostKV struct {
	mu      sync.Mutex
	entries map[string]HostKVEntry
}

func newMemHostKV() *memHostKV {
	return &memHostKV{entries: make(map[string]HostKVEntry)}
}

func (m *memHostKV) key(orgID, spaceID, pluginSlug, k string) string {
	return orgID + "|" + spaceID + "|" + pluginSlug + "|" + k
}

func (m *memHostKV) Get(_ context.Context, orgID, spaceID, pluginSlug, k string) (*HostKVEntry, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	e, ok := m.entries[m.key(orgID, spaceID, pluginSlug, k)]
	if !ok {
		return nil, false, nil
	}
	cp := e
	return &cp, true, nil
}

func (m *memHostKV) Set(_ context.Context, orgID, spaceID, pluginSlug, k string, v []byte, ttl time.Duration) (*HostKVEntry, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now().UTC()
	var exp *time.Time
	if ttl > 0 {
		t := now.Add(ttl)
		exp = &t
	}
	e := HostKVEntry{Key: k, Value: append([]byte(nil), v...), ExpiresAt: exp, UpdatedAt: now}
	m.entries[m.key(orgID, spaceID, pluginSlug, k)] = e
	return &e, nil
}

func (m *memHostKV) Delete(_ context.Context, orgID, spaceID, pluginSlug, k string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	fk := m.key(orgID, spaceID, pluginSlug, k)
	if _, ok := m.entries[fk]; !ok {
		return false, nil
	}
	delete(m.entries, fk)
	return true, nil
}

type mockLLMInvoker struct {
	mu       sync.Mutex
	lastReq  HostLLMRequest
	calls    int
	response extsdk.WireHostLLMInvokeResult
}

func (m *mockLLMInvoker) Invoke(_ context.Context, req HostLLMRequest) (*extsdk.WireHostLLMInvokeResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls++
	m.lastReq = req
	cp := m.response
	return &cp, nil
}

type mockCredRefresher struct {
	hits  atomic.Int32
	delay time.Duration
	token extsdk.WireHostCredentialRefreshResult
}

func (m *mockCredRefresher) Refresh(ctx context.Context, _, _, credRef string, _ bool) (*extsdk.WireHostCredentialRefreshResult, error) {
	m.hits.Add(1)
	if m.delay > 0 {
		select {
		case <-time.After(m.delay):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	cp := m.token
	if cp.CredentialID == "" {
		cp.CredentialID = credRef
	}
	return &cp, nil
}

type presignBlobStore struct {
	drivers.BlobStore
	presignBase string
}

func (p *presignBlobStore) PresignPut(_ context.Context, key, _ string, _ time.Duration) (string, error) {
	return p.presignBase + "/" + key, nil
}

func newWireTestPair(t *testing.T, hub *Hub, clientHandler HandlerFunc) *Peer {
	t.Helper()
	cServer, cClient := net.Pipe()
	hub.AttachTransport(newUDSTransport(cServer, 0, 0), PeerOptions{})
	clientPeer := NewPeer(newUDSTransport(cClient, 0, 0), PeerOptions{Handler: clientHandler})
	t.Cleanup(func() { _ = clientPeer.Close() })
	return clientPeer
}

func registerTestPlugin(t *testing.T, client *Peer, slug string, emits []string, scopes []string) {
	t.Helper()
	reg := RegisterParams{
		PluginSlug: slug,
		Version:    "1.0.0",
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "org.fdbase." + slug,
			Slug:          slug,
			Version:       "1.0.0",
			Name:          map[string]string{"en": slug},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
			Events:        &extsdk.EventHooks{Emits: emits},
			Permissions:   extsdk.Permissions{Scopes: scopes},
		},
	}
	raw, _ := json.Marshal(reg)
	if _, _, err := client.Call(context.Background(), MethodPluginRegister, raw); err != nil {
		t.Fatalf("register plugin %q: %v", slug, err)
	}
}

func TestWireV2SupportedMethodsComplete(t *testing.T) {
	supported := SupportedMethods()
	set := make(map[string]bool, len(supported))
	for _, m := range supported {
		set[m] = true
		if !IsSupportedMethod(m) {
			t.Errorf("IsSupportedMethod(%q) = false", m)
		}
	}
	for _, want := range extsdk.WireV2EcosystemMethods() {
		if !set[want] {
			t.Errorf("SupportedMethods missing required method %q", want)
		}
		if !IsSupportedMethod(want) {
			t.Errorf("IsSupportedMethod(%q) = false", want)
		}
	}
}

func TestHostRPCGateway_EventEmitKVFileLLMCredentialAndTriggers(t *testing.T) {
	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	localCAS, err := drivers.NewLocalCASBlobStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}
	defer func() { _ = localCAS.Close() }()
	bs := &presignBlobStore{BlobStore: localCAS, presignBase: "https://storage.example/upload"}

	kv := newMemHostKV()
	llm := &mockLLMInvoker{
		response: extsdk.WireHostLLMInvokeResult{
			Content:      `{"summary":"ok"}`,
			FinishReason: "stop",
			Usage:        extsdk.WireHostLLMUsage{PromptTokens: 10, CompletionTokens: 5, TotalTokens: 15, Model: "gpt-4o-mini"},
		},
	}
	credRefresher := &mockCredRefresher{
		delay: 40 * time.Millisecond,
		token: extsdk.WireHostCredentialRefreshResult{
			AccessToken: "ya29.short_lived_token",
			TokenType:   "Bearer",
			ExpiresAt:   time.Now().UTC().Add(time.Hour),
			Scope:       "read:all",
		},
	}

	verifyToken := func(tok string) (HostRunTokenClaims, error) {
		switch tok {
		case "valid-token":
			return HostRunTokenClaims{
				RunID:       "run-1",
				OrgID:       "org-1",
				UserID:      "user-1",
				SpaceID:     "space-1",
				ModelPolicy: "any",
				Scopes:      []string{"host:*", "event:emit"},
			}, nil
		case "limited-token":
			return HostRunTokenClaims{
				RunID:   "run-2",
				OrgID:   "org-1",
				SpaceID: "space-1",
				Scopes:  []string{"host:kv"},
			}, nil
		case "deep-token":
			return HostRunTokenClaims{
				RunID:   "run-3",
				OrgID:   "org-1",
				SpaceID: "space-1",
				Scopes:  []string{"*"},
				Depth:   3,
			}, nil
		case "empty-scope-token":
			return HostRunTokenClaims{
				RunID:   "run-4",
				OrgID:   "org-1",
				SpaceID: "space-1",
				Scopes:  nil,
			}, nil
		case "org-only-token":
			return HostRunTokenClaims{
				RunID:   "run-5",
				OrgID:   "org-1",
				SpaceID: "",
				Scopes:  []string{"host:file"},
			}, nil
		default:
			return HostRunTokenClaims{}, errors.New("bad token")
		}
	}

	gw := NewHostRPCGateway(HostRPCConfig{
		EventBus:              bus,
		BlobStore:             bs,
		VerifyRunToken:        verifyToken,
		KV:                    kv,
		LLM:                   llm,
		Credentials:           credRefresher,
		MaxDepth:              3,
		MaxEventRatePerMinute: 3,
	})
	defer func() { _ = gw.Close() }()

	hub := NewHub(HubOptions{HostRPC: gw})
	defer func() { _ = hub.Close() }()

	// 1. Unregistered peer must be rejected on host RPCs.
	unregClient := newWireTestPair(t, hub, nil)
	rawEmit, _ := json.Marshal(extsdk.WireEventEmitParams{EventType: "ext.dify.fired"})
	if _, _, err := unregClient.Call(context.Background(), MethodEventEmit, rawEmit); err == nil {
		t.Fatal("expected unregistered peer event.emit to be rejected")
	}

	// Register plugin with LLM permission and trigger/options handlers.
	pluginClient := newWireTestPair(t, hub, func(_ context.Context, method string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
		switch method {
		case MethodTriggerEnable:
			var p extsdk.WireTriggerLifecycleParams
			_ = json.Unmarshal(params, &p)
			b, _ := json.Marshal(extsdk.WireTriggerLifecycleResult{OK: true, TriggerID: p.TriggerID, SubscriptionID: "sub-1"})
			return b, nil, nil
		case MethodTriggerDisable:
			var p extsdk.WireTriggerLifecycleParams
			_ = json.Unmarshal(params, &p)
			b, _ := json.Marshal(extsdk.WireTriggerLifecycleResult{OK: true, TriggerID: p.TriggerID})
			return b, nil, nil
		case MethodTriggerPoll:
			b, _ := json.Marshal(extsdk.WireTriggerPollResult{
				Events:     []extsdk.WireTriggerPollEvent{{EventType: "ext.ext-dify.new_item", DedupeKey: "k1", Payload: json.RawMessage(`{"id":1}`)}},
				NextCursor: map[string]any{"offset": 10},
			})
			return b, nil, nil
		case MethodToolOptions:
			b, _ := json.Marshal(extsdk.WireToolOptionsResult{
				Options: []extsdk.WireToolOptionItem{{Label: "General", Value: "C01"}},
			})
			return b, nil, nil
		default:
			return nil, nil, &RPCError{Code: CodeMethodNotFound, Message: method}
		}
	})
	registerTestPlugin(t, pluginClient, "ext-dify", []string{"ext.ext-dify.webhook_received", "ext.ext-dify.loop"}, []string{"model:llm"})

	// Register a second plugin WITHOUT model:llm permission.
	noLLMClient := newWireTestPair(t, hub, nil)
	registerTestPlugin(t, noLLMClient, "ext-limited", []string{"ext.ext-limited.ping"}, nil)

	// 2. event.emit positive + namespace spoofing + undeclared + depth + rate-limit checks.
	var received []drivers.Event
	var recvMu sync.Mutex
	sub, err := bus.Subscribe("ext.ext-dify.*", func(_ context.Context, evt drivers.Event) {
		recvMu.Lock()
		received = append(received, evt)
		recvMu.Unlock()
	})
	if err != nil {
		t.Fatalf("subscribe: %v", err)
	}
	defer sub.Unsubscribe()

	callRPC := func(c *Peer, method string, body any) (json.RawMessage, error) {
		b, _ := json.Marshal(body)
		res, _, err := c.Call(context.Background(), method, b)
		return res, err
	}

	// Empty Scopes on RunToken must fail-closed across all scope-gated Host-RPC & event.emit methods.
	if _, err := callRPC(pluginClient, MethodEventEmit, extsdk.WireEventEmitParams{
		EventType: "ext.ext-dify.webhook_received",
		RunToken:  "empty-scope-token",
	}); err == nil {
		t.Fatal("expected empty-scope run_token event.emit to be rejected (fail-closed)")
	}
	if _, err := callRPC(pluginClient, MethodHostKVSet, extsdk.WireHostKVParams{
		RunToken: "empty-scope-token",
		Key:      "k",
		ValueB64: base64.StdEncoding.EncodeToString([]byte("x")),
	}); err == nil {
		t.Fatal("expected empty-scope run_token host.kv.set to be rejected (fail-closed)")
	}
	if _, err := callRPC(pluginClient, MethodHostFileUploadInline, extsdk.WireHostFileUploadInlineParams{
		RunToken:   "empty-scope-token",
		Filename:   "a.txt",
		MimeType:   "text/plain",
		ContentB64: base64.StdEncoding.EncodeToString([]byte("x")),
	}); err == nil {
		t.Fatal("expected empty-scope run_token host.file.upload_inline to be rejected (fail-closed)")
	}
	if _, err := callRPC(pluginClient, MethodHostLLMInvoke, extsdk.WireHostLLMInvokeParams{
		RunToken: "empty-scope-token",
		Messages: []extsdk.WireHostLLMMessage{{Role: "user", Content: "hi"}},
	}); err == nil {
		t.Fatal("expected empty-scope run_token host.llm.invoke to be rejected (fail-closed)")
	}
	if _, err := callRPC(pluginClient, MethodHostCredentialRefresh, extsdk.WireHostCredentialRefreshParams{
		RunToken:     "empty-scope-token",
		CredentialID: "cred-oauth-1",
	}); err == nil {
		t.Fatal("expected empty-scope run_token host.credential.refresh to be rejected (fail-closed)")
	}

	// Cross-plugin spoofing must fail.
	if _, err := callRPC(pluginClient, MethodEventEmit, extsdk.WireEventEmitParams{EventType: "ext.other-plugin.hijack"}); err == nil {
		t.Fatal("expected cross-plugin event_type to be rejected")
	}
	if _, err := callRPC(pluginClient, MethodEventEmit, extsdk.WireEventEmitParams{EventType: "approval.decided"}); err == nil {
		t.Fatal("expected core event_type to be rejected")
	}
	// Undeclared emit on ext-limited must fail.
	if _, err := callRPC(noLLMClient, MethodEventEmit, extsdk.WireEventEmitParams{EventType: "ext.ext-limited.undeclared"}); err == nil {
		t.Fatal("expected undeclared manifest event_type to be rejected")
	}
	// Depth >= MaxDepth must fail.
	if _, err := callRPC(pluginClient, MethodEventEmit, extsdk.WireEventEmitParams{EventType: "ext.ext-dify.loop", Depth: 3}); err == nil {
		t.Fatal("expected event.emit depth >= max_depth to be rejected")
	}

	// Valid event.emit up to rate limit (3/min), 4th fails.
	for i := 0; i < 3; i++ {
		resRaw, err := callRPC(pluginClient, MethodEventEmit, extsdk.WireEventEmitParams{
			EventType: "ext.ext-dify.webhook_received",
			RunToken:  "valid-token",
			DedupeKey: "dk-1",
			Payload:   json.RawMessage(`{"msg":"hi"}`),
		})
		if err != nil {
			t.Fatalf("event.emit[%d] failed: %v", i, err)
		}
		var emitRes extsdk.WireEventEmitResult
		_ = json.Unmarshal(resRaw, &emitRes)
		if !emitRes.Accepted || emitRes.EventID == "" {
			t.Fatalf("unexpected event.emit result: %+v", emitRes)
		}
	}
	if _, err := callRPC(pluginClient, MethodEventEmit, extsdk.WireEventEmitParams{
		EventType: "ext.ext-dify.webhook_received",
		RunToken:  "valid-token",
	}); err == nil {
		t.Fatal("expected 4th event.emit in same minute to hit rate limit")
	}
	recvMu.Lock()
	if len(received) != 3 || received[0].Source != "ext:ext-dify" || received[0].OrgID != "org-1" || received[0].SpaceID != "space-1" {
		t.Fatalf("unexpected published events: %+v", received)
	}
	recvMu.Unlock()

	// 3. host.kv.{set,get,delete} + space mismatch + 1 MiB cap.
	if _, err := callRPC(pluginClient, MethodHostKVSet, extsdk.WireHostKVParams{
		RunToken: "valid-token",
		SpaceID:  "space-other",
		Key:      "k",
		ValueB64: base64.StdEncoding.EncodeToString([]byte("x")),
	}); err == nil {
		t.Fatal("expected cross-space kv.set to be rejected")
	}
	if _, err := callRPC(pluginClient, MethodHostKVSet, extsdk.WireHostKVParams{
		RunToken: "valid-token",
		Key:      "too-big",
		ValueB64: base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("a"), extsdk.WireMaxKVValueBytes+1)),
	}); err == nil {
		t.Fatal("expected > 1 MiB kv.set to be rejected")
	}

	if _, err := callRPC(pluginClient, MethodHostKVSet, extsdk.WireHostKVParams{
		RunToken: "valid-token",
		ScopeKey: "tool-a",
		Key:      "cursor",
		ValueB64: base64.StdEncoding.EncodeToString([]byte("state-42")),
		TTLSec:   60,
	}); err != nil {
		t.Fatalf("host.kv.set failed: %v", err)
	}
	kvGetRaw, err := callRPC(pluginClient, MethodHostKVGet, extsdk.WireHostKVParams{
		RunToken: "valid-token",
		ScopeKey: "tool-a",
		Key:      "cursor",
	})
	if err != nil {
		t.Fatalf("host.kv.get failed: %v", err)
	}
	var kvRes extsdk.WireHostKVResult
	_ = json.Unmarshal(kvGetRaw, &kvRes)
	gotVal, _ := base64.StdEncoding.DecodeString(kvRes.ValueB64)
	if !kvRes.Found || string(gotVal) != "state-42" {
		t.Fatalf("host.kv.get mismatch: %+v", kvRes)
	}
	// Other plugin cannot read ext-dify's KV even with same token.
	otherKVRaw, err := callRPC(noLLMClient, MethodHostKVGet, extsdk.WireHostKVParams{
		RunToken: "valid-token",
		ScopeKey: "tool-a",
		Key:      "cursor",
	})
	if err != nil {
		t.Fatalf("other plugin host.kv.get error: %v", err)
	}
	var otherKVRes extsdk.WireHostKVResult
	_ = json.Unmarshal(otherKVRaw, &otherKVRes)
	if otherKVRes.Found {
		t.Fatal("expected plugin isolation to prevent cross-plugin KV read")
	}
	delRaw, err := callRPC(pluginClient, MethodHostKVDelete, extsdk.WireHostKVParams{
		RunToken: "valid-token",
		ScopeKey: "tool-a",
		Key:      "cursor",
	})
	if err != nil {
		t.Fatalf("host.kv.delete failed: %v", err)
	}
	var delRes extsdk.WireHostKVResult
	_ = json.Unmarshal(delRaw, &delRes)
	if !delRes.Deleted {
		t.Fatalf("expected deleted=true, got %+v", delRes)
	}

	// 4. host.file.upload_inline (<= 4 MiB cap + filename/mime/sha256 safety) & presign+commit.
	sampleBytes := []byte("hello-inline-pdf")
	sampleSum := sha256.Sum256(sampleBytes)
	sampleHex := hex.EncodeToString(sampleSum[:])

	upRaw, err := callRPC(pluginClient, MethodHostFileUploadInline, extsdk.WireHostFileUploadInlineParams{
		RunToken:   "valid-token",
		Filename:   "report.pdf",
		MimeType:   "application/pdf",
		ContentB64: base64.StdEncoding.EncodeToString(sampleBytes),
		SHA256:     sampleHex,
	})
	if err != nil {
		t.Fatalf("host.file.upload_inline failed: %v", err)
	}
	var upRes extsdk.WireHostFileUploadResult
	_ = json.Unmarshal(upRaw, &upRes)
	if upRes.SHA256 != sampleHex || upRes.SizeBytes != int64(len(sampleBytes)) || !strings.HasPrefix(upRes.URI, "fdb://space-1/ext:ext-dify/blob/") {
		t.Fatalf("unexpected inline upload result: %+v", upRes)
	}

	// Over 4 MiB inline must be rejected!
	if _, err := callRPC(pluginClient, MethodHostFileUploadInline, extsdk.WireHostFileUploadInlineParams{
		RunToken:   "valid-token",
		Filename:   "huge.bin",
		MimeType:   "application/octet-stream",
		ContentB64: base64.StdEncoding.EncodeToString(make([]byte, MaxInlineFileBytes+1)),
	}); err == nil {
		t.Fatal("expected > 4 MiB host.file.upload_inline to be rejected")
	}
	// Traversal filename & CRLF MIME must be rejected!
	if _, err := callRPC(pluginClient, MethodHostFileUploadInline, extsdk.WireHostFileUploadInlineParams{
		RunToken:   "valid-token",
		Filename:   "../etc/passwd",
		MimeType:   "text/plain",
		ContentB64: base64.StdEncoding.EncodeToString([]byte("x")),
	}); err == nil {
		t.Fatal("expected traversal filename to be rejected")
	}
	if _, err := callRPC(pluginClient, MethodHostFileUploadInline, extsdk.WireHostFileUploadInlineParams{
		RunToken:   "valid-token",
		Filename:   "ok.txt",
		MimeType:   "text/plain\r\nX-Evil: 1",
		ContentB64: base64.StdEncoding.EncodeToString([]byte("x")),
	}); err == nil {
		t.Fatal("expected CRLF mime_type to be rejected")
	}

	// Two-phase presign_upload -> out-of-band Put -> commit.
	bigPayload := bytes.Repeat([]byte("Z"), 64*1024)
	bigSum := sha256.Sum256(bigPayload)
	bigHex := hex.EncodeToString(bigSum[:])

	presignRaw, err := callRPC(pluginClient, MethodHostFilePresignUpload, extsdk.WireHostFilePresignParams{
		RunToken:  "valid-token",
		Filename:  "archive.bin",
		MimeType:  "application/octet-stream",
		SizeBytes: int64(len(bigPayload)),
		SHA256:    bigHex,
	})
	if err != nil {
		t.Fatalf("host.file.presign_upload failed: %v", err)
	}
	var presignRes extsdk.WireHostFilePresignResult
	_ = json.Unmarshal(presignRaw, &presignRes)
	if presignRes.UploadID == "" || presignRes.UploadURL == "" || presignRes.BlobKey == "" {
		t.Fatalf("unexpected presign result: %+v", presignRes)
	}
	// Simulate sidecar out-of-band PUT into object storage.
	if _, err := bs.Put(context.Background(), presignRes.BlobKey, bytes.NewReader(bigPayload), int64(len(bigPayload)), "application/octet-stream"); err != nil {
		t.Fatalf("simulate out-of-band put: %v", err)
	}
	// Another plugin cannot commit ext-dify's upload_id.
	if _, err := callRPC(noLLMClient, MethodHostFileCommit, extsdk.WireHostFileCommitParams{
		RunToken: "valid-token",
		UploadID: presignRes.UploadID,
	}); err == nil {
		t.Fatal("expected cross-plugin host.file.commit to be rejected")
	}
	// Org-level token with empty SpaceID cannot commit a space-scoped upload_id (strict SpaceID equality).
	if _, err := callRPC(pluginClient, MethodHostFileCommit, extsdk.WireHostFileCommitParams{
		RunToken: "org-only-token",
		UploadID: presignRes.UploadID,
	}); err == nil {
		t.Fatal("expected org-only (empty SpaceID) host.file.commit against space-1 upload_id to be rejected")
	}
	// Reverse: space-scoped token cannot commit an org-only (empty SpaceID) upload_id.
	orgPresignRaw, err := callRPC(pluginClient, MethodHostFilePresignUpload, extsdk.WireHostFilePresignParams{
		RunToken:  "org-only-token",
		Filename:  "org-archive.bin",
		MimeType:  "application/octet-stream",
		SizeBytes: int64(len(bigPayload)),
		SHA256:    bigHex,
	})
	if err != nil {
		t.Fatalf("org-only host.file.presign_upload failed: %v", err)
	}
	var orgPresignRes extsdk.WireHostFilePresignResult
	_ = json.Unmarshal(orgPresignRaw, &orgPresignRes)
	if _, err := bs.Put(context.Background(), orgPresignRes.BlobKey, bytes.NewReader(bigPayload), int64(len(bigPayload)), "application/octet-stream"); err != nil {
		t.Fatalf("simulate out-of-band org put: %v", err)
	}
	if _, err := callRPC(pluginClient, MethodHostFileCommit, extsdk.WireHostFileCommitParams{
		RunToken: "valid-token",
		UploadID: orgPresignRes.UploadID,
	}); err == nil {
		t.Fatal("expected space-scoped host.file.commit against org-only upload_id to be rejected")
	}
	if _, err := callRPC(pluginClient, MethodHostFileCommit, extsdk.WireHostFileCommitParams{
		RunToken: "org-only-token",
		UploadID: orgPresignRes.UploadID,
		SHA256:   bigHex,
	}); err != nil {
		t.Fatalf("matching org-only host.file.commit failed: %v", err)
	}
	commitRaw, err := callRPC(pluginClient, MethodHostFileCommit, extsdk.WireHostFileCommitParams{
		RunToken: "valid-token",
		UploadID: presignRes.UploadID,
		SHA256:   bigHex,
	})
	if err != nil {
		t.Fatalf("host.file.commit failed: %v", err)
	}
	var commitRes extsdk.WireHostFileUploadResult
	_ = json.Unmarshal(commitRaw, &commitRes)
	if commitRes.SHA256 != bigHex || commitRes.SizeBytes != int64(len(bigPayload)) {
		t.Fatalf("unexpected commit result: %+v", commitRes)
	}
	// Replay commit must fail.
	if _, err := callRPC(pluginClient, MethodHostFileCommit, extsdk.WireHostFileCommitParams{
		RunToken: "valid-token",
		UploadID: presignRes.UploadID,
	}); err == nil {
		t.Fatal("expected replay host.file.commit to be rejected")
	}

	// 5. host.llm.invoke permission + scope + depth guard + happy path.
	if _, err := callRPC(noLLMClient, MethodHostLLMInvoke, extsdk.WireHostLLMInvokeParams{
		RunToken: "valid-token",
		Messages: []extsdk.WireHostLLMMessage{{Role: "user", Content: "hi"}},
	}); err == nil {
		t.Fatal("expected plugin without model:llm permission to be rejected")
	}
	if _, err := callRPC(pluginClient, MethodHostLLMInvoke, extsdk.WireHostLLMInvokeParams{
		RunToken: "limited-token",
		Messages: []extsdk.WireHostLLMMessage{{Role: "user", Content: "hi"}},
	}); err == nil {
		t.Fatal("expected run_token without host:llm scope to be rejected")
	}
	if _, err := callRPC(pluginClient, MethodHostLLMInvoke, extsdk.WireHostLLMInvokeParams{
		RunToken: "deep-token",
		Messages: []extsdk.WireHostLLMMessage{{Role: "user", Content: "hi"}},
	}); err == nil {
		t.Fatal("expected host.llm.invoke exceeding MaxDepth to be rejected")
	}

	llmRaw, err := callRPC(pluginClient, MethodHostLLMInvoke, extsdk.WireHostLLMInvokeParams{
		RunToken:  "valid-token",
		ModelHint: "fast",
		Messages:  []extsdk.WireHostLLMMessage{{Role: "user", Content: "summarize"}},
		MaxTokens: 128,
	})
	if err != nil {
		t.Fatalf("host.llm.invoke failed: %v", err)
	}
	var llmRes extsdk.WireHostLLMInvokeResult
	_ = json.Unmarshal(llmRaw, &llmRes)
	if llmRes.Content != `{"summary":"ok"}` || llm.lastReq.OrgID != "org-1" || llm.lastReq.SpaceID != "space-1" || llm.lastReq.Depth != 1 {
		t.Fatalf("unexpected llm invoke result=%+v req=%+v", llmRes, llm.lastReq)
	}

	// 6. host.credential.refresh singleflight storm protection (16 concurrent callers -> 1 refresh).
	var wg sync.WaitGroup
	errs := make(chan error, 16)
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			raw, err := callRPC(pluginClient, MethodHostCredentialRefresh, extsdk.WireHostCredentialRefreshParams{
				RunToken:     "valid-token",
				CredentialID: "cred-oauth-1",
				ForceRefresh: true,
			})
			if err != nil {
				errs <- err
				return
			}
			if strings.Contains(string(raw), "client_secret") || strings.Contains(string(raw), "refresh_token") {
				errs <- errors.New("secret field leaked in host.credential.refresh response")
				return
			}
			var cr extsdk.WireHostCredentialRefreshResult
			if err := json.Unmarshal(raw, &cr); err != nil || cr.AccessToken != "ya29.short_lived_token" {
				errs <- errors.New("unexpected credential refresh payload")
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent credential refresh failed: %v", err)
	}
	if hits := credRefresher.hits.Load(); hits != 1 {
		t.Fatalf("singleflight storm protection failed: expected 1 upstream refresh, got %d", hits)
	}

	// 7. Host -> Plugin: trigger.enable, trigger.poll, trigger.disable, tool.options.
	enRes, err := hub.EnableTrigger(context.Background(), "ext-dify", extsdk.WireTriggerLifecycleParams{
		WorkflowID: "wf-1",
		TriggerID:  "trg-1",
		WebhookURL: "https://fdbase.example/hooks/trg-1",
	})
	if err != nil || !enRes.OK || enRes.SubscriptionID != "sub-1" {
		t.Fatalf("EnableTrigger failed: res=%+v err=%v", enRes, err)
	}
	pollRes, err := hub.PollTrigger(context.Background(), "ext-dify", extsdk.WireTriggerPollParams{
		WorkflowID: "wf-1",
		TriggerID:  "trg-1",
	})
	if err != nil || len(pollRes.Events) != 1 || pollRes.NextCursor["offset"] != float64(10) {
		t.Fatalf("PollTrigger failed: res=%+v err=%v", pollRes, err)
	}
	disRes, err := hub.DisableTrigger(context.Background(), "ext-dify", extsdk.WireTriggerLifecycleParams{
		WorkflowID: "wf-1",
		TriggerID:  "trg-1",
	})
	if err != nil || !disRes.OK {
		t.Fatalf("DisableTrigger failed: res=%+v err=%v", disRes, err)
	}
	optRes, err := hub.FetchToolOptions(context.Background(), "ext-dify", extsdk.WireToolOptionsParams{
		ToolName:  "dify__slack__send",
		FieldName: "channel_id",
	})
	if err != nil || len(optRes.Options) != 1 || optRes.Options[0].Value != "C01" {
		t.Fatalf("FetchToolOptions failed: res=%+v err=%v", optRes, err)
	}
}

func TestHostRPCGateway_PresignUnavailableFallback(t *testing.T) {
	localCAS, err := drivers.NewLocalCASBlobStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}
	defer func() { _ = localCAS.Close() }()

	gw := NewHostRPCGateway(HostRPCConfig{
		BlobStore: localCAS,
		VerifyRunToken: func(string) (HostRunTokenClaims, error) {
			return HostRunTokenClaims{OrgID: "org-1", SpaceID: "sp-1", Scopes: []string{"host:file"}}, nil
		},
	})
	hub := NewHub(HubOptions{HostRPC: gw})
	defer func() { _ = hub.Close() }()

	client := newWireTestPair(t, hub, nil)
	registerTestPlugin(t, client, "ext-local", nil, nil)

	raw, _ := json.Marshal(extsdk.WireHostFilePresignParams{
		RunToken:  "tok",
		Filename:  "big.bin",
		MimeType:  "application/octet-stream",
		SizeBytes: 5 << 20,
	})
	_, _, err = client.Call(context.Background(), MethodHostFilePresignUpload, raw)
	if err == nil || !strings.Contains(err.Error(), "presigned upload unavailable") {
		t.Fatalf("expected presigned upload unavailable error, got %v", err)
	}
	// Verify LocalCAS upload_inline works without S3.
	upRaw, _ := json.Marshal(extsdk.WireHostFileUploadInlineParams{
		RunToken:   "tok",
		Filename:   "small.txt",
		MimeType:   "text/plain",
		ContentB64: base64.StdEncoding.EncodeToString([]byte("small")),
	})
	res, _, err := client.Call(context.Background(), MethodHostFileUploadInline, upRaw)
	if err != nil {
		t.Fatalf("LocalCAS upload_inline failed: %v", err)
	}
	var out extsdk.WireHostFileUploadResult
	_ = json.Unmarshal(res, &out)
	rc, _, err := localCAS.Get(context.Background(), out.BlobKey)
	if err != nil {
		t.Fatalf("LocalCAS Get stored blob: %v", err)
	}
	got, _ := io.ReadAll(rc)
	_ = rc.Close()
	if string(got) != "small" {
		t.Fatalf("stored blob mismatch: got %q", got)
	}
}
