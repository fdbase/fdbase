package conversations

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// CreateRun inserts a new execution record into agent_runs.
func (s *PGStore) CreateRun(ctx context.Context, in CreateRunInput) (AgentRun, error) {
	convID := strings.TrimSpace(in.ConversationID)
	if _, err := uuid.Parse(convID); err != nil {
		return AgentRun{}, fmt.Errorf("%w: invalid conversation_id", ErrInvalid)
	}

	engine := defaultIfEmpty(strings.TrimSpace(in.Engine), "pi")
	modelAlias := defaultIfEmpty(strings.TrimSpace(in.ModelAlias), "default")
	mode := defaultIfEmpty(strings.TrimSpace(in.Mode), RunModeExecute)
	status := defaultIfEmpty(strings.TrimSpace(in.Status), RunStatusQueued)
	executionLocality := defaultIfEmpty(strings.TrimSpace(in.ExecutionLocality), LocalityServerProcess)
	billingMode := defaultIfEmpty(strings.TrimSpace(in.BillingMode), BillingModeBYOK)
	externalSessionID := strings.TrimSpace(in.ExternalSessionID)
	runnerMeta := normalizeJSON(in.RunnerMeta, `{}`)

	if !isValidRunMode(mode) {
		return AgentRun{}, fmt.Errorf("%w: invalid run mode %q", ErrInvalid, mode)
	}
	if !isValidRunStatus(status) {
		return AgentRun{}, fmt.Errorf("%w: invalid run status %q", ErrInvalid, status)
	}
	if !isValidExecutionLocality(executionLocality) {
		return AgentRun{}, fmt.Errorf("%w: invalid execution_locality %q", ErrInvalid, executionLocality)
	}
	if !isValidBillingMode(billingMode) {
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

	orgID := strings.TrimSpace(in.OrgID)
	spaceID := strings.TrimSpace(in.SpaceID)
	if orgID == "" || spaceID == "" {
		var resolvedOrg, resolvedSpace string
		err := s.pool.QueryRow(ctx, `
			SELECT org_id::text, space_id::text FROM conversations WHERE id = $1::uuid
		`, convID).Scan(&resolvedOrg, &resolvedSpace)
		if errors.Is(err, pgx.ErrNoRows) {
			return AgentRun{}, ErrNotFound
		}
		if err != nil {
			return AgentRun{}, mapPGError(err)
		}
		if orgID == "" {
			orgID = resolvedOrg
		}
		if spaceID == "" {
			spaceID = resolvedSpace
		}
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
		convID,
		nullableString(in.ParticipantID),
		nullableString(in.TriggeredByUserID),
		strings.TrimSpace(in.OwnerNode),
		nullableString(in.ComputeNodeID),
		engine,
		modelAlias,
		mode,
		status,
		strings.TrimSpace(in.SessionDir),
		nullableString(in.ParentRunID),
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
	if _, err := uuid.Parse(strings.TrimSpace(runID)); err != nil {
		return AgentRun{}, fmt.Errorf("%w: invalid run_id", ErrInvalid)
	}
	run, err := scanRun(s.pool.QueryRow(ctx, `
		SELECT `+runSelectColumns+`
		FROM agent_runs
		WHERE id = $1::uuid
		LIMIT 1
	`, runID))
	if errors.Is(err, pgx.ErrNoRows) {
		return AgentRun{}, ErrNotFound
	}
	if err != nil {
		return AgentRun{}, mapPGError(err)
	}
	return run, nil
}

// UpdateRunStatus updates an agent_runs row's status, error message, and finished_at (for terminal states).
func (s *PGStore) UpdateRunStatus(ctx context.Context, runID, status, errMsg string) error {
	if _, err := uuid.Parse(strings.TrimSpace(runID)); err != nil {
		return fmt.Errorf("%w: invalid run_id", ErrInvalid)
	}
	status = strings.TrimSpace(status)
	if !isValidRunStatus(status) {
		return fmt.Errorf("%w: invalid run status %q", ErrInvalid, status)
	}

	terminal := status == RunStatusCompleted || status == RunStatusAborted || status == RunStatusFailed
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

// UpdateRunSync updates an agent_runs record with checkpoint/final sync metadata from an external runner.
func (s *PGStore) UpdateRunSync(ctx context.Context, in UpdateRunSyncInput) (AgentRun, error) {
	runID := strings.TrimSpace(in.RunID)
	if _, err := uuid.Parse(runID); err != nil {
		return AgentRun{}, fmt.Errorf("%w: invalid run_id", ErrInvalid)
	}
	status := strings.TrimSpace(in.Status)
	if status != "" && !isValidRunStatus(status) {
		return AgentRun{}, fmt.Errorf("%w: invalid run status %q", ErrInvalid, status)
	}
	billingMode := strings.TrimSpace(in.BillingMode)
	if billingMode != "" && !isValidBillingMode(billingMode) {
		return AgentRun{}, fmt.Errorf("%w: invalid billing_mode %q", ErrInvalid, billingMode)
	}
	var runnerMeta any
	if len(in.RunnerMeta) > 0 {
		if !json.Valid(in.RunnerMeta) {
			return AgentRun{}, fmt.Errorf("%w: runner_meta must be valid JSON", ErrInvalid)
		}
		runnerMeta = string(in.RunnerMeta)
	}

	terminal := isTerminalRunStatus(status)
	run, err := scanRun(s.pool.QueryRow(ctx, `
		UPDATE agent_runs
		SET status = CASE WHEN $2 <> '' THEN $2 ELSE status END,
		    error = CASE WHEN $3 <> '' THEN $3 ELSE error END,
		    finished_at = CASE WHEN $4 THEN COALESCE(finished_at, now()) ELSE finished_at END,
		    external_session_id = CASE WHEN $5 <> '' THEN $5 ELSE external_session_id END,
		    billing_mode = CASE WHEN $6 <> '' THEN $6 ELSE billing_mode END,
		    runner_meta = CASE WHEN $7::jsonb IS NOT NULL THEN COALESCE(runner_meta, '{}'::jsonb) || $7::jsonb ELSE runner_meta END
		WHERE id = $1::uuid
		RETURNING `+runSelectColumns,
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
		return AgentRun{}, mapPGError(err)
	}
	return run, nil
}

// ListRuns returns agent runs for a conversation ordered by started_at DESC.
// Always returns a non-nil slice.
func (s *PGStore) ListRuns(ctx context.Context, convID string) ([]AgentRun, error) {
	if _, err := uuid.Parse(strings.TrimSpace(convID)); err != nil {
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

// AbortActiveRunsByConversation transitions all non-terminal runs of convID to aborted.
func (s *PGStore) AbortActiveRunsByConversation(ctx context.Context, convID, reason string) ([]string, error) {
	if _, err := uuid.Parse(strings.TrimSpace(convID)); err != nil {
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
			RETURNING id::text, conversation_id::text
		`, reason)
	} else {
		rows, err = s.pool.Query(ctx, `
			UPDATE agent_runs
			SET status = 'aborted',
			    finished_at = COALESCE(finished_at, now()),
			    error = COALESCE(NULLIF(error, ''), $2)
			WHERE org_id = $1::uuid
			  AND status IN ('queued', 'running', 'waiting_approval')
			RETURNING id::text, conversation_id::text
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

const convReturningColumns = `
	id::text, org_id::text, space_id::text, COALESCE(project_id::text, ''),
	COALESCE(group_id::text, ''), origin, source_driver, COALESCE(channel_id::text, ''),
	COALESCE(external_thread_key, ''), COALESCE(contact_key, ''),
	slug, title, topic, description_md, icon,
	kind, mode, visibility, status, posting_policy,
	COALESCE(owner_id::text, ''), pinned, policy, memory_md, memory_version,
	COALESCE(summary_text, ''), COALESCE(pinned_message_ids, '{}'),
	ingest_state, archived_at, last_message_at, last_seq, created_at, updated_at
`

const convSelectColumnsWithSpaceSlug = `
	c.id::text, c.org_id::text, c.space_id::text, sp.slug,
	COALESCE(c.project_id::text, ''), COALESCE(c.group_id::text, ''),
	c.origin, c.source_driver, COALESCE(c.channel_id::text, ''),
	COALESCE(c.external_thread_key, ''), COALESCE(c.contact_key, ''),
	c.slug, c.title, c.topic, c.description_md, c.icon,
	c.kind, c.mode, c.visibility, c.status, c.posting_policy,
	COALESCE(c.owner_id::text, ''), c.pinned, c.policy, c.memory_md, c.memory_version,
	COALESCE(c.summary_text, ''), COALESCE(c.pinned_message_ids, '{}'),
	c.ingest_state, c.archived_at, c.last_message_at, c.last_seq, c.created_at, c.updated_at
`

const participantSelectColumns = `
	id::text, conversation_id::text, subject_type, subject_id::text,
	role, status, COALESCE(external_handle, ''), COALESCE(display_name, ''),
	COALESCE(avatar_ref, ''), last_read_seq, notification_level, last_read_at,
	meta, joined_at, left_at
`

const messageSelectColumns = `
	id, conversation_id::text, seq,
	COALESCE(external_message_id, ''), COALESCE(external_parent_id, ''),
	direction, sent_at, edited_at, deleted_at,
	COALESCE(sender_participant_id::text, ''), sender_type, message_kind,
	content_md, content_json, COALESCE(mentions::text[], '{}'),
	refs, citations, reactions, tool_meta,
	COALESCE(run_id::text, ''), status, token_usage, COALESCE(error, ''),
	pinned, parent_message_id,
	broadcast_to_channel, reply_count, last_reply_at, last_reply_seq,
	COALESCE(thread_participant_ids::text[], '{}'), thread_status, thread_title, thread_summary,
	created_at, completed_at, redacted_at
`

func messageSelectColumnsWithAlias(alias string) string {
	cols := []string{
		alias + ".id",
		alias + ".conversation_id::text",
		alias + ".seq",
		"COALESCE(" + alias + ".external_message_id, '')",
		"COALESCE(" + alias + ".external_parent_id, '')",
		alias + ".direction",
		alias + ".sent_at",
		alias + ".edited_at",
		alias + ".deleted_at",
		"COALESCE(" + alias + ".sender_participant_id::text, '')",
		alias + ".sender_type",
		alias + ".message_kind",
		alias + ".content_md",
		alias + ".content_json",
		"COALESCE(" + alias + ".mentions::text[], '{}')",
		alias + ".refs",
		alias + ".citations",
		alias + ".reactions",
		alias + ".tool_meta",
		"COALESCE(" + alias + ".run_id::text, '')",
		alias + ".status",
		alias + ".token_usage",
		"COALESCE(" + alias + ".error, '')",
		alias + ".pinned",
		alias + ".parent_message_id",
		alias + ".broadcast_to_channel",
		alias + ".reply_count",
		alias + ".last_reply_at",
		alias + ".last_reply_seq",
		"COALESCE(" + alias + ".thread_participant_ids::text[], '{}')",
		alias + ".thread_status",
		alias + ".thread_title",
		alias + ".thread_summary",
		alias + ".created_at",
		alias + ".completed_at",
		alias + ".redacted_at",
	}
	return strings.Join(cols, ", ")
}

const runSelectColumns = `
	id::text, org_id::text, space_id::text, conversation_id::text,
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

func scanConversation(row rowScanner) (Conversation, error) {
	var c Conversation
	err := row.Scan(
		&c.ID, &c.OrgID, &c.SpaceID, &c.ProjectID,
		&c.GroupID, &c.Origin, &c.SourceDriver, &c.ChannelID,
		&c.ExternalThreadKey, &c.ContactKey,
		&c.Slug, &c.Title, &c.Topic, &c.DescriptionMD, &c.Icon,
		&c.Kind, &c.Mode, &c.Visibility, &c.Status, &c.PostingPolicy,
		&c.OwnerID, &c.Pinned, &c.Policy, &c.MemoryMD, &c.MemoryVersion,
		&c.SummaryText, &c.PinnedMessageIDs,
		&c.IngestState, &c.ArchivedAt, &c.LastMessageAt, &c.LastSeq, &c.CreatedAt, &c.UpdatedAt,
	)
	if err != nil {
		return Conversation{}, err
	}
	return normalizeScannedConversation(c), nil
}

func scanConversationWithSpaceSlug(row rowScanner) (Conversation, error) {
	var c Conversation
	err := row.Scan(
		&c.ID, &c.OrgID, &c.SpaceID, &c.SpaceSlug,
		&c.ProjectID, &c.GroupID,
		&c.Origin, &c.SourceDriver, &c.ChannelID,
		&c.ExternalThreadKey, &c.ContactKey,
		&c.Slug, &c.Title, &c.Topic, &c.DescriptionMD, &c.Icon,
		&c.Kind, &c.Mode, &c.Visibility, &c.Status, &c.PostingPolicy,
		&c.OwnerID, &c.Pinned, &c.Policy, &c.MemoryMD, &c.MemoryVersion,
		&c.SummaryText, &c.PinnedMessageIDs,
		&c.IngestState, &c.ArchivedAt, &c.LastMessageAt, &c.LastSeq, &c.CreatedAt, &c.UpdatedAt,
	)
	if err != nil {
		return Conversation{}, err
	}
	return normalizeScannedConversation(c), nil
}

func scanConversationWithViewerMeta(row rowScanner) (Conversation, error) {
	var c Conversation
	err := row.Scan(
		&c.ID, &c.OrgID, &c.SpaceID, &c.SpaceSlug,
		&c.ProjectID, &c.GroupID,
		&c.Origin, &c.SourceDriver, &c.ChannelID,
		&c.ExternalThreadKey, &c.ContactKey,
		&c.Slug, &c.Title, &c.Topic, &c.DescriptionMD, &c.Icon,
		&c.Kind, &c.Mode, &c.Visibility, &c.Status, &c.PostingPolicy,
		&c.OwnerID, &c.Pinned, &c.Policy, &c.MemoryMD, &c.MemoryVersion,
		&c.SummaryText, &c.PinnedMessageIDs,
		&c.IngestState, &c.ArchivedAt, &c.LastMessageAt, &c.LastSeq, &c.CreatedAt, &c.UpdatedAt,
		&c.UnreadCount, &c.UnreadMentionsCount, &c.MyRole, &c.NotificationLevel, &c.MemberCount,
	)
	if err != nil {
		return Conversation{}, err
	}
	return normalizeScannedConversation(c), nil
}

func normalizeScannedConversation(c Conversation) Conversation {
	if c.PinnedMessageIDs == nil {
		c.PinnedMessageIDs = []int64{}
	}
	if len(c.Policy) == 0 {
		c.Policy = json.RawMessage(`{}`)
	}
	if len(c.IngestState) == 0 {
		c.IngestState = json.RawMessage(`{}`)
	}
	if c.PostingPolicy == "" {
		c.PostingPolicy = PostingPolicyEveryone
	}
	return c
}

func scanParticipant(row rowScanner) (Participant, error) {
	var p Participant
	if err := row.Scan(
		&p.ID, &p.ConversationID, &p.SubjectType, &p.SubjectID,
		&p.Role, &p.Status, &p.ExternalHandle, &p.DisplayName,
		&p.AvatarRef, &p.LastReadSeq, &p.NotificationLevel, &p.LastReadAt,
		&p.Meta, &p.JoinedAt, &p.LeftAt,
	); err != nil {
		return Participant{}, err
	}
	if len(p.Meta) == 0 {
		p.Meta = json.RawMessage(`{}`)
	}
	if p.NotificationLevel == "" {
		p.NotificationLevel = NotificationLevelAll
	}
	return p, nil
}

func scanMessage(row rowScanner) (Message, error) {
	var m Message
	err := row.Scan(
		&m.ID, &m.ConversationID, &m.Seq,
		&m.ExternalMessageID, &m.ExternalParentID,
		&m.Direction, &m.SentAt, &m.EditedAt, &m.DeletedAt,
		&m.SenderParticipantID, &m.SenderType, &m.MessageKind,
		&m.ContentMD, &m.ContentJSON, &m.Mentions,
		&m.Refs, &m.Citations, &m.Reactions, &m.ToolMeta,
		&m.RunID, &m.Status, &m.TokenUsage, &m.Error,
		&m.Pinned, &m.ParentMessageID,
		&m.BroadcastToChannel, &m.ReplyCount, &m.LastReplyAt, &m.LastReplySeq,
		&m.ThreadParticipantIDs, &m.ThreadStatus, &m.ThreadTitle, &m.ThreadSummary,
		&m.CreatedAt, &m.CompletedAt, &m.RedactedAt,
	)
	if err != nil {
		return Message{}, err
	}
	if m.Mentions == nil {
		m.Mentions = []string{}
	}
	if len(m.Refs) == 0 {
		m.Refs = json.RawMessage(`[]`)
	}
	if len(m.Citations) == 0 {
		m.Citations = json.RawMessage(`[]`)
	}
	if len(m.Reactions) == 0 {
		m.Reactions = json.RawMessage(`{}`)
	}
	if len(m.ToolMeta) == 0 {
		m.ToolMeta = json.RawMessage(`{}`)
	}
	if len(m.TokenUsage) == 0 {
		m.TokenUsage = json.RawMessage(`{}`)
	}
	return m, nil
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

func mapPGError(err error) error {
	if err == nil {
		return nil
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505": // unique_violation
			return fmt.Errorf("%w: %s", ErrConflict, pgErr.ConstraintName)
		case "23503": // foreign_key_violation
			return fmt.Errorf("%w: %s", ErrNotFound, pgErr.ConstraintName)
		case "23514", "22P02": // check_violation, invalid_text_representation
			return fmt.Errorf("%w: %s", ErrInvalid, pgErr.Message)
		}
	}
	return err
}

func nullableString(s string) any {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil
	}
	return s
}

func defaultIfEmpty(val, fallback string) string {
	if val == "" {
		return fallback
	}
	return val
}

func normalizeJSON(raw json.RawMessage, fallback string) json.RawMessage {
	if len(raw) == 0 {
		return json.RawMessage(fallback)
	}
	return raw
}

func isValidKind(v string) bool {
	switch v {
	case KindDM, KindGroup, KindPanel, KindWarRoom, KindChannel:
		return true
	default:
		return false
	}
}

func isValidMode(v string) bool {
	switch v {
	case ModeDirect, ModeMention, ModeRoundRobin, ModeModerator, ModeParallelSynthesis, ModeDebate, ModeRelay:
		return true
	default:
		return false
	}
}

func isValidOrigin(v string) bool {
	switch v {
	case OriginNative, OriginChannel, OriginImport:
		return true
	default:
		return false
	}
}

func isValidVisibility(v string) bool {
	switch v {
	case VisibilityPrivate, VisibilitySpace:
		return true
	default:
		return false
	}
}

func isValidStatus(v string) bool {
	switch v {
	case StatusActive, StatusPaused, StatusArchived:
		return true
	default:
		return false
	}
}

func isValidSenderType(v string) bool {
	switch v {
	case SenderUser, SenderAgent, SenderContact, SenderSystem:
		return true
	default:
		return false
	}
}

func isValidDirection(v string) bool {
	switch v {
	case DirectionInbound, DirectionOutbound, DirectionInternal:
		return true
	default:
		return false
	}
}

func isValidMessageKind(v string) bool {
	switch v {
	case MessageKindText, MessageKindMedia, MessageKindPlan, MessageKindToolCall,
		MessageKindToolResult, MessageKindArtifact, MessageKindApproval,
		MessageKindSummary, MessageKindHandoff, MessageKindSystem:
		return true
	default:
		return false
	}
}

func isValidMessageStatus(v string) bool {
	switch v {
	case MessageStatusStreaming, MessageStatusComplete, MessageStatusFailed, MessageStatusRedacted:
		return true
	default:
		return false
	}
}

func isValidRunMode(v string) bool {
	switch v {
	case RunModeExecute, RunModePlan, RunModeDeepPlan:
		return true
	default:
		return false
	}
}

func isValidRunStatus(v string) bool {
	switch v {
	case RunStatusQueued, RunStatusRunning, RunStatusWaitingApproval,
		RunStatusCompleted, RunStatusAborted, RunStatusFailed:
		return true
	default:
		return false
	}
}

func isTerminalRunStatus(v string) bool {
	switch v {
	case RunStatusCompleted, RunStatusAborted, RunStatusFailed:
		return true
	default:
		return false
	}
}

func isValidExecutionLocality(v string) bool {
	switch v {
	case LocalityServerProcess, LocalityServerContainer, LocalityDesktopLocal, LocalityRemoteNode:
		return true
	default:
		return false
	}
}

func isValidBillingMode(v string) bool {
	switch v {
	case BillingModeBYOK, BillingModeBYOS, BillingModeLocalFree:
		return true
	default:
		return false
	}
}

func isValidPostingPolicy(v string) bool {
	switch v {
	case PostingPolicyEveryone, PostingPolicyModeratorsOnly:
		return true
	default:
		return false
	}
}

func isValidSubjectType(v string) bool {
	switch v {
	case SubjectUser, SubjectAgent, SubjectContact:
		return true
	default:
		return false
	}
}

func isValidParticipantRole(v string) bool {
	switch v {
	case ParticipantRoleOwner, ParticipantRoleModerator, ParticipantRoleMember, ParticipantRoleObserver:
		return true
	default:
		return false
	}
}

func isValidParticipantStatus(v string) bool {
	switch v {
	case ParticipantStatusActive, ParticipantStatusMuted, ParticipantStatusLeft:
		return true
	default:
		return false
	}
}

func isValidNotificationLevel(v string) bool {
	switch v {
	case NotificationLevelAll, NotificationLevelMentions, NotificationLevelMuted:
		return true
	default:
		return false
	}
}
