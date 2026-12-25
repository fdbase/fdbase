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
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/runtime/agent"
)

// PGStore implements Store backed by PostgreSQL 17.
// All `agent_runs` SQL is delegated exclusively to `internal/runtime/agent.PGRunStore`.
type PGStore struct {
	pool *pgxpool.Pool
	runs *agent.PGRunStore
}

// NewPGStore wraps an initialized PostgreSQL connection pool.
func NewPGStore(pool *pgxpool.Pool) *PGStore {
	return &PGStore{
		pool: pool,
		runs: agent.NewPGRunStore(pool),
	}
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
				COALESCE(unread_stats.unread_count, 0) AS unread_count,
				COALESCE(unread_stats.unread_mentions_count, 0) AS unread_mentions_count,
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
			LEFT JOIN LATERAL (
				SELECT
					COUNT(*)::bigint AS unread_count,
					COUNT(*) FILTER (
						WHERE m_u.mentions && CASE WHEN cp_me.id IS NOT NULL THEN ARRAY[$%d::uuid, cp_me.id] ELSE ARRAY[$%d::uuid] END
					)::bigint AS unread_mentions_count
				FROM conversation_messages m_u
				WHERE c.last_seq > COALESCE(cp_me.last_read_seq, 0)
				  AND m_u.conversation_id = c.id
				  AND m_u.seq > COALESCE(cp_me.last_read_seq, 0)
				  AND m_u.deleted_at IS NULL
				  AND (m_u.parent_message_id IS NULL OR m_u.broadcast_to_channel = true)
				  AND (cp_me.id IS NULL OR m_u.sender_participant_id IS DISTINCT FROM cp_me.id)
			) unread_stats ON TRUE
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
