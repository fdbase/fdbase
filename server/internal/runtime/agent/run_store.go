package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// RunStore defines the core persistence contract for `agent_runs`, owned exclusively
// by `internal/runtime/agent` with zero physical foreign keys to optional Layer 3 tables.
type RunStore interface {
	CreateRun(ctx context.Context, in CreateRunInput) (AgentRun, error)
	GetRun(ctx context.Context, runID string) (AgentRun, error)
	ListRuns(ctx context.Context, convID string) ([]AgentRun, error)
	ListRunsByFilter(ctx context.Context, filter ListRunsFilter) ([]AgentRun, error)
	UpdateRunStatus(ctx context.Context, runID, status, errMsg string) error
	UpdateRunSync(ctx context.Context, in UpdateRunSyncInput) (AgentRun, error)
	UpdateRunContextManifest(ctx context.Context, runID string, manifest json.RawMessage) error
	AbortRun(ctx context.Context, runID, reason string) (bool, error)
	AbortActiveRunsByConversation(ctx context.Context, convID, reason string) ([]string, error)
	AbortActiveRunsByOrg(ctx context.Context, orgID, reason string) ([]AbortedRunRef, error)
}

// PGRunStore implements RunStore backed by PostgreSQL 17 core table `agent_runs`.
type PGRunStore struct {
	pool *pgxpool.Pool
}

var _ RunStore = (*PGRunStore)(nil)

// NewPGRunStore constructs a PostgreSQL-backed RunStore for core `agent_runs`.
func NewPGRunStore(pool *pgxpool.Pool) *PGRunStore {
	return &PGRunStore{pool: pool}
}

const agentRunSelectColumns = `
	id::text, org_id::text, COALESCE(space_id::text, ''), COALESCE(conversation_id::text, ''),
	COALESCE(participant_id::text, ''), COALESCE(triggered_by_user_id::text, ''),
	owner_node, COALESCE(compute_node_id::text, ''),
	engine, model_alias, mode, status, session_dir,
	COALESCE(parent_run_id::text, ''), thread_root_message_id, context_manifest,
	execution_locality, billing_mode, COALESCE(external_session_id, ''),
	COALESCE(runner_meta, '{}'::jsonb),
	started_at, finished_at, COALESCE(error, '')
`

type runRowScanner interface {
	Scan(dest ...any) error
}

func scanAgentRun(row runRowScanner) (AgentRun, error) {
	var r AgentRun
	err := row.Scan(
		&r.ID, &r.OrgID, &r.SpaceID, &r.ConversationID,
		&r.ParticipantID, &r.TriggeredByUserID,
		&r.OwnerNode, &r.ComputeNodeID,
		&r.Engine, &r.ModelAlias, &r.Mode, &r.Status, &r.SessionDir,
		&r.ParentRunID, &r.ThreadRootMessageID, &r.ContextManifest,
		&r.ExecutionLocality, &r.BillingMode, &r.ExternalSessionID, &r.RunnerMeta,
		&r.StartedAt, &r.FinishedAt, &r.Error,
	)
	if err != nil {
		return AgentRun{}, err
	}
	if len(r.RunnerMeta) == 0 {
		r.RunnerMeta = json.RawMessage(`{}`)
	}
	return r, nil
}

