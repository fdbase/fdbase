package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	defaultRunLeaseTTL       = 30 * time.Second
	defaultRunLeaseHeartbeat = 10 * time.Second
	unconsumedWaitRetryGrace = 5 * time.Second
)

// ErrRunLeaseLost indicates this worker no longer holds the active single-flight lease on workflow_runs.
var ErrRunLeaseLost = errors.New("workflows: run lease lost or reclaimed by another worker")

func (s *Service) insertDAGWorkflowRun(
	ctx context.Context,
	wf Workflow,
	status string,
	depth int,
	dedupeKey string,
	triggerEvent json.RawMessage,
	graph WorkflowGraph,
	pinDataJSON json.RawMessage,
	isDryRun bool,
	parentRunID string,
	isPartialRun bool,
	targetNodeID string,
) (WorkflowRun, error) {
	graphBytes, err := json.Marshal(graph)
	if err != nil {
		return WorkflowRun{}, fmt.Errorf("workflows: marshal graph snapshot: %w", err)
	}
	pinNorm, err := normalizeJSONObject("pin_data", pinDataJSON)
	if err != nil {
		return WorkflowRun{}, err
	}
	var parentArg any
	if strings.TrimSpace(parentRunID) != "" {
		parentArg = strings.TrimSpace(parentRunID)
	}
	leaseExp := s.now().Add(s.runLeaseTTL())

	var (
		run            WorkflowRun
		rawTrig        []byte
		rawCtx         []byte
		rawFrontier    []byte
		rawPin         []byte
		leaseExpiresAt *time.Time
	)
	err = s.pool.QueryRow(ctx, `
		INSERT INTO workflow_runs (
			workflow_id, org_id, space_id, status, depth,
			dedupe_key, current_step_index, waiting_approval_id,
			is_dry_run, parent_run_id,
			engine_version, graph_snapshot_json, frontier_json, pin_data_json,
			lease_owner, lease_expires_at, is_partial_run, target_node_id,
			trigger_event, context_json, error
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5,
			$6, 0, '',
			$7, $8::uuid,
			2, $9::jsonb, '{}'::jsonb, $10::jsonb,
			$11, $12, $13, $14,
			$15::jsonb, '{}'::jsonb, ''
		)
		RETURNING
			id::text, workflow_id::text, org_id::text, space_id::text,
			status, depth, dedupe_key, current_step_index, waiting_approval_id,
			COALESCE(is_dry_run, false), COALESCE(parent_run_id::text, ''),
			engine_version, frontier_json, pin_data_json,
			lease_owner, lease_expires_at, is_partial_run, target_node_id,
			trigger_event, context_json, error, started_at, finished_at, updated_at
	`, wf.ID, wf.OrgID, wf.SpaceID, status, depth,
		dedupeKey, isDryRun, parentArg,
		string(graphBytes), string(pinNorm),
		s.leaseOwner, leaseExp, isPartialRun, strings.TrimSpace(targetNodeID),
		string(triggerEvent),
	).Scan(
		&run.ID, &run.WorkflowID, &run.OrgID, &run.SpaceID,
		&run.Status, &run.Depth, &run.DedupeKey, &run.CurrentStepIndex, &run.WaitingApprovalID,
		&run.IsDryRun, &run.ParentRunID,
		&run.EngineVersion, &rawFrontier, &rawPin,
		&run.LeaseOwner, &leaseExpiresAt, &run.IsPartialRun, &run.TargetNodeID,
		&rawTrig, &rawCtx, &run.Error, &run.StartedAt, &run.FinishedAt, &run.UpdatedAt,
	)
	if err != nil {
		return WorkflowRun{}, fmt.Errorf("workflows: insert dag workflow run: %w", err)
	}
	run.TriggerEvent = json.RawMessage(rawTrig)
	run.ContextJSON = json.RawMessage(rawCtx)
	run.FrontierJSON = json.RawMessage(rawFrontier)
	run.PinDataJSON = json.RawMessage(rawPin)
	run.LeaseExpiresAt = leaseExpiresAt
	return run, nil
}

