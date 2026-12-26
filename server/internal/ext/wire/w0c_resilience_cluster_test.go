package wire_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

type sharedMemoryApprovalStore struct {
	mu   sync.RWMutex
	recs map[string]extwire.ApprovalOwnershipRecord
}

func newSharedMemoryApprovalStore() *sharedMemoryApprovalStore {
	return &sharedMemoryApprovalStore{recs: make(map[string]extwire.ApprovalOwnershipRecord)}
}

func (s *sharedMemoryApprovalStore) SaveApprovalOwner(_ context.Context, rec extwire.ApprovalOwnershipRecord) error {
	s.mu.Lock()
	s.recs[rec.ApprovalID] = rec
	s.mu.Unlock()
	return nil
}

func (s *sharedMemoryApprovalStore) LookupApprovalOwner(_ context.Context, approvalID string) (extwire.ApprovalOwnershipRecord, bool, error) {
	s.mu.RLock()
	rec, ok := s.recs[approvalID]
	s.mu.RUnlock()
	return rec, ok, nil
}

func (s *sharedMemoryApprovalStore) DeleteApprovalOwner(_ context.Context, approvalID string) error {
	s.mu.Lock()
	delete(s.recs, approvalID)
	s.mu.Unlock()
	return nil
}

func (s *sharedMemoryApprovalStore) DeleteApprovalOwnersByPlugin(_ context.Context, pluginSlug string) error {
	s.mu.Lock()
	for id, rec := range s.recs {
		if rec.PluginSlug == pluginSlug {
			delete(s.recs, id)
		}
	}
	s.mu.Unlock()
	return nil
}

func buildHostWireMux(c *extruntime.Container, hub *extwire.Hub) *http.ServeMux {
	mux := http.NewServeMux()
	mux.Handle("/api/v1/ext/wire/ws", extwire.WSHandler(hub, func(r *http.Request) (string, error) {
		if extwire.ExtractPluginToken(r) == "" {
			return "", extwire.ErrUnauthorized
		}
		return strings.TrimSpace(r.URL.Query().Get("slug")), nil
	}, extwire.PeerOptions{}))
	mux.HandleFunc(extwire.InternalClusterWireRPCPath, hub.ClusterRPCHandler())
	mux.Handle("/apps/", c.Router())
	mux.Handle("/api/v1/ext/routes/", c.Router())
	return mux
}

