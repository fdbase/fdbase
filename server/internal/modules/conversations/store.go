package conversations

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

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
)

// PGStore implements Store backed by PostgreSQL 17.
type PGStore struct {
	pool *pgxpool.Pool
}

// NewPGStore wraps an initialized PostgreSQL connection pool.
func NewPGStore(pool *pgxpool.Pool) *PGStore {
	return &PGStore{pool: pool}
}

// CreateConversation inserts a conversation and automatically registers the initiator user
// (if OwnerID is provided) and the default internal agent in conversation_participants
// inside a single atomic transaction.
func (s *PGStore) CreateConversation(ctx context.Context, in CreateConversationInput) (Conversation, error) {

	kind := defaultIfEmpty(strings.TrimSpace(in.Kind), KindDM)
	defaultMode := ModeDirect
	if kind == KindChannel {
		defaultMode = ModeMention
	}
	mode := defaultIfEmpty(strings.TrimSpace(in.Mode), defaultMode)
	origin := defaultIfEmpty(strings.TrimSpace(in.Origin), OriginNative)
	sourceDriver := defaultIfEmpty(strings.TrimSpace(in.SourceDriver), SourceDriverFDBase)
	visibility := defaultIfEmpty(strings.TrimSpace(in.Visibility), VisibilityPrivate)
	status := defaultIfEmpty(strings.TrimSpace(in.Status), StatusActive)
	postingPolicy := defaultIfEmpty(strings.TrimSpace(in.PostingPolicy), PostingPolicyEveryone)
	title := defaultIfEmpty(strings.TrimSpace(in.Title), "New Conversation")
	topic := strings.TrimSpace(in.Topic)
	descriptionMD := in.DescriptionMD
	icon := strings.TrimSpace(in.Icon)
	groupID := strings.TrimSpace(in.GroupID)

	if !isValidKind(kind) {
		return Conversation{}, fmt.Errorf("%w: invalid kind %q", ErrInvalid, kind)
	}
	if !isValidMode(mode) {
		return Conversation{}, fmt.Errorf("%w: invalid mode %q", ErrInvalid, mode)
	}
	if !isValidOrigin(origin) {
		return Conversation{}, fmt.Errorf("%w: invalid origin %q", ErrInvalid, origin)
	}
	if !isValidVisibility(visibility) {
		return Conversation{}, fmt.Errorf("%w: invalid visibility %q", ErrInvalid, visibility)
	}
	if !isValidStatus(status) {
		return Conversation{}, fmt.Errorf("%w: invalid status %q", ErrInvalid, status)
	}
	if !isValidPostingPolicy(postingPolicy) {
		return Conversation{}, fmt.Errorf("%w: invalid posting_policy %q", ErrInvalid, postingPolicy)
	}
	if groupID != "" {
		if _, err := uuid.Parse(groupID); err != nil {
			return Conversation{}, fmt.Errorf("%w: invalid group_id", ErrInvalid)
		}
	}

	policy := in.Policy
	if len(policy) == 0 {
		policy = json.RawMessage(DefaultConversationPolicyJSON)
	} else if !json.Valid(policy) {
		return Conversation{}, fmt.Errorf("%w: policy must be valid JSON", ErrInvalid)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Conversation{}, fmt.Errorf("begin create conversation tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	orgID := strings.TrimSpace(in.OrgID)
	spaceID := strings.TrimSpace(in.SpaceID)
	spaceSlug := strings.TrimSpace(in.SpaceSlug)

	// Resolve space_id / org_id / space_slug from spaces when partially supplied.
	// Enforce org_id parity (fail-closed) whenever caller supplies orgID.
	switch {
	case spaceID != "":
		var resolvedOrg, resolvedSlug string
		err := tx.QueryRow(ctx, `
			SELECT org_id::text, slug FROM spaces WHERE id = $1::uuid
		`, spaceID).Scan(&resolvedOrg, &resolvedSlug)
		if errors.Is(err, pgx.ErrNoRows) {
			return Conversation{}, fmt.Errorf("%w: space %s", ErrNotFound, spaceID)
		}
		if err != nil {
			return Conversation{}, mapPGError(err)
		}
		if orgID != "" && resolvedOrg != orgID {
			return Conversation{}, fmt.Errorf("%w: space %s", ErrNotFound, spaceID)
		}
		if orgID == "" {
			orgID = resolvedOrg
		}
		spaceSlug = resolvedSlug
	case spaceSlug != "":
		var resolvedID, resolvedOrg string
		var qErr error
		if orgID != "" {
			qErr = tx.QueryRow(ctx, `
				SELECT id::text, org_id::text FROM spaces WHERE slug = $1 AND org_id = $2::uuid LIMIT 1
			`, spaceSlug, orgID).Scan(&resolvedID, &resolvedOrg)
		} else {
			qErr = tx.QueryRow(ctx, `
				SELECT id::text, org_id::text FROM spaces WHERE slug = $1 LIMIT 1
			`, spaceSlug).Scan(&resolvedID, &resolvedOrg)
		}
		if errors.Is(qErr, pgx.ErrNoRows) {
			return Conversation{}, fmt.Errorf("%w: space slug %s", ErrNotFound, spaceSlug)
		}
		if qErr != nil {
			return Conversation{}, mapPGError(qErr)
		}
		spaceID = resolvedID
		if orgID == "" {
			orgID = resolvedOrg
		}
	default:
		return Conversation{}, fmt.Errorf("%w: space_id or space_slug is required", ErrInvalid)
	}

	if groupID != "" {
		var exists int
		err := tx.QueryRow(ctx, `
			SELECT 1 FROM conversation_groups
			WHERE id = $1::uuid AND org_id = $2::uuid AND space_id = $3::uuid
		`, groupID, orgID, spaceID).Scan(&exists)
		if errors.Is(err, pgx.ErrNoRows) {
			return Conversation{}, fmt.Errorf("%w: channel group %s not found in space", ErrNotFound, groupID)
		}
		if err != nil {
			return Conversation{}, mapPGError(err)
		}
	}

	slug := strings.TrimSpace(in.Slug)
	if slug == "" {
		slug = "conv-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
	}

	var archivedAt *time.Time
	if status == StatusArchived {
		now := time.Now().UTC()
		archivedAt = &now
	}

	conv, err := scanConversation(tx.QueryRow(ctx, `
		INSERT INTO conversations (
			org_id, space_id, project_id, group_id, origin, source_driver, channel_id,
			external_thread_key, contact_key, slug, title, topic, description_md, icon,
			kind, mode, visibility, status, posting_policy, owner_id, pinned, policy, archived_at
		)
		VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7::uuid,
			$8, $9, $10, $11, $12, $13, $14,
			$15, $16, $17, $18, $19, $20::uuid, $21, $22::jsonb, $23
		)
		RETURNING `+convReturningColumns,
		orgID,
		spaceID,
		nullableString(in.ProjectID),
		nullableString(groupID),
		origin,
		sourceDriver,
		nullableString(in.ChannelID),
		nullableString(in.ExternalThreadKey),
		nullableString(in.ContactKey),
		slug,
		title,
		topic,
		descriptionMD,
		icon,
		kind,
		mode,
		visibility,
		status,
		postingPolicy,
		nullableString(in.OwnerID),
		in.Pinned,
		string(policy),
		archivedAt,
	))
	if err != nil {
		return Conversation{}, mapPGError(err)
	}
	conv.SpaceSlug = spaceSlug

	memberKeys := make(map[string]struct{})
	addMemberKey := func(subjectType, subjectID string) {
		memberKeys[subjectType+":"+subjectID] = struct{}{}
	}

	// Automatically register initiator user as owner participant when OwnerID is present.
	if ownerID := strings.TrimSpace(in.OwnerID); ownerID != "" {
		ownerName := strings.TrimSpace(in.OwnerDisplayName)
		if ownerName == "" {
			var dbName string
			if err := tx.QueryRow(ctx, `SELECT COALESCE(NULLIF(display_name, ''), username) FROM users WHERE id = $1::uuid`, ownerID).Scan(&dbName); err == nil {
				ownerName = dbName
			}
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO conversation_participants (
				conversation_id, subject_type, subject_id, role, status, display_name
			)
			VALUES ($1::uuid, $2, $3::uuid, $4, $5, $6)
			ON CONFLICT (conversation_id, subject_type, subject_id) DO NOTHING
		`, conv.ID, SubjectUser, ownerID, ParticipantRoleOwner, ParticipantStatusActive, nullableString(ownerName)); err != nil {
			return Conversation{}, mapPGError(err)
		}
		addMemberKey(SubjectUser, ownerID)
		conv.MyRole = ParticipantRoleOwner
		conv.NotificationLevel = NotificationLevelAll
	}

	// Automatically register default internal Agent participant unless skipped.
	// Topic channels default to skip_default_agent=true unless caller opts in (IncludeDefaultAgent or explicit AgentID).
	skipDefaultAgent := in.SkipDefaultAgent || (kind == KindChannel && !in.IncludeDefaultAgent && strings.TrimSpace(in.AgentID) == "")
	if !skipDefaultAgent {
		agentID := defaultIfEmpty(strings.TrimSpace(in.AgentID), DefaultInternalAgentID)
		agentName := defaultIfEmpty(strings.TrimSpace(in.AgentDisplayName), DefaultInternalAgentName)
		if _, err := tx.Exec(ctx, `
			INSERT INTO conversation_participants (
				conversation_id, subject_type, subject_id, role, status, display_name, meta
			)
			VALUES ($1::uuid, $2, $3::uuid, $4, $5, $6, '{"engine":"pi","builtin":true}'::jsonb)
			ON CONFLICT (conversation_id, subject_type, subject_id) DO NOTHING
		`, conv.ID, SubjectAgent, agentID, ParticipantRoleMember, ParticipantStatusActive, agentName); err != nil {
			return Conversation{}, mapPGError(err)
		}
		addMemberKey(SubjectAgent, agentID)
	}

	// Register explicit initial participants (with resolved names/avatars/meta).
	for _, p := range in.InitialParticipants {
		st := strings.TrimSpace(p.SubjectType)
		sid := strings.TrimSpace(p.SubjectID)
		if !isValidSubjectType(st) {
			return Conversation{}, fmt.Errorf("%w: invalid participant subject_type %q", ErrInvalid, p.SubjectType)
		}
		if _, err := uuid.Parse(sid); err != nil {
			return Conversation{}, fmt.Errorf("%w: invalid participant subject_id %q", ErrInvalid, p.SubjectID)
		}
		role := defaultIfEmpty(strings.TrimSpace(p.Role), ParticipantRoleMember)
		if !isValidParticipantRole(role) {
			return Conversation{}, fmt.Errorf("%w: invalid participant role %q", ErrInvalid, role)
		}
		notif := defaultIfEmpty(strings.TrimSpace(p.NotificationLevel), NotificationLevelAll)
		if !isValidNotificationLevel(notif) {
			return Conversation{}, fmt.Errorf("%w: invalid notification_level %q", ErrInvalid, notif)
		}
		meta := normalizeJSON(p.Meta, `{}`)
		if !json.Valid(meta) {
			return Conversation{}, fmt.Errorf("%w: participant meta must be valid JSON", ErrInvalid)
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO conversation_participants (
				conversation_id, subject_type, subject_id, role, status,
				external_handle, display_name, avatar_ref, notification_level, meta
			)
			VALUES ($1::uuid, $2, $3::uuid, $4, $5, $6, $7, $8, $9, $10::jsonb)
			ON CONFLICT (conversation_id, subject_type, subject_id) DO NOTHING
		`, conv.ID, st, sid, role, ParticipantStatusActive,
			nullableString(p.ExternalHandle), nullableString(p.DisplayName), nullableString(p.AvatarRef),
			notif, string(meta)); err != nil {
			return Conversation{}, mapPGError(err)
		}
		addMemberKey(st, sid)
	}

	// Register any additional raw InitialMemberIDs (users) not already added.
	for _, rawUID := range in.InitialMemberIDs {
		uid := strings.TrimSpace(rawUID)
		if uid == "" {
			continue
		}
		if _, err := uuid.Parse(uid); err != nil {
			return Conversation{}, fmt.Errorf("%w: invalid initial_member_id %q", ErrInvalid, rawUID)
		}
		if _, exists := memberKeys[SubjectUser+":"+uid]; exists {
			continue
		}
		var dbName string
		_ = tx.QueryRow(ctx, `SELECT COALESCE(NULLIF(display_name, ''), username) FROM users WHERE id = $1::uuid`, uid).Scan(&dbName)
		if _, err := tx.Exec(ctx, `
			INSERT INTO conversation_participants (
				conversation_id, subject_type, subject_id, role, status, display_name
			)
			VALUES ($1::uuid, $2, $3::uuid, $4, $5, $6)
			ON CONFLICT (conversation_id, subject_type, subject_id) DO NOTHING
		`, conv.ID, SubjectUser, uid, ParticipantRoleMember, ParticipantStatusActive, nullableString(dbName)); err != nil {
			return Conversation{}, mapPGError(err)
		}
		addMemberKey(SubjectUser, uid)
	}

	// Register any additional raw ResidentAgentIDs (agents) not already added.
	for _, rawAID := range in.ResidentAgentIDs {
		aid := strings.TrimSpace(rawAID)
		if aid == "" {
			continue
		}
		if _, err := uuid.Parse(aid); err != nil {
			return Conversation{}, fmt.Errorf("%w: invalid resident_agent_id %q", ErrInvalid, rawAID)
		}
		if _, exists := memberKeys[SubjectAgent+":"+aid]; exists {
			continue
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO conversation_participants (
				conversation_id, subject_type, subject_id, role, status
			)
			VALUES ($1::uuid, $2, $3::uuid, $4, $5)
			ON CONFLICT (conversation_id, subject_type, subject_id) DO NOTHING
		`, conv.ID, SubjectAgent, aid, ParticipantRoleMember, ParticipantStatusActive); err != nil {
			return Conversation{}, mapPGError(err)
		}
		addMemberKey(SubjectAgent, aid)
	}

	conv.MemberCount = len(memberKeys)

	if err := tx.Commit(ctx); err != nil {
		return Conversation{}, fmt.Errorf("commit create conversation: %w", err)
	}
	return conv, nil
}

// EnsureExternalThreadConversation atomically finds an existing conversation for
// (space_id, source_driver, external_thread_key) or creates one if absent, avoiding
// uq_conversations_external_thread conflicts across repeated inbound IM messages.
func (s *PGStore) EnsureExternalThreadConversation(ctx context.Context, in CreateConversationInput) (Conversation, error) {
	extKey := strings.TrimSpace(in.ExternalThreadKey)
	sourceDriver := strings.TrimSpace(in.SourceDriver)
	if extKey == "" || sourceDriver == "" {
		return s.CreateConversation(ctx, in)
	}

	title := strings.TrimSpace(in.Title)
	if title == "" {
		title = "Channel Thread"
	}
	kind := defaultIfEmpty(strings.TrimSpace(in.Kind), KindChannel)
	mode := defaultIfEmpty(strings.TrimSpace(in.Mode), ModeDirect)
	origin := defaultIfEmpty(strings.TrimSpace(in.Origin), OriginChannel)
	visibility := defaultIfEmpty(strings.TrimSpace(in.Visibility), VisibilitySpace)
	status := defaultIfEmpty(strings.TrimSpace(in.Status), StatusActive)
	policy := in.Policy
	if len(policy) == 0 {
		policy = json.RawMessage(DefaultConversationPolicyJSON)
	} else if !json.Valid(policy) {
		return Conversation{}, fmt.Errorf("%w: policy must be valid JSON", ErrInvalid)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Conversation{}, mapPGError(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	spaceID := strings.TrimSpace(in.SpaceID)
	spaceSlug := strings.TrimSpace(in.SpaceSlug)
	orgID := strings.TrimSpace(in.OrgID)

	switch {
	case spaceID != "":
		var resolvedSlug, resolvedOrg string
		err := tx.QueryRow(ctx, `
			SELECT slug, org_id::text FROM spaces WHERE id = $1::uuid LIMIT 1
		`, spaceID).Scan(&resolvedSlug, &resolvedOrg)
		if errors.Is(err, pgx.ErrNoRows) {
			return Conversation{}, fmt.Errorf("%w: space %s", ErrNotFound, spaceID)
		}
		if err != nil {
			return Conversation{}, mapPGError(err)
		}
		if orgID != "" && resolvedOrg != orgID {
			return Conversation{}, fmt.Errorf("%w: space %s", ErrNotFound, spaceID)
		}
		if orgID == "" {
			orgID = resolvedOrg
		}
		spaceSlug = resolvedSlug
	case spaceSlug != "":
		var resolvedID, resolvedOrg string
		var qErr error
		if orgID != "" {
			qErr = tx.QueryRow(ctx, `
				SELECT id::text, org_id::text FROM spaces WHERE slug = $1 AND org_id = $2::uuid LIMIT 1
			`, spaceSlug, orgID).Scan(&resolvedID, &resolvedOrg)
		} else {
			qErr = tx.QueryRow(ctx, `
				SELECT id::text, org_id::text FROM spaces WHERE slug = $1 LIMIT 1
			`, spaceSlug).Scan(&resolvedID, &resolvedOrg)
		}
		if errors.Is(qErr, pgx.ErrNoRows) {
			return Conversation{}, fmt.Errorf("%w: space slug %s", ErrNotFound, spaceSlug)
		}
		if qErr != nil {
			return Conversation{}, mapPGError(qErr)
		}
		spaceID = resolvedID
		if orgID == "" {
			orgID = resolvedOrg
		}
	default:
		return Conversation{}, fmt.Errorf("%w: space_id or space_slug is required", ErrInvalid)
	}

	// Fast path: reuse existing conversation for the same (space_id, source_driver, external_thread_key).
	existing, selErr := scanConversation(tx.QueryRow(ctx, `
		SELECT `+convReturningColumns+`
		FROM conversations
		WHERE space_id = $1::uuid AND source_driver = $2 AND external_thread_key = $3
		LIMIT 1
	`, spaceID, sourceDriver, extKey))
	if selErr == nil {
		existing.SpaceSlug = spaceSlug
		if err := tx.Commit(ctx); err != nil {
			return Conversation{}, fmt.Errorf("commit ensure conversation: %w", err)
		}
		return existing, nil
	}
	if !errors.Is(selErr, pgx.ErrNoRows) {
		return Conversation{}, mapPGError(selErr)
	}

	slug := strings.TrimSpace(in.Slug)
	if slug == "" {
		slug = "conv-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
	}

	conv, err := scanConversation(tx.QueryRow(ctx, `
		INSERT INTO conversations (
			org_id, space_id, project_id, origin, source_driver, channel_id,
			external_thread_key, contact_key, slug, title, kind, mode,
			visibility, status, owner_id, pinned, policy
		)
		VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid,
			$7, $8, $9, $10, $11, $12,
			$13, $14, $15::uuid, $16, $17::jsonb
		)
		ON CONFLICT (space_id, source_driver, external_thread_key)
		WHERE external_thread_key IS NOT NULL
		DO UPDATE SET updated_at = NOW()
		RETURNING `+convReturningColumns,
		orgID,
		spaceID,
		nullableString(in.ProjectID),
		origin,
		sourceDriver,
		nullableString(in.ChannelID),
		extKey,
		nullableString(in.ContactKey),
		slug,
		title,
		kind,
		mode,
		visibility,
		status,
		nullableString(in.OwnerID),
		in.Pinned,
		string(policy),
	))
	if err != nil {
		return Conversation{}, mapPGError(err)
	}
	conv.SpaceSlug = spaceSlug

	if !in.SkipDefaultAgent {
		agentID := defaultIfEmpty(strings.TrimSpace(in.AgentID), DefaultInternalAgentID)
		agentName := defaultIfEmpty(strings.TrimSpace(in.AgentDisplayName), DefaultInternalAgentName)
		if _, err := tx.Exec(ctx, `
			INSERT INTO conversation_participants (
				conversation_id, subject_type, subject_id, role, status, display_name, meta
			)
			VALUES ($1::uuid, $2, $3::uuid, $4, $5, $6, '{"engine":"pi","builtin":true}'::jsonb)
			ON CONFLICT (conversation_id, subject_type, subject_id) DO NOTHING
		`, conv.ID, SubjectAgent, agentID, ParticipantRoleMember, ParticipantStatusActive, agentName); err != nil {
			return Conversation{}, mapPGError(err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return Conversation{}, fmt.Errorf("commit ensure conversation: %w", err)
	}
	return conv, nil
}

// ListConversations queries conversations filtered by space_id/kind/origin/owner_id/group_id/visibility
// with optional Fail-Closed private membership ACL and per-viewer unread/role/member_count metadata,
// ordered by pinned DESC, COALESCE(last_message_at, created_at) DESC.
// Always returns a non-nil slice (JSON `[]` when empty).
func (s *PGStore) ListConversations(ctx context.Context, filter ListConversationsFilter) ([]Conversation, error) {

	limit := filter.Limit
	if limit <= 0 {
		limit = 50
	} else if limit > 200 {
		limit = 200
	}
	offset := filter.Offset
	if offset < 0 {
		offset = 0
	}

	viewerID := strings.TrimSpace(filter.ViewerUserID)
	hasViewer := false
	if viewerID != "" {
		if _, err := uuid.Parse(viewerID); err == nil {
			hasViewer = true
		} else {
			viewerID = ""
		}
	}

	var conds []string
	var args []any
	viewerArgIdx := 0
	if hasViewer {
		args = append(args, viewerID)
		viewerArgIdx = len(args)
	}
	addCond := func(sqlFrag string, val any) {
		args = append(args, val)
		conds = append(conds, fmt.Sprintf(sqlFrag, len(args)))
	}

	if v := strings.TrimSpace(filter.OrgID); v != "" {
		addCond("c.org_id = $%d::uuid", v)
	}
	if v := strings.TrimSpace(filter.SpaceID); v != "" {
		addCond("c.space_id = $%d::uuid", v)
	}
	if v := strings.TrimSpace(filter.SpaceSlug); v != "" {
		addCond("sp.slug = $%d", v)
	}
	if len(filter.AllowedSpaceIDs) > 0 {
		validSpaces := make([]string, 0, len(filter.AllowedSpaceIDs))
		for _, sid := range filter.AllowedSpaceIDs {
			sid = strings.TrimSpace(sid)
			if _, err := uuid.Parse(sid); err == nil {
				validSpaces = append(validSpaces, sid)
			}
		}
		if len(validSpaces) == 0 {
			return make([]Conversation, 0), nil
		}
		addCond("c.space_id = ANY($%d::uuid[])", validSpaces)
	}
	if v := strings.TrimSpace(filter.ProjectID); v != "" {
		if _, err := uuid.Parse(v); err != nil {
			return nil, fmt.Errorf("%w: invalid project_id", ErrInvalid)
		}
		addCond("c.project_id = $%d::uuid", v)
	}
	if v := strings.TrimSpace(filter.GroupID); v != "" {
		if _, err := uuid.Parse(v); err != nil {
			return nil, fmt.Errorf("%w: invalid group_id", ErrInvalid)
		}
		addCond("c.group_id = $%d::uuid", v)
	}
	if v := strings.TrimSpace(filter.Kind); v != "" {
		addCond("c.kind = $%d", v)
	}
	if v := strings.TrimSpace(filter.Origin); v != "" {
		addCond("c.origin = $%d", v)
	}
	if v := strings.TrimSpace(filter.Visibility); v != "" {
		if !isValidVisibility(v) {
			return nil, fmt.Errorf("%w: invalid visibility %q", ErrInvalid, v)
		}
		addCond("c.visibility = $%d", v)
	}
	if v := strings.TrimSpace(filter.OwnerID); v != "" {
		addCond("c.owner_id = $%d::uuid", v)
	}
	if v := strings.TrimSpace(filter.Status); v != "" {
		addCond("c.status = $%d", v)
	}

	if filter.EnforcePrivateACL {
		if !hasViewer {
			conds = append(conds, "c.visibility <> 'private'")
		} else {
			conds = append(conds, fmt.Sprintf(`(
				c.visibility <> 'private'
				OR cp_me.id IS NOT NULL
				OR (
					c.kind = 'dm'
					AND c.owner_id = $%d::uuid
					AND NOT EXISTS (
						SELECT 1 FROM conversation_participants cp_left
						WHERE cp_left.conversation_id = c.id
						  AND cp_left.subject_type = 'user'
						  AND cp_left.subject_id = $%d::uuid
						  AND cp_left.status = 'left'
					)
				)
			)`, viewerArgIdx, viewerArgIdx))
		}
	}

	var query string
	if hasViewer {
		query = fmt.Sprintf(`
			SELECT
				%s,
				COALESCE((
					SELECT COUNT(*)::bigint
					FROM conversation_messages m_u
					WHERE m_u.conversation_id = c.id
					  AND m_u.seq > COALESCE(cp_me.last_read_seq, 0)
					  AND m_u.deleted_at IS NULL
					  AND (m_u.parent_message_id IS NULL OR m_u.broadcast_to_channel = true)
					  AND (cp_me.id IS NULL OR m_u.sender_participant_id IS DISTINCT FROM cp_me.id)
				), 0) AS unread_count,
				COALESCE((
					SELECT COUNT(*)::bigint
					FROM conversation_messages m_m
					WHERE m_m.conversation_id = c.id
					  AND m_m.seq > COALESCE(cp_me.last_read_seq, 0)
					  AND m_m.deleted_at IS NULL
					  AND (m_m.parent_message_id IS NULL OR m_m.broadcast_to_channel = true)
					  AND (cp_me.id IS NULL OR m_m.sender_participant_id IS DISTINCT FROM cp_me.id)
					  AND m_m.mentions && CASE WHEN cp_me.id IS NOT NULL THEN ARRAY[$%d::uuid, cp_me.id] ELSE ARRAY[$%d::uuid] END
				), 0) AS unread_mentions_count,
				COALESCE(cp_me.role, '') AS my_role,
				COALESCE(cp_me.notification_level, '') AS notification_level,
				COALESCE((
					SELECT COUNT(*)::int
					FROM conversation_participants cp_cnt
					WHERE cp_cnt.conversation_id = c.id
					  AND cp_cnt.status <> 'left'
				), 0) AS member_count
			FROM conversations c
			JOIN spaces sp ON sp.id = c.space_id
			LEFT JOIN conversation_participants cp_me
				ON cp_me.conversation_id = c.id
				AND cp_me.subject_type = 'user'
				AND cp_me.subject_id = $%d::uuid
				AND cp_me.status <> 'left'
		`, convSelectColumnsWithSpaceSlug, viewerArgIdx, viewerArgIdx, viewerArgIdx)
	} else {
		query = fmt.Sprintf(`
			SELECT
				%s,
				0::bigint AS unread_count,
				0::bigint AS unread_mentions_count,
				'' AS my_role,
				'' AS notification_level,
				COALESCE((
					SELECT COUNT(*)::int
					FROM conversation_participants cp_cnt
					WHERE cp_cnt.conversation_id = c.id
					  AND cp_cnt.status <> 'left'
				), 0) AS member_count
			FROM conversations c
			JOIN spaces sp ON sp.id = c.space_id
		`, convSelectColumnsWithSpaceSlug)
	}

	if len(conds) > 0 {
		query += " WHERE " + strings.Join(conds, " AND ")
	}
	args = append(args, limit, offset)
	query += fmt.Sprintf(`
		ORDER BY c.pinned DESC, COALESCE(c.last_message_at, c.created_at) DESC, c.id DESC
		LIMIT $%d OFFSET $%d
	`, len(args)-1, len(args))

	rows, err := s.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]Conversation, 0)
	for rows.Next() {
		c, err := scanConversationWithViewerMeta(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// GetConversation retrieves a single conversation by UUID.
func (s *PGStore) GetConversation(ctx context.Context, id string) (Conversation, error) {
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return Conversation{}, fmt.Errorf("%w: invalid conversation id", ErrInvalid)
	}

	c, err := scanConversationWithSpaceSlug(s.pool.QueryRow(ctx, `
		SELECT `+convSelectColumnsWithSpaceSlug+`
		FROM conversations c
		JOIN spaces sp ON sp.id = c.space_id
		WHERE c.id = $1::uuid
		LIMIT 1
	`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return Conversation{}, ErrNotFound
	}
	if err != nil {
		return Conversation{}, mapPGError(err)
	}
	return c, nil
}

// UpdateConversationTitle renames a conversation and returns the updated record.
func (s *PGStore) UpdateConversationTitle(ctx context.Context, id, title string) (Conversation, error) {
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return Conversation{}, fmt.Errorf("%w: invalid conversation id", ErrInvalid)
	}
	title = strings.TrimSpace(title)
	if title == "" {
		return Conversation{}, fmt.Errorf("%w: title is required", ErrInvalid)
	}

	c, err := scanConversationWithSpaceSlug(s.pool.QueryRow(ctx, `
		UPDATE conversations c
		SET title = $2, updated_at = now()
		FROM spaces sp
		WHERE c.id = $1::uuid AND sp.id = c.space_id
		RETURNING `+convSelectColumnsWithSpaceSlug, id, title))
	if errors.Is(err, pgx.ErrNoRows) {
		return Conversation{}, ErrNotFound
	}
	if err != nil {
		return Conversation{}, mapPGError(err)
	}
	return c, nil
}

// UpdateConversationSummary updates conversations.summary_text for context-pack session digests.
func (s *PGStore) UpdateConversationSummary(ctx context.Context, id, summaryText string) error {
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return fmt.Errorf("%w: invalid conversation id", ErrInvalid)
	}
	tag, err := s.pool.Exec(ctx, `
		UPDATE conversations
		SET summary_text = $2, updated_at = now()
		WHERE id = $1::uuid
	`, id, strings.TrimSpace(summaryText))
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// UpdateConversation partially updates conversation metadata, channel fields, and/or policy JSON.
func (s *PGStore) UpdateConversation(ctx context.Context, id string, in UpdateConversationInput) (Conversation, error) {
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return Conversation{}, fmt.Errorf("%w: invalid conversation id", ErrInvalid)
	}
	cur, err := s.GetConversation(ctx, id)
	if err != nil {
		return Conversation{}, err
	}

	title := cur.Title
	if in.Title != nil {
		trimmed := strings.TrimSpace(*in.Title)
		if trimmed == "" {
			return Conversation{}, fmt.Errorf("%w: title cannot be empty", ErrInvalid)
		}
		title = trimmed
	}
	pinned := cur.Pinned
	if in.Pinned != nil {
		pinned = *in.Pinned
	}
	groupID := cur.GroupID
	if in.GroupID != nil {
		trimmed := strings.TrimSpace(*in.GroupID)
		if trimmed != "" {
			if _, err := uuid.Parse(trimmed); err != nil {
				return Conversation{}, fmt.Errorf("%w: invalid group_id", ErrInvalid)
			}
			var exists int
			gErr := s.pool.QueryRow(ctx, `
				SELECT 1 FROM conversation_groups
				WHERE id = $1::uuid AND org_id = $2::uuid AND space_id = $3::uuid
			`, trimmed, cur.OrgID, cur.SpaceID).Scan(&exists)
			if errors.Is(gErr, pgx.ErrNoRows) {
				return Conversation{}, fmt.Errorf("%w: channel group %s not found in space", ErrNotFound, trimmed)
			}
			if gErr != nil {
				return Conversation{}, mapPGError(gErr)
			}
		}
		groupID = trimmed
	}
	topic := cur.Topic
	if in.Topic != nil {
		topic = strings.TrimSpace(*in.Topic)
	}
	descriptionMD := cur.DescriptionMD
	if in.DescriptionMD != nil {
		descriptionMD = *in.DescriptionMD
	}
	icon := cur.Icon
	if in.Icon != nil {
		icon = strings.TrimSpace(*in.Icon)
	}
	postingPolicy := defaultIfEmpty(cur.PostingPolicy, PostingPolicyEveryone)
	if in.PostingPolicy != nil {
		pp := strings.TrimSpace(*in.PostingPolicy)
		if !isValidPostingPolicy(pp) {
			return Conversation{}, fmt.Errorf("%w: invalid posting_policy %q", ErrInvalid, pp)
		}
		postingPolicy = pp
	}
	status := cur.Status
	archivedAt := cur.ArchivedAt
	if in.Status != nil {
		st := strings.TrimSpace(*in.Status)
		if !isValidStatus(st) {
			return Conversation{}, fmt.Errorf("%w: invalid status %q", ErrInvalid, st)
		}
		status = st
		if status == StatusArchived {
			if archivedAt == nil {
				now := time.Now().UTC()
				archivedAt = &now
			}
		} else {
			archivedAt = nil
		}
	}

	policy := cur.Policy
	if len(in.Policy) > 0 && strings.TrimSpace(string(in.Policy)) != "null" {
		if !json.Valid(in.Policy) {
			return Conversation{}, fmt.Errorf("%w: policy must be valid JSON", ErrInvalid)
		}
		// Merge top-level JSON keys onto existing policy so partial updates preserve defaults.
		merged := make(map[string]any)
		if len(cur.Policy) > 0 {
			_ = json.Unmarshal(cur.Policy, &merged)
		}
		var patch map[string]any
		if err := json.Unmarshal(in.Policy, &patch); err != nil {
			return Conversation{}, fmt.Errorf("%w: policy must be a JSON object", ErrInvalid)
		}
		for k, v := range patch {
			merged[k] = v
		}
		policy = FormatJSON(merged)
	}
	if len(policy) == 0 {
		policy = json.RawMessage(DefaultConversationPolicyJSON)
	}

	c, err := scanConversationWithSpaceSlug(s.pool.QueryRow(ctx, `
		UPDATE conversations c
		SET title = $2,
		    pinned = $3,
		    policy = $4::jsonb,
		    group_id = $5::uuid,
		    topic = $6,
		    description_md = $7,
		    icon = $8,
		    posting_policy = $9,
		    status = $10,
		    archived_at = $11,
		    updated_at = now()
		FROM spaces sp
		WHERE c.id = $1::uuid AND sp.id = c.space_id
		RETURNING `+convSelectColumnsWithSpaceSlug,
		id, title, pinned, string(policy),
		nullableString(groupID), topic, descriptionMD, icon, postingPolicy, status, archivedAt,
	))
	if errors.Is(err, pgx.ErrNoRows) {
		return Conversation{}, ErrNotFound
	}
	if err != nil {
		return Conversation{}, mapPGError(err)
	}
	return c, nil
}

// UpdateConversationMemory updates conversations.memory_md and increments memory_version.
func (s *PGStore) UpdateConversationMemory(ctx context.Context, id, memoryMD string) (Conversation, error) {
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return Conversation{}, fmt.Errorf("%w: invalid conversation id", ErrInvalid)
	}
	c, err := scanConversationWithSpaceSlug(s.pool.QueryRow(ctx, `
		UPDATE conversations c
		SET memory_md = $2, memory_version = c.memory_version + 1, updated_at = now()
		FROM spaces sp
		WHERE c.id = $1::uuid AND sp.id = c.space_id
		RETURNING `+convSelectColumnsWithSpaceSlug, id, memoryMD))
	if errors.Is(err, pgx.ErrNoRows) {
		return Conversation{}, ErrNotFound
	}
	if err != nil {
		return Conversation{}, mapPGError(err)
	}
	return c, nil
}

// UpdateRunContextManifest persists the resolved runtime ContextManifest JSON onto agent_runs.
func (s *PGStore) UpdateRunContextManifest(ctx context.Context, runID string, manifest json.RawMessage) error {
	if len(manifest) == 0 || !json.Valid(manifest) {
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

// DeleteConversation permanently removes a conversation and its cascaded child records.
func (s *PGStore) DeleteConversation(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return fmt.Errorf("%w: invalid conversation id", ErrInvalid)
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM conversations WHERE id = $1::uuid`, id)
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// ListParticipants returns all participants registered in a conversation.
func (s *PGStore) ListParticipants(ctx context.Context, convID string) ([]Participant, error) {
	if _, err := uuid.Parse(strings.TrimSpace(convID)); err != nil {
		return nil, fmt.Errorf("%w: invalid conversation id", ErrInvalid)
	}

	rows, err := s.pool.Query(ctx, `
		SELECT `+participantSelectColumns+`
		FROM conversation_participants
		WHERE conversation_id = $1::uuid
		ORDER BY joined_at ASC, id ASC
	`, convID)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]Participant, 0)
	for rows.Next() {
		p, err := scanParticipant(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// AppendMessage atomically allocates the next monotonic seq for the conversation
// (via FOR UPDATE + UPDATE conversations SET last_seq = last_seq + 1), inserts an
// append-only row into conversation_messages with dual-track CJK/English FTS search_tokens,
// and deduplicates idempotently on external_message_id when supplied.
func (s *PGStore) AppendMessage(ctx context.Context, in AppendMessageInput) (Message, error) {
	convID := strings.TrimSpace(in.ConversationID)
	if _, err := uuid.Parse(convID); err != nil {
		return Message{}, fmt.Errorf("%w: invalid conversation_id", ErrInvalid)
	}

	senderType := strings.TrimSpace(in.SenderType)
	if !isValidSenderType(senderType) {
		return Message{}, fmt.Errorf("%w: invalid sender_type %q", ErrInvalid, senderType)
	}
	direction := defaultIfEmpty(strings.TrimSpace(in.Direction), DirectionInternal)
	if !isValidDirection(direction) {
		return Message{}, fmt.Errorf("%w: invalid direction %q", ErrInvalid, direction)
	}
	msgKind := defaultIfEmpty(strings.TrimSpace(in.MessageKind), MessageKindText)
	if !isValidMessageKind(msgKind) {
		return Message{}, fmt.Errorf("%w: invalid message_kind %q", ErrInvalid, msgKind)
	}
	status := defaultIfEmpty(strings.TrimSpace(in.Status), MessageStatusComplete)
	if !isValidMessageStatus(status) {
		return Message{}, fmt.Errorf("%w: invalid message status %q", ErrInvalid, status)
	}

	refs := normalizeJSON(in.Refs, `[]`)
	citations := normalizeJSON(in.Citations, `[]`)
	reactions := normalizeJSON(in.Reactions, `{}`)
	toolMeta := normalizeJSON(in.ToolMeta, `{}`)
	tokenUsage := normalizeJSON(in.TokenUsage, `{}`)
	for name, raw := range map[string]json.RawMessage{
		"refs":        refs,
		"citations":   citations,
		"reactions":   reactions,
		"tool_meta":   toolMeta,
		"token_usage": tokenUsage,
	} {
		if !json.Valid(raw) {
			return Message{}, fmt.Errorf("%w: %s must be valid JSON", ErrInvalid, name)
		}
	}
	var contentJSON any
	if len(in.ContentJSON) > 0 {
		if !json.Valid(in.ContentJSON) {
			return Message{}, fmt.Errorf("%w: content_json must be valid JSON", ErrInvalid)
		}
		contentJSON = string(in.ContentJSON)
	}

	mentions := in.Mentions
	if mentions == nil {
		mentions = []string{}
	}

	sentAt := time.Now().UTC()
	if in.SentAt != nil && !in.SentAt.IsZero() {
		sentAt = in.SentAt.UTC()
	}
	var completedAt *time.Time
	if status == MessageStatusComplete {
		t := sentAt
		completedAt = &t
	}

	// Dual-track CJK 2-gram + English/identifier FTS tokenization.
	ftsParts := db.SplitSearchQuery(in.ContentMD)
	extMsgID := strings.TrimSpace(in.ExternalMessageID)

	// Fast path (no external_message_id dedupe): execute atomic seq bump + message insert in a
	// single CTE SQL round-trip (1 RTT instead of 5-RTT BEGIN/SELECT/UPDATE/INSERT/COMMIT).
	if extMsgID == "" {
		msg, err := scanMessage(s.pool.QueryRow(ctx, appendMessageCTESQL(),
			convID,
			nullableString(extMsgID),
			nullableString(in.ExternalParentID),
			direction,
			sentAt,
			nullableString(in.SenderParticipantID),
			senderType,
			msgKind,
			in.ContentMD,
			contentJSON,
			mentions,
			string(refs),
			string(citations),
			string(reactions),
			string(toolMeta),
			nullableString(in.RunID),
			status,
			string(tokenUsage),
			nullableString(in.Error),
			in.Pinned,
			in.ParentMessageID,
			ftsParts.SimpleTerms,
			ftsParts.EnglishTerms,
			completedAt,
		))
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return Message{}, ErrNotFound
			}
			return Message{}, mapPGError(err)
		}
		return msg, nil
	}

	// Idempotent external channel message path: serialize on conversations row to deduplicate
	// external_message_id without wasting sequence numbers, then run the single CTE insert.
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Message{}, fmt.Errorf("begin append message tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var currentSeq int64
	if err := tx.QueryRow(ctx, `
		SELECT last_seq FROM conversations WHERE id = $1::uuid FOR UPDATE
	`, convID).Scan(&currentSeq); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Message{}, ErrNotFound
		}
		return Message{}, mapPGError(err)
	}

	existing, err := scanMessage(tx.QueryRow(ctx, `
		SELECT `+messageSelectColumns+`
		FROM conversation_messages
		WHERE conversation_id = $1::uuid AND external_message_id = $2
		LIMIT 1
	`, convID, extMsgID))
	if err == nil {
		existing.Deduplicated = true
		if err := tx.Commit(ctx); err != nil {
			return Message{}, err
		}
		return existing, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return Message{}, mapPGError(err)
	}

	msg, err := scanMessage(tx.QueryRow(ctx, appendMessageCTESQL(),
		convID,
		nullableString(extMsgID),
		nullableString(in.ExternalParentID),
		direction,
		sentAt,
		nullableString(in.SenderParticipantID),
		senderType,
		msgKind,
		in.ContentMD,
		contentJSON,
		mentions,
		string(refs),
		string(citations),
		string(reactions),
		string(toolMeta),
		nullableString(in.RunID),
		status,
		string(tokenUsage),
		nullableString(in.Error),
		in.Pinned,
		in.ParentMessageID,
		ftsParts.SimpleTerms,
		ftsParts.EnglishTerms,
		completedAt,
	))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Message{}, ErrNotFound
		}
		return Message{}, mapPGError(err)
	}

	if err := tx.Commit(ctx); err != nil {
		return Message{}, fmt.Errorf("commit append message: %w", err)
	}
	return msg, nil
}

