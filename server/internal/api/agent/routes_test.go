package agent_test

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	apiagent "github.com/fdbase/fdbase/server/internal/api/agent"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
	runtimeagent "github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestAgentRunsAPI_AuthTenantIsolationSyncCancelAndOfflineSyncPG17(t *testing.T) {
	h := &apiagent.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	ctx := context.Background()

	spA := tk.CreateSpace(t, "agent-space-a", "Agent Space A")
	spB := tk.CreateSpace(t, "agent-space-b", "Agent Space B")

	writerA := tk.CreateUser(t, "agent_writer_a", "agent_writer_a@test.local", "WriterA!2026", auth.RoleMember)
	writerA2 := tk.CreateUser(t, "agent_writer_a2", "agent_writer_a2@test.local", "WriterA2!2026", auth.RoleMember)
	readerA := tk.CreateUser(t, "agent_reader_a", "agent_reader_a@test.local", "ReaderA!2026", auth.RoleMember)
	outsider := tk.CreateUser(t, "agent_outsider", "agent_outsider@test.local", "Outsider!2026", auth.RoleMember)

	tk.GrantSpaceAccess(t, spA.Slug, writerA.User.ID, auth.PermWrite)
	tk.GrantSpaceAccess(t, spA.Slug, writerA2.User.ID, auth.PermWrite)
	tk.GrantSpaceAccess(t, spA.Slug, readerA.User.ID, auth.PermRead)
	tk.GrantSpaceAccess(t, spB.Slug, outsider.User.ID, auth.PermWrite)

	// Seed a second organization to prove cross-org IDOR isolation (404).
	var otherOrgID, otherOwnerID, otherSpaceID string
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ('agent-other-org', 'Other Org', 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`).Scan(&otherOrgID); err != nil {
		t.Fatalf("seed other org: %v", err)
	}
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, 'other_org_owner', 'other_org_owner@test.local', 'Other Owner', 'owner', 'active')
		RETURNING id::text
	`, otherOrgID).Scan(&otherOwnerID); err != nil {
		t.Fatalf("seed other owner: %v", err)
	}
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path, allow_cross_ref)
		VALUES ($1::uuid, $2::uuid, 'team', 'other-org-space', 'Other Space', '/tmp/other-org-space', false)
		RETURNING id::text
	`, otherOrgID, otherOwnerID).Scan(&otherSpaceID); err != nil {
		t.Fatalf("seed other space: %v", err)
	}

	blockCh := make(chan struct{})
	t.Cleanup(func() { close(blockCh) })

	var lastApprovalMu sync.Mutex
	var lastApprovalPolicy string
	runStore := runtimeagent.NewPGStore(tk.Pool)
	agentSvc := runtimeagent.NewService(
		runStore,
		memory.NewAdmission(memory.Config{}),
		runtimeagent.RunnerFunc(func(rCtx context.Context, req runtimeagent.RunRequest, emit func(runtimeagent.RunEvent)) (runtimeagent.RunResult, error) {
			lastApprovalMu.Lock()
			if req.AgentPolicy != nil {
				lastApprovalPolicy = req.AgentPolicy.ApprovalPolicy
			} else {
				lastApprovalPolicy = ""
			}
			lastApprovalMu.Unlock()
			if req.UserMessage.ContentMD == "wait_forever" {
				select {
				case <-blockCh:
					return runtimeagent.RunResult{ContentMD: "done"}, nil
				case <-rCtx.Done():
					return runtimeagent.RunResult{}, rCtx.Err()
				}
			}
			out := "agent-api-reply:" + req.UserMessage.ContentMD
			if emit != nil {
				emit(runtimeagent.RunEvent{Type: runtimeagent.RunEventTextDelta, Delta: out})
			}
			return runtimeagent.RunResult{ContentMD: out}, nil
		}),
		runtimeagent.WithEventBus(tk.EventBus),
	)

	h.Auth = tk.Auth
	h.Store = tk.Store
	h.Gateway = tk.GatewayStore
	h.Audit = tk.Audit
	h.Agent = agentSvc
	h.Compute = tk.Compute

	// 1. Unauthenticated requests must be rejected with 401 across all 5 routes.
	fakeID := uuid.NewString()
	unauthCases := []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodPost, "/api/v1/agent/runs", map[string]any{"space_slug": spA.Slug, "prompt": "hi"}},
		{http.MethodGet, "/api/v1/agent/runs", nil},
		{http.MethodGet, "/api/v1/agent/runs/" + fakeID, nil},
		{http.MethodPost, "/api/v1/agent/runs/" + fakeID + "/cancel", map[string]any{}},
		{http.MethodPost, "/api/v1/agent/runs/" + fakeID + "/sync", map[string]any{"lease_epoch": 1, "phase": "checkpoint"}},
	}
	for _, tc := range unauthCases {
		resp, _ := tk.AuthRequest(t, testkernel.TestActor{}, tc.method, tc.path, tc.body)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Errorf("unauth %s %s: got %d, want 401", tc.method, tc.path, resp.StatusCode)
		}
	}

	// 2. Reader and outsider cannot start a run in spA (403).
	resp, _ := tk.AuthRequest(t, readerA, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_slug": spA.Slug,
		"prompt":     "hello",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader POST /api/v1/agent/runs: got %d, want 403", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, outsider, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_id": spA.ID,
		"prompt":   "hello",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider POST /api/v1/agent/runs: got %d, want 403", resp.StatusCode)
	}

	// 3. Synchronous headless run creation (wait=true) by writerA succeeds and persists in core agent_runs.
	resp, raw := tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_slug":      spA.Slug,
		"prompt":          "draft contract memo",
		"wait":            true,
		"timeout_seconds": 10,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("writerA sync POST /api/v1/agent/runs failed: %d %s", resp.StatusCode, string(raw))
	}
	var createOut runtimeagent.StartRunResult
	if err := json.Unmarshal(raw, &createOut); err != nil {
		t.Fatalf("unmarshal createOut: %v", err)
	}
	if createOut.Run.ID == "" || createOut.Run.Status != runtimeagent.RunStatusCompleted || createOut.Output != "agent-api-reply:draft contract memo" {
		t.Fatalf("unexpected sync createOut: %+v", createOut)
	}

	// 4. GET /api/v1/agent/runs/{run_id}: readerA can read, outsider gets 403.
	resp, raw = tk.AuthRequest(t, readerA, http.MethodGet, "/api/v1/agent/runs/"+createOut.Run.ID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("readerA GET run: got %d %s", resp.StatusCode, string(raw))
	}
	var getOut struct {
		Run    runtimeagent.AgentRun `json:"run"`
		Output string                `json:"output"`
	}
	_ = json.Unmarshal(raw, &getOut)
	if getOut.Run.ID != createOut.Run.ID || getOut.Output != "agent-api-reply:draft contract memo" {
		t.Fatalf("unexpected GET run response: %+v", getOut)
	}

	resp, _ = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/agent/runs/"+createOut.Run.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider GET run: got %d, want 403", resp.StatusCode)
	}

	// 5. Cross-org IDOR isolation: run belonging to another org MUST return 404 (even to tk.Owner).
	otherRun, err := runStore.CreateRun(ctx, runtimeagent.CreateRunInput{
		OrgID:             otherOrgID,
		SpaceID:           otherSpaceID,
		ExecutionLocality: runtimeagent.LocalityDesktopLocal,
		Status:            runtimeagent.RunStatusRunning,
		RunnerMeta:        json.RawMessage(`{"lease_epoch":1}`),
	})
	if err != nil {
		t.Fatalf("seed other-org run: %v", err)
	}
	for _, tc := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, "/api/v1/agent/runs/" + otherRun.ID, nil},
		{http.MethodPost, "/api/v1/agent/runs/" + otherRun.ID + "/cancel", map[string]any{}},
		{http.MethodPost, "/api/v1/agent/runs/" + otherRun.ID + "/sync", map[string]any{"lease_epoch": 1, "phase": "checkpoint"}},
		{http.MethodPost, "/api/v1/agent/runs", map[string]any{"space_id": spA.ID, "prompt": "link foreign parent", "parent_run_id": otherRun.ID}},
	} {
		resp, raw = tk.AuthRequest(t, tk.Owner, tc.method, tc.path, tc.body)
		if resp.StatusCode != http.StatusNotFound {
			t.Errorf("cross-org %s %s: got %d (%s), want 404", tc.method, tc.path, resp.StatusCode, string(raw))
		}
	}

	// 6. Async blocking run + cancel authorization (writerA2 forbidden 403, writerA succeeds 200).
	resp, raw = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_id": spA.ID,
		"prompt":   "wait_forever",
		"wait":     false,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("async POST /api/v1/agent/runs failed: %d %s", resp.StatusCode, string(raw))
	}
	var asyncOut runtimeagent.StartRunResult
	_ = json.Unmarshal(raw, &asyncOut)

	resp, _ = tk.AuthRequest(t, writerA2, http.MethodPost, "/api/v1/agent/runs/"+asyncOut.Run.ID+"/cancel", map[string]any{})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("non-initiator writerA2 cancel: got %d, want 403", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs/"+asyncOut.Run.ID+"/cancel", map[string]any{"reason": "stop_now"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("initiator writerA cancel failed: %d %s", resp.StatusCode, string(raw))
	}
	var cancelOut struct {
		Run      runtimeagent.AgentRun `json:"run"`
		Canceled bool                  `json:"canceled"`
	}
	_ = json.Unmarshal(raw, &cancelOut)
	if !cancelOut.Canceled || cancelOut.Run.Status != runtimeagent.RunStatusAborted {
		t.Fatalf("unexpected cancelOut: %+v", cancelOut)
	}

	// 7. Desktop-local offline sync route: wrong locality 403, non-initiator 403, stale lease 409,
	// valid checkpoint 200, valid final 200 + idempotent deduplication + Gateway byos_local usage!
	resp, _ = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs/"+createOut.Run.ID+"/sync", map[string]any{
		"lease_epoch": 1,
		"phase":       "checkpoint",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("sync on server_process run: got %d, want 403", resp.StatusCode)
	}

	resp, raw = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_slug":         spA.Slug,
		"execution_locality": "desktop_local",
		"billing_mode":       "byos_subscription",
		"compute_node_slug":  "laptop-1",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("create desktop_local run failed: %d %s", resp.StatusCode, string(raw))
	}
	var dlOut runtimeagent.StartRunResult
	_ = json.Unmarshal(raw, &dlOut)
	if dlOut.LeaseEpoch != 1 {
		t.Fatalf("expected lease_epoch=1, got %d", dlOut.LeaseEpoch)
	}

	// Non-initiator writerA2 cannot sync writerA's desktop_local run.
	resp, _ = tk.AuthRequest(t, writerA2, http.MethodPost, "/api/v1/agent/runs/"+dlOut.Run.ID+"/sync", map[string]any{
		"lease_epoch": 1,
		"phase":       "checkpoint",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("non-initiator sync: got %d, want 403", resp.StatusCode)
	}

	// Stale lease_epoch returns 409 ERR_LEASE_STALE.
	resp, raw = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs/"+dlOut.Run.ID+"/sync", map[string]any{
		"lease_epoch": 5,
		"phase":       "checkpoint",
	})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("stale lease sync: got %d (%s), want 409", resp.StatusCode, string(raw))
	}

	// Valid checkpoint + final + duplicate final.
	resp, raw = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs/"+dlOut.Run.ID+"/sync", map[string]any{
		"lease_epoch":         1,
		"phase":               "checkpoint",
		"external_session_id": "cli-sess-42",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("checkpoint sync failed: %d %s", resp.StatusCode, string(raw))
	}

	finalPayload := map[string]any{
		"lease_epoch":         1,
		"phase":               "final",
		"status":              "completed",
		"content_md":          "desktop final result",
		"external_message_id": "desktop-msg-1",
		"token_usage": map[string]any{
			"model":             "claude-sonnet",
			"prompt_tokens":     120,
			"completion_tokens": 45,
		},
	}
	resp, raw = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs/"+dlOut.Run.ID+"/sync", finalPayload)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("final sync failed: %d %s", resp.StatusCode, string(raw))
	}
	var syncFinal runtimeagent.SyncRunResult
	_ = json.Unmarshal(raw, &syncFinal)
	if syncFinal.Deduplicated || syncFinal.Run.Status != runtimeagent.RunStatusCompleted {
		t.Fatalf("unexpected final sync result: %+v", syncFinal)
	}

	resp, raw = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs/"+dlOut.Run.ID+"/sync", finalPayload)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("duplicate final sync failed: %d %s", resp.StatusCode, string(raw))
	}
	var syncDup runtimeagent.SyncRunResult
	_ = json.Unmarshal(raw, &syncDup)
	if !syncDup.Deduplicated {
		t.Fatalf("expected deduplicated=true on repeat final sync")
	}
	if got := runtimeagent.ExtractOutputMD(syncDup.Run.RunnerMeta); got != "desktop final result" {
		t.Fatalf("expected deduplicated run output preserved, got %q", got)
	}

	// Conflicting external_message_id after finalization must be rejected with 409 ERR_LEASE_STALE.
	resp, raw = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs/"+dlOut.Run.ID+"/sync", map[string]any{
		"lease_epoch":         1,
		"phase":               "final",
		"status":              "completed",
		"content_md":          "conflicting overwrite attempt",
		"external_message_id": "desktop-msg-2",
	})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("conflicting post-final sync: got %d (%s), want 409", resp.StatusCode, string(raw))
	}

	// Verify Gateway recorded 1 byos_local usage entry for the finalized desktop run.
	var usageCount int
	if err := tk.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM llm_usage_logs WHERE run_id = $1::uuid AND source = 'byos_local'`, dlOut.Run.ID).Scan(&usageCount); err != nil {
		t.Fatalf("query llm_usage_logs: %v", err)
	}
	if usageCount != 1 {
		t.Fatalf("expected exactly 1 byos_local usage log row, got %d", usageCount)
	}

	// 8. GET /api/v1/agent/runs respects space ACL (outsider sees 0 runs from spA).
	resp, raw = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/agent/runs", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("outsider list runs: %d %s", resp.StatusCode, string(raw))
	}
	var listOut struct {
		Items []runtimeagent.AgentRun `json:"items"`
	}
	_ = json.Unmarshal(raw, &listOut)
	if len(listOut.Items) != 0 {
		t.Fatalf("expected outsider to see 0 spA runs, got %d", len(listOut.Items))
	}

	resp, raw = tk.AuthRequest(t, readerA, http.MethodGet, "/api/v1/agent/runs?space_slug="+spA.Slug, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("readerA list runs: %d %s", resp.StatusCode, string(raw))
	}
	_ = json.Unmarshal(raw, &listOut)
	if len(listOut.Items) < 3 {
		t.Fatalf("expected readerA to see >=3 runs in spA, got %d", len(listOut.Items))
	}

	// 9. Security guards: server-side work_dir rejection, cross-space agent_profile_id rejection,
	// and monotonic approval_mode enforcement (tighten allowed, downgrade forbidden).
	resp, raw = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_id": spA.ID,
		"prompt":   "escape host dir",
		"work_dir": "/app/data",
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("server_process work_dir: got %d (%s), want 400", resp.StatusCode, string(raw))
	}
	resp, raw = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_id":           spA.ID,
		"execution_locality": "server_container",
		"prompt":             "escape container dir",
		"work_dir":           "/etc",
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("server_container work_dir: got %d (%s), want 400", resp.StatusCode, string(raw))
	}
	resp, raw = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_id":           spA.ID,
		"execution_locality": "desktop_local",
		"billing_mode":       "byos_subscription",
		"work_dir":           "/Users/demo/project",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("desktop_local work_dir should be allowed: got %d (%s)", resp.StatusCode, string(raw))
	}

	profSpaceA := uuid.NewString()
	profSpaceB := uuid.NewString()
	h.SetAgentRooms(stubAgentProfileLookup{
		profiles: map[string]contracts.AgentProfileBridgeSnapshot{
			profSpaceA: {
				ID:            profSpaceA,
				OrgID:         tk.Org.ID,
				SpaceID:       spA.ID,
				Slug:          "strict-a",
				Name:          "Strict A",
				DefaultPolicy: json.RawMessage(`{"approval_mode":"confirm_write"}`),
			},
			profSpaceB: {
				ID:            profSpaceB,
				OrgID:         tk.Org.ID,
				SpaceID:       spB.ID,
				Slug:          "strict-b",
				Name:          "Strict B",
				DefaultPolicy: json.RawMessage(`{"approval_mode":"confirm_all"}`),
			},
		},
	})

	// Cross-space profile (belongs to spB, requested in spA) must return 404.
	resp, raw = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_id":         spA.ID,
		"prompt":           "use spB profile",
		"agent_profile_id": profSpaceB,
	})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("cross-space agent_profile_id: got %d (%s), want 404", resp.StatusCode, string(raw))
	}

	// Attempting to loosen profile approval_mode (confirm_write -> auto) must return 403.
	resp, raw = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_id":         spA.ID,
		"prompt":           "downgrade approval",
		"agent_profile_id": profSpaceA,
		"approval_mode":    "auto",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("downgrade approval_mode: got %d (%s), want 403", resp.StatusCode, string(raw))
	}

	// Tightening profile approval_mode (confirm_write -> confirm_all) must succeed and apply confirm_all.
	resp, raw = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_id":         spA.ID,
		"prompt":           "tighten approval",
		"agent_profile_id": profSpaceA,
		"approval_mode":    "confirm_all",
		"wait":             true,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("tighten approval_mode: got %d (%s), want 200", resp.StatusCode, string(raw))
	}
	lastApprovalMu.Lock()
	gotApproval := lastApprovalPolicy
	lastApprovalMu.Unlock()
	if gotApproval != "confirm_all" {
		t.Fatalf("expected tightened approval policy confirm_all, got %q", gotApproval)
	}

	// 10. Shared-space private conversation-bound run privacy guard (HIGH SECURITY):
	//     writerA creates a conversation-bound run in shared space spA.
	//     Another shared-space member (writerA2 / readerA) MUST NOT list, GET, cancel, or link
	//     it as parent_run_id, while initiator (writerA) and org Owner CAN access it.
	privateConvID := uuid.NewString()
	resp, raw = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_id":        spA.ID,
		"conversation_id": privateConvID,
		"prompt":          "TOP_SECRET_DM_PAYLOAD",
		"wait":            true,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("writerA create conv-bound run: got %d (%s), want 200", resp.StatusCode, string(raw))
	}
	var privConvRun runtimeagent.StartRunResult
	if err := json.Unmarshal(raw, &privConvRun); err != nil || privConvRun.Run.ID == "" {
		t.Fatalf("unmarshal privConvRun: err=%v raw=%s", err, string(raw))
	}

	// writerA2 & readerA (same space spA) MUST get 403 on GET /runs/{id}.
	for name, actor := range map[string]testkernel.TestActor{"writerA2": writerA2, "readerA": readerA} {
		resp, raw = tk.AuthRequest(t, actor, http.MethodGet, "/api/v1/agent/runs/"+privConvRun.Run.ID, nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("SECURITY: %s GET private conv-bound run: got %d (%s), want 403", name, resp.StatusCode, string(raw))
		}
	}

	// writerA2 MUST NOT see writerA's private conv-bound run in GET /runs (with or without space_id or conversation_id filter).
	for _, query := range []string{
		"/api/v1/agent/runs",
		"/api/v1/agent/runs?space_id=" + spA.ID,
		"/api/v1/agent/runs?space_id=" + spA.ID + "&conversation_id=" + privateConvID,
	} {
		resp, raw = tk.AuthRequest(t, writerA2, http.MethodGet, query, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("writerA2 GET %s: got %d (%s), want 200", query, resp.StatusCode, string(raw))
		}
		var listOut struct {
			Items []runtimeagent.AgentRun `json:"items"`
		}
		if err := json.Unmarshal(raw, &listOut); err != nil {
			t.Fatalf("unmarshal list %s: %v", query, err)
		}
		for _, item := range listOut.Items {
			if item.ID == privConvRun.Run.ID {
				t.Fatalf("SECURITY: writerA2 GET %s leaked private conv-bound run %s", query, privConvRun.Run.ID)
			}
		}
	}

	// writerA2 MUST NOT link writerA's private conv-bound run as parent_run_id (404, zero oracle).
	resp, raw = tk.AuthRequest(t, writerA2, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_id":      spA.ID,
		"prompt":        "hijack parent",
		"parent_run_id": privConvRun.Run.ID,
	})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("SECURITY: writerA2 POST with private conv-bound parent_run_id: got %d (%s), want 404", resp.StatusCode, string(raw))
	}

	// writerA2 MUST NOT cancel a running conv-bound run triggered by writerA (403).
	resp, raw = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_id":        spA.ID,
		"conversation_id": privateConvID,
		"prompt":          "wait_forever",
		"wait":            false,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("writerA create active conv-bound run: got %d (%s), want 200", resp.StatusCode, string(raw))
	}
	var activePrivRun runtimeagent.StartRunResult
	_ = json.Unmarshal(raw, &activePrivRun)
	resp, raw = tk.AuthRequest(t, writerA2, http.MethodPost, "/api/v1/agent/runs/"+activePrivRun.Run.ID+"/cancel", map[string]any{"reason": "unauthorized"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY: writerA2 cancel private conv-bound run: got %d (%s), want 403", resp.StatusCode, string(raw))
	}

	// Initiator (writerA) and org Owner CAN GET, list, link parent_run_id, and cancel the conv-bound run.
	for name, actor := range map[string]testkernel.TestActor{"writerA": writerA, "owner": tk.Owner} {
		resp, raw = tk.AuthRequest(t, actor, http.MethodGet, "/api/v1/agent/runs/"+privConvRun.Run.ID, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s GET own/admin conv-bound run: got %d (%s), want 200", name, resp.StatusCode, string(raw))
		}
	}
	resp, raw = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs", map[string]any{
		"space_id":      spA.ID,
		"prompt":        "follow-up child",
		"parent_run_id": privConvRun.Run.ID,
		"wait":          true,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("writerA link own conv-bound parent_run_id: got %d (%s), want 200", resp.StatusCode, string(raw))
	}
	resp, raw = tk.AuthRequest(t, writerA, http.MethodPost, "/api/v1/agent/runs/"+activePrivRun.Run.ID+"/cancel", map[string]any{"reason": "done"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("writerA cancel own conv-bound run: got %d (%s), want 200", resp.StatusCode, string(raw))
	}

	// 11. Error mapper coverage for standalone runtime/agent errors without api/conversations import.
	if st := httpx.MapErrStatus(runtimeagent.ErrLeaseStale); st != http.StatusConflict {
		t.Errorf("MapErrStatus(ErrLeaseStale) = %d, want 409", st)
	}
	if code := httpx.MapErrCode(runtimeagent.ErrLeaseStale); code != "ERR_LEASE_STALE" {
		t.Errorf("MapErrCode(ErrLeaseStale) = %q, want ERR_LEASE_STALE", code)
	}
	_ = time.Second
}

type stubAgentProfileLookup struct {
	profiles map[string]contracts.AgentProfileBridgeSnapshot
}

func (s stubAgentProfileLookup) GetProfile(_ context.Context, orgID, profileID string) (*contracts.AgentProfileBridgeSnapshot, error) {
	p, ok := s.profiles[profileID]
	if !ok || p.OrgID != orgID {
		return nil, runtimeagent.ErrNotFound
	}
	return &p, nil
}

func (s stubAgentProfileLookup) ValidateProfileForSpace(_ contracts.AgentProfileBridgeSnapshot, _ string) error {
	return nil
}