func (s *Service) persistDAGNodeRun(ctx context.Context, nr WorkflowNodeRun) {
	if s == nil || s.pool == nil {
		return
	}
	persistCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	var parentNodeArg any
	if strings.TrimSpace(nr.ParentNodeRunID) != "" {
		parentNodeArg = strings.TrimSpace(nr.ParentNodeRunID)
	}
	_, err := s.pool.Exec(persistCtx, `
		INSERT INTO workflow_node_runs (
			id, run_id, step_index, node_id, step_type,
			branch_handle, iteration_index, parent_node_run_id,
			status, input_json, output_json, output_blob_uri,
			attempt, error, started_at, finished_at
		) VALUES (
			$1::uuid, $2::uuid, $3, $4, $5,
			$6, $7, $8::uuid,
			$9, $10::jsonb, $11::jsonb, $12,
			$13, $14, $15, $16
		)
	`, nr.ID, nr.RunID, nr.StepIndex, nr.NodeID, nr.StepType,
		nr.BranchHandle, nr.IterationIndex, parentNodeArg,
		nr.Status, string(normalizeOutSafe(nr.InputJSON)), string(normalizeOutSafe(nr.OutputJSON)), nr.OutputBlobURI,
		nr.Attempt, nr.Error, nr.StartedAt, nr.FinishedAt,
	)
	if err != nil {
		slog.Warn("workflows: persistDAGNodeRun failed", "run_id", nr.RunID, "node_id", nr.NodeID, "error", err)
	}
}

func (s *Service) completeWaitingNodeRun(ctx context.Context, nr WorkflowNodeRun) {
	if s == nil || s.pool == nil {
		return
	}
	persistCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	tag, err := s.pool.Exec(persistCtx, `
		UPDATE workflow_node_runs
		SET status = $3,
		    branch_handle = $4,
		    output_json = $5::jsonb,
		    error = $6,
		    finished_at = COALESCE($7, now())
		WHERE run_id = $1::uuid
		  AND node_id = $2
		  AND status IN ('waiting', 'waiting_approval')
	`, nr.RunID, nr.NodeID, nr.Status, nr.BranchHandle, string(normalizeOutSafe(nr.OutputJSON)), nr.Error, nr.FinishedAt)
	if err != nil {
		slog.Warn("workflows: completeWaitingNodeRun update failed", "run_id", nr.RunID, "node_id", nr.NodeID, "error", err)
		return
	}
	if tag.RowsAffected() == 0 {
		s.persistDAGNodeRun(ctx, nr)
	}
}

func (s *Service) releaseLeaseRestoreWaitStatus(ctx context.Context, runID string) {
	if s == nil || s.pool == nil {
		return
	}
	restoreCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	var waitingApprovalKey string
	var hasAnyWaiting bool
	_ = s.pool.QueryRow(restoreCtx, `
		SELECT
			EXISTS(SELECT 1 FROM workflow_run_waits WHERE run_id = $1::uuid AND status = 'waiting'),
			COALESCE((
				SELECT external_key FROM workflow_run_waits
				WHERE run_id = $1::uuid AND status = 'waiting' AND wait_kind = 'approval'
				ORDER BY created_at ASC LIMIT 1
			), '')
	`, runID).Scan(&hasAnyWaiting, &waitingApprovalKey)

	restoredStatus := RunStatusWaiting
	if waitingApprovalKey != "" {
		restoredStatus = RunStatusWaitingApproval
	} else if !hasAnyWaiting {
		// No remaining waiting waits: keep waiting so a future retry/drain won't get stuck in running.
		restoredStatus = RunStatusWaiting
	}
	_, err := s.pool.Exec(restoreCtx, `
		UPDATE workflow_runs
		SET status = $2,
		    waiting_approval_id = $3,
		    lease_owner = '',
		    lease_expires_at = NULL,
		    updated_at = now()
		WHERE id = $1::uuid
		  AND status = 'running'
		  AND lease_owner = $4
	`, runID, restoredStatus, waitingApprovalKey, s.leaseOwner)
	if err != nil {
		slog.Warn("workflows: releaseLeaseRestoreWaitStatus failed", "run_id", runID, "error", err)
	}
}

