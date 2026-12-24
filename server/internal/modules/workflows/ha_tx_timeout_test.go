package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestWorkflowEngine_AtomicTxRollback_StepAdvanceAndApprovalSuspension_PG17(t *testing.T) {
	fx := openIsolatedWorkflowsPG(t)
	ctx := context.Background()

	t.Run("step advance rolls back node update when workflow_runs context update fails", func(t *testing.T) {
		svc := NewService(fx.pool, ActionExecutorFuncs{
			NotifyFunc: func(_ context.Context, _ StepContext, _ json.RawMessage) (json.RawMessage, error) {
				return json.RawMessage(`{"delivered":true}`), nil
			},
		}, nil)

		wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
			OrgID:       fx.orgID,
			SpaceSlug:   fx.spaceSlug,
			Name:        "Atomic Step Advance Test",
			TriggerType: TriggerManual,
			Steps: []WorkflowStep{
				{ID: "s1", Type: StepTypeNotify, Config: json.RawMessage(`{"title":"hello"}`)},
			},
		})
		if err != nil {
			t.Fatalf("CreateWorkflow: %v", err)
		}

		// Fault-inject failure specifically on the paired workflow_runs.context_json UPDATE.
		if _, err := fx.pool.Exec(ctx, `
			CREATE OR REPLACE FUNCTION test_fail_wf_run_context_update() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				IF NEW.context_json IS DISTINCT FROM OLD.context_json THEN
					RAISE EXCEPTION 'simulated crash updating workflow_runs.context_json';
				END IF;
				RETURN NEW;
			END;
			$$;
			CREATE TRIGGER trg_test_fail_wf_run_ctx
				BEFORE UPDATE ON workflow_runs
				FOR EACH ROW EXECUTE FUNCTION test_fail_wf_run_context_update();
		`); err != nil {
			t.Fatalf("install fault trigger: %v", err)
		}
		defer func() {
			_, _ = fx.pool.Exec(ctx, `DROP TRIGGER IF EXISTS trg_test_fail_wf_run_ctx ON workflow_runs`)
			_, _ = fx.pool.Exec(ctx, `DROP FUNCTION IF EXISTS test_fail_wf_run_context_update()`)
		}()

		_, runErr := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{
			TriggerEvent: json.RawMessage(`{"source":"tx-test"}`),
		})
		if runErr == nil {
			t.Fatalf("expected TriggerRun to fail when workflow_runs context update fails")
		}

		runs, err := svc.ListRuns(ctx, wf.ID, 5)
		if err != nil || len(runs) != 1 {
			t.Fatalf("ListRuns = %v (len=%d), err=%v", runs, len(runs), err)
		}
		full, err := svc.GetRunWithNodes(ctx, runs[0].ID)
		if err != nil {
			t.Fatalf("GetRunWithNodes: %v", err)
		}
		if full.Status != RunStatusFailed {
			t.Fatalf("run.Status = %q, want %q", full.Status, RunStatusFailed)
		}
		if len(full.Nodes) != 1 {
			t.Fatalf("expected 1 node run, got %d", len(full.Nodes))
		}
		// Without atomic tx rollback, workflow_node_runs would stay torn as 'succeeded'
		// while workflow_runs transitioned to 'failed'.
		if full.Nodes[0].Status == NodeStatusSucceeded {
			t.Fatalf("torn state detected: run is %q but node 0 committed as %q", full.Status, full.Nodes[0].Status)
		}
		if full.Nodes[0].Status != NodeStatusFailed {
			t.Fatalf("node[0].Status = %q, want %q", full.Nodes[0].Status, NodeStatusFailed)
		}
	})

	t.Run("approval gate suspension rolls back node waiting_approval when run update fails", func(t *testing.T) {
		svc := NewService(fx.pool, ActionExecutorFuncs{
			CreateApprovalFunc: func(_ context.Context, _ StepContext, _ ApprovalCreateRequest) (string, json.RawMessage, error) {
				return "apv-atomic-tx-1", json.RawMessage(`{"approval_id":"apv-atomic-tx-1"}`), nil
			},
		}, nil)

		wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
			OrgID:       fx.orgID,
			SpaceSlug:   fx.spaceSlug,
			Name:        "Atomic Approval Gate Test",
			TriggerType: TriggerManual,
			Steps: []WorkflowStep{
				{ID: "gate", Type: StepTypeApprovalGate, Config: json.RawMessage(`{"title":"Approve"}`)},
			},
		})
		if err != nil {
			t.Fatalf("CreateWorkflow: %v", err)
		}

		if _, err := fx.pool.Exec(ctx, `
			CREATE OR REPLACE FUNCTION test_fail_wf_run_wait_update() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				IF NEW.status = 'waiting_approval' THEN
					RAISE EXCEPTION 'simulated crash updating workflow_runs waiting_approval';
				END IF;
				RETURN NEW;
			END;
			$$;
			CREATE TRIGGER trg_test_fail_wf_run_wait
				BEFORE UPDATE ON workflow_runs
				FOR EACH ROW EXECUTE FUNCTION test_fail_wf_run_wait_update();
		`); err != nil {
			t.Fatalf("install fault trigger: %v", err)
		}
		defer func() {
			_, _ = fx.pool.Exec(ctx, `DROP TRIGGER IF EXISTS trg_test_fail_wf_run_wait ON workflow_runs`)
			_, _ = fx.pool.Exec(ctx, `DROP FUNCTION IF EXISTS test_fail_wf_run_wait_update()`)
		}()

		_, runErr := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{
			TriggerEvent: json.RawMessage(`{"source":"tx-wait-test"}`),
		})
		if runErr == nil {
			t.Fatalf("expected TriggerRun to fail when waiting_approval run update fails")
		}

		runs, err := svc.ListRuns(ctx, wf.ID, 5)
		if err != nil || len(runs) != 1 {
			t.Fatalf("ListRuns = %v (len=%d), err=%v", runs, len(runs), err)
		}
		full, err := svc.GetRunWithNodes(ctx, runs[0].ID)
		if err != nil {
			t.Fatalf("GetRunWithNodes: %v", err)
		}
		if full.Status == RunStatusWaitingApproval {
			t.Fatalf("run.Status should not be waiting_approval after failed update")
		}
		if len(full.Nodes) != 1 {
			t.Fatalf("expected 1 node run, got %d", len(full.Nodes))
		}
		// Must NOT leave node torn in waiting_approval while run is not waiting_approval.
		if full.Nodes[0].Status == NodeStatusWaitingApproval {
			t.Fatalf("torn state detected: run.Status=%q but node[0].Status=%q", full.Status, full.Nodes[0].Status)
		}
	})

	t.Run("failRun rolls back node failure if workflow_runs failure update fails", func(t *testing.T) {
		svc := NewService(fx.pool, ActionExecutorFuncs{
			HTTPWebhookFunc: func(_ context.Context, _ StepContext, _ json.RawMessage) (json.RawMessage, error) {
				return nil, errors.New("sentinel-fail-tx-error")
			},
		}, nil)

		wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
			OrgID:       fx.orgID,
			SpaceSlug:   fx.spaceSlug,
			Name:        "Atomic FailRun Test",
			TriggerType: TriggerManual,
			Steps: []WorkflowStep{
				{ID: "s_fail", Type: StepTypeHTTPWebhook, Config: json.RawMessage(`{"url":"https://example.invalid"}`)},
			},
		})
		if err != nil {
			t.Fatalf("CreateWorkflow: %v", err)
		}

		if _, err := fx.pool.Exec(ctx, `
			CREATE OR REPLACE FUNCTION test_fail_wf_run_fail_update() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				IF NEW.status = 'failed' AND NEW.error LIKE '%sentinel-fail-tx-error%' THEN
					RAISE EXCEPTION 'simulated crash persisting failRun';
				END IF;
				RETURN NEW;
			END;
			$$;
			CREATE TRIGGER trg_test_fail_wf_run_fail
				BEFORE UPDATE ON workflow_runs
				FOR EACH ROW EXECUTE FUNCTION test_fail_wf_run_fail_update();
		`); err != nil {
			t.Fatalf("install fault trigger: %v", err)
		}
		defer func() {
			_, _ = fx.pool.Exec(ctx, `DROP TRIGGER IF EXISTS trg_test_fail_wf_run_fail ON workflow_runs`)
			_, _ = fx.pool.Exec(ctx, `DROP FUNCTION IF EXISTS test_fail_wf_run_fail_update()`)
		}()

		_, _ = svc.TriggerRun(ctx, wf.ID, TriggerRunInput{
			TriggerEvent: json.RawMessage(`{"source":"tx-fail-test"}`),
		})

		runs, err := svc.ListRuns(ctx, wf.ID, 5)
		if err != nil || len(runs) != 1 {
			t.Fatalf("ListRuns = %v (len=%d), err=%v", runs, len(runs), err)
		}
		full, err := svc.GetRunWithNodes(ctx, runs[0].ID)
		if err != nil {
			t.Fatalf("GetRunWithNodes: %v", err)
		}
		if len(full.Nodes) != 1 {
			t.Fatalf("expected 1 node run, got %d", len(full.Nodes))
		}
		// Because the run update failed inside the tx, the node update MUST also roll back.
		if full.Status != RunStatusRunning || full.Nodes[0].Status != NodeStatusRunning {
			t.Fatalf("expected atomic rollback leaving both run & node running, got run=%q node=%q",
				full.Status, full.Nodes[0].Status)
		}
	})
}

