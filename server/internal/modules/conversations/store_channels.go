package conversations

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

var (
	_ ChannelGroupStore = (*PGStore)(nil)
	_ ParticipantStore  = (*PGStore)(nil)
	_ ReadCursorStore   = (*PGStore)(nil)

	reChannelGroupSlug = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
)

const groupSelectColumns = `
	id::text, org_id::text, space_id::text, slug, name,
	sort_order, collapsed_default, created_at, updated_at
`

func scanConversationGroup(row rowScanner) (ConversationGroup, error) {
	var g ConversationGroup
	if err := row.Scan(
		&g.ID, &g.OrgID, &g.SpaceID, &g.Slug, &g.Name,
		&g.SortOrder, &g.CollapsedDefault, &g.CreatedAt, &g.UpdatedAt,
	); err != nil {
		return ConversationGroup{}, err
	}
	return g, nil
}

func sanitizeGroupSlug(rawSlug, fallbackName string) string {
	s := strings.ToLower(strings.TrimSpace(rawSlug))
	if s == "" {
		var b strings.Builder
		lastDash := false
		for _, r := range strings.ToLower(strings.TrimSpace(fallbackName)) {
			if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
				b.WriteRune(r)
				lastDash = false
			} else if !lastDash && b.Len() > 0 {
				b.WriteByte('-')
				lastDash = true
			}
		}
		s = strings.Trim(b.String(), "-")
		if s == "" {
			s = "grp-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8]
		}
		if len(s) > 64 {
			s = s[:64]
		}
	}
	return s
}

// CreateConversationGroup creates a space-scoped sidebar channel group.
func (s *PGStore) CreateConversationGroup(ctx context.Context, in CreateConversationGroupInput) (ConversationGroup, error) {
	orgID := strings.TrimSpace(in.OrgID)
	spaceID := strings.TrimSpace(in.SpaceID)
	name := strings.TrimSpace(in.Name)
	if _, err := uuid.Parse(orgID); err != nil {
		return ConversationGroup{}, fmt.Errorf("%w: valid org_id is required", ErrInvalid)
	}
	if _, err := uuid.Parse(spaceID); err != nil {
		return ConversationGroup{}, fmt.Errorf("%w: valid space_id is required", ErrInvalid)
	}
	if name == "" {
		return ConversationGroup{}, fmt.Errorf("%w: name is required", ErrInvalid)
	}
	slug := sanitizeGroupSlug(in.Slug, name)
	if !reChannelGroupSlug.MatchString(slug) {
		return ConversationGroup{}, fmt.Errorf("%w: invalid group slug %q", ErrInvalid, slug)
	}

	g, err := scanConversationGroup(s.pool.QueryRow(ctx, `
		INSERT INTO conversation_groups (
			org_id, space_id, slug, name, sort_order, collapsed_default
		)
		VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)
		RETURNING `+groupSelectColumns,
		orgID, spaceID, slug, name, in.SortOrder, in.CollapsedDefault,
	))
	if err != nil {
		return ConversationGroup{}, mapPGError(err)
	}
	return g, nil
}

