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

type skippedNodeRecord struct {
	StepIndex  int
	StepType   string
	OutputJSON json.RawMessage
}

// startStepNode atomically advances workflow_runs.current_step_index and inserts the
// running workflow_node_runs row in a single CTE round-trip.
func (s *Service) startStepNode(
	ctx context.Context,
	runID string,
	stepIndex int,
	stepType string,
	stepCfg json.RawMessage,
	attempt int,
) (string, error) {
	var nodeID string
	if attempt <= 1 {
		if err := s.pool.QueryRow(ctx, `
			WITH run_upd AS (
				UPDATE workflow_runs
				SET current_step_index = $2,
				    updated_at = now()
				WHERE id = $1::uuid
			)
			INSERT INTO workflow_node_runs (run_id, step_index, step_type, status, input_json, output_json, attempt)
			VALUES ($1::uuid, $2, $3, 'running', $4::jsonb, '{}'::jsonb, $5)
			RETURNING id::text
		`, runID, stepIndex, stepType, string(stepCfg), attempt).Scan(&nodeID); err != nil {
			return "", fmt.Errorf("workflows: start node run step %d: %w", stepIndex, err)
		}
		return nodeID, nil
	}
	if err := s.pool.QueryRow(ctx, `
		INSERT INTO workflow_node_runs (run_id, step_index, step_type, status, input_json, output_json, attempt)
		VALUES ($1::uuid, $2, $3, 'running', $4::jsonb, '{}'::jsonb, $5)
		RETURNING id::text
	`, runID, stepIndex, stepType, string(stepCfg), attempt).Scan(&nodeID); err != nil {
		return "", fmt.Errorf("workflows: insert retry node run step %d attempt %d: %w", stepIndex, attempt, err)
	}
	return nodeID, nil
}

// persistStepSucceeded atomically marks a node succeeded and incrementally merges its
// output patch into workflow_runs.context_json via PG17 `||` in a single SQL CTE.
// When markRunDone is true, the workflow_runs row also transitions to 'succeeded' in the same RTT.
func (s *Service) persistStepSucceeded(
	ctx context.Context,
	nodeID, runID string,
	stepIndex int,
	nodeOut, ctxPatch json.RawMessage,
	markRunDone bool,
) error {
	if len(ctxPatch) == 0 {
		ctxPatch = emptyJSONObject
	}
	if markRunDone {
		if _, err := s.pool.Exec(ctx, `
			WITH node_upd AS (
				UPDATE workflow_node_runs
				SET status = 'succeeded',
				    output_json = $2::jsonb,
				    finished_at = now()
				WHERE id = $1::uuid
			)
			UPDATE workflow_runs
			SET status = 'succeeded',
			    current_step_index = $4,
			    waiting_approval_id = '',
			    context_json = COALESCE(context_json, '{}'::jsonb) || $5::jsonb,
			    finished_at = now(),
			    updated_at = now()
			WHERE id = $3::uuid
		`, nodeID, string(nodeOut), runID, stepIndex, string(ctxPatch)); err != nil {
			return fmt.Errorf("workflows: persist final step transition: %w", err)
		}
		return nil
	}
	if _, err := s.pool.Exec(ctx, `
		WITH node_upd AS (
			UPDATE workflow_node_runs
			SET status = 'succeeded',
			    output_json = $2::jsonb,
			    finished_at = now()
			WHERE id = $1::uuid
		)
		UPDATE workflow_runs
		SET current_step_index = $4,
		    context_json = COALESCE(context_json, '{}'::jsonb) || $5::jsonb,
		    updated_at = now()
		WHERE id = $3::uuid
	`, nodeID, string(nodeOut), runID, stepIndex, string(ctxPatch)); err != nil {
		return fmt.Errorf("workflows: persist step transition: %w", err)
	}
	return nil
}

