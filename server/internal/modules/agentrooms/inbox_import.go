package agentrooms

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// deterministicContactNamespace is a fixed UUIDv5 namespace for external contact participants.
var deterministicContactNamespace = uuid.MustParse("7c9b37c2-903a-4b40-90b5-58df48f48c01")

// ImportInput configures streaming history import from user-exported chat archives.
// Only user-exported formats are supported (0 lines of unofficial IM reverse-engineering).
type ImportInput struct {
	OrgID             string    `json:"org_id,omitempty"`
	SpaceID           string    `json:"space_id,omitempty"`
	SpaceSlug         string    `json:"space_slug,omitempty"`
	OwnerID           string    `json:"owner_id,omitempty"`
	Format            string    `json:"format"` // wechat_json | whatsapp_txt | telegram_json | slack_json
	Title             string    `json:"title,omitempty"`
	ExternalThreadKey string    `json:"external_thread_key,omitempty"`
	RawText           string    `json:"raw_text,omitempty"`
	Reader            io.Reader `json:"-"`
	MaxBytes          int64     `json:"max_bytes,omitempty"`
}

// ImportResult reports idempotent conversation merge and message deduplication counts.
type ImportResult struct {
	ConversationID    string   `json:"conversation_id"`
	SpaceID           string   `json:"space_id"`
	SpaceSlug         string   `json:"space_slug"`
	SourceDriver      string   `json:"source_driver"`
	ExternalThreadKey string   `json:"external_thread_key"`
	ContactKey        string   `json:"contact_key"`
	Title             string   `json:"title"`
	TotalParsed       int      `json:"total_parsed"`
	ImportedCount     int      `json:"imported_count"`
	SkippedCount      int      `json:"skipped_count"`
	Participants      []string `json:"participants"`
	ImportedSeqs      []int64  `json:"imported_seqs"`
}

// KBChunkInput is the polymorphic payload passed to KBChunkIndexer for document_chunks writes.
type KBChunkInput struct {
	SpaceID        string         `json:"space_id"`
	SpaceSlug      string         `json:"space_slug"`
	SourceProvider string         `json:"source_provider"` // "conv"
	SourceKind     string         `json:"source_kind"`     // "chat"
	SourceURI      string         `json:"source_uri"`      // "fdb://<space>/conv/msg/<conv_id>/<seq>"
	SourceRev      string         `json:"source_rev"`
	ChunkIndex     int            `json:"chunk_index"`
	HeadingPath    string         `json:"heading_path"`
	Content        string         `json:"content"`
	AnchorMeta     map[string]any `json:"anchor_meta,omitempty"`
}

// KBChunkIndexer decouples promoted-message indexing from concrete KB storage implementations.
type KBChunkIndexer interface {
	UpsertChunk(ctx context.Context, in KBChunkInput) (chunkID string, err error)
}

// KBChunkIndexerFunc adapts a function to KBChunkIndexer.
type KBChunkIndexerFunc func(ctx context.Context, in KBChunkInput) (string, error)

// UpsertChunk invokes f.
func (f KBChunkIndexerFunc) UpsertChunk(ctx context.Context, in KBChunkInput) (string, error) {
	return f(ctx, in)
}

// PromoteResult describes a promoted chat message written into polymorphic document_chunks.
type PromoteResult struct {
	ChunkID        string `json:"chunk_id"`
	ConversationID string `json:"conversation_id"`
	Seq            int64  `json:"seq"`
	SpaceID        string `json:"space_id"`
	SpaceSlug      string `json:"space_slug"`
	SourceProvider string `json:"source_provider"`
	SourceKind     string `json:"source_kind"`
	SourceURI      string `json:"source_uri"`
}

// PGKBIndexer is the default PostgreSQL 17 implementation writing promoted chat messages
// into microkernel `document_chunks` with dual-track CJK/English FTS tokens.
type PGKBIndexer struct {
	pool *pgxpool.Pool
}

// NewPGKBIndexer constructs a PGKBIndexer backed by pgxpool.Pool.
func NewPGKBIndexer(pool *pgxpool.Pool) *PGKBIndexer {
	return &PGKBIndexer{pool: pool}
}