// ListConversationGroups returns all sidebar channel groups for a space ordered by sort_order ASC.
func (s *PGStore) ListConversationGroups(ctx context.Context, orgID, spaceID string) ([]ConversationGroup, error) {
	orgID = strings.TrimSpace(orgID)
	spaceID = strings.TrimSpace(spaceID)
	if _, err := uuid.Parse(spaceID); err != nil {
		return nil, fmt.Errorf("%w: valid space_id is required", ErrInvalid)
	}

	var (
		rows pgx.Rows
		err  error
	)
	if orgID != "" {
		if _, parseErr := uuid.Parse(orgID); parseErr != nil {
			return nil, fmt.Errorf("%w: invalid org_id", ErrInvalid)
		}
		rows, err = s.pool.Query(ctx, `
			SELECT `+groupSelectColumns+`
			FROM conversation_groups
			WHERE org_id = $1::uuid AND space_id = $2::uuid
			ORDER BY sort_order ASC, created_at ASC, id ASC
		`, orgID, spaceID)
	} else {
		rows, err = s.pool.Query(ctx, `
			SELECT `+groupSelectColumns+`
			FROM conversation_groups
			WHERE space_id = $1::uuid
			ORDER BY sort_order ASC, created_at ASC, id ASC
		`, spaceID)
	}
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]ConversationGroup, 0)
	for rows.Next() {
		g, scanErr := scanConversationGroup(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

// GetConversationGroup fetches a single sidebar channel group by UUID.
func (s *PGStore) GetConversationGroup(ctx context.Context, id string) (ConversationGroup, error) {
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return ConversationGroup{}, fmt.Errorf("%w: invalid group_id", ErrInvalid)
	}
	g, err := scanConversationGroup(s.pool.QueryRow(ctx, `
		SELECT `+groupSelectColumns+`
		FROM conversation_groups
		WHERE id = $1::uuid
		LIMIT 1
	`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return ConversationGroup{}, ErrNotFound
	}
	if err != nil {
		return ConversationGroup{}, mapPGError(err)
	}
	return g, nil
}

// UpdateConversationGroup partially updates a sidebar channel group.
func (s *PGStore) UpdateConversationGroup(ctx context.Context, id string, in UpdateConversationGroupInput) (ConversationGroup, error) {
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return ConversationGroup{}, fmt.Errorf("%w: invalid group_id", ErrInvalid)
	}
	cur, err := s.GetConversationGroup(ctx, id)
	if err != nil {
		return ConversationGroup{}, err
	}

	name := cur.Name
	if in.Name != nil {
		trimmed := strings.TrimSpace(*in.Name)
		if trimmed == "" {
			return ConversationGroup{}, fmt.Errorf("%w: name cannot be empty", ErrInvalid)
		}
		name = trimmed
	}
	slug := cur.Slug
	if in.Slug != nil {
		trimmed := strings.ToLower(strings.TrimSpace(*in.Slug))
		if !reChannelGroupSlug.MatchString(trimmed) {
			return ConversationGroup{}, fmt.Errorf("%w: invalid group slug %q", ErrInvalid, trimmed)
		}
		slug = trimmed
	}
	sortOrder := cur.SortOrder
	if in.SortOrder != nil {
		sortOrder = *in.SortOrder
	}
	collapsed := cur.CollapsedDefault
	if in.CollapsedDefault != nil {
		collapsed = *in.CollapsedDefault
	}

	g, err := scanConversationGroup(s.pool.QueryRow(ctx, `
		UPDATE conversation_groups
		SET slug = $2,
		    name = $3,
		    sort_order = $4,
		    collapsed_default = $5,
		    updated_at = now()
		WHERE id = $1::uuid
		RETURNING `+groupSelectColumns,
		id, slug, name, sortOrder, collapsed,
	))
	if errors.Is(err, pgx.ErrNoRows) {
		return ConversationGroup{}, ErrNotFound
	}
	if err != nil {
		return ConversationGroup{}, mapPGError(err)
	}
	return g, nil
}

// DeleteConversationGroup deletes a channel group (channels retain ON DELETE SET NULL).
func (s *PGStore) DeleteConversationGroup(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return fmt.Errorf("%w: invalid group_id", ErrInvalid)
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM conversation_groups WHERE id = $1::uuid`, id)
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// GetParticipantByID fetches a single participant by UUID.
func (s *PGStore) GetParticipantByID(ctx context.Context, id string) (Participant, error) {
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return Participant{}, fmt.Errorf("%w: invalid participant_id", ErrInvalid)
	}
	p, err := scanParticipant(s.pool.QueryRow(ctx, `
		SELECT `+participantSelectColumns+`
		FROM conversation_participants
		WHERE id = $1::uuid
		LIMIT 1
	`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return Participant{}, ErrNotFound
	}
	if err != nil {
		return Participant{}, mapPGError(err)
	}
	return p, nil
}

// GetParticipantBySubject fetches a participant by (conversation_id, subject_type, subject_id).
func (s *PGStore) GetParticipantBySubject(ctx context.Context, convID, subjectType, subjectID string) (Participant, error) {
	convID = strings.TrimSpace(convID)
	subjectType = strings.TrimSpace(subjectType)
	subjectID = strings.TrimSpace(subjectID)
	if _, err := uuid.Parse(convID); err != nil {
		return Participant{}, fmt.Errorf("%w: invalid conversation_id", ErrInvalid)
	}
	if !isValidSubjectType(subjectType) {
		return Participant{}, fmt.Errorf("%w: invalid subject_type %q", ErrInvalid, subjectType)
	}
	if _, err := uuid.Parse(subjectID); err != nil {
		return Participant{}, fmt.Errorf("%w: invalid subject_id", ErrInvalid)
	}
	p, err := scanParticipant(s.pool.QueryRow(ctx, `
		SELECT `+participantSelectColumns+`
		FROM conversation_participants
		WHERE conversation_id = $1::uuid
		  AND subject_type = $2
		  AND subject_id = $3::uuid
		LIMIT 1
	`, convID, subjectType, subjectID))
	if errors.Is(err, pgx.ErrNoRows) {
		return Participant{}, ErrNotFound
	}
	if err != nil {
		return Participant{}, mapPGError(err)
	}
	return p, nil
}

// UpsertParticipant adds or reactivates a participant in conversation_participants.
func (s *PGStore) UpsertParticipant(ctx context.Context, in UpsertParticipantInput) (Participant, error) {
	convID := strings.TrimSpace(in.ConversationID)
	subjectType := strings.TrimSpace(in.SubjectType)
	subjectID := strings.TrimSpace(in.SubjectID)
	if _, err := uuid.Parse(convID); err != nil {
		return Participant{}, fmt.Errorf("%w: invalid conversation_id", ErrInvalid)
	}
	if !isValidSubjectType(subjectType) {
		return Participant{}, fmt.Errorf("%w: invalid subject_type %q", ErrInvalid, subjectType)
	}
	if _, err := uuid.Parse(subjectID); err != nil {
		return Participant{}, fmt.Errorf("%w: invalid subject_id", ErrInvalid)
	}

	role := defaultIfEmpty(strings.TrimSpace(in.Role), ParticipantRoleMember)
	if !isValidParticipantRole(role) {
		return Participant{}, fmt.Errorf("%w: invalid role %q", ErrInvalid, role)
	}
	status := defaultIfEmpty(strings.TrimSpace(in.Status), ParticipantStatusActive)
	if !isValidParticipantStatus(status) {
		return Participant{}, fmt.Errorf("%w: invalid status %q", ErrInvalid, status)
	}
	notif := defaultIfEmpty(strings.TrimSpace(in.NotificationLevel), NotificationLevelAll)
	if !isValidNotificationLevel(notif) {
		return Participant{}, fmt.Errorf("%w: invalid notification_level %q", ErrInvalid, notif)
	}
	meta := normalizeJSON(in.Meta, `{}`)
	if !json.Valid(meta) {
		return Participant{}, fmt.Errorf("%w: meta must be valid JSON", ErrInvalid)
	}

	displayName := strings.TrimSpace(in.DisplayName)
	if displayName == "" && subjectType == SubjectUser {
		_ = s.pool.QueryRow(ctx, `SELECT COALESCE(NULLIF(display_name, ''), username) FROM users WHERE id = $1::uuid`, subjectID).Scan(&displayName)
	}

	roleUpdateExpr := "EXCLUDED.role"
	if in.PreserveElevatedRole {
		roleUpdateExpr = "CASE WHEN conversation_participants.status <> 'left' AND conversation_participants.role IN ('owner', 'moderator') THEN conversation_participants.role ELSE EXCLUDED.role END"
	}

	p, err := scanParticipant(s.pool.QueryRow(ctx, `
		INSERT INTO conversation_participants (
			conversation_id, subject_type, subject_id, role, status,
			external_handle, display_name, avatar_ref, notification_level, meta, left_at
		)
		VALUES (
			$1::uuid, $2, $3::uuid, $4, $5,
			$6, $7, $8, $9, $10::jsonb,
			CASE WHEN $5 = 'left' THEN now() ELSE NULL END
		)
		ON CONFLICT (conversation_id, subject_type, subject_id)
		DO UPDATE SET
			role = `+roleUpdateExpr+`,
			status = EXCLUDED.status,
			external_handle = COALESCE(EXCLUDED.external_handle, conversation_participants.external_handle),
			display_name = COALESCE(EXCLUDED.display_name, conversation_participants.display_name),
			avatar_ref = COALESCE(EXCLUDED.avatar_ref, conversation_participants.avatar_ref),
			notification_level = EXCLUDED.notification_level,
			meta = CASE WHEN EXCLUDED.meta <> '{}'::jsonb THEN EXCLUDED.meta ELSE conversation_participants.meta END,
			left_at = CASE WHEN EXCLUDED.status = 'left' THEN COALESCE(conversation_participants.left_at, now()) ELSE NULL END
		RETURNING `+participantSelectColumns,
		convID, subjectType, subjectID, role, status,
		nullableString(in.ExternalHandle), nullableString(displayName), nullableString(in.AvatarRef),
		notif, string(meta),
	))
	if err != nil {
		return Participant{}, mapPGError(err)
	}
	return p, nil
}

// UpdateParticipant partially updates role, status, and/or notification_level of a participant.
func (s *PGStore) UpdateParticipant(ctx context.Context, id string, in UpdateParticipantInput) (Participant, error) {
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return Participant{}, fmt.Errorf("%w: invalid participant_id", ErrInvalid)
	}
	cur, err := s.GetParticipantByID(ctx, id)
	if err != nil {
		return Participant{}, err
	}

	role := cur.Role
	if in.Role != nil {
		r := strings.TrimSpace(*in.Role)
		if !isValidParticipantRole(r) {
			return Participant{}, fmt.Errorf("%w: invalid role %q", ErrInvalid, r)
		}
		role = r
	}
	status := cur.Status
	if in.Status != nil {
		st := strings.TrimSpace(*in.Status)
		if !isValidParticipantStatus(st) {
			return Participant{}, fmt.Errorf("%w: invalid status %q", ErrInvalid, st)
		}
		status = st
	}
	notif := cur.NotificationLevel
	if in.NotificationLevel != nil {
		nl := strings.TrimSpace(*in.NotificationLevel)
		if !isValidNotificationLevel(nl) {
			return Participant{}, fmt.Errorf("%w: invalid notification_level %q", ErrInvalid, nl)
		}
		notif = nl
	}

	p, err := scanParticipant(s.pool.QueryRow(ctx, `
		UPDATE conversation_participants
		SET role = $2,
		    status = $3,
		    notification_level = $4,
		    left_at = CASE WHEN $3 = 'left' THEN COALESCE(left_at, now()) ELSE NULL END
		WHERE id = $1::uuid
		RETURNING `+participantSelectColumns,
		id, role, status, notif,
	))
	if errors.Is(err, pgx.ErrNoRows) {
		return Participant{}, ErrNotFound
	}
	if err != nil {
		return Participant{}, mapPGError(err)
	}
	return p, nil
}

// RemoveParticipant marks a participant as left (soft removal preserving message history integrity).
func (s *PGStore) RemoveParticipant(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	if _, err := uuid.Parse(id); err != nil {
		return fmt.Errorf("%w: invalid participant_id", ErrInvalid)
	}
	tag, err := s.pool.Exec(ctx, `
		UPDATE conversation_participants
		SET status = 'left', left_at = COALESCE(left_at, now())
		WHERE id = $1::uuid
	`, id)
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// LeaveConversation marks userID as status='left' in convID.
func (s *PGStore) LeaveConversation(ctx context.Context, convID, userID string) error {
	convID = strings.TrimSpace(convID)
	userID = strings.TrimSpace(userID)
	if _, err := uuid.Parse(convID); err != nil {
		return fmt.Errorf("%w: invalid conversation_id", ErrInvalid)
	}
	if _, err := uuid.Parse(userID); err != nil {
		return fmt.Errorf("%w: invalid user_id", ErrInvalid)
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO conversation_participants (
			conversation_id, subject_type, subject_id, role, status, left_at
		)
		VALUES ($1::uuid, 'user', $2::uuid, 'member', 'left', now())
		ON CONFLICT (conversation_id, subject_type, subject_id)
		DO UPDATE SET status = 'left', left_at = COALESCE(conversation_participants.left_at, now())
	`, convID, userID)
	return mapPGError(err)
}