// CreateRun inserts a new execution record into core `agent_runs`.
// `conversation_id` and `space_id` are optional soft/nullable UUIDs to support headless runs.
func (s *PGRunStore) CreateRun(ctx context.Context, in CreateRunInput) (AgentRun, error) {
	if s == nil || s.pool == nil {
		return AgentRun{}, fmt.Errorf("%w: agent run store unavailable", ErrInvalid)
	}
	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return AgentRun{}, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	spaceID := strings.TrimSpace(in.SpaceID)
	if spaceID != "" {
		if _, err := uuid.Parse(spaceID); err != nil {
			return AgentRun{}, fmt.Errorf("%w: invalid space_id", ErrInvalid)
		}
	}
	convID := strings.TrimSpace(in.ConversationID)
	if convID != "" {
		if _, err := uuid.Parse(convID); err != nil {
			return AgentRun{}, fmt.Errorf("%w: invalid conversation_id", ErrInvalid)
		}
	}
	participantID := strings.TrimSpace(in.ParticipantID)
	if participantID != "" {
		if _, err := uuid.Parse(participantID); err != nil {
			return AgentRun{}, fmt.Errorf("%w: invalid participant_id", ErrInvalid)
		}
	}
	triggeredBy := strings.TrimSpace(in.TriggeredByUserID)
	if triggeredBy != "" {
		if _, err := uuid.Parse(triggeredBy); err != nil {
			return AgentRun{}, fmt.Errorf("%w: invalid triggered_by_user_id", ErrInvalid)
		}
	}
	computeNodeID := strings.TrimSpace(in.ComputeNodeID)
	if computeNodeID != "" {
		if _, err := uuid.Parse(computeNodeID); err != nil {
			return AgentRun{}, fmt.Errorf("%w: invalid compute_node_id", ErrInvalid)
		}
	}
	parentRunID := strings.TrimSpace(in.ParentRunID)
	if parentRunID != "" {
		if _, err := uuid.Parse(parentRunID); err != nil {
			return AgentRun{}, fmt.Errorf("%w: invalid parent_run_id", ErrInvalid)
		}
	}

	engine := defaultIfEmpty(strings.TrimSpace(in.Engine), "pi")
	modelAlias := defaultIfEmpty(strings.TrimSpace(in.ModelAlias), "default")
	mode := defaultIfEmpty(strings.TrimSpace(in.Mode), RunModeExecute)
	status := defaultIfEmpty(strings.TrimSpace(in.Status), RunStatusQueued)
	executionLocality := defaultIfEmpty(strings.TrimSpace(in.ExecutionLocality), LocalityServerProcess)
	billingMode := defaultIfEmpty(strings.TrimSpace(in.BillingMode), BillingModeBYOK)
	externalSessionID := strings.TrimSpace(in.ExternalSessionID)
	runnerMeta := in.RunnerMeta
	if len(runnerMeta) == 0 {
		runnerMeta = json.RawMessage(`{}`)
	}

	if !IsValidRunMode(mode) {
		return AgentRun{}, fmt.Errorf("%w: invalid run mode %q", ErrInvalid, mode)
	}
	if !IsValidRunStatus(status) {
		return AgentRun{}, fmt.Errorf("%w: invalid run status %q", ErrInvalid, status)
	}
	if !IsValidExecutionLocality(executionLocality) {
		return AgentRun{}, fmt.Errorf("%w: invalid execution_locality %q", ErrInvalid, executionLocality)
	}
	if !IsValidBillingMode(billingMode) {
		return AgentRun{}, fmt.Errorf("%w: invalid billing_mode %q", ErrInvalid, billingMode)
	}
	if !json.Valid(runnerMeta) {
		return AgentRun{}, fmt.Errorf("%w: runner_meta must be valid JSON", ErrInvalid)
	}

	var manifest any
	if len(in.ContextManifest) > 0 {
		if !json.Valid(in.ContextManifest) {
			return AgentRun{}, fmt.Errorf("%w: context_manifest must be valid JSON", ErrInvalid)
		}
		manifest = string(in.ContextManifest)
	}

	run, err := scanAgentRun(s.pool.QueryRow(ctx, `
		INSERT INTO agent_runs (
			org_id, space_id, conversation_id, participant_id, triggered_by_user_id,
			owner_node, compute_node_id, engine, model_alias, mode, status,
			session_dir, parent_run_id, thread_root_message_id, context_manifest,
			execution_locality, billing_mode, external_session_id, runner_meta
		)
		VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid,
			$6, $7::uuid, $8, $9, $10, $11,
			$12, $13::uuid, $14, $15::jsonb,
			$16, $17, $18, $19::jsonb
		)
		RETURNING `+agentRunSelectColumns,
		orgID,
		nullableUUID(spaceID),
		nullableUUID(convID),
		nullableUUID(participantID),
		nullableUUID(triggeredBy),
		strings.TrimSpace(in.OwnerNode),
		nullableUUID(computeNodeID),
		engine,
		modelAlias,
		mode,
		status,
		strings.TrimSpace(in.SessionDir),
		nullableUUID(parentRunID),
		in.ThreadRootMessageID,
		manifest,
		executionLocality,
		billingMode,
		externalSessionID,
		string(runnerMeta),
	))
	if err != nil {
		return AgentRun{}, mapRunPGError(err)
	}
	return run, nil
}

