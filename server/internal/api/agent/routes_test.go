package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
	runtimeagent "github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestAgentHandler_NilServiceAndHelpers(t *testing.T) {
	var nilLease *leaseStaleStatusError
	if nilLease.GetStatus() != http.StatusConflict || nilLease.Error() != "" {
		t.Fatalf("nil leaseStaleStatusError mismatch")
	}
	le := &leaseStaleStatusError{Code: "ERR_LEASE_STALE", Message: "stale", status: http.StatusConflict}
	if le.GetStatus() != http.StatusConflict || le.Error() != "stale" || le.ContentType("application/json") != "application/json" {
		t.Fatalf("leaseStaleStatusError mismatch")
	}
	usage := BuildExternalRunUsageRecord(
		runtimeagent.AgentRun{ID: "r1", OrgID: "o1", SpaceID: "s1", Engine: "acp:codex"},
		"u1",
		json.RawMessage(`{"input_tokens":120,"output_tokens":45,"cached_tokens":10}`),
	)
	if usage.PromptTokens != 120 || usage.CompletionTokens != 45 || usage.Model != "acp:codex" || usage.Source != "byos_local" || usage.CostMicros == nil || *usage.CostMicros != 0 {
		t.Fatalf("BuildExternalRunUsageRecord mismatch: %+v", usage)
	}

	h := &Handler{}
	r := chi.NewRouter()
	api := humachi.New(r, huma.DefaultConfig("Agent Test", "1.0.0"))
	h.RegisterHuma(api)
	h.RegisterRaw(r, func(method, pattern string, fn http.HandlerFunc) {
		r.MethodFunc(method, pattern, fn)
	})

	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/v1/agent/runs", `{"prompt":"hello"}`},
		{http.MethodGet, "/api/v1/agent/runs", ""},
		{http.MethodGet, "/api/v1/agent/runs/" + uuid.NewString(), ""},
		{http.MethodPost, "/api/v1/agent/runs/" + uuid.NewString() + "/cancel", `{}`},
		{http.MethodPost, "/api/v1/agent/runs/" + uuid.NewString() + "/sync", `{"lease_epoch":1,"phase":"checkpoint"}`},
		{http.MethodPost, "/api/v1/agent/runs/kill-switch", ""},
		{http.MethodGet, "/api/v1/agent/runs/" + uuid.NewString() + "/events", ""},
	} {
		req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		if tc.body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s %s with nil RunService expected 503, got %d body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}

