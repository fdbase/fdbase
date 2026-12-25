package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

func (s *Service) persistStepSucceededTx(
	ctx context.Context,
	nodeID, runID string,
	nodeOut, ctxBytes json.RawMessage,
) error {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return fmt.Errorf("workflows: begin step advance tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `
		UPDATE workflow_node_runs
		SET status = 'succeeded',
		    output_json = $2::jsonb,
		    finished_at = now()
		WHERE id = $1::uuid
	`, nodeID, string(nodeOut)); err != nil {
		return fmt.Errorf("workflows: mark node succeeded: %w", err)
	}

	if _, err := tx.Exec(ctx, `
		UPDATE workflow_runs
		SET context_json = $2::jsonb, updated_at = now()
		WHERE id = $1::uuid
	`, runID, string(ctxBytes)); err != nil {
		return fmt.Errorf("workflows: persist step context: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("workflows: commit step advance tx: %w", err)
	}
	return nil
}

func (s *Service) persistApprovalSuspensionTx(
	ctx context.Context,
	nodeID, runID string,
	stepIndex int,
	approvalID string,
	outNorm, ctxBytes json.RawMessage,
) error {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return fmt.Errorf("workflows: begin approval suspension tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `
		UPDATE workflow_node_runs
		SET status = 'waiting_approval',
		    output_json = $2::jsonb
		WHERE id = $1::uuid
	`, nodeID, string(outNorm)); err != nil {
		return fmt.Errorf("workflows: mark node waiting_approval: %w", err)
	}

	if _, err := tx.Exec(ctx, `
		UPDATE workflow_runs
		SET status = 'waiting_approval',
		    current_step_index = $2,
		    waiting_approval_id = $3,
		    context_json = $4::jsonb,
		    updated_at = now()
		WHERE id = $1::uuid
	`, runID, stepIndex, approvalID, string(ctxBytes)); err != nil {
		return fmt.Errorf("workflows: mark run waiting_approval: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("workflows: commit approval suspension tx: %w", err)
	}
	return nil
}

func (s *Service) persistRejectedGateTx(
	ctx context.Context,
	runID string,
	stepIndex int,
	gateOutput json.RawMessage,
	errMsg string,
) error {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return fmt.Errorf("workflows: begin rejected gate tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `
		UPDATE workflow_node_runs
		SET status = 'failed',
		    output_json = $3::jsonb,
		    error = $4,
		    finished_at = now()
		WHERE run_id = $1::uuid AND step_index = $2 AND status = 'waiting_approval'
	`, runID, stepIndex, string(gateOutput), errMsg); err != nil {
		return fmt.Errorf("workflows: update rejected gate node: %w", err)
	}

	if _, err := tx.Exec(ctx, `
		UPDATE workflow_runs
		SET status = 'failed',
		    waiting_approval_id = '',
		    error = $2,
		    finished_at = now(),
		    updated_at = now()
		WHERE id = $1::uuid
	`, runID, errMsg); err != nil {
		return fmt.Errorf("workflows: mark rejected run failed: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("workflows: commit rejected gate tx: %w", err)
	}
	return nil
}

func (s *Service) persistApprovedGateTx(
	ctx context.Context,
	runID string,
	stepIndex int,
	gateOutput, ctxBytes json.RawMessage,
) error {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return fmt.Errorf("workflows: begin approved gate tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `
		UPDATE workflow_node_runs
		SET status = 'succeeded',
		    output_json = $3::jsonb,
		    finished_at = now()
		WHERE run_id = $1::uuid AND step_index = $2 AND status = 'waiting_approval'
	`, runID, stepIndex, string(gateOutput)); err != nil {
		return fmt.Errorf("workflows: update approved gate node: %w", err)
	}

	if _, err := tx.Exec(ctx, `
		UPDATE workflow_runs
		SET waiting_approval_id = '',
		    context_json = $2::jsonb,
		    updated_at = now()
		WHERE id = $1::uuid
	`, runID, string(ctxBytes)); err != nil {
		return fmt.Errorf("workflows: update resumed run context: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("workflows: commit approved gate tx: %w", err)
	}
	return nil
}

func (s *Service) failRun(
	ctx context.Context,
	wf Workflow,
	run WorkflowRun,
	stepIndex int,
	nodeID string,
	execErr error,
) (WorkflowRunWithNodes, error) {
	errMsg := execErr.Error()
	persistCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()

	tx, err := s.pool.BeginTx(persistCtx, pgx.TxOptions{})
	if err != nil {
		slog.Error("workflows: failRun begin tx failed", "run_id", run.ID, "error", err)
	} else {
		defer func() { _ = tx.Rollback(persistCtx) }()
		txOK := true
		if nodeID != "" {
			if _, err := tx.Exec(persistCtx, `
				UPDATE workflow_node_runs
				SET status = 'failed', error = $2, finished_at = now()
				WHERE id = $1::uuid
			`, nodeID, errMsg); err != nil {
				txOK = false
				slog.Warn("workflows: failRun update node status failed", "run_id", run.ID, "node_id", nodeID, "error", err)
			}
		}
		if txOK {
			if _, err := tx.Exec(persistCtx, `
				UPDATE workflow_runs
				SET status = 'failed',
				    current_step_index = $2,
				    waiting_approval_id = '',
				    error = $3,
				    finished_at = now(),
				    updated_at = now()
				WHERE id = $1::uuid
			`, run.ID, stepIndex, errMsg); err != nil {
				txOK = false
				slog.Error("workflows: failRun update run status failed", "run_id", run.ID, "error", err)
			}
		}
		if txOK {
			if err := tx.Commit(persistCtx); err != nil {
				slog.Error("workflows: failRun commit tx failed", "run_id", run.ID, "error", err)
			}
		}
	}

	run.Status = RunStatusFailed
	run.Error = errMsg
	s.publishRunEvent(persistCtx, "ext.workflows.run.failed", wf, run)
	return s.GetRunWithNodes(persistCtx, run.ID)
}

// markRunFailedBestEffort guarantees a claimed run transitions to `failed` with a structured error
// even when the caller's context was canceled or an intermediate DB/metadata lookup failed.
func (s *Service) markRunFailedBestEffort(ctx context.Context, run WorkflowRun, wf *Workflow, errMsg string) {
	if s == nil || strings.TrimSpace(run.ID) == "" {
		return
	}
	baseCtx := context.Background()
	if ctx != nil {
		baseCtx = context.WithoutCancel(ctx)
	}
	persistCtx, cancel := context.WithTimeout(baseCtx, 10*time.Second)
	defer cancel()

	tx, err := s.pool.BeginTx(persistCtx, pgx.TxOptions{})
	if err != nil {
		slog.Error("workflows: markRunFailedBestEffort begin tx failed", "run_id", run.ID, "error", err)
		return
	}
	defer func() { _ = tx.Rollback(persistCtx) }()

	if _, err := tx.Exec(persistCtx, `
		UPDATE workflow_node_runs
		SET status = 'failed',
		    error = $3,
		    finished_at = now()
		WHERE run_id = $1::uuid AND step_index = $2 AND status IN ('running', 'waiting_approval')
	`, run.ID, run.CurrentStepIndex, errMsg); err != nil {
		slog.Warn("workflows: markRunFailedBestEffort update node failed", "run_id", run.ID, "error", err)
		return
	}

	if _, err := tx.Exec(persistCtx, `
		UPDATE workflow_runs
		SET status = 'failed',
		    waiting_approval_id = '',
		    error = $2,
		    finished_at = now(),
		    updated_at = now()
		WHERE id = $1::uuid
	`, run.ID, errMsg); err != nil {
		slog.Error("workflows: markRunFailedBestEffort update run failed", "run_id", run.ID, "error", err)
		return
	}

	if err := tx.Commit(persistCtx); err != nil {
		slog.Error("workflows: markRunFailedBestEffort commit tx failed", "run_id", run.ID, "error", err)
		return
	}

	run.Status = RunStatusFailed
	run.WaitingApprovalID = ""
	run.Error = errMsg
	evtWf := Workflow{
		ID:      run.WorkflowID,
		OrgID:   run.OrgID,
		SpaceID: run.SpaceID,
	}
	if wf != nil {
		evtWf = *wf
	}
	s.publishRunEvent(persistCtx, "ext.workflows.run.failed", evtWf, run)
}

// --- Run Queries ---

// ListRuns lists execution runs for a workflow ordered newest first.
// Empty results always return a non-nil []WorkflowRun{}.
func (s *Service) ListRuns(ctx context.Context, workflowID string, limit int) ([]WorkflowRun, error) {
	workflowID = strings.TrimSpace(workflowID)
	if _, err := uuid.Parse(workflowID); err != nil {
		return nil, fmt.Errorf("%w: invalid workflow_id %q", ErrInvalidInput, workflowID)
	}
	if limit <= 0 {
		limit = defaultRunListLimit
	}
	if limit > maxRunListLimit {
		limit = maxRunListLimit
	}

	rows, err := s.pool.Query(ctx, `
		SELECT
			id::text, workflow_id::text, org_id::text, space_id::text,
			status, depth, dedupe_key, current_step_index, waiting_approval_id,
			COALESCE(is_dry_run, false), COALESCE(parent_run_id::text, ''),
			COALESCE(engine_version, 1), frontier_json, pin_data_json,
			COALESCE(lease_owner, ''), lease_expires_at,
			COALESCE(is_partial_run, false), COALESCE(target_node_id, ''),
			trigger_event, context_json, error, started_at, finished_at, updated_at
		FROM workflow_runs
		WHERE workflow_id = $1::uuid
		ORDER BY started_at DESC
		LIMIT $2
	`, workflowID, limit)
	if err != nil {
		return nil, fmt.Errorf("workflows: list runs: %w", err)
	}
	defer rows.Close()

	runs := make([]WorkflowRun, 0)
	for rows.Next() {
		var r WorkflowRun
		var rawTrig, rawCtx, rawFrontier, rawPin []byte
		if err := rows.Scan(
			&r.ID, &r.WorkflowID, &r.OrgID, &r.SpaceID,
			&r.Status, &r.Depth, &r.DedupeKey, &r.CurrentStepIndex, &r.WaitingApprovalID,
			&r.IsDryRun, &r.ParentRunID,
			&r.EngineVersion, &rawFrontier, &rawPin,
			&r.LeaseOwner, &r.LeaseExpiresAt,
			&r.IsPartialRun, &r.TargetNodeID,
			&rawTrig, &rawCtx, &r.Error, &r.StartedAt, &r.FinishedAt, &r.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("workflows: scan run: %w", err)
		}
		r.TriggerEvent = json.RawMessage(rawTrig)
		r.ContextJSON = json.RawMessage(rawCtx)
		if len(rawFrontier) > 2 {
			r.FrontierJSON = json.RawMessage(rawFrontier)
		}
		if len(rawPin) > 2 {
			r.PinDataJSON = json.RawMessage(rawPin)
		}
		runs = append(runs, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("workflows: iterate runs: %w", err)
	}
	return runs, nil
}

// GetRunWithNodesForOrg returns a single workflow run with its ordered node runs,
// enforcing strict organization ownership (returning ErrNotFound on org mismatch).
func (s *Service) GetRunWithNodesForOrg(ctx context.Context, orgID, runID string) (WorkflowRunWithNodes, error) {
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}
	res, err := s.GetRunWithNodes(ctx, runID)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}
	if res.OrgID != orgID {
		return WorkflowRunWithNodes{}, ErrNotFound
	}
	return res, nil
}

// GetRunWithNodes returns a single workflow run together with all ordered step node runs.
// Empty node lists always return a non-nil []WorkflowNodeRun{}.
func (s *Service) GetRunWithNodes(ctx context.Context, runID string) (WorkflowRunWithNodes, error) {
	runID = strings.TrimSpace(runID)
	if _, err := uuid.Parse(runID); err != nil {
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: invalid run_id %q", ErrInvalidInput, runID)
	}

	var out WorkflowRunWithNodes
	var rawTrig, rawCtx, rawFrontier, rawPin []byte
	err := s.pool.QueryRow(ctx, `
		SELECT
			id::text, workflow_id::text, org_id::text, space_id::text,
			status, depth, dedupe_key, current_step_index, waiting_approval_id,
			COALESCE(is_dry_run, false), COALESCE(parent_run_id::text, ''),
			COALESCE(engine_version, 1), frontier_json, pin_data_json,
			COALESCE(lease_owner, ''), lease_expires_at,
			COALESCE(is_partial_run, false), COALESCE(target_node_id, ''),
			trigger_event, context_json, error, started_at, finished_at, updated_at
		FROM workflow_runs
		WHERE id = $1::uuid
	`, runID).Scan(
		&out.ID, &out.WorkflowID, &out.OrgID, &out.SpaceID,
		&out.Status, &out.Depth, &out.DedupeKey, &out.CurrentStepIndex, &out.WaitingApprovalID,
		&out.IsDryRun, &out.ParentRunID,
		&out.EngineVersion, &rawFrontier, &rawPin,
		&out.LeaseOwner, &out.LeaseExpiresAt,
		&out.IsPartialRun, &out.TargetNodeID,
		&rawTrig, &rawCtx, &out.Error, &out.StartedAt, &out.FinishedAt, &out.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return WorkflowRunWithNodes{}, ErrNotFound
		}
		return WorkflowRunWithNodes{}, fmt.Errorf("workflows: get run: %w", err)
	}
	out.TriggerEvent = json.RawMessage(rawTrig)
	out.ContextJSON = json.RawMessage(rawCtx)
	if len(rawFrontier) > 2 {
		out.FrontierJSON = json.RawMessage(rawFrontier)
	}
	if len(rawPin) > 2 {
		out.PinDataJSON = json.RawMessage(rawPin)
	}

	rows, err := s.pool.Query(ctx, `
		SELECT
			id::text, run_id::text, step_index, COALESCE(node_id, ''), step_type,
			COALESCE(branch_handle, ''), COALESCE(iteration_index, 0),
			COALESCE(parent_node_run_id::text, ''), status,
			input_json, output_json, COALESCE(output_blob_uri, ''),
			attempt, error, started_at, finished_at
		FROM workflow_node_runs
		WHERE run_id = $1::uuid
		ORDER BY step_index ASC, iteration_index ASC, attempt ASC
	`, runID)
	if err != nil {
		return WorkflowRunWithNodes{}, fmt.Errorf("workflows: list node runs: %w", err)
	}
	defer rows.Close()

	nodes := make([]WorkflowNodeRun, 0)
	for rows.Next() {
		var n WorkflowNodeRun
		var rawIn, rawOut []byte
		if err := rows.Scan(
			&n.ID, &n.RunID, &n.StepIndex, &n.NodeID, &n.StepType,
			&n.BranchHandle, &n.IterationIndex, &n.ParentNodeRunID, &n.Status,
			&rawIn, &rawOut, &n.OutputBlobURI,
			&n.Attempt, &n.Error, &n.StartedAt, &n.FinishedAt,
		); err != nil {
			return WorkflowRunWithNodes{}, fmt.Errorf("workflows: scan node run: %w", err)
		}
		n.InputJSON = json.RawMessage(rawIn)
		n.OutputJSON = json.RawMessage(rawOut)
		nodes = append(nodes, n)
	}
	if err := rows.Err(); err != nil {
		return WorkflowRunWithNodes{}, fmt.Errorf("workflows: iterate node runs: %w", err)
	}
	out.Nodes = nodes
	if waits, wErr := s.ListRunWaits(ctx, runID); wErr == nil && len(waits) > 0 {
		out.Waits = waits
	}
	return out, nil
}

// --- Internal helpers ---

func (s *Service) insertWorkflowRun(
	ctx context.Context,
	wf Workflow,
	status string,
	depth int,
	dedupeKey string,
	triggerEvent json.RawMessage,
	finished bool,
) (WorkflowRun, error) {
	return s.insertWorkflowRunEx(ctx, wf, status, depth, dedupeKey, triggerEvent, finished, false, "")
}

func (s *Service) insertWorkflowRunEx(
	ctx context.Context,
	wf Workflow,
	status string,
	depth int,
	dedupeKey string,
	triggerEvent json.RawMessage,
	finished bool,
	isDryRun bool,
	parentRunID string,
) (WorkflowRun, error) {
	var finishedAt *time.Time
	if finished {
		now := s.now()
		finishedAt = &now
	}
	var parentArg any
	if strings.TrimSpace(parentRunID) != "" {
		parentArg = strings.TrimSpace(parentRunID)
	}
	var run WorkflowRun
	var rawTrig, rawCtx []byte
	err := s.pool.QueryRow(ctx, `
		INSERT INTO workflow_runs (
			workflow_id, org_id, space_id, status, depth,
			dedupe_key, current_step_index, waiting_approval_id,
			is_dry_run, parent_run_id,
			trigger_event, context_json, error, finished_at
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5,
			$6, 0, '',
			$7, $8::uuid,
			$9::jsonb, '{}'::jsonb, '', $10
		)
		RETURNING
			id::text, workflow_id::text, org_id::text, space_id::text,
			status, depth, dedupe_key, current_step_index, waiting_approval_id,
			COALESCE(is_dry_run, false), COALESCE(parent_run_id::text, ''),
			trigger_event, context_json, error, started_at, finished_at, updated_at
	`, wf.ID, wf.OrgID, wf.SpaceID, status, depth, dedupeKey, isDryRun, parentArg, string(triggerEvent), finishedAt).Scan(
		&run.ID, &run.WorkflowID, &run.OrgID, &run.SpaceID,
		&run.Status, &run.Depth, &run.DedupeKey, &run.CurrentStepIndex, &run.WaitingApprovalID,
		&run.IsDryRun, &run.ParentRunID,
		&rawTrig, &rawCtx, &run.Error, &run.StartedAt, &run.FinishedAt, &run.UpdatedAt,
	)
	if err != nil {
		return WorkflowRun{}, fmt.Errorf("workflows: insert workflow run: %w", err)
	}
	run.TriggerEvent = json.RawMessage(rawTrig)
	run.ContextJSON = json.RawMessage(rawCtx)
	return run, nil
}

func (s *Service) resolveOrgAndSpace(ctx context.Context, orgID, spaceID, spaceSlug string) (string, string, string, error) {
	orgID = strings.TrimSpace(orgID)
	spaceID = strings.TrimSpace(spaceID)
	spaceSlug = strings.TrimSpace(spaceSlug)

	if orgID != "" {
		if _, err := uuid.Parse(orgID); err != nil {
			return "", "", "", fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
		}
	}

	if spaceID != "" {
		if _, err := uuid.Parse(spaceID); err != nil {
			return "", "", "", fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, spaceID)
		}
		var dbOrgID, dbSlug string
		err := s.pool.QueryRow(ctx, `SELECT org_id::text, slug FROM spaces WHERE id = $1::uuid`, spaceID).Scan(&dbOrgID, &dbSlug)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return "", "", "", fmt.Errorf("%w: space %q", ErrNotFound, spaceID)
			}
			return "", "", "", fmt.Errorf("workflows: lookup space by id: %w", err)
		}
		if orgID != "" && orgID != dbOrgID {
			return "", "", "", fmt.Errorf("%w: space %q does not belong to org %q", ErrInvalidInput, spaceID, orgID)
		}
		return dbOrgID, spaceID, dbSlug, nil
	}

	if spaceSlug != "" {
		var dbID, dbOrgID string
		var err error
		if orgID != "" {
			err = s.pool.QueryRow(ctx, `SELECT id::text, org_id::text FROM spaces WHERE org_id = $1::uuid AND slug = $2 LIMIT 1`, orgID, spaceSlug).Scan(&dbID, &dbOrgID)
		} else {
			err = s.pool.QueryRow(ctx, `SELECT id::text, org_id::text FROM spaces WHERE slug = $1 ORDER BY created_at ASC LIMIT 1`, spaceSlug).Scan(&dbID, &dbOrgID)
		}
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return "", "", "", fmt.Errorf("%w: space %q", ErrNotFound, spaceSlug)
			}
			return "", "", "", fmt.Errorf("workflows: lookup space by slug: %w", err)
		}
		return dbOrgID, dbID, spaceSlug, nil
	}

	return "", "", "", fmt.Errorf("%w: space_id or space_slug is required", ErrInvalidInput)
}

func (s *Service) publishRunEvent(ctx context.Context, eventType string, wf Workflow, run WorkflowRun) {
	if s == nil || s.bus == nil {
		return
	}
	payload, err := json.Marshal(map[string]any{
		"workflow_id":         wf.ID,
		"run_id":              run.ID,
		"space_id":            wf.SpaceID,
		"status":              run.Status,
		"current_step_index":  run.CurrentStepIndex,
		"waiting_approval_id": run.WaitingApprovalID,
		"depth":               run.Depth,
		"error":               run.Error,
	})
	if err != nil {
		return
	}
	subjectURI := ""
	if wf.SpaceSlug != "" {
		subjectURI = fmt.Sprintf("fdb://%s/ext:workflows/run/%s", wf.SpaceSlug, run.ID)
	}
	_ = s.bus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		Type:        eventType,
		Source:      eventSourceWorkflows,
		OrgID:       wf.OrgID,
		SpaceID:     wf.SpaceID,
		SubjectURI:  subjectURI,
		Time:        s.now(),
		Data:        payload,
	})
}
