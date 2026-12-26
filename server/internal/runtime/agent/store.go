package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// NodeLifecycleRunStore extends RunStore with HA node-scoped shutdown cleanup, lease heartbeats,
// dead-node stale run reaping, and decoupled conversation/space deletion compensation.
type NodeLifecycleRunStore interface {
	AbortServerRunsByOwnerNode(ctx context.Context, ownerNode, reason string) ([]string, error)
	HeartbeatRun(ctx context.Context, runID string, now time.Time) error
	ReapStaleRuns(ctx context.Context, serverStaleBefore, externalStaleBefore time.Time, reason string) ([]AgentRun, error)
	DetachRunsByConversation(ctx context.Context, convID, reason string) ([]string, error)
	AbortRunsBySpace(ctx context.Context, spaceID, reason string) ([]string, error)
}

// RunStore defines the core persistence contract for the `agent_runs` table owned by
// `internal/runtime/agent`.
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

// PGStore is the PostgreSQL 17 implementation of RunStore for core `agent_runs`.
type PGStore struct {
	pool *pgxpool.Pool
}

var (
	_ RunStore              = (*PGStore)(nil)
	_ NodeLifecycleRunStore = (*PGStore)(nil)
)

// NewPGStore wraps a PostgreSQL connection pool for `agent_runs` persistence.
func NewPGStore(pool *pgxpool.Pool) *PGStore {
	return &PGStore{pool: pool}
}

const runSelectColumns = `
	id::text, org_id::text, space_id::text, COALESCE(conversation_id::text, ''),
	COALESCE(participant_id::text, ''), COALESCE(triggered_by_user_id::text, ''),
	owner_node, COALESCE(compute_node_id::text, ''),
	engine, model_alias, mode, status, session_dir,
	COALESCE(parent_run_id::text, ''), thread_root_message_id, context_manifest,
	execution_locality, billing_mode, COALESCE(external_session_id, ''),
	COALESCE(runner_meta, '{}'::jsonb),
	started_at, finished_at, COALESCE(error, '')
`

type rowScanner interface {
	Scan(dest ...any) error
}

