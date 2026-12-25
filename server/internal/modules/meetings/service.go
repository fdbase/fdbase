package meetings

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/platform/db"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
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