func (s *Service) renewDAGRunLease(ctx context.Context, runID string) (bool, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(runID) == "" {
		return true, nil
	}
	rCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	leaseExp := s.now().Add(s.runLeaseTTL())
	tag, err := s.pool.Exec(rCtx, `
		UPDATE workflow_runs
		SET lease_expires_at = $3,
		    updated_at = now()
		WHERE id = $1::uuid
          AND status = 'running'
		  AND lease_owner = $2
	`, runID, s.leaseOwner, leaseExp)
	if err != nil {
		return true, err
	}
	return tag.RowsAffected() > 0, nil
}

func (s *Service) persistDAGSuspension(ctx context.Context, wf Workflow, run WorkflowRun, waits []WorkflowRunWait) error {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return fmt.Errorf("workflows: begin dag suspension tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	tag, err := tx.Exec(ctx, `
		UPDATE workflow_runs
		SET status = $2,
		    waiting_approval_id = $3,
		    context_json = $4::jsonb,
		    frontier_json = $5::jsonb,
		    lease_owner = '',
		    lease_expires_at = NULL,
		    updated_at = now()
		WHERE id = $1::uuid
		  AND status = 'running'
		  AND (lease_owner = $6 OR lease_owner = '')
	`, run.ID, run.Status, run.WaitingApprovalID, string(normalizeOutSafe(run.ContextJSON)), string(normalizeOutSafe(run.FrontierJSON)), s.leaseOwner)
	if err != nil {
		return fmt.Errorf("workflows: mark dag run suspended: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("%w: run %s", ErrRunLeaseLost, run.ID)
	}

	for _, w := range waits {
		if _, err := tx.Exec(ctx, `
			INSERT INTO workflow_run_waits (
				id, org_id, run_id, node_id, iteration_index,
				wait_kind, external_key, resume_at, payload_json, status
			) VALUES (
				$1::uuid, $2::uuid, $3::uuid, $4, $5,
				$6, $7, $8, $9::jsonb, 'waiting'
			)
		`, w.ID, w.OrgID, w.RunID, w.NodeID, w.IterationIndex,
			w.WaitKind, w.ExternalKey, w.ResumeAt, string(normalizeOutSafe(w.PayloadJSON)),
		); err != nil {
			return fmt.Errorf("workflows: insert run wait for node %s: %w", w.NodeID, err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("workflows: commit dag suspension tx: %w", err)
	}

	if run.Status == RunStatusWaitingApproval {
		s.publishRunEvent(ctx, "ext.workflows.run.waiting_approval", wf, run)
	}
	return nil
}

func (s *Service) finalizeDAGRun(ctx context.Context, wf Workflow, run WorkflowRun, _ error) {
	persistCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()

	tag, err := s.pool.Exec(persistCtx, `
		UPDATE workflow_runs
		SET status = $2,
		    waiting_approval_id = '',
		    context_json = $3::jsonb,
		    frontier_json = $4::jsonb,
		    lease_owner = '',
		    lease_expires_at = NULL,
		    error = $5,
		    finished_at = COALESCE($6, now()),
		    updated_at = now()
		WHERE id = $1::uuid
		  AND status = 'running'
		  AND (lease_owner = $7 OR lease_owner = '')
	`, run.ID, run.Status, string(normalizeOutSafe(run.ContextJSON)), string(normalizeOutSafe(run.FrontierJSON)), run.Error, run.FinishedAt, s.leaseOwner)
	if err != nil {
		slog.Error("workflows: finalizeDAGRun failed", "run_id", run.ID, "status", run.Status, "error", err)
		return
	}
	if tag.RowsAffected() == 0 {
		slog.Warn("workflows: skipped finalizeDAGRun due to lost run lease", "run_id", run.ID, "lease_owner", s.leaseOwner)
		return
	}

	if run.Status == RunStatusFailed {
		s.publishRunEvent(persistCtx, "ext.workflows.run.failed", wf, run)
	} else {
		s.publishRunEvent(persistCtx, "ext.workflows.run.completed", wf, run)
	}
}

// ListRunWaits lists all persisted 0-RAM waits for a run ordered by creation time.
func (s *Service) ListRunWaits(ctx context.Context, runID string) ([]WorkflowRunWait, error) {
	if s == nil || s.pool == nil {
		return []WorkflowRunWait{}, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT
			id::text, org_id::text, run_id::text, node_id, iteration_index,
			wait_kind, external_key, resume_at, payload_json, resume_result_json,
			status, created_at, resumed_at, consumed_at
		FROM workflow_run_waits
		WHERE run_id = $1::uuid
		ORDER BY created_at ASC
	`, runID)
	if err != nil {
		return nil, fmt.Errorf("workflows: list run waits: %w", err)
	}
	defer rows.Close()

	out := make([]WorkflowRunWait, 0)
	for rows.Next() {
		var w WorkflowRunWait
		var rawPayload, rawRes []byte
		if err := rows.Scan(
			&w.ID, &w.OrgID, &w.RunID, &w.NodeID, &w.IterationIndex,
			&w.WaitKind, &w.ExternalKey, &w.ResumeAt, &rawPayload, &rawRes,
			&w.Status, &w.CreatedAt, &w.ResumedAt, &w.ConsumedAt,
		); err != nil {
			return nil, fmt.Errorf("workflows: scan run wait: %w", err)
		}
		w.PayloadJSON = json.RawMessage(rawPayload)
		w.ResumeResultJSON = json.RawMessage(rawRes)
		out = append(out, w)
	}
	return out, rows.Err()
}