func scanRun(row rowScanner) (AgentRun, error) {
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

// CreateRun inserts a new execution record into `agent_runs`.
// ConversationID is optional (stored as SQL NULL for headless runs).
func (s *PGStore) CreateRun(ctx context.Context, in CreateRunInput) (AgentRun, error) {
	if s == nil || s.pool == nil {
		return AgentRun{}, fmt.Errorf("%w: database pool unavailable", ErrInvalid)
	}
	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return AgentRun{}, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	spaceID := strings.TrimSpace(in.SpaceID)
	if _, err := uuid.Parse(spaceID); err != nil {
		return AgentRun{}, fmt.Errorf("%w: invalid space_id", ErrInvalid)
	}
	convID := strings.TrimSpace(in.ConversationID)
	if convID != "" {
		if _, err := uuid.Parse(convID); err != nil {
			return AgentRun{}, fmt.Errorf("%w: invalid conversation_id", ErrInvalid)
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

	run, err := scanRun(s.pool.QueryRow(ctx, `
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
		RETURNING `+runSelectColumns,
		orgID,
		spaceID,
		nullableUUIDString(convID),
		nullableUUIDString(in.ParticipantID),
		nullableUUIDString(in.TriggeredByUserID),
		strings.TrimSpace(in.OwnerNode),
		nullableUUIDString(in.ComputeNodeID),
		engine,
		modelAlias,
		mode,
		status,
		strings.TrimSpace(in.SessionDir),
		nullableUUIDString(in.ParentRunID),
		in.ThreadRootMessageID,
		manifest,
		executionLocality,
		billingMode,
		externalSessionID,
		string(runnerMeta),
	))
	if err != nil {
		return AgentRun{}, mapPGError(err)
	}
	return run, nil
}

// GetRun retrieves an agent run by UUID.
func (s *PGStore) GetRun(ctx context.Context, runID string) (AgentRun, error) {
	if s == nil || s.pool == nil {
		return AgentRun{}, ErrNotFound
	}
	if _, err := uuid.Parse(strings.TrimSpace(runID)); err != nil {
		return AgentRun{}, fmt.Errorf("%w: invalid run_id", ErrInvalid)
	}
	run, err := scanRun(s.pool.QueryRow(ctx, `
		SELECT `+runSelectColumns+`
		FROM agent_runs
		WHERE id = $1::uuid
		LIMIT 1
	`, strings.TrimSpace(runID)))
	if errors.Is(err, pgx.ErrNoRows) {
		return AgentRun{}, ErrNotFound
	}
	if err != nil {
		return AgentRun{}, mapPGError(err)
	}
	return run, nil
}

// ListRuns returns agent runs for a conversation ordered by started_at DESC.
func (s *PGStore) ListRuns(ctx context.Context, convID string) ([]AgentRun, error) {
	if s == nil || s.pool == nil {
		return []AgentRun{}, nil
	}
	convID = strings.TrimSpace(convID)
	if _, err := uuid.Parse(convID); err != nil {
		return nil, fmt.Errorf("%w: invalid conversation id", ErrInvalid)
	}

	rows, err := s.pool.Query(ctx, `
		SELECT `+runSelectColumns+`
		FROM agent_runs
		WHERE conversation_id = $1::uuid
		ORDER BY started_at DESC, id DESC
	`, convID)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]AgentRun, 0)
	for rows.Next() {
		r, err := scanRun(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// ListRunsByFilter lists agent runs scoped to an organization and optional space/conversation/status filters.
func (s *PGStore) ListRunsByFilter(ctx context.Context, filter ListRunsFilter) ([]AgentRun, error) {
	if s == nil || s.pool == nil {
		return []AgentRun{}, nil
	}
	orgID := strings.TrimSpace(filter.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}

	where := []string{"org_id = $1::uuid"}
	args := []any{orgID}
	argIdx := 2

	if spaceID := strings.TrimSpace(filter.SpaceID); spaceID != "" {
		if _, err := uuid.Parse(spaceID); err != nil {
			return nil, fmt.Errorf("%w: invalid space_id", ErrInvalid)
		}
		where = append(where, fmt.Sprintf("space_id = $%d::uuid", argIdx))
		args = append(args, spaceID)
		argIdx++
	} else if filter.AllowedSpaceIDs != nil {
		if len(filter.AllowedSpaceIDs) == 0 {
			return []AgentRun{}, nil
		}
		where = append(where, fmt.Sprintf("space_id = ANY($%d::uuid[])", argIdx))
		args = append(args, filter.AllowedSpaceIDs)
		argIdx++
	}

	if convID := strings.TrimSpace(filter.ConversationID); convID != "" {
		if _, err := uuid.Parse(convID); err != nil {
			return nil, fmt.Errorf("%w: invalid conversation_id", ErrInvalid)
		}
		where = append(where, fmt.Sprintf("conversation_id = $%d::uuid", argIdx))
		args = append(args, convID)
		argIdx++
	}

	if st := strings.TrimSpace(filter.Status); st != "" {
		if !IsValidRunStatus(st) {
			return nil, fmt.Errorf("%w: invalid run status %q", ErrInvalid, st)
		}
		where = append(where, fmt.Sprintf("status = $%d", argIdx))
		args = append(args, st)
		argIdx++
	}

	if puid := strings.TrimSpace(filter.PrivateConvOwnerUserID); puid != "" {
		if _, err := uuid.Parse(puid); err != nil {
			return nil, fmt.Errorf("%w: invalid private_conv_owner_user_id", ErrInvalid)
		}
		where = append(where, fmt.Sprintf("(conversation_id IS NULL OR triggered_by_user_id = $%d::uuid)", argIdx))
		args = append(args, puid)
		argIdx++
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

	query := fmt.Sprintf(
		"SELECT %s FROM agent_runs WHERE %s ORDER BY started_at DESC, id DESC LIMIT $%d OFFSET $%d",
		runSelectColumns,
		strings.Join(where, " AND "),
		argIdx,
		argIdx+1,
	)
	args = append(args, limit, offset)

	rows, err := s.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]AgentRun, 0)
	for rows.Next() {
		r, err := scanRun(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// UpdateRunStatus updates an agent_runs row's status, error message, and finished_at (for terminal states).
func (s *PGStore) UpdateRunStatus(ctx context.Context, runID, status, errMsg string) error {
	if s == nil || s.pool == nil {
		return ErrNotFound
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
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// UpdateRunSync updates an agent_runs record with checkpoint/final sync metadata.
func (s *PGStore) UpdateRunSync(ctx context.Context, in UpdateRunSyncInput) (AgentRun, error) {
	if s == nil || s.pool == nil {
		return AgentRun{}, ErrNotFound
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
	query := `
		UPDATE agent_runs
		SET status = CASE WHEN $2 <> '' THEN $2 ELSE status END,
		    error = CASE WHEN $3 <> '' THEN $3 ELSE error END,
		    finished_at = CASE WHEN $4 THEN COALESCE(finished_at, now()) ELSE finished_at END,
		    external_session_id = CASE WHEN $5 <> '' THEN $5 ELSE external_session_id END,
		    billing_mode = CASE WHEN $6 <> '' THEN $6 ELSE billing_mode END,
		    runner_meta = CASE WHEN $7::jsonb IS NOT NULL THEN COALESCE(runner_meta, '{}'::jsonb) || $7::jsonb ELSE runner_meta END
		WHERE id = $1::uuid`
	if in.OnlyIfActive {
		query += ` AND status IN ('queued', 'running', 'waiting_approval')`
	}
	query += `
		RETURNING ` + runSelectColumns
	run, err := scanRun(s.pool.QueryRow(ctx, query,
		runID,
		status,
		strings.TrimSpace(in.Error),
		terminal,
		strings.TrimSpace(in.ExternalSessionID),
		billingMode,
		runnerMeta,
	))
	if errors.Is(err, pgx.ErrNoRows) {
		if in.OnlyIfActive {
			return AgentRun{}, ErrConflict
		}
		return AgentRun{}, ErrNotFound
	}
	if err != nil {
		return AgentRun{}, mapPGError(err)
	}
	return run, nil
}

// UpdateRunContextManifest persists the resolved runtime ContextManifest JSON onto agent_runs.
func (s *PGStore) UpdateRunContextManifest(ctx context.Context, runID string, manifest json.RawMessage) error {
	if s == nil || s.pool == nil || len(manifest) == 0 || !json.Valid(manifest) {
		return nil
	}
	runID = strings.TrimSpace(runID)
	if _, err := uuid.Parse(runID); err != nil {
		return fmt.Errorf("%w: invalid run id", ErrInvalid)
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE agent_runs
		SET context_manifest = $2::jsonb
		WHERE id = $1::uuid
	`, runID, string(manifest))
	if err != nil {
		return mapPGError(err)
	}
	return nil
}

// AbortRun transitions a single non-terminal run to `aborted`. Returns true if a row was updated.
func (s *PGStore) AbortRun(ctx context.Context, runID, reason string) (bool, error) {
	if s == nil || s.pool == nil {
		return false, ErrNotFound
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
		return false, mapPGError(err)
	}
	return tag.RowsAffected() > 0, nil
}

// AbortActiveRunsByConversation transitions all non-terminal runs of convID to aborted.
func (s *PGStore) AbortActiveRunsByConversation(ctx context.Context, convID, reason string) ([]string, error) {
	if s == nil || s.pool == nil {
		return []string{}, nil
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
		return nil, mapPGError(err)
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
func (s *PGStore) AbortActiveRunsByOrg(ctx context.Context, orgID, reason string) ([]AbortedRunRef, error) {
	if s == nil || s.pool == nil {
		return []AbortedRunRef{}, nil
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
		return nil, mapPGError(err)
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

// AbortServerRunsByOwnerNode transitions ONLY local server-side (`server_process` / `server_container`)
// `queued` or `running` runs owned by `ownerNode` to `aborted` during single-node daemon shutdown,
// preserving runs on sibling HA nodes, `desktop_local` / `remote_node` runs, and `waiting_approval` runs.
func (s *PGStore) AbortServerRunsByOwnerNode(ctx context.Context, ownerNode, reason string) ([]string, error) {
	if s == nil || s.pool == nil {
		return []string{}, nil
	}
	ownerNode = strings.TrimSpace(ownerNode)
	if ownerNode == "" {
		return []string{}, nil
	}
	reason = defaultIfEmpty(strings.TrimSpace(reason), "node_shutdown")
	rows, err := s.pool.Query(ctx, `
		UPDATE agent_runs
		SET status = 'aborted',
		    finished_at = COALESCE(finished_at, now()),
		    error = COALESCE(NULLIF(error, ''), $2)
		WHERE owner_node = $1
		  AND execution_locality IN ('server_process', 'server_container')
		  AND status IN ('queued', 'running')
		RETURNING id::text
	`, ownerNode, reason)
	if err != nil {
		return nil, mapPGError(err)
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

// HeartbeatRun refreshes `runner_meta.last_heartbeat_at` for an actively executing run.
func (s *PGStore) HeartbeatRun(ctx context.Context, runID string, now time.Time) error {
	if s == nil || s.pool == nil {
		return nil
	}
	runID = strings.TrimSpace(runID)
	if _, err := uuid.Parse(runID); err != nil {
		return fmt.Errorf("%w: invalid run_id", ErrInvalid)
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE agent_runs
		SET runner_meta = COALESCE(runner_meta, '{}'::jsonb) || jsonb_build_object('last_heartbeat_at', $2::text)
		WHERE id = $1::uuid
		  AND status IN ('queued', 'running')
	`, runID, now.UTC().Format(time.RFC3339Nano))
	return mapPGError(err)
}

// ReapStaleRuns reclaims orphaned `queued`/`running` runs whose owner process crashed without
// updating heartbeats/checkpoints, leaving `waiting_approval` runs untouched.
func (s *PGStore) ReapStaleRuns(ctx context.Context, serverStaleBefore, externalStaleBefore time.Time, reason string) ([]AgentRun, error) {
	if s == nil || s.pool == nil {
		return []AgentRun{}, nil
	}
	reason = defaultIfEmpty(strings.TrimSpace(reason), "stale run lease expired (worker crashed)")
	rows, err := s.pool.Query(ctx, `
		UPDATE agent_runs
		SET status = 'failed',
		    finished_at = COALESCE(finished_at, now()),
		    error = COALESCE(NULLIF(error, ''), $3)
		WHERE status IN ('queued', 'running')
		  AND (
		      (
		          execution_locality IN ('server_process', 'server_container')
		          AND COALESCE(
		              NULLIF(runner_meta->>'last_heartbeat_at', '')::timestamptz,
		              NULLIF(runner_meta->>'last_sync_at', '')::timestamptz,
		              started_at
		          ) < $1
		      )
		      OR (
		          execution_locality IN ('desktop_local', 'remote_node')
		          AND COALESCE(
		              NULLIF(runner_meta->>'last_heartbeat_at', '')::timestamptz,
		              NULLIF(runner_meta->>'last_sync_at', '')::timestamptz,
		              started_at
		          ) < $2
		      )
		  )
		RETURNING `+runSelectColumns,
		serverStaleBefore.UTC(),
		externalStaleBefore.UTC(),
		reason,
	)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]AgentRun, 0)
	for rows.Next() {
		r, scanErr := scanRun(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// DetachRunsByConversation aborts active runs for convID and clears the decoupled cross-schema
// `conversation_id` / `participant_id` / `thread_root_message_id` pointers when a conversation is deleted.
func (s *PGStore) DetachRunsByConversation(ctx context.Context, convID, reason string) ([]string, error) {
	if s == nil || s.pool == nil {
		return []string{}, nil
	}
	convID = strings.TrimSpace(convID)
	if _, err := uuid.Parse(convID); err != nil {
		return nil, fmt.Errorf("%w: invalid conversation id", ErrInvalid)
	}
	reason = defaultIfEmpty(strings.TrimSpace(reason), "conversation_deleted")
	aborted, err := s.AbortActiveRunsByConversation(ctx, convID, reason)
	if err != nil {
		return nil, err
	}
	if _, err := s.pool.Exec(ctx, `
		UPDATE agent_runs
		SET conversation_id = NULL,
		    participant_id = NULL,
		    thread_root_message_id = NULL
		WHERE conversation_id = $1::uuid
	`, convID); err != nil {
		return aborted, mapPGError(err)
	}
	return aborted, nil
}

// AbortRunsBySpace transitions all non-terminal runs in spaceID to aborted when a space is deleted.
func (s *PGStore) AbortRunsBySpace(ctx context.Context, spaceID, reason string) ([]string, error) {
	if s == nil || s.pool == nil {
		return []string{}, nil
	}
	spaceID = strings.TrimSpace(spaceID)
	if _, err := uuid.Parse(spaceID); err != nil {
		return nil, fmt.Errorf("%w: invalid space id", ErrInvalid)
	}
	reason = defaultIfEmpty(strings.TrimSpace(reason), "space_deleted")
	rows, err := s.pool.Query(ctx, `
		UPDATE agent_runs
		SET status = 'aborted',
		    finished_at = COALESCE(finished_at, now()),
		    error = COALESCE(NULLIF(error, ''), $2)
		WHERE space_id = $1::uuid
		  AND status IN ('queued', 'running', 'waiting_approval')
		RETURNING id::text
	`, spaceID, reason)
	if err != nil {
		return nil, mapPGError(err)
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

func nullableUUIDString(s string) any {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil
	}
	return s
}

func mapPGError(err error) error {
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

// IsValidRunMode reports whether v is a valid agent_runs.mode value.
func IsValidRunMode(v string) bool {
	switch v {
	case RunModeExecute, RunModePlan, RunModeDeepPlan:
		return true
	default:
		return false
	}
}

// IsValidRunStatus reports whether v is a valid agent_runs.status value.
func IsValidRunStatus(v string) bool {
	switch v {
	case RunStatusQueued, RunStatusRunning, RunStatusWaitingApproval,
		RunStatusCompleted, RunStatusAborted, RunStatusFailed:
		return true
	default:
		return false
	}
}

// IsTerminalRunStatus reports whether v is a terminal agent_runs.status value.
func IsTerminalRunStatus(v string) bool {
	switch v {
	case RunStatusCompleted, RunStatusAborted, RunStatusFailed:
		return true
	default:
		return false
	}
}

// IsValidExecutionLocality reports whether v is a valid agent_runs.execution_locality value.
func IsValidExecutionLocality(v string) bool {
	switch v {
	case LocalityServerProcess, LocalityServerContainer, LocalityDesktopLocal, LocalityRemoteNode:
		return true
	default:
		return false
	}
}

// IsValidBillingMode reports whether v is a valid agent_runs.billing_mode value.
func IsValidBillingMode(v string) bool {
	switch v {
	case BillingModeBYOK, BillingModeBYOS, BillingModeLocalFree:
		return true
	default:
		return false
	}
}