// GetRun retrieves an agent run by UUID.
func (s *PGRunStore) GetRun(ctx context.Context, runID string) (AgentRun, error) {
	if s == nil || s.pool == nil {
		return AgentRun{}, fmt.Errorf("%w: agent run store unavailable", ErrInvalid)
	}
	runID = strings.TrimSpace(runID)
	if _, err := uuid.Parse(runID); err != nil {
		return AgentRun{}, fmt.Errorf("%w: invalid run_id", ErrInvalid)
	}
	run, err := scanAgentRun(s.pool.QueryRow(ctx, `
		SELECT `+agentRunSelectColumns+`
		FROM agent_runs
		WHERE id = $1::uuid
		LIMIT 1
	`, runID))
	if errors.Is(err, pgx.ErrNoRows) {
		return AgentRun{}, ErrNotFound
	}
	if err != nil {
		return AgentRun{}, mapRunPGError(err)
	}
	return run, nil
}

// ListRuns returns agent runs for a conversation ordered by started_at DESC.
func (s *PGRunStore) ListRuns(ctx context.Context, convID string) ([]AgentRun, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: agent run store unavailable", ErrInvalid)
	}
	convID = strings.TrimSpace(convID)
	if _, err := uuid.Parse(convID); err != nil {
		return nil, fmt.Errorf("%w: invalid conversation id", ErrInvalid)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT `+agentRunSelectColumns+`
		FROM agent_runs
		WHERE conversation_id = $1::uuid
		ORDER BY started_at DESC, id DESC
	`, convID)
	if err != nil {
		return nil, mapRunPGError(err)
	}
	defer rows.Close()

	out := make([]AgentRun, 0)
	for rows.Next() {
		r, err := scanAgentRun(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// ListRunsByFilter returns filtered agent runs ordered by started_at DESC.
func (s *PGRunStore) ListRunsByFilter(ctx context.Context, filter ListRunsFilter) ([]AgentRun, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: agent run store unavailable", ErrInvalid)
	}
	orgID := strings.TrimSpace(filter.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	limit := filter.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	offset := filter.Offset
	if offset < 0 {
		offset = 0
	}

	conds := []string{"org_id = $1::uuid"}
	args := []any{orgID}
	argIdx := 2

	if sid := strings.TrimSpace(filter.SpaceID); sid != "" {
		if _, err := uuid.Parse(sid); err != nil {
			return nil, fmt.Errorf("%w: invalid space_id", ErrInvalid)
		}
		conds = append(conds, fmt.Sprintf("space_id = $%d::uuid", argIdx))
		args = append(args, sid)
		argIdx++
	} else if filter.AllowedSpaceIDs != nil {
		if len(filter.AllowedSpaceIDs) == 0 {
			if uid := strings.TrimSpace(filter.TriggeredByUser); uid != "" {
				conds = append(conds, fmt.Sprintf("(space_id IS NULL AND triggered_by_user_id = $%d::uuid)", argIdx))
				args = append(args, uid)
				argIdx++
			} else {
				return []AgentRun{}, nil
			}
		} else {
			if uid := strings.TrimSpace(filter.TriggeredByUser); uid != "" {
				conds = append(conds, fmt.Sprintf("(space_id = ANY($%d::uuid[]) OR (space_id IS NULL AND triggered_by_user_id = $%d::uuid))", argIdx, argIdx+1))
				args = append(args, filter.AllowedSpaceIDs, uid)
				argIdx += 2
			} else {
				conds = append(conds, fmt.Sprintf("space_id = ANY($%d::uuid[])", argIdx))
				args = append(args, filter.AllowedSpaceIDs)
				argIdx++
			}
		}
	}
	if cid := strings.TrimSpace(filter.ConversationID); cid != "" {
		if _, err := uuid.Parse(cid); err != nil {
			return nil, fmt.Errorf("%w: invalid conversation_id", ErrInvalid)
		}
		conds = append(conds, fmt.Sprintf("conversation_id = $%d::uuid", argIdx))
		args = append(args, cid)
		argIdx++
	}
	if st := strings.TrimSpace(filter.Status); st != "" {
		if !IsValidRunStatus(st) {
			return nil, fmt.Errorf("%w: invalid run status %q", ErrInvalid, st)
		}
		conds = append(conds, fmt.Sprintf("status = $%d", argIdx))
		args = append(args, st)
		argIdx++
	}
	if puid := strings.TrimSpace(filter.PrivateConvOwnerUserID); puid != "" {
		if _, err := uuid.Parse(puid); err != nil {
			return nil, fmt.Errorf("%w: invalid private_conv_owner_user_id", ErrInvalid)
		}
		conds = append(conds, fmt.Sprintf("(conversation_id IS NULL OR triggered_by_user_id = $%d::uuid)", argIdx))
		args = append(args, puid)
		argIdx++
	}

	query := fmt.Sprintf(`
		SELECT %s
		FROM agent_runs
		WHERE %s
		ORDER BY started_at DESC, id DESC
		LIMIT $%d OFFSET $%d
	`, agentRunSelectColumns, strings.Join(conds, " AND "), argIdx, argIdx+1)
	args = append(args, limit, offset)

	rows, err := s.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, mapRunPGError(err)
	}
	defer rows.Close()

	out := make([]AgentRun, 0)
	for rows.Next() {
		r, err := scanAgentRun(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// UpdateRunStatus updates an agent_runs row's status, error message, and finished_at (for terminal states).
func (s *PGRunStore) UpdateRunStatus(ctx context.Context, runID, status, errMsg string) error {
	if s == nil || s.pool == nil {
		return fmt.Errorf("%w: agent run store unavailable", ErrInvalid)
	}
	runID = strings.TrimSpace(runID)
	if _, err := uuid.Parse(runID); err != nil {
		return fmt.Errorf("%w: invalid run_id", ErrInvalid)
	}
	status = strings.TrimSpace(status)
	if !IsValidRunStatus(status) {
		return fmt.Errorf("%w: invalid run status %q", ErrInvalid, status)
	}

	terminal := IsTerminalRunStatus(status)
	tag, err := s.pool.Exec(ctx, `
		UPDATE agent_runs
		SET status = $2,
		    error = CASE WHEN $3 <> '' THEN $3 ELSE error END,
		    finished_at = CASE WHEN $4 THEN COALESCE(finished_at, now()) ELSE finished_at END
		WHERE id = $1::uuid
	`, runID, status, strings.TrimSpace(errMsg), terminal)
	if err != nil {
		return mapRunPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// UpdateRunSync updates an agent_runs record with checkpoint/final sync metadata from an external runner.
func (s *PGRunStore) UpdateRunSync(ctx context.Context, in UpdateRunSyncInput) (AgentRun, error) {
	if s == nil || s.pool == nil {
		return AgentRun{}, fmt.Errorf("%w: agent run store unavailable", ErrInvalid)
	}
	runID := strings.TrimSpace(in.RunID)
	if _, err := uuid.Parse(runID); err != nil {
		return AgentRun{}, fmt.Errorf("%w: invalid run_id", ErrInvalid)
	}
	status := strings.TrimSpace(in.Status)
	if status != "" && !IsValidRunStatus(status) {
		return AgentRun{}, fmt.Errorf("%w: invalid run status %q", ErrInvalid, status)
	}
	billingMode := strings.TrimSpace(in.BillingMode)
	if billingMode != "" && !IsValidBillingMode(billingMode) {
		return AgentRun{}, fmt.Errorf("%w: invalid billing_mode %q", ErrInvalid, billingMode)
	}
	var runnerMeta any
	if len(in.RunnerMeta) > 0 {
		if !json.Valid(in.RunnerMeta) {
			return AgentRun{}, fmt.Errorf("%w: runner_meta must be valid JSON", ErrInvalid)
		}
		runnerMeta = string(in.RunnerMeta)
	}

	terminal := IsTerminalRunStatus(status)
	run, err := scanAgentRun(s.pool.QueryRow(ctx, `
		UPDATE agent_runs
		SET status = CASE WHEN $2 <> '' THEN $2 ELSE status END,
		    error = CASE WHEN $3 <> '' THEN $3 ELSE error END,
		    finished_at = CASE WHEN $4 THEN COALESCE(finished_at, now()) ELSE finished_at END,
		    external_session_id = CASE WHEN $5 <> '' THEN $5 ELSE external_session_id END,
		    billing_mode = CASE WHEN $6 <> '' THEN $6 ELSE billing_mode END,
		    runner_meta = CASE WHEN $7::jsonb IS NOT NULL THEN COALESCE(runner_meta, '{}'::jsonb) || $7::jsonb ELSE runner_meta END
		WHERE id = $1::uuid
		RETURNING `+agentRunSelectColumns,
		runID,
		status,
		strings.TrimSpace(in.Error),
		terminal,
		strings.TrimSpace(in.ExternalSessionID),
		billingMode,
		runnerMeta,
	))
	if errors.Is(err, pgx.ErrNoRows) {
		return AgentRun{}, ErrNotFound
	}
	if err != nil {
		return AgentRun{}, mapRunPGError(err)
	}
	return run, nil
}

// UpdateRunContextManifest persists the resolved runtime ContextManifest JSON onto agent_runs.
func (s *PGRunStore) UpdateRunContextManifest(ctx context.Context, runID string, manifest json.RawMessage) error {
	if s == nil || s.pool == nil || len(manifest) == 0 || !json.Valid(manifest) {
		return nil
	}
	runID = strings.TrimSpace(runID)
	if _, err := uuid.Parse(runID); err != nil {
		return fmt.Errorf("%w: invalid run_id", ErrInvalid)
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE agent_runs
		SET context_manifest = $2::jsonb
		WHERE id = $1::uuid
	`, runID, string(manifest))
	if err != nil {
		return mapRunPGError(err)
	}
	return nil
}