// UpsertChunk atomically upserts a single promoted chunk into microkernel `document_chunks`.
func (idx *PGKBIndexer) UpsertChunk(ctx context.Context, in KBChunkInput) (string, error) {
	if idx == nil || idx.pool == nil {
		return "", fmt.Errorf("%w: database pool is nil", ErrInvalidInput)
	}
	if _, err := uuid.Parse(strings.TrimSpace(in.SpaceID)); err != nil {
		return "", fmt.Errorf("%w: invalid space_id", ErrInvalidInput)
	}
	if _, err := extsdk.ParseURI(in.SourceURI); err != nil {
		return "", fmt.Errorf("%w: invalid source_uri: %v", ErrInvalidInput, err)
	}

	anchorBytes, err := json.Marshal(in.AnchorMeta)
	if err != nil {
		return "", fmt.Errorf("agentrooms: marshal anchor_meta: %w", err)
	}
	if len(anchorBytes) == 0 || string(anchorBytes) == "null" {
		anchorBytes = []byte(`{}`)
	}

	ftsSource := strings.TrimSpace(strings.Join([]string{in.HeadingPath, in.Content}, " "))
	parts := db.SplitSearchQuery(ftsSource)

	var chunkID string
	err = idx.pool.QueryRow(ctx, `
		INSERT INTO document_chunks (
			space_id, source_provider, source_kind, source_uri, source_rev,
			chunk_index, heading_path, content, anchor_meta, search_tokens
		)
		VALUES (
			$1::uuid, $2, $3, $4, $5,
			$6, $7, $8, $9::jsonb,
			to_tsvector('simple', $10) || to_tsvector('english', $11)
		)
		ON CONFLICT (space_id, source_provider, source_uri, chunk_index)
		DO UPDATE SET
			source_kind = EXCLUDED.source_kind,
			source_rev = EXCLUDED.source_rev,
			heading_path = EXCLUDED.heading_path,
			content = EXCLUDED.content,
			anchor_meta = EXCLUDED.anchor_meta,
			search_tokens = EXCLUDED.search_tokens,
			created_at = now()
		RETURNING id::text
	`,
		in.SpaceID, in.SourceProvider, in.SourceKind, in.SourceURI, in.SourceRev,
		in.ChunkIndex, in.HeadingPath, in.Content, string(anchorBytes),
		parts.SimpleTerms, parts.EnglishTerms,
	).Scan(&chunkID)
	if err != nil {
		return "", mapPGError(err)
	}
	return chunkID, nil
}

// NormalizeContactKey produces a canonical source-prefixed contact key to prevent
// accidental cross-channel identity collisions (e.g. "wechat:alice" != "slack:alice").
func NormalizeContactKey(sourcePrefix, rawContact string) string {
	prefix := normalizeSlugToken(sourcePrefix)
	if prefix == "" {
		prefix = "import"
	}
	cleaned := strings.TrimSpace(strings.ToLower(rawContact))
	var sb strings.Builder
	prevSep := false
	for _, r := range cleaned {
		if unicode.IsControl(r) {
			continue
		}
		if unicode.IsLetter(r) || unicode.IsDigit(r) || r == '+' || r == '.' || r == '_' || r == '-' || r == '@' {
			sb.WriteRune(r)
			prevSep = false
		} else if unicode.IsSpace(r) || r == ':' || r == '/' {
			if sb.Len() > 0 && !prevSep {
				sb.WriteByte('_')
				prevSep = true
			}
		}
	}
	body := strings.Trim(sb.String(), "_")
	if body == "" {
		body = "unknown"
	}
	if len(body) > 128 {
		body = body[:128]
	}
	return prefix + ":" + body
}

type parsedChatMessage struct {
	ExternalID string
	SenderID   string
	SenderName string
	SenderType string // contact | system
	Content    string
	SentAt     time.Time
}

type parsedChatArchive struct {
	Title        string
	ThreadKey    string
	SourceDriver string
	SourcePrefix string
	Messages     []parsedChatMessage
}