// MarkConversationRead atomically and monotonically advances userID's last_read_seq via GREATEST.
// Safe under high concurrency with out-of-order seq requests: last_read_seq never regresses.
func (s *PGStore) MarkConversationRead(ctx context.Context, convID, userID string, seq int64) (MarkReadResult, error) {
	convID = strings.TrimSpace(convID)
	userID = strings.TrimSpace(userID)
	if _, err := uuid.Parse(convID); err != nil {
		return MarkReadResult{}, fmt.Errorf("%w: invalid conversation_id", ErrInvalid)
	}
	if _, err := uuid.Parse(userID); err != nil {
		return MarkReadResult{}, fmt.Errorf("%w: invalid user_id", ErrInvalid)
	}
	if seq < 0 {
		return MarkReadResult{}, fmt.Errorf("%w: last_read_seq must be >= 0", ErrInvalid)
	}

	res := MarkReadResult{
		ConversationID: convID,
		UserID:         userID,
	}
	err := s.pool.QueryRow(ctx, `
		INSERT INTO conversation_participants (
			conversation_id, subject_type, subject_id, role, status, last_read_seq, last_read_at
		)
		VALUES ($1::uuid, 'user', $2::uuid, 'member', 'active', $3, now())
		ON CONFLICT (conversation_id, subject_type, subject_id)
		DO UPDATE SET
			last_read_seq = GREATEST(conversation_participants.last_read_seq, EXCLUDED.last_read_seq),
			last_read_at = now()
		RETURNING last_read_seq, last_read_at
	`, convID, userID, seq).Scan(&res.LastReadSeq, &res.LastReadAt)
	if err != nil {
		return MarkReadResult{}, mapPGError(err)
	}
	return res, nil
}

