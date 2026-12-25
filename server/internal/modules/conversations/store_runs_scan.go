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

	"github.com/fdbase/fdbase/server/internal/runtime/agent"
)

// CreateRun inserts a new execution record via the core Agent Execution Kernel store.
func (s *PGStore) CreateRun(ctx context.Context, in CreateRunInput) (AgentRun, error) {
	convID := strings.TrimSpace(in.ConversationID)
	if _, err := uuid.Parse(convID); err != nil {
		return AgentRun{}, fmt.Errorf("%w: invalid conversation_id", ErrInvalid)
	}
	in.ConversationID = convID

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
	in.OrgID = orgID
	in.SpaceID = spaceID
	return s.runsStore().CreateRun(ctx, in)
}

func (s *PGStore) runsStore() *agent.PGStore {
	if s.runs != nil {
		return s.runs
	}
	return agent.NewPGStore(s.pool)
}

// GetRun retrieves an agent run by UUID via the core Agent Execution Kernel store.
func (s *PGStore) GetRun(ctx context.Context, runID string) (AgentRun, error) {
	return s.runsStore().GetRun(ctx, runID)
}

// UpdateRunStatus updates a run row's status, error message, and finished_at.
func (s *PGStore) UpdateRunStatus(ctx context.Context, runID, status, errMsg string) error {
	return s.runsStore().UpdateRunStatus(ctx, runID, status, errMsg)
}

// UpdateRunSync updates a run record with checkpoint/final sync metadata.
func (s *PGStore) UpdateRunSync(ctx context.Context, in UpdateRunSyncInput) (AgentRun, error) {
	return s.runsStore().UpdateRunSync(ctx, in)
}

// ListRuns returns agent runs for a conversation ordered by started_at DESC.
func (s *PGStore) ListRuns(ctx context.Context, convID string) ([]AgentRun, error) {
	return s.runsStore().ListRuns(ctx, convID)
}

// AbortActiveRunsByConversation transitions all non-terminal runs of convID to aborted.
func (s *PGStore) AbortActiveRunsByConversation(ctx context.Context, convID, reason string) ([]string, error) {
	return s.runsStore().AbortActiveRunsByConversation(ctx, convID, reason)
}

// AbortActiveRunsByOrg transitions all non-terminal runs in orgID (or all orgs when orgID is empty) to aborted.
func (s *PGStore) AbortActiveRunsByOrg(ctx context.Context, orgID, reason string) ([]AbortedRunRef, error) {
	return s.runsStore().AbortActiveRunsByOrg(ctx, orgID, reason)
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
	return agent.IsValidExecutionLocality(v)
}

func isValidBillingMode(v string) bool {
	return agent.IsValidBillingMode(v)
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