// AbortRun transitions a single non-terminal run to aborted. Returns true if the row transitioned.
func (s *PGRunStore) AbortRun(ctx context.Context, runID, reason string) (bool, error) {
	if s == nil || s.pool == nil {
		return false, fmt.Errorf("%w: agent run store unavailable", ErrInvalid)
	}
	runID = strings.TrimSpace(runID)
	if _, err := uuid.Parse(runID); err != nil {
		return false, fmt.Errorf("%w: invalid run_id", ErrInvalid)
	}
	reason = defaultIfEmpty(strings.TrimSpace(reason), "aborted")
	tag, err := s.pool.Exec(ctx, `
		UPDATE agent_runs
		SET status = 'aborted',
		    finished_at = COALESCE(finished_at, now()),
		    error = COALESCE(NULLIF(error, ''), $2)
		WHERE id = $1::uuid
		  AND status IN ('queued', 'running', 'waiting_approval')
	`, runID, reason)
	if err != nil {
		return false, mapRunPGError(err)
	}
	return tag.RowsAffected() > 0, nil
}

// AbortActiveRunsByConversation transitions all non-terminal runs of convID to aborted.
func (s *PGRunStore) AbortActiveRunsByConversation(ctx context.Context, convID, reason string) ([]string, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: agent run store unavailable", ErrInvalid)
	}
	convID = strings.TrimSpace(convID)
	if _, err := uuid.Parse(convID); err != nil {
		return nil, fmt.Errorf("%w: invalid conversation id", ErrInvalid)
	}
	reason = defaultIfEmpty(strings.TrimSpace(reason), "aborted")
	rows, err := s.pool.Query(ctx, `
		UPDATE agent_runs
		SET status = 'aborted',
		    finished_at = COALESCE(finished_at, now()),
		    error = COALESCE(NULLIF(error, ''), $2)
		WHERE conversation_id = $1::uuid
		  AND status IN ('queued', 'running', 'waiting_approval')
		RETURNING id::text
	`, convID, reason)
	if err != nil {
		return nil, mapRunPGError(err)
	}
	defer rows.Close()

	out := make([]string, 0)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// AbortActiveRunsByOrg transitions all non-terminal runs in orgID (or all orgs when orgID is empty) to aborted.
