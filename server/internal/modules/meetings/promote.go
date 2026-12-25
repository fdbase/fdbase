package meetings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
)

const (
	// AuditActionMeetingPromoted is the mandatory immutable audit_logs action recorded on explicit meeting promotion.
	AuditActionMeetingPromoted = "meetings.meeting.promoted"
)

// PromoteMeetingInput configures explicit promotion of a meeting (typically from a `personal-*` space)
// into a target team/shared space with optional raw-audio stripping, speaker redaction, and voiceprint gating.
type PromoteMeetingInput struct {
	OrgID                    string
	SourceMeetingID          string
	TargetSpaceID            string
	StripRawAudio            bool
	RedactSpeakers           bool
	RedactPII                bool
	IncludeVoiceprintMatches bool
	Note                     string
	PromotedBy               string
}

// PromoteMeeting explicitly copies a meeting into targetSpaceID with strict privacy transformations:
//   - Never triggered implicitly; caller must have read permission on source space and write permission on target space.
//   - Rejects promotion to the same space (`ErrInvalidInput`).
//   - `StripRawAudio`: strips `audio_file_id`, audio metadata, and `raw_segments_json`.
//   - `RedactSpeakers`: anonymizes speaker names to deterministic `Speaker 1..N` across segments, markdown, notes, summary, and action items.
//   - Voiceprint guardrail: when target tenant `voiceprint_policy == "disabled"`, `IncludeVoiceprintMatches == false`,
//     or `RedactSpeakers == true`, `speaker_matches_json` and `speaker_centroids_json` MUST be cleared.
//   - Always writes an immutable `audit_logs` record (`meetings.meeting.promoted`).
func (s *Service) PromoteMeeting(ctx context.Context, in PromoteMeetingInput) (*Meeting, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	sourceID := strings.TrimSpace(in.SourceMeetingID)
	if _, err := uuid.Parse(sourceID); err != nil {
		return nil, fmt.Errorf("%w: invalid source meeting id %q", ErrInvalidInput, in.SourceMeetingID)
	}
	targetSpaceID := strings.TrimSpace(in.TargetSpaceID)
	if _, err := uuid.Parse(targetSpaceID); err != nil {
		return nil, fmt.Errorf("%w: invalid target_space_id %q", ErrInvalidInput, in.TargetSpaceID)
	}

	src, err := s.GetMeeting(ctx, sourceID)
	if err != nil {
		return nil, err
	}
	if reqOrg := strings.TrimSpace(in.OrgID); reqOrg != "" && src.OrgID != reqOrg {
		return nil, fmt.Errorf("%w: meeting %q", ErrNotFound, sourceID)
	}

	var targetOrgID, targetSpaceSlug string
	if err := s.pool.QueryRow(ctx, `
		SELECT org_id::text, slug FROM spaces WHERE id = $1::uuid
	`, targetSpaceID).Scan(&targetOrgID, &targetSpaceSlug); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: target space %q", ErrNotFound, targetSpaceID)
		}
		return nil, fmt.Errorf("meetings: lookup target space %s: %w", targetSpaceID, err)
	}
	if targetOrgID != src.OrgID {
		return nil, fmt.Errorf("%w: target space %q", ErrNotFound, targetSpaceID)
	}
	if targetSpaceID == src.SpaceID {
		return nil, fmt.Errorf("%w: cannot promote meeting to the same space", ErrInvalidInput)
	}

	// Enforce tenant voiceprint governance policy on promoted meeting data.
	vpState, err := s.GetVoiceprintPolicy(ctx, targetOrgID)
	if err != nil {
		return nil, err
	}
	stripVoiceprints := vpState.Policy == VoiceprintPolicyDisabled || !in.IncludeVoiceprintMatches || in.RedactSpeakers

	// Deep-copy mutable slices/maps so source meeting data is untouched.
	segments := cloneTranscriptSegments(src.Segments)
	rawSegments := cloneASRPluginSegments(src.RawSegments)
	summary := cloneSummaryData(src.SummaryJSON)
	actionItems := cloneActionItems(src.ActionItems)
	chapters := cloneChapters(src.Chapters)
	keywords := cloneKeywords(src.Keywords)

	transcriptMD := src.TranscriptMD
	userNotesMD := src.UserNotesMD
	enhancedMD := src.EnhancedMD
	title := src.Title

	var (
		audioFileID    = src.AudioFileID
		audioFileURI   = src.AudioFileURI
		audioFilename  = src.AudioFilename
		audioMimeType  = src.AudioMimeType
		audioSizeBytes = src.AudioSizeBytes
	)
	if in.StripRawAudio {
		audioFileID = ""
		audioFileURI = ""
		audioFilename = ""
		audioMimeType = ""
		audioSizeBytes = 0
		rawSegments = []ASRPluginSegment{}
	}

	if in.RedactSpeakers {
		segments, rawSegments, summary, actionItems, chapters, transcriptMD, userNotesMD, enhancedMD = redactMeetingSpeakers(
			segments, rawSegments, summary, actionItems, chapters, transcriptMD, userNotesMD, enhancedMD,
		)
		keywords = extractKeywordsFromSegments(segments, 12)
	}

	piiRedactedCount := 0
	if in.RedactPII {
		redactor := s.resolvePIIRedactor()
		if redactor == nil {
			return nil, fmt.Errorf("%w: redact_pii requested but PII redactor is not configured", ErrInvalidInput)
		}
		redactStr := func(v string) string {
			if strings.TrimSpace(v) == "" {
				return v
			}
			out, cnt := redactor.RedactText(v)
			piiRedactedCount += cnt
			return out
		}
		title = redactStr(title)
		transcriptMD = redactStr(transcriptMD)
		userNotesMD = redactStr(userNotesMD)
		enhancedMD = redactStr(enhancedMD)
		summary.Overview = redactStr(summary.Overview)
		for i := range summary.KeyPoints {
			summary.KeyPoints[i] = redactStr(summary.KeyPoints[i])
		}
		for i := range summary.Decisions {
			summary.Decisions[i] = redactStr(summary.Decisions[i])
		}
		for i := range summary.Risks {
			summary.Risks[i] = redactStr(summary.Risks[i])
		}
		for i := range segments {
			segments[i].Text = redactStr(segments[i].Text)
			segments[i].BookmarkNote = redactStr(segments[i].BookmarkNote)
		}
		for i := range rawSegments {
			rawSegments[i].Text = redactStr(rawSegments[i].Text)
		}
		for i := range chapters {
			chapters[i].Title = redactStr(chapters[i].Title)
			chapters[i].Summary = redactStr(chapters[i].Summary)
		}
		for i := range actionItems {
			actionItems[i].Title = redactStr(actionItems[i].Title)
		}
		keywords = extractKeywordsFromSegments(segments, 12)
	}

	speakerMatches := map[string]ASRPluginSpeakerMatch{}
	speakerCentroids := map[string][]float32{}
	if !stripVoiceprints {
		for k, v := range src.SpeakerMatches {
			speakerMatches[k] = v
		}
		for k, v := range src.SpeakerCentroids {
			cp := make([]float32, len(v))
			copy(cp, v)
			speakerCentroids[k] = cp
		}
	}

	if segments == nil {
		segments = []TranscriptSegment{}
	}
	if rawSegments == nil {
		rawSegments = []ASRPluginSegment{}
	}
	if actionItems == nil {
		actionItems = []ActionItem{}
	}
	if chapters == nil {
		chapters = []Chapter{}
	}
	if keywords == nil {
		keywords = []Keyword{}
	}
	summary = normalizeSummaryData(summary)

	summaryJSON, err := json.Marshal(summary)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal promoted summary_json: %w", err)
	}
	actionsJSON, err := json.Marshal(actionItems)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal promoted action_items: %w", err)
	}
	segmentsJSON, err := json.Marshal(segments)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal promoted segments_json: %w", err)
	}
	chaptersJSON, err := json.Marshal(chapters)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal promoted chapters_json: %w", err)
	}
	keywordsJSON, err := json.Marshal(keywords)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal promoted keywords_json: %w", err)
	}
	rawSegmentsJSON, err := json.Marshal(rawSegments)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal promoted raw_segments_json: %w", err)
	}
	centroidsJSON, err := json.Marshal(speakerCentroids)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal promoted speaker_centroids_json: %w", err)
	}
	matchesJSON, err := json.Marshal(speakerMatches)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal promoted speaker_matches_json: %w", err)
	}

	tokenSrc := BuildMeetingSearchTokenSource(title, enhancedMD, userNotesMD, transcriptMD)
	now := time.Now().UTC()

	var audioIDArg, audioURIArg any
	if audioFileID != "" {
		audioIDArg = audioFileID
		audioURIArg = firstNonEmpty(audioFileURI, CanonicalFileURI(audioFileID))
	}
	promotedByArg := nullableUUIDArg(in.PromotedBy)
	createdByArg := nullableUUIDArg(firstNonEmpty(in.PromotedBy, src.CreatedBy))

	row := s.pool.QueryRow(ctx, `
		INSERT INTO meetings (
			org_id, space_id, title, source,
			status, progress_pct, stage_message, error_message, asr_model,
			audio_file_id, audio_file_uri, audio_filename, audio_mime_type, audio_size_bytes,
			transcript_md_path, transcript_md, user_notes_md, enhanced_md,
			summary_json, action_items, segments_json, chapters_json, keywords_json,
			raw_segments_json, speaker_centroids_json, speaker_matches_json, search_tokens,
			template_key, consent_mode, consent_ack_at, retention_policy, purge_raw_at, raw_purged_at,
			duration_sec, created_by,
			promoted_from_meeting_id, promoted_by, promoted_at,
			created_at, updated_at
		)
		VALUES (
			$1::uuid, $2::uuid, $3, $4,
			$5, $6, $7, $8, $9,
			$10::uuid, $11, $12, $13, $14,
			'', $15, $16, $17,
			$18::jsonb, $19::jsonb, $20::jsonb, $21::jsonb, $22::jsonb,
			$23::jsonb, $24::jsonb, $25::jsonb, to_tsvector('simple', $26),
			$27, $28, $29, $30, $31, $32,
			$33, $34::uuid,
			$35::uuid, $36::uuid, $37,
			$37, $37
		)
		RETURNING
			id::text, org_id::text, space_id::text, $38::text,
			title, source,
			status, progress_pct, stage_message, error_message, asr_model,
			audio_file_id::text, COALESCE(audio_file_uri, ''), COALESCE(target_table_uri, ''),
			audio_filename, audio_mime_type, audio_size_bytes,
			transcript_md_path, transcript_md, user_notes_md, enhanced_md,
			summary_json, action_items, segments_json, chapters_json, keywords_json,
			COALESCE(raw_segments_json, '[]'::jsonb), COALESCE(speaker_centroids_json, '{}'::jsonb), COALESCE(speaker_matches_json, '{}'::jsonb),
			template_key, project_id::text,
			consent_mode, consent_ack_at, retention_policy, purge_raw_at, raw_purged_at,
			duration_sec, created_by::text,
			promoted_from_meeting_id::text, promoted_by::text, promoted_at, capture_session_id::text,
			created_at, updated_at
	`,
		targetOrgID, targetSpaceID, title, src.Source,
		src.Status, src.ProgressPct, src.StageMessage, src.ErrorMessage, src.ASRModel,
		audioIDArg, audioURIArg, audioFilename, audioMimeType, audioSizeBytes,
		transcriptMD, userNotesMD, enhancedMD,
		string(summaryJSON), string(actionsJSON), string(segmentsJSON), string(chaptersJSON), string(keywordsJSON),
		string(rawSegmentsJSON), string(centroidsJSON), string(matchesJSON), tokenSrc,
		firstNonEmpty(src.TemplateKey, TemplateGeneral), src.ConsentMode, src.ConsentAckAt, src.RetentionPolicy, src.PurgeRawAt, src.RawPurgedAt,
		src.DurationSec, createdByArg,
		src.ID, promotedByArg, now, targetSpaceSlug,
	)

	promoted, err := scanMeetingRow(row)
	if err != nil {
		return nil, fmt.Errorf("meetings: insert promoted meeting: %w", err)
	}

	_ = s.indexMeetingChunks(ctx, &promoted)

	s.recordAudit(ctx, contracts.AuditRecordInput{
		OrgID:      targetOrgID,
		ActorType:  "user",
		ActorID:    strings.TrimSpace(in.PromotedBy),
		Action:     AuditActionMeetingPromoted,
		TargetType: "meeting",
		TargetID:   promoted.ID,
		Detail: map[string]any{
			"source_meeting_id":          src.ID,
			"source_space_id":            src.SpaceID,
			"source_space_slug":          src.SpaceSlug,
			"target_space_id":            targetSpaceID,
			"target_space_slug":          targetSpaceSlug,
			"strip_raw_audio":            in.StripRawAudio,
			"redact_speakers":            in.RedactSpeakers,
			"redact_pii":                 in.RedactPII,
			"pii_findings_redacted":      piiRedactedCount,
			"include_voiceprint_matches": in.IncludeVoiceprintMatches,
			"voiceprint_policy":          vpState.Policy,
			"voiceprints_stripped":       stripVoiceprints,
			"note":                       strings.TrimSpace(in.Note),
		},
	})

	return &promoted, nil
}

