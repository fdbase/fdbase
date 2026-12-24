package meetings

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// ServiceOption customizes optional dependencies on Service.
type ServiceOption func(*Service)

// WithAudioDeleter attaches a callback invoked by PurgeExpiredRaw / DeleteMeeting to delete stored audio blobs.
func WithAudioDeleter(fn AudioDeleter) ServiceOption {
	return func(s *Service) {
		s.audioDeleter = fn
	}
}

// WithEnhancer attaches an optional external/local LLM Enhancer.
// When omitted, Service uses the built-in zero-API-Key deterministic structured enhancer.
func WithEnhancer(e Enhancer) ServiceOption {
	return func(s *Service) {
		s.enhancer = e
	}
}

// WithASRClient attaches an OpenAI-compatible ASRClient for audio/video transcription.
func WithASRClient(c ASRClient) ServiceOption {
	return func(s *Service) {
		s.asrClient = c
	}
}

// WithASRResolver attaches a dynamic per-organization ASR fallback resolver (e.g., Model Gateway).
func WithASRResolver(fn ASRResolver) ServiceOption {
	return func(s *Service) {
		s.asrResolver = fn
	}
}

// WithChunkIndex attaches an optional ChunkIndexStore backend (e.g. ext-rag-pgvector).
func WithChunkIndex(store contracts.ChunkIndexStore) ServiceOption {
	return func(s *Service) {
		s.chunkIndex = store
		s.chunkIndexSet = true
	}
}

const (
	defaultPurgeRawBatchLimit = 100
	maxPurgeRawBatchLimit     = 500
)

// Service implements mod-meetings business logic: Audio & Context Ingest, dual-ink co-writing,
// scene templates, intelligent chapters/keywords, speaker analytics, attachments, cross-meeting Recipes,
// compliance burn_24h/burn_7d raw purging, and optional RAG KB indexing.
type Service struct {
	pool *pgxpool.Pool
	bus  drivers.EventBus

	mu              sync.RWMutex
	enhancer        Enhancer
	audioDeleter    AudioDeleter
	asrClient       ASRClient
	asrResolver     ASRResolver
	chunkIndex      contracts.ChunkIndexStore
	chunkIndexSet   bool
	resolvers       *extruntime.ResolverRegistry
	purgeBatchLimit int
}

// NewService constructs a mod-meetings Service backed by PG17 pgxpool and optional EventBus.
func NewService(pool *pgxpool.Pool, bus drivers.EventBus, opts ...ServiceOption) *Service {
	s := &Service{
		pool: pool,
		bus:  bus,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}
	return s
}

// SetASRClient attaches or replaces the static ASRClient used by TranscribeAndIngest / TranscribeAudio.
func (s *Service) SetASRClient(c ASRClient) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.asrClient = c
	s.mu.Unlock()
}

// SetASRResolver attaches or replaces the dynamic per-org ASR fallback resolver.
func (s *Service) SetASRResolver(fn ASRResolver) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.asrResolver = fn
	s.mu.Unlock()
}

// SetEnhancer attaches or replaces the optional LLM Enhancer used by EnhanceMeeting.
func (s *Service) SetEnhancer(e Enhancer) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.enhancer = e
	s.mu.Unlock()
}

// SetAudioDeleter attaches or replaces the AudioDeleter callback used by PurgeExpiredRaw.
func (s *Service) SetAudioDeleter(fn AudioDeleter) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.audioDeleter = fn
	s.mu.Unlock()
}

// SetPurgeBatchLimit overrides the per-batch SQL LIMIT used by PurgeExpiredRaw (default 100, max 500).
func (s *Service) SetPurgeBatchLimit(limit int) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.purgeBatchLimit = limit
	s.mu.Unlock()
}

// SetChunkIndex attaches (or detaches when nil) an optional ChunkIndexStore backend.
func (s *Service) SetChunkIndex(store contracts.ChunkIndexStore) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.chunkIndex = store
	s.chunkIndexSet = true
	s.mu.Unlock()
}

func (s *Service) resolveChunkIndex() contracts.ChunkIndexStore {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	ci := s.chunkIndex
	s.mu.RUnlock()
	return ci
}

// ResolveASR returns the active ASRClient and diagnostic ASRStatus for orgID.
// Priority: static FDBASE_ASR_URL client -> org Model Gateway OpenAI-compatible provider -> unconfigured.
func (s *Service) ResolveASR(ctx context.Context, orgID string) (ASRClient, ASRStatus) {
	if s == nil {
		return nil, ASRStatus{
			Configured: false,
			Source:     "unconfigured",
			Hint:       "请配置环境变量 FDBASE_ASR_URL（如本地 FunASR / Faster-Whisper / OpenAI Whisper）或在模型网关添加兼容接口；也可直接导入 .srt/.vtt 字幕。",
		}
	}
	s.mu.RLock()
	staticClient := s.asrClient
	resolver := s.asrResolver
	s.mu.RUnlock()

	if staticClient != nil {
		model := DefaultASRModel
		if oc, ok := staticClient.(*OpenAICompatibleASRClient); ok && oc.Model() != "" {
			model = oc.Model()
		}
		return staticClient, ASRStatus{
			Configured:   true,
			Source:       "env",
			Model:        model,
			ProviderName: "FDBASE_ASR_URL",
		}
	}
	if resolver != nil && strings.TrimSpace(orgID) != "" {
		if c, st, err := resolver(ctx, orgID); err == nil && c != nil {
			st.Configured = true
			if st.Source == "" {
				st.Source = "gateway"
			}
			return c, st
		}
	}
	return nil, ASRStatus{
		Configured: false,
		Source:     "unconfigured",
		Hint:       "未检测到语音转写服务（FDBASE_ASR_URL 或兼容模型网关）。录音已安全保存，支持立即播放；您可随时配置 ASR 后重试转写，或直接上传 .srt/.vtt 字幕。",
	}
}

// TranscribeAudio is a convenience alias for TranscribeAndIngest.
func (s *Service) TranscribeAudio(ctx context.Context, in TranscribeInput) (*Meeting, error) {
	return s.TranscribeAndIngest(ctx, in)
}

// TranscribeAndIngest enforces recording consent (consent_ack_at), personal-space isolation,
// and voiceprint compliance guardrails before sending audio/video bytes to the resolved ASRClient,
// then persists the millisecond-timestamped transcript into `meetings` and indexes polymorphic `ext:meetings` chunks.
func (s *Service) TranscribeAndIngest(ctx context.Context, in TranscribeInput) (*Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if in.EnableCrossMeetingVoiceprint {
		return nil, ErrVoiceprintForbidden
	}

	spaceID := strings.TrimSpace(in.SpaceID)
	if _, err := uuid.Parse(spaceID); err != nil {
		return nil, fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, in.SpaceID)
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		return nil, fmt.Errorf("%w: title is required", ErrInvalidInput)
	}
	if len(in.Audio) == 0 {
		return nil, fmt.Errorf("%w: audio bytes are required", ErrInvalidInput)
	}

	source := strings.TrimSpace(in.Source)
	if source == "" {
		source = SourceUpload
	}
	if !isValidSource(source) {
		return nil, fmt.Errorf("%w: unsupported source %q", ErrInvalidInput, source)
	}
	retention := strings.TrimSpace(in.RetentionPolicy)
	if retention == "" {
		retention = RetentionKeep
	}
	if !isValidRetentionPolicy(retention) {
		return nil, fmt.Errorf("%w: unsupported retention_policy %q", ErrInvalidInput, retention)
	}
	consentMode := strings.TrimSpace(in.ConsentMode)
	if consentMode == "" {
		consentMode = ConsentExplicitBanner
	}
	if !isValidConsentMode(consentMode) {
		return nil, fmt.Errorf("%w: unsupported consent_mode %q", ErrInvalidInput, consentMode)
	}

	now := time.Now().UTC()
	if in.Now != nil && !in.Now.IsZero() {
		now = in.Now.UTC()
	}
	var consentAckAt *time.Time
	if in.ConsentAckAt != nil && !in.ConsentAckAt.IsZero() {
		t := in.ConsentAckAt.UTC()
		consentAckAt = &t
	} else if in.ConsentAck {
		t := now
		consentAckAt = &t
	}
	if consentAckAt == nil {
		return nil, ErrConsentRequired
	}

	var dbOrgID, dbSpaceSlug string
	if err := s.pool.QueryRow(ctx, `
		SELECT org_id::text, slug FROM spaces WHERE id = $1::uuid
	`, spaceID).Scan(&dbOrgID, &dbSpaceSlug); err != nil {
		if err == pgx.ErrNoRows {
			return nil, fmt.Errorf("%w: space %q", ErrNotFound, spaceID)
		}
		return nil, fmt.Errorf("meetings: lookup space %s: %w", spaceID, err)
	}
	if err := ValidatePersonalIsolation(source, dbSpaceSlug, in.IsPersonalDevice, in.AllowSharedSpace); err != nil {
		return nil, err
	}

	orgID := strings.TrimSpace(in.OrgID)
	if orgID == "" {
		orgID = dbOrgID
	}
	spaceSlug := strings.TrimSpace(in.SpaceSlug)
	if spaceSlug == "" {
		spaceSlug = dbSpaceSlug
	}

	asrClient, _ := s.ResolveASR(ctx, orgID)
	if asrClient == nil {
		return nil, ErrASRNotConfigured
	}

	asrRes, err := asrClient.Transcribe(ctx, TranscribeRequest{
		Filename: in.Filename,
		MimeType: in.MimeType,
		Audio:    in.Audio,
		Language: in.Language,
		Prompt:   in.Prompt,
		Hotwords: in.Hotwords,
	})
	if err != nil {
		return nil, err
	}
	if asrRes == nil || len(asrRes.Segments) == 0 {
		return nil, fmt.Errorf("%w: ASR returned empty transcript segments", ErrASRFailed)
	}

	structuredPayload, err := json.Marshal(struct {
		DurationSec int                 `json:"duration_sec"`
		DurationMS  int64               `json:"duration_ms"`
		Segments    []TranscriptSegment `json:"segments"`
	}{
		DurationSec: asrRes.DurationSec,
		DurationMS:  asrRes.DurationMS,
		Segments:    asrRes.Segments,
	})
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal ASR transcript segments: %w", err)
	}

	audioFilename := firstNonEmpty(in.AudioFilename, in.Filename)
	audioMime := firstNonEmpty(in.AudioMimeType, in.MimeType)
	audioSize := in.AudioSizeBytes
	if audioSize <= 0 {
		audioSize = int64(len(in.Audio))
	}

	mtg, err := s.IngestTranscript(ctx, IngestInput{
		OrgID:                        orgID,
		SpaceID:                      spaceID,
		SpaceSlug:                    spaceSlug,
		Title:                        title,
		Source:                       source,
		Status:                       StatusReady,
		StageMessage:                 "转写完成",
		ASRModel:                     asrRes.Model,
		AudioFileID:                  in.AudioFileID,
		AudioFilename:                audioFilename,
		AudioMimeType:                audioMime,
		AudioSizeBytes:               audioSize,
		TranscriptMDPath:             in.TranscriptMDPath,
		TranscriptRaw:                string(structuredPayload),
		Format:                       FormatJSON,
		UserNotesMD:                  in.UserNotesMD,
		TemplateKey:                  in.TemplateKey,
		ConsentMode:                  consentMode,
		ConsentAck:                   true,
		ConsentAckAt:                 consentAckAt,
		RetentionPolicy:              retention,
		DurationSec:                  asrRes.DurationSec,
		CreatedBy:                    in.CreatedBy,
		IsPersonalDevice:             in.IsPersonalDevice,
		AllowSharedSpace:             in.AllowSharedSpace,
		EnableCrossMeetingVoiceprint: in.EnableCrossMeetingVoiceprint,
		Now:                          &now,
	})
	if err != nil {
		return nil, err
	}
	if in.AutoEnhance {
		if enhanced, eErr := s.EnhanceMeetingWithOptions(ctx, mtg.ID, EnhanceOptions{
			TemplateKey: in.TemplateKey,
		}); eErr == nil && enhanced != nil {
			return enhanced, nil
		}
	}
	return mtg, nil
}