func (s *PGRunStore) AbortActiveRunsByOrg(ctx context.Context, orgID, reason string) ([]AbortedRunRef, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: agent run store unavailable", ErrInvalid)
	}
	orgID = strings.TrimSpace(orgID)
	if orgID != "" {
		if _, err := uuid.Parse(orgID); err != nil {
			return nil, fmt.Errorf("%w: invalid org_id", ErrInvalid)
		}
	}
	reason = defaultIfEmpty(strings.TrimSpace(reason), "kill_switch")

	var (
		rows pgx.Rows
		err  error
	)
	if orgID == "" {
		rows, err = s.pool.Query(ctx, `
			UPDATE agent_runs
			SET status = 'aborted',
			    finished_at = COALESCE(finished_at, now()),
			    error = COALESCE(NULLIF(error, ''), $1)
			WHERE status IN ('queued', 'running', 'waiting_approval')
			RETURNING id::text, COALESCE(conversation_id::text, '')
		`, reason)
	} else {
		rows, err = s.pool.Query(ctx, `
			UPDATE agent_runs
			SET status = 'aborted',
			    finished_at = COALESCE(finished_at, now()),
			    error = COALESCE(NULLIF(error, ''), $2)
			WHERE org_id = $1::uuid
			  AND status IN ('queued', 'running', 'waiting_approval')
			RETURNING id::text, COALESCE(conversation_id::text, '')
		`, orgID, reason)
	}
	if err != nil {
		return nil, mapRunPGError(err)
	}
	defer rows.Close()

	out := make([]AbortedRunRef, 0)
	for rows.Next() {
		var ref AbortedRunRef
		if err := rows.Scan(&ref.RunID, &ref.ConversationID); err != nil {
			return nil, err
		}
		out = append(out, ref)
	}
	return out, rows.Err()
}

