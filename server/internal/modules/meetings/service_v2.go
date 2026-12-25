package meetings

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// UpdateMeeting patches mutable metadata fields on a meeting (title, retention_policy, project_id, template_key).
func (s *Service) UpdateMeeting(ctx context.Context, id string, in UpdateMeetingInput) (*Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	m, err := s.GetMeeting(ctx, id)
	if err != nil {
		return nil, err
	}

	title := m.Title
	if in.Title != nil {
		t := strings.TrimSpace(*in.Title)
		if t == "" {
			return nil, fmt.Errorf("%w: title cannot be empty", ErrInvalidInput)
		}
		title = t
	}

	retention := m.RetentionPolicy
	purgeRawAt := m.PurgeRawAt
	if in.RetentionPolicy != nil {
		r := strings.TrimSpace(*in.RetentionPolicy)
		if !isValidRetentionPolicy(r) {
			return nil, fmt.Errorf("%w: unsupported retention_policy %q", ErrInvalidInput, r)
		}
		retention = r
		purgeRawAt = ComputePurgeRawAt(retention, m.CreatedAt)
	}

	templateKey := m.TemplateKey
	if in.TemplateKey != nil {
		tk := strings.ToLower(strings.TrimSpace(*in.TemplateKey))
		if tk == "" {
			tk = TemplateGeneral
		}
		if !IsValidTemplateKey(tk) {
			return nil, fmt.Errorf("%w: unsupported template_key %q", ErrInvalidInput, *in.TemplateKey)
		}
		templateKey = tk
	}

	var projectIDArg any
	if m.ProjectID != "" {
		projectIDArg = m.ProjectID
	}
	if in.ProjectID != nil {
		pid := strings.TrimSpace(*in.ProjectID)
		if pid == "" {
			projectIDArg = nil
		} else {
			if _, err := uuid.Parse(pid); err != nil {
				return nil, fmt.Errorf("%w: invalid project_id %q", ErrInvalidInput, pid)
			}
			projectIDArg = pid
		}
	}

	now := time.Now().UTC()
	tokenSrc := BuildMeetingSearchTokenSource(title, m.EnhancedMD, m.UserNotesMD, m.TranscriptMD)
	if _, err := s.pool.Exec(ctx, `
		UPDATE meetings
		SET title = $2,
		    retention_policy = $3,
		    purge_raw_at = $4,
		    template_key = $5,
		    project_id = $6::uuid,
		    search_tokens = to_tsvector('simple', $7),
		    updated_at = $8
		WHERE id = $1::uuid
	`, m.ID, title, retention, purgeRawAt, templateKey, projectIDArg, tokenSrc, now); err != nil {
		return nil, fmt.Errorf("meetings: update meeting: %w", err)
	}

	updated, err := s.GetMeeting(ctx, m.ID)
	if err != nil {
		return nil, err
	}
	if err := s.indexMeetingChunks(ctx, updated); err != nil {
		return nil, err
	}
	return updated, nil
}