// ImportHistory safely streams and parses a user-exported chat history archive
// (wechat_json [JSON or CSV], whatsapp_txt, telegram_json, slack_json),
// idempotently merges into microkernel `conversations` by (space_id, source_driver, external_thread_key),
// and deduplicates rows in `conversation_messages` by (conversation_id, external_message_id).
// Raw imported messages are indexed ONLY in conversation_messages.search_tokens (FTS) and NOT
// vectorized into document_chunks by default.
func (s *Service) ImportHistory(ctx context.Context, in ImportInput) (ImportResult, error) {
	if s == nil || s.pool == nil {
		return ImportResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalidInput)
	}

	format := strings.ToLower(strings.TrimSpace(in.Format))
	if !isSupportedImportFormat(format) {
		return ImportResult{}, fmt.Errorf("%w: %q (supported: wechat_json, whatsapp_txt, telegram_json, slack_json)", ErrUnsupportedFormat, in.Format)
	}

	maxBytes := in.MaxBytes
	if maxBytes <= 0 {
		maxBytes = s.maxImportBytes
	}
	if maxBytes <= 0 {
		maxBytes = DefaultMaxImportBytes
	}

	var reader io.Reader
	switch {
	case in.Reader != nil:
		reader = in.Reader
	case in.RawText != "":
		reader = strings.NewReader(in.RawText)
	default:
		return ImportResult{}, fmt.Errorf("%w: reader or raw_text is required", ErrInvalidInput)
	}

	// Enforce hard single-import size ceiling before parsing.
	limited, err := io.ReadAll(io.LimitReader(reader, maxBytes+1))
	if err != nil {
		return ImportResult{}, fmt.Errorf("agentrooms: read import stream: %w", err)
	}
	if int64(len(limited)) > maxBytes {
		return ImportResult{}, fmt.Errorf("%w: payload exceeded %d bytes", ErrImportTooLarge, maxBytes)
	}
	// Strip UTF-8 BOM if present in user-exported files.
	limited = bytes.TrimPrefix(limited, []byte{0xEF, 0xBB, 0xBF})

	archive, err := parseExportArchive(format, limited, in.Title, in.ExternalThreadKey)
	if err != nil {
		return ImportResult{}, err
	}

	// Resolve space_id, org_id, space_slug from microkernel spaces.
	orgID := strings.TrimSpace(in.OrgID)
	spaceID := strings.TrimSpace(in.SpaceID)
	spaceSlug := strings.TrimSpace(in.SpaceSlug)

	switch {
	case spaceID != "":
		if _, err := uuid.Parse(spaceID); err != nil {
			return ImportResult{}, fmt.Errorf("%w: invalid space_id", ErrInvalidInput)
		}
		var resolvedOrg, resolvedSlug string
		err := s.pool.QueryRow(ctx, `SELECT org_id::text, slug FROM spaces WHERE id = $1::uuid`, spaceID).Scan(&resolvedOrg, &resolvedSlug)
		if errors.Is(err, pgx.ErrNoRows) {
			return ImportResult{}, fmt.Errorf("%w: space %s", ErrNotFound, spaceID)
		}
		if err != nil {
			return ImportResult{}, mapPGError(err)
		}
		if orgID == "" {
			orgID = resolvedOrg
		}
		spaceSlug = resolvedSlug
	case spaceSlug != "":
		var resolvedID, resolvedOrg string
		if orgID != "" {
			err = s.pool.QueryRow(ctx, `SELECT id::text, org_id::text FROM spaces WHERE org_id = $1::uuid AND slug = $2 LIMIT 1`, orgID, spaceSlug).Scan(&resolvedID, &resolvedOrg)
		} else {
			err = s.pool.QueryRow(ctx, `SELECT id::text, org_id::text FROM spaces WHERE slug = $1 LIMIT 1`, spaceSlug).Scan(&resolvedID, &resolvedOrg)
		}
		if errors.Is(err, pgx.ErrNoRows) {
			return ImportResult{}, fmt.Errorf("%w: space slug %s", ErrNotFound, spaceSlug)
		}
		if err != nil {
			return ImportResult{}, mapPGError(err)
		}
		spaceID = resolvedID
		orgID = resolvedOrg
	default:
		return ImportResult{}, fmt.Errorf("%w: space_id or space_slug is required", ErrInvalidInput)
	}

	ownerID := strings.TrimSpace(in.OwnerID)
	if ownerID != "" {
		if _, err := uuid.Parse(ownerID); err != nil {
			return ImportResult{}, fmt.Errorf("%w: invalid owner_id", ErrInvalidInput)
		}
	}

	// Derive primary normalized contact_key with source prefix.
	primaryContactRaw := archive.Title
	for _, m := range archive.Messages {
		if m.SenderType != "system" && strings.TrimSpace(m.SenderID) != "" {
			primaryContactRaw = m.SenderID
			break
		}
		if m.SenderType != "system" && strings.TrimSpace(m.SenderName) != "" {
			primaryContactRaw = m.SenderName
			break
		}
	}
	primaryContactKey := NormalizeContactKey(archive.SourcePrefix, primaryContactRaw)

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ImportResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Idempotent conversation upsert by (space_id, source_driver, external_thread_key).
	var convID string
	var currentSeq int64
	err = tx.QueryRow(ctx, `
		SELECT id::text, last_seq
		FROM conversations
		WHERE space_id = $1::uuid AND source_driver = $2 AND external_thread_key = $3
		FOR UPDATE
	`, spaceID, archive.SourceDriver, archive.ThreadKey).Scan(&convID, &currentSeq)

	if errors.Is(err, pgx.ErrNoRows) {
		slugHash := shortSHA256(archive.SourceDriver + "|" + archive.ThreadKey)[:12]
		convSlug := fmt.Sprintf("imp-%s-%s", normalizeSlugToken(archive.SourcePrefix), slugHash)
		ingestMeta, _ := json.Marshal(map[string]any{
			"import_format": format,
			"source_prefix": archive.SourcePrefix,
		})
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
			orgID, spaceID, archive.SourceDriver, archive.ThreadKey,
			primaryContactKey, convSlug, archive.Title,
			nullableUUID(ownerID), string(ingestMeta),
		).Scan(&convID, &currentSeq)
		if err != nil {
			return ImportResult{}, mapPGError(err)
		}
	} else if err != nil {
		return ImportResult{}, mapPGError(err)
	}

	participantCache := make(map[string]string) // normalized contact_key -> participant UUID
	participantsOrder := make([]string, 0)
	importedSeqs := make([]int64, 0, len(archive.Messages))
	importedCount := 0
	skippedCount := 0
	var maxSentAt time.Time

	for _, msg := range archive.Messages {
		if msg.SentAt.After(maxSentAt) {
			maxSentAt = msg.SentAt
		}

		// Register external contact participant idempotently when non-system.
		var participantID string
		if msg.SenderType != "system" {
			rawID := msg.SenderID
			if strings.TrimSpace(rawID) == "" {
				rawID = msg.SenderName
			}
			ck := NormalizeContactKey(archive.SourcePrefix, rawID)
			if existingPID, ok := participantCache[ck]; ok {
				participantID = existingPID
			} else {
				subjectID := uuid.NewSHA1(deterministicContactNamespace, []byte(ck)).String()
				displayName := strings.TrimSpace(msg.SenderName)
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
				`, convID, subjectID, ck, displayName).Scan(&pid); err != nil {
					return ImportResult{}, mapPGError(err)
				}
				participantCache[ck] = pid
				participantsOrder = append(participantsOrder, ck)
				participantID = pid
			}
		}

		// Check idempotent dedupe by (conversation_id, external_message_id) without burning seq.
		var exists bool
		if err := tx.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM conversation_messages
				WHERE conversation_id = $1::uuid AND external_message_id = $2
			)
		`, convID, msg.ExternalID).Scan(&exists); err != nil {
			return ImportResult{}, mapPGError(err)
		}
		if exists {
			skippedCount++
			continue
		}

		currentSeq++
		fts := db.SplitSearchQuery(msg.Content)
		senderType := msg.SenderType
		if senderType == "" {
			senderType = "contact"
		}
		msgKind := "text"
		if senderType == "system" {
			msgKind = "system"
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
			nullableUUID(participantID), senderType, msgKind, msg.Content,
			fts.SimpleTerms, fts.EnglishTerms,
		); err != nil {
			return ImportResult{}, mapPGError(err)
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
			return ImportResult{}, mapPGError(err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return ImportResult{}, err
	}

	return ImportResult{
		ConversationID:    convID,
		SpaceID:           spaceID,
		SpaceSlug:         spaceSlug,
		SourceDriver:      archive.SourceDriver,
		ExternalThreadKey: archive.ThreadKey,
		ContactKey:        primaryContactKey,
		Title:             archive.Title,
		TotalParsed:       len(archive.Messages),
		ImportedCount:     importedCount,
		SkippedCount:      skippedCount,
		Participants:      participantsOrder,
		ImportedSeqs:      importedSeqs,
	}, nil
}

// PromoteMessageToKB promotes a curated or pinned conversation message into polymorphic
// microkernel `document_chunks` using:
//   - source_provider = "conv"
//   - source_kind     = "chat"
//   - source_uri      = "fdb://<space>/conv/msg/<conv_id>/<seq>"
//
// Raw chat messages are never vectorized automatically; only explicitly promoted messages enter document_chunks.
func (s *Service) PromoteMessageToKB(ctx context.Context, convID string, seq int64, kbIndexer KBChunkIndexer) (PromoteResult, error) {
	if s == nil || s.pool == nil {
		return PromoteResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalidInput)
	}
	convID = strings.TrimSpace(convID)
	if _, err := uuid.Parse(convID); err != nil {
		return PromoteResult{}, fmt.Errorf("%w: invalid conversation_id", ErrInvalidInput)
	}
	if seq <= 0 {
		return PromoteResult{}, fmt.Errorf("%w: seq must be > 0", ErrInvalidInput)
	}

	var (
		msgID       int64
		contentMD   string
		senderType  string
		sentAt      time.Time
		convTitle   string
		spaceID     string
		spaceSlug   string
		senderLabel string
	)
	err := s.pool.QueryRow(ctx, `
		SELECT
			m.id, m.content_md, m.sender_type, m.sent_at,
			c.title, c.space_id::text, sp.slug,
			COALESCE(p.display_name, p.external_handle, m.sender_type)
		FROM conversation_messages m
		JOIN conversations c ON c.id = m.conversation_id
		JOIN spaces sp ON sp.id = c.space_id
		LEFT JOIN conversation_participants p ON p.id = m.sender_participant_id
		WHERE m.conversation_id = $1::uuid AND m.seq = $2 AND m.deleted_at IS NULL
	`, convID, seq).Scan(&msgID, &contentMD, &senderType, &sentAt, &convTitle, &spaceID, &spaceSlug, &senderLabel)
	if errors.Is(err, pgx.ErrNoRows) {
		return PromoteResult{}, ErrNotFound
	}
	if err != nil {
		return PromoteResult{}, mapPGError(err)
	}

	sourceURI := fmt.Sprintf("fdb://%s/conv/msg/%s/%d", spaceSlug, convID, seq)
	if _, err := extsdk.ParseURI(sourceURI); err != nil {
		return PromoteResult{}, fmt.Errorf("%w: invalid promoted URI %q: %v", ErrInvalidInput, sourceURI, err)
	}

	// Mark message pinned and record in conversations.pinned_message_ids idempotently.
	if _, err := s.pool.Exec(ctx, `
		UPDATE conversation_messages
		SET pinned = true
		WHERE id = $1
	`, msgID); err != nil {
		return PromoteResult{}, mapPGError(err)
	}
	if _, err := s.pool.Exec(ctx, `
		UPDATE conversations
		SET pinned_message_ids = CASE
				WHEN $2 = ANY(pinned_message_ids) THEN pinned_message_ids
				ELSE array_append(pinned_message_ids, $2)
			END,
			updated_at = now()
		WHERE id = $1::uuid
	`, convID, msgID); err != nil {
		return PromoteResult{}, mapPGError(err)
	}

	indexer := kbIndexer
	if indexer == nil {
		indexer = NewPGKBIndexer(s.pool)
	}

	chunkID, err := indexer.UpsertChunk(ctx, KBChunkInput{
		SpaceID:        spaceID,
		SpaceSlug:      spaceSlug,
		SourceProvider: PromotedSourceProvider,
		SourceKind:     PromotedSourceKind,
		SourceURI:      sourceURI,
		SourceRev:      fmt.Sprintf("seq:%d", seq),
		ChunkIndex:     0,
		HeadingPath:    fmt.Sprintf("%s > #%d (%s)", convTitle, seq, senderLabel),
		Content:        contentMD,
		AnchorMeta: map[string]any{
			"conversation_id": convID,
			"message_id":      msgID,
			"seq":             seq,
			"sender_type":     senderType,
			"sender":          senderLabel,
			"sent_at":         sentAt.UTC().Format(time.RFC3339),
		},
	})
	if err != nil {
		return PromoteResult{}, err
	}

	return PromoteResult{
		ChunkID:        chunkID,
		ConversationID: convID,
		Seq:            seq,
		SpaceID:        spaceID,
		SpaceSlug:      spaceSlug,
		SourceProvider: PromotedSourceProvider,
		SourceKind:     PromotedSourceKind,
		SourceURI:      sourceURI,
	}, nil
}

// --- Format Parsers (user-exported files only) ---

func isSupportedImportFormat(format string) bool {
	switch format {
	case FormatWeChatJSON, FormatWhatsAppTXT, FormatTelegramJSON, FormatSlackJSON:
		return true
	default:
		return false
	}
}

func parseExportArchive(format string, data []byte, titleHint, threadKeyHint string) (parsedChatArchive, error) {
	switch format {
	case FormatWeChatJSON:
		return parseWeChatExport(data, titleHint, threadKeyHint)
	case FormatWhatsAppTXT:
		return parseWhatsAppTXT(data, titleHint, threadKeyHint)
	case FormatTelegramJSON:
		return parseTelegramJSON(data, titleHint, threadKeyHint)
	case FormatSlackJSON:
		return parseSlackJSON(data, titleHint, threadKeyHint)
	default:
		return parsedChatArchive{}, fmt.Errorf("%w: %s", ErrUnsupportedFormat, format)
	}
}

// parseWeChatExport parses user-exported WeChat JSON or CSV files (0 lines of unofficial reverse-engineering).
func parseWeChatExport(data []byte, titleHint, threadKeyHint string) (parsedChatArchive, error) {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return parsedChatArchive{}, fmt.Errorf("%w: empty wechat_json payload", ErrInvalidInput)
	}

	arch := parsedChatArchive{
		Title:        strings.TrimSpace(titleHint),
		SourceDriver: "file_import",
		SourcePrefix: "wechat",
		Messages:     []parsedChatMessage{},
	}

	var rawThreadID string
	if trimmed[0] == '{' || trimmed[0] == '[' {
		var records []map[string]any
		if trimmed[0] == '[' {
			if err := json.Unmarshal(trimmed, &records); err != nil {
				return parsedChatArchive{}, fmt.Errorf("%w: invalid wechat JSON array: %v", ErrInvalidInput, err)
			}
		} else {
			var wrapper struct {
				Title    string           `json:"title"`
				ChatName string           `json:"chat_name"`
				Name     string           `json:"name"`
				ThreadID string           `json:"thread_id"`
				Talker   string           `json:"talker"`
				Messages []map[string]any `json:"messages"`
				Records  []map[string]any `json:"records"`
			}
			if err := json.Unmarshal(trimmed, &wrapper); err != nil {
				return parsedChatArchive{}, fmt.Errorf("%w: invalid wechat JSON object: %v", ErrInvalidInput, err)
			}
			if arch.Title == "" {
				arch.Title = firstNonEmpty(wrapper.Title, wrapper.ChatName, wrapper.Name, wrapper.Talker)
			}
			rawThreadID = firstNonEmpty(wrapper.ThreadID, wrapper.Talker)
			if len(wrapper.Messages) > 0 {
				records = wrapper.Messages
			} else {
				records = wrapper.Records
			}
		}
		for i, rec := range records {
			content := firstNonEmpty(
				jsonAnyString(rec["content"]),
				jsonAnyString(rec["text"]),
				jsonAnyString(rec["message"]),
			)
			if strings.TrimSpace(content) == "" {
				continue
			}
			senderName := firstNonEmpty(
				jsonAnyString(rec["sender"]),
				jsonAnyString(rec["from"]),
				jsonAnyString(rec["nick_name"]),
				jsonAnyString(rec["talker"]),
				"WeChat Contact",
			)
			senderID := firstNonEmpty(
				jsonAnyString(rec["sender_id"]),
				jsonAnyString(rec["wxid"]),
				jsonAnyString(rec["from_id"]),
				senderName,
			)
			sentAt := parseFlexibleTimestamp(firstNonEmpty(
				jsonAnyString(rec["sent_at"]),
				jsonAnyString(rec["timestamp"]),
				jsonAnyString(rec["create_time"]),
				jsonAnyString(rec["time"]),
			))
			extID := firstNonEmpty(
				jsonAnyString(rec["id"]),
				jsonAnyString(rec["msg_id"]),
				jsonAnyString(rec["svr_id"]),
			)
			if extID == "" {
				extID = deterministicMessageID("wechat", rawThreadID, sentAt, senderID, content, i)
			} else {
				extID = "wechat:" + extID
			}
			arch.Messages = append(arch.Messages, parsedChatMessage{
				ExternalID: extID,
				SenderID:   senderID,
				SenderName: senderName,
				SenderType: "contact",
				Content:    content,
				SentAt:     sentAt,
			})
		}
	} else {
		// User-exported CSV fallback (e.g. id,sender,content,timestamp).
		cr := csv.NewReader(bytes.NewReader(trimmed))
		cr.FieldsPerRecord = -1
		headers, err := cr.Read()
		if err != nil {
			return parsedChatArchive{}, fmt.Errorf("%w: invalid wechat CSV header: %v", ErrInvalidInput, err)
		}
		colIdx := make(map[string]int, len(headers))
		for i, h := range headers {
			colIdx[strings.ToLower(strings.TrimSpace(h))] = i
		}
		getCol := func(row []string, names ...string) string {
			for _, name := range names {
				if idx, ok := colIdx[name]; ok && idx < len(row) {
					if v := strings.TrimSpace(row[idx]); v != "" {
						return v
					}
				}
			}
			return ""
		}
		rowNum := 0
		for {
			row, err := cr.Read()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return parsedChatArchive{}, fmt.Errorf("%w: invalid wechat CSV row: %v", ErrInvalidInput, err)
			}
			content := getCol(row, "content", "text", "message", "body")
			if content == "" {
				continue
			}
			senderName := firstNonEmpty(getCol(row, "sender", "from", "nick_name", "talker"), "WeChat Contact")
			senderID := firstNonEmpty(getCol(row, "sender_id", "wxid", "from_id"), senderName)
			sentAt := parseFlexibleTimestamp(getCol(row, "timestamp", "sent_at", "create_time", "time", "date"))
			extID := getCol(row, "id", "msg_id", "svr_id", "message_id")
			if extID == "" {
				extID = deterministicMessageID("wechat_csv", titleHint, sentAt, senderID, content, rowNum)
			} else {
				extID = "wechat:" + extID
			}
			arch.Messages = append(arch.Messages, parsedChatMessage{
				ExternalID: extID,
				SenderID:   senderID,
				SenderName: senderName,
				SenderType: "contact",
				Content:    content,
				SentAt:     sentAt,
			})
			rowNum++
		}
	}

	if arch.Title == "" {
		arch.Title = "WeChat Export"
	}
	arch.ThreadKey = resolveThreadKey(FormatWeChatJSON, threadKeyHint, rawThreadID, arch.Title)
	return arch, nil
}

