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

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
)

var _ contracts.ConversationRoomBridge = (*PGRoomBridge)(nil)

// PGRoomBridge implements contracts.ConversationRoomBridge directly over the conversations,
// conversation_participants, and conversation_messages tables owned by internal/modules/conversations.
type PGRoomBridge struct {
	pool *pgxpool.Pool
}

// NewPGRoomBridge constructs a contracts.ConversationRoomBridge backed by pool.
func NewPGRoomBridge(pool *pgxpool.Pool) *PGRoomBridge {
	return &PGRoomBridge{pool: pool}
}

// LookupRoomConversationMeta resolves org_id, space_id, space model_policy, room mode, and policy JSON
// for a conversation UUID. Returns found=false, err=nil when no matching conversation exists.
func (b *PGRoomBridge) LookupRoomConversationMeta(ctx context.Context, convID string) (contracts.RoomConversationMeta, bool, error) {
	if b == nil || b.pool == nil {
		return contracts.RoomConversationMeta{}, false, nil
	}
	convID = strings.TrimSpace(convID)
	if _, err := uuid.Parse(convID); err != nil {
		return contracts.RoomConversationMeta{}, false, fmt.Errorf("%w: invalid conversation_id", contracts.ErrRoomConversationInvalid)
	}
	var meta contracts.RoomConversationMeta
	err := b.pool.QueryRow(ctx, `
		SELECT c.org_id::text, c.space_id::text, sp.model_policy, c.mode, c.policy
		FROM conversations c
		JOIN spaces sp ON sp.id = c.space_id
		WHERE c.id = $1::uuid
	`, convID).Scan(&meta.OrgID, &meta.SpaceID, &meta.SpaceModelPolicy, &meta.Mode, &meta.Policy)
	if errors.Is(err, pgx.ErrNoRows) {
		return contracts.RoomConversationMeta{}, false, nil
	}
	if err != nil {
		return contracts.RoomConversationMeta{}, false, mapRoomBridgePGError(err)
	}
	return meta, true, nil
}