const meetingSelectColumns = `
	m.id::text, m.org_id::text, m.space_id::text, sp.slug,
	m.title, m.source,
	m.status, m.progress_pct, m.stage_message, m.error_message, m.asr_model,
	m.audio_file_id::text, COALESCE(m.audio_file_uri, ''), COALESCE(m.target_table_uri, ''),
	m.audio_filename, m.audio_mime_type, m.audio_size_bytes,
	m.transcript_md_path, m.transcript_md, m.user_notes_md, m.enhanced_md,
	m.summary_json, m.action_items, m.segments_json, m.chapters_json, m.keywords_json,
	m.template_key, m.project_id::text,
	m.consent_mode, m.consent_ack_at, m.retention_policy, m.purge_raw_at, m.raw_purged_at,
	m.duration_sec, m.created_by::text, m.created_at, m.updated_at
`

// ListMeetings lists meetings belonging to a space ordered newest-first. Always returns a non-nil slice.
func (s *Service) ListMeetings(ctx context.Context, spaceID string, limit, offset int) ([]Meeting, error) {
	return s.ListMeetingsFiltered(ctx, spaceID, ListMeetingsFilter{Limit: limit, Offset: offset})
}

// MeetingSearchHit is a lightweight projection returned by SearchMeetingsCompact to avoid
// transferring multi-megabyte raw transcripts and diarization segments during global search.
type MeetingSearchHit struct {
	ID          string
	SpaceID     string
	SpaceSlug   string
	Title       string
	Source      string
	DurationSec int
	Snippet     string
	UpdatedAt   time.Time
}

// SearchMeetingsCompact searches meetings across allowed spaceIDs using bounded SQL filtering
// and a truncated snippet projection (never transferring full transcript_md/segments_json blobs).
func (s *Service) SearchMeetingsCompact(ctx context.Context, spaceIDs []string, query string, limit int) ([]MeetingSearchHit, error) {
	if s == nil || s.pool == nil || len(spaceIDs) == 0 {
		return []MeetingSearchHit{}, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	validSpaces := make([]string, 0, len(spaceIDs))
	for _, sid := range spaceIDs {
		sid = strings.TrimSpace(sid)
		if _, err := uuid.Parse(sid); err == nil {
			validSpaces = append(validSpaces, sid)
		}
	}
	if len(validSpaces) == 0 {
		return []MeetingSearchHit{}, nil
	}
	if limit <= 0 {
		limit = 12
	}
	if limit > 50 {
		limit = 50
	}

	b := db.NewBuilder()
	b.WriteString(`SELECT m.id::text, m.space_id::text, sp.slug, m.title, m.source, m.duration_sec,
		LEFT(COALESCE(NULLIF(m.enhanced_md, ''), NULLIF(m.user_notes_md, ''), m.transcript_md, ''), 400),
		m.updated_at
		FROM meetings m
		JOIN spaces sp ON sp.id = m.space_id
		WHERE m.space_id = ANY(`)
	b.WriteArg(validSpaces)
	b.WriteString(`::uuid[])`)

	if q := strings.TrimSpace(query); q != "" {
		like := "%" + q + "%"
		b.WriteString(` AND (m.title ILIKE `)
		b.WriteArg(like)
		b.WriteString(` OR m.enhanced_md ILIKE `)
		b.WriteArg(like)
		b.WriteString(` OR m.user_notes_md ILIKE `)
		b.WriteArg(like)
		b.WriteString(` OR LEFT(m.transcript_md, 16384) ILIKE `)
		b.WriteArg(like)
		b.WriteString(`)`)
	}
	b.WriteString(` ORDER BY m.updated_at DESC, m.id DESC LIMIT `)
	b.WriteArg(limit)

	sqlStr, args := b.Build()
	rows, err := s.pool.Query(ctx, sqlStr, args...)
	if err != nil {
		return nil, fmt.Errorf("meetings: search compact: %w", err)
	}
	defer rows.Close()

	out := make([]MeetingSearchHit, 0, limit)
	for rows.Next() {
		var h MeetingSearchHit
		if err := rows.Scan(&h.ID, &h.SpaceID, &h.SpaceSlug, &h.Title, &h.Source, &h.DurationSec, &h.Snippet, &h.UpdatedAt); err != nil {
			return nil, fmt.Errorf("meetings: scan compact hit: %w", err)
		}
		out = append(out, h)
	}
	return out, rows.Err()
}

// ListMeetingsFiltered lists meetings in a space with optional search query, status, and speaker filters.
func (s *Service) ListMeetingsFiltered(ctx context.Context, spaceID string, filter ListMeetingsFilter) ([]Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(spaceID)); err != nil {
		return nil, fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, spaceID)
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

	b := db.NewBuilder()
	b.WriteString(`SELECT ` + meetingSelectColumns + `
		FROM meetings m
		JOIN spaces sp ON sp.id = m.space_id
		WHERE m.space_id = `)
	b.WriteArg(spaceID)
	b.WriteString(`::uuid`)

	if st := strings.TrimSpace(filter.Status); st != "" {
		b.WriteString(` AND m.status = `)
		b.WriteArg(st)
	}
	if q := strings.TrimSpace(filter.Query); q != "" {
		like := "%" + q + "%"
		b.WriteString(` AND (m.title ILIKE `)
		b.WriteArg(like)
		b.WriteString(` OR m.transcript_md ILIKE `)
		b.WriteArg(like)
		b.WriteString(` OR m.enhanced_md ILIKE `)
		b.WriteArg(like)
		b.WriteString(` OR m.user_notes_md ILIKE `)
		b.WriteArg(like)
		b.WriteString(`)`)
	}
	if spk := strings.TrimSpace(filter.Speaker); spk != "" {
		like := "%" + spk + "%"
		b.WriteString(` AND (m.summary_json::text ILIKE `)
		b.WriteArg(like)
		b.WriteString(` OR m.segments_json::text ILIKE `)
		b.WriteArg(like)
		b.WriteString(`)`)
	}

	b.WriteString(` ORDER BY m.created_at DESC, m.id DESC LIMIT `)
	b.WriteArg(limit)
	b.WriteString(` OFFSET `)
	b.WriteArg(offset)

	sqlStr, args := b.Build()
	rows, err := s.pool.Query(ctx, sqlStr, args...)
	if err != nil {
		return nil, fmt.Errorf("meetings: list meetings: %w", err)
	}
	defer rows.Close()

	out := make([]Meeting, 0)
	for rows.Next() {
		m, err := scanMeetingRow(rows)
		if err != nil {
			return nil, fmt.Errorf("meetings: scan meeting: %w", err)
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("meetings: iterate meetings: %w", err)
	}
	return out, nil
}

// GetMeeting fetches a single meeting by ID along with its attachments.
func (s *Service) GetMeeting(ctx context.Context, id string) (*Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(id)); err != nil {
		return nil, fmt.Errorf("%w: invalid meeting id %q", ErrInvalidInput, id)
	}

	row := s.pool.QueryRow(ctx, `
		SELECT `+meetingSelectColumns+`
		FROM meetings m
		JOIN spaces sp ON sp.id = m.space_id
		WHERE m.id = $1::uuid
	`, id)

	m, err := scanMeetingRow(row)
	if err != nil {
		if err == pgx.ErrNoRows {
			return nil, fmt.Errorf("%w: meeting %q", ErrNotFound, id)
		}
		return nil, fmt.Errorf("meetings: get meeting %s: %w", id, err)
	}
	if atts, aErr := s.ListAttachments(ctx, m.ID); aErr == nil {
		m.Attachments = atts
	} else {
		m.Attachments = []Attachment{}
	}
	return &m, nil
}