func TestW0CHTTPInvokeBinary413IdempotencyAndRouteTimeouts(t *testing.T) {
	c := extruntime.NewContainer()
	reg := registry.New()
	hub := extwire.NewHub(extwire.HubOptions{})
	hub.BindRuntime(extwire.BindOptions{Container: c, Registry: reg})
	t.Cleanup(func() { _ = hub.Close() })

	srv := httptest.NewServer(buildHostWireMux(c, hub))
	t.Cleanup(srv.Close)

	manifest := &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase.workspace-meetings",
		Slug:          "workspace-meetings",
		Name:          map[string]string{"en": "Meetings"},
		Version:       "0.12.0",
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:          extsdk.TierSidecar,
			Transport:     extsdk.TransportReverseWS,
			RPCTimeoutSec: 1,
			RouteTimeouts: map[string]int{"/transcribe": 5},
		},
	}

	rawAudio := []byte{0xff, 0xd8, 0xff, 0x00, 0xfe, 0x80, 'O', 'g', 'g', 'S', 0x00, 0x9f}

	cli := wireclient.New(wireclient.Config{
		Slug:      "workspace-meetings",
		Version:   "0.12.0",
		Transport: string(extsdk.TransportReverseWS),
		Endpoint:  "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/ext/wire/ws?slug=workspace-meetings",
		Token:     "tok-meetings",
		Manifest:  manifest,
	})
	cli.HandleHTTP(func(ctx context.Context, req wireclient.HTTPInvokeParams) (wireclient.HTTPInvokeResult, error) {
		switch req.Path {
		case "/upload-b64":
			decoded, err := req.DecodeBody()
			if err != nil {
				return wireclient.TextResponse(400, "text/plain", err.Error()), nil
			}
			if !bytes.Equal(decoded, rawAudio) {
				return wireclient.TextResponse(422, "text/plain", "corrupted binary"), nil
			}
			res := wireclient.BinaryResponse(200, "application/octet-stream", decoded)
			res.Headers["X-Echo-IdempotencyKey"] = req.IdempotencyKey
			return res, nil
		case "/transcribe":
			select {
			case <-time.After(1150 * time.Millisecond):
				return wireclient.TextResponse(200, "application/json", `{"transcript":"hello world"}`), nil
			case <-ctx.Done():
				return wireclient.HTTPInvokeResult{}, ctx.Err()
			}
		default:
			return wireclient.HTTPInvokeResult{StatusCode: 404}, nil
		}
	})

	runCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = cli.Run(runCtx) }()
	select {
	case <-cli.Ready():
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for wireclient Ready")
	}

	// 1. Binary body lossless roundtrip (zero \ufffd corruption) + auto-injected X-Idempotency-Key.
	resp, err := http.Post(srv.URL+"/api/v1/ext/routes/workspace-meetings/upload-b64", "application/octet-stream", bytes.NewReader(rawAudio))
	if err != nil {
		t.Fatalf("POST /upload-b64: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !bytes.Equal(body, rawAudio) {
		t.Fatalf("expected 200 and exact binary roundtrip, got %d (%x vs %x)", resp.StatusCode, body, rawAudio)
	}
	if strings.TrimSpace(resp.Header.Get("X-Echo-IdempotencyKey")) == "" {
		t.Fatal("expected write request to auto-inject X-Idempotency-Key when absent")
	}

	// 2. Caller-provided X-Idempotency-Key is preserved verbatim.
	reqCustom, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/ext/routes/workspace-meetings/upload-b64", bytes.NewReader(rawAudio))
	reqCustom.Header.Set("X-Idempotency-Key", "idem-client-fixed-123")
	respCustom, err := http.DefaultClient.Do(reqCustom)
	if err != nil {
		t.Fatalf("POST with custom idempotency key: %v", err)
	}
	_ = respCustom.Body.Close()
	if got := respCustom.Header.Get("X-Echo-IdempotencyKey"); got != "idem-client-fixed-123" {
		t.Fatalf("expected preserved idempotency key idem-client-fixed-123, got %q", got)
	}

	// 3. Payload > 4 MiB hard-returns 413 Request Entity Too Large (never silently truncated).
	oversized := bytes.Repeat([]byte("A"), int(extwire.MaxInlineFileBytes)+1024)
	resp413, err := http.Post(srv.URL+"/api/v1/ext/routes/workspace-meetings/upload-b64", "application/octet-stream", bytes.NewReader(oversized))
	if err != nil {
		t.Fatalf("POST oversized: %v", err)
	}
	_ = resp413.Body.Close()
	if resp413.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 Request Entity Too Large for >4MiB inline body, got %d", resp413.StatusCode)
	}

	// 4. Route-level timeout (/transcribe = 5s) overrides plugin's 1s RPCTimeoutSec.
	respTr, err := http.Post(srv.URL+"/api/v1/ext/routes/workspace-meetings/transcribe", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("POST /transcribe: %v", err)
	}
	trBody, _ := io.ReadAll(respTr.Body)
	_ = respTr.Body.Close()
	if respTr.StatusCode != http.StatusOK || !strings.Contains(string(trBody), "hello world") {
		t.Fatalf("expected 200 transcript with extended route timeout, got %d: %s", respTr.StatusCode, string(trBody))
	}
}