// WhatsApp standard export line patterns:
//   - [12/03/2026, 14:30:05] Alice: Hello
//   - 12/03/2026, 14:30 - Alice: Hello
//   - 2026-03-12, 14:30:05 - Alice: Hello
var (
	reWhatsAppBracket = regexp.MustCompile(`^\[([^\]]+)\]\s+(.+)$`)
	reWhatsAppDash    = regexp.MustCompile(`^(\d{1,4}[/-]\d{1,2}[/-]\d{2,4},?\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[APap][Mm])?)\s*-\s*(.+)$`)
)

func parseWhatsAppTXT(data []byte, titleHint, threadKeyHint string) (parsedChatArchive, error) {
	arch := parsedChatArchive{
		Title:        strings.TrimSpace(titleHint),
		SourceDriver: "file_import",
		SourcePrefix: "whatsapp",
		Messages:     []parsedChatMessage{},
	}

	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)

	type rawWALine struct {
		tsRaw   string
		sentAt  time.Time
		sender  string
		content string
		isSys   bool
	}
	var items []rawWALine

	for scanner.Scan() {
		line := strings.TrimRight(scanner.Text(), "\r")
		// Strip invisible Left-To-Right mark (\u200e) frequently emitted by WhatsApp iOS/Android exports.
		cleanLine := strings.TrimLeft(line, "\u200e\u200f\ufeff")

		var tsRaw, body string
		matched := false
		if m := reWhatsAppBracket.FindStringSubmatch(cleanLine); len(m) == 3 {
			tsRaw, body = strings.TrimSpace(m[1]), m[2]
			matched = true
		} else if m := reWhatsAppDash.FindStringSubmatch(cleanLine); len(m) == 3 {
			tsRaw, body = strings.TrimSpace(m[1]), m[2]
			matched = true
		}

		if matched {
			sentAt := parseWhatsAppTimestamp(tsRaw)
			if colonIdx := strings.Index(body, ": "); colonIdx > 0 {
				sender := strings.TrimSpace(body[:colonIdx])
				msgText := body[colonIdx+2:]
				items = append(items, rawWALine{
					tsRaw:   tsRaw,
					sentAt:  sentAt,
					sender:  sender,
					content: msgText,
				})
			} else {
				items = append(items, rawWALine{
					tsRaw:   tsRaw,
					sentAt:  sentAt,
					sender:  "system",
					content: strings.TrimSpace(body),
					isSys:   true,
				})
			}
			continue
		}

		// Multi-line continuation appends to the previous message.
		if len(items) > 0 && strings.TrimSpace(cleanLine) != "" {
			items[len(items)-1].content += "\n" + cleanLine
		}
	}
	if err := scanner.Err(); err != nil {
		return parsedChatArchive{}, fmt.Errorf("agentrooms: scan whatsapp_txt: %w", err)
	}

	if arch.Title == "" {
		for _, it := range items {
			if !it.isSys && it.sender != "" {
				arch.Title = "WhatsApp · " + it.sender
				break
			}
		}
		if arch.Title == "" {
			arch.Title = "WhatsApp Export"
		}
	}
	arch.ThreadKey = resolveThreadKey(FormatWhatsAppTXT, threadKeyHint, "", arch.Title)

	occurrence := make(map[string]int, len(items))
	for _, it := range items {
		if strings.TrimSpace(it.content) == "" {
			continue
		}
		dedupeBase := fmt.Sprintf("whatsapp|%s|%s|%s|%s", arch.ThreadKey, it.tsRaw, it.sender, it.content)
		occ := occurrence[dedupeBase]
		occurrence[dedupeBase] = occ + 1
		extID := "wa:" + shortSHA256(fmt.Sprintf("%s#%d", dedupeBase, occ))[:24]

		senderType := "contact"
		if it.isSys {
			senderType = "system"
		}
		arch.Messages = append(arch.Messages, parsedChatMessage{
			ExternalID: extID,
			SenderID:   it.sender,
			SenderName: it.sender,
			SenderType: senderType,
			Content:    it.content,
			SentAt:     it.sentAt,
		})
	}
	return arch, nil
}