// ResumeWebhookWait wakes a suspended `wait_webhook` node by its external_key using the
// two-phase HA-safe wakeup protocol.
func (s *Service) ResumeWebhookWait(ctx context.Context, externalKey string, payload json.RawMessage) (WorkflowRunWithNodes, error) {
	return s.ResumeWaitByKey(ctx, WaitKindWebhook, externalKey, payload)
}

// ResumeWaitByKey implements the two-phase HA race-free wakeup protocol:
//   Phase 1: Atomically mark the matching workflow_run_waits row status='resumed' with resume_result_json.
//   Phase 2: CAS-claim the single-flight lease on workflow_runs, drain ALL resumed unconsumed waits
//            (consumed_at IS NULL), and resume the DAG dispatcher.
func (s *Service) ResumeWaitByKey(ctx context.Context, waitKind, externalKey string, result json.RawMessage) (WorkflowRunWithNodes, error) {
	if s == nil || s.pool == nil {
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: workflows service pool unavailable", ErrInvalidInput)
	}
	externalKey = strings.TrimSpace(externalKey)
	if externalKey == "" {
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: external_key is required", ErrInvalidInput)
	}
	resNorm, err := normalizeJSONObject("resume_result", result)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}

	// Phase 1: Atomically transition the individual wait record from waiting -> resumed.
	var runID string
	err = s.pool.QueryRow(ctx, `
		UPDATE workflow_run_waits
		SET status = 'resumed',
		    resume_result_json = $3::jsonb,
		    resumed_at = now()
		WHERE wait_kind = $1
		  AND external_key = $2
		  AND status = 'waiting'
		RETURNING run_id::text
	`, waitKind, externalKey, string(resNorm)).Scan(&runID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return WorkflowRunWithNodes{}, ErrNotFound
		}
		return WorkflowRunWithNodes{}, fmt.Errorf("workflows: phase1 mark wait resumed: %w", err)
	}

	return s.claimLeaseAndDrainWaits(ctx, runID)
}