// UpdateUserNotes persists the user's black handwritten anchor notes (`user_notes_md`)
// without altering transcript_md or enhanced_md, and refreshes polymorphic search chunks.
func (s *Service) UpdateUserNotes(ctx context.Context, id, userNotesMD string) (*Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(id)); err != nil {
		return nil, fmt.Errorf("%w: invalid meeting id %q", ErrInvalidInput, id)
	}

	now := time.Now().UTC()
	tag, err := s.pool.Exec(ctx, `
		UPDATE meetings
		SET user_notes_md = $2, updated_at = $3
		WHERE id = $1::uuid
	`, id, userNotesMD, now)
	if err != nil {
		return nil, fmt.Errorf("meetings: update user_notes_md: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return nil, fmt.Errorf("%w: meeting %q", ErrNotFound, id)
	}

	m, err := s.GetMeeting(ctx, id)
	if err != nil {
		return nil, err
	}
	if err := s.indexMeetingChunks(ctx, m); err != nil {
		return nil, err
	}
	return m, nil
}

// EnhanceMeeting executes structured dual-ink enhancement with an optional custom template rule ID.
func (s *Service) EnhanceMeeting(ctx context.Context, id, templateID string) (*Meeting, error) {
	return s.EnhanceMeetingWithOptions(ctx, id, EnhanceOptions{
		TemplateID: templateID,
	})
}

// EnhanceMeetingWithOptions executes dual-ink structured AI enhancement: combines user handwritten
// anchors (`user_notes_md`), millisecond transcript segments, parsed meeting attachments, and
// either a built-in scene template (`general`/`sales`/`review`/`interview`/`weekly`) or custom
// `meeting_rules(kind='template')` to produce `enhanced_md`, `summary_json`, `chapters`,
// `keywords`, and `action_items`.
//
// Invariant: switching templates NEVER overwrites or mutates `user_notes_md`, and preserves
// completed statuses and push targets on matching action items.
func (s *Service) EnhanceMeetingWithOptions(ctx context.Context, id string, opts EnhanceOptions) (*Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	m, err := s.GetMeeting(ctx, id)
	if err != nil {
		return nil, err
	}

	ruleID := strings.TrimSpace(firstNonEmpty(opts.RuleID, opts.TemplateID))
	templateKey := strings.ToLower(strings.TrimSpace(opts.TemplateKey))

	// Allow callers to pass a built-in template key in TemplateID for convenience.
	if ruleID != "" && templateKey == "" && IsValidTemplateKey(ruleID) {
		templateKey = strings.ToLower(ruleID)
		ruleID = ""
	}
	if templateKey == "" {
		templateKey = strings.ToLower(strings.TrimSpace(m.TemplateKey))
	}
	if templateKey == "" {
		templateKey = TemplateGeneral
	}
	builtinTpl, ok := LookupBuiltinTemplate(templateKey)
	if !ok {
		return nil, fmt.Errorf("%w: unsupported template_key %q", ErrInvalidInput, templateKey)
	}

	var tpl *MeetingRule
	if ruleID != "" {
		r, err := s.getRule(ctx, ruleID)
		if err != nil {
			return nil, err
		}
		if r.Kind != RuleKindTemplate {
			return nil, fmt.Errorf("%w: rule %q has kind %q, expected %q", ErrInvalidInput, ruleID, r.Kind, RuleKindTemplate)
		}
		tpl = r
	}

	includeAttachments := true
	if opts.IncludeAttachments != nil {
		includeAttachments = *opts.IncludeAttachments
	}
	var atts []Attachment
	if includeAttachments {
		atts = m.Attachments
	}

	req := EnhanceRequest{
		Meeting:            *m,
		Template:           tpl,
		BuiltinTemplate:    builtinTpl,
		TemplateKey:        templateKey,
		Attachments:        atts,
		IncludeAttachments: includeAttachments,
	}

	baseline := deterministicEnhanceReq(req)
	s.mu.RLock()
	enhancer := s.enhancer
	s.mu.RUnlock()

	var out *EnhanceOutput
	if enhancer != nil {
		if llmOut, llmErr := enhancer.Enhance(ctx, req); llmErr == nil && llmOut != nil && strings.TrimSpace(llmOut.EnhancedMD) != "" {
			out = mergeEnhanceWithBaseline(*m, tpl, builtinTpl, llmOut, baseline)
		}
	}
	if out == nil {
		out = baseline
	}

	// Preserve existing completed statuses & push targets on matching action items across re-enhancements.
	if len(m.ActionItems) > 0 && len(out.ActionItems) > 0 {
		prevByID := make(map[string]ActionItem, len(m.ActionItems))
		prevByTitle := make(map[string]ActionItem, len(m.ActionItems))
		for _, prev := range m.ActionItems {
			if prev.ID != "" {
				prevByID[prev.ID] = prev
			}
			prevByTitle[strings.ToLower(strings.TrimSpace(prev.Title))] = prev
		}
		for idx := range out.ActionItems {
			prev, found := prevByID[out.ActionItems[idx].ID]
			if !found {
				prev, found = prevByTitle[strings.ToLower(strings.TrimSpace(out.ActionItems[idx].Title))]
			}
			if found {
				if prev.Status == "done" {
					out.ActionItems[idx].Status = "done"
				}
				if len(prev.PushedTargets) > 0 && len(out.ActionItems[idx].PushedTargets) == 0 {
					out.ActionItems[idx].PushedTargets = prev.PushedTargets
				}
			}
		}
	}

	if out.ActionItems == nil {
		out.ActionItems = []ActionItem{}
	}
	if out.Chapters == nil {
		out.Chapters = []Chapter{}
	}
	if out.Keywords == nil {
		out.Keywords = []Keyword{}
	}
	out.Summary = normalizeSummaryData(out.Summary)
	out.Summary.TemplateKey = templateKey

	summaryBytes, err := json.Marshal(out.Summary)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal summary_json: %w", err)
	}
	actionsBytes, err := json.Marshal(out.ActionItems)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal action_items: %w", err)
	}
	chaptersBytes, err := json.Marshal(out.Chapters)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal chapters_json: %w", err)
	}
	keywordsBytes, err := json.Marshal(out.Keywords)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal keywords_json: %w", err)
	}

	now := time.Now().UTC()
	// CRITICAL: user_notes_md is intentionally NOT in the SET clause — template switching never loses handwritten notes.
	if _, err := s.pool.Exec(ctx, `
		UPDATE meetings
		SET enhanced_md = $2,
		    summary_json = $3::jsonb,
		    action_items = $4::jsonb,
		    chapters_json = $5::jsonb,
		    keywords_json = $6::jsonb,
		    template_key = $7,
		    updated_at = $8
		WHERE id = $1::uuid
	`, m.ID, out.EnhancedMD, string(summaryBytes), string(actionsBytes), string(chaptersBytes), string(keywordsBytes), templateKey, now); err != nil {
		return nil, fmt.Errorf("meetings: update enhanced notes: %w", err)
	}

	updated, err := s.GetMeeting(ctx, m.ID)
	if err != nil {
		return nil, err
	}
	if err := s.indexMeetingChunks(ctx, updated); err != nil {
		return nil, err
	}

	s.publishEvent(ctx, "ext.meetings.enhanced", updated.OrgID, updated.SpaceID, updated.SourceURI, map[string]any{
		"meeting_id":        updated.ID,
		"template_id":       ruleID,
		"template_key":      templateKey,
		"chapter_count":     len(updated.Chapters),
		"keyword_count":     len(updated.Keywords),
		"action_item_count": len(updated.ActionItems),
	})
	return updated, nil
}

// UpdateActionItem updates or toggles completion status on a single action item inside a meeting's
// structured `action_items` JSONB array without modifying `user_notes_md` or `transcript_md`.
func (s *Service) UpdateActionItem(ctx context.Context, meetingID, actionItemID string, in UpdateActionItemInput) (*Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	actionItemID = strings.TrimSpace(actionItemID)
	if actionItemID == "" {
		return nil, fmt.Errorf("%w: action_item_id is required", ErrInvalidInput)
	}

	m, err := s.GetMeeting(ctx, meetingID)
	if err != nil {
		return nil, err
	}

	foundIdx := -1
	for i := range m.ActionItems {
		if m.ActionItems[i].ID == actionItemID {
			foundIdx = i
			break
		}
	}
	if foundIdx < 0 {
		return nil, fmt.Errorf("%w: action item %q", ErrNotFound, actionItemID)
	}

	item := m.ActionItems[foundIdx]
	if in.Status != nil {
		st := strings.ToLower(strings.TrimSpace(*in.Status))
		if st != "open" && st != "done" {
			return nil, fmt.Errorf("%w: status must be 'open' or 'done', got %q", ErrInvalidInput, *in.Status)
		}
		item.Status = st
	}
	if in.Title != nil {
		title := strings.TrimSpace(*in.Title)
		if title == "" {
			return nil, fmt.Errorf("%w: action item title cannot be empty", ErrInvalidInput)
		}
		item.Title = title
	}
	if in.Owner != nil {
		item.Owner = strings.TrimSpace(*in.Owner)
	}
	if in.DueDate != nil {
		item.DueDate = strings.TrimSpace(*in.DueDate)
	}
	if in.Priority != nil {
		prio := strings.ToLower(strings.TrimSpace(*in.Priority))
		if prio != "high" && prio != "medium" && prio != "low" {
			return nil, fmt.Errorf("%w: priority must be high|medium|low, got %q", ErrInvalidInput, *in.Priority)
		}
		item.Priority = prio
	}
	m.ActionItems[foundIdx] = item

	actionsBytes, err := json.Marshal(m.ActionItems)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal action_items: %w", err)
	}

	now := time.Now().UTC()
	if _, err := s.pool.Exec(ctx, `
		UPDATE meetings
		SET action_items = $2::jsonb, updated_at = $3
		WHERE id = $1::uuid
	`, m.ID, string(actionsBytes), now); err != nil {
		return nil, fmt.Errorf("meetings: update action_items: %w", err)
	}

	updated, err := s.GetMeeting(ctx, m.ID)
	if err != nil {
		return nil, err
	}
	_ = s.indexMeetingChunks(ctx, updated)
	s.publishEvent(ctx, "ext.meetings.action_item.updated", updated.OrgID, updated.SpaceID, updated.SourceURI, map[string]any{
		"meeting_id":     updated.ID,
		"action_item_id": item.ID,
		"status":         item.Status,
	})
	return updated, nil
}