func TestW0CHTTPStreamSSEAndReconnect503(t *testing.T) {
	c := extruntime.NewContainer()
	reg := registry.New()
	hub := extwire.NewHub(extwire.HubOptions{})
	hub.BindRuntime(extwire.BindOptions{Container: c, Registry: reg})
	t.Cleanup(func() { _ = hub.Close() })

	srv := httptest.NewServer(buildHostWireMux(c, hub))
	t.Cleanup(srv.Close)

	streamCanceled := make(chan struct{})
	cli := wireclient.New(wireclient.Config{
		Slug:      "workspace-hub-chat",
		Version:   "0.12.0",
		Transport: string(extsdk.TransportReverseWS),
		Endpoint:  "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/ext/wire/ws?slug=workspace-hub-chat",
		Token:     "tok-chat",
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "fdbase.workspace-hub-chat",
			Slug:          "workspace-hub-chat",
			Name:          map[string]string{"en": "Hub Chat"},
			Version:       "0.12.0",
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
		},
	})
	cli.HandleHTTPStream(func(ctx context.Context, req wireclient.HTTPStreamOpenParams, w wireclient.HTTPStreamWriter) error {
		if err := w.SendHeaders(http.StatusOK, map[string]string{
			"Content-Type": "text/event-stream; charset=utf-8",
		}); err != nil {
			return err
		}
		if err := w.WriteText("event: delta\ndata: {\"seq\":1}\n\n", true); err != nil {
			return err
		}
		if err := w.WriteText("event: delta\ndata: {\"seq\":2}\n\n", true); err != nil {
			return err
		}
		if req.Path == "/stream-hold" {
			<-ctx.Done()
			close(streamCanceled)
			return ctx.Err()
		}
		return nil
	})

	runCtx, cancel := context.WithCancel(context.Background())
	go func() { _ = cli.Run(runCtx) }()
	select {
	case <-cli.Ready():
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for wireclient Ready")
	}

	// Mark plugin as a known managed/bootstrapped sidecar for 503 Retry-After grace on transient drop.
	hub.MarkKnownPlugin("workspace-hub-chat", 10*time.Second)

	// 1. Complete SSE stream receives text/event-stream, anti-buffering headers, and live chunks.
	reqSSE, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/ext/routes/workspace-hub-chat/stream", nil)
	reqSSE.Header.Set("Accept", "text/event-stream")
	respSSE, err := http.DefaultClient.Do(reqSSE)
	if err != nil {
		t.Fatalf("GET /stream: %v", err)
	}
	if ct := respSSE.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("expected text/event-stream Content-Type, got %q", ct)
	}
	if respSSE.Header.Get("X-Accel-Buffering") != "no" {
		t.Fatalf("expected X-Accel-Buffering=no, got %q", respSSE.Header.Get("X-Accel-Buffering"))
	}
	allSSE, _ := io.ReadAll(respSSE.Body)
	_ = respSSE.Body.Close()
	if !strings.Contains(string(allSSE), `"seq":1`) || !strings.Contains(string(allSSE), `"seq":2`) {
		t.Fatalf("unexpected SSE stream payload: %q", string(allSSE))
	}

	// 2. Client disconnect propagates http.stream.close -> cancels sidecar streamCtx promptly.
	holdCtx, holdCancel := context.WithCancel(context.Background())
	reqHold, _ := http.NewRequestWithContext(holdCtx, http.MethodGet, srv.URL+"/api/v1/ext/routes/workspace-hub-chat/stream-hold", nil)
	reqHold.Header.Set("Accept", "text/event-stream")
	respHold, err := http.DefaultClient.Do(reqHold)
	if err != nil {
		t.Fatalf("GET /stream-hold: %v", err)
	}
	reader := bufio.NewReader(respHold.Body)
	line, err := reader.ReadString('\n')
	if err != nil || !strings.Contains(line, "event: delta") {
		t.Fatalf("failed reading initial SSE line: %q (%v)", line, err)
	}
	holdCancel()
	_ = respHold.Body.Close()
	select {
	case <-streamCanceled:
	case <-time.After(3 * time.Second):
		t.Fatal("expected sidecar stream handler context to be canceled upon HTTP client disconnect")
	}

	// 3. Transient sidecar drop on KnownPlugin returns 503 + Retry-After: 2; UnmarkKnownPlugin returns 404.
	cancel()
	_ = cli.Close()
	deadline := time.Now().Add(3 * time.Second)
	for {
		if _, ok := hub.GetPeer("workspace-hub-chat"); !ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("expected peer disconnect")
		}
		time.Sleep(20 * time.Millisecond)
	}

	resp503, err := http.Get(srv.URL + "/api/v1/ext/routes/workspace-hub-chat/stream")
	if err != nil {
		t.Fatalf("GET during reconnect grace: %v", err)
	}
	_ = resp503.Body.Close()
	if resp503.StatusCode != http.StatusServiceUnavailable || resp503.Header.Get("Retry-After") != "2" {
		t.Fatalf("expected 503 + Retry-After=2 during reconnect window, got %d (Retry-After=%q)", resp503.StatusCode, resp503.Header.Get("Retry-After"))
	}

	hub.UnmarkKnownPlugin("workspace-hub-chat")
	resp404, err := http.Get(srv.URL + "/api/v1/ext/routes/workspace-hub-chat/stream")
	if err != nil {
		t.Fatalf("GET after unmark: %v", err)
	}
	_ = resp404.Body.Close()
	if resp404.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 after UnmarkKnownPlugin, got %d", resp404.StatusCode)
	}
}