// ProcessDueWaits scans due `wait_timer` rows (`resume_at <= now`) using PG `FOR UPDATE SKIP LOCKED`,
// marks them `resumed` (Phase 1), and wakes their runs via CAS lease + drain (Phase 2).
// Intended to be called by the 15s HA background scheduler.
func (s *Service) ProcessDueWaits(ctx context.Context, now time.Time, limit int) (int, error) {
	if s == nil || s.pool == nil {
		return 0, nil
	}
	if now.IsZero() {
		now = s.now()
	} else {
		now = now.UTC()
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return 0, fmt.Errorf("workflows: begin ProcessDueWaits tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	rows, err := tx.Query(ctx, `
		WITH due AS (
			SELECT id
			FROM workflow_run_waits
			WHERE status = 'waiting'
			  AND wait_kind = 'timer'
			  AND resume_at IS NOT NULL
			  AND resume_at <= $1
			ORDER BY resume_at ASC
			LIMIT $2
			FOR UPDATE SKIP LOCKED
		)
		UPDATE workflow_run_waits w
		SET status = 'resumed',
		    resume_result_json = jsonb_build_object('timer_fired_at', $3::text),
		    resumed_at = now()
		FROM due
		WHERE w.id = due.id
		RETURNING w.run_id::text
	`, now, limit, now.Format(time.RFC3339Nano))
	if err != nil {
		return 0, fmt.Errorf("workflows: claim due waits: %w", err)
	}

	runIDSet := make(map[string]bool)
	runIDs := make([]string, 0)
	for rows.Next() {
		var rid string
		if err := rows.Scan(&rid); err != nil {
			rows.Close()
			return 0, fmt.Errorf("workflows: scan due wait run_id: %w", err)
		}
		if !runIDSet[rid] {
			runIDSet[rid] = true
			runIDs = append(runIDs, rid)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	if err := tx.Commit(ctx); err != nil {
		return 0, fmt.Errorf("workflows: commit ProcessDueWaits tx: %w", err)
	}

	// Also sweep orphaned Phase-1 resumed waits (`status = 'resumed' AND consumed_at IS NULL`)
	// whose caller crashed or timed out before Phase-2 CAS drain completed.
	orphanRows, oErr := s.pool.Query(ctx, `
		SELECT DISTINCT run_id::text
		FROM workflow_run_waits
		WHERE status = 'resumed'
		  AND consumed_at IS NULL
		  AND (resumed_at IS NULL OR resumed_at <= $1)
		LIMIT $2
	`, now.Add(-unconsumedWaitRetryGrace), limit)
	if oErr == nil {
		for orphanRows.Next() {
			var rid string
			if orphanRows.Scan(&rid) == nil && rid != "" && !runIDSet[rid] {
				runIDSet[rid] = true
				runIDs = append(runIDs, rid)
			}
		}
		orphanRows.Close()
	}

	// Reap crashed v2 DAG runs stuck in `status = 'running'` past `lease_expires_at` when no
	// unconsumed resumed wait is pending to take over the lease.
	_, _ = s.ReapExpiredRunningDAGRuns(ctx, now, limit)

	woken := 0
	var firstErr error
	for _, rid := range runIDs {
		if _, err := s.claimLeaseAndDrainWaits(ctx, rid); err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		woken++
	}
	return woken, firstErr
}

func (s *Service) claimLeaseAndDrainWaits(ctx context.Context, runID string) (WorkflowRunWithNodes, error) {
	leaseExp := s.now().Add(s.runLeaseTTL())

	// Phase 2: CAS-claim single-flight lease on workflow_runs.
	var (
		run          WorkflowRun
		rawTrig      []byte
		rawCtx       []byte
		rawGraph     []byte
		rawFrontier  []byte
		rawPin       []byte
		leaseExpires *time.Time
	)
	err := s.pool.QueryRow(ctx, `
		UPDATE workflow_runs
		SET status = 'running',
		    lease_owner = $2,
		    lease_expires_at = $3,
		    updated_at = now()
		WHERE id = $1::uuid
		  AND (
		      status IN ('waiting', 'waiting_approval')
		      OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at < now()))
		  )
		RETURNING
			id::text, workflow_id::text, org_id::text, space_id::text,
			status, depth, dedupe_key, current_step_index, waiting_approval_id,
			COALESCE(is_dry_run, false), COALESCE(parent_run_id::text, ''),
			engine_version, graph_snapshot_json, frontier_json, pin_data_json,
			lease_owner, lease_expires_at, is_partial_run, target_node_id,
			trigger_event, context_json, error, started_at, finished_at, updated_at
	`, runID, s.leaseOwner, leaseExp).Scan(
		&run.ID, &run.WorkflowID, &run.OrgID, &run.SpaceID,
		&run.Status, &run.Depth, &run.DedupeKey, &run.CurrentStepIndex, &run.WaitingApprovalID,
		&run.IsDryRun, &run.ParentRunID,
		&run.EngineVersion, &rawGraph, &rawFrontier, &rawPin,
		&run.LeaseOwner, &leaseExpires, &run.IsPartialRun, &run.TargetNodeID,
		&rawTrig, &rawCtx, &run.Error, &run.StartedAt, &run.FinishedAt, &run.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			// Another active replica holds the lease and will drain our resumed wait record before suspending.
			return s.GetRunWithNodes(ctx, runID)
		}
		return WorkflowRunWithNodes{}, fmt.Errorf("workflows: phase2 cas claim run lease: %w", err)
	}
	run.TriggerEvent = json.RawMessage(rawTrig)
	run.ContextJSON = json.RawMessage(rawCtx)
	run.FrontierJSON = json.RawMessage(rawFrontier)
	run.PinDataJSON = json.RawMessage(rawPin)
	run.LeaseExpiresAt = leaseExpires

	// Consume all resumed unconsumed waits for this run atomically.
	consumed, err := s.consumeResumedWaits(ctx, run.ID)
	if err != nil {
		s.releaseLeaseRestoreWaitStatus(ctx, run.ID)
		return WorkflowRunWithNodes{}, err
	}
	if len(consumed) == 0 {
		// Another replica already drained the wait record; safely release our lease so the run never zombies in 'running'.
		s.releaseLeaseRestoreWaitStatus(ctx, run.ID)
		return s.GetRunWithNodes(ctx, run.ID)
	}

	wf, err := s.GetWorkflow(ctx, run.WorkflowID)
	if err != nil {
		s.markRunFailedBestEffort(ctx, run, nil, fmt.Sprintf("resume dag load workflow: %v", err))
		return WorkflowRunWithNodes{}, err
	}

	var graph WorkflowGraph
	if len(rawGraph) > 2 && json.Unmarshal(rawGraph, &graph) == nil && len(graph.Nodes) > 0 {
		graph = NormalizeWorkflowGraph(graph)
	} else {
		graph = EffectiveGraph(wf)
	}

	var frontier dagFrontierState
	_ = json.Unmarshal(rawFrontier, &frontier)

	var pinMap map[string]json.RawMessage
	if len(rawPin) > 2 {
		_ = json.Unmarshal(rawPin, &pinMap)
	}

	return s.executeDAG(ctx, wf, run, graph, GraphExecInput{
		TriggerEvent: run.TriggerEvent,
		PinData:      pinMap,
		SeedOutputs:  unmarshalOutputsMap(run.ContextJSON),
		TargetNodeID: run.TargetNodeID,
		DryRun:       run.IsDryRun,
		Persist:      true,
		ResumeWaits:  consumed,
		InitialState: &frontier,
	})
}

func (s *Service) consumeResumedWaits(ctx context.Context, runID string) ([]WorkflowRunWait, error) {
	rows, err := s.pool.Query(ctx, `
		UPDATE workflow_run_waits
		SET consumed_at = now()
		WHERE run_id = $1::uuid
		  AND status = 'resumed'
		  AND consumed_at IS NULL
		RETURNING
			id::text, org_id::text, run_id::text, node_id, iteration_index,
			wait_kind, external_key, resume_at, payload_json, resume_result_json,
			status, created_at, resumed_at, consumed_at
	`, runID)
	if err != nil {
		return nil, fmt.Errorf("workflows: consume resumed waits: %w", err)
	}
	defer rows.Close()

	waits := make([]WorkflowRunWait, 0)
	for rows.Next() {
		var w WorkflowRunWait
		var rawPayload, rawRes []byte
		if err := rows.Scan(
			&w.ID, &w.OrgID, &w.RunID, &w.NodeID, &w.IterationIndex,
			&w.WaitKind, &w.ExternalKey, &w.ResumeAt, &rawPayload, &rawRes,
			&w.Status, &w.CreatedAt, &w.ResumedAt, &w.ConsumedAt,
		); err != nil {
			return nil, fmt.Errorf("workflows: scan consumed wait: %w", err)
		}
		w.PayloadJSON = json.RawMessage(rawPayload)
		w.ResumeResultJSON = json.RawMessage(rawRes)
		waits = append(waits, w)
	}
	return waits, rows.Err()
}

func (s *Service) drainUnconsumedWaitsIfAny(ctx context.Context, _ Workflow, runID string) (WorkflowRunWithNodes, bool, error) {
	var hasUnconsumed bool
	if err := s.pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM workflow_run_waits
			WHERE run_id = $1::uuid
			  AND status = 'resumed'
			  AND consumed_at IS NULL
		)
	`, runID).Scan(&hasUnconsumed); err != nil || !hasUnconsumed {
		return WorkflowRunWithNodes{}, false, err
	}
	res, err := s.claimLeaseAndDrainWaits(ctx, runID)
	return res, err == nil, err
}