// persistConditionStep inserts a completed in-memory condition node and incrementally
// patches workflow_runs.context_json in a single SQL CTE (1 RTT total).
func (s *Service) persistConditionStep(
	ctx context.Context,
	runID string,
	stepIndex, nextStepIndex int,
	stepCfg, nodeOut, ctxPatch json.RawMessage,
	markRunDone bool,
) error {
	if len(ctxPatch) == 0 {
		ctxPatch = emptyJSONObject
	}
	if markRunDone {
		if _, err := s.pool.Exec(ctx, `
			WITH node_ins AS (
				INSERT INTO workflow_node_runs (run_id, step_index, step_type, status, input_json, output_json, attempt, finished_at)
				VALUES ($1::uuid, $2, 'condition', 'succeeded', $3::jsonb, $4::jsonb, 1, now())
			)
			UPDATE workflow_runs
			SET status = 'succeeded',
			    current_step_index = $5,
			    waiting_approval_id = '',
			    context_json = COALESCE(context_json, '{}'::jsonb) || $6::jsonb,
			    finished_at = now(),
			    updated_at = now()
			WHERE id = $1::uuid
		`, runID, stepIndex, string(stepCfg), string(nodeOut), nextStepIndex, string(ctxPatch)); err != nil {
			return fmt.Errorf("workflows: persist final condition step: %w", err)
		}
		return nil
	}
	if _, err := s.pool.Exec(ctx, `
		WITH node_ins AS (
			INSERT INTO workflow_node_runs (run_id, step_index, step_type, status, input_json, output_json, attempt, finished_at)
			VALUES ($1::uuid, $2, 'condition', 'succeeded', $3::jsonb, $4::jsonb, 1, now())
		)
		UPDATE workflow_runs
		SET current_step_index = $5,
		    context_json = COALESCE(context_json, '{}'::jsonb) || $6::jsonb,
		    updated_at = now()
		WHERE id = $1::uuid
	`, runID, stepIndex, string(stepCfg), string(nodeOut), nextStepIndex, string(ctxPatch)); err != nil {
		return fmt.Errorf("workflows: persist condition step: %w", err)
	}
	return nil
}

// persistConditionStepFailed inserts a failed condition node and marks the run failed in 1 CTE.
func (s *Service) persistConditionStepFailed(
	ctx context.Context,
	runID string,
	stepIndex int,
	stepCfg, nodeOut json.RawMessage,
	errMsg string,
) error {
	if len(nodeOut) == 0 {
		nodeOut = emptyJSONObject
	}
	if _, err := s.pool.Exec(ctx, `
		WITH node_ins AS (
			INSERT INTO workflow_node_runs (run_id, step_index, step_type, status, input_json, output_json, attempt, error, finished_at)
			VALUES ($1::uuid, $2, 'condition', 'failed', $3::jsonb, $4::jsonb, 1, $5, now())
		)
		UPDATE workflow_runs
		SET status = 'failed',
		    current_step_index = $2,
		    waiting_approval_id = '',
		    error = $5,
		    finished_at = now(),
		    updated_at = now()
		WHERE id = $1::uuid
	`, runID, stepIndex, string(stepCfg), string(nodeOut), errMsg); err != nil {
		return fmt.Errorf("workflows: persist failed condition step: %w", err)
	}
	return nil
}

func (s *Service) recordSkippedNodesBatch(ctx context.Context, runID string, items []skippedNodeRecord) {
	if len(items) == 0 {
		return
	}
	stepIndices := make([]int, len(items))
	stepTypes := make([]string, len(items))
	outputs := make([]string, len(items))
	for i, it := range items {
		stepIndices[i] = it.StepIndex
		stepTypes[i] = it.StepType
		if len(it.OutputJSON) == 0 {
			outputs[i] = "{}"
		} else {
			outputs[i] = string(it.OutputJSON)
		}
	}
	_, _ = s.pool.Exec(ctx, `
		INSERT INTO workflow_node_runs (run_id, step_index, step_type, status, input_json, output_json, attempt, finished_at)
		SELECT $1::uuid, u.step_index, u.step_type, 'skipped', '{}'::jsonb, u.output_json::jsonb, 1, now()
		FROM UNNEST($2::int[], $3::text[], $4::text[]) AS u(step_index, step_type, output_json)
	`, runID, stepIndices, stepTypes, outputs)
}

func (s *Service) startWaveNodes(
	ctx context.Context,
	runID string,
	currentStepIndex int,
	stepIndices []int,
	stepTypes []string,
	stepInputs []string,
) (map[int]string, error) {
	rows, err := s.pool.Query(ctx, `
		WITH run_upd AS (
			UPDATE workflow_runs
			SET current_step_index = $2,
			    updated_at = now()
			WHERE id = $1::uuid
		)
		INSERT INTO workflow_node_runs (run_id, step_index, step_type, status, input_json, output_json, attempt)
		SELECT $1::uuid, u.step_index, u.step_type, 'running', u.input_json::jsonb, '{}'::jsonb, 1
		FROM UNNEST($3::int[], $4::text[], $5::text[]) AS u(step_index, step_type, input_json)
		RETURNING step_index, id::text
	`, runID, currentStepIndex, stepIndices, stepTypes, stepInputs)
	if err != nil {
		return nil, fmt.Errorf("workflows: start wave nodes: %w", err)
	}
	defer rows.Close()

	nodeIDs := make(map[int]string, len(stepIndices))
	for rows.Next() {
		var idx int
		var id string
		if err := rows.Scan(&idx, &id); err != nil {
			return nil, fmt.Errorf("workflows: scan wave node id: %w", err)
		}
		nodeIDs[idx] = id
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("workflows: iterate wave node ids: %w", err)
	}
	return nodeIDs, nil
}