func TestW0CWorkspaceBareAndPrefixedResolverAndEventPublishIsolation(t *testing.T) {
	c := extruntime.NewContainer()
	reg := registry.New()
	hub := extwire.NewHub(extwire.HubOptions{})
	hub.BindRuntime(extwire.BindOptions{Container: c, Registry: reg})
	t.Cleanup(func() { _ = hub.Close() })

	srv := httptest.NewServer(buildHostWireMux(c, hub))
	t.Cleanup(srv.Close)

	manifest := &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase.workspace-meetings",
		Slug:          "workspace-meetings",
		Name:          map[string]string{"en": "Meetings"},
		Version:       "0.12.0",
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
		Events: &extsdk.EventHooks{
			Emits: []string{
				"ext.workspace-meetings.recording.ready",
				extsdk.EventResourceUpserted,
			},
		},
	}

	cli := wireclient.New(wireclient.Config{
		Slug:              "workspace-meetings",
		Version:           "0.12.0",
		Transport:         string(extsdk.TransportReverseWS),
		Endpoint:          "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/ext/wire/ws?slug=workspace-meetings",
		Token:             "tok-meetings",
		Manifest:          manifest,
		ResourceProviders: []string{"workspace-meetings"},
	})
	cli.HandleResource([]string{"workspace-meetings"}, func(_ context.Context, _ extsdk.Principal, uri string) (*extsdk.ResolvedResource, error) {
		return &extsdk.ResolvedResource{
			URI:      uri,
			Title:    "Weekly Sync",
			MimeType: "application/vnd.fdbase.meeting+json",
		}, nil
	})

	runCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = cli.Run(runCtx) }()
	select {
	case <-cli.Ready():
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for wireclient Ready")
	}

	p := extsdk.Principal{OrgID: "org-1", UserID: "u-1", Role: extsdk.RoleMember}

	// 1. Both bare `fdb://sales/workspace-meetings/meeting/m-1` and `ext:workspace-meetings` resolve!
	for _, rawURI := range []string{
		"fdb://sales/workspace-meetings/meeting/m-1",
		"fdb://sales/ext:workspace-meetings/meeting/m-1",
	} {
		parsedURI, err := extsdk.ParseURI(rawURI)
		if err != nil {
			t.Fatalf("ParseURI(%s): %v", rawURI, err)
		}
		res, err := c.Resolvers().Resolve(context.Background(), p, parsedURI)
		if err != nil || res == nil || res.Title != "Weekly Sync" {
			t.Fatalf("Resolve(%s) = (%+v, %v), want Weekly Sync", rawURI, res, err)
		}
	}

	// 2. Collaborative `resource.upserted` allowed ONLY for plugin's own `fdb://` provider.
	respOK, err := cli.PublishEvent(context.Background(), extsdk.EventPublishRequest{
		Type:       extsdk.EventResourceUpserted,
		OrgID:      "org-1",
		SpaceID:    "sp-1",
		SubjectURI: "fdb://sales/workspace-meetings/meeting/m-1",
		Data:       json.RawMessage(`{"title":"Weekly Sync"}`),
	})
	if err != nil || respOK == nil || !respOK.Accepted {
		t.Fatalf("expected plugin-owned resource.upserted to succeed, got (%+v, %v)", respOK, err)
	}

	// Cross-plugin subject_uri spoofing must be rejected!
	if _, err := cli.PublishEvent(context.Background(), extsdk.EventPublishRequest{
		Type:       extsdk.EventResourceUpserted,
		OrgID:      "org-1",
		SubjectURI: "fdb://sales/workspace-calendar/event/ev-9",
		Data:       json.RawMessage(`{"title":"spoof"}`),
	}); err == nil {
		t.Fatal("expected cross-plugin subject_uri spoofing to be rejected")
	}

	// Host-reserved `vfs.file.deleted` must be rejected!
	if _, err := cli.PublishEvent(context.Background(), extsdk.EventPublishRequest{
		Type:  "vfs.file.deleted",
		OrgID: "org-1",
		Data:  json.RawMessage(`{}`),
	}); err == nil {
		t.Fatal("expected vfs.file.deleted spoofing to be rejected")
	}

	// Event storm recursion depth >= 3 must be rejected!
	if _, err := cli.PublishEvent(context.Background(), extsdk.EventPublishRequest{
		Type:  "ext.workspace-meetings.recording.ready",
		OrgID: "org-1",
		Data:  json.RawMessage(`{"_depth":3}`),
	}); err == nil {
		t.Fatal("expected _depth >= 3 event storm to be rejected")
	}
}