// RunRecipe executes a cross-meeting Recipe (`meeting_rules(kind='recipe')`) over multiple historical
// meetings, extracting unified action items and returning standard staged diff rows ready for
// multi-dimensional table `batches/propose` confirmation.
func (s *Service) RunRecipe(ctx context.Context, recipeID string, meetingIDs []string) (*RecipeRunResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(meetingIDs) == 0 {
		return nil, fmt.Errorf("%w: at least one meeting_id is required", ErrInvalidInput)
	}

	var recipe *MeetingRule
	recipeName := "Cross-Meeting Action Items"
	targetTableID := ""
	if rid := strings.TrimSpace(recipeID); rid != "" {
		r, err := s.getRule(ctx, rid)
		if err != nil {
			return nil, err
		}
		if r.Kind != RuleKindRecipe {
			return nil, fmt.Errorf("%w: rule %q has kind %q, expected %q", ErrInvalidInput, rid, r.Kind, RuleKindRecipe)
		}
		if !r.Enabled {
			return nil, fmt.Errorf("%w: recipe %q is disabled", ErrInvalidInput, rid)
		}
		recipe = r
		recipeName = r.Name
		targetTableID = r.TargetTableID
	}

	uniqueIDs := make([]string, 0, len(meetingIDs))
	seenMID := make(map[string]struct{}, len(meetingIDs))
	for _, rawID := range meetingIDs {
		mid := strings.TrimSpace(rawID)
		if mid == "" {
			continue
		}
		if _, err := uuid.Parse(mid); err != nil {
			return nil, fmt.Errorf("%w: invalid meeting_id %q", ErrInvalidInput, rawID)
		}
		if _, ok := seenMID[mid]; !ok {
			seenMID[mid] = struct{}{}
			uniqueIDs = append(uniqueIDs, mid)
		}
	}
	if len(uniqueIDs) == 0 {
		return nil, fmt.Errorf("%w: no valid meeting_ids provided", ErrInvalidInput)
	}

	allItems := make([]ActionItem, 0)
	proposedRows := make([]RecipeDiffRow, 0)
	seenItemKey := make(map[string]struct{})
	var summarySB strings.Builder
	fmt.Fprintf(&summarySB, "# Recipe: %s\n\n", recipeName)

	for _, mid := range uniqueIDs {
		m, err := s.GetMeeting(ctx, mid)
		if err != nil {
			return nil, err
		}
		items := m.ActionItems
		if len(items) == 0 {
			out := deterministicEnhance(*m, nil)
			items = out.ActionItems
		}

		fmt.Fprintf(&summarySB, "## %s (%d action items)\n", m.Title, len(items))
		for _, item := range items {
			if item.MeetingID == "" {
				item.MeetingID = m.ID
			}
			if item.MeetingTitle == "" {
				item.MeetingTitle = m.Title
			}
			if item.SourceURI == "" {
				if item.StartMS > 0 {
					item.SourceURI = BuildMeetingURIWithMS(m.SpaceSlug, m.ID, item.StartMS)
				} else {
					item.SourceURI = BuildMeetingURI(m.SpaceSlug, m.ID, item.Timestamp)
				}
			}
			if item.Status == "" {
				item.Status = "open"
			}
			if item.Priority == "" {
				item.Priority = "medium"
			}
			if item.Confidence == 0 {
				item.Confidence = 0.88
			}

			if recipe != nil && !matchesRecipeFilter(recipe.PromptTemplate, item) {
				continue
			}

			dedupeKey := m.ID + "|" + strings.ToLower(strings.TrimSpace(item.Title))
			if _, dup := seenItemKey[dedupeKey]; dup {
				continue
			}
			seenItemKey[dedupeKey] = struct{}{}

			allItems = append(allItems, item)

			anchor := ""
			if item.StartMS > 0 {
				anchor = fmt.Sprintf("t=%d", item.StartMS)
			} else if item.Timestamp != "" {
				anchor = "t=" + item.Timestamp
			}
			prov := CellProvenance{
				URI:        item.SourceURI,
				Anchor:     anchor,
				Confidence: item.Confidence,
			}
			rowData := map[string]any{
				"title":         item.Title,
				"owner":         item.Owner,
				"due_date":      item.DueDate,
				"priority":      item.Priority,
				"status":        item.Status,
				"meeting_id":    m.ID,
				"meeting_title": m.Title,
				"timestamp":     item.Timestamp,
				"source_uri":    item.SourceURI,
			}
			proposedRows = append(proposedRows, RecipeDiffRow{
				MeetingID:    m.ID,
				MeetingTitle: m.Title,
				Action:       "insert",
				Data:         rowData,
				CellSources: map[string]CellProvenance{
					"title":      prov,
					"owner":      prov,
					"due_date":   prov,
					"source_uri": prov,
				},
			})

			fmt.Fprintf(&summarySB, "- **%s**", item.Title)
			if item.Owner != "" {
				fmt.Fprintf(&summarySB, " — Owner: %s", item.Owner)
			}
			if item.DueDate != "" {
				fmt.Fprintf(&summarySB, " (Due: %s)", item.DueDate)
			}
			if item.Timestamp != "" {
				fmt.Fprintf(&summarySB, " [`%s`](%s)", item.Timestamp, item.SourceURI)
			}
			summarySB.WriteString("\n")
		}
		summarySB.WriteString("\n")
	}

	return &RecipeRunResult{
		RecipeID:      strings.TrimSpace(recipeID),
		RecipeName:    recipeName,
		TargetTableID: targetTableID,
		MeetingIDs:    uniqueIDs,
		ActionItems:   allItems,
		ProposedRows:  proposedRows,
		SummaryMD:     strings.TrimSpace(summarySB.String()),
	}, nil
}

// PurgeExpiredRaw enforces `burn_24h` and `burn_7d` retention compliance:
// scans meetings with `purge_raw_at <= now AND raw_purged_at IS NULL` in bounded keyset batches,
// deletes raw audio files via the optional AudioDeleter callback, atomically hard-clears
// `transcript_md`/`segments_json`/`audio_file_id`, sets `raw_purged_at = now`, and re-indexes
// meeting projections so zero raw transcript remains, while preserving `user_notes_md`,
// `enhanced_md`, `summary_json`, `chapters_json`, and `action_items`.
// Errors on individual meetings (such as a failed audio blob deletion) are collected via
// errors.Join without aborting the remaining sweep; both the partial PurgeResult and any
// aggregated error are returned.
func (s *Service) PurgeExpiredRaw(ctx context.Context, now time.Time) (*PurgeResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}

	s.mu.RLock()
	audioDeleter := s.audioDeleter
	batchLimit := s.purgeBatchLimit
	s.mu.RUnlock()
	if batchLimit <= 0 {
		batchLimit = defaultPurgeRawBatchLimit
	}
	if batchLimit > maxPurgeRawBatchLimit {
		batchLimit = maxPurgeRawBatchLimit
	}

	type candidate struct {
		id          string
		orgID       string
		spaceID     string
		audioFileID string
		purgeRawAt  time.Time
	}

	res := &PurgeResult{
		PurgedMeetingIDs: make([]string, 0),
	}
	var (
		errs          []error
		hasCursor     bool
		cursorPurgeAt time.Time
		cursorID      string
	)

	for {
		if err := ctx.Err(); err != nil {
			errs = append(errs, err)
			return res, errors.Join(errs...)
		}

		var (
			rows pgx.Rows
			err  error
		)
		if !hasCursor {
			rows, err = s.pool.Query(ctx, `
				SELECT id::text, org_id::text, space_id::text, audio_file_id::text, purge_raw_at
				FROM meetings
				WHERE purge_raw_at IS NOT NULL
				  AND purge_raw_at <= $1
				  AND raw_purged_at IS NULL
				ORDER BY purge_raw_at ASC, id ASC
				LIMIT $2
			`, now, batchLimit)
		} else {
			rows, err = s.pool.Query(ctx, `
				SELECT id::text, org_id::text, space_id::text, audio_file_id::text, purge_raw_at
				FROM meetings
				WHERE purge_raw_at IS NOT NULL
				  AND purge_raw_at <= $1
				  AND raw_purged_at IS NULL
				  AND (purge_raw_at > $3 OR (purge_raw_at = $3 AND id > $4::uuid))
				ORDER BY purge_raw_at ASC, id ASC
				LIMIT $2
			`, now, batchLimit, cursorPurgeAt, cursorID)
		}
		if err != nil {
			errs = append(errs, fmt.Errorf("meetings: query expired raw meetings: %w", err))
			return res, errors.Join(errs...)
		}

		candidates := make([]candidate, 0, batchLimit)
		scanErr := error(nil)
		for rows.Next() {
			var c candidate
			var audioPtr *string
			if err := rows.Scan(&c.id, &c.orgID, &c.spaceID, &audioPtr, &c.purgeRawAt); err != nil {
				scanErr = fmt.Errorf("meetings: scan expired meeting: %w", err)
				break
			}
			if audioPtr != nil {
				c.audioFileID = *audioPtr
			}
			candidates = append(candidates, c)
		}
		rowsErr := rows.Err()
		rows.Close()
		if scanErr != nil {
			errs = append(errs, scanErr)
			return res, errors.Join(errs...)
		}
		if rowsErr != nil {
			errs = append(errs, fmt.Errorf("meetings: iterate expired meetings: %w", rowsErr))
			return res, errors.Join(errs...)
		}
		if len(candidates) == 0 {
			break
		}

		for _, c := range candidates {
			if err := ctx.Err(); err != nil {
				errs = append(errs, err)
				return res, errors.Join(errs...)
			}

			if c.audioFileID != "" && audioDeleter != nil {
				if err := audioDeleter(ctx, c.spaceID, c.audioFileID); err != nil {
					errs = append(errs, fmt.Errorf("meetings: delete audio file %s for meeting %s: %w", c.audioFileID, c.id, err))
					continue
				}
				res.AudioFilesDeleted++
			}

			purged, err := s.purgeMeetingRawMetadataTx(ctx, c.id, now)
			if err != nil {
				errs = append(errs, err)
				continue
			}
			if !purged {
				continue
			}

			res.PurgedCount++
			res.PurgedMeetingIDs = append(res.PurgedMeetingIDs, c.id)

			m, err := s.GetMeeting(ctx, c.id)
			if err != nil {
				errs = append(errs, fmt.Errorf("meetings: reload purged meeting %s: %w", c.id, err))
				continue
			}
			if err := s.indexMeetingChunks(ctx, m); err != nil {
				errs = append(errs, fmt.Errorf("meetings: reindex purged meeting %s: %w", c.id, err))
			}

			s.publishEvent(ctx, "ext.meetings.raw_purged", c.orgID, c.spaceID, m.SourceURI, map[string]any{
				"meeting_id":         c.id,
				"audio_file_deleted": c.audioFileID != "",
				"raw_purged_at":      now.Format(time.RFC3339),
			})
		}

		if len(candidates) < batchLimit {
			break
		}
		last := candidates[len(candidates)-1]
		hasCursor = true
		cursorPurgeAt = last.purgeRawAt
		cursorID = last.id
	}

	return res, errors.Join(errs...)
}