func parseTelegramJSON(data []byte, titleHint, threadKeyHint string) (parsedChatArchive, error) {
	var doc struct {
		Name     string `json:"name"`
		Type     string `json:"type"`
		ID       any    `json:"id"`
		Messages []struct {
			ID           any             `json:"id"`
			Type         string          `json:"type"`
			Date         string          `json:"date"`
			DateUnixtime string          `json:"date_unixtime"`
			From         string          `json:"from"`
			FromID       string          `json:"from_id"`
			Actor        string          `json:"actor"`
			ActorID      string          `json:"actor_id"`
			Text         json.RawMessage `json:"text"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(data), &doc); err != nil {
		return parsedChatArchive{}, fmt.Errorf("%w: invalid telegram_json: %v", ErrInvalidInput, err)
	}

	arch := parsedChatArchive{
		Title:        firstNonEmpty(strings.TrimSpace(titleHint), strings.TrimSpace(doc.Name), "Telegram Export"),
		SourceDriver: "telegram",
		SourcePrefix: "telegram",
		Messages:     make([]parsedChatMessage, 0, len(doc.Messages)),
	}
	rawChatID := jsonAnyString(doc.ID)
	arch.ThreadKey = resolveThreadKey(FormatTelegramJSON, threadKeyHint, rawChatID, arch.Title)

	for i, m := range doc.Messages {
		content := extractTelegramText(m.Text)
		if strings.TrimSpace(content) == "" {
			continue
		}
		senderType := "contact"
		if strings.EqualFold(m.Type, "service") {
			senderType = "system"
		}
		senderName := firstNonEmpty(m.From, m.Actor, "Telegram User")
		senderID := firstNonEmpty(m.FromID, m.ActorID, senderName)
		sentAt := parseFlexibleTimestamp(firstNonEmpty(m.Date, m.DateUnixtime))

		msgID := jsonAnyString(m.ID)
		extID := ""
		if msgID != "" {
			extID = "tg:" + msgID
		} else {
			extID = deterministicMessageID("telegram", arch.ThreadKey, sentAt, senderID, content, i)
		}

		arch.Messages = append(arch.Messages, parsedChatMessage{
			ExternalID: extID,
			SenderID:   senderID,
			SenderName: senderName,
			SenderType: senderType,
			Content:    content,
			SentAt:     sentAt,
		})
	}
	return arch, nil
}

func extractTelegramText(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var plain string
	if err := json.Unmarshal(trimmed, &plain); err == nil {
		return plain
	}
	var parts []json.RawMessage
	if err := json.Unmarshal(trimmed, &parts); err == nil {
		var sb strings.Builder
		for _, part := range parts {
			var s string
			if err := json.Unmarshal(part, &s); err == nil {
				sb.WriteString(s)
				continue
			}
			var obj struct {
				Text string `json:"text"`
			}
			if err := json.Unmarshal(part, &obj); err == nil {
				sb.WriteString(obj.Text)
			}
		}
		return sb.String()
	}
	return ""
}

func parseSlackJSON(data []byte, titleHint, threadKeyHint string) (parsedChatArchive, error) {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return parsedChatArchive{}, fmt.Errorf("%w: empty slack_json payload", ErrInvalidInput)
	}

	type slackMsg struct {
		Type        string `json:"type"`
		Subtype     string `json:"subtype"`
		User        string `json:"user"`
		Username    string `json:"username"`
		Text        string `json:"text"`
		TS          string `json:"ts"`
		ClientMsgID string `json:"client_msg_id"`
		UserProfile *struct {
			RealName    string `json:"real_name"`
			DisplayName string `json:"display_name"`
		} `json:"user_profile"`
	}

	var (
		rawMessages []slackMsg
		channelName string
		channelID   string
	)
	if trimmed[0] == '[' {
		if err := json.Unmarshal(trimmed, &rawMessages); err != nil {
			return parsedChatArchive{}, fmt.Errorf("%w: invalid slack JSON array: %v", ErrInvalidInput, err)
		}
	} else {
		var wrapper struct {
			Channel   string     `json:"channel"`
			ChannelID string     `json:"channel_id"`
			Name      string     `json:"name"`
			Messages  []slackMsg `json:"messages"`
		}
		if err := json.Unmarshal(trimmed, &wrapper); err != nil {
			return parsedChatArchive{}, fmt.Errorf("%w: invalid slack JSON object: %v", ErrInvalidInput, err)
		}
		channelName = firstNonEmpty(wrapper.Channel, wrapper.Name)
		channelID = wrapper.ChannelID
		rawMessages = wrapper.Messages
	}

	arch := parsedChatArchive{
		Title:        firstNonEmpty(strings.TrimSpace(titleHint), channelName, "Slack Export"),
		SourceDriver: "slack",
		SourcePrefix: "slack",
		Messages:     make([]parsedChatMessage, 0, len(rawMessages)),
	}
	arch.ThreadKey = resolveThreadKey(FormatSlackJSON, threadKeyHint, channelID, arch.Title)

	for i, m := range rawMessages {
		if strings.TrimSpace(m.Text) == "" {
			continue
		}
		senderName := m.Username
		if m.UserProfile != nil {
			senderName = firstNonEmpty(m.UserProfile.DisplayName, m.UserProfile.RealName, senderName)
		}
		senderName = firstNonEmpty(senderName, m.User, "Slack User")
		senderID := firstNonEmpty(m.User, senderName)
		sentAt := parseSlackTS(m.TS)

		extID := firstNonEmpty(m.ClientMsgID, m.TS)
		if extID != "" {
			extID = "slack:" + extID
		} else {
			extID = deterministicMessageID("slack", arch.ThreadKey, sentAt, senderID, m.Text, i)
		}

		senderType := "contact"
		if m.Subtype == "channel_join" || m.Subtype == "channel_leave" {
			senderType = "system"
		}
		arch.Messages = append(arch.Messages, parsedChatMessage{
			ExternalID: extID,
			SenderID:   senderID,
			SenderName: senderName,
			SenderType: senderType,
			Content:    m.Text,
			SentAt:     sentAt,
		})
	}
	return arch, nil
}

// --- Timestamp & Utility Helpers ---

func parseWhatsAppTimestamp(raw string) time.Time {
	s := strings.TrimSpace(strings.ReplaceAll(raw, "\u202f", " "))
	layouts := []string{
		"02/01/2006, 15:04:05",
		"02/01/2006, 15:04",
		"2/1/2006, 15:04:05",
		"2/1/2006, 15:04",
		"01/02/2006, 15:04:05",
		"01/02/2006, 15:04",
		"1/2/06, 3:04 PM",
		"1/2/06, 3:04:05 PM",
		"1/2/06, 15:04",
		"02/01/06, 15:04",
		"2006-01-02, 15:04:05",
		"2006-01-02 15:04:05",
		"2006/01/02, 15:04:05",
		"2006/01/02 15:04:05",
		"2006/1/2 15:04:05",
		"2006/1/2, 15:04",
	}
	for _, layout := range layouts {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC()
		}
	}
	return parseFlexibleTimestamp(s)
}

func parseFlexibleTimestamp(raw string) time.Time {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Now().UTC()
	}
	if n, err := strconv.ParseInt(s, 10, 64); err == nil {
		if n > 1e12 {
			return time.UnixMilli(n).UTC()
		}
		return time.Unix(n, 0).UTC()
	}
	if f, err := strconv.ParseFloat(s, 64); err == nil && f > 1e8 {
		sec := int64(f)
		nsec := int64((f - float64(sec)) * 1e9)
		return time.Unix(sec, nsec).UTC()
	}
	layouts := []string{
		time.RFC3339Nano,
		time.RFC3339,
		"2006-01-02T15:04:05",
		"2006-01-02 15:04:05",
		"2006/01/02 15:04:05",
		"2006-01-02 15:04",
	}
	for _, layout := range layouts {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC()
		}
	}
	return time.Now().UTC()
}

func parseSlackTS(ts string) time.Time {
	ts = strings.TrimSpace(ts)
	if ts == "" {
		return time.Now().UTC()
	}
	parts := strings.SplitN(ts, ".", 2)
	sec, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil {
		return parseFlexibleTimestamp(ts)
	}
	var nsec int64
	if len(parts) == 2 {
		frac := parts[1]
		for len(frac) < 9 {
			frac += "0"
		}
		if len(frac) > 9 {
			frac = frac[:9]
		}
		if v, err := strconv.ParseInt(frac, 10, 64); err == nil {
			nsec = v
		}
	}
	return time.Unix(sec, nsec).UTC()
}

func resolveThreadKey(format, explicit, rawID, title string) string {
	if t := strings.TrimSpace(explicit); t != "" {
		return t
	}
	if id := strings.TrimSpace(rawID); id != "" {
		return format + ":" + id
	}
	base := normalizeSlugToken(title)
	if base == "" {
		base = "default"
	}
	return format + ":" + base + ":" + shortSHA256(format+"|"+strings.TrimSpace(title))[:8]
}

func deterministicMessageID(prefix, threadKey string, sentAt time.Time, sender, content string, index int) string {
	payload := fmt.Sprintf("%s|%s|%d|%s|%s|%d", prefix, threadKey, sentAt.UTC().Unix(), sender, content, index)
	return prefix + ":" + shortSHA256(payload)[:24]
}

func shortSHA256(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func normalizeSlugToken(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	var sb strings.Builder
	prevDash := false
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			sb.WriteRune(r)
			prevDash = false
		} else if sb.Len() > 0 && !prevDash {
			sb.WriteByte('-')
			prevDash = true
		}
	}
	return strings.Trim(sb.String(), "-")
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func jsonAnyString(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return strings.TrimSpace(x)
	case float64:
		if x == float64(int64(x)) {
			return strconv.FormatInt(int64(x), 10)
		}
		return strconv.FormatFloat(x, 'f', -1, 64)
	case int64:
		return strconv.FormatInt(x, 10)
	case int:
		return strconv.Itoa(x)
	case json.Number:
		return x.String()
	default:
		return strings.TrimSpace(fmt.Sprint(x))
	}
}