// redactMeetingSpeakers deterministically maps every distinct speaker identity into `Speaker 1..N`
// and scrubs original names from segments, raw segments, transcript markdown, notes, summaries, chapters, and action items.
func redactMeetingSpeakers(
	segments []TranscriptSegment,
	rawSegments []ASRPluginSegment,
	summary SummaryData,
	actionItems []ActionItem,
	chapters []Chapter,
	transcriptMD, userNotesMD, enhancedMD string,
) (
	[]TranscriptSegment,
	[]ASRPluginSegment,
	SummaryData,
	[]ActionItem,
	[]Chapter,
	string,
	string,
	string,
) {
	keyToIdx := make(map[string]int)
	aliasToLabel := make(map[string]string)
	nextIdx := 1

	assignSpeaker := func(names ...string) int {
		for _, n := range names {
			trimmed := strings.TrimSpace(n)
			if trimmed == "" {
				continue
			}
			low := strings.ToLower(trimmed)
			if idx, ok := keyToIdx[low]; ok {
				for _, m := range names {
					if mt := strings.TrimSpace(m); mt != "" {
						keyToIdx[strings.ToLower(mt)] = idx
						aliasToLabel[mt] = fmt.Sprintf("Speaker %d", idx)
					}
				}
				return idx
			}
		}
		hasAny := false
		for _, n := range names {
			if strings.TrimSpace(n) != "" {
				hasAny = true
				break
			}
		}
		if !hasAny {
			return 0
		}
		idx := nextIdx
		nextIdx++
		label := fmt.Sprintf("Speaker %d", idx)
		for _, n := range names {
			if nt := strings.TrimSpace(n); nt != "" {
				keyToIdx[strings.ToLower(nt)] = idx
				aliasToLabel[nt] = label
			}
		}
		return idx
	}

	for i := range segments {
		idx := assignSpeaker(segments[i].SpeakerName, segments[i].Speaker, segments[i].SpeakerID)
		if idx > 0 {
			label := fmt.Sprintf("Speaker %d", idx)
			segments[i].SpeakerID = fmt.Sprintf("speaker_%d", idx)
			segments[i].SpeakerName = label
			segments[i].Speaker = label
		}
	}
	for i := range rawSegments {
		idx := assignSpeaker(rawSegments[i].Speaker, rawSegments[i].SpeakerID)
		if idx > 0 {
			label := fmt.Sprintf("Speaker %d", idx)
			rawSegments[i].SpeakerID = fmt.Sprintf("speaker_%d", idx)
			rawSegments[i].Speaker = label
		}
	}
	redactedSummarySpeakers := make([]string, 0, len(summary.Speakers))
	seenSpk := make(map[string]bool)
	for _, spk := range summary.Speakers {
		idx := assignSpeaker(spk)
		if idx > 0 {
			label := fmt.Sprintf("Speaker %d", idx)
			if !seenSpk[label] {
				redactedSummarySpeakers = append(redactedSummarySpeakers, label)
				seenSpk[label] = true
			}
		}
	}
	if len(redactedSummarySpeakers) == 0 && nextIdx > 1 {
		for idx := 1; idx < nextIdx; idx++ {
			redactedSummarySpeakers = append(redactedSummarySpeakers, fmt.Sprintf("Speaker %d", idx))
		}
	}
	summary.Speakers = redactedSummarySpeakers

	for i := range actionItems {
		if strings.TrimSpace(actionItems[i].Owner) != "" {
			idx := assignSpeaker(actionItems[i].Owner)
			if idx > 0 {
				actionItems[i].Owner = fmt.Sprintf("Speaker %d", idx)
			}
		}
	}

	// Build longest-first replacer to scrub real speaker names from all free-text fields.
	names := make([]string, 0, len(aliasToLabel))
	for orig := range aliasToLabel {
		// Skip generic technical speaker_N placeholders that match target labels.
		if strings.HasPrefix(strings.ToLower(orig), "speaker ") {
			continue
		}
		names = append(names, orig)
	}
	sort.Slice(names, func(i, j int) bool {
		if len(names[i]) != len(names[j]) {
			return len(names[i]) > len(names[j])
		}
		return names[i] < names[j]
	})

	pairs := make([]string, 0, len(names)*2)
	for _, orig := range names {
		pairs = append(pairs, orig, aliasToLabel[orig])
	}
	var replacer *strings.Replacer
	if len(pairs) > 0 {
		replacer = strings.NewReplacer(pairs...)
	}
	scrub := func(text string) string {
		if replacer == nil || text == "" {
			return text
		}
		return replacer.Replace(text)
	}

	for i := range segments {
		segments[i].Text = scrub(segments[i].Text)
		segments[i].BookmarkNote = scrub(segments[i].BookmarkNote)
	}
	for i := range rawSegments {
		rawSegments[i].Text = scrub(rawSegments[i].Text)
	}
	if len(segments) > 0 {
		transcriptMD = buildParsedTranscript(FormatMarkdown, segments).Markdown
	} else {
		transcriptMD = scrub(transcriptMD)
	}
	userNotesMD = scrub(userNotesMD)
	enhancedMD = scrub(enhancedMD)
	summary.Overview = scrub(summary.Overview)
	for i := range summary.KeyPoints {
		summary.KeyPoints[i] = scrub(summary.KeyPoints[i])
	}
	for i := range summary.Decisions {
		summary.Decisions[i] = scrub(summary.Decisions[i])
	}
	for i := range summary.Risks {
		summary.Risks[i] = scrub(summary.Risks[i])
	}
	for i := range chapters {
		chapters[i].Title = scrub(chapters[i].Title)
		chapters[i].Summary = scrub(chapters[i].Summary)
	}
	for i := range actionItems {
		actionItems[i].Title = scrub(actionItems[i].Title)
	}

	return segments, rawSegments, summary, actionItems, chapters, transcriptMD, userNotesMD, enhancedMD
}

