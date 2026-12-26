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

func TestSetRunLeaseTiming_DefaultsAndNilSafety(t *testing.T) {
	var nilSvc *Service
	nilSvc.SetRunLeaseTiming(5*time.Second, time.Second)
	if got := nilSvc.runLeaseTTL(); got != defaultRunLeaseTTL {
		t.Fatalf("nil runLeaseTTL = %v, want %v", got, defaultRunLeaseTTL)
	}
	if got := nilSvc.runLeaseHeartbeat(); got != defaultRunLeaseHeartbeat {
		t.Fatalf("nil runLeaseHeartbeat = %v, want %v", got, defaultRunLeaseHeartbeat)
	}

	svc := NewService(nil, nil, nil)
	if got := svc.runLeaseTTL(); got != defaultRunLeaseTTL {
		t.Fatalf("default runLeaseTTL = %v, want %v", got, defaultRunLeaseTTL)
	}
	if got := svc.runLeaseHeartbeat(); got != defaultRunLeaseHeartbeat {
		t.Fatalf("default runLeaseHeartbeat = %v, want %v", got, defaultRunLeaseHeartbeat)
	}
	if !strings.HasPrefix(svc.leaseOwner, "wf-node-") {
		t.Fatalf("unexpected leaseOwner %q", svc.leaseOwner)
	}

	// Non-positive values should be ignored without clobbering defaults.
	svc.SetRunLeaseTiming(0, -1*time.Second)
	if svc.runLeaseTTL() != defaultRunLeaseTTL || svc.runLeaseHeartbeat() != defaultRunLeaseHeartbeat {
		t.Fatalf("non-positive SetRunLeaseTiming must not overwrite existing values")
	}

	// Positive values update atomically.
	svc.SetRunLeaseTiming(45*time.Second, 5*time.Second)
	if got := svc.runLeaseTTL(); got != 45*time.Second {
		t.Fatalf("updated runLeaseTTL = %v, want 45s", got)
	}
	if got := svc.runLeaseHeartbeat(); got != 5*time.Second {
		t.Fatalf("updated runLeaseHeartbeat = %v, want 5s", got)
	}

	// Nil-pool safety for lease/reaper helpers.
	if ok, err := svc.renewDAGRunLease(context.Background(), "run-1"); !ok || err != nil {
		t.Fatalf("nil-pool renewDAGRunLease = (%v, %v), want (true, nil)", ok, err)
	}
	if reaped, err := svc.ReapExpiredRunningDAGRuns(context.Background(), time.Now(), 10); reaped != 0 || err != nil {
		t.Fatalf("nil-pool ReapExpiredRunningDAGRuns = (%d, %v), want (0, nil)", reaped, err)
	}
	if woken, err := svc.ProcessDueWaits(context.Background(), time.Now(), 10); woken != 0 || err != nil {
		t.Fatalf("nil-pool ProcessDueWaits = (%d, %v), want (0, nil)", woken, err)
	}
}