func (s *Service) purgeMeetingRawMetadataTx(ctx context.Context, meetingID string, now time.Time) (bool, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return false, fmt.Errorf("meetings: begin purge raw tx %s: %w", meetingID, err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Hard-clear raw transcript, structured segments, verbatim chapters/keywords & audio reference;
	// preserve structured summary, action_items, user_notes_md, and enhanced_md.
	tag, err := tx.Exec(ctx, `
		UPDATE meetings
		SET transcript_md = '',
		    transcript_md_path = '',
		    segments_json = '[]'::jsonb,
		    chapters_json = '[]'::jsonb,
		    keywords_json = '[]'::jsonb,
		    audio_file_id = NULL,
		    audio_file_uri = NULL,
		    audio_filename = '',
		    audio_mime_type = '',
		    audio_size_bytes = 0,
		    raw_purged_at = $2,
		    updated_at = $2
		WHERE id = $1::uuid AND raw_purged_at IS NULL
	`, meetingID, now)
	if err != nil {
		return false, fmt.Errorf("meetings: purge raw meeting %s: %w", meetingID, err)
	}
	if err := tx.Commit(ctx); err != nil {
		return false, fmt.Errorf("meetings: commit purge raw tx %s: %w", meetingID, err)
	}
	return tag.RowsAffected() > 0, nil
}

// CreateRule creates a meeting `template` or cross-meeting `recipe` rule in `meeting_rules`.
func (s *Service) CreateRule(ctx context.Context, in CreateRuleInput) (*MeetingRule, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	spaceID := strings.TrimSpace(in.SpaceID)
	if _, err := uuid.Parse(spaceID); err != nil {
		return nil, fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, in.SpaceID)
	}
	kind := strings.TrimSpace(in.Kind)
	if !isValidRuleKind(kind) {
		return nil, fmt.Errorf("%w: rule kind must be 'template' or 'recipe', got %q", ErrInvalidInput, kind)
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return nil, fmt.Errorf("%w: rule name is required", ErrInvalidInput)
	}

	orgID := strings.TrimSpace(in.OrgID)
	if orgID == "" {
		if err := s.pool.QueryRow(ctx, `SELECT org_id::text FROM spaces WHERE id = $1::uuid`, spaceID).Scan(&orgID); err != nil {
			if err == pgx.ErrNoRows {
				return nil, fmt.Errorf("%w: space %q", ErrNotFound, spaceID)
			}
			return nil, fmt.Errorf("meetings: lookup space org for rule: %w", err)
		}
	}

	var targetTableArg, targetTableURIArg any
	if tid := strings.TrimSpace(in.TargetTableID); tid != "" {
		if _, err := uuid.Parse(tid); err != nil {
			return nil, fmt.Errorf("%w: invalid target_table_id %q", ErrInvalidInput, tid)
		}
		targetTableArg = tid
		targetTableURIArg = CanonicalTableURI(tid)
	}

	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	var rule MeetingRule
	var targetPtr *string
	err := s.pool.QueryRow(ctx, `
		INSERT INTO meeting_rules (
			org_id, space_id, kind, name, prompt_template, target_table_id, target_table_uri, auto_extract, enabled
		)
		VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::uuid, $7, $8, $9)
		RETURNING
			id::text, org_id::text, space_id::text, kind, name, prompt_template,
			target_table_id::text, COALESCE(target_table_uri, ''), auto_extract, enabled, created_at, updated_at
	`, orgID, spaceID, kind, name, in.PromptTemplate, targetTableArg, targetTableURIArg, in.AutoExtract, enabled).Scan(
		&rule.ID, &rule.OrgID, &rule.SpaceID, &rule.Kind, &rule.Name, &rule.PromptTemplate,
		&targetPtr, &rule.TargetTableURI, &rule.AutoExtract, &rule.Enabled, &rule.CreatedAt, &rule.UpdatedAt,
	)
	if err != nil {
		return nil, fmt.Errorf("meetings: create rule: %w", err)
	}
	if targetPtr != nil {
		rule.TargetTableID = *targetPtr
		if rule.TargetTableURI == "" {
			rule.TargetTableURI = CanonicalTableURI(*targetPtr)
		}
	}
	return &rule, nil
}

// ListRules lists `meeting_rules` for a space, optionally filtered by kind (`template` or `recipe`).
func (s *Service) ListRules(ctx context.Context, spaceID, kind string) ([]MeetingRule, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(spaceID)); err != nil {
		return nil, fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, spaceID)
	}
	kind = strings.TrimSpace(kind)
	if kind != "" && !isValidRuleKind(kind) {
		return nil, fmt.Errorf("%w: invalid rule kind %q", ErrInvalidInput, kind)
	}

	var (
		rows pgx.Rows
		err  error
	)
	if kind == "" {
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, org_id::text, space_id::text, kind, name, prompt_template,
			       target_table_id::text, COALESCE(target_table_uri, ''), auto_extract, enabled, created_at, updated_at
			FROM meeting_rules
			WHERE space_id = $1::uuid
			ORDER BY created_at DESC, id DESC
		`, spaceID)
	} else {
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, org_id::text, space_id::text, kind, name, prompt_template,
			       target_table_id::text, COALESCE(target_table_uri, ''), auto_extract, enabled, created_at, updated_at
			FROM meeting_rules
			WHERE space_id = $1::uuid AND kind = $2
			ORDER BY created_at DESC, id DESC
		`, spaceID, kind)
	}
	if err != nil {
		return nil, fmt.Errorf("meetings: list rules: %w", err)
	}
	defer rows.Close()

	out := make([]MeetingRule, 0)
	for rows.Next() {
		var r MeetingRule
		var targetPtr *string
		if err := rows.Scan(
			&r.ID, &r.OrgID, &r.SpaceID, &r.Kind, &r.Name, &r.PromptTemplate,
			&targetPtr, &r.TargetTableURI, &r.AutoExtract, &r.Enabled, &r.CreatedAt, &r.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("meetings: scan rule: %w", err)
		}
		if targetPtr != nil {
			r.TargetTableID = *targetPtr
			if r.TargetTableURI == "" {
				r.TargetTableURI = CanonicalTableURI(*targetPtr)
			}
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("meetings: iterate rules: %w", err)
	}
	return out, nil
}

// HandleDomainEvent reacts to subscribed microkernel CloudEvents (e.g. `space.deleted`).
func (s *Service) HandleDomainEvent(ctx context.Context, evt *extsdk.DomainEvent) error {
	if s == nil || evt == nil {
		return nil
	}
	if evt.Type == extsdk.EventSpaceDeleted && evt.SpaceID != "" {
		if _, err := uuid.Parse(evt.SpaceID); err == nil {
			if ci := s.resolveChunkIndex(); ci != nil {
				_ = ci.DeleteByProvider(ctx, evt.SpaceID, SourceProvider)
			}
		}
	}
	return nil
}

