package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestDAGV2PGIntegrationMigrationWaitsCredentialsAndPartialRun(t *testing.T) {
	fx := openIsolatedWorkflowsPG(t)
	ctx := context.Background()

	// 1. Verify embedded migration 0003 is registered and applied cleanly.
	migs := EmbeddedMigrations()
	found0003 := false
	for _, m := range migs {
		if strings.Contains(m, "0003_mod_workflows_dag_v2.sql") {
			found0003 = true
		}
	}
	if !found0003 {
		t.Fatalf("expected 0003_mod_workflows_dag_v2.sql in EmbeddedMigrations(), got %v", migs)
	}

	var approvalCounter atomic.Int32
	var toolCalls atomic.Int32
	exec := ActionExecutorFuncs{
		CreateApprovalFunc: func(_ context.Context, sc StepContext, _ ApprovalCreateRequest) (string, json.RawMessage, error) {
			id := "apv-v2-" + sc.NodeID + "-" + string(rune('0'+approvalCounter.Add(1)))
			out, _ := json.Marshal(map[string]any{"approval_id": id})
			return id, out, nil
		},
	}
	svc := NewService(fx.pool, exec, nil)
	svc.SetVault(fx.vault)
	svc.SetV2Executor(V2NodeExecutorFuncs{
		InvokeToolFunc: func(_ context.Context, _ StepContext, req ToolInvokeRequest) (json.RawMessage, error) {
			toolCalls.Add(1)
			return json.Marshal(map[string]any{"tool": req.ToolName, "ok": true})
		},
	})

	// 2. Encrypted credential CRUD + domain allowlist enforcement.
	cred, err := svc.CreateCredential(ctx, CreateCredentialInput{
		OrgID:          fx.orgID,
		SpaceID:        fx.spaceID,
		Slug:           "stripe-prod",
		Name:           "Stripe Production Key",
		Kind:           CredentialKindHTTPBearer,
		Secret:         json.RawMessage(`{"token":"sk_live_super_secret_123"}`),
		AllowedDomains: []string{"api.stripe.com", "*.stripe.com"},
		CreatedBy:      fx.userID,
	})
	if err != nil {
		t.Fatalf("CreateCredential failed: %v", err)
	}

	// ListCredentials must never expose secret material.
	creds, err := svc.ListCredentials(ctx, fx.orgID, fx.spaceID, "")
	if err != nil || len(creds) != 1 {
		t.Fatalf("ListCredentials failed: len=%d err=%v", len(creds), err)
	}
	listedJSON, _ := json.Marshal(creds)
	if strings.Contains(string(listedJSON), "sk_live_super_secret_123") {
		t.Fatalf("ListCredentials leaked plaintext secret!")
	}

	// ResolveCredentialForDomain allows authorized domain and blocks unauthorized domain.
	resolved, err := svc.ResolveCredentialForDomain(ctx, fx.orgID, fx.spaceID, cred.ID, "https://api.stripe.com/v1/customers")
	if err != nil {
		t.Fatalf("ResolveCredentialForDomain allowed domain failed: %v", err)
	}
	if resolved.Secret["token"] != "sk_live_super_secret_123" {
		t.Fatalf("unexpected decrypted secret: %+v", resolved.Secret)
	}
	if _, err := svc.ResolveCredentialForDomain(ctx, fx.orgID, fx.spaceID, cred.ID, "https://evil.example.com/exfil"); !errors.Is(err, ErrCredentialDomainDenied) {
		t.Fatalf("expected ErrCredentialDomainDenied for evil domain, got %v", err)
	}

	// 3. Multi-wait 0-RAM suspension: parallel approval_gate + wait_timer converging into a final tool node.
	baseNow := time.Date(2026, 6, 1, 10, 0, 0, 0, time.UTC)
	svc.nowFn = func() time.Time { return baseNow }

	graph := WorkflowGraph{
		SchemaVersion: 2,
		Nodes: []WorkflowNode{
			{ID: "trig", Type: NodeTypeTrigger},
			{ID: "gate_a", Type: StepTypeApprovalGate, Config: json.RawMessage(`{"title":"Finance Sign-Off"}`)},
			{ID: "delay_b", Type: NodeTypeWaitTimer, Config: json.RawMessage(`{"delay_seconds":60}`)},
			{ID: "final_tool", Type: NodeTypeTool, JoinMode: JoinModeAll, Config: json.RawMessage(`{"tool_name":"erp_dispatch","arguments":{"order":"{{trigger.order_id}}"}}`)},
		},
		Edges: []WorkflowEdge{
			{ID: "e1", Source: "trig", Target: "gate_a"},
			{ID: "e2", Source: "trig", Target: "delay_b"},
			{ID: "e3", Source: "gate_a", SourceHandle: "approved", Target: "final_tool"},
			{ID: "e4", Source: "delay_b", Target: "final_tool"},
		},
	}

	wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID:         fx.orgID,
		SpaceID:       fx.spaceID,
		Name:          "Parallel Approval + Timer DAG",
		TriggerType:   TriggerManual,
		SchemaVersion: 2,
		Graph:         &graph,
	})
	if err != nil {
		t.Fatalf("CreateWorkflow v2 failed: %v", err)
	}
	if wf.SchemaVersion != 2 || wf.Graph == nil || len(wf.Graph.Nodes) != 4 {
		t.Fatalf("unexpected persisted v2 workflow: schema_version=%d graph=%+v", wf.SchemaVersion, wf.Graph)
	}

	run, err := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{
		TriggerEvent: json.RawMessage(`{"order_id":"ORD-999"}`),
	})
	if err != nil {
		t.Fatalf("TriggerRun v2 failed: %v", err)
	}
	if run.Status != RunStatusWaitingApproval {
		t.Fatalf("expected waiting_approval, got %s", run.Status)
	}
	if len(run.Waits) != 2 {
		t.Fatalf("expected 2 concurrent persisted waits (approval + timer), got %d", len(run.Waits))
	}
	if toolCalls.Load() != 0 {
		t.Fatalf("final_tool must not run before both waits resolve")
	}

	// Wake 1: advance clock by 2 minutes first (timer fires while approval gate is STILL waiting!).
	// Verify run stays 'waiting_approval' (not downgraded to 'waiting') and timer node trace is updated in DB!
	woken, err := svc.ProcessDueWaits(ctx, baseNow.Add(2*time.Minute), 10)
	if err != nil {
		t.Fatalf("ProcessDueWaits failed: %v", err)
	}
	if woken != 1 {
		t.Fatalf("expected 1 woken run, got %d", woken)
	}
	afterTimer, err := svc.GetRunWithNodes(ctx, run.ID)
	if err != nil {
		t.Fatalf("GetRunWithNodes after timer failed: %v", err)
	}
	if afterTimer.Status != RunStatusWaitingApproval {
		t.Fatalf("expected run to remain 'waiting_approval' while approval still pending, got %s", afterTimer.Status)
	}
	timerNodeDone := false
	for _, n := range afterTimer.Nodes {
		if n.NodeID == "delay_b" && n.Status == NodeStatusSucceeded && n.FinishedAt != nil {
			timerNodeDone = true
		}
	}
	if !timerNodeDone {
		t.Fatalf("expected delay_b node_run persisted as succeeded in DB, got %+v", afterTimer.Nodes)
	}
	if toolCalls.Load() != 0 {
		t.Fatalf("final_tool must still wait for approval branch")
	}

	// Simulate redundant HA lease claim with 0 unconsumed waits: lease must be released and status restored (not stuck in 'running').
	afterNoopClaim, err := svc.claimLeaseAndDrainWaits(ctx, run.ID)
	if err != nil {
		t.Fatalf("claimLeaseAndDrainWaits noop failed: %v", err)
	}
	if afterNoopClaim.Status != RunStatusWaitingApproval || afterNoopClaim.LeaseOwner != "" {
		t.Fatalf("expected noop lease claim to restore waiting_approval and release lease, got status=%s lease=%q",
			afterNoopClaim.Status, afterNoopClaim.LeaseOwner)
	}

	// Wake 2: approve gate_a -> final_tool executes and run succeeds, with gate_a persisted succeeded in DB!
	var approvalKey string
	for _, w := range run.Waits {
		if w.WaitKind == WaitKindApproval {
			approvalKey = w.ExternalKey
		}
	}
	finalRun, err := svc.ResumeFromApproval(ctx, approvalKey, DecisionApproved)
	if err != nil {
		t.Fatalf("ResumeFromApproval failed: %v", err)
	}
	if finalRun.Status != RunStatusSucceeded {
		t.Fatalf("expected run succeeded after both waits resolved, got %s (err=%s)", finalRun.Status, finalRun.Error)
	}
	gateNodeDone := false
	for _, n := range finalRun.Nodes {
		if n.NodeID == "gate_a" && n.Status == NodeStatusSucceeded && n.FinishedAt != nil {
			gateNodeDone = true
		}
	}
	if !gateNodeDone {
		t.Fatalf("expected gate_a node_run persisted as succeeded in DB, got %+v", finalRun.Nodes)
	}
	if toolCalls.Load() != 1 {
		t.Fatalf("expected final_tool called once, got %d", toolCalls.Load())
	}

	// 4. CreateWorkflow & UpdateWorkflow v2 with v2 step types in Steps[] must succeed (frontend canvas parity).
	v2StepGraph := WorkflowGraph{
		SchemaVersion: 2,
		Nodes: []WorkflowNode{
			{ID: "trig", Type: NodeTypeTrigger},
			{ID: "c1", Type: NodeTypeCode, Config: json.RawMessage(`{"language":"expr","code":"1 + 1"}`)},
		},
		Edges: []WorkflowEdge{{ID: "e1", Source: "trig", Target: "c1"}},
	}
	v2MixedWf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID:         fx.orgID,
		SpaceID:       fx.spaceID,
		Name:          "V2 With Mirrored Steps",
		TriggerType:   TriggerManual,
		SchemaVersion: 2,
		Graph:         &v2StepGraph,
		Steps: []WorkflowStep{
			{ID: "c1", Type: NodeTypeCode, Config: json.RawMessage(`{"language":"expr","code":"1 + 1"}`)},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow v2 with v2 steps[] failed: %v", err)
	}
	updatedSteps := []WorkflowStep{{ID: "c1", Type: NodeTypeHTTPRequest, Config: json.RawMessage(`{"url":"https://example.com"}`)}}
	if _, err := svc.UpdateWorkflow(ctx, v2MixedWf.ID, UpdateWorkflowInput{Steps: &updatedSteps}); err != nil {
		t.Fatalf("UpdateWorkflow v2 with v2 steps[] failed: %v", err)
	}

	// 5. Cross-space / cross-org sub_workflow IDOR must be rejected with ErrNotFound.
	var otherSpaceID string
	if err := fx.pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'Other Space', $4)
		RETURNING id::text
	`, fx.orgID, fx.userID, "other-space-"+fx.spaceSlug, "/tmp/fdbase-test/other-"+fx.spaceSlug).Scan(&otherSpaceID); err != nil {
		t.Fatalf("seed other space: %v", err)
	}
	otherSpaceWf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID:       fx.orgID,
		SpaceID:     otherSpaceID,
		Name:        "Secret Other Space Flow",
		TriggerType: TriggerManual,
		Steps:       []WorkflowStep{{ID: "n1", Type: StepTypeNotify, Config: json.RawMessage(`{"message":"secret"}`)}},
	})
	if err != nil {
		t.Fatalf("create other space workflow: %v", err)
	}
	idorCfg, _ := json.Marshal(map[string]any{"workflow_id": otherSpaceWf.ID})
	idorGraph := WorkflowGraph{
		SchemaVersion: 2,
		Nodes: []WorkflowNode{
			{ID: "trig", Type: NodeTypeTrigger},
			{ID: "sub", Type: NodeTypeSubWorkflow, Config: idorCfg},
		},
		Edges: []WorkflowEdge{{ID: "e1", Source: "trig", Target: "sub"}},
	}
	idorWf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID:         fx.orgID,
		SpaceID:       fx.spaceID,
		Name:          "SubWorkflow IDOR Attempt",
		TriggerType:   TriggerManual,
		SchemaVersion: 2,
		Graph:         &idorGraph,
	})
	if err != nil {
		t.Fatalf("create idor workflow: %v", err)
	}
	idorRun, err := svc.TriggerRun(ctx, idorWf.ID, TriggerRunInput{})
	if err != nil {
		t.Fatalf("TriggerRun idor returned transport err: %v", err)
	}
	if idorRun.Status != RunStatusFailed || !strings.Contains(idorRun.Error, ErrNotFound.Error()) {
		t.Fatalf("expected cross-space sub_workflow IDOR to fail with ErrNotFound, got status=%s err=%q", idorRun.Status, idorRun.Error)
	}

	// 6. PartialRunWorkflow with PinData persisted in PG.
	partialRun, err := svc.PartialRunWorkflow(ctx, wf.ID, PartialRunInput{
		TargetNodeID: "final_tool",
		TriggerEvent: json.RawMessage(`{"order_id":"ORD-PIN"}`),
		PinData: map[string]json.RawMessage{
			"gate_a":  json.RawMessage(`{"decision":"approved"}`),
			"delay_b": json.RawMessage(`{"waited":true}`),
		},
	})
	if err != nil {
		t.Fatalf("PartialRunWorkflow failed: %v", err)
	}
	if !partialRun.IsPartialRun || partialRun.TargetNodeID != "final_tool" || partialRun.Status != RunStatusSucceeded {
		t.Fatalf("unexpected partial run: is_partial=%v target=%s status=%s err=%s",
			partialRun.IsPartialRun, partialRun.TargetNodeID, partialRun.Status, partialRun.Error)
	}
	if toolCalls.Load() != 2 {
		t.Fatalf("expected final_tool called a second time in partial run, got %d", toolCalls.Load())
	}

	// 5. DeleteCredential cleans up properly.
	if err := svc.DeleteCredential(ctx, fx.orgID, cred.ID); err != nil {
		t.Fatalf("DeleteCredential failed: %v", err)
	}
	if err := svc.DeleteCredential(ctx, fx.orgID, cred.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound deleting already-deleted credential, got %v", err)
	}
}