// DeleteMeeting deletes a meeting, purges optional RAG index entries, and soft-deletes stored raw audio/attachments.
func (s *Service) DeleteMeeting(ctx context.Context, id string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	m, err := s.GetMeeting(ctx, id)
	if err != nil {
		return err
	}

	s.mu.RLock()
	audioDeleter := s.audioDeleter
	s.mu.RUnlock()

	if audioDeleter != nil {
		if m.AudioFileID != "" {
			_ = audioDeleter(ctx, m.SpaceID, m.AudioFileID)
		}
		for _, att := range m.Attachments {
			if att.FileID != "" {
				_ = audioDeleter(ctx, m.SpaceID, att.FileID)
			}
		}
	}

	if ci := s.resolveChunkIndex(); ci != nil {
		if _, err := ci.DeleteByURIs(ctx, m.SpaceID, SourceProvider, []string{m.SourceURI}); err != nil {
			return fmt.Errorf("meetings: delete indexed chunks: %w", err)
		}
	}

	tag, err := s.pool.Exec(ctx, `DELETE FROM meetings WHERE id = $1::uuid`, m.ID)
	if err != nil {
		return fmt.Errorf("meetings: delete meeting: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("%w: meeting %q", ErrNotFound, id)
	}
	return nil
}

// AttachAudio binds a persisted VFS audio file to an existing meeting and updates playback metadata.
func (s *Service) AttachAudio(ctx context.Context, id, fileID, filename, mimeType string, sizeBytes int64, durationSec int, status, stageMsg string) (*Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	m, err := s.GetMeeting(ctx, id)
	if err != nil {
		return nil, err
	}
	var fileArg, fileURIArg any
	if fid := strings.TrimSpace(fileID); fid != "" {
		if _, err := uuid.Parse(fid); err != nil {
			return nil, fmt.Errorf("%w: invalid audio_file_id %q", ErrInvalidInput, fid)
		}
		fileArg = fid
		fileURIArg = CanonicalFileURI(fid)
	}
	if status == "" {
		status = m.Status
	}
	if !isValidStatus(status) {
		return nil, fmt.Errorf("%w: invalid status %q", ErrInvalidInput, status)
	}
	if durationSec <= 0 {
		durationSec = m.DurationSec
	}

	now := time.Now().UTC()
	if _, err := s.pool.Exec(ctx, `
		UPDATE meetings
		SET audio_file_id = $2::uuid,
		    audio_file_uri = $3,
		    audio_filename = $4,
		    audio_mime_type = $5,
		    audio_size_bytes = $6,
		    duration_sec = $7,
		    status = $8,
		    stage_message = $9,
		    error_message = '',
		    raw_purged_at = NULL,
		    updated_at = $10
		WHERE id = $1::uuid
	`, m.ID, fileArg, fileURIArg, strings.TrimSpace(filename), strings.TrimSpace(mimeType), sizeBytes, durationSec, status, strings.TrimSpace(stageMsg), now); err != nil {
		return nil, fmt.Errorf("meetings: attach audio: %w", err)
	}
	return s.GetMeeting(ctx, m.ID)
}

// UpdateTranscriptionState updates the live transcription stage/progress/error state machine on a meeting.
func (s *Service) UpdateTranscriptionState(ctx context.Context, id, status string, progressPct int, stageMsg, errMsg string) error {
	if _, err := uuid.Parse(strings.TrimSpace(id)); err != nil {
		return fmt.Errorf("%w: invalid meeting id %q", ErrInvalidInput, id)
	}
	if !isValidStatus(status) {
		return fmt.Errorf("%w: invalid status %q", ErrInvalidInput, status)
	}
	if progressPct < 0 {
		progressPct = 0
	}
	if progressPct > 100 {
		progressPct = 100
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE meetings
		SET status = $2,
		    progress_pct = $3,
		    stage_message = $4,
		    error_message = $5,
		    updated_at = $6
		WHERE id = $1::uuid
	`, id, status, progressPct, strings.TrimSpace(stageMsg), strings.TrimSpace(errMsg), time.Now().UTC())
	return err
}

// ApplyTranscriptionResult writes ASR segments, markdown projection, chapters, keywords, and status='ready'
// onto an existing meeting, optionally running AI enhancement.
func (s *Service) ApplyTranscriptionResult(ctx context.Context, id string, res *TranscribeResult, templateKey string, autoEnhance bool) (*Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if res == nil || len(res.Segments) == 0 {
		return nil, fmt.Errorf("%w: empty transcription result", ErrASRFailed)
	}
	m, err := s.GetMeeting(ctx, id)
	if err != nil {
		return nil, err
	}

	parsed := buildParsedTranscript(FormatJSON, res.Segments)
	durSec := res.DurationSec
	if durSec <= 0 {
		durSec = parsed.DurationSec
	}
	if durSec <= 0 {
		durSec = m.DurationSec
	}

	tk := strings.ToLower(strings.TrimSpace(templateKey))
	if tk == "" {
		tk = m.TemplateKey
	}
	if !IsValidTemplateKey(tk) {
		tk = TemplateGeneral
	}

	chapters := buildDeterministicChapters(parsed.Segments, m.Title, isChineseText(m.Title+" "+parsed.Markdown))
	keywords := extractKeywordsFromSegments(parsed.Segments, 12)
	summary := m.SummaryJSON
	summary.Speakers = parsed.Speakers
	summary.TemplateKey = tk
	summary = normalizeSummaryData(summary)

	segBytes, _ := json.Marshal(parsed.Segments)
	chapBytes, _ := json.Marshal(chapters)
	kwBytes, _ := json.Marshal(keywords)
	sumBytes, _ := json.Marshal(summary)

	rawSegs := res.RawSegments
	if rawSegs == nil {
		rawSegs = []ASRPluginSegment{}
	}
	rawSegBytes, _ := json.Marshal(rawSegs)
	centroids := res.SpeakerCentroids
	if centroids == nil {
		centroids = map[string][]float32{}
	}
	centroidBytes, _ := json.Marshal(centroids)
	matches := res.SpeakerMatches
	if matches == nil {
		matches = map[string]ASRPluginSpeakerMatch{}
	}
	matchBytes, _ := json.Marshal(matches)
	tokenSrc := BuildMeetingSearchTokenSource(m.Title, m.EnhancedMD, m.UserNotesMD, parsed.Markdown)

	now := time.Now().UTC()
	if _, err := s.pool.Exec(ctx, `
		UPDATE meetings
		SET transcript_md = $2,
		    segments_json = $3::jsonb,
		    chapters_json = $4::jsonb,
		    keywords_json = $5::jsonb,
		    summary_json = $6::jsonb,
		    raw_segments_json = $13::jsonb,
		    speaker_centroids_json = $14::jsonb,
		    speaker_matches_json = $15::jsonb,
		    search_tokens = to_tsvector('simple', $16),
		    duration_sec = $7,
		    asr_model = $8,
		    template_key = $9,
		    status = $10,
		    progress_pct = 100,
		    stage_message = $11,
		    error_message = '',
		    updated_at = $12
		WHERE id = $1::uuid
	`, m.ID, parsed.Markdown, string(segBytes), string(chapBytes), string(kwBytes), string(sumBytes), durSec, strings.TrimSpace(res.Model), tk, StatusReady, "转写完成", now, string(rawSegBytes), string(centroidBytes), string(matchBytes), tokenSrc); err != nil {
		return nil, fmt.Errorf("meetings: apply transcription result: %w", err)
	}

	updated, err := s.GetMeeting(ctx, m.ID)
	if err != nil {
		return nil, err
	}
	if err := s.indexMeetingChunks(ctx, updated); err != nil {
		return nil, err
	}
	if autoEnhance {
		if enhanced, eErr := s.EnhanceMeetingWithOptions(ctx, updated.ID, EnhanceOptions{
			TemplateKey: tk,
		}); eErr == nil && enhanced != nil {
			return enhanced, nil
		}
	}
	return updated, nil
}

// ReplaceTranscriptFromParsed replaces a meeting's segments and transcript markdown from a parsed SRT/VTT/MD source.
func (s *Service) ReplaceTranscriptFromParsed(ctx context.Context, id string, parsed *ParsedTranscript) (*Meeting, error) {
	if parsed == nil || len(parsed.Segments) == 0 {
		return nil, fmt.Errorf("%w: parsed transcript has no segments", ErrInvalidInput)
	}
	return s.ApplyTranscriptionResult(ctx, id, &TranscribeResult{
		Text:        parsed.Markdown,
		DurationSec: parsed.DurationSec,
		DurationMS:  parsed.DurationMS,
		Segments:    parsed.Segments,
		Model:       "import:" + parsed.Format,
	}, "", false)
}

// UpdateSegment edits a single transcript segment's text and/or speaker_name, marks edited=true,
// rebuilds transcript_md & speaker summaries, and refreshes polymorphic KB chunks.
func (s *Service) UpdateSegment(ctx context.Context, meetingID, segID string, in UpdateSegmentInput) (*Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	segID = strings.TrimSpace(segID)
	if segID == "" {
		return nil, fmt.Errorf("%w: segment id is required", ErrInvalidInput)
	}
	m, err := s.GetMeeting(ctx, meetingID)
	if err != nil {
		return nil, err
	}

	segs := effectiveSegments(*m)
	found := -1
	for i := range segs {
		if segs[i].ID == segID {
			found = i
			break
		}
	}
	if found < 0 {
		return nil, fmt.Errorf("%w: segment %q", ErrNotFound, segID)
	}

	prevText := segs[found].Text
	textChanged := false
	if in.Text != nil {
		txt := strings.TrimSpace(*in.Text)
		if txt == "" {
			return nil, fmt.Errorf("%w: segment text cannot be empty", ErrInvalidInput)
		}
		if txt != prevText {
			textChanged = true
		}
		segs[found].Text = txt
		segs[found].Edited = true
	}
	if in.SpeakerName != nil {
		spk := strings.TrimSpace(*in.SpeakerName)
		segs[found].SpeakerName = spk
		segs[found].Speaker = spk
		segs[found].Edited = true
	}

	segs = normalizeSegments(segs)
	updated, err := s.persistSegmentsAndReindex(ctx, m, segs, m.ActionItems)
	if err != nil {
		return nil, err
	}
	if textChanged && prevText != "" && in.Text != nil {
		// Best-effort glossary self-evolution flywheel: capture manual segment edits into `asr_evolution_candidates`.
		_, _ = s.ExtractAndQueueEvolveDiff(ctx, EvolveDiffInput{
			OrgID:      updated.OrgID,
			MeetingID:  updated.ID,
			RawText:    prevText,
			EditedText: strings.TrimSpace(*in.Text),
		})
	}
	return updated, nil
}

// RenameSpeaker renames one speaker across all (or specified) segments in a single meeting,
// updating segments_json, transcript_md, summary_json.speakers, matching action_items.owner, and KB chunks.
func (s *Service) RenameSpeaker(ctx context.Context, meetingID string, in RenameSpeakerInput) (*Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	from := strings.TrimSpace(in.From)
	to := strings.TrimSpace(in.To)
	if from == "" || to == "" {
		return nil, fmt.Errorf("%w: both 'from' and 'to' speaker names are required", ErrInvalidInput)
	}
	m, err := s.GetMeeting(ctx, meetingID)
	if err != nil {
		return nil, err
	}

	segFilter := make(map[string]struct{}, len(in.SegmentIDs))
	for _, sid := range in.SegmentIDs {
		if t := strings.TrimSpace(sid); t != "" {
			segFilter[t] = struct{}{}
		}
	}

	segs := effectiveSegments(*m)
	matched := 0
	for i := range segs {
		if len(segFilter) > 0 {
			if _, ok := segFilter[segs[i].ID]; !ok {
				continue
			}
		}
		curName := strings.TrimSpace(firstNonEmpty(segs[i].SpeakerName, segs[i].Speaker))
		if strings.EqualFold(curName, from) || strings.EqualFold(segs[i].SpeakerID, from) {
			segs[i].SpeakerName = to
			segs[i].Speaker = to
			matched++
		}
	}
	if matched == 0 {
		return nil, fmt.Errorf("%w: speaker %q not found in meeting", ErrNotFound, from)
	}

	actions := append([]ActionItem(nil), m.ActionItems...)
	if len(segFilter) == 0 {
		for i := range actions {
			if strings.EqualFold(strings.TrimSpace(actions[i].Owner), from) {
				actions[i].Owner = to
			}
		}
	}

	segs = normalizeSegments(segs)
	return s.persistSegmentsAndReindex(ctx, m, segs, actions)
}

// GetSpeakers returns computed per-speaker talk time, turn count, word count, and ratio for a meeting.
func (s *Service) GetSpeakers(ctx context.Context, meetingID string) ([]SpeakerStat, error) {
	m, err := s.GetMeeting(ctx, meetingID)
	if err != nil {
		return nil, err
	}
	return ComputeSpeakerStats(m.Segments, m.DurationSec), nil
}

func (s *Service) persistSegmentsAndReindex(ctx context.Context, m *Meeting, segs []TranscriptSegment, actions []ActionItem) (*Meeting, error) {
	return s.persistSegmentsAndMatchesReindex(ctx, m, segs, actions, m.SpeakerMatches)
}

func (s *Service) persistSegmentsAndMatchesReindex(ctx context.Context, m *Meeting, segs []TranscriptSegment, actions []ActionItem, matches map[string]ASRPluginSpeakerMatch) (*Meeting, error) {
	md := renderSegmentsMarkdown(segs)
	summary := m.SummaryJSON
	summary.Speakers = collectSpeakers(segs)
	summary = normalizeSummaryData(summary)
	keywords := extractKeywordsFromSegments(segs, 12)

	segBytes, _ := json.Marshal(segs)
	sumBytes, _ := json.Marshal(summary)
	actBytes, _ := json.Marshal(actions)
	kwBytes, _ := json.Marshal(keywords)
	if matches == nil {
		matches = map[string]ASRPluginSpeakerMatch{}
	}
	matchBytes, _ := json.Marshal(matches)
	tokenSrc := BuildMeetingSearchTokenSource(m.Title, m.EnhancedMD, m.UserNotesMD, md)

	now := time.Now().UTC()
	if _, err := s.pool.Exec(ctx, `
		UPDATE meetings
		SET transcript_md = $2,
		    segments_json = $3::jsonb,
		    summary_json = $4::jsonb,
		    action_items = $5::jsonb,
		    keywords_json = $6::jsonb,
		    speaker_matches_json = $8::jsonb,
		    search_tokens = to_tsvector('simple', $9),
		    updated_at = $7
		WHERE id = $1::uuid
	`, m.ID, md, string(segBytes), string(sumBytes), string(actBytes), string(kwBytes), now, string(matchBytes), tokenSrc); err != nil {
		return nil, fmt.Errorf("meetings: persist updated segments: %w", err)
	}

	updated, err := s.GetMeeting(ctx, m.ID)
	if err != nil {
		return nil, err
	}
	if err := s.indexMeetingChunks(ctx, updated); err != nil {
		return nil, err
	}
	return updated, nil
}

// CreateActionItem appends a new action item to a meeting and refreshes KB search chunks.
func (s *Service) CreateActionItem(ctx context.Context, meetingID string, in CreateActionItemInput) (*Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		return nil, fmt.Errorf("%w: action item title is required", ErrInvalidInput)
	}
	prio := strings.ToLower(strings.TrimSpace(in.Priority))
	if prio == "" {
		prio = "medium"
	}
	if prio != "high" && prio != "medium" && prio != "low" {
		return nil, fmt.Errorf("%w: priority must be high|medium|low, got %q", ErrInvalidInput, in.Priority)
	}

	m, err := s.GetMeeting(ctx, meetingID)
	if err != nil {
		return nil, err
	}

	startMS := in.StartMS
	ts := strings.TrimSpace(in.Timestamp)
	if startMS <= 0 && ts != "" {
		if parsed, ok := ParseTimestampMS(ts); ok {
			startMS = parsed
		}
	}
	if ts == "" && startMS > 0 {
		ts = FormatTimestamp(int(startMS / 1000))
	}

	uri := BuildMeetingURI(m.SpaceSlug, m.ID, ts)
	if startMS > 0 {
		uri = BuildMeetingURIWithMS(m.SpaceSlug, m.ID, startMS)
	}

	h := sha256.Sum256([]byte(m.ID + "|" + title + "|" + time.Now().UTC().Format(time.RFC3339Nano)))
	item := ActionItem{
		ID:           "act_" + hex.EncodeToString(h[:])[:10],
		Title:        title,
		Owner:        strings.TrimSpace(in.Owner),
		DueDate:      strings.TrimSpace(in.DueDate),
		Priority:     prio,
		Status:       "open",
		Timestamp:    ts,
		StartMS:      startMS,
		SourceURI:    uri,
		MeetingID:    m.ID,
		MeetingTitle: m.Title,
		Confidence:   1.0,
	}
	m.ActionItems = append(m.ActionItems, item)

	actionsBytes, err := json.Marshal(m.ActionItems)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal action_items: %w", err)
	}
	if _, err := s.pool.Exec(ctx, `
		UPDATE meetings SET action_items = $2::jsonb, updated_at = $3 WHERE id = $1::uuid
	`, m.ID, string(actionsBytes), time.Now().UTC()); err != nil {
		return nil, fmt.Errorf("meetings: create action_item: %w", err)
	}

	updated, err := s.GetMeeting(ctx, m.ID)
	if err != nil {
		return nil, err
	}
	_ = s.indexMeetingChunks(ctx, updated)
	return updated, nil
}

// DeleteActionItem removes a single action item by ID from meetings.action_items.
func (s *Service) DeleteActionItem(ctx context.Context, meetingID, actionItemID string) (*Meeting, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	m, err := s.GetMeeting(ctx, meetingID)
	if err != nil {
		return nil, err
	}
	actionItemID = strings.TrimSpace(actionItemID)
	filtered := make([]ActionItem, 0, len(m.ActionItems))
	removed := false
	for _, ai := range m.ActionItems {
		if ai.ID == actionItemID {
			removed = true
			continue
		}
		filtered = append(filtered, ai)
	}
	if !removed {
		return nil, fmt.Errorf("%w: action item %q", ErrNotFound, actionItemID)
	}

	actionsBytes, _ := json.Marshal(filtered)
	if _, err := s.pool.Exec(ctx, `
		UPDATE meetings SET action_items = $2::jsonb, updated_at = $3 WHERE id = $1::uuid
	`, m.ID, string(actionsBytes), time.Now().UTC()); err != nil {
		return nil, fmt.Errorf("meetings: delete action_item: %w", err)
	}
	updated, err := s.GetMeeting(ctx, m.ID)
	if err != nil {
		return nil, err
	}
	_ = s.indexMeetingChunks(ctx, updated)
	return updated, nil
}

// RecordActionItemPush records provenance on an action item after pushing it to a table or project.
func (s *Service) RecordActionItemPush(ctx context.Context, meetingID, actionItemID string, target ActionItemPushTarget) (*Meeting, error) {
	m, err := s.GetMeeting(ctx, meetingID)
	if err != nil {
		return nil, err
	}
	found := -1
	for i := range m.ActionItems {
		if m.ActionItems[i].ID == strings.TrimSpace(actionItemID) {
			found = i
			break
		}
	}
	if found < 0 {
		return nil, fmt.Errorf("%w: action item %q", ErrNotFound, actionItemID)
	}
	if target.PushedAt == "" {
		target.PushedAt = time.Now().UTC().Format(time.RFC3339)
	}
	m.ActionItems[found].PushedTargets = append(m.ActionItems[found].PushedTargets, target)
	actionsBytes, _ := json.Marshal(m.ActionItems)
	if _, err := s.pool.Exec(ctx, `
		UPDATE meetings SET action_items = $2::jsonb, updated_at = $3 WHERE id = $1::uuid
	`, m.ID, string(actionsBytes), time.Now().UTC()); err != nil {
		return nil, fmt.Errorf("meetings: record action item push: %w", err)
	}
	return s.GetMeeting(ctx, m.ID)
}

// CreateAttachment persists a parsed meeting attachment row and re-indexes meeting KB chunks.
func (s *Service) CreateAttachment(ctx context.Context, in CreateAttachmentInput) (*Attachment, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	m, err := s.GetMeeting(ctx, in.MeetingID)
	if err != nil {
		return nil, err
	}
	filename := strings.TrimSpace(in.Filename)
	if filename == "" {
		return nil, fmt.Errorf("%w: attachment filename is required", ErrInvalidInput)
	}
	kind := strings.TrimSpace(in.Kind)
	if kind == "" {
		kind = AttachmentKindDocument
	}
	if !isValidAttachmentKind(kind) {
		return nil, fmt.Errorf("%w: unsupported attachment kind %q", ErrInvalidInput, kind)
	}
	parseStatus := strings.TrimSpace(in.ParseStatus)
	if parseStatus == "" {
		parseStatus = AttachmentParseReady
	}
	if !isValidAttachmentParseStatus(parseStatus) {
		return nil, fmt.Errorf("%w: unsupported parse_status %q", ErrInvalidInput, parseStatus)
	}

	var fileArg, fileURIArg, createdByArg any
	if fid := strings.TrimSpace(in.FileID); fid != "" {
		if _, err := uuid.Parse(fid); err != nil {
			return nil, fmt.Errorf("%w: invalid file_id %q", ErrInvalidInput, fid)
		}
		fileArg = fid
		fileURIArg = CanonicalFileURI(fid)
	}
	if cb := strings.TrimSpace(in.CreatedBy); cb != "" {
		if _, err := uuid.Parse(cb); err == nil {
			createdByArg = cb
		}
	}

	extracted := strings.TrimSpace(in.ExtractedText)
	charCount := utf8.RuneCountInString(extracted)

	var att Attachment
	var filePtr, cbPtr *string
	err = s.pool.QueryRow(ctx, `
		INSERT INTO meeting_attachments (
			meeting_id, org_id, space_id, file_id, file_uri,
			filename, mime_type, size_bytes, kind,
			parse_status, parse_error, extracted_text, char_count, created_by
		)
		VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4::uuid, $5,
			$6, $7, $8, $9,
			$10, $11, $12, $13, $14::uuid
		)
		RETURNING
			id::text, meeting_id::text, org_id::text, space_id::text, file_id::text, COALESCE(file_uri, ''),
			filename, mime_type, size_bytes, kind,
			parse_status, parse_error, extracted_text, char_count, created_by::text,
			created_at, updated_at
	`, m.ID, m.OrgID, m.SpaceID, fileArg, fileURIArg, filename, strings.TrimSpace(in.MimeType), in.SizeBytes, kind,
		parseStatus, strings.TrimSpace(in.ParseError), extracted, charCount, createdByArg).Scan(
		&att.ID, &att.MeetingID, &att.OrgID, &att.SpaceID, &filePtr, &att.FileURI,
		&att.Filename, &att.MimeType, &att.SizeBytes, &att.Kind,
		&att.ParseStatus, &att.ParseError, &att.ExtractedText, &att.CharCount, &cbPtr,
		&att.CreatedAt, &att.UpdatedAt,
	)
	if err != nil {
		return nil, fmt.Errorf("meetings: insert attachment: %w", err)
	}
	if filePtr != nil {
		att.FileID = *filePtr
		if att.FileURI == "" {
			att.FileURI = CanonicalFileURI(*filePtr)
		}
	}
	if cbPtr != nil {
		att.CreatedBy = *cbPtr
	}

	if refreshed, gErr := s.GetMeeting(ctx, m.ID); gErr == nil {
		_ = s.indexMeetingChunks(ctx, refreshed)
	}
	return &att, nil
}

// ListAttachments returns all attachments belonging to a meeting ordered newest-first.
func (s *Service) ListAttachments(ctx context.Context, meetingID string) ([]Attachment, error) {
	if _, err := uuid.Parse(strings.TrimSpace(meetingID)); err != nil {
		return nil, fmt.Errorf("%w: invalid meeting id %q", ErrInvalidInput, meetingID)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT
			id::text, meeting_id::text, org_id::text, space_id::text, file_id::text, COALESCE(file_uri, ''),
			filename, mime_type, size_bytes, kind,
			parse_status, parse_error, extracted_text, char_count, created_by::text,
			created_at, updated_at
		FROM meeting_attachments
		WHERE meeting_id = $1::uuid
		ORDER BY created_at DESC, id DESC
	`, meetingID)
	if err != nil {
		return nil, fmt.Errorf("meetings: list attachments: %w", err)
	}
	defer rows.Close()

	out := make([]Attachment, 0)
	for rows.Next() {
		var att Attachment
		var filePtr, cbPtr *string
		if err := rows.Scan(
			&att.ID, &att.MeetingID, &att.OrgID, &att.SpaceID, &filePtr, &att.FileURI,
			&att.Filename, &att.MimeType, &att.SizeBytes, &att.Kind,
			&att.ParseStatus, &att.ParseError, &att.ExtractedText, &att.CharCount, &cbPtr,
			&att.CreatedAt, &att.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("meetings: scan attachment: %w", err)
		}
		if filePtr != nil {
			att.FileID = *filePtr
			if att.FileURI == "" {
				att.FileURI = CanonicalFileURI(*filePtr)
			}
		}
		if cbPtr != nil {
			att.CreatedBy = *cbPtr
		}
		out = append(out, att)
	}
	return out, rows.Err()
}

