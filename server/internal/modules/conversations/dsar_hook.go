package conversations

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
)

// DSARHook implements coreops.DSARSubjectHook for Layer 3 conversations & messages so
// core/ops GDPR export and atomic Right to Erasure stay 100% free of Layer 3 SQL.
type DSARHook struct {
	pool *pgxpool.Pool
}

// NewDSARHook constructs a DSARSubjectHook backed by pool.
func NewDSARHook(pool *pgxpool.Pool) *DSARHook {
	return &DSARHook{pool: pool}
}

var _ coreops.DSARSubjectHook = (*DSARHook)(nil)

// ExportSubject appends all conversations owned/joined by userID and messages authored by userID.
func (h *DSARHook) ExportSubject(ctx context.Context, orgID, userID string, dst *coreops.DSARExport) error {
	if h == nil || h.pool == nil || dst == nil {
		return nil
	}

	convRows, err := h.pool.Query(ctx, `
		SELECT DISTINCT c.id::text, c.space_id::text, COALESCE(sp.slug, ''), c.slug, c.title,
		       c.kind, c.status, c.origin, c.source_driver, c.last_seq, c.created_at, c.updated_at
		FROM conversations c
		LEFT JOIN spaces sp ON sp.id = c.space_id
		LEFT JOIN conversation_participants cp ON cp.conversation_id = c.id
		WHERE c.org_id = $1::uuid
		  AND (
		      c.owner_id = $2::uuid
		      OR (cp.subject_type = 'user' AND cp.subject_id = $2::uuid)
		  )
		ORDER BY c.created_at DESC
	`, orgID, userID)
	if err != nil {
		return fmt.Errorf("conversations: export dsar conversations: %w", err)
	}
	defer convRows.Close()
	for convRows.Next() {
		var item coreops.DSARConversation
		if err := convRows.Scan(
			&item.ID, &item.SpaceID, &item.SpaceSlug, &item.Slug, &item.Title,
			&item.Kind, &item.Status, &item.Origin, &item.SourceDriver,
			&item.LastSeq, &item.CreatedAt, &item.UpdatedAt,
		); err != nil {
			return fmt.Errorf("conversations: scan dsar conversation: %w", err)
		}
		dst.Conversations = append(dst.Conversations, item)
	}
	if err := convRows.Err(); err != nil {
		return err
	}

	msgRows, err := h.pool.Query(ctx, `
		SELECT m.id, m.conversation_id::text, m.seq, m.direction, m.sender_type,
		       m.message_kind, m.content_md, m.status, m.sent_at, m.redacted_at
		FROM conversation_messages m
		JOIN conversations c ON c.id = m.conversation_id
		JOIN conversation_participants cp ON cp.id = m.sender_participant_id
		WHERE c.org_id = $1::uuid
		  AND cp.subject_type = 'user'
		  AND cp.subject_id = $2::uuid
		ORDER BY m.sent_at ASC, m.seq ASC
	`, orgID, userID)
	if err != nil {
		return fmt.Errorf("conversations: export dsar messages: %w", err)
	}
	defer msgRows.Close()
	for msgRows.Next() {
		var item coreops.DSARMessage
		if err := msgRows.Scan(
			&item.ID, &item.ConversationID, &item.Seq, &item.Direction, &item.SenderType,
			&item.MessageKind, &item.ContentMD, &item.Status, &item.SentAt, &item.RedactedAt,
		); err != nil {
			return fmt.Errorf("conversations: scan dsar message: %w", err)
		}
		dst.Messages = append(dst.Messages, item)
	}
	return msgRows.Err()
}

// EraseSubjectTx redacts conversation_messages authored by userID and anonymizes participant PII
// atomically inside the caller's GDPR erasure transaction.
func (h *DSARHook) EraseSubjectTx(ctx context.Context, tx pgx.Tx, _ string, userID string, now time.Time, counts *coreops.DSAREraseCounts) error {
	if h == nil || tx == nil {
		return nil
	}

	msgTag, err := tx.Exec(ctx, `
		UPDATE conversation_messages m
		SET content_md = $2,
		    content_json = NULL,
		    search_tokens = ''::tsvector,
		    status = 'redacted',
		    redacted_at = $3
		FROM conversation_participants cp
		WHERE m.sender_participant_id = cp.id
		  AND cp.subject_type = 'user'
		  AND cp.subject_id = $1::uuid
		  AND (m.status <> 'redacted' OR m.content_md <> $2)
	`, userID, coreops.DSARRedactedMessageText, now)
	if err != nil {
		return fmt.Errorf("conversations: redact conversation messages: %w", err)
	}
	if counts != nil {
		counts.MessagesRedacted += msgTag.RowsAffected()
	}

	if _, err := tx.Exec(ctx, `
		UPDATE conversation_participants
		SET display_name = $2,
		    external_handle = NULL,
		    avatar_ref = NULL,
		    meta = '{}'::jsonb
		WHERE subject_type = 'user'
		  AND subject_id = $1::uuid
	`, userID, coreops.DSARErasedDisplayName); err != nil {
		return fmt.Errorf("conversations: anonymize conversation participants: %w", err)
	}
	return nil
}
