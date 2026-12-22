package meetings

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// ServiceOption customizes optional dependencies on Service.
type ServiceOption func(*Service)

// WithAudioDeleter attaches a callback invoked by PurgeExpiredRaw to delete stored raw audio blobs.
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

// Service implements mod-meetings business logic: Audio & Context Ingest, Granola black/gray co-writing,
// template switching, cross-meeting Recipes, compliance burn_24h/burn_7d raw purging, and polymorphic KB indexing.
type Service struct {
	pool *pgxpool.Pool
	bus  drivers.EventBus

	mu           sync.RWMutex
	enhancer     Enhancer
	audioDeleter AudioDeleter
	asrClient    ASRClient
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

// SetASRClient attaches or replaces the ASRClient used by TranscribeAndIngest / TranscribeAudio.
func (s *Service) SetASRClient(c ASRClient) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.asrClient = c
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

// TranscribeAudio is a convenience alias for TranscribeAndIngest.
func (s *Service) TranscribeAudio(ctx context.Context, in TranscribeInput) (*Meeting, error) {
	return s.TranscribeAndIngest(ctx, in)
}

// TranscribeAndIngest enforces recording consent (consent_ack_at), personal-space isolation,
// and voiceprint compliance guardrails before sending audio/video bytes to the configured ASRClient,
// then persists the timestamped transcript into `meetings` and indexes polymorphic `ext:meetings` chunks.
func (s *Service) TranscribeAndIngest(ctx context.Context, in TranscribeInput) (*Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.pool == nil {
		return nil, ErrDatabaseRequired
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

	// Strong compliance gate: audio transcription MUST carry an explicit consent acknowledgement timestamp.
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

	// Verify target space exists and enforce REQ-16 personal-space isolation BEFORE calling upstream ASR.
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

	s.mu.RLock()
	asrClient := s.asrClient
	s.mu.RUnlock()
	if asrClient == nil {
		return nil, ErrASRNotConfigured
	}

	asrRes, err := asrClient.Transcribe(ctx, TranscribeRequest{
		Filename: in.Filename,
		MimeType: in.MimeType,
		Audio:    in.Audio,
		Language: in.Language,
		Prompt:   in.Prompt,
	})
	if err != nil {
		return nil, err
	}
	if asrRes == nil || len(asrRes.Segments) == 0 {
		return nil, fmt.Errorf("%w: ASR returned empty transcript segments", ErrASRFailed)
	}

	structuredPayload, err := json.Marshal(struct {
		DurationSec int                 `json:"duration_sec"`
		Segments    []TranscriptSegment `json:"segments"`
	}{
		DurationSec: asrRes.DurationSec,
		Segments:    asrRes.Segments,
	})
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal ASR transcript segments: %w", err)
	}

	orgID := strings.TrimSpace(in.OrgID)
	if orgID == "" {
		orgID = dbOrgID
	}
	spaceSlug := strings.TrimSpace(in.SpaceSlug)
	if spaceSlug == "" {
		spaceSlug = dbSpaceSlug
	}

	return s.IngestTranscript(ctx, IngestInput{
		OrgID:                        orgID,
		SpaceID:                      spaceID,
		SpaceSlug:                    spaceSlug,
		Title:                        title,
		Source:                       source,
		AudioFileID:                  in.AudioFileID,
		TranscriptMDPath:             in.TranscriptMDPath,
		TranscriptRaw:                string(structuredPayload),
		Format:                       FormatJSON,
		UserNotesMD:                  in.UserNotesMD,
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
}

// ListMeetings lists meetings belonging to a space ordered newest-first. Always returns a non-nil slice.
func (s *Service) ListMeetings(ctx context.Context, spaceID string, limit, offset int) ([]Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(strings.TrimSpace(spaceID)); err != nil {
		return nil, fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, spaceID)
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	if offset < 0 {
		offset = 0
	}

	rows, err := s.pool.Query(ctx, `
		SELECT
			m.id::text, m.org_id::text, m.space_id::text, sp.slug,
			m.title, m.source, m.audio_file_id::text,
			m.transcript_md_path, m.transcript_md, m.user_notes_md, m.enhanced_md,
			m.summary_json, m.action_items,
			m.consent_mode, m.consent_ack_at, m.retention_policy, m.purge_raw_at, m.raw_purged_at,
			m.duration_sec, m.created_by::text, m.created_at, m.updated_at
		FROM meetings m
		JOIN spaces sp ON sp.id = m.space_id
		WHERE m.space_id = $1::uuid
		ORDER BY m.created_at DESC, m.id DESC
		LIMIT $2 OFFSET $3
	`, spaceID, limit, offset)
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

// GetMeeting fetches a single meeting by ID.
func (s *Service) GetMeeting(ctx context.Context, id string) (*Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(strings.TrimSpace(id)); err != nil {
		return nil, fmt.Errorf("%w: invalid meeting id %q", ErrInvalidInput, id)
	}

	row := s.pool.QueryRow(ctx, `
		SELECT
			m.id::text, m.org_id::text, m.space_id::text, sp.slug,
			m.title, m.source, m.audio_file_id::text,
			m.transcript_md_path, m.transcript_md, m.user_notes_md, m.enhanced_md,
			m.summary_json, m.action_items,
			m.consent_mode, m.consent_ack_at, m.retention_policy, m.purge_raw_at, m.raw_purged_at,
			m.duration_sec, m.created_by::text, m.created_at, m.updated_at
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
	return &m, nil
}

// UpdateUserNotes persists the user's black handwritten anchor notes (`user_notes_md`)
// without altering transcript_md or enhanced_md, and refreshes polymorphic search chunks.
func (s *Service) UpdateUserNotes(ctx context.Context, id, userNotesMD string) (*Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.pool == nil {
		return nil, ErrDatabaseRequired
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

// EnhanceMeeting executes Granola-style co-writing enhancement: combines the user's black handwritten
// anchors (`user_notes_md`), timestamped transcript (`transcript_md`), and optional `meeting_rules(kind='template')`
// to produce structured gray AI expansion (`enhanced_md` with `<!-- anchor: t=HH:MM:SS -->` backlinks),
// `summary_json`, and `action_items`.
//
// Invariant: switching templates NEVER overwrites or mutates `user_notes_md`.
func (s *Service) EnhanceMeeting(ctx context.Context, id, templateID string) (*Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.pool == nil {
		return nil, ErrDatabaseRequired
	}

	m, err := s.GetMeeting(ctx, id)
	if err != nil {
		return nil, err
	}

	var tpl *MeetingRule
	if tid := strings.TrimSpace(templateID); tid != "" {
		r, err := s.getRule(ctx, tid)
		if err != nil {
			return nil, err
		}
		if r.Kind != RuleKindTemplate {
			return nil, fmt.Errorf("%w: rule %q has kind %q, expected %q", ErrInvalidInput, tid, r.Kind, RuleKindTemplate)
		}
		tpl = r
	}

	baseline := deterministicEnhance(*m, tpl)
	s.mu.RLock()
	enhancer := s.enhancer
	s.mu.RUnlock()

	var out *EnhanceOutput
	if enhancer != nil {
		if llmOut, llmErr := enhancer.Enhance(ctx, EnhanceRequest{Meeting: *m, Template: tpl}); llmErr == nil && llmOut != nil && strings.TrimSpace(llmOut.EnhancedMD) != "" {
			out = mergeEnhanceWithBaseline(*m, tpl, llmOut, baseline)
		}
	}
	if out == nil {
		out = baseline
	}

	// Preserve existing completed statuses on matching action items across re-enhancements.
	if len(m.ActionItems) > 0 && len(out.ActionItems) > 0 {
		doneByID := make(map[string]bool, len(m.ActionItems))
		doneByTitle := make(map[string]bool, len(m.ActionItems))
		for _, prev := range m.ActionItems {
			if prev.Status == "done" {
				if prev.ID != "" {
					doneByID[prev.ID] = true
				}
				doneByTitle[strings.ToLower(strings.TrimSpace(prev.Title))] = true
			}
		}
		for idx := range out.ActionItems {
			if doneByID[out.ActionItems[idx].ID] || doneByTitle[strings.ToLower(strings.TrimSpace(out.ActionItems[idx].Title))] {
				out.ActionItems[idx].Status = "done"
			}
		}
	}

	if out.ActionItems == nil {
		out.ActionItems = []ActionItem{}
	}
	out.Summary = normalizeSummaryData(out.Summary)

	summaryBytes, err := json.Marshal(out.Summary)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal summary_json: %w", err)
	}
	actionsBytes, err := json.Marshal(out.ActionItems)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal action_items: %w", err)
	}

	now := time.Now().UTC()
	// CRITICAL: user_notes_md is intentionally NOT in the SET clause — template switching never loses handwritten notes.
	if _, err := s.pool.Exec(ctx, `
		UPDATE meetings
		SET enhanced_md = $2,
		    summary_json = $3::jsonb,
		    action_items = $4::jsonb,
		    updated_at = $5
		WHERE id = $1::uuid
	`, m.ID, out.EnhancedMD, string(summaryBytes), string(actionsBytes), now); err != nil {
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
		"template_id":       strings.TrimSpace(templateID),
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
	if s.pool == nil {
		return nil, ErrDatabaseRequired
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
	if s.pool == nil {
		return nil, ErrDatabaseRequired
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

	// Deduplicate meetingIDs while preserving order.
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
			// Deterministically extract action items on the fly even if EnhanceMeeting was not run yet.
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
				item.SourceURI = BuildMeetingURI(m.SpaceSlug, m.ID, item.Timestamp)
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

			// Optional focus keyword filtering if recipe prompt specifies explicit "filter:" directive.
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
			if item.Timestamp != "" {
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
// scans meetings with `purge_raw_at <= now AND raw_purged_at IS NULL`, deletes raw audio files
// via the optional AudioDeleter callback, hard-clears `transcript_md`/`transcript_md_path`/`audio_file_id`,
// sets `raw_purged_at = now`, and re-indexes `document_chunks` so zero raw transcript remains,
// while preserving `user_notes_md`, `enhanced_md`, `summary_json`, and `action_items`.
func (s *Service) PurgeExpiredRaw(ctx context.Context, now time.Time) (*PurgeResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}

	rows, err := s.pool.Query(ctx, `
		SELECT id::text, org_id::text, space_id::text, audio_file_id::text
		FROM meetings
		WHERE purge_raw_at IS NOT NULL
		  AND purge_raw_at <= $1
		  AND raw_purged_at IS NULL
		ORDER BY purge_raw_at ASC
	`, now)
	if err != nil {
		return nil, fmt.Errorf("meetings: query expired raw meetings: %w", err)
	}
	defer rows.Close()

	type candidate struct {
		id          string
		orgID       string
		spaceID     string
		audioFileID string
	}
	var candidates []candidate
	for rows.Next() {
		var c candidate
		var audioPtr *string
		if err := rows.Scan(&c.id, &c.orgID, &c.spaceID, &audioPtr); err != nil {
			return nil, fmt.Errorf("meetings: scan expired meeting: %w", err)
		}
		if audioPtr != nil {
			c.audioFileID = *audioPtr
		}
		candidates = append(candidates, c)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("meetings: iterate expired meetings: %w", err)
	}

	res := &PurgeResult{
		PurgedMeetingIDs: make([]string, 0, len(candidates)),
	}

	s.mu.RLock()
	audioDeleter := s.audioDeleter
	s.mu.RUnlock()

	for _, c := range candidates {
		if c.audioFileID != "" && audioDeleter != nil {
			if err := audioDeleter(ctx, c.spaceID, c.audioFileID); err != nil {
				return nil, fmt.Errorf("meetings: delete audio file %s for meeting %s: %w", c.audioFileID, c.id, err)
			}
			res.AudioFilesDeleted++
		}

		// Hard-clear raw transcript & audio reference; preserve structured summary, action_items, user_notes_md, enhanced_md.
		tag, err := s.pool.Exec(ctx, `
			UPDATE meetings
			SET transcript_md = '',
			    transcript_md_path = '',
			    audio_file_id = NULL,
			    raw_purged_at = $2,
			    updated_at = $2
			WHERE id = $1::uuid AND raw_purged_at IS NULL
		`, c.id, now)
		if err != nil {
			return nil, fmt.Errorf("meetings: purge raw meeting %s: %w", c.id, err)
		}
		if tag.RowsAffected() == 0 {
			continue
		}

		m, err := s.GetMeeting(ctx, c.id)
		if err != nil {
			return nil, err
		}
		// Refresh document_chunks so raw transcript chunks are also purged while summary/notes stay searchable.
		if err := s.indexMeetingChunks(ctx, m); err != nil {
			return nil, err
		}

		res.PurgedCount++
		res.PurgedMeetingIDs = append(res.PurgedMeetingIDs, c.id)

		s.publishEvent(ctx, "ext.meetings.raw_purged", c.orgID, c.spaceID, m.SourceURI, map[string]any{
			"meeting_id":          c.id,
			"audio_file_deleted":  c.audioFileID != "",
			"raw_purged_at":       now.Format(time.RFC3339),
		})
	}

	return res, nil
}

// CreateRule creates a meeting `template` or cross-meeting `recipe` rule in `meeting_rules`.
func (s *Service) CreateRule(ctx context.Context, in CreateRuleInput) (*MeetingRule, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.pool == nil {
		return nil, ErrDatabaseRequired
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

	var targetTableArg any
	if tid := strings.TrimSpace(in.TargetTableID); tid != "" {
		if _, err := uuid.Parse(tid); err != nil {
			return nil, fmt.Errorf("%w: invalid target_table_id %q", ErrInvalidInput, tid)
		}
		targetTableArg = tid
	}

	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	var rule MeetingRule
	var targetPtr *string
	err := s.pool.QueryRow(ctx, `
		INSERT INTO meeting_rules (
			org_id, space_id, kind, name, prompt_template, target_table_id, auto_extract, enabled
		)
		VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::uuid, $7, $8)
		RETURNING
			id::text, org_id::text, space_id::text, kind, name, prompt_template,
			target_table_id::text, auto_extract, enabled, created_at, updated_at
	`, orgID, spaceID, kind, name, in.PromptTemplate, targetTableArg, in.AutoExtract, enabled).Scan(
		&rule.ID, &rule.OrgID, &rule.SpaceID, &rule.Kind, &rule.Name, &rule.PromptTemplate,
		&targetPtr, &rule.AutoExtract, &rule.Enabled, &rule.CreatedAt, &rule.UpdatedAt,
	)
	if err != nil {
		return nil, fmt.Errorf("meetings: create rule: %w", err)
	}
	if targetPtr != nil {
		rule.TargetTableID = *targetPtr
	}
	return &rule, nil
}

// ListRules lists `meeting_rules` for a space, optionally filtered by kind (`template` or `recipe`).
// Always returns a non-nil slice (`[]MeetingRule{}`).
func (s *Service) ListRules(ctx context.Context, spaceID, kind string) ([]MeetingRule, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.pool == nil {
		return nil, ErrDatabaseRequired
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
			       target_table_id::text, auto_extract, enabled, created_at, updated_at
			FROM meeting_rules
			WHERE space_id = $1::uuid
			ORDER BY created_at DESC, id DESC
		`, spaceID)
	} else {
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, org_id::text, space_id::text, kind, name, prompt_template,
			       target_table_id::text, auto_extract, enabled, created_at, updated_at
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
			&targetPtr, &r.AutoExtract, &r.Enabled, &r.CreatedAt, &r.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("meetings: scan rule: %w", err)
		}
		if targetPtr != nil {
			r.TargetTableID = *targetPtr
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
	if evt == nil || s.pool == nil {
		return nil
	}
	if evt.Type == extsdk.EventSpaceDeleted && evt.SpaceID != "" {
		if _, err := uuid.Parse(evt.SpaceID); err == nil {
			_, _ = s.pool.Exec(ctx, `
				DELETE FROM document_chunks
				WHERE space_id = $1::uuid AND source_provider = $2
			`, evt.SpaceID, SourceProvider)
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
		       target_table_id::text, auto_extract, enabled, created_at, updated_at
		FROM meeting_rules
		WHERE id = $1::uuid
	`, id).Scan(
		&r.ID, &r.OrgID, &r.SpaceID, &r.Kind, &r.Name, &r.PromptTemplate,
		&targetPtr, &r.AutoExtract, &r.Enabled, &r.CreatedAt, &r.UpdatedAt,
	)
	if err != nil {
		if err == pgx.ErrNoRows {
			return nil, fmt.Errorf("%w: meeting rule %q", ErrNotFound, id)
		}
		return nil, fmt.Errorf("meetings: get rule %s: %w", id, err)
	}
	if targetPtr != nil {
		r.TargetTableID = *targetPtr
	}
	return &r, nil
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanMeetingRow(row rowScanner) (Meeting, error) {
	var m Meeting
	var audioPtr, createdByPtr *string
	var rawSummary, rawActions []byte
	if err := row.Scan(
		&m.ID, &m.OrgID, &m.SpaceID, &m.SpaceSlug,
		&m.Title, &m.Source, &audioPtr,
		&m.TranscriptMDPath, &m.TranscriptMD, &m.UserNotesMD, &m.EnhancedMD,
		&rawSummary, &rawActions,
		&m.ConsentMode, &m.ConsentAckAt, &m.RetentionPolicy, &m.PurgeRawAt, &m.RawPurgedAt,
		&m.DurationSec, &createdByPtr, &m.CreatedAt, &m.UpdatedAt,
	); err != nil {
		return Meeting{}, err
	}
	if audioPtr != nil {
		m.AudioFileID = *audioPtr
	}
	if createdByPtr != nil {
		m.CreatedBy = *createdByPtr
	}
	m.SourceURI = BuildMeetingURI(m.SpaceSlug, m.ID, "")
	if err := unmarshalMeetingJSON(&m, rawSummary, rawActions); err != nil {
		return Meeting{}, err
	}
	return m, nil
}

func unmarshalMeetingJSON(m *Meeting, rawSummary, rawActions []byte) error {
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
	return nil
}

// --- Built-in zero-API-Key Granola-style deterministic enhancer ---

var (
	reDueDate     = regexp.MustCompile(`(?i)\b(20\d{2}-\d{2}-\d{2}|(?:by|before|due)\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|eod|tomorrow|next\s+week))\b|(下周[一二三四五六日天]?|本周[一二三四五六日天]?|周[一二三四五六日天]前?|明天|后天|\d{1,2}月\d{1,2}日)`)
	reOwnerHint   = regexp.MustCompile(`(?i)(?:@([A-Za-z0-9_\-\p{Han}]{2,24})|\b(?:owner|assignee)\s*[:：]\s*([A-Za-z0-9_\-\p{Han}]{2,24})|由\s*([\p{Han}A-Za-z0-9_-]{2,16})\s*(?:负责|跟进|处理|确认|完成)|([\p{Han}A-Za-z]{2,12})\s*(?:负责|跟进|安排|起草|发送))`)
	reFilterHint  = regexp.MustCompile(`(?i)filter\s*[:：]\s*([^\n]+)`)
)

// DeterministicEnhance exposes the built-in zero-API-Key Granola-style structured enhancer.
func DeterministicEnhance(m Meeting, tpl *MeetingRule) *EnhanceOutput {
	return deterministicEnhance(m, tpl)
}

func mergeEnhanceWithBaseline(m Meeting, tpl *MeetingRule, llmOut, baseline *EnhanceOutput) *EnhanceOutput {
	merged := &EnhanceOutput{
		EnhancedMD:  strings.TrimSpace(llmOut.EnhancedMD),
		Summary:     normalizeSummaryData(llmOut.Summary),
		ActionItems: llmOut.ActionItems,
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
	if tpl != nil {
		if merged.Summary.TemplateID == "" {
			merged.Summary.TemplateID = tpl.ID
		}
		if merged.Summary.TemplateName == "" {
			merged.Summary.TemplateName = tpl.Name
		}
	}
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
			if it.SourceURI == "" {
				it.SourceURI = BuildMeetingURI(m.SpaceSlug, m.ID, it.Timestamp)
			}
			if it.Confidence == 0 {
				it.Confidence = 0.90
			}
		}
	}
	return merged
}

func isChineseMeeting(m Meeting, tpl *MeetingRule) bool {
	hanCount := 0
	countHan := func(s string) {
		for _, r := range s {
			if unicode.Is(unicode.Han, r) {
				hanCount++
				if hanCount >= 2 {
					return
				}
			}
		}
	}
	countHan(m.Title)
	if hanCount < 2 {
		countHan(m.UserNotesMD)
	}
	if hanCount < 2 {
		countHan(m.TranscriptMD)
	}
	if hanCount < 2 && tpl != nil {
		countHan(tpl.Name)
		countHan(tpl.PromptTemplate)
	}
	return hanCount >= 2
}

func deterministicEnhance(m Meeting, tpl *MeetingRule) *EnhanceOutput {
	segments := parseMarkdownTranscriptSegments(m.TranscriptMD)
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

	addAction := func(title, owner, due, priority, ts string, conf float64) {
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
		actions = append(actions, ActionItem{
			ID:           "act_" + hex.EncodeToString(h[:])[:10],
			Title:        cleanTitle,
			Owner:        strings.TrimSpace(owner),
			DueDate:      strings.TrimSpace(due),
			Priority:     priority,
			Status:       "open",
			Timestamp:    ts,
			SourceURI:    BuildMeetingURI(m.SpaceSlug, m.ID, ts),
			MeetingID:    m.ID,
			MeetingTitle: m.Title,
			Confidence:   conf,
		})
	}

	// 1. Scan transcript segments for decisions, risks, bookmarks, and action items.
	for _, seg := range segments {
		low := strings.ToLower(seg.Text)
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
			owner := extractOwner(seg.Text, seg.Speaker)
			due := extractDueDate(seg.Text)
			prio := detectPriority(low, seg.Text)
			addAction(cleanActionTitle(seg.Text), owner, due, prio, seg.Timestamp, 0.90)
		}
	}

	// 2. Scan handwritten black user notes for explicit action items and align each note anchor to transcript segments.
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
			defaultSpeaker := ""
			if len(matches) > 0 {
				ts = matches[0].Timestamp
				defaultSpeaker = matches[0].Speaker
			}
			owner := extractOwner(note, defaultSpeaker)
			due := extractDueDate(note)
			prio := detectPriority(low, note)
			addAction(cleanActionTitle(note), owner, due, prio, ts, 0.94)
		}
	}

	// If no explicit key points extracted yet, take up to 3 representative transcript segments.
	if len(keyPoints) == 0 {
		for i := 0; i < len(segments) && i < 3; i++ {
			keyPoints = append(keyPoints, fmt.Sprintf("[%s] %s", segments[i].Timestamp, segments[i].Text))
		}
	}

	isZh := isChineseMeeting(m, tpl)
	tplName := "Structured Co-Write"
	if isZh {
		tplName = "标准结构化纪要"
	}
	tplID := ""
	tplStyle := ""
	if tpl != nil {
		tplName = tpl.Name
		tplID = tpl.ID
		tplStyle = strings.TrimSpace(tpl.PromptTemplate)
	}

	// 3. Render dual-tone AI expansion (`enhanced_md`) with `<!-- anchor: t=HH:MM:SS -->` backlinks.
	var md strings.Builder
	fmt.Fprintf(&md, "# %s\n\n", m.Title)
	if tpl != nil && strings.TrimSpace(tpl.Name) != "" {
		if isZh {
			fmt.Fprintf(&md, "> 纪要模板：%s\n\n", tplName)
		} else {
			fmt.Fprintf(&md, "> Template: %s\n\n", tplName)
		}
	}

	if tplStyle != "" {
		// Honor custom template guidance visibly so switching templates produces distinct structured sections.
		firstLine := strings.TrimSpace(strings.Split(tplStyle, "\n")[0])
		if firstLine != "" {
			if isZh {
				fmt.Fprintf(&md, "> 模板重点：%s\n\n", firstLine)
			} else {
				fmt.Fprintf(&md, "> Template Focus: %s\n\n", firstLine)
			}
		}
	}

	// Section A: Anchored expansions corresponding to the user's black handwritten notes.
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
					uri := BuildMeetingURI(m.SpaceSlug, m.ID, seg.Timestamp)
					fmt.Fprintf(&md, "<!-- anchor: t=%s -->\n", seg.Timestamp)
					if seg.Speaker != "" {
						fmt.Fprintf(&md, "- **[%s](%s)** (%s): %s\n", seg.Timestamp, uri, seg.Speaker, seg.Text)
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
			uri := BuildMeetingURI(m.SpaceSlug, m.ID, seg.Timestamp)
			fmt.Fprintf(&md, "<!-- anchor: t=%s -->\n", seg.Timestamp)
			if seg.Speaker != "" {
				fmt.Fprintf(&md, "- **[%s](%s)** (%s): %s\n", seg.Timestamp, uri, seg.Speaker, seg.Text)
			} else {
				fmt.Fprintf(&md, "- **[%s](%s)**: %s\n", seg.Timestamp, uri, seg.Text)
			}
		}
		md.WriteString("\n")
	}

	// Section B: Decisions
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

	// Section C: Risks & Blockers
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

	// Section D: Action Items with timestamp backlinks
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

	// If template defines custom headings (e.g. "## Sales Next Steps" or "## Executive Summary"), append a focused brief.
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

	overview := fmt.Sprintf("Meeting %q (%d segments, %d handwritten anchors, %d action items).",
		m.Title, len(segments), len(userAnchors), len(actions))
	if isZh {
		overview = fmt.Sprintf("会议「%s」（%d 条逐字稿片段，%d 条手写锚点，%d 项行动项）。",
			m.Title, len(segments), len(userAnchors), len(actions))
	}

	summary := normalizeSummaryData(SummaryData{
		Overview:     overview,
		KeyPoints:    keyPoints,
		Decisions:    decisions,
		Risks:        risks,
		Speakers:     speakers,
		TemplateID:   tplID,
		TemplateName: tplName,
		EnhancedAt:   time.Now().UTC().Format(time.RFC3339),
	})

	return &EnhanceOutput{
		EnhancedMD:  strings.TrimSpace(md.String()),
		Summary:     summary,
		ActionItems: actions,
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
		segTokens := tokenSet(seg.Speaker + " " + seg.Text + " " + seg.BookmarkNote)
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

	// Deterministic top-K selection (highest overlap, earliest timestamp tie-breaker).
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
		if seg.Speaker == "" {
			continue
		}
		if _, ok := seen[seg.Speaker]; !ok {
			seen[seg.Speaker] = struct{}{}
			out = append(out, seg.Speaker)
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