// DeleteAttachment removes a meeting attachment, soft-deletes its stored VFS file if present, and refreshes KB chunks.
func (s *Service) DeleteAttachment(ctx context.Context, meetingID, attID string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if _, err := uuid.Parse(strings.TrimSpace(meetingID)); err != nil {
		return fmt.Errorf("%w: invalid meeting id %q", ErrInvalidInput, meetingID)
	}
	if _, err := uuid.Parse(strings.TrimSpace(attID)); err != nil {
		return fmt.Errorf("%w: invalid attachment id %q", ErrInvalidInput, attID)
	}
	var spaceID string
	var filePtr *string
	err := s.pool.QueryRow(ctx, `
		DELETE FROM meeting_attachments
		WHERE id = $1::uuid AND meeting_id = $2::uuid
		RETURNING space_id::text, file_id::text
	`, attID, meetingID).Scan(&spaceID, &filePtr)
	if err != nil {
		if err == pgx.ErrNoRows {
			return fmt.Errorf("%w: attachment %q", ErrNotFound, attID)
		}
		return fmt.Errorf("meetings: delete attachment: %w", err)
	}

	s.mu.RLock()
	audioDeleter := s.audioDeleter
	s.mu.RUnlock()
	if audioDeleter != nil && filePtr != nil && *filePtr != "" {
		_ = audioDeleter(ctx, spaceID, *filePtr)
	}

	if refreshed, gErr := s.GetMeeting(ctx, meetingID); gErr == nil {
		_ = s.indexMeetingChunks(ctx, refreshed)
	}
	return nil
}