func appendMessageCTESQL() string {
	return `
		WITH upd AS (
			UPDATE conversations
			SET last_seq = last_seq + 1,
			    last_message_at = now(),
			    updated_at = now()
			WHERE id = $1::uuid
			RETURNING last_seq
		)
		INSERT INTO conversation_messages (
			conversation_id, seq, external_message_id, external_parent_id,
			direction, sent_at, sender_participant_id, sender_type, message_kind,
			content_md, content_json, mentions, refs, citations, reactions,
			tool_meta, run_id, status, token_usage, error, pinned,
			parent_message_id, search_tokens, completed_at
		)
		SELECT
			$1::uuid, upd.last_seq, $2, $3,
			$4, $5, $6::uuid, $7, $8,
			$9, $10::jsonb, $11::uuid[], $12::jsonb, $13::jsonb, $14::jsonb,
			$15::jsonb, $16::uuid, $17, $18::jsonb, $19, $20,
			$21,
			to_tsvector('simple', $22) || to_tsvector('english', $23),
			$24
		FROM upd
		RETURNING ` + messageSelectColumns
}

func buildListMessagesSQL(afterSeq int64) string {
	if afterSeq > 0 {
		return `
			SELECT ` + messageSelectColumns + `
			FROM conversation_messages
			WHERE conversation_id = $1::uuid
			  AND seq > $2
			  AND deleted_at IS NULL
			ORDER BY seq ASC
			LIMIT $3
		`
	}
	return `
		SELECT ` + messageSelectColumns + `
		FROM (
			SELECT *
			FROM conversation_messages
			WHERE conversation_id = $1::uuid
			  AND deleted_at IS NULL
			ORDER BY seq DESC
			LIMIT $2
		) AS recent
		ORDER BY seq ASC
	`
}