func TestPythonSandbox_BlocksMmapNewAuditEvent(t *testing.T) {
	if strings.Contains(pythonSandboxHarness, `" mmap.__new__"`) {
		t.Fatalf("pythonSandboxHarness still contains leading-space typo in mmap.__new__")
	}
	if !strings.Contains(pythonSandboxHarness, `"mmap.__new__"`) {
		t.Fatalf("pythonSandboxHarness missing mmap.__new__ in blocked_exact")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	_, err := RunPythonCode(ctx, PythonSandboxRequest{
		Code: `
import mmap
m = mmap.mmap(-1, 64)
return {"ok": True}
`,
		Timeout: 3 * time.Second,
	})
	if errors.Is(err, ErrPythonRuntimeUnavailable) {
		t.Skip("python3 runtime unavailable; static harness assertion passed")
	}
	if err == nil {
		t.Fatalf("expected mmap.mmap(-1, 64) to be blocked by PEP 578 audit hook")
	}
	if !strings.Contains(err.Error(), "mmap.__new__") && !strings.Contains(err.Error(), "PermissionError") {
		t.Fatalf("expected audit hook PermissionError for mmap.__new__, got: %v", err)
	}
}

func TestPG17Isolated_DAGLeaseHeartbeatRenewalAndErrRunLeaseLostFencing(t *testing.T) {
	fx := openIsolatedWorkflowsPG(t)
	ctx := context.Background()

	// Part A: Heartbeat renews lease_expires_at while a slow DAG node is running.
	var (
		firstExp  time.Time
		secondExp time.Time
		sampleErr error
	)
	execRenew := ActionExecutorFuncs{
		NotifyFunc: func(stepCtx context.Context, sc StepContext, _ json.RawMessage) (json.RawMessage, error) {
			if err := fx.pool.QueryRow(stepCtx, `SELECT lease_expires_at FROM workflow_runs WHERE id = $1::uuid`, sc.RunID).Scan(&firstExp); err != nil {
				sampleErr = err
				return nil, err
			}
			select {
			case <-time.After(110 * time.Millisecond):
			case <-stepCtx.Done():
				return nil, stepCtx.Err()
			}
			if err := fx.pool.QueryRow(stepCtx, `SELECT lease_expires_at FROM workflow_runs WHERE id = $1::uuid`, sc.RunID).Scan(&secondExp); err != nil {
				sampleErr = err
				return nil, err
			}
			return json.RawMessage(`{"renewed":true}`), nil
		},
	}

	svc := NewService(fx.pool, execRenew, nil)
	svc.SetRunLeaseTiming(200*time.Millisecond, 25*time.Millisecond)

	wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID:   fx.orgID,
		SpaceID: fx.spaceID,
		Name:    "DAG Lease Heartbeat Renewal",
		Graph: &WorkflowGraph{
			Nodes: []WorkflowNode{
				{ID: "n1", Type: StepTypeNotify, Name: "Slow Notify", Config: json.RawMessage(`{"title":"heartbeat"}`)},
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow: %v", err)
	}

	runRes, err := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{})
	if err != nil {
		t.Fatalf("TriggerRun (renewal): %v", err)
	}
	if sampleErr != nil {
		t.Fatalf("lease_expires_at query error: %v", sampleErr)
	}
	if runRes.Status != RunStatusSucceeded {
		t.Fatalf("expected succeeded run, got %s (err=%q)", runRes.Status, runRes.Error)
	}
	if !secondExp.After(firstExp) {
		t.Fatalf("expected heartbeat to advance lease_expires_at: first=%v second=%v", firstExp, secondExp)
	}

	// Part B: Lease theft triggers ErrRunLeaseLost fencing and prevents stale worker overwrite.
	entered := make(chan string, 1)
	execFence := ActionExecutorFuncs{
		NotifyFunc: func(stepCtx context.Context, sc StepContext, _ json.RawMessage) (json.RawMessage, error) {
			entered <- sc.RunID
			<-stepCtx.Done()
			return nil, stepCtx.Err()
		},
	}

	fencedSvc := NewService(fx.pool, execFence, nil)
	fencedSvc.SetRunLeaseTiming(200*time.Millisecond, 20*time.Millisecond)

	wfFence, err := fencedSvc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID:   fx.orgID,
		SpaceID: fx.spaceID,
		Name:    "DAG Lease Loss Fencing",
		Graph: &WorkflowGraph{
			Nodes: []WorkflowNode{
				{ID: "n1", Type: StepTypeNotify, Name: "Blocking Notify", Config: json.RawMessage(`{"title":"fence"}`)},
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow (fence): %v", err)
	}

	type triggerOutcome struct {
		res WorkflowRunWithNodes
		err error
	}
	doneCh := make(chan triggerOutcome, 1)
	go func() {
		r, e := fencedSvc.TriggerRun(ctx, wfFence.ID, TriggerRunInput{})
		doneCh <- triggerOutcome{res: r, err: e}
	}()

	var stolenRunID string
	select {
	case stolenRunID = <-entered:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for DAG node to start")
	}

	// Simulate another worker reclaiming the lease on workflow_runs.
	if _, err := fx.pool.Exec(ctx, `
		UPDATE workflow_runs
		SET lease_owner = 'other-worker-node',
		    lease_expires_at = now() + interval '5 minutes'
		WHERE id = $1::uuid
	`, stolenRunID); err != nil {
		t.Fatalf("steal lease in DB: %v", err)
	}

	select {
	case out := <-doneCh:
		if !errors.Is(out.err, ErrRunLeaseLost) {
			t.Fatalf("expected ErrRunLeaseLost after lease theft, got res.Status=%s err=%v", out.res.Status, out.err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for fenced worker to abort on ErrRunLeaseLost")
	}

	// Verify DB row was NOT clobbered by the fenced worker.
	var dbStatus, dbOwner string
	if err := fx.pool.QueryRow(ctx, `SELECT status, lease_owner FROM workflow_runs WHERE id = $1::uuid`, stolenRunID).Scan(&dbStatus, &dbOwner); err != nil {
		t.Fatalf("query fenced run: %v", err)
	}
	if dbStatus != RunStatusRunning || dbOwner != "other-worker-node" {
		t.Fatalf("fenced worker clobbered run row: status=%q lease_owner=%q", dbStatus, dbOwner)
	}

	// Direct persistDAGSuspension and finalizeDAGRun calls by the stale worker must also fence safely.
	staleRun := WorkflowRun{ID: stolenRunID, Status: RunStatusWaiting, ContextJSON: json.RawMessage(`{}`), FrontierJSON: json.RawMessage(`{}`)}
	if err := fencedSvc.persistDAGSuspension(ctx, wfFence, staleRun, nil); !errors.Is(err, ErrRunLeaseLost) {
		t.Fatalf("expected persistDAGSuspension to return ErrRunLeaseLost, got %v", err)
	}
	staleRun.Status = RunStatusSucceeded
	fencedSvc.finalizeDAGRun(ctx, wfFence, staleRun, nil)
	if err := fx.pool.QueryRow(ctx, `SELECT status, lease_owner FROM workflow_runs WHERE id = $1::uuid`, stolenRunID).Scan(&dbStatus, &dbOwner); err != nil {
		t.Fatalf("query fenced run after finalizeDAGRun: %v", err)
	}
	if dbStatus != RunStatusRunning || dbOwner != "other-worker-node" {
		t.Fatalf("finalizeDAGRun clobbered another worker's lease: status=%q lease_owner=%q", dbStatus, dbOwner)
	}
}

func TestPG17Isolated_ProcessDueWaits_SweepsOrphanResumedWaitAndReapsExpiredRunning(t *testing.T) {
	fx := openIsolatedWorkflowsPG(t)
	ctx := context.Background()

	var downstreamRan atomic.Int32
	exec := ActionExecutorFuncs{
		NotifyFunc: func(_ context.Context, _ StepContext, _ json.RawMessage) (json.RawMessage, error) {
			downstreamRan.Add(1)
			return json.RawMessage(`{"notified":true}`), nil
		},
	}

	svc := NewService(fx.pool, exec, nil)

	// 1. Create a v2 DAG workflow that suspends on wait_webhook and then runs notify.
	wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID:   fx.orgID,
		SpaceID: fx.spaceID,
		Name:    "Orphan Wait Recovery DAG",
		Graph: &WorkflowGraph{
			Nodes: []WorkflowNode{
				{ID: "w1", Type: NodeTypeWaitWebhook, Name: "Wait Hook", Config: json.RawMessage(`{"external_key":"orphan-hook-1"}`)},
				{ID: "n2", Type: StepTypeNotify, Name: "After Hook", Config: json.RawMessage(`{"title":"recovered"}`)},
			},
			Edges: []WorkflowEdge{
				{ID: "e1", Source: "w1", Target: "n2", SourceHandle: "default"},
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow: %v", err)
	}

	run, err := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{})
	if err != nil {
		t.Fatalf("TriggerRun: %v", err)
	}
	if run.Status != RunStatusWaiting {
		t.Fatalf("expected run to suspend in waiting, got %s", run.Status)
	}

	// Simulate Phase-1 wakeup succeeding but caller crashing before Phase-2 CAS drain:
	// wait is status='resumed', consumed_at IS NULL, resumed_at older than unconsumedWaitRetryGrace (5s).
	if _, err := fx.pool.Exec(ctx, `
		UPDATE workflow_run_waits
		SET status = 'resumed',
		    resume_result_json = '{"payload":"recovered"}'::jsonb,
		    resumed_at = now() - interval '15 seconds',
		    consumed_at = NULL
		WHERE run_id = $1::uuid AND node_id = 'w1'
	`, run.ID); err != nil {
		t.Fatalf("simulate orphan Phase-1 wait: %v", err)
	}

	// 2. Seed 3 running v2 DAG runs for ReapExpiredRunningDAGRuns verification:
	//    (a) expired lease, no unconsumed resumed wait -> MUST be reaped to failed
	//    (b) active lease -> MUST stay running
	//    (c) expired lease WITH an unconsumed resumed wait -> MUST NOT be reaped by ReapExpiredRunningDAGRuns
	now := time.Now().UTC()
	graph := EffectiveGraph(wf)
	expiredRun, err := svc.insertDAGWorkflowRun(ctx, wf, RunStatusRunning, 0, "", json.RawMessage(`{}`), graph, json.RawMessage(`{}`), false, "", false, "")
	if err != nil {
		t.Fatalf("insert expiredRun: %v", err)
	}
	activeRun, err := svc.insertDAGWorkflowRun(ctx, wf, RunStatusRunning, 0, "", json.RawMessage(`{}`), graph, json.RawMessage(`{}`), false, "", false, "")
	if err != nil {
		t.Fatalf("insert activeRun: %v", err)
	}
	pendingWaitRun, err := svc.insertDAGWorkflowRun(ctx, wf, RunStatusRunning, 0, "", json.RawMessage(`{}`), graph, json.RawMessage(`{}`), false, "", false, "")
	if err != nil {
		t.Fatalf("insert pendingWaitRun: %v", err)
	}

	if _, err := fx.pool.Exec(ctx, `UPDATE workflow_runs SET lease_expires_at = $2 WHERE id = $1::uuid`, expiredRun.ID, now.Add(-2*time.Minute)); err != nil {
		t.Fatalf("expire expiredRun: %v", err)
	}
	if _, err := fx.pool.Exec(ctx, `UPDATE workflow_runs SET lease_expires_at = $2 WHERE id = $1::uuid`, activeRun.ID, now.Add(5*time.Minute)); err != nil {
		t.Fatalf("extend activeRun: %v", err)
	}
	if _, err := fx.pool.Exec(ctx, `UPDATE workflow_runs SET lease_expires_at = $2 WHERE id = $1::uuid`, pendingWaitRun.ID, now.Add(-2*time.Minute)); err != nil {
		t.Fatalf("expire pendingWaitRun: %v", err)
	}
	// Attach a fresh (within grace window) unconsumed resumed wait to pendingWaitRun so ReapExpiredRunningDAGRuns skips it.
	if _, err := fx.pool.Exec(ctx, `
		INSERT INTO workflow_run_waits (
			org_id, run_id, node_id, iteration_index,
			wait_kind, external_key, payload_json, resume_result_json,
			status, resumed_at, consumed_at
		) VALUES (
			$1::uuid, $2::uuid, 'w1', 0,
			'webhook', 'pending-takeover-1', '{}'::jsonb, '{"ok":true}'::jsonb,
			'resumed', now(), NULL
		)
	`, fx.orgID, pendingWaitRun.ID); err != nil {
		t.Fatalf("insert unconsumed resumed wait on pendingWaitRun: %v", err)
	}

	// Run ReapExpiredRunningDAGRuns directly first to verify exact reaper count & selectivity.
	reaped, err := svc.ReapExpiredRunningDAGRuns(ctx, now, 50)
	if err != nil {
		t.Fatalf("ReapExpiredRunningDAGRuns: %v", err)
	}
	if reaped != 1 {
		t.Fatalf("expected exactly 1 expired run reaped, got %d", reaped)
	}

	var stExpired, errExpired, ownerExpired string
	if err := fx.pool.QueryRow(ctx, `SELECT status, error, lease_owner FROM workflow_runs WHERE id = $1::uuid`, expiredRun.ID).Scan(&stExpired, &errExpired, &ownerExpired); err != nil {
		t.Fatalf("query expiredRun: %v", err)
	}
	if stExpired != RunStatusFailed || ownerExpired != "" || !strings.Contains(errExpired, "lease expired") {
		t.Fatalf("expiredRun not reaped cleanly: status=%q owner=%q err=%q", stExpired, ownerExpired, errExpired)
	}

	var stActive, stPendingWait string
	_ = fx.pool.QueryRow(ctx, `SELECT status FROM workflow_runs WHERE id = $1::uuid`, activeRun.ID).Scan(&stActive)
	_ = fx.pool.QueryRow(ctx, `SELECT status FROM workflow_runs WHERE id = $1::uuid`, pendingWaitRun.ID).Scan(&stPendingWait)
	if stActive != RunStatusRunning {
		t.Fatalf("activeRun should remain running, got %q", stActive)
	}
	if stPendingWait != RunStatusRunning {
		t.Fatalf("pendingWaitRun with unconsumed resumed wait must not be reaped, got %q", stPendingWait)
	}

	// Now run ProcessDueWaits: it should sweep the orphaned Phase-1 wait on `run`, execute `n2`, and complete the run.
	woken, err := svc.ProcessDueWaits(ctx, now, 50)
	if err != nil {
		t.Fatalf("ProcessDueWaits: %v", err)
	}
	if woken < 1 {
		t.Fatalf("expected ProcessDueWaits to wake at least 1 orphaned wait run, got %d", woken)
	}

	recovered, err := svc.GetRunWithNodes(ctx, run.ID)
	if err != nil {
		t.Fatalf("GetRunWithNodes: %v", err)
	}
	if recovered.Status != RunStatusSucceeded {
		t.Fatalf("expected orphan-recovered run to succeed, got %s (err=%q)", recovered.Status, recovered.Error)
	}
	if downstreamRan.Load() != 1 {
		t.Fatalf("expected downstream notify node to run once after orphan sweep, got %d", downstreamRan.Load())
	}

	waits, err := svc.ListRunWaits(ctx, run.ID)
	if err != nil || len(waits) != 1 || waits[0].ConsumedAt == nil {
		t.Fatalf("expected orphan wait to have consumed_at populated, got %+v err=%v", waits, err)
	}
}