// MemoryRunStore is a thread-safe in-memory RunStore for unit tests without PostgreSQL.
type MemoryRunStore struct {
	mu   sync.Mutex
	runs map[string]AgentRun
}

var _ RunStore = (*MemoryRunStore)(nil)

// NewMemoryRunStore constructs an empty in-memory RunStore.
func NewMemoryRunStore() *MemoryRunStore {
	return &MemoryRunStore{runs: make(map[string]AgentRun)}
}

func (m *MemoryRunStore) CreateRun(_ context.Context, in CreateRunInput) (AgentRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	engine := defaultIfEmpty(strings.TrimSpace(in.Engine), "pi")
	modelAlias := defaultIfEmpty(strings.TrimSpace(in.ModelAlias), "default")
	mode := defaultIfEmpty(strings.TrimSpace(in.Mode), RunModeExecute)
	status := defaultIfEmpty(strings.TrimSpace(in.Status), RunStatusQueued)
	locality := defaultIfEmpty(strings.TrimSpace(in.ExecutionLocality), LocalityServerProcess)
	billing := defaultIfEmpty(strings.TrimSpace(in.BillingMode), BillingModeBYOK)
	if !IsValidRunMode(mode) {
		return AgentRun{}, fmt.Errorf("%w: invalid run mode %q", ErrInvalid, mode)
	}
	if !IsValidRunStatus(status) {
		return AgentRun{}, fmt.Errorf("%w: invalid run status %q", ErrInvalid, status)
	}
	if !IsValidExecutionLocality(locality) {
		return AgentRun{}, fmt.Errorf("%w: invalid execution_locality %q", ErrInvalid, locality)
	}
	if !IsValidBillingMode(billing) {
		return AgentRun{}, fmt.Errorf("%w: invalid billing_mode %q", ErrInvalid, billing)
	}
	meta := in.RunnerMeta
	if len(meta) == 0 {
		meta = json.RawMessage(`{}`)
	}
	run := AgentRun{
		ID:                  uuid.NewString(),
		OrgID:               strings.TrimSpace(in.OrgID),
		SpaceID:             strings.TrimSpace(in.SpaceID),
		ConversationID:      strings.TrimSpace(in.ConversationID),
		ParticipantID:       strings.TrimSpace(in.ParticipantID),
		TriggeredByUserID:   strings.TrimSpace(in.TriggeredByUserID),
		OwnerNode:           strings.TrimSpace(in.OwnerNode),
		ComputeNodeID:       strings.TrimSpace(in.ComputeNodeID),
		Engine:              engine,
		ModelAlias:          modelAlias,
		Mode:                mode,
		Status:              status,
		SessionDir:          strings.TrimSpace(in.SessionDir),
		ParentRunID:         strings.TrimSpace(in.ParentRunID),
		ThreadRootMessageID: in.ThreadRootMessageID,
		ContextManifest:     in.ContextManifest,
		ExecutionLocality:   locality,
		BillingMode:         billing,
		ExternalSessionID:   strings.TrimSpace(in.ExternalSessionID),
		RunnerMeta:          meta,
		StartedAt:           time.Now().UTC(),
	}
	m.runs[run.ID] = run
	return run, nil
}