// ListRecentMessages fetches the latest limit non-deleted messages for convID in chronological (seq ASC) order.
func (s *PGStore) ListRecentMessages(ctx context.Context, convID string, limit int) ([]Message, error) {
	return s.ListMessages(ctx, convID, 0, limit)
}

// ListMessages fetches conversation messages ordered by seq ASC:
//   - When afterSeq > 0: returns incremental forward messages with seq > afterSeq (ORDER BY seq ASC LIMIT limit).
//   - When afterSeq <= 0: returns the latest limit messages (ORDER BY seq DESC LIMIT limit, re-ordered seq ASC)
//     so long conversations (>80 messages) always receive the newest turns instead of truncating at the oldest.
//
// Always returns a non-nil slice (JSON `[]` when empty).
func (s *PGStore) ListMessages(ctx context.Context, convID string, afterSeq int64, limit int) ([]Message, error) {
	if _, err := uuid.Parse(strings.TrimSpace(convID)); err != nil {
		return nil, fmt.Errorf("%w: invalid conversation id", ErrInvalid)
	}
	if limit <= 0 {
		limit = 100
	} else if limit > 500 {
		limit = 500
	}

	var (
		rows pgx.Rows
		err  error
	)
	if afterSeq > 0 {
		rows, err = s.pool.Query(ctx, buildListMessagesSQL(afterSeq), convID, afterSeq, limit)
	} else {
		rows, err = s.pool.Query(ctx, buildListMessagesSQL(0), convID, limit)
	}
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]Message, 0)
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// SearchMessages executes dual-track CJK/English FTS over conversation_messages.search_tokens.
func (s *PGStore) SearchMessages(ctx context.Context, convID, query string, limit int) ([]Message, error) {
	if _, err := uuid.Parse(strings.TrimSpace(convID)); err != nil {
		return nil, fmt.Errorf("%w: invalid conversation id", ErrInvalid)
	}
	parts := db.SplitSearchQuery(query)
	if parts.IsEmpty() {
		return make([]Message, 0), nil
	}
	if limit <= 0 {
		limit = 20
	} else if limit > 100 {
		limit = 100
	}

	rows, err := s.pool.Query(ctx, `
		WITH lex_q AS (
			SELECT COALESCE(
				NULLIF(plainto_tsquery('simple', $2), ''::tsquery) || NULLIF(plainto_tsquery('english', $3), ''::tsquery),
				NULLIF(plainto_tsquery('simple', $2), ''::tsquery),
				NULLIF(plainto_tsquery('english', $3), ''::tsquery)
			) AS q
		)
		SELECT `+messageSelectColumnsWithAlias("m")+`
		FROM conversation_messages m, lex_q
		WHERE m.conversation_id = $1::uuid
		  AND m.deleted_at IS NULL
		  AND lex_q.q IS NOT NULL
		  AND m.search_tokens @@ lex_q.q
		ORDER BY ts_rank_cd(m.search_tokens, lex_q.q) DESC, m.seq DESC
		LIMIT $4
	`, convID, parts.SimpleTerms, parts.EnglishTerms, limit)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]Message, 0)
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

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