func (s *Service) persistWaveSucceeded(
	ctx context.Context,
	runID string,
	nextStepIndex int,
	nodeIDs []string,
	nodeOuts []string,
	ctxPatch json.RawMessage,
	markRunDone bool,
) error {
	if len(ctxPatch) == 0 {
		ctxPatch = emptyJSONObject
	}
	if markRunDone {
		if _, err := s.pool.Exec(ctx, `
			WITH node_upd AS (
				UPDATE workflow_node_runs n
				SET status = 'succeeded',
				    output_json = u.output_json::jsonb,
				    finished_at = now()
				FROM UNNEST($1::uuid[], $2::text[]) AS u(id, output_json)
				WHERE n.id = u.id
			)
			UPDATE workflow_runs
			SET status = 'succeeded',
			    current_step_index = $4,
			    waiting_approval_id = '',
			    context_json = COALESCE(context_json, '{}'::jsonb) || $5::jsonb,
			    finished_at = now(),
			    updated_at = now()
			WHERE id = $3::uuid
		`, nodeIDs, nodeOuts, runID, nextStepIndex, string(ctxPatch)); err != nil {
			return fmt.Errorf("workflows: persist final wave transition: %w", err)
		}
		return nil
	}
	if _, err := s.pool.Exec(ctx, `
		WITH node_upd AS (
			UPDATE workflow_node_runs n
			SET status = 'succeeded',
			    output_json = u.output_json::jsonb,
			    finished_at = now()
			FROM UNNEST($1::uuid[], $2::text[]) AS u(id, output_json)
			WHERE n.id = u.id
		)
		UPDATE workflow_runs
		SET current_step_index = $4,
		    context_json = COALESCE(context_json, '{}'::jsonb) || $5::jsonb,
		    updated_at = now()
		WHERE id = $3::uuid
	`, nodeIDs, nodeOuts, runID, nextStepIndex, string(ctxPatch)); err != nil {
		return fmt.Errorf("workflows: persist wave transition: %w", err)
	}
	return nil
}

func (s *Service) persistWaveFailed(
	ctx context.Context,
	runID string,
	failStepIndex int,
	errMsg string,
	nodeIDs []string,
	nodeStatuses []string,
	nodeOuts []string,
	nodeErrors []string,
	ctxPatch json.RawMessage,
) error {
	if len(ctxPatch) == 0 {
		ctxPatch = emptyJSONObject
	}
	if len(nodeIDs) == 0 {
		if _, err := s.pool.Exec(ctx, `
			UPDATE workflow_runs
			SET status = 'failed',
			    current_step_index = $2,
			    waiting_approval_id = '',
			    error = $3,
			    finished_at = now(),
			    updated_at = now()
			WHERE id = $1::uuid
		`, runID, failStepIndex, errMsg); err != nil {
			return fmt.Errorf("workflows: persist wave failure: %w", err)
		}
		return nil
	}
	if _, err := s.pool.Exec(ctx, `
		WITH node_upd AS (
			UPDATE workflow_node_runs n
			SET status = u.status,
			    output_json = u.output_json::jsonb,
			    error = u.error,
			    finished_at = now()
			FROM UNNEST($1::uuid[], $2::text[], $3::text[], $4::text[]) AS u(id, status, output_json, error)
			WHERE n.id = u.id
		)
		UPDATE workflow_runs
		SET status = 'failed',
		    current_step_index = $6,
		    waiting_approval_id = '',
		    error = $7,
		    context_json = COALESCE(context_json, '{}'::jsonb) || $8::jsonb,
		    finished_at = now(),
		    updated_at = now()
		WHERE id = $5::uuid
	`, nodeIDs, nodeStatuses, nodeOuts, nodeErrors, runID, failStepIndex, errMsg, string(ctxPatch)); err != nil {
		return fmt.Errorf("workflows: persist wave failure: %w", err)
	}
	return nil
}