// --- Deterministic intelligent chaptering & keyword extraction ---

func buildDeterministicChapters(segments []TranscriptSegment, fallbackTitle string, isZh bool) []Chapter {
	if len(segments) == 0 {
		return []Chapter{}
	}
	// Group segments into 1..6 coherent chapters by count/time window.
	targetChapters := 1
	switch {
	case len(segments) >= 18:
		targetChapters = 5
	case len(segments) >= 12:
		targetChapters = 4
	case len(segments) >= 6:
		targetChapters = 3
	case len(segments) >= 3:
		targetChapters = 2
	}
	perChap := (len(segments) + targetChapters - 1) / targetChapters
	if perChap < 1 {
		perChap = 1
	}

	chapters := make([]Chapter, 0, targetChapters)
	for i := 0; i < len(segments); i += perChap {
		endIdx := i + perChap
		if endIdx > len(segments) {
			endIdx = len(segments)
		}
		group := segments[i:endIdx]
		startMS := group[0].StartMS
		endMS := group[len(group)-1].EndMS
		if endMS < startMS {
			endMS = startMS
		}

		firstText := strings.TrimSpace(group[0].Text)
		title := clipRunesSimple(firstText, 24)
		if title == "" {
			if isZh {
				title = fmt.Sprintf("议题 %d", len(chapters)+1)
			} else {
				title = fmt.Sprintf("Topic %d", len(chapters)+1)
			}
		}
		var sumSB strings.Builder
		for j, s := range group {
			if j >= 3 {
				break
			}
			if j > 0 {
				sumSB.WriteString(" ")
			}
			sumSB.WriteString(strings.TrimSpace(s.Text))
		}
		summary := clipRunesSimple(sumSB.String(), 140)
		if summary == "" {
			summary = fallbackTitle
		}
		chapters = append(chapters, Chapter{
			ID:        fmt.Sprintf("chap_%d", len(chapters)+1),
			Title:     title,
			Summary:   summary,
			StartMS:   startMS,
			EndMS:     endMS,
			Timestamp: FormatTimestamp(int(startMS / 1000)),
		})
	}
	return chapters
}