// EnrichConversationForViewer populates member_count, my_role, notification_level,
// unread_count, and unread_mentions_count for a single conversation view.
func (s *PGStore) EnrichConversationForViewer(ctx context.Context, conv Conversation, viewerUserID string) (Conversation, error) {
	viewerUserID = strings.TrimSpace(viewerUserID)
	if _, err := uuid.Parse(viewerUserID); err != nil {
		var memberCount int
		if qErr := s.pool.QueryRow(ctx, `
			SELECT COUNT(*)::int
			FROM conversation_participants
			WHERE conversation_id = $1::uuid AND status <> 'left'
		`, conv.ID).Scan(&memberCount); qErr == nil {
			conv.MemberCount = memberCount
		}
		return conv, nil
	}

	err := s.pool.QueryRow(ctx, `
		SELECT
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
				  AND m_m.mentions && CASE WHEN cp_me.id IS NOT NULL THEN ARRAY[$2::uuid, cp_me.id] ELSE ARRAY[$2::uuid] END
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
		LEFT JOIN conversation_participants cp_me
			ON cp_me.conversation_id = c.id
			AND cp_me.subject_type = 'user'
			AND cp_me.subject_id = $2::uuid
			AND cp_me.status <> 'left'
		WHERE c.id = $1::uuid
	`, conv.ID, viewerUserID).Scan(
		&conv.UnreadCount,
		&conv.UnreadMentionsCount,
		&conv.MyRole,
		&conv.NotificationLevel,
		&conv.MemberCount,
	)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return conv, mapPGError(err)
	}
	return conv, nil
}