func (s *Service) persistApprovalSuspensionTx(
	ctx context.Context,
	nodeID, runID string,
	stepIndex int,
	approvalID string,
	outNorm, ctxPatch json.RawMessage,
) error {
	if len(ctxPatch) == 0 {
		ctxPatch = emptyJSONObject
	}
	if _, err := s.pool.Exec(ctx, `
		WITH node_upd AS (
			UPDATE workflow_node_runs
			SET status = 'waiting_approval',
			    output_json = $2::jsonb
			WHERE id = $1::uuid
		)
		UPDATE workflow_runs
		SET status = 'waiting_approval',
		    current_step_index = $4,
		    waiting_approval_id = $5,
		    context_json = COALESCE(context_json, '{}'::jsonb) || $6::jsonb,
		    updated_at = now()
		WHERE id = $3::uuid
	`, nodeID, string(outNorm), runID, stepIndex, approvalID, string(ctxPatch)); err != nil {
		return fmt.Errorf("workflows: persist approval suspension: %w", err)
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
	if _, err := s.pool.Exec(ctx, `
		WITH node_upd AS (
			UPDATE workflow_node_runs
			SET status = 'failed',
			    output_json = $3::jsonb,
			    error = $4,
			    finished_at = now()
			WHERE run_id = $1::uuid AND step_index = $2 AND status = 'waiting_approval'
		)
		UPDATE workflow_runs
		SET status = 'failed',
		    waiting_approval_id = '',
		    error = $4,
		    finished_at = now(),
		    updated_at = now()
		WHERE id = $1::uuid
	`, runID, stepIndex, string(gateOutput), errMsg); err != nil {
		return fmt.Errorf("workflows: persist rejected gate: %w", err)
	}
	return nil
}

func (s *Service) persistApprovedGateTx(
	ctx context.Context,
	runID string,
	stepIndex int,
	gateOutput, ctxPatch json.RawMessage,
) error {
	if len(ctxPatch) == 0 {
		ctxPatch = emptyJSONObject
	}
	if _, err := s.pool.Exec(ctx, `
		WITH node_upd AS (
			UPDATE workflow_node_runs
			SET status = 'succeeded',
			    output_json = $3::jsonb,
			    finished_at = now()
			WHERE run_id = $1::uuid AND step_index = $2 AND status = 'waiting_approval'
		)
		UPDATE workflow_runs
		SET waiting_approval_id = '',
		    context_json = COALESCE(context_json, '{}'::jsonb) || $4::jsonb,
		    updated_at = now()
		WHERE id = $1::uuid
	`, runID, stepIndex, string(gateOutput), string(ctxPatch)); err != nil {
		return fmt.Errorf("workflows: persist approved gate: %w", err)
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

	if nodeID != "" {
		if _, err := s.pool.Exec(persistCtx, `
			WITH node_upd AS (
				UPDATE workflow_node_runs
				SET status = 'failed',
				    error = $2,
				    finished_at = now()
				WHERE id = $1::uuid
			)
			UPDATE workflow_runs
			SET status = 'failed',
			    current_step_index = $4,
			    waiting_approval_id = '',
			    error = $2,
			    finished_at = now(),
			    updated_at = now()
			WHERE id = $3::uuid
		`, nodeID, errMsg, run.ID, stepIndex); err != nil {
			slog.Error("workflows: failRun CTE failed", "run_id", run.ID, "node_id", nodeID, "error", err)
		}
	} else {
		if _, err := s.pool.Exec(persistCtx, `
			UPDATE workflow_runs
			SET status = 'failed',
			    current_step_index = $2,
			    waiting_approval_id = '',
			    error = $3,
			    finished_at = now(),
			    updated_at = now()
			WHERE id = $1::uuid
		`, run.ID, stepIndex, errMsg); err != nil {
			slog.Error("workflows: failRun update run status failed", "run_id", run.ID, "error", err)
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

	if _, err := s.pool.Exec(persistCtx, `
		WITH node_upd AS (
			UPDATE workflow_node_runs
			SET status = 'failed',
			    error = $2,
			    finished_at = now()
			WHERE run_id = $1::uuid AND status IN ('running', 'waiting_approval')
		)
		UPDATE workflow_runs
		SET status = 'failed',
		    waiting_approval_id = '',
		    error = $2,
		    finished_at = now(),
		    updated_at = now()
		WHERE id = $1::uuid
	`, run.ID, errMsg); err != nil {
		slog.Error("workflows: markRunFailedBestEffort CTE failed", "run_id", run.ID, "error", err)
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
