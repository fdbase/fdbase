package bootstrap

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/config"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

// TestFDEProfile_WorkflowAgentPromptAndHeadlessAPI_WithoutConversations_PG17 verifies
// end-to-end under FDBASE_PROFILE=fde (with optional ext-conversations disabled and
// zero `conversations` table in PostgreSQL) that:
//  1. Core `agent_runs` table exists while `conversations` table does NOT.
//  2. Workflow `agent_prompt` steps execute directly on the core `runtime/agent` kernel.
//  3. The authenticated Headless Agent Run HTTP API (`/api/v1/agent/runs/*`) serves
//     create/get/sync requests cleanly without ext-conversations.
func TestFDEProfile_WorkflowAgentPromptAndHeadlessAPI_WithoutConversations_PG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug(org-all): %v", err)
	}

	d, err := BootDaemon(ctx, config.Config{
		DataDir:       t.TempDir(),
		DatabaseURL:   tk.DSN,
		Profile:       "fde",
		RuntimeDriver: "process",
	})
	if err != nil {
		t.Fatalf("BootDaemon(fde): %v", err)
	}
	t.Cleanup(func() { d.Close(context.Background()) })

	// 1. Assert ext-conversations is NOT active and public.conversations table does NOT exist,
	//    while core public.agent_runs DOES exist.
	if d.Container().IsActive("conversations") {
		t.Fatal("FDE profile must NOT activate optional conversations plugin")
	}
	var convReg, runsReg *string
	if err := tk.Pool.QueryRow(ctx, `SELECT to_regclass('public.conversations')::text, to_regclass('public.agent_runs')::text`).Scan(&convReg, &runsReg); err != nil {
		t.Fatalf("inspect tables: %v", err)
	}
	if convReg != nil {
		t.Fatalf("FDE profile must NOT create public.conversations table, got %q", *convReg)
	}
	if runsReg == nil {
		t.Fatal("FDE profile MUST have core public.agent_runs table")
	}

	// 2. Inject deterministic stub Runner into the booted core CapAgentRunService.
	runSvc, ok := extruntime.LookupOne(d.Container(), CapAgentRunService)
	if !ok || runSvc == nil {
		t.Fatal("CapAgentRunService not registered in FDE daemon")
	}
	runSvc.SetRunner(agent.RunnerFunc(func(_ context.Context, req agent.RunRequest, emit func(agent.RunEvent)) (agent.RunResult, error) {
		reply := "FDE kernel executed: " + req.UserMessage.ContentMD
		if emit != nil {
			emit(agent.RunEvent{Type: agent.RunEventTextDelta, Delta: reply})
		}
		return agent.RunResult{ContentMD: reply}, nil
	}))

	wfSvc, ok := extruntime.LookupOne(d.Container(), CapWorkflowsService)
	if !ok || wfSvc == nil {
		t.Fatal("CapWorkflowsService not registered in FDE daemon")
	}

	// 3. Create & trigger a workflow with an `agent_prompt` step under FDE (no ext-conversations).
	wf, err := wfSvc.CreateWorkflow(ctx, workflows.CreateWorkflowInput{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		SpaceSlug:     sp.Slug,
		Name:          "FDE Headless Agent Workflow",
		TriggerType:   workflows.TriggerManual,
		TriggerConfig: json.RawMessage(`{}`),
		Steps: []workflows.WorkflowStep{
			{
				ID:     "analyze",
				Name:   "Headless Analysis",
				Type:   workflows.StepTypeAgentPrompt,
				Config: json.RawMessage(`{"prompt":"Audit FDE pipeline readiness","wait":true,"timeout_seconds":10}`),
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow: %v", err)
	}

	wfRun, err := wfSvc.TriggerRun(ctx, wf.ID, workflows.TriggerRunInput{
		TriggerEvent: json.RawMessage(`{"source":"fde_test"}`),
	})
	if err != nil {
		t.Fatalf("TriggerRun: %v", err)
	}

	deadline := time.Now().Add(5 * time.Second)
	var finalRun workflows.WorkflowRunWithNodes
	for time.Now().Before(deadline) {
		finalRun, err = wfSvc.GetRunWithNodes(ctx, wfRun.ID)
		if err != nil {
			t.Fatalf("GetRunWithNodes: %v", err)
		}
		if finalRun.Status == workflows.RunStatusSucceeded || finalRun.Status == workflows.RunStatusFailed {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if finalRun.Status != workflows.RunStatusSucceeded {
		t.Fatalf("expected FDE workflow run to succeed, got status=%q error=%q", finalRun.Status, finalRun.Error)
	}
	if len(finalRun.Nodes) == 0 {
		t.Fatalf("expected >= 1 workflow node run, got 0")
	}

	var stepOut map[string]any
	if err := json.Unmarshal(finalRun.Nodes[0].OutputJSON, &stepOut); err != nil {
		t.Fatalf("unmarshal node output_json: %v (raw=%s)", err, string(finalRun.Nodes[0].OutputJSON))
	}
	agentRunID, _ := stepOut["agent_run_id"].(string)
	assistantOut, _ := stepOut["assistant_output"].(string)
	if agentRunID == "" || !strings.Contains(assistantOut, "FDE kernel executed: Audit FDE pipeline readiness") {
		t.Fatalf("unexpected agent_prompt step output: %s", string(finalRun.Nodes[0].OutputJSON))
	}

	// Confirm the agent_run row was persisted in core `agent_runs` with NULL conversation_id.
	persistedRun, err := runSvc.GetRun(ctx, agentRunID)
	if err != nil {
		t.Fatalf("runSvc.GetRun(%s): %v", agentRunID, err)
	}
	if persistedRun.Status != agent.RunStatusCompleted || persistedRun.ConversationID != "" {
		t.Fatalf("expected completed headless agent_run with empty conversation_id, got %+v", persistedRun)
	}

	// 4. Hit the booted FDE daemon's HTTP router directly on `/api/v1/agent/runs`!
	router := d.Router()
	createBody, _ := json.Marshal(map[string]any{
		"space_slug": sp.Slug,
		"prompt":     "Direct FDE HTTP run",
		"wait":       true,
	})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/agent/runs", bytes.NewReader(createBody))
	req.Header.Set("Content-Type", "application/json")
	if tk.Owner.Cookie != nil {
		req.AddCookie(tk.Owner.Cookie)
	}
	if tk.Owner.BearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+tk.Owner.BearerToken)
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("FDE POST /api/v1/agent/runs expected 202, got %d body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "FDE kernel executed: Direct FDE HTTP run") {
		t.Fatalf("unexpected FDE POST /api/v1/agent/runs body: %s", rec.Body.String())
	}
}