func (s *Service) getRule(ctx context.Context, id string) (*MeetingRule, error) {
	if _, err := uuid.Parse(strings.TrimSpace(id)); err != nil {
		return nil, fmt.Errorf("%w: invalid rule id %q", ErrInvalidInput, id)
	}
	var r MeetingRule
	var targetPtr *string
	err := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, space_id::text, kind, name, prompt_template,
		       target_table_id::text, COALESCE(target_table_uri, ''), auto_extract, enabled, created_at, updated_at
		FROM meeting_rules
		WHERE id = $1::uuid
	`, id).Scan(
		&r.ID, &r.OrgID, &r.SpaceID, &r.Kind, &r.Name, &r.PromptTemplate,
		&targetPtr, &r.TargetTableURI, &r.AutoExtract, &r.Enabled, &r.CreatedAt, &r.UpdatedAt,
	)
	if err != nil {
		if err == pgx.ErrNoRows {
			return nil, fmt.Errorf("%w: meeting rule %q", ErrNotFound, id)
		}
		return nil, fmt.Errorf("meetings: get rule %s: %w", id, err)
	}
	if targetPtr != nil {
		r.TargetTableID = *targetPtr
		if r.TargetTableURI == "" {
			r.TargetTableURI = CanonicalTableURI(*targetPtr)
		}
	}
	return &r, nil
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanMeetingRow(row rowScanner) (Meeting, error) {
	var m Meeting
	var audioPtr, projectPtr, createdByPtr *string
	var rawSummary, rawActions, rawSegments, rawChapters, rawKeywords []byte
	if err := row.Scan(
		&m.ID, &m.OrgID, &m.SpaceID, &m.SpaceSlug,
		&m.Title, &m.Source,
		&m.Status, &m.ProgressPct, &m.StageMessage, &m.ErrorMessage, &m.ASRModel,
		&audioPtr, &m.AudioFileURI, &m.TargetTableURI, &m.AudioFilename, &m.AudioMimeType, &m.AudioSizeBytes,
		&m.TranscriptMDPath, &m.TranscriptMD, &m.UserNotesMD, &m.EnhancedMD,
		&rawSummary, &rawActions, &rawSegments, &rawChapters, &rawKeywords,
		&m.TemplateKey, &projectPtr,
		&m.ConsentMode, &m.ConsentAckAt, &m.RetentionPolicy, &m.PurgeRawAt, &m.RawPurgedAt,
		&m.DurationSec, &createdByPtr, &m.CreatedAt, &m.UpdatedAt,
	); err != nil {
		return Meeting{}, err
	}
	if audioPtr != nil {
		m.AudioFileID = *audioPtr
		if m.AudioFileURI == "" {
			m.AudioFileURI = CanonicalFileURI(*audioPtr)
		}
	}
	if projectPtr != nil {
		m.ProjectID = *projectPtr
	}
	if createdByPtr != nil {
		m.CreatedBy = *createdByPtr
	}
	if m.AudioFileID != "" && m.RawPurgedAt == nil {
		m.AudioURL = fmt.Sprintf("/api/v1/meetings/%s/audio", m.ID)
	}
	if m.TemplateKey == "" {
		m.TemplateKey = TemplateGeneral
	}
	m.SourceURI = BuildMeetingURI(m.SpaceSlug, m.ID, "")
	if err := unmarshalMeetingJSON(&m, rawSummary, rawActions, rawSegments, rawChapters, rawKeywords); err != nil {
		return Meeting{}, err
	}
	return m, nil
}

func unmarshalMeetingJSON(m *Meeting, rawSummary, rawActions, rawSegments, rawChapters, rawKeywords []byte) error {
	if len(rawSummary) > 0 {
		if err := json.Unmarshal(rawSummary, &m.SummaryJSON); err != nil {
			return fmt.Errorf("meetings: unmarshal summary_json: %w", err)
		}
	}
	m.SummaryJSON = normalizeSummaryData(m.SummaryJSON)

	if len(rawActions) > 0 {
		if err := json.Unmarshal(rawActions, &m.ActionItems); err != nil {
			return fmt.Errorf("meetings: unmarshal action_items: %w", err)
		}
	}
	if m.ActionItems == nil {
		m.ActionItems = []ActionItem{}
	}

	if len(rawSegments) > 0 {
		if err := json.Unmarshal(rawSegments, &m.Segments); err != nil {
			return fmt.Errorf("meetings: unmarshal segments_json: %w", err)
		}
	}
	if len(m.Segments) == 0 && m.RawPurgedAt == nil && strings.TrimSpace(m.TranscriptMD) != "" {
		m.Segments = normalizeSegments(parseMarkdownTranscriptSegments(m.TranscriptMD))
	} else {
		m.Segments = normalizeSegments(m.Segments)
	}

	m.Speakers = ComputeSpeakerStats(m.Segments, m.DurationSec)

	if len(rawChapters) > 0 {
		if err := json.Unmarshal(rawChapters, &m.Chapters); err != nil {
			return fmt.Errorf("meetings: unmarshal chapters_json: %w", err)
		}
	}
	if m.Chapters == nil {
		m.Chapters = []Chapter{}
	}

	if len(rawKeywords) > 0 {
		if err := json.Unmarshal(rawKeywords, &m.Keywords); err != nil {
			return fmt.Errorf("meetings: unmarshal keywords_json: %w", err)
		}
	}
	if m.Keywords == nil {
		m.Keywords = []Keyword{}
	}

	if m.Attachments == nil {
		m.Attachments = []Attachment{}
	}
	return nil
}

// --- Built-in zero-API-Key structured dual-ink enhancer ---

var (
	reDueDate    = regexp.MustCompile(`(?i)\b(20\d{2}-\d{2}-\d{2}|(?:by|before|due)\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|eod|tomorrow|next\s+week))\b|(下周[一二三四五六日天]?|本周[一二三四五六日天]?|周[一二三四五六日天]前?|明天|后天|\d{1,2}月\d{1,2}日)`)
	reOwnerHint  = regexp.MustCompile(`(?i)(?:@([A-Za-z0-9_\-\p{Han}]{2,24})|\b(?:owner|assignee)\s*[:：]\s*([A-Za-z0-9_\-\p{Han}]{2,24})|由\s*([\p{Han}A-Za-z0-9_-]{2,16})\s*(?:负责|跟进|处理|确认|完成)|([\p{Han}A-Za-z]{2,12})\s*(?:负责|跟进|安排|起草|发送))`)
	reFilterHint = regexp.MustCompile(`(?i)filter\s*[:：]\s*([^\n]+)`)
)

// DeterministicEnhance exposes the built-in zero-API-Key structured enhancer.
func DeterministicEnhance(m Meeting, tpl *MeetingRule) *EnhanceOutput {
	bt, _ := LookupBuiltinTemplate(m.TemplateKey)
	return deterministicEnhanceReq(EnhanceRequest{
		Meeting:            m,
		Template:           tpl,
		BuiltinTemplate:    bt,
		TemplateKey:        bt.Key,
		Attachments:        m.Attachments,
		IncludeAttachments: true,
	})
}

func deterministicEnhance(m Meeting, tpl *MeetingRule) *EnhanceOutput {
	return DeterministicEnhance(m, tpl)
}

func mergeEnhanceWithBaseline(m Meeting, tpl *MeetingRule, builtinTpl BuiltinTemplate, llmOut, baseline *EnhanceOutput) *EnhanceOutput {
	merged := &EnhanceOutput{
		EnhancedMD:  strings.TrimSpace(llmOut.EnhancedMD),
		Summary:     normalizeSummaryData(llmOut.Summary),
		Chapters:    llmOut.Chapters,
		Keywords:    llmOut.Keywords,
		ActionItems: llmOut.ActionItems,
		TemplateKey: firstNonEmpty(llmOut.TemplateKey, builtinTpl.Key),
	}
	if merged.Summary.Overview == "" {
		merged.Summary.Overview = baseline.Summary.Overview
	}
	if len(merged.Summary.KeyPoints) == 0 {
		merged.Summary.KeyPoints = baseline.Summary.KeyPoints
	}
	if len(merged.Summary.Decisions) == 0 {
		merged.Summary.Decisions = baseline.Summary.Decisions
	}
	if len(merged.Summary.Risks) == 0 {
		merged.Summary.Risks = baseline.Summary.Risks
	}
	if len(merged.Summary.Speakers) == 0 {
		merged.Summary.Speakers = baseline.Summary.Speakers
	}
	if len(merged.Chapters) == 0 {
		merged.Chapters = baseline.Chapters
	} else {
		for i := range merged.Chapters {
			if strings.TrimSpace(merged.Chapters[i].ID) == "" {
				merged.Chapters[i].ID = fmt.Sprintf("chap_%d", i+1)
			}
			if merged.Chapters[i].Timestamp == "" {
				merged.Chapters[i].Timestamp = FormatTimestamp(int(merged.Chapters[i].StartMS / 1000))
			}
		}
	}
	if len(merged.Keywords) == 0 {
		merged.Keywords = baseline.Keywords
	} else {
		segs := effectiveSegments(m)
		for i := range merged.Keywords {
			if len(merged.Keywords[i].SegmentIDs) == 0 && merged.Keywords[i].Term != "" {
				ids, times := matchKeywordSegments(merged.Keywords[i].Term, segs)
				merged.Keywords[i].SegmentIDs = ids
				merged.Keywords[i].TimestampsMS = times
				if merged.Keywords[i].Count <= 0 {
					merged.Keywords[i].Count = len(ids)
					if merged.Keywords[i].Count == 0 {
						merged.Keywords[i].Count = 1
					}
				}
			}
		}
	}
	if tpl != nil {
		if merged.Summary.TemplateID == "" {
			merged.Summary.TemplateID = tpl.ID
		}
		if merged.Summary.TemplateName == "" {
			merged.Summary.TemplateName = tpl.Name
		}
	} else if merged.Summary.TemplateName == "" {
		merged.Summary.TemplateName = baseline.Summary.TemplateName
	}
	merged.Summary.TemplateKey = merged.TemplateKey
	if merged.Summary.EnhancedAt == "" {
		merged.Summary.EnhancedAt = time.Now().UTC().Format(time.RFC3339)
	}
	if len(merged.ActionItems) == 0 {
		merged.ActionItems = baseline.ActionItems
	} else {
		for i := range merged.ActionItems {
			it := &merged.ActionItems[i]
			if strings.TrimSpace(it.ID) == "" {
				h := sha256.Sum256([]byte(m.ID + "|" + strings.ToLower(strings.TrimSpace(it.Title))))
				it.ID = "act_" + hex.EncodeToString(h[:])[:10]
			}
			if it.Status == "" {
				it.Status = "open"
			}
			if it.Priority == "" {
				it.Priority = "medium"
			}
			if it.MeetingID == "" {
				it.MeetingID = m.ID
			}
			if it.MeetingTitle == "" {
				it.MeetingTitle = m.Title
			}
			if it.StartMS == 0 && it.Timestamp != "" {
				if ms, ok := ParseTimestampMS(it.Timestamp); ok {
					it.StartMS = ms
				}
			}
			if it.SourceURI == "" {
				if it.StartMS > 0 {
					it.SourceURI = BuildMeetingURIWithMS(m.SpaceSlug, m.ID, it.StartMS)
				} else {
					it.SourceURI = BuildMeetingURI(m.SpaceSlug, m.ID, it.Timestamp)
				}
			}
			if it.Confidence == 0 {
				it.Confidence = 0.90
			}
		}
	}
	return merged
}

func isChineseText(s string) bool {
	hanCount := 0
	for _, r := range s {
		if unicode.Is(unicode.Han, r) {
			hanCount++
			if hanCount >= 2 {
				return true
			}
		}
	}
	return false
}

func isChineseMeeting(m Meeting, tpl *MeetingRule) bool {
	if isChineseText(m.Title) || isChineseText(m.UserNotesMD) || isChineseText(m.TranscriptMD) {
		return true
	}
	if tpl != nil && (isChineseText(tpl.Name) || isChineseText(tpl.PromptTemplate)) {
		return true
	}
	return false
}

func deterministicEnhanceReq(req EnhanceRequest) *EnhanceOutput {
	m := req.Meeting
	tpl := req.Template
	builtinTpl := req.BuiltinTemplate
	if builtinTpl.Key == "" {
		builtinTpl, _ = LookupBuiltinTemplate(req.TemplateKey)
	}

	segments := effectiveSegments(m)
	userAnchors := extractUserNoteAnchors(m.UserNotesMD)

	speakers := collectSpeakers(segments)
	if len(speakers) == 0 {
		speakers = m.SummaryJSON.Speakers
	}

	decisions := make([]string, 0)
	risks := make([]string, 0)
	keyPoints := make([]string, 0)
	actions := make([]ActionItem, 0)
	seenActions := make(map[string]struct{})

	addAction := func(title, owner, due, priority, ts string, startMS int64, conf float64) {
		cleanTitle := strings.TrimSpace(title)
		if cleanTitle == "" {
			return
		}
		key := strings.ToLower(cleanTitle)
		if _, exists := seenActions[key]; exists {
			return
		}
		seenActions[key] = struct{}{}
		h := sha256.Sum256([]byte(m.ID + "|" + key))
		if startMS == 0 && ts != "" {
			if ms, ok := ParseTimestampMS(ts); ok {
				startMS = ms
			}
		}
		uri := BuildMeetingURI(m.SpaceSlug, m.ID, ts)
		if startMS > 0 {
			uri = BuildMeetingURIWithMS(m.SpaceSlug, m.ID, startMS)
		}
		actions = append(actions, ActionItem{
			ID:           "act_" + hex.EncodeToString(h[:])[:10],
			Title:        cleanTitle,
			Owner:        strings.TrimSpace(owner),
			DueDate:      strings.TrimSpace(due),
			Priority:     priority,
			Status:       "open",
			Timestamp:    ts,
			StartMS:      startMS,
			SourceURI:    uri,
			MeetingID:    m.ID,
			MeetingTitle: m.Title,
			Confidence:   conf,
		})
	}

	for _, seg := range segments {
		low := strings.ToLower(seg.Text)
		spk := firstNonEmpty(seg.SpeakerName, seg.Speaker)
		if seg.Bookmarked {
			keyPoints = appendUniqueStr(keyPoints, fmt.Sprintf("[%s] %s", seg.Timestamp, seg.Text))
		}
		if isDecisionLine(low, seg.Text) {
			decisions = appendUniqueStr(decisions, fmt.Sprintf("[%s] %s", seg.Timestamp, seg.Text))
		}
		if isRiskLine(low, seg.Text) {
			risks = appendUniqueStr(risks, fmt.Sprintf("[%s] %s", seg.Timestamp, seg.Text))
		}
		if isActionLine(low, seg.Text) {
			owner := extractOwner(seg.Text, spk)
			due := extractDueDate(seg.Text)
			prio := detectPriority(low, seg.Text)
			addAction(cleanActionTitle(seg.Text), owner, due, prio, seg.Timestamp, seg.StartMS, 0.90)
		}
	}

	// Fuse extracted attachment highlights into decisions/risks/keyPoints/actions when present.
	attHighlights := make([]string, 0)
	if req.IncludeAttachments && len(req.Attachments) > 0 {
		for _, att := range req.Attachments {
			txt := strings.TrimSpace(att.ExtractedText)
			if txt == "" {
				continue
			}
			firstSnippet := clipRunesSimple(collapseSpace(txt), 180)
			attHighlights = append(attHighlights, fmt.Sprintf("**%s**: %s", att.Filename, firstSnippet))
			for _, rawLine := range nonEmptyTrimmedLines(txt) {
				if utf8.RuneCountInString(rawLine) < 4 {
					continue
				}
				low := strings.ToLower(rawLine)
				if isDecisionLine(low, rawLine) && len(decisions) < 12 {
					decisions = appendUniqueStr(decisions, fmt.Sprintf("[附件:%s] %s", att.Filename, clipRunesSimple(rawLine, 140)))
				}
				if isRiskLine(low, rawLine) && len(risks) < 12 {
					risks = appendUniqueStr(risks, fmt.Sprintf("[附件:%s] %s", att.Filename, clipRunesSimple(rawLine, 140)))
				}
			}
		}
	}

	type alignedAnchor struct {
		Note    string
		Matches []TranscriptSegment
	}
	aligned := make([]alignedAnchor, 0, len(userAnchors))
	for _, note := range userAnchors {
		matches := findMatchingSegments(note, segments, 2)
		aligned = append(aligned, alignedAnchor{Note: note, Matches: matches})
		keyPoints = appendUniqueStr(keyPoints, note)

		low := strings.ToLower(note)
		if isActionLine(low, note) || strings.HasPrefix(note, "[ ]") {
			ts := "00:00:00"
			var startMS int64
			defaultSpeaker := ""
			if len(matches) > 0 {
				ts = matches[0].Timestamp
				startMS = matches[0].StartMS
				defaultSpeaker = firstNonEmpty(matches[0].SpeakerName, matches[0].Speaker)
			}
			owner := extractOwner(note, defaultSpeaker)
			due := extractDueDate(note)
			prio := detectPriority(low, note)
			addAction(cleanActionTitle(note), owner, due, prio, ts, startMS, 0.94)
		}
	}

	if len(keyPoints) == 0 {
		for i := 0; i < len(segments) && i < 3; i++ {
			keyPoints = append(keyPoints, fmt.Sprintf("[%s] %s", segments[i].Timestamp, segments[i].Text))
		}
	}

	isZh := isChineseMeeting(m, tpl)
	tplName := builtinTpl.NameEN
	if isZh {
		tplName = builtinTpl.NameZH
	}
	tplID := ""
	tplStyle := ""
	if tpl != nil {
		tplName = tpl.Name
		tplID = tpl.ID
		tplStyle = strings.TrimSpace(tpl.PromptTemplate)
	}

	chapters := buildDeterministicChapters(segments, m.Title, isZh)
	keywords := extractKeywordsFromSegments(segments, 12)

	var md strings.Builder
	fmt.Fprintf(&md, "# %s\n\n", m.Title)
	if isZh {
		fmt.Fprintf(&md, "> 纪要模板：%s (`%s`)\n\n", tplName, builtinTpl.Key)
	} else {
		fmt.Fprintf(&md, "> Template: %s (`%s`)\n\n", tplName, builtinTpl.Key)
	}

	if tplStyle != "" {
		firstLine := strings.TrimSpace(strings.Split(tplStyle, "\n")[0])
		if firstLine != "" {
			if isZh {
				fmt.Fprintf(&md, "> 模板重点：%s\n\n", firstLine)
			} else {
				fmt.Fprintf(&md, "> Template Focus: %s\n\n", firstLine)
			}
		}
	}

	// Render scene-specific template focus block when non-general template is chosen.
	if builtinTpl.Key != TemplateGeneral {
		sections := builtinTpl.SectionsEN
		if isZh {
			sections = builtinTpl.SectionsZH
		}
		if len(sections) > 0 {
			if isZh {
				fmt.Fprintf(&md, "## %s\n\n", sections[0])
			} else {
				fmt.Fprintf(&md, "## %s\n\n", sections[0])
			}
			for _, kp := range keyPoints {
				fmt.Fprintf(&md, "- %s\n", kp)
			}
			md.WriteString("\n")
		}
	}

	// Section A: Anchored expansions corresponding to handwritten notes.
	if len(aligned) > 0 {
		if isZh {
			md.WriteString("## 手写要点扩写\n\n")
		} else {
			md.WriteString("## Anchored Notes Expansion\n\n")
		}
		for _, a := range aligned {
			fmt.Fprintf(&md, "### %s\n", a.Note)
			if len(a.Matches) > 0 {
				for _, seg := range a.Matches {
					uri := BuildMeetingURIWithMS(m.SpaceSlug, m.ID, seg.StartMS)
					fmt.Fprintf(&md, "<!-- anchor: t=%s -->\n", seg.Timestamp)
					spk := firstNonEmpty(seg.SpeakerName, seg.Speaker)
					if spk != "" {
						fmt.Fprintf(&md, "- **[%s](%s)** (%s): %s\n", seg.Timestamp, uri, spk, seg.Text)
					} else {
						fmt.Fprintf(&md, "- **[%s](%s)**: %s\n", seg.Timestamp, uri, seg.Text)
					}
				}
			} else {
				md.WriteString("<!-- anchor: t=00:00:00 -->\n")
				if isZh {
					md.WriteString("- 记录自手写会议锚点。\n")
				} else {
					md.WriteString("- Captured from handwritten meeting anchor.\n")
				}
			}
			md.WriteString("\n")
		}
	} else if len(segments) > 0 {
		if isZh {
			md.WriteString("## 核心讨论要点\n\n")
		} else {
			md.WriteString("## Key Discussion Highlights\n\n")
		}
		limit := len(segments)
		if limit > 6 {
			limit = 6
		}
		for i := 0; i < limit; i++ {
			seg := segments[i]
			uri := BuildMeetingURIWithMS(m.SpaceSlug, m.ID, seg.StartMS)
			fmt.Fprintf(&md, "<!-- anchor: t=%s -->\n", seg.Timestamp)
			spk := firstNonEmpty(seg.SpeakerName, seg.Speaker)
			if spk != "" {
				fmt.Fprintf(&md, "- **[%s](%s)** (%s): %s\n", seg.Timestamp, uri, spk, seg.Text)
			} else {
				fmt.Fprintf(&md, "- **[%s](%s)**: %s\n", seg.Timestamp, uri, seg.Text)
			}
		}
		md.WriteString("\n")
	}

	if len(attHighlights) > 0 {
		if isZh {
			md.WriteString("## 会议附件要点融合\n\n")
		} else {
			md.WriteString("## Reference Attachments Context\n\n")
		}
		for _, h := range attHighlights {
			fmt.Fprintf(&md, "- %s\n", h)
		}
		md.WriteString("\n")
	}

	if len(decisions) > 0 {
		if isZh {
			md.WriteString("## 关键决策\n\n")
		} else {
			md.WriteString("## Decisions\n\n")
		}
		for _, d := range decisions {
			fmt.Fprintf(&md, "- %s\n", d)
		}
		md.WriteString("\n")
	}

	if len(risks) > 0 {
		if isZh {
			md.WriteString("## 风险与待确认项\n\n")
		} else {
			md.WriteString("## Risks & Open Questions\n\n")
		}
		for _, r := range risks {
			fmt.Fprintf(&md, "- %s\n", r)
		}
		md.WriteString("\n")
	}

	if isZh {
		md.WriteString("## 行动项\n\n")
	} else {
		md.WriteString("## Action Items\n\n")
	}
	if len(actions) == 0 {
		if isZh {
			md.WriteString("- 暂未识别出明确行动项。\n")
		} else {
			md.WriteString("- No explicit action items detected.\n")
		}
	} else {
		for _, act := range actions {
			if act.Timestamp != "" {
				fmt.Fprintf(&md, "<!-- anchor: t=%s -->\n", act.Timestamp)
			}
			fmt.Fprintf(&md, "- [ ] **%s**", act.Title)
			if act.Owner != "" {
				if isZh {
					fmt.Fprintf(&md, " · 负责人：`%s`", act.Owner)
				} else {
					fmt.Fprintf(&md, " · Owner: `%s`", act.Owner)
				}
			}
			if act.DueDate != "" {
				if isZh {
					fmt.Fprintf(&md, " · 截止：`%s`", act.DueDate)
				} else {
					fmt.Fprintf(&md, " · Due: `%s`", act.DueDate)
				}
			}
			if act.Timestamp != "" {
				fmt.Fprintf(&md, " · [%s](%s)", act.Timestamp, act.SourceURI)
			}
			md.WriteString("\n")
		}
	}

	if customSections := extractCustomTemplateHeadings(tplStyle); len(customSections) > 0 {
		md.WriteString("\n")
		for _, sec := range customSections {
			fmt.Fprintf(&md, "## %s\n\n", sec)
			if len(decisions) > 0 {
				if isZh {
					fmt.Fprintf(&md, "- 已沉淀决策：%d 条\n", len(decisions))
				} else {
					fmt.Fprintf(&md, "- Decisions captured: %d\n", len(decisions))
				}
			}
			if len(actions) > 0 {
				if isZh {
					fmt.Fprintf(&md, "- 待跟进行动项：%d 项\n", len(actions))
				} else {
					fmt.Fprintf(&md, "- Follow-up actions queued: %d\n", len(actions))
				}
			}
			if len(risks) > 0 {
				if isZh {
					fmt.Fprintf(&md, "- 已标记风险：%d 项\n", len(risks))
				} else {
					fmt.Fprintf(&md, "- Risks flagged: %d\n", len(risks))
				}
			}
			md.WriteString("\n")
		}
	}

	overview := fmt.Sprintf("Meeting %q (%d segments, %d chapters, %d handwritten anchors, %d action items).",
		m.Title, len(segments), len(chapters), len(userAnchors), len(actions))
	if isZh {
		overview = fmt.Sprintf("会议「%s」（%d 条逐字稿片段，%d 个智能章节，%d 条手写锚点，%d 项行动项）。",
			m.Title, len(segments), len(chapters), len(userAnchors), len(actions))
	}

	summary := normalizeSummaryData(SummaryData{
		Overview:     overview,
		KeyPoints:    keyPoints,
		Decisions:    decisions,
		Risks:        risks,
		Speakers:     speakers,
		TemplateID:   tplID,
		TemplateKey:  builtinTpl.Key,
		TemplateName: tplName,
		EnhancedAt:   time.Now().UTC().Format(time.RFC3339),
	})

	return &EnhanceOutput{
		EnhancedMD:  strings.TrimSpace(md.String()),
		Summary:     summary,
		Chapters:    chapters,
		Keywords:    keywords,
		ActionItems: actions,
		TemplateKey: builtinTpl.Key,
	}
}

func extractUserNoteAnchors(notes string) []string {
	lines := strings.Split(normalizeLineEndings(notes), "\n")
	out := make([]string, 0, len(lines))
	for _, raw := range lines {
		l := strings.TrimSpace(raw)
		if l == "" {
			continue
		}
		l = strings.TrimLeft(l, "#-*• ")
		l = strings.TrimSpace(l)
		if l != "" {
			out = append(out, l)
		}
	}
	return out
}

func findMatchingSegments(note string, segments []TranscriptSegment, maxMatches int) []TranscriptSegment {
	if len(segments) == 0 || maxMatches <= 0 {
		return nil
	}
	noteTokens := tokenSet(note)
	if len(noteTokens) == 0 {
		return nil
	}

	type scored struct {
		seg   TranscriptSegment
		score int
		idx   int
	}
	candidates := make([]scored, 0, len(segments))
	for i, seg := range segments {
		spk := firstNonEmpty(seg.SpeakerName, seg.Speaker)
		segTokens := tokenSet(spk + " " + seg.Text + " " + seg.BookmarkNote)
		overlap := 0
		for tok := range noteTokens {
			if _, ok := segTokens[tok]; ok {
				overlap++
			}
		}
		if seg.Bookmarked && overlap > 0 {
			overlap += 2
		}
		if overlap > 0 {
			candidates = append(candidates, scored{seg: seg, score: overlap, idx: i})
		}
	}

	for i := 0; i < len(candidates); i++ {
		for j := i + 1; j < len(candidates); j++ {
			if candidates[j].score > candidates[i].score ||
				(candidates[j].score == candidates[i].score && candidates[j].idx < candidates[i].idx) {
				candidates[i], candidates[j] = candidates[j], candidates[i]
			}
		}
	}

	if len(candidates) > maxMatches {
		candidates = candidates[:maxMatches]
	}
	out := make([]TranscriptSegment, 0, len(candidates))
	for _, c := range candidates {
		out = append(out, c.seg)
	}
	return out
}

func tokenSet(text string) map[string]struct{} {
	parts := db.SplitSearchQuery(text)
	set := make(map[string]struct{})
	for _, tok := range strings.Fields(parts.SimpleTerms) {
		set[tok] = struct{}{}
	}
	for _, tok := range strings.Fields(parts.EnglishTerms) {
		if len(tok) >= 2 {
			set[tok] = struct{}{}
		}
	}
	return set
}

func collectSpeakers(segments []TranscriptSegment) []string {
	seen := make(map[string]struct{})
	out := make([]string, 0)
	for _, seg := range segments {
		spk := firstNonEmpty(seg.SpeakerName, seg.Speaker)
		if spk == "" {
			continue
		}
		if _, ok := seen[spk]; !ok {
			seen[spk] = struct{}{}
			out = append(out, spk)
		}
	}
	return out
}

func isDecisionLine(low, orig string) bool {
	for _, kw := range []string{"decided", "decision", "agreed", "approved", "confirm", "finalize", "finalized"} {
		if strings.Contains(low, kw) {
			return true
		}
	}
	for _, kw := range []string{"决定", "决策", "达成一致", "拍板", "确认采用", "定下来"} {
		if strings.Contains(orig, kw) {
			return true
		}
	}
	return false
}

func isRiskLine(low, orig string) bool {
	for _, kw := range []string{"risk", "blocker", "blocked", "delay", "delayed", "concern", "warning"} {
		if strings.Contains(low, kw) {
			return true
		}
	}
	for _, kw := range []string{"风险", "阻塞", "延期", "卡点", "隐患", "担心"} {
		if strings.Contains(orig, kw) {
			return true
		}
	}
	return false
}

func isActionLine(low, orig string) bool {
	for _, kw := range []string{"todo", "action:", "action item", "follow up", "follow-up", "need to ", "will send", "will prepare", "will update", "please ", "assign ", "deadline", "by friday", "by monday"} {
		if strings.Contains(low, kw) {
			return true
		}
	}
	for _, kw := range []string{"待办", "跟进", "负责", "需要", "请", "下周", "周五前", "发给", "整理", "提交", "安排", "起草", "确认一下", "更新"} {
		if strings.Contains(orig, kw) {
			return true
		}
	}
	return false
}

func extractOwner(text, fallbackSpeaker string) string {
	if m := reOwnerHint.FindStringSubmatch(text); len(m) > 1 {
		for _, g := range m[1:] {
			if t := strings.TrimSpace(g); t != "" {
				return t
			}
		}
	}
	return strings.TrimSpace(fallbackSpeaker)
}

func extractDueDate(text string) string {
	if m := reDueDate.FindString(text); m != "" {
		return strings.TrimSpace(m)
	}
	return ""
}

func detectPriority(low, orig string) string {
	for _, kw := range []string{"urgent", "asap", "critical", "p0", "blocker", "immediately"} {
		if strings.Contains(low, kw) {
			return "high"
		}
	}
	for _, kw := range []string{"紧急", "立刻", "今天", "务必", "高优", "优先"} {
		if strings.Contains(orig, kw) {
			return "high"
		}
	}
	return "medium"
}

func cleanActionTitle(raw string) string {
	s := strings.TrimSpace(raw)
	for _, prefix := range []string{"[ ] ", "TODO:", "todo:", "Action:", "action:", "Action Item:", "待办：", "待办:"} {
		s = strings.TrimPrefix(s, prefix)
		s = strings.TrimSpace(s)
	}
	return s
}

func extractCustomTemplateHeadings(tpl string) []string {
	if strings.TrimSpace(tpl) == "" {
		return nil
	}
	lines := strings.Split(normalizeLineEndings(tpl), "\n")
	out := make([]string, 0)
	for _, line := range lines {
		l := strings.TrimSpace(line)
		if strings.HasPrefix(l, "## ") {
			h := strings.TrimSpace(strings.TrimPrefix(l, "## "))
			if h != "" {
				out = append(out, h)
			}
		}
	}
	return out
}

func matchesRecipeFilter(promptTemplate string, item ActionItem) bool {
	m := reFilterHint.FindStringSubmatch(promptTemplate)
	if len(m) < 2 {
		return true
	}
	rawTerms := strings.Split(m[1], ",")
	haystack := strings.ToLower(item.Title + " " + item.Owner + " " + item.MeetingTitle + " " + item.Priority)
	hasNonEmpty := false
	for _, term := range rawTerms {
		t := strings.ToLower(strings.TrimSpace(term))
		if t == "" {
			continue
		}
		hasNonEmpty = true
		if strings.Contains(haystack, t) {
			return true
		}
	}
	return !hasNonEmpty
}

func appendUniqueStr(dst []string, val string) []string {
	for _, existing := range dst {
		if existing == val {
			return dst
		}
	}
	return append(dst, val)
}