func cloneTranscriptSegments(in []TranscriptSegment) []TranscriptSegment {
	out := make([]TranscriptSegment, len(in))
	copy(out, in)
	return out
}

func cloneASRPluginSegments(in []ASRPluginSegment) []ASRPluginSegment {
	out := make([]ASRPluginSegment, len(in))
	copy(out, in)
	return out
}

func cloneSummaryData(in SummaryData) SummaryData {
	out := in
	out.KeyPoints = append([]string{}, in.KeyPoints...)
	out.Decisions = append([]string{}, in.Decisions...)
	out.Risks = append([]string{}, in.Risks...)
	out.Speakers = append([]string{}, in.Speakers...)
	return normalizeSummaryData(out)
}

func cloneActionItems(in []ActionItem) []ActionItem {
	out := make([]ActionItem, len(in))
	for i, item := range in {
		cp := item
		cp.PushedTargets = append([]ActionItemPushTarget{}, item.PushedTargets...)
		out[i] = cp
	}
	return out
}

func cloneChapters(in []Chapter) []Chapter {
	out := make([]Chapter, len(in))
	copy(out, in)
	return out
}

func cloneKeywords(in []Keyword) []Keyword {
	out := make([]Keyword, len(in))
	for i, kw := range in {
		cp := kw
		cp.SegmentIDs = append([]string{}, kw.SegmentIDs...)
		cp.TimestampsMS = append([]int64{}, kw.TimestampsMS...)
		out[i] = cp
	}
	return out
}