var (
	reLatinWord = regexp.MustCompile(`[A-Za-z][A-Za-z0-9_-]{2,28}`)
	reCJKPhrase = regexp.MustCompile(`[\p{Han}]{2,6}`)
)

var keywordStopwords = map[string]struct{}{
	"the": {}, "and": {}, "for": {}, "that": {}, "this": {}, "with": {}, "from": {}, "will": {},
	"have": {}, "are": {}, "was": {}, "were": {}, "been": {}, "you": {}, "your": {}, "our": {},
	"can": {}, "not": {}, "but": {}, "all": {}, "about": {}, "into": {}, "more": {}, "also": {},
	"action": {}, "item": {}, "todo": {}, "please": {}, "confirmed": {}, "today": {}, "friday": {},
	"monday": {}, "speaker": {},
	"我们": {}, "你们": {}, "他们": {}, "这个": {}, "那个": {}, "可以": {}, "需要": {}, "进行": {},
	"一下": {}, "一个": {}, "已经": {}, "目前": {}, "大家": {}, "问题": {}, "然后": {}, "因为": {},
	"所以": {}, "但是": {}, "如果": {}, "没有": {}, "就是": {}, "还是": {}, "非常": {}, "比较": {},
}

func extractKeywordsFromSegments(segments []TranscriptSegment, limit int) []Keyword {
	if len(segments) == 0 || limit <= 0 {
		return []Keyword{}
	}
	type stat struct {
		display    string
		count      int
		segIDs     []string
		seenSeg    map[string]struct{}
		timestamps []int64
	}
	freq := make(map[string]*stat)

	addTerm := func(raw string, seg TranscriptSegment) {
		term := strings.TrimSpace(raw)
		if term == "" {
			return
		}
		low := strings.ToLower(term)
		if _, stop := keywordStopwords[low]; stop {
			return
		}
		st, ok := freq[low]
		if !ok {
			st = &stat{display: term, seenSeg: make(map[string]struct{})}
			freq[low] = st
		}
		st.count++
		if _, exists := st.seenSeg[seg.ID]; !exists {
			st.seenSeg[seg.ID] = struct{}{}
			st.segIDs = append(st.segIDs, seg.ID)
			st.timestamps = append(st.timestamps, seg.StartMS)
		}
	}

	for _, seg := range segments {
		for _, w := range reLatinWord.FindAllString(seg.Text, -1) {
			addTerm(w, seg)
		}
		for _, phrase := range reCJKPhrase.FindAllString(seg.Text, -1) {
			runes := []rune(phrase)
			if len(runes) <= 4 {
				addTerm(phrase, seg)
			} else {
				// Emit non-overlapping 2-3 char sub-phrases for long Chinese runs.
				for i := 0; i+2 <= len(runes); i += 2 {
					end := i + 2
					if len(runes)-i == 3 {
						end = i + 3
					}
					addTerm(string(runes[i:end]), seg)
					if end == len(runes) {
						break
					}
				}
			}
		}
	}

	items := make([]Keyword, 0, len(freq))
	for _, st := range freq {
		items = append(items, Keyword{
			Term:         st.display,
			Count:        st.count,
			SegmentIDs:   st.segIDs,
			TimestampsMS: st.timestamps,
		})
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].Count != items[j].Count {
			return items[i].Count > items[j].Count
		}
		if len(items[i].SegmentIDs) != len(items[j].SegmentIDs) {
			return len(items[i].SegmentIDs) > len(items[j].SegmentIDs)
		}
		return items[i].Term < items[j].Term
	})
	if len(items) > limit {
		items = items[:limit]
	}
	return items
}

func matchKeywordSegments(term string, segments []TranscriptSegment) ([]string, []int64) {
	low := strings.ToLower(strings.TrimSpace(term))
	if low == "" {
		return nil, nil
	}
	ids := make([]string, 0)
	times := make([]int64, 0)
	for _, seg := range segments {
		if strings.Contains(strings.ToLower(seg.Text), low) {
			ids = append(ids, seg.ID)
			times = append(times, seg.StartMS)
		}
	}
	return ids, times
}

func clipRunesSimple(s string, max int) string {
	s = strings.TrimSpace(s)
	if max <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return strings.TrimSpace(string(runes[:max])) + "…"
}

func collapseSpace(s string) string {
	var sb strings.Builder
	inSpace := false
	for _, r := range s {
		if unicode.IsSpace(r) {
			if !inSpace && sb.Len() > 0 {
				sb.WriteByte(' ')
			}
			inSpace = true
			continue
		}
		inSpace = false
		sb.WriteRune(r)
	}
	return strings.TrimSpace(sb.String())
}