// AppendRoomMessage atomically allocates seq via FOR UPDATE on conversations, upserts an agent
// participant row when needed, and appends an immutable row to conversation_messages.
func (b *PGRoomBridge) AppendRoomMessage(ctx context.Context, in contracts.AppendRoomBridgeMessageInput) (contracts.RoomBridgeMessage, error) {
	if b == nil || b.pool == nil {
		return contracts.RoomBridgeMessage{}, fmt.Errorf("%w: database pool is required", contracts.ErrRoomConversationInvalid)
	}
	convID := strings.TrimSpace(in.ConversationID)
	if _, err := uuid.Parse(convID); err != nil {
		return contracts.RoomBridgeMessage{}, fmt.Errorf("%w: invalid conversation_id", contracts.ErrRoomConversationInvalid)
	}

	senderType := strings.TrimSpace(in.SenderType)
	if senderType == "" {
		senderType = SenderAgent
	}
	msgKind := strings.TrimSpace(in.MessageKind)
	if msgKind == "" {
		msgKind = MessageKindText
	}
	direction := strings.TrimSpace(in.Direction)
	if direction == "" {
		direction = DirectionInternal
	}
	sentAt := time.Now().UTC()
	if in.SentAt != nil && !in.SentAt.IsZero() {
		sentAt = in.SentAt.UTC()
	}
	tokenUsage := in.TokenUsage
	if len(tokenUsage) == 0 || !json.Valid(tokenUsage) {
		tokenUsage = json.RawMessage(`{}`)
	}

	mentionUUIDs := make([]string, 0, len(in.Mentions))
	for _, m := range in.Mentions {
		if _, err := uuid.Parse(strings.TrimSpace(m)); err == nil {
			mentionUUIDs = append(mentionUUIDs, strings.TrimSpace(m))
		}
	}

	fts := db.SplitSearchQuery(in.ContentMD)

	tx, err := b.pool.Begin(ctx)
	if err != nil {
		return contracts.RoomBridgeMessage{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var currentSeq int64
	if err := tx.QueryRow(ctx, `
		SELECT last_seq FROM conversations WHERE id = $1::uuid FOR UPDATE
	`, convID).Scan(&currentSeq); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return contracts.RoomBridgeMessage{}, contracts.ErrRoomConversationNotFound
		}
		return contracts.RoomBridgeMessage{}, mapRoomBridgePGError(err)
	}

	participantID := strings.TrimSpace(in.SenderParticipantID)
	if participantID == "" && senderType == SenderAgent && in.SenderAgentID != "" {
		if _, err := uuid.Parse(in.SenderAgentID); err == nil {
			displayName := strings.TrimSpace(in.SenderDisplayName)
			if displayName == "" {
				displayName = in.SenderSlug
			}
			var pid string
			if err := tx.QueryRow(ctx, `
				INSERT INTO conversation_participants (
					conversation_id, subject_type, subject_id, role, status, external_handle, display_name
				)
				VALUES ($1::uuid, 'agent', $2::uuid, 'member', 'active', $3, $4)
				ON CONFLICT (conversation_id, subject_type, subject_id)
				DO UPDATE SET display_name = COALESCE(NULLIF(EXCLUDED.display_name, ''), conversation_participants.display_name)
				RETURNING id::text
			`, convID, in.SenderAgentID, nullableString(in.SenderSlug), nullableString(displayName)).Scan(&pid); err == nil {
				participantID = pid
			}
		}
	}

	nextSeq := currentSeq + 1
	var msg contracts.RoomBridgeMessage
	err = tx.QueryRow(ctx, `
		INSERT INTO conversation_messages (
			conversation_id, seq, external_message_id, direction, sent_at,
			sender_participant_id, sender_type, message_kind, content_md,
			mentions, run_id, status, token_usage,
			search_tokens, completed_at
		)
		VALUES (
			$1::uuid, $2, $3, $4, $5,
			$6::uuid, $7, $8, $9,
			$10::uuid[], $11::uuid, 'complete', $12::jsonb,
			to_tsvector('simple', $13) || to_tsvector('english', $14), $5
		)
		RETURNING
			id, conversation_id::text, seq, COALESCE(external_message_id, ''),
			direction, COALESCE(sender_participant_id::text, ''), sender_type,
			message_kind, content_md, COALESCE(mentions::text[], '{}'),
			token_usage, COALESCE(run_id::text, ''), sent_at
	`,
		convID, nextSeq, nullableString(in.ExternalMessageID), direction, sentAt,
		nullableString(participantID), senderType, msgKind, in.ContentMD,
		mentionUUIDs, nullableString(in.RunID), string(tokenUsage),
		fts.SimpleTerms, fts.EnglishTerms,
	).Scan(
		&msg.ID, &msg.ConversationID, &msg.Seq, &msg.ExternalMessageID,
		&msg.Direction, &msg.SenderParticipantID, &msg.SenderType,
		&msg.MessageKind, &msg.ContentMD, &msg.Mentions,
		&msg.TokenUsage, &msg.RunID, &msg.SentAt,
	)
	if err != nil {
		return contracts.RoomBridgeMessage{}, mapRoomBridgePGError(err)
	}
	msg.SenderAgentID = in.SenderAgentID
	msg.SenderSlug = in.SenderSlug
	if msg.Mentions == nil {
		msg.Mentions = []string{}
	}

	if _, err := tx.Exec(ctx, `
		UPDATE conversations
		SET last_seq = $2,
			last_message_at = GREATEST(COALESCE(last_message_at, $3), $3),
			updated_at = now()
		WHERE id = $1::uuid
	`, convID, nextSeq, sentAt); err != nil {
		return contracts.RoomBridgeMessage{}, mapRoomBridgePGError(err)
	}

	if err := tx.Commit(ctx); err != nil {
		return contracts.RoomBridgeMessage{}, err
	}
	return msg, nil
}

