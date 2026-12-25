package conversations

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/compose/apibridge"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	modagentrooms "github.com/fdbase/fdbase/server/internal/modules/agentrooms"
	coreconv "github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/platform/ha"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

type quickTestRunner struct{}

func (quickTestRunner) Run(_ context.Context, req coreconv.RunRequest, emit func(coreconv.RunEvent)) (coreconv.RunResult, error) {
	if emit != nil {
		emit(coreconv.RunEvent{Type: coreconv.RunEventTextDelta, Delta: "ok"})
	}
	return coreconv.RunResult{ContentMD: "reply:" + req.UserMessage.ContentMD}, nil
}

func TestConversationsHandler_NilServiceAndHelpers(t *testing.T) {
	// Helper coverage
	var nilLeaseErr *leaseStaleStatusError
	if nilLeaseErr.GetStatus() != http.StatusConflict || nilLeaseErr.Error() != "" {
		t.Fatalf("nil leaseStaleStatusError mismatch")
	}
	le := &leaseStaleStatusError{Code: "ERR_LEASE_STALE", Message: "stale", status: http.StatusConflict}
	if le.GetStatus() != http.StatusConflict || le.Error() != "stale" || le.ContentType("application/json") != "application/json" {
		t.Fatalf("leaseStaleStatusError mismatch")
	}
	if normalizeConversationMode("debate") != coreconv.ModeDebate || normalizeConversationMode("unknown") != coreconv.ModeDirect {
		t.Fatalf("normalizeConversationMode mismatch")
	}
	if !isActiveAgentRunStatus(coreconv.RunStatusRunning) || !isActiveAgentRunStatus(coreconv.RunStatusQueued) || !isActiveAgentRunStatus(coreconv.RunStatusWaitingApproval) || isActiveAgentRunStatus(coreconv.RunStatusCompleted) {
		t.Fatalf("isActiveAgentRunStatus mismatch")
	}
	autoComp := true
	pol := buildAgentPolicyFromProfile(contracts.AgentProfileBridgeSnapshot{
		ID:            "p1",
		Slug:          "coder",
		Name:          "Coder",
		PersonaMD:     "Write Go",
		ToolScope:     json.RawMessage(`{"allowed_tools":["read"],"denied_tools":["rm"],"mcp_servers":["git"],"skill_slugs":["go"]}`),
		DefaultPolicy: json.RawMessage(`{"max_tool_turns":6,"context_budget_tokens":8192,"approval_mode":"confirm_write","auto_compact":true}`),
	})
	if pol.MaxToolTurns != 6 || pol.ApprovalPolicy != "confirm_write" || pol.AutoCompact == nil || *pol.AutoCompact != autoComp || len(pol.AllowedTools) != 1 {
		t.Fatalf("buildAgentPolicyFromProfile mismatch: %+v", pol)
	}
	recUsage := BuildExternalRunUsageRecord(
		coreconv.Conversation{ID: "c1", OrgID: "o1", SpaceID: "s1"},
		coreconv.AgentRun{ID: "r1", Engine: "pi"},
		"u1",
		json.RawMessage(`{"input_tokens":100,"output_tokens":50,"cached_tokens":10}`),
	)
	if recUsage.PromptTokens != 100 || recUsage.CompletionTokens != 50 || recUsage.Model != "pi" || recUsage.Source != "byos_local" {
		t.Fatalf("BuildExternalRunUsageRecord mismatch: %+v", recUsage)
	}

	// Nil-service degraded routes
	h := &Handler{}
	r := chi.NewRouter()
	api := humachi.New(r, huma.DefaultConfig("Conv Test", "1.0.0"))
	h.RegisterHuma(api)
	h.RegisterRaw(r, func(method, pattern string, fn http.HandlerFunc) {
		r.MethodFunc(method, pattern, fn)
	})

	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/conversations", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"items":[]`) {
		t.Fatalf("GET /conversations nil svc: code=%d body=%s", rec.Code, rec.Body.String())
	}

	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/v1/conversations", `{"title":"x"}`},
		{http.MethodGet, "/api/v1/conversations/abc", ""},
		{http.MethodPatch, "/api/v1/conversations/abc", `{"title":"y"}`},
		{http.MethodPatch, "/api/v1/conversations/abc/memory", `{"memory_md":"m"}`},
		{http.MethodPost, "/api/v1/conversations/abc/compact", ""},
		{http.MethodGet, "/api/v1/conversations/abc/runs", ""},
		{http.MethodDelete, "/api/v1/conversations/abc", ""},
		{http.MethodGet, "/api/v1/conversations/abc/messages", ""},
		{http.MethodPost, "/api/v1/conversations/abc/messages", `{"content":"hi"}`},
		{http.MethodPost, "/api/v1/conversations/abc/runs/r1/sync", `{"lease_epoch":1,"phase":"checkpoint"}`},
		{http.MethodPost, "/api/v1/conversations/abc/abort", ""},
		{http.MethodPost, "/api/v1/conversations/abc/stop", ""},
		{http.MethodPost, "/api/v1/conversations/kill-switch", ""},
		{http.MethodGet, "/api/v1/conversations/abc/events", ""},
	} {
		var req *http.Request
		if tc.body != "" {
			req = httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
		} else {
			req = httptest.NewRequest(tc.method, tc.path, nil)
		}
		rec = httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s %s nil svc expected 503, got %d body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}

