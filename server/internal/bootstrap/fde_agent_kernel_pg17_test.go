package bootstrap

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

// TestFDEProfile_AgentPromptAndHeadlessAgentAPI_WithoutConversationsPG17 verifies that
// under FDBASE_PROFILE=fde (where ext-conversations is NOT enabled and public.conversations
// does NOT exist):
//  1. Core migrations create public.agent_runs with zero conversations tables.
//  2. Workflow `agent_prompt` nodes execute directly on `runtime/agent` and persist `agent_runs`.
//  3. Authenticated `/api/v1/agent/runs` HTTP endpoints are mounted and functional.
func TestFDEProfile_AgentPromptAndHeadlessAgentAPI_WithoutConversationsPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	cfg := config.Config{
		DataDir:     tk.DataDir,
		DatabaseURL: tk.DSN,
		Profile:     config.ProfileFDE,
		Port:        "0",
	}

	enabled, err := ResolveEnabledBuiltinModules(cfg)
	if err != nil {
		t.Fatalf("ResolveEnabledBuiltinModules(fde): %v", err)
	}
	if enabled[contracts.ConversationsModuleSlug] {
		t.Fatalf("expected conversations module disabled under FDBASE_PROFILE=fde")
	}
	if !enabled[workflows.ModuleSlug] {
		t.Fatalf("expected workflows module enabled under FDBASE_PROFILE=fde")
	}

	d, err := BootDaemon(ctx, cfg)
	if err != nil {
		t.Fatalf("BootDaemon(fde): %v", err)
	}
	t.Cleanup(func() {
		cCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		d.Close(cCtx)
	})

	// 1. Verify conversations table does NOT exist while agent_runs DOES exist.
	var convsExists, runsExists bool
	if err := tk.Pool.QueryRow(ctx, `SELECT to_regclass('public.conversations') IS NOT NULL, to_regclass('public.agent_runs') IS NOT NULL`).Scan(&convsExists, &runsExists); err != nil {
		t.Fatalf("probe tables under fde: %v", err)
	}
	if convsExists {
		t.Fatalf("FDBASE_PROFILE=fde must NOT create public.conversations table")
	}
	if !runsExists {
		t.Fatalf("FDBASE_PROFILE=fde MUST have core public.agent_runs table")
	}

	// 2. Verify workflow `agent_prompt` executes directly on core runtime/agent without ext-conversations.
	wfSvc, ok := extruntime.LookupOne(d.Container(), CapWorkflowsService)
	if !ok || wfSvc == nil {
		t.Fatalf("expected CapWorkflowsService active under FDBASE_PROFILE=fde")
	}
	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug(org-all): %v", err)
	}
	wf, err := wfSvc.CreateWorkflow(ctx, workflows.CreateWorkflowInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		Name:        "FDE Headless Agent Flow",
		TriggerType: workflows.TriggerManual,
		Steps: []workflows.WorkflowStep{
			{
				ID:   "step_agent",
				Name: "Summarize Status",
				Type: workflows.StepTypeAgentPrompt,
				Config: json.RawMessage(`{
					"prompt": "Provide a quick status check for org-all.",
					"wait": true,
					"timeout_seconds": 15
				}`),
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow under fde: %v", err)
	}

	runRes, err := wfSvc.TriggerRun(ctx, wf.ID, workflows.TriggerRunInput{})
	if err != nil {
		t.Fatalf("TriggerRun agent_prompt under fde failed: %v", err)
	}
	if runRes.Status != workflows.RunStatusSucceeded || len(runRes.Nodes) != 1 {
		t.Fatalf("expected succeeded workflow run under fde, got status=%q error=%q", runRes.Status, runRes.Error)
	}
	var nodeOut struct {
		AgentRunID      string `json:"agent_run_id"`
		Status          string `json:"status"`
		AssistantOutput string `json:"assistant_output"`
		Mode            string `json:"mode"`
	}
	if err := json.Unmarshal(runRes.Nodes[0].OutputJSON, &nodeOut); err != nil {
		t.Fatalf("unmarshal agent_prompt node output: %v", err)
	}
	if nodeOut.Mode != "kernel" || nodeOut.AgentRunID == "" || nodeOut.Status != agent.RunStatusCompleted {
		t.Fatalf("unexpected fde agent_prompt output: %+v (raw=%s)", nodeOut, string(runRes.Nodes[0].OutputJSON))
	}

	var dbExists bool
	if err := tk.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM agent_runs WHERE id = $1::uuid AND conversation_id IS NULL)`, nodeOut.AgentRunID).Scan(&dbExists); err != nil || !dbExists {
		t.Fatalf("expected headless agent_runs row %q with NULL conversation_id (exists=%v err=%v)", nodeOut.AgentRunID, dbExists, err)
	}

	// 3. Verify /api/v1/agent/runs is mounted on the FDE daemon router and enforces auth (401 unauth).
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/agent/runs", strings.NewReader(`{"space_slug":"org-all","prompt":"ping"}`))
	req.Header.Set("Content-Type", "application/json")
	d.Router().ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on unauthenticated POST /api/v1/agent/runs under fde, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Authenticated GET /api/v1/agent/runs/{run_id} returns the workflow's agent run.
	getRec := httptest.NewRecorder()
	getReq := httptest.NewRequest(http.MethodGet, "/api/v1/agent/runs/"+nodeOut.AgentRunID, nil)
	if tk.Owner.Cookie != nil {
		getReq.AddCookie(tk.Owner.Cookie)
	} else if tk.Owner.BearerToken != "" {
		getReq.Header.Set("Authorization", "Bearer "+tk.Owner.BearerToken)
	}
	d.Router().ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusOK || !strings.Contains(getRec.Body.String(), nodeOut.AgentRunID) {
		t.Fatalf("expected 200 GET /api/v1/agent/runs/%s under fde, got %d body=%s", nodeOut.AgentRunID, getRec.Code, getRec.Body.String())
	}
}