// GetUnreadSummary aggregates unread message and mention counts across all accessible
// non-archived conversations matching filter.
func (s *PGStore) GetUnreadSummary(ctx context.Context, filter UnreadSummaryFilter) (UnreadSummary, error) {
	viewerID := strings.TrimSpace(filter.ViewerUserID)
	if _, err := uuid.Parse(viewerID); err != nil {
		return UnreadSummary{Items: []ConversationUnreadItem{}}, nil
	}

	args := []any{viewerID}
	var conds []string
	addCond := func(sqlFrag string, val any) {
		args = append(args, val)
		conds = append(conds, fmt.Sprintf(sqlFrag, len(args)))
	}

	if v := strings.TrimSpace(filter.OrgID); v != "" {
		addCond("c.org_id = $%d::uuid", v)
	}
	if v := strings.TrimSpace(filter.SpaceID); v != "" {
		if _, err := uuid.Parse(v); err != nil {
			return UnreadSummary{}, fmt.Errorf("%w: invalid space_id", ErrInvalid)
		}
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
			return UnreadSummary{Items: []ConversationUnreadItem{}}, nil
		}
		addCond("c.space_id = ANY($%d::uuid[])", validSpaces)
	}
	conds = append(conds, "c.status <> 'archived'")

	if filter.EnforcePrivateACL {
		conds = append(conds, `(
			c.visibility <> 'private'
			OR cp_me.id IS NOT NULL
			OR (
				c.kind = 'dm'
				AND c.owner_id = $1::uuid
				AND NOT EXISTS (
					SELECT 1 FROM conversation_participants cp_left
					WHERE cp_left.conversation_id = c.id
					  AND cp_left.subject_type = 'user'
					  AND cp_left.subject_id = $1::uuid
					  AND cp_left.status = 'left'
				)
			)
		)`)
	}

	query := `
		SELECT
			c.id::text,
			c.space_id::text,
			COALESCE(c.project_id::text, ''),
			c.kind,
			c.visibility,
			c.last_seq,
			COALESCE(cp_me.last_read_seq, 0) AS last_read_seq,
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
				  AND m_m.mentions && CASE WHEN cp_me.id IS NOT NULL THEN ARRAY[$1::uuid, cp_me.id] ELSE ARRAY[$1::uuid] END
			), 0) AS unread_mentions_count,
			COALESCE(cp_me.notification_level, 'all') AS notification_level
		FROM conversations c
		JOIN spaces sp ON sp.id = c.space_id
		LEFT JOIN conversation_participants cp_me
			ON cp_me.conversation_id = c.id
			AND cp_me.subject_type = 'user'
			AND cp_me.subject_id = $1::uuid
			AND cp_me.status <> 'left'
		WHERE ` + strings.Join(conds, " AND ") + `
		ORDER BY COALESCE(c.last_message_at, c.created_at) DESC, c.id DESC
		LIMIT 500
	`

	rows, err := s.pool.Query(ctx, query, args...)
	if err != nil {
		return UnreadSummary{}, mapPGError(err)
	}
	defer rows.Close()

	summary := UnreadSummary{
		Items: make([]ConversationUnreadItem, 0),
	}
	for rows.Next() {
		var item ConversationUnreadItem
		if err := rows.Scan(
			&item.ConversationID,
			&item.SpaceID,
			&item.ProjectID,
			&item.Kind,
			&item.Visibility,
			&item.LastSeq,
			&item.LastReadSeq,
			&item.UnreadCount,
			&item.UnreadMentionsCount,
			&item.NotificationLevel,
		); err != nil {
			return UnreadSummary{}, err
		}
		summary.TotalUnread += item.UnreadCount
		summary.TotalUnreadMentions += item.UnreadMentionsCount
		summary.Items = append(summary.Items, item)
	}
	if err := rows.Err(); err != nil {
		return UnreadSummary{}, err
	}
	return summary, nil
}