// ReapExpiredRunningDAGRuns transitions zombie v2 `workflow_runs` whose `lease_expires_at` has
// expired (and that have no unconsumed resumed wait pending takeover) into `failed`.
func (s *Service) ReapExpiredRunningDAGRuns(ctx context.Context, now time.Time, limit int) (int, error) {
	if s == nil || s.pool == nil {
		return 0, nil
	}
	if now.IsZero() {
		now = s.now()
	} else {
		now = now.UTC()
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	tag, err := s.pool.Exec(ctx, `
		WITH expired AS (
			SELECT r.id
			FROM workflow_runs r
			WHERE r.status = 'running'
			  AND r.engine_version = 2
			  AND r.lease_expires_at IS NOT NULL
			  AND r.lease_expires_at < $1
			  AND NOT EXISTS (
			      SELECT 1 FROM workflow_run_waits w
			      WHERE w.run_id = r.id
			        AND w.status = 'resumed'
			        AND w.consumed_at IS NULL
			  )
			ORDER BY r.lease_expires_at ASC
			LIMIT $2
			FOR UPDATE SKIP LOCKED
		)
		UPDATE workflow_runs r
		SET status = 'failed',
		    lease_owner = '',
		    lease_expires_at = NULL,
		    error = CASE WHEN COALESCE(r.error, '') = '' THEN 'workflow run lease expired (worker crashed)' ELSE r.error END,
		    finished_at = COALESCE(r.finished_at, $1),
		    updated_at = now()
		FROM expired
		WHERE r.id = expired.id
	`, now, limit)
	if err != nil {
		return 0, fmt.Errorf("workflows: reap expired running dag runs: %w", err)
	}
	return int(tag.RowsAffected()), nil
}