// ListRoomMessages fetches ordered messages from conversation_messages after afterSeq.
func (b *PGRoomBridge) ListRoomMessages(ctx context.Context, convID string, afterSeq int64, limit int) ([]contracts.RoomBridgeMessage, error) {
	if b == nil || b.pool == nil {
		return nil, fmt.Errorf("%w: database pool is required", contracts.ErrRoomConversationInvalid)
	}
	convID = strings.TrimSpace(convID)
	if _, err := uuid.Parse(convID); err != nil {
		return nil, fmt.Errorf("%w: invalid conversation_id", contracts.ErrRoomConversationInvalid)
	}
	if limit <= 0 || limit > 500 {
		limit = 100
	}

	rows, err := b.pool.Query(ctx, `
		SELECT
			m.id, m.conversation_id::text, m.seq, COALESCE(m.external_message_id, ''),
			m.direction, COALESCE(m.sender_participant_id::text, ''), m.sender_type,
			COALESCE(CASE WHEN p.subject_type = 'agent' THEN p.subject_id::text ELSE '' END, ''),
			COALESCE(p.external_handle, ''),
			m.message_kind, m.content_md, COALESCE(m.mentions::text[], '{}'),
			m.token_usage, COALESCE(m.run_id::text, ''), m.sent_at
		FROM conversation_messages m
		LEFT JOIN conversation_participants p ON p.id = m.sender_participant_id
		WHERE m.conversation_id = $1::uuid AND m.seq > $2 AND m.deleted_at IS NULL
		ORDER BY m.seq ASC
		LIMIT $3
	`, convID, afterSeq, limit)
	if err != nil {
		return nil, mapRoomBridgePGError(err)
	}
	defer rows.Close()

	out := make([]contracts.RoomBridgeMessage, 0)
	for rows.Next() {
		var m contracts.RoomBridgeMessage
		if err := rows.Scan(
			&m.ID, &m.ConversationID, &m.Seq, &m.ExternalMessageID,
			&m.Direction, &m.SenderParticipantID, &m.SenderType,
			&m.SenderAgentID, &m.SenderSlug,
			&m.MessageKind, &m.ContentMD, &m.Mentions,
			&m.TokenUsage, &m.RunID, &m.SentAt,
		); err != nil {
			return nil, err
		}
		if m.Mentions == nil {
			m.Mentions = []string{}
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// UpdateRoomLastSeq ensures conversations.last_seq is at least lastSeq.
func (b *PGRoomBridge) UpdateRoomLastSeq(ctx context.Context, convID string, lastSeq int64) error {
	if b == nil || b.pool == nil {
		return fmt.Errorf("%w: database pool is required", contracts.ErrRoomConversationInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(convID)); err != nil {
		return fmt.Errorf("%w: invalid conversation_id", contracts.ErrRoomConversationInvalid)
	}
	_, err := b.pool.Exec(ctx, `
		UPDATE conversations
		SET last_seq = GREATEST(last_seq, $2), updated_at = now()
		WHERE id = $1::uuid
	`, convID, lastSeq)
	return mapRoomBridgePGError(err)
}

// ImportRoomArchive idempotently merges a parsed chat archive into conversations,
// conversation_participants, and conversation_messages inside a single transaction.
func (b *PGRoomBridge) ImportRoomArchive(ctx context.Context, in contracts.ImportRoomArchiveInput) (contracts.ImportRoomArchiveResult, error) {
	if b == nil || b.pool == nil {
		return contracts.ImportRoomArchiveResult{}, fmt.Errorf("%w: database pool is required", contracts.ErrRoomConversationInvalid)
	}

	ingestState := in.IngestState
	if len(ingestState) == 0 || !json.Valid(ingestState) {
		ingestState = json.RawMessage(`{}`)
	}

	tx, err := b.pool.Begin(ctx)
	if err != nil {
		return contracts.ImportRoomArchiveResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var convID string
	var currentSeq int64
	err = tx.QueryRow(ctx, `
		SELECT id::text, last_seq
		FROM conversations
		WHERE space_id = $1::uuid AND source_driver = $2 AND external_thread_key = $3
		FOR UPDATE
	`, in.SpaceID, in.SourceDriver, in.ThreadKey).Scan(&convID, &currentSeq)

	if errors.Is(err, pgx.ErrNoRows) {
		err = tx.QueryRow(ctx, `
			INSERT INTO conversations (
				org_id, space_id, origin, source_driver, external_thread_key,
				contact_key, slug, title, kind, mode, visibility, status,
				owner_id, ingest_state
			)
			VALUES (
				$1::uuid, $2::uuid, 'import', $3, $4,
				$5, $6, $7, 'channel', 'direct', 'space', 'active',
				$8::uuid, $9::jsonb
			)
			ON CONFLICT (space_id, source_driver, external_thread_key)
			WHERE external_thread_key IS NOT NULL
			DO UPDATE SET
				title = COALESCE(NULLIF(EXCLUDED.title, ''), conversations.title),
				updated_at = now()
			RETURNING id::text, last_seq
		`,
			in.OrgID, in.SpaceID, in.SourceDriver, in.ThreadKey,
			in.PrimaryContactKey, in.ConvSlug, in.Title,
			nullableString(in.OwnerID), string(ingestState),
		).Scan(&convID, &currentSeq)
		if err != nil {
			return contracts.ImportRoomArchiveResult{}, mapRoomBridgePGError(err)
		}
	} else if err != nil {
		return contracts.ImportRoomArchiveResult{}, mapRoomBridgePGError(err)
	}

	participantCache := make(map[string]string)
	participantsOrder := make([]string, 0)
	importedSeqs := make([]int64, 0, len(in.Messages))
	importedCount := 0
	skippedCount := 0
	var maxSentAt time.Time

	for _, msg := range in.Messages {
		if msg.SentAt.After(maxSentAt) {
			maxSentAt = msg.SentAt
		}

		var participantID string
		if msg.SenderType != SenderSystem && strings.TrimSpace(msg.ContactKey) != "" {
			ck := strings.TrimSpace(msg.ContactKey)
			if existingPID, ok := participantCache[ck]; ok {
				participantID = existingPID
			} else {
				displayName := strings.TrimSpace(msg.DisplayName)
				if displayName == "" {
					displayName = ck
				}
				var pid string
				if err := tx.QueryRow(ctx, `
					INSERT INTO conversation_participants (
						conversation_id, subject_type, subject_id, role, status,
						external_handle, display_name
					)
					VALUES ($1::uuid, 'contact', $2::uuid, 'member', 'active', $3, $4)
					ON CONFLICT (conversation_id, subject_type, subject_id)
					DO UPDATE SET
						display_name = COALESCE(NULLIF(EXCLUDED.display_name, ''), conversation_participants.display_name)
					RETURNING id::text
				`, convID, msg.SubjectID, ck, displayName).Scan(&pid); err != nil {
					return contracts.ImportRoomArchiveResult{}, mapRoomBridgePGError(err)
				}
				participantCache[ck] = pid
				participantsOrder = append(participantsOrder, ck)
				participantID = pid
			}
		}

		var exists bool
		if err := tx.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM conversation_messages
				WHERE conversation_id = $1::uuid AND external_message_id = $2
			)
		`, convID, msg.ExternalID).Scan(&exists); err != nil {
			return contracts.ImportRoomArchiveResult{}, mapRoomBridgePGError(err)
		}
		if exists {
			skippedCount++
			continue
		}

		currentSeq++
		fts := db.SplitSearchQuery(msg.Content)
		senderType := msg.SenderType
		if senderType == "" {
			senderType = SenderContact
		}
		msgKind := msg.MessageKind
		if msgKind == "" {
			if senderType == SenderSystem {
				msgKind = MessageKindSystem
			} else {
				msgKind = MessageKindText
			}
		}
		sentAt := msg.SentAt
		if sentAt.IsZero() {
			sentAt = time.Now().UTC()
		}

		if _, err := tx.Exec(ctx, `
			INSERT INTO conversation_messages (
				conversation_id, seq, external_message_id, direction, sent_at,
				sender_participant_id, sender_type, message_kind, content_md,
				status, search_tokens, completed_at
			)
			VALUES (
				$1::uuid, $2, $3, 'inbound', $4,
				$5::uuid, $6, $7, $8,
				'complete', to_tsvector('simple', $9) || to_tsvector('english', $10), $4
			)
		`,
			convID, currentSeq, msg.ExternalID, sentAt,
			nullableString(participantID), senderType, msgKind, msg.Content,
			fts.SimpleTerms, fts.EnglishTerms,
		); err != nil {
			return contracts.ImportRoomArchiveResult{}, mapRoomBridgePGError(err)
		}
		importedCount++
		importedSeqs = append(importedSeqs, currentSeq)
	}

	if importedCount > 0 {
		if maxSentAt.IsZero() {
			maxSentAt = time.Now().UTC()
		}
		if _, err := tx.Exec(ctx, `
			UPDATE conversations
			SET last_seq = GREATEST(last_seq, $2),
				last_message_at = GREATEST(COALESCE(last_message_at, $3), $3),
				updated_at = now()
			WHERE id = $1::uuid
		`, convID, currentSeq, maxSentAt); err != nil {
			return contracts.ImportRoomArchiveResult{}, mapRoomBridgePGError(err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return contracts.ImportRoomArchiveResult{}, err
	}

	return contracts.ImportRoomArchiveResult{
		ConversationID: convID,
		ImportedCount:  importedCount,
		SkippedCount:   skippedCount,
		Participants:   participantsOrder,
		ImportedSeqs:   importedSeqs,
	}, nil
}

// LookupPromotableMessage fetches message, conversation, space, and sender metadata for seq.
func (b *PGRoomBridge) LookupPromotableMessage(ctx context.Context, convID string, seq int64) (contracts.PromotableRoomMessage, error) {
	if b == nil || b.pool == nil {
		return contracts.PromotableRoomMessage{}, fmt.Errorf("%w: database pool is required", contracts.ErrRoomConversationInvalid)
	}
	convID = strings.TrimSpace(convID)
	if _, err := uuid.Parse(convID); err != nil {
		return contracts.PromotableRoomMessage{}, fmt.Errorf("%w: invalid conversation_id", contracts.ErrRoomConversationInvalid)
	}
	if seq <= 0 {
		return contracts.PromotableRoomMessage{}, fmt.Errorf("%w: seq must be > 0", contracts.ErrRoomConversationInvalid)
	}

	var out contracts.PromotableRoomMessage
	err := b.pool.QueryRow(ctx, `
		SELECT
			m.id, m.content_md, m.sender_type, m.sent_at,
			c.title, c.space_id::text, sp.slug,
			COALESCE(p.display_name, p.external_handle, m.sender_type)
		FROM conversation_messages m
		JOIN conversations c ON c.id = m.conversation_id
		JOIN spaces sp ON sp.id = c.space_id
		LEFT JOIN conversation_participants p ON p.id = m.sender_participant_id
		WHERE m.conversation_id = $1::uuid AND m.seq = $2 AND m.deleted_at IS NULL
	`, convID, seq).Scan(
		&out.MessageID, &out.ContentMD, &out.SenderType, &out.SentAt,
		&out.ConvTitle, &out.SpaceID, &out.SpaceSlug, &out.SenderLabel,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return contracts.PromotableRoomMessage{}, contracts.ErrRoomConversationNotFound
	}
	if err != nil {
		return contracts.PromotableRoomMessage{}, mapRoomBridgePGError(err)
	}
	return out, nil
}

// MarkMessagePromoted atomically pins msgID on conversation_messages (scoped to convID)
// and appends it idempotently to conversations.pinned_message_ids inside a single transaction.
func (b *PGRoomBridge) MarkMessagePromoted(ctx context.Context, convID string, msgID int64) error {
	if b == nil || b.pool == nil {
		return fmt.Errorf("%w: database pool is required", contracts.ErrRoomConversationInvalid)
	}
	convID = strings.TrimSpace(convID)
	if _, err := uuid.Parse(convID); err != nil {
		return fmt.Errorf("%w: invalid conversation_id", contracts.ErrRoomConversationInvalid)
	}

	tx, err := b.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	tag, err := tx.Exec(ctx, `
		UPDATE conversation_messages
		SET pinned = true
		WHERE id = $1 AND conversation_id = $2::uuid
	`, msgID, convID)
	if err != nil {
		return mapRoomBridgePGError(err)
	}
	if tag.RowsAffected() == 0 {
		return contracts.ErrRoomConversationNotFound
	}

	if _, err := tx.Exec(ctx, `
		UPDATE conversations
		SET pinned_message_ids = CASE
				WHEN $2 = ANY(pinned_message_ids) THEN pinned_message_ids
				ELSE array_append(pinned_message_ids, $2)
			END,
			updated_at = now()
		WHERE id = $1::uuid
	`, convID, msgID); err != nil {
		return mapRoomBridgePGError(err)
	}

	return tx.Commit(ctx)
}

func mapRoomBridgePGError(err error) error {
	if err == nil {
		return nil
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505":
			return fmt.Errorf("%w: %s", contracts.ErrRoomConversationConflict, pgErr.ConstraintName)
		case "23503":
			return fmt.Errorf("%w: %s", contracts.ErrRoomConversationNotFound, pgErr.ConstraintName)
		case "22P02", "23514":
			return fmt.Errorf("%w: %s", contracts.ErrRoomConversationInvalid, pgErr.Message)
		}
	}
	return err
}