func (m *MemoryRunStore) GetRun(_ context.Context, runID string) (AgentRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[strings.TrimSpace(runID)]
	if !ok {
		return AgentRun{}, ErrNotFound
	}
	return r, nil
}

func (m *MemoryRunStore) ListRuns(_ context.Context, convID string) ([]AgentRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]AgentRun, 0)
	for _, r := range m.runs {
		if r.ConversationID == convID {
			out = append(out, r)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].StartedAt.After(out[j].StartedAt) })
	return out, nil
}

func (m *MemoryRunStore) ListRunsByFilter(_ context.Context, f ListRunsFilter) ([]AgentRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	allowed := map[string]bool{}
	for _, sid := range f.AllowedSpaceIDs {
		allowed[sid] = true
	}
	out := make([]AgentRun, 0)
	for _, r := range m.runs {
		if f.OrgID != "" && r.OrgID != f.OrgID {
			continue
		}
		if f.SpaceID != "" && r.SpaceID != f.SpaceID {
			continue
		}
		if f.SpaceID == "" && f.AllowedSpaceIDs != nil {
			if r.SpaceID != "" && !allowed[r.SpaceID] {
				continue
			}
			if r.SpaceID == "" && f.TriggeredByUser != "" && r.TriggeredByUserID != f.TriggeredByUser {
				continue
			}
		}
		if f.ConversationID != "" && r.ConversationID != f.ConversationID {
			continue
		}
		if f.Status != "" && r.Status != f.Status {
			continue
		}
		if f.PrivateConvOwnerUserID != "" && r.ConversationID != "" && r.TriggeredByUserID != f.PrivateConvOwnerUserID {
			continue
		}
		out = append(out, r)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].StartedAt.After(out[j].StartedAt) })
	if f.Offset > 0 {
		if f.Offset >= len(out) {
			return []AgentRun{}, nil
		}
		out = out[f.Offset:]
	}
	limit := f.Limit
	if limit <= 0 {
		limit = 50
	}
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *MemoryRunStore) UpdateRunStatus(_ context.Context, runID, status, errMsg string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[strings.TrimSpace(runID)]
	if !ok {
		return ErrNotFound
	}
	r.Status = status
	if strings.TrimSpace(errMsg) != "" {
		r.Error = strings.TrimSpace(errMsg)
	}
	if IsTerminalRunStatus(status) && r.FinishedAt == nil {
		now := time.Now().UTC()
		r.FinishedAt = &now
	}
	m.runs[r.ID] = r
	return nil
}

func (m *MemoryRunStore) UpdateRunSync(_ context.Context, in UpdateRunSyncInput) (AgentRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[strings.TrimSpace(in.RunID)]
	if !ok {
		return AgentRun{}, ErrNotFound
	}
	if in.Status != "" {
		r.Status = in.Status
	}
	if strings.TrimSpace(in.Error) != "" {
		r.Error = strings.TrimSpace(in.Error)
	}
	if IsTerminalRunStatus(r.Status) && r.FinishedAt == nil {
		now := time.Now().UTC()
		r.FinishedAt = &now
	}
	if strings.TrimSpace(in.ExternalSessionID) != "" {
		r.ExternalSessionID = strings.TrimSpace(in.ExternalSessionID)
	}
	if strings.TrimSpace(in.BillingMode) != "" {
		r.BillingMode = strings.TrimSpace(in.BillingMode)
	}
	if len(in.RunnerMeta) > 0 {
		existing := map[string]any{}
		_ = json.Unmarshal(r.RunnerMeta, &existing)
		patch := map[string]any{}
		_ = json.Unmarshal(in.RunnerMeta, &patch)
		for k, v := range patch {
			existing[k] = v
		}
		r.RunnerMeta = FormatJSON(existing)
	}
	m.runs[r.ID] = r
	return r, nil
}