func TestWorkflowEngine_PerStepTimeoutEnforced_PG17(t *testing.T) {
	fx := openIsolatedWorkflowsPG(t)

	t.Run("hung http_webhook step times out promptly", func(t *testing.T) {
		svc := NewService(fx.pool, ActionExecutorFuncs{
			HTTPWebhookFunc: func(stepCtx context.Context, _ StepContext, _ json.RawMessage) (json.RawMessage, error) {
				<-stepCtx.Done()
				return nil, stepCtx.Err()
			},
		}, nil)
		svc.SetStepTimeout(80 * time.Millisecond)

		parentCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		wf, err := svc.CreateWorkflow(parentCtx, CreateWorkflowInput{
			OrgID:       fx.orgID,
			SpaceSlug:   fx.spaceSlug,
			Name:        "Step Timeout Webhook Test",
			TriggerType: TriggerManual,
			Steps: []WorkflowStep{
				{ID: "hung_hook", Type: StepTypeHTTPWebhook, Config: json.RawMessage(`{"url":"https://slow.example"}`)},
			},
		})
		if err != nil {
			t.Fatalf("CreateWorkflow: %v", err)
		}

		start := time.Now()
		res, err := svc.TriggerRun(parentCtx, wf.ID, TriggerRunInput{
			TriggerEvent: json.RawMessage(`{}`),
		})
		elapsed := time.Since(start)
		if err != nil {
			t.Fatalf("TriggerRun returned unexpected error: %v", err)
		}
		if elapsed > 2*time.Second {
			t.Fatalf("expected hung step to time out rapidly (~80ms), took %s", elapsed)
		}
		if res.Status != RunStatusFailed {
			t.Fatalf("run.Status = %q, want %q", res.Status, RunStatusFailed)
		}
		if !strings.Contains(strings.ToLower(res.Error), "timed out") && !strings.Contains(strings.ToLower(res.Error), "deadline exceeded") {
			t.Fatalf("expected timeout error message, got %q", res.Error)
		}
		if len(res.Nodes) != 1 || res.Nodes[0].Status != NodeStatusFailed {
			t.Fatalf("expected failed node run, got %+v", res.Nodes)
		}
	})

	t.Run("hung approval_gate CreateApproval times out promptly", func(t *testing.T) {
		svc := NewService(fx.pool, ActionExecutorFuncs{
			CreateApprovalFunc: func(stepCtx context.Context, _ StepContext, _ ApprovalCreateRequest) (string, json.RawMessage, error) {
				<-stepCtx.Done()
				return "", nil, stepCtx.Err()
			},
		}, nil)
		svc.SetStepTimeout(80 * time.Millisecond)

		parentCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		wf, err := svc.CreateWorkflow(parentCtx, CreateWorkflowInput{
			OrgID:       fx.orgID,
			SpaceSlug:   fx.spaceSlug,
			Name:        "Step Timeout Approval Test",
			TriggerType: TriggerManual,
			Steps: []WorkflowStep{
				{ID: "hung_gate", Type: StepTypeApprovalGate, Config: json.RawMessage(`{"title":"Slow Gate"}`)},
			},
		})
		if err != nil {
			t.Fatalf("CreateWorkflow: %v", err)
		}

		start := time.Now()
		res, err := svc.TriggerRun(parentCtx, wf.ID, TriggerRunInput{
			TriggerEvent: json.RawMessage(`{}`),
		})
		elapsed := time.Since(start)
		if err != nil {
			t.Fatalf("TriggerRun returned unexpected error: %v", err)
		}
		if elapsed > 2*time.Second {
			t.Fatalf("expected hung approval gate to time out rapidly (~80ms), took %s", elapsed)
		}
		if res.Status != RunStatusFailed {
			t.Fatalf("run.Status = %q, want %q", res.Status, RunStatusFailed)
		}
		if !strings.Contains(strings.ToLower(res.Error), "timed out") && !strings.Contains(strings.ToLower(res.Error), "deadline exceeded") {
			t.Fatalf("expected timeout error message, got %q", res.Error)
		}
	})
}