func TestConversationsAPI_TestKernel_FullLifecycle_ACL_Sync_SSE_AndHA(t *testing.T) {
	h := &Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	ctx := context.Background()

	if err := coreconv.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("conversations.Migrate: %v", err)
	}
	if err := modagentrooms.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("agentrooms.Migrate: %v", err)
	}

	pgStore := coreconv.NewPGStore(tk.Pool)
	hub := coreconv.NewHub(256 * 1024)
	adm := memory.NewAdmission(memory.Config{HostMemoryMB: 4096})
	convSvc := coreconv.NewService(pgStore, hub, adm, quickTestRunner{}, coreconv.WithOwnerNode("node-a"))
	t.Cleanup(func() { _ = convSvc.Close(context.Background()) })
	arSvc := modagentrooms.NewService(tk.Pool, modagentrooms.WithConversationRoomBridge(coreconv.NewPGRoomBridge(tk.Pool)))

	// Mock peer SSE server + dead peer for HA proxy + fallback coverage
	peerSSEServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("event: message.created\ndata: {\"proxied\":true}\n\n"))
	}))
	t.Cleanup(peerSSEServer.Close)
	peers := ha.NewPeerRegistry("node-a", "", map[string]string{
		"node-peer-live": peerSSEServer.URL,
		"node-peer-dead": "http://127.0.0.1:1",
	})

	// HA ControlBus on node-a with a known cluster secret
	const clusterSecret = "cluster-test-secret-xyz"
	bus, err := ha.NewControlBus(ha.BusConfig{
		DirectPool:    tk.Pool,
		NodeID:        "node-a",
		Peers:         peers,
		ClusterSecret: clusterSecret,
	})
	if err != nil {
		t.Fatalf("ha.NewControlBus: %v", err)
	}

	// Custom project ACL hook to verify checkProjectAccess enforcement
	blockedProjectID := "00000000-0000-0000-0000-000000009999"
	h.Auth = tk.Auth
	h.Store = tk.Store
	h.Gateway = tk.GatewayStore
	h.Audit = tk.Audit
	h.Conversations = convSvc
	h.AgentRooms = apibridge.NewAgentProfiles(arSvc)
	h.Compute = tk.Compute
	h.HA = bus
	h.CheckProjectAccess = func(_ context.Context, projectID, _ string) error {
		if projectID == blockedProjectID {
			return httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "project access denied")
		}
		return nil
	}

	sp := tk.CreateSpace(t, "conv-api-sp", "Conv API Space")
	writer := tk.CreateUser(t, "convwriter", "convwriter@testkernel.local", "WriterPass!2026", "member")
	writer2 := tk.CreateUser(t, "convwriter2", "convwriter2@testkernel.local", "Writer2Pass!2026", "member")
	outsider := tk.CreateUser(t, "convoutsider", "convoutsider@testkernel.local", "OutsiderPass!2026", "member")
	tk.GrantSpaceAccess(t, sp.Slug, writer.User.ID, "write")
	tk.GrantSpaceAccess(t, sp.Slug, writer2.User.ID, "write")

	// Agent profile for agent_profile_id message enrichment
	prof, err := arSvc.CreateProfile(ctx, modagentrooms.CreateProfileInput{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		Slug:          "api-coder",
		Name:          "API Coder",
		Kind:          modagentrooms.AgentKindInternal,
		Engine:        modagentrooms.EnginePi,
		ModelAlias:    "default",
		BillingMode:   modagentrooms.BillingModeBYOK,
		NodeSelector:  json.RawMessage(`{"node_slug":"gpu-1"}`),
		ToolScope:     json.RawMessage(`{"allowed_tools":["read"]}`),
		DefaultPolicy: json.RawMessage(`{"approval_mode":"confirm_write"}`),
	})
	if err != nil {
		t.Fatalf("CreateProfile: %v", err)
	}

	// 1. Create conversation: outsider 403, blocked project 403, writer 201
	resp, _ := tk.AuthRequest(t, outsider, http.MethodPost, "/api/v1/conversations", map[string]any{
		"space_slug": sp.Slug, "title": "Blocked",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider POST /conversations expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations", map[string]any{
		"space_slug": sp.Slug, "project_id": blockedProjectID, "title": "Blocked Project",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("blocked project POST /conversations expected 403, got %d", resp.StatusCode)
	}
	resp, raw := tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations", map[string]any{
		"space_slug": sp.Slug, "title": "Main Thread", "kind": "dm", "mode": "direct",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("writer POST /conversations expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var conv coreconv.Conversation
	_ = json.Unmarshal(raw, &conv)

	// 2. List & Get: project query denied -> 403, outsider Get -> 403, writer List & Get -> 200
	// Seed a second conversation bound to blockedProjectID directly in store to verify list-level project ACL filtering!
	blockedConv, err := pgStore.CreateConversation(ctx, coreconv.CreateConversationInput{
		OrgID:     tk.Org.ID,
		SpaceID:   sp.ID,
		ProjectID: blockedProjectID,
		Title:     "Hidden Project Thread",
	})
	if err != nil {
		t.Fatalf("seed blocked project conv: %v", err)
	}
	// ResolveSpaceModelPolicy coverage: empty spaceID & Store fallback (Gateway=nil)
	if pol := h.resolveSpaceModelPolicy(ctx, ""); pol != contracts.SpaceModelPolicyAny {
		t.Fatalf("expected any for empty spaceID, got %q", pol)
	}
	hNoGW := &Handler{Store: tk.Store}
	if pol := hNoGW.resolveSpaceModelPolicy(ctx, sp.ID); pol != contracts.SpaceModelPolicyAny {
		t.Fatalf("expected store fallback space policy 'any', got %q", pol)
	}

	resp, _ = tk.AuthRequest(t, writer, http.MethodGet, "/api/v1/conversations?project_id="+blockedProjectID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("blocked project GET /conversations expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodGet, "/api/v1/conversations?space_slug="+sp.Slug, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), conv.ID) || strings.Contains(string(raw), blockedConv.ID) {
		t.Fatalf("writer GET /conversations expected 200 with conv and without blockedConv, got %d: %s", resp.StatusCode, raw)
	}
	// Direct GET on blocked project conv -> 403
	resp, _ = tk.AuthRequest(t, writer, http.MethodGet, "/api/v1/conversations/"+blockedConv.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("writer GET blocked project conv expected 403, got %d", resp.StatusCode)
	}
	// Sync on blocked project conv -> 403; sync missing run on own conv -> 404
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations/"+blockedConv.ID+"/runs/00000000-0000-0000-0000-000000000001/sync", map[string]any{
		"lease_epoch": 1, "phase": "checkpoint",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("sync on blocked project conv expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/runs/00000000-0000-0000-0000-000000000001/sync", map[string]any{
		"lease_epoch": 1, "phase": "checkpoint",
	})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("sync missing run expected 404, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/conversations/"+conv.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider GET /conversations/{id} expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodGet, "/api/v1/conversations/"+conv.ID, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Main Thread") {
		t.Fatalf("writer GET /conversations/{id} expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 3. PATCH /conversations/{id}: outsider 403, empty body 400, blank title 400, valid 200
	resp, _ = tk.AuthRequest(t, outsider, http.MethodPatch, "/api/v1/conversations/"+conv.ID, map[string]any{"title": "Nope"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider PATCH expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, writer, http.MethodPatch, "/api/v1/conversations/"+conv.ID, map[string]any{})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("empty PATCH expected 400, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, writer, http.MethodPatch, "/api/v1/conversations/"+conv.ID, map[string]any{"title": "   "})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("blank title PATCH expected 400, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodPatch, "/api/v1/conversations/"+conv.ID, map[string]any{
		"title": "Main Thread v2", "pinned": true, "policy": map[string]any{"max_rounds": 4},
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"pinned":true`) {
		t.Fatalf("valid PATCH expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 4. PATCH /conversations/{id}/memory & POST /compact & GET /runs & GET /messages
	resp, _ = tk.AuthRequest(t, outsider, http.MethodPatch, "/api/v1/conversations/"+conv.ID+"/memory", map[string]any{"memory_md": "no"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider PATCH memory expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodPatch, "/api/v1/conversations/"+conv.ID+"/memory", map[string]any{"memory_md": "Pinned note"})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"memory_version":1`) {
		t.Fatalf("writer PATCH memory expected 200 v1, got %d: %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, outsider, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/compact", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider POST compact expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/compact", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("writer POST compact expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 5. POST /conversations/{id}/messages (server_process + desktop_local) & GET messages/runs
	resp, _ = tk.AuthRequest(t, outsider, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/messages", map[string]any{"content": "hi"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider POST messages expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/messages", map[string]any{"content": "  "})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("empty content POST messages expected 400, got %d", resp.StatusCode)
	}

	// Server-process run with agent_profile_id + approval_mode + compute_node_id slug fallback
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/messages", map[string]any{
		"message":          "Hello server runner",
		"agent_profile_id": prof.ID,
		"approval_mode":    "confirm_all",
		"compute_node_id":  "not-a-uuid-slug",
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("writer POST server message expected 202, got %d: %s", resp.StatusCode, raw)
	}
	var srvSendRes coreconv.SendUserMessageResult
	_ = json.Unmarshal(raw, &srvSendRes)

	// Wait briefly for async quickTestRunner to finish
	time.Sleep(100 * time.Millisecond)

	// Sync on non-desktop_local run -> 403 FORBIDDEN
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/runs/"+srvSendRes.Run.ID+"/sync", map[string]any{
		"lease_epoch": 1, "phase": "checkpoint", "status": "running",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("sync non-desktop_local run expected 403, got %d: %s", resp.StatusCode, raw)
	}

	// Create a desktop_local run to exercise /runs/{run_id}/sync (initiator auth, stale lease 409, checkpoint, final + Gateway usage!)
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/messages", map[string]any{
		"content":            "Run on my desktop",
		"execution_locality": contracts.LocalityDesktopLocal,
		"billing_mode":       contracts.BillingModeBYOS,
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("writer POST desktop_local message expected 202, got %d: %s", resp.StatusCode, raw)
	}
	var dlSendRes coreconv.SendUserMessageResult
	_ = json.Unmarshal(raw, &dlSendRes)

	// Non-member (writer2) cannot sync writer's private DM run -> 403 FORBIDDEN (fail-closed before run lookup)
	resp, _ = tk.AuthRequest(t, writer2, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/runs/"+dlSendRes.Run.ID+"/sync", map[string]any{
		"lease_epoch": 1, "phase": "checkpoint", "status": "running",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("non-member sync on private DM expected 403, got %d", resp.StatusCode)
	}
	// Once invited as participant, non-initiator member (writer2) still cannot sync writer's desktop_local run -> 403
	if _, pErr := pgStore.UpsertParticipant(ctx, coreconv.UpsertParticipantInput{
		ConversationID: conv.ID,
		SubjectType:    coreconv.SubjectUser,
		SubjectID:      writer2.User.ID,
		Role:           coreconv.ParticipantRoleMember,
	}); pErr != nil {
		t.Fatalf("add writer2 participant: %v", pErr)
	}
	resp, _ = tk.AuthRequest(t, writer2, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/runs/"+dlSendRes.Run.ID+"/sync", map[string]any{
		"lease_epoch": 1, "phase": "checkpoint", "status": "running",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("non-initiator sync expected 403, got %d", resp.StatusCode)
	}

	// Stale lease_epoch -> 409 ERR_LEASE_STALE
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/runs/"+dlSendRes.Run.ID+"/sync", map[string]any{
		"lease_epoch": 99, "phase": "checkpoint", "status": "running",
	})
	if resp.StatusCode != http.StatusConflict || !strings.Contains(string(raw), "ERR_LEASE_STALE") {
		t.Fatalf("stale lease sync expected 409 ERR_LEASE_STALE, got %d: %s", resp.StatusCode, raw)
	}

	// Valid checkpoint -> 200
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/runs/"+dlSendRes.Run.ID+"/sync", map[string]any{
		"lease_epoch": 1, "phase": "checkpoint", "status": "running", "content_md": "partial...",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("checkpoint sync expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// Valid final -> 200 + records byos_local usage in GatewayStore
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/runs/"+dlSendRes.Run.ID+"/sync", map[string]any{
		"lease_epoch": 1,
		"phase":       "final",
		"status":      "completed",
		"content_md":  "Desktop final answer",
		"token_usage": map[string]any{"prompt_tokens": 200, "completion_tokens": 80, "model": "claude-local"},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("final sync expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// GET messages & GET runs (outsider 403, writer 200)
	resp, _ = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/conversations/"+conv.ID+"/messages", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider GET messages expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodGet, "/api/v1/conversations/"+conv.ID+"/messages", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Desktop final answer") {
		t.Fatalf("writer GET messages expected 200 with desktop answer, got %d: %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/conversations/"+conv.ID+"/runs", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider GET runs expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodGet, "/api/v1/conversations/"+conv.ID+"/runs", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), dlSendRes.Run.ID) {
		t.Fatalf("writer GET runs expected 200 with run ID, got %d: %s", resp.StatusCode, raw)
	}

	// 6. Abort / Stop + HA remote owner node + Kill Switch
	resp, _ = tk.AuthRequest(t, outsider, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/abort", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider POST abort expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/stop", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"aborted":true`) {
		t.Fatalf("writer POST stop expected 200 aborted, got %d: %s", resp.StatusCode, raw)
	}

	// Create a remote-owned active run to exercise resolveRemoteRunOwnerNode, abortConversationWithHA, and DB-tail SSE fallback!
	remoteRun, err := pgStore.CreateRun(ctx, coreconv.CreateRunInput{
		ConversationID:    conv.ID,
		OrgID:             tk.Org.ID,
		SpaceID:           sp.ID,
		TriggeredByUserID: writer.User.ID,
		Mode:              coreconv.RunModeExecute,
		Engine:            "pi",
		OwnerNode:         "node-remote-b",
	})
	if err != nil {
		t.Fatalf("CreateRun remote: %v", err)
	}
	if owner := h.resolveRemoteRunOwnerNode(ctx, conv.ID, remoteRun.ID); owner != "node-remote-b" {
		t.Fatalf("expected remote owner node-remote-b, got %q", owner)
	}

	// GET /events with remote active run -> falls back to serveConversationDBTailSSE and emits stored messages!
	sseCtx, sseCancel := context.WithTimeout(ctx, 2*time.Second)
	defer sseCancel()
	req, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, tk.BaseURL+"/api/v1/conversations/"+conv.ID+"/events?after_seq=0", nil)
	req.AddCookie(writer.Cookie)
	sseResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /events SSE failed: %v", err)
	}
	if sseResp.StatusCode != http.StatusOK || sseResp.Header.Get(ha.HeaderProxyFallback) != "db-tail" {
		_ = sseResp.Body.Close()
		t.Fatalf("expected 200 db-tail SSE, got status=%d fallback=%q", sseResp.StatusCode, sseResp.Header.Get(ha.HeaderProxyFallback))
	}
	scanner := bufio.NewScanner(sseResp.Body)
	sawData := false
	for scanner.Scan() {
		if strings.HasPrefix(scanner.Text(), "event: message.created") {
			sawData = true
			break
		}
	}
	// Trigger BroadcastAuthRevoked to exercise EventAuthRevoked termination inside serveConversationDBTailSSE
	convSvc.BroadcastAuthRevoked(writer.User.ID)
	sseCancel()
	_ = sseResp.Body.Close()
	if !sawData {
		t.Fatalf("expected db-tail SSE to emit message.created frame")
	}

	// GET /events with proxy loop header -> loop-detected fallback!
	loopCtx, loopCancel := context.WithTimeout(ctx, 1*time.Second)
	loopReq, _ := http.NewRequestWithContext(loopCtx, http.MethodGet, tk.BaseURL+"/api/v1/conversations/"+conv.ID+"/events", nil)
	loopReq.AddCookie(writer.Cookie)
	loopReq.Header.Set(ha.HeaderProxiedFrom, "node-a")
	loopResp, err := http.DefaultClient.Do(loopReq)
	if err != nil {
		t.Fatalf("loop SSE request failed: %v", err)
	}
	if loopResp.StatusCode != http.StatusOK || loopResp.Header.Get(ha.HeaderProxyFallback) != "loop-detected" {
		_ = loopResp.Body.Close()
		t.Fatalf("expected loop-detected fallback, got status=%d hdr=%q", loopResp.StatusCode, loopResp.Header.Get(ha.HeaderProxyFallback))
	}
	loopCancel()
	_ = loopResp.Body.Close()

	// Create a remote run owned by live peer -> GET /events?run_id=... proxies SSE through peerSSEServer!
	livePeerRun, err := pgStore.CreateRun(ctx, coreconv.CreateRunInput{
		ConversationID:    conv.ID,
		OrgID:             tk.Org.ID,
		SpaceID:           sp.ID,
		TriggeredByUserID: writer.User.ID,
		Mode:              coreconv.RunModeExecute,
		Engine:            "pi",
		OwnerNode:         "node-peer-live",
	})
	if err != nil {
		t.Fatalf("CreateRun live peer: %v", err)
	}
	proxyReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, tk.BaseURL+"/api/v1/conversations/"+conv.ID+"/events?run_id="+livePeerRun.ID, nil)
	proxyReq.AddCookie(writer.Cookie)
	proxyResp, err := http.DefaultClient.Do(proxyReq)
	if err != nil {
		t.Fatalf("live peer proxy SSE failed: %v", err)
	}
	var proxyBuf bytes.Buffer
	_, _ = proxyBuf.ReadFrom(proxyResp.Body)
	_ = proxyResp.Body.Close()
	if proxyResp.StatusCode != http.StatusOK || !strings.Contains(proxyBuf.String(), `"proxied":true`) {
		t.Fatalf("expected proxied SSE body from peer, got status=%d body=%s", proxyResp.StatusCode, proxyBuf.String())
	}

	// Create a remote run owned by dead peer -> peer-unreachable fallback to DB-tail!
	deadPeerRun, err := pgStore.CreateRun(ctx, coreconv.CreateRunInput{
		ConversationID:    conv.ID,
		OrgID:             tk.Org.ID,
		SpaceID:           sp.ID,
		TriggeredByUserID: writer.User.ID,
		Mode:              coreconv.RunModeExecute,
		Engine:            "pi",
		OwnerNode:         "node-peer-dead",
	})
	if err != nil {
		t.Fatalf("CreateRun dead peer: %v", err)
	}
	deadCtx, deadCancel := context.WithTimeout(ctx, 1*time.Second)
	deadReq, _ := http.NewRequestWithContext(deadCtx, http.MethodGet, tk.BaseURL+"/api/v1/conversations/"+conv.ID+"/events?run_id="+deadPeerRun.ID, nil)
	deadReq.AddCookie(writer.Cookie)
	deadResp, err := http.DefaultClient.Do(deadReq)
	if err != nil {
		t.Fatalf("dead peer SSE request failed: %v", err)
	}
	if deadResp.StatusCode != http.StatusOK || deadResp.Header.Get(ha.HeaderProxyFallback) != "peer-unreachable" {
		_ = deadResp.Body.Close()
		t.Fatalf("expected peer-unreachable fallback, got status=%d hdr=%q", deadResp.StatusCode, deadResp.Header.Get(ha.HeaderProxyFallback))
	}
	deadCancel()
	_ = deadResp.Body.Close()

	// Local SSE (use a fresh conv owned by writer with no remote runs -> hits h.Conversations.ServeSSE!)
	localConv, _ := pgStore.CreateConversation(ctx, coreconv.CreateConversationInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, OwnerID: writer.User.ID, Title: "Local SSE Conv",
	})
	localCtx, localCancel := context.WithTimeout(ctx, 200*time.Millisecond)
	localReq, _ := http.NewRequestWithContext(localCtx, http.MethodGet, tk.BaseURL+"/api/v1/conversations/"+localConv.ID+"/stream", nil)
	localReq.AddCookie(writer.Cookie)
	if localResp, lErr := http.DefaultClient.Do(localReq); lErr == nil {
		_ = localResp.Body.Close()
	}
	localCancel()

	// Outsider GET /events -> 403, missing conv -> 404
	outResp, _ := tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/conversations/"+conv.ID+"/events", nil)
	if outResp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider GET /events expected 403, got %d", outResp.StatusCode)
	}
	missResp, _ := tk.AuthRequest(t, writer, http.MethodGet, "/api/v1/conversations/00000000-0000-0000-0000-000000000001/events", nil)
	if missResp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing GET /events expected 404, got %d", missResp.StatusCode)
	}

	// Abort conversation with remote active run exercises HA publish path
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/abort", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("HA abort expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// Kill switch: member -> 403, owner -> 200
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/conversations/kill-switch", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member POST kill-switch expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/conversations/kill-switch", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("owner POST kill-switch expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 7. Internal HA cluster cancel handler (direct invocation with signed & unsigned HMAC requests)
	cancelPayload, _ := json.Marshal(ha.InternalCancelRequest{ConversationID: conv.ID, Reason: "test"})
	signedReq := httptest.NewRequest(http.MethodPost, ha.InternalRunCancelPath, bytes.NewReader(cancelPayload))
	ha.SignRequest(signedReq, "node-b", clusterSecret, time.Now().UTC())
	recOK := httptest.NewRecorder()
	h.handleInternalClusterRunCancel(recOK, signedReq)
	if recOK.Code != http.StatusOK || !strings.Contains(recOK.Body.String(), `"aborted":true`) {
		t.Fatalf("signed internal cancel expected 200, got %d body=%s", recOK.Code, recOK.Body.String())
	}

	badBodyReq := httptest.NewRequest(http.MethodPost, ha.InternalRunCancelPath, strings.NewReader(`{}`))
	ha.SignRequest(badBodyReq, "node-b", clusterSecret, time.Now().UTC())
	recBad := httptest.NewRecorder()
	h.handleInternalClusterRunCancel(recBad, badBodyReq)
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("empty conversation_id internal cancel expected 400, got %d", recBad.Code)
	}

	// Internal cancel: nil HA -> 503, empty secret -> 503, invalid signature -> 401
	recNilHA := httptest.NewRecorder()
	(&Handler{}).handleInternalClusterRunCancel(recNilHA, httptest.NewRequest(http.MethodPost, ha.InternalRunCancelPath, nil))
	if recNilHA.Code != http.StatusServiceUnavailable {
		t.Fatalf("nil HA internal cancel expected 503, got %d", recNilHA.Code)
	}
	busNoSec, _ := ha.NewControlBus(ha.BusConfig{DirectPool: tk.Pool, NodeID: "node-nosec"})
	recNoSec := httptest.NewRecorder()
	(&Handler{HA: busNoSec, Conversations: convSvc}).handleInternalClusterRunCancel(recNoSec, httptest.NewRequest(http.MethodPost, ha.InternalRunCancelPath, nil))
	if recNoSec.Code != http.StatusServiceUnavailable {
		t.Fatalf("empty secret internal cancel expected 503, got %d", recNoSec.Code)
	}
	recBadSig := httptest.NewRecorder()
	h.handleInternalClusterRunCancel(recBadSig, httptest.NewRequest(http.MethodPost, ha.InternalRunCancelPath, strings.NewReader(`{}`)))
	if recBadSig.Code != http.StatusUnauthorized {
		t.Fatalf("bad HMAC internal cancel expected 401, got %d", recBadSig.Code)
	}

	// 8. Delete conversation: outsider 403, writer 200, second delete 404
	resp, _ = tk.AuthRequest(t, outsider, http.MethodDelete, "/api/v1/conversations/"+conv.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider DELETE expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodDelete, "/api/v1/conversations/"+conv.ID, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), conv.ID) {
		t.Fatalf("writer DELETE expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, writer, http.MethodDelete, "/api/v1/conversations/"+conv.ID, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("second DELETE expected 404, got %d", resp.StatusCode)
	}
}