func TestW0CMultiReplicaWireClusterBridge(t *testing.T) {
	leaseStore := extwire.NewMemoryWireLeaseStore()
	approvalStore := newSharedMemoryApprovalStore()
	const clusterSecret = "test-ha-cluster-secret-0123456789abcdef"

	// Replica A (holds physical WebSocket connection to workspace-projects sidecar)
	cA := extruntime.NewContainer()
	regA := registry.New()
	hubA := extwire.NewHub(extwire.HubOptions{})
	hubA.BindRuntime(extwire.BindOptions{Container: cA, Registry: regA})
	hubA.SetApprovalOwnerStore(approvalStore)
	hubA.SetApprovalCreator(func(_ context.Context, _ string, _ extsdk.ApprovalCreateRequest) (*extsdk.ApprovalCreateResponse, error) {
		return &extsdk.ApprovalCreateResponse{
			ApprovalID: "apr-cluster-1",
			Status:     "pending",
		}, nil
	})
	srvA := httptest.NewServer(buildHostWireMux(cA, hubA))
	t.Cleanup(srvA.Close)

	cbA := extwire.AttachClusterBridge(context.Background(), extwire.WireClusterBridgeConfig{
		Hub:               hubA,
		LeaseStore:        leaseStore,
		NodeID:            "node-a",
		SelfPeerURL:       srvA.URL,
		ClusterSecret:     clusterSecret,
		LeaseTTL:          30 * time.Second,
		RenewInterval:     10 * time.Second,
		ReconcileInterval: 50 * time.Millisecond,
	})
	t.Cleanup(func() {
		_ = cbA.Close()
		_ = hubA.Close()
	})

	// Replica B (NO local WS connection; routes via WireClusterBridge Remote Proxy Scope to Replica A!)
	cB := extruntime.NewContainer()
	regB := registry.New()
	hubB := extwire.NewHub(extwire.HubOptions{})
	hubB.BindRuntime(extwire.BindOptions{Container: cB, Registry: regB})
	hubB.SetApprovalOwnerStore(approvalStore)
	srvB := httptest.NewServer(buildHostWireMux(cB, hubB))
	t.Cleanup(srvB.Close)

	cbB := extwire.AttachClusterBridge(context.Background(), extwire.WireClusterBridgeConfig{
		Hub:               hubB,
		LeaseStore:        leaseStore,
		NodeID:            "node-b",
		SelfPeerURL:       srvB.URL,
		ClusterSecret:     clusterSecret,
		LeaseTTL:          30 * time.Second,
		RenewInterval:     10 * time.Second,
		ReconcileInterval: 50 * time.Millisecond,
	})
	t.Cleanup(func() {
		_ = cbB.Close()
		_ = hubB.Close()
	})

	// Connect workspace-projects sidecar ONLY to Replica A.
	manifest := &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase.workspace-projects",
		Slug:          "workspace-projects",
		Name:          map[string]string{"en": "Projects"},
		Version:       "0.12.0",
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
		Provides:      []string{extwire.MethodHTTPInvoke, extwire.CapabilityHTTPAssets},
		UI: &extsdk.ManifestUISpec{
			RenderMode:     extsdk.RenderModeSandboxedIframe,
			Entry:          "/apps/workspace-projects/index.html",
			MobileFallback: string(extsdk.MobileFallbackToneIR),
		},
		UISlots: []extsdk.UISlotContribution{
			{
				ID:    "workspace-projects.nav",
				Slot:  extsdk.UISlotViewRoute,
				Title: map[string]string{"en": "Projects"},
				Entry: "/apps/workspace-projects/index.html",
			},
		},
	}

	decidedCh := make(chan extsdk.ApprovalDecidedNotification, 1)
	cli := wireclient.New(wireclient.Config{
		Slug:              "workspace-projects",
		Version:           "0.12.0",
		Transport:         string(extsdk.TransportReverseWS),
		Endpoint:          "ws" + strings.TrimPrefix(srvA.URL, "http") + "/api/v1/ext/wire/ws?slug=workspace-projects",
		Token:             "tok-projects",
		Manifest:          manifest,
		ResourceProviders: []string{"workspace-projects"},
	})
	cli.HandleTool(extsdk.ToolSpec{
		Name:        "ext_workspace_projects_list",
		Description: "List projects",
		RiskLevel:   extsdk.RiskL0,
		ReadOnly:    true,
	}, func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return &extsdk.ToolResult{Content: "projects-from-node-a"}, nil
	})
	cli.HandleResource([]string{"workspace-projects"}, func(_ context.Context, _ extsdk.Principal, uri string) (*extsdk.ResolvedResource, error) {
		return &extsdk.ResolvedResource{URI: uri, Title: "Project Alpha (via Node A)"}, nil
	})
	cli.HandleHTTP(func(_ context.Context, req wireclient.HTTPInvokeParams) (wireclient.HTTPInvokeResult, error) {
		if strings.HasSuffix(req.Path, "/index.html") {
			return wireclient.TextResponse(200, "text/html; charset=utf-8", "<!doctype html><html><body>Projects Micro-App</body></html>"), nil
		}
		return wireclient.TextResponse(200, "application/json", `{"replica":"node-a","path":"`+req.Path+`"}`), nil
	})
	cli.HandleHTTPStream(func(_ context.Context, req wireclient.HTTPStreamOpenParams, w wireclient.HTTPStreamWriter) error {
		if req.Path != "/live" {
			return &wireclient.RPCError{Code: wireclient.CodeMethodNotFound, Message: "not stream"}
		}
		_ = w.SendHeaders(200, map[string]string{"Content-Type": "text/event-stream"})
		return w.WriteText("data: cross-node-sse-ok\n\n", true)
	})
	cli.HandleApprovalDecided(func(_ context.Context, n extsdk.ApprovalDecidedNotification) error {
		decidedCh <- n
		return nil
	})

	runCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runErrCh := make(chan error, 1)
	go func() { runErrCh <- cli.Run(runCtx) }()
	select {
	case <-cli.Ready():
	case runErr := <-runErrCh:
		t.Fatalf("sidecar Run failed on Node A: %v", runErr)
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for sidecar Ready on Node A")
	}

	// Trigger immediate reconciliation on Node B and verify UI slots, HTTP, SSE, Tools, Resolver, and Approvals!
	if err := cbB.Reconcile(context.Background()); err != nil {
		t.Fatalf("cbB.Reconcile: %v", err)
	}

	p := extsdk.Principal{OrgID: "org-1", UserID: "u-1", Role: extsdk.RoleAdmin}

	// 1. UI Manifest on Node B sees workspace-projects nav slot!
	uiB := cB.UIManifest(context.Background(), p)
	navSlots := uiB.Slots[extsdk.UISlotViewRoute]
	if len(navSlots) != 1 || navSlots[0].ID != "workspace-projects.nav" {
		t.Fatalf("expected workspace-projects.nav slot mounted on Node B, got %+v", navSlots)
	}

	// 2. Micro-app asset `/apps/workspace-projects/index.html` requested on Node B proxies cleanly to Node A -> sidecar!
	respAsset, err := http.Get(srvB.URL + "/apps/workspace-projects/index.html")
	if err != nil {
		t.Fatalf("GET Node B /apps/workspace-projects/index.html: %v", err)
	}
	assetBytes, _ := io.ReadAll(respAsset.Body)
	_ = respAsset.Body.Close()
	if respAsset.StatusCode != 200 || !strings.Contains(string(assetBytes), "Projects Micro-App") {
		t.Fatalf("unexpected Node B micro-app asset response (%d): %s", respAsset.StatusCode, string(assetBytes))
	}

	// 3. Streaming SSE route requested on Node B proxies live SSE from Node A -> sidecar!
	reqSSE, _ := http.NewRequest(http.MethodGet, srvB.URL+"/api/v1/ext/routes/workspace-projects/live", nil)
	reqSSE.Header.Set("Accept", "text/event-stream")
	respSSE, err := http.DefaultClient.Do(reqSSE)
	if err != nil {
		t.Fatalf("GET Node B SSE /live: %v", err)
	}
	sseBytes, _ := io.ReadAll(respSSE.Body)
	_ = respSSE.Body.Close()
	if respSSE.StatusCode != 200 || !strings.Contains(string(sseBytes), "cross-node-sse-ok") {
		t.Fatalf("unexpected Node B SSE response (%d): %s", respSSE.StatusCode, string(sseBytes))
	}

	// 4. MCP Tool invocation on Node B tunnels via HMAC-verified cluster RPC to Node A!
	toolRes, err := cB.Tools().Execute(context.Background(), extsdk.ToolInvocation{
		ToolName:  "ext_workspace_projects_list",
		Principal: p,
	})
	if err != nil || toolRes == nil || toolRes.Content != "projects-from-node-a" {
		t.Fatalf("Node B Tools().Execute = (%+v, %v), want projects-from-node-a", toolRes, err)
	}

	// 5. fdb:// Resource resolution on Node B tunnels to Node A!
	parsedURI, err := extsdk.ParseURI("fdb://sales/workspace-projects/project/prj-42")
	if err != nil {
		t.Fatalf("ParseURI: %v", err)
	}
	resolved, err := cB.Resolvers().Resolve(context.Background(), p, parsedURI)
	if err != nil || resolved == nil || !strings.Contains(resolved.Title, "Project Alpha") {
		t.Fatalf("Node B Resolvers().Resolve = (%+v, %v), want Project Alpha", resolved, err)
	}

	// 6. Sidecar creates approval on Node A; admin approves on Node B -> sidecar on Node A receives `approval.decided`!
	aprResp, err := cli.CreateApproval(context.Background(), extsdk.ApprovalCreateRequest{
		OrgID:     "org-1",
		SpaceID:   "sp-1",
		SpaceSlug: "sales",
		Kind:      "ext.workspace-projects:archive",
		RiskLevel: extsdk.RiskL2,
		Principal: p,
		Payload:   json.RawMessage(`{"project_id":"prj-42"}`),
	})
	if err != nil || aprResp.ApprovalID != "apr-cluster-1" {
		t.Fatalf("CreateApproval on Node A failed: %+v, %v", aprResp, err)
	}
	if err := cB.ApprovalHooks().Dispatch(context.Background(), extsdk.ApprovalEvent{
		ApprovalID: "apr-cluster-1",
		Kind:       "ext.workspace-projects:archive",
		SpaceID:    "sp-1",
		Status:     "approved",
		ActorID:    "u-admin",
	}); err != nil {
		t.Fatalf("cB.ApprovalHooks().Dispatch across replicas failed: %v", err)
	}
	select {
	case got := <-decidedCh:
		if got.ApprovalID != "apr-cluster-1" || got.Status != "approved" {
			t.Fatalf("unexpected approval.decided payload: %+v", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for cross-replica approval.decided on sidecar")
	}
}
