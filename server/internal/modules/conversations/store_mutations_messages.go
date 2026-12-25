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

	"github.com/fdbase/fdbase/server/internal/platform/db"
)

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