func (m *MemoryRunStore) UpdateRunContextManifest(_ context.Context, runID string, manifest json.RawMessage) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[strings.TrimSpace(runID)]
	if !ok {
		return ErrNotFound
	}
	r.ContextManifest = manifest
	m.runs[r.ID] = r
	return nil
}

func (m *MemoryRunStore) AbortRun(_ context.Context, runID, reason string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[strings.TrimSpace(runID)]
	if !ok {
		return false, nil
	}
	if IsTerminalRunStatus(r.Status) {
		return false, nil
	}
	r.Status = RunStatusAborted
	if r.Error == "" {
		r.Error = defaultIfEmpty(strings.TrimSpace(reason), "aborted")
	}
	now := time.Now().UTC()
	r.FinishedAt = &now
	m.runs[r.ID] = r
	return true, nil
}

func (m *MemoryRunStore) AbortActiveRunsByConversation(_ context.Context, convID, reason string) ([]string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var ids []string
	now := time.Now().UTC()
	for id, r := range m.runs {
		if r.ConversationID == convID && !IsTerminalRunStatus(r.Status) {
			r.Status = RunStatusAborted
			if r.Error == "" {
				r.Error = defaultIfEmpty(strings.TrimSpace(reason), "aborted")
			}
			r.FinishedAt = &now
			m.runs[id] = r
			ids = append(ids, id)
		}
	}
	return ids, nil
}

func (m *MemoryRunStore) AbortActiveRunsByOrg(_ context.Context, orgID, reason string) ([]AbortedRunRef, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var refs []AbortedRunRef
	now := time.Now().UTC()
	for id, r := range m.runs {
		if (orgID == "" || r.OrgID == orgID) && !IsTerminalRunStatus(r.Status) {
			r.Status = RunStatusAborted
			if r.Error == "" {
				r.Error = defaultIfEmpty(strings.TrimSpace(reason), "kill_switch")
			}
			r.FinishedAt = &now
			m.runs[id] = r
			refs = append(refs, AbortedRunRef{RunID: id, ConversationID: r.ConversationID})
		}
	}
	return refs, nil
}

// Validation helpers for agent_runs constraints.
func IsValidRunMode(v string) bool {
	switch v {
	case RunModeExecute, RunModePlan, RunModeDeepPlan:
		return true
	default:
		return false
	}
}

func IsValidRunStatus(v string) bool {
	switch v {
	case RunStatusQueued, RunStatusRunning, RunStatusWaitingApproval,
		RunStatusCompleted, RunStatusAborted, RunStatusFailed:
		return true
	default:
		return false
	}
}

func IsTerminalRunStatus(v string) bool {
	switch v {
	case RunStatusCompleted, RunStatusAborted, RunStatusFailed:
		return true
	default:
		return false
	}
}

func IsValidExecutionLocality(v string) bool {
	switch v {
	case LocalityServerProcess, LocalityServerContainer, LocalityDesktopLocal, LocalityRemoteNode:
		return true
	default:
		return false
	}
}

func IsValidBillingMode(v string) bool {
	switch v {
	case BillingModeBYOK, BillingModeBYOS, BillingModeLocalFree:
		return true
	default:
		return false
	}
}

func nullableUUID(s string) any {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil
	}
	return s
}

func mapRunPGError(err error) error {
	if err == nil {
		return nil
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505":
			return fmt.Errorf("%w: %s", ErrConflict, pgErr.ConstraintName)
		case "23503":
			return fmt.Errorf("%w: %s", ErrNotFound, pgErr.ConstraintName)
		case "23514", "22P02":
			return fmt.Errorf("%w: %s", ErrInvalid, pgErr.Message)
		}
	}
	return err
}