func TestHeadlessAgentRunsAPI_FullLifecycle_ACL_Sync_SSE_KillSwitch_PG17(t *testing.T) {
	h := &Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	ctx := context.Background()

	// Verify conversations table does NOT exist in bare testkernel DB (kernel-only proof).
	var convTbl *string
	if err := tk.Pool.QueryRow(ctx, `SELECT to_regclass('public.conversations')::text`).Scan(&convTbl); err != nil {
		t.Fatalf("check public.conversations: %v", err)
	}
	if convTbl != nil {
		t.Fatalf("expected bare testkernel DB to have NO conversations table, got %q", *convTbl)
	}

	var runnerDelay atomic.Int64
	testRunner := runtimeagent.RunnerFunc(func(rCtx context.Context, req runtimeagent.RunRequest, emit func(runtimeagent.RunEvent)) (runtimeagent.RunResult, error) {
		if d := time.Duration(runnerDelay.Load()); d > 0 {
			select {
			case <-time.After(d):
			case <-rCtx.Done():
				return runtimeagent.RunResult{}, rCtx.Err()
			}
		}
		reply := "headless:" + req.UserMessage.ContentMD
		if emit != nil {
			emit(runtimeagent.RunEvent{Type: runtimeagent.RunEventTextDelta, Delta: reply})
		}
		return runtimeagent.RunResult{ContentMD: reply}, nil
	})

	adm := memory.NewAdmission(memory.Config{HostMemoryMB: 4096})
	runStore := runtimeagent.NewPGRunStore(tk.Pool)
	runSvc := runtimeagent.NewRunService(runStore, adm, testRunner,
		runtimeagent.WithRunOwnerNode("node-agent-test"),
		runtimeagent.WithRunEventBus(tk.EventBus),
	)
	t.Cleanup(func() { _ = runSvc.Close(context.Background()) })

	h.Auth = tk.Auth
	h.Store = tk.Store
	h.Gateway = tk.GatewayStore
	h.Audit = tk.Audit
	h.Runs = runSvc
	h.Compute = tk.Compute

	sp := tk.CreateSpace(t, "agent-api-sp", "Agent API Space")
	writer := tk.CreateUser(t, "agentwriter", "agentwriter@testkernel.local", "WriterPass!2026", "member")
	writer2 := tk.CreateUser(t, "agentwriter2", "agentwriter2@testkernel.local", "Writer2Pass!2026", "member")
	outsider := tk.CreateUser(t, "agentoutsider", "agentoutsider@testkernel.local", "OutsiderPass!2026", "member")
	tk.GrantSpaceAccess(t, sp.Slug, writer.User.ID, "write")
	tk.GrantSpaceAccess(t, sp.Slug, writer2.User.ID, "write")

	// 1. Unauthenticated requests MUST return 401.
	unauthReq, _ := http.NewRequest(http.MethodPost, tk.Server.URL+"/api/v1/agent/runs", strings.NewReader(`{"prompt":"hi"}`))
	unauthReq.Header.Set("Content-Type", "application/json")
	unauthResp, err := http.DefaultClient.Do(unauthReq)
	if err != nil {
		t.Fatalf("unauth POST /agent/runs: %v", err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated POST /api/v1/agent/runs expected 401, got %d", unauthResp.StatusCode)
	}

	// 2. Outsider cannot start a run in a space without write access -> 403.
	resp, raw := tk.AuthRequest(t, outsider, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_slug": sp.Slug,
		"prompt":     "forbidden run",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider POST /agent/runs in restricted space expected 403, got %d: %s", resp.StatusCode, raw)
	}

	// 3. Blank prompt for non-desktop_local run -> 400.
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_slug": sp.Slug,
		"prompt":     "   ",
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("blank prompt expected 400, got %d: %s", resp.StatusCode, raw)
	}

	// 4. Headless run WITHOUT space_id and WITHOUT conversation_id, Wait=true.
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"prompt": "Compute summary",
		"wait":   true,
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("writer headless POST /agent/runs expected 202, got %d: %s", resp.StatusCode, raw)
	}
	var headlessRes runtimeagent.StartRunResult
	if err := json.Unmarshal(raw, &headlessRes); err != nil {
		t.Fatalf("unmarshal headless StartRunResult: %v (raw=%s)", err, raw)
	}
	if headlessRes.Run.ID == "" || headlessRes.Run.SpaceID != "" || headlessRes.Run.ConversationID != "" {
		t.Fatalf("expected spaceless/conversationless run, got %+v", headlessRes.Run)
	}
	if headlessRes.Run.Status != runtimeagent.RunStatusCompleted || headlessRes.ContentMD != "headless:Compute summary" {
		t.Fatalf("unexpected headless result: %+v", headlessRes)
	}

	// Another non-admin member (writer2) MUST NOT read writer's spaceless run -> 403.
	resp, _ = tk.AuthRequest(t, writer2, http.MethodGet, "/api/v1/agent/runs/"+headlessRes.Run.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("writer2 GET writer's spaceless run expected 403, got %d", resp.StatusCode)
	}
	// writer2 MUST NOT attach writer's private spaceless run as parent_run_id -> 403.
	resp, raw = tk.AuthRequest(t, writer2, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"prompt":        "unauthorized child run",
		"parent_run_id": headlessRes.Run.ID,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY: writer2 POST with unauthorized parent_run_id expected 403, got %d: %s", resp.StatusCode, raw)
	}
	// Cross-org parent_run_id MUST return 404 (no cross-tenant UUID existence oracle).
	var otherOrgID, otherOrgRunID string
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ('agent-other-org', 'Other Agent Org', 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`).Scan(&otherOrgID); err != nil {
		t.Fatalf("seed other org: %v", err)
	}
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO agent_runs (org_id, engine, model_alias, mode, status)
		VALUES ($1::uuid, 'pi', 'default', 'execute', 'completed')
		RETURNING id::text
	`, otherOrgID).Scan(&otherOrgRunID); err != nil {
		t.Fatalf("seed other org agent_run: %v", err)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"prompt":        "cross-org child run",
		"parent_run_id": otherOrgRunID,
	})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("SECURITY: cross-org parent_run_id expected 404, got %d: %s", resp.StatusCode, raw)
	}
	// Defense-in-depth: direct RunService.StartRun with cross-org parent_run_id MUST also fail with ErrNotFound.
	if _, sErr := runSvc.StartRun(ctx, runtimeagent.StartRunInput{
		OrgID:       tk.Org.ID,
		Prompt:      "direct cross-org child",
		ParentRunID: otherOrgRunID,
	}); sErr == nil {
		t.Fatalf("SECURITY: direct RunService.StartRun with cross-org parent_run_id must fail")
	}
	// Authorized writer linking own parent_run_id MUST succeed -> 202.
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"prompt":        "authorized child run",
		"parent_run_id": headlessRes.Run.ID,
		"wait":          true,
	})
	if resp.StatusCode != http.StatusAccepted || !strings.Contains(string(raw), `"parent_run_id":"`+headlessRes.Run.ID+`"`) {
		t.Fatalf("authorized parent_run_id expected 202 with parent_run_id, got %d: %s", resp.StatusCode, raw)
	}
	// Writer CAN read their own spaceless run -> 200.
	resp, raw = tk.AuthRequest(t, writer, http.MethodGet, "/api/v1/agent/runs/"+headlessRes.Run.ID, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), headlessRes.Run.ID) {
		t.Fatalf("writer GET own spaceless run expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 5. Space-scoped run + SSE replay + conversation-bound run privacy isolation.
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_slug": sp.Slug,
		"prompt":     "Space task",
		"wait":       true,
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("writer space POST /agent/runs expected 202, got %d: %s", resp.StatusCode, raw)
	}
	var spaceRunRes runtimeagent.StartRunResult
	if err := json.Unmarshal(raw, &spaceRunRes); err != nil {
		t.Fatalf("unmarshal spaceRunRes: %v", err)
	}

	// Conversation-bound run triggered by writer inside shared space MUST NOT leak to writer2!
	softConvID := uuid.NewString()
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_slug":      sp.Slug,
		"conversation_id": softConvID,
		"prompt":          "Private DM bound run",
		"wait":            true,
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("writer conv-bound POST /agent/runs expected 202, got %d: %s", resp.StatusCode, raw)
	}
	var convBoundRes runtimeagent.StartRunResult
	if err := json.Unmarshal(raw, &convBoundRes); err != nil {
		t.Fatalf("unmarshal convBoundRes: %v", err)
	}

	// writer2 cannot GET or list writer's conversation-bound run, even though writer2 has space write access!
	resp, _ = tk.AuthRequest(t, writer2, http.MethodGet, "/api/v1/agent/runs/"+convBoundRes.Run.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY: writer2 GET writer's conversation-bound run expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, writer2, http.MethodGet, "/api/v1/agent/runs?space_slug="+sp.Slug, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("writer2 list space runs expected 200, got %d: %s", resp.StatusCode, raw)
	}
	if strings.Contains(string(raw), convBoundRes.Run.ID) {
		t.Fatalf("SECURITY: writer2 list leaked writer's conversation-bound run %s: %s", convBoundRes.Run.ID, raw)
	}
	if !strings.Contains(string(raw), spaceRunRes.Run.ID) {
		t.Fatalf("expected writer2 to see headless space run %s, got %s", spaceRunRes.Run.ID, raw)
	}

	// SSE stream on completed space run emits replayed/terminal event and closes cleanly.
	sseReq, _ := http.NewRequest(http.MethodGet, tk.Server.URL+"/api/v1/agent/runs/"+spaceRunRes.Run.ID+"/events", nil)
	if writer.Cookie != nil {
		sseReq.AddCookie(writer.Cookie)
	}
	if writer.BearerToken != "" {
		sseReq.Header.Set("Authorization", "Bearer "+writer.BearerToken)
	}
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatalf("GET /events: %v", err)
	}
	defer sseResp.Body.Close()
	if sseResp.StatusCode != http.StatusOK || !strings.Contains(sseResp.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("GET /events expected 200 text/event-stream, got %d ct=%q", sseResp.StatusCode, sseResp.Header.Get("Content-Type"))
	}
	scanner := bufio.NewScanner(sseResp.Body)
	var sseLines []string
	for scanner.Scan() {
		sseLines = append(sseLines, scanner.Text())
	}
	sseBody := strings.Join(sseLines, "\n")
	if !strings.Contains(sseBody, "event: run.completed") {
		t.Fatalf("expected SSE stream to include run.completed, got:\n%s", sseBody)
	}

	// 6. Cancel active slow run via POST /api/v1/agent/runs/{run_id}/cancel.
	runnerDelay.Store(int64(3 * time.Second))
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_slug": sp.Slug,
		"prompt":     "Long running task",
		"wait":       false,
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("slow POST /agent/runs expected 202, got %d: %s", resp.StatusCode, raw)
	}
	var slowRes runtimeagent.StartRunResult
	_ = json.Unmarshal(raw, &slowRes)

	resp, _ = tk.AuthRequest(t, outsider, http.MethodPost, "/api/v1/agent/runs/"+slowRes.Run.ID+"/cancel", map[string]any{"reason": "nope"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider cancel expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs/"+slowRes.Run.ID+"/cancel", map[string]any{"reason": "user_stop"})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"canceled":true`) || !strings.Contains(string(raw), `"status":"aborted"`) {
		t.Fatalf("writer cancel expected 200 aborted, got %d: %s", resp.StatusCode, raw)
	}

	// 7. desktop_local run + /api/v1/agent/runs/{run_id}/sync (initiator ACL, stale lease 409, checkpoint, final + dedup + zero-cost ledger).
	runnerDelay.Store(0)
	// Sync on server_process run -> 403.
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs/"+spaceRunRes.Run.ID+"/sync", map[string]any{
		"lease_epoch": 1, "phase": "checkpoint", "status": "running",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("sync non-desktop_local run expected 403, got %d: %s", resp.StatusCode, raw)
	}

	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_slug":         sp.Slug,
		"prompt":             "Offline desktop codex task",
		"engine":             "acp:codex",
		"model_alias":        "gpt-5.4",
		"execution_locality": contracts.LocalityDesktopLocal,
		"billing_mode":       contracts.BillingModeBYOS,
		"work_dir":           "/workspace/demo",
		"compute_node_slug":  "mac-studio-01",
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("POST desktop_local run expected 202, got %d: %s", resp.StatusCode, raw)
	}
	var dlRes runtimeagent.StartRunResult
	if err := json.Unmarshal(raw, &dlRes); err != nil || dlRes.Run.ExecutionLocality != contracts.LocalityDesktopLocal {
		t.Fatalf("expected desktop_local run, got %s err=%v", raw, err)
	}

	// Non-initiator (writer2) cannot sync writer's desktop_local run -> 403.
	resp, _ = tk.AuthRequest(t, writer2, http.MethodPost, "/api/v1/agent/runs/"+dlRes.Run.ID+"/sync", map[string]any{
		"lease_epoch": 1, "phase": "checkpoint", "status": "running",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("writer2 sync of writer's desktop_local run expected 403, got %d", resp.StatusCode)
	}

	// Stale lease_epoch -> HTTP 409 ERR_LEASE_STALE.
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs/"+dlRes.Run.ID+"/sync", map[string]any{
		"lease_epoch": 99, "phase": "checkpoint", "status": "running",
	})
	if resp.StatusCode != http.StatusConflict || !strings.Contains(string(raw), "ERR_LEASE_STALE") {
		t.Fatalf("stale lease sync expected 409 ERR_LEASE_STALE, got %d: %s", resp.StatusCode, raw)
	}

	// Valid checkpoint sync -> 200.
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs/"+dlRes.Run.ID+"/sync", map[string]any{
		"lease_epoch":         1,
		"phase":               "checkpoint",
		"status":              "running",
		"external_session_id": "codex-sess-42",
		"runner_meta":         map[string]any{"progress": 50},
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"external_session_id":"codex-sess-42"`) {
		t.Fatalf("checkpoint sync expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// Final sync -> 200 completed + deduplicated=false + records zero-cost byos_local usage.
	finalSyncBody := map[string]any{
		"lease_epoch":         1,
		"phase":               "final",
		"status":              "completed",
		"content_md":          "Offline patch completed",
		"external_message_id": "ext-msg-final-1",
		"token_usage":         map[string]any{"prompt_tokens": 300, "completion_tokens": 120},
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs/"+dlRes.Run.ID+"/sync", finalSyncBody)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"deduplicated":false`) || !strings.Contains(string(raw), `"status":"completed"`) {
		t.Fatalf("final sync expected 200 completed deduplicated=false, got %d: %s", resp.StatusCode, raw)
	}

	// Duplicate final sync with same external_message_id -> 200 deduplicated=true (no duplicate ledger write).
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs/"+dlRes.Run.ID+"/sync", finalSyncBody)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"deduplicated":true`) {
		t.Fatalf("duplicate final sync expected 200 deduplicated=true, got %d: %s", resp.StatusCode, raw)
	}

	// Conflicting second final sync with a DIFFERENT external_message_id on an already-completed run
	// MUST fail closed with 409 ERR_LEASE_STALE, preserve original terminal state, and NOT duplicate llm_usage_logs!
	conflictFinalBody := map[string]any{
		"lease_epoch":         1,
		"phase":               "final",
		"status":              "failed",
		"content_md":          "Conflicting overwrite attempt",
		"external_message_id": "ext-msg-final-conflict-2",
		"error":               "injected failure",
		"token_usage":         map[string]any{"prompt_tokens": 999, "completion_tokens": 999},
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs/"+dlRes.Run.ID+"/sync", conflictFinalBody)
	if resp.StatusCode != http.StatusConflict || !strings.Contains(string(raw), "ERR_LEASE_STALE") {
		t.Fatalf("conflicting second final sync expected 409 ERR_LEASE_STALE, got %d: %s", resp.StatusCode, raw)
	}
	preservedDL, err := runSvc.GetRun(ctx, dlRes.Run.ID)
	if err != nil || preservedDL.Status != runtimeagent.RunStatusCompleted || !strings.Contains(string(preservedDL.RunnerMeta), "Offline patch completed") {
		t.Fatalf("conflicting final sync corrupted terminal run: run=%+v err=%v", preservedDL, err)
	}

	var usageCount int
	var totalCost int64
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COUNT(*), COALESCE(SUM(cost_micros), 0)
		FROM llm_usage_logs
		WHERE org_id = $1::uuid AND run_id = $2::uuid AND source = 'byos_local'
	`, tk.Org.ID, dlRes.Run.ID).Scan(&usageCount, &totalCost); err != nil {
		t.Fatalf("query llm_usage_logs: %v", err)
	}
	if usageCount != 1 || totalCost != 0 {
		t.Fatalf("expected exactly 1 zero-cost byos_local usage row, got count=%d cost_micros=%d", usageCount, totalCost)
	}

	// 8. Kill-switch: non-admin -> 403; owner -> 200 aborts active runs in org.
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs/kill-switch", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member kill-switch expected 403, got %d", resp.StatusCode)
	}

	runnerDelay.Store(int64(3 * time.Second))
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_slug": sp.Slug,
		"prompt":     "Kill switch target",
		"wait":       false,
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("start kill-switch target expected 202, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/agent/runs/kill-switch", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("owner kill-switch expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var ksRes contracts.KillSwitchResult
	if err := json.Unmarshal(raw, &ksRes); err != nil || ksRes.AbortedCount < 1 {
		t.Fatalf("expected kill-switch aborted_count >= 1, got %s err=%v", raw, err)
	}

	// 9. Hardening guards: work_dir locality restriction, AgentProfile space/policy checks,
	//    and approval_mode anti-downgrade rank check.
	runnerDelay.Store(0)
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_slug": sp.Slug,
		"prompt":     "server work_dir should fail",
		"work_dir":   "/etc/shadow",
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("work_dir on default/server_process run expected 400, got %d: %s", resp.StatusCode, raw)
	}

	otherSpace := tk.CreateSpace(t, "agent-other-sp", "Other Space")
	profSameSpaceID := uuid.NewString()
	profOtherSpaceID := uuid.NewString()
	profBlockedPolicyID := uuid.NewString()
	h.SetAgentRooms(&stubAgentProfileLookup{
		profiles: map[string]contracts.AgentProfileBridgeSnapshot{
			profSameSpaceID: {
				ID:            profSameSpaceID,
				SpaceID:       sp.ID,
				Slug:          "strict-coder",
				Name:          "Strict Coder",
				Engine:        "pi",
				ModelAlias:    "default",
				DefaultPolicy: json.RawMessage(`{"approval_mode":"confirm_write"}`),
			},
			profOtherSpaceID: {
				ID:      profOtherSpaceID,
				SpaceID: otherSpace.ID,
				Slug:    "other-space-agent",
				Name:    "Other Space Agent",
			},
			profBlockedPolicyID: {
				ID:      profBlockedPolicyID,
				SpaceID: sp.ID,
				Slug:    "cloud-only-agent",
				Name:    "Cloud Only Agent",
			},
		},
		validateErrByID: map[string]error{
			profBlockedPolicyID: errors.New("profile violates space local_only policy"),
		},
	})
	t.Cleanup(func() { h.SetAgentRooms(nil) })

	// Cross-space AgentProfile MUST be rejected with 404.
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_slug":       sp.Slug,
		"prompt":           "cross-space profile attempt",
		"agent_profile_id": profOtherSpaceID,
	})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("cross-space agent_profile_id expected 404, got %d: %s", resp.StatusCode, raw)
	}

	// Policy-violating AgentProfile MUST be rejected with 403.
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_slug":       sp.Slug,
		"prompt":           "blocked policy profile attempt",
		"agent_profile_id": profBlockedPolicyID,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("ValidateProfileForSpace failure expected 403, got %d: %s", resp.StatusCode, raw)
	}

	// Loosening approval_mode from profile's confirm_write -> auto MUST be rejected with 403.
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_slug":       sp.Slug,
		"prompt":           "downgrade approval attempt",
		"agent_profile_id": profSameSpaceID,
		"approval_mode":    "auto",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("approval_mode downgrade (confirm_write -> auto) expected 403, got %d: %s", resp.StatusCode, raw)
	}

	// Tightening approval_mode from profile's confirm_write -> confirm_all MUST succeed -> 202.
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_slug":       sp.Slug,
		"prompt":           "tighten approval ok",
		"agent_profile_id": profSameSpaceID,
		"approval_mode":    "confirm_all",
		"wait":             true,
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("approval_mode tightening (confirm_write -> confirm_all) expected 202, got %d: %s", resp.StatusCode, raw)
	}
}

type stubAgentProfileLookup struct {
	profiles        map[string]contracts.AgentProfileBridgeSnapshot
	validateErrByID map[string]error
}

func (s *stubAgentProfileLookup) GetProfile(_ context.Context, _, profileID string) (*contracts.AgentProfileBridgeSnapshot, error) {
	p, ok := s.profiles[profileID]
	if !ok {
		return nil, runtimeagent.ErrNotFound
	}
	return &p, nil
}

func (s *stubAgentProfileLookup) ValidateProfileForSpace(prof contracts.AgentProfileBridgeSnapshot, _ string) error {
	if err := s.validateErrByID[prof.ID]; err != nil {
		return err
	}
	return nil
}
