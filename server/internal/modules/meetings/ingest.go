package meetings

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

var (
	reAnchorComment = regexp.MustCompile(`<!--\s*anchor:\s*t=([0-9]{1,2}:[0-9]{2}(?::[0-9]{2})?)\s*-->`)
	reBracketTime   = regexp.MustCompile(`^\*{0,2}\[([0-9]{1,2}:[0-9]{2}(?::[0-9]{2})?)\]\s*([^:\n*]{0,40}?)\*{0,2}\s*[:：]\s*(.+)$`)
	reBracketOnly   = regexp.MustCompile(`^\*{0,2}\[([0-9]{1,2}:[0-9]{2}(?::[0-9]{2})?)\]\*{0,2}\s+(.+)$`)
	reVTTVoiceTag   = regexp.MustCompile(`(?i)<v(?:\.[^>\s]+)?\s+([^>]+)>(.*?)(?:</v>|$)`)
	reHTMLTag       = regexp.MustCompile(`<[^>]+>`)
	reJSONFence     = regexp.MustCompile("(?s)```json\\s*(\\{.*?\\}|\\[.*?\\])\\s*```")
	reSpeakerPrefix = regexp.MustCompile(`^([\p{L}\p{N}_ .-]{1,36}?)\s*[:：]\s+(.+)$`)
	reBracketSpk    = regexp.MustCompile(`^\[([\p{L}\p{N}_ .-]{1,36})\]\s*(.+)$`)
)

// FormatTimestamp formats a non-negative number of seconds as HH:MM:SS.
func FormatTimestamp(sec int) string {
	if sec < 0 {
		sec = 0
	}
	h := sec / 3600
	m := (sec % 3600) / 60
	s := sec % 60
	return fmt.Sprintf("%02d:%02d:%02d", h, m, s)
}

// ParseTimestamp parses HH:MM:SS(.mmm|,mmm), MM:SS(.mmm|,mmm), or plain seconds into integer seconds.
func ParseTimestamp(raw string) (int, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, false
	}
	// Strip fractional milliseconds (',' or '.').
	if idx := strings.IndexAny(s, ",."); idx >= 0 {
		s = s[:idx]
	}
	if !strings.Contains(s, ":") {
		v, err := strconv.Atoi(s)
		if err != nil || v < 0 {
			return 0, false
		}
		return v, true
	}
	parts := strings.Split(s, ":")
	if len(parts) == 2 {
		m, err1 := strconv.Atoi(parts[0])
		sec, err2 := strconv.Atoi(parts[1])
		if err1 != nil || err2 != nil || m < 0 || sec < 0 || sec >= 60 {
			return 0, false
		}
		return m*60 + sec, true
	}
	if len(parts) == 3 {
		h, err1 := strconv.Atoi(parts[0])
		m, err2 := strconv.Atoi(parts[1])
		sec, err3 := strconv.Atoi(parts[2])
		if err1 != nil || err2 != nil || err3 != nil || h < 0 || m < 0 || m >= 60 || sec < 0 || sec >= 60 {
			return 0, false
		}
		return h*3600 + m*60 + sec, true
	}
	return 0, false
}

// BuildMeetingURI formats the canonical polymorphic fdb:// URI for a meeting and optional time anchor.
func BuildMeetingURI(spaceSlug, meetingID, timestamp string) string {
	u := extsdk.ResourceURI{
		Space:      strings.TrimSpace(spaceSlug),
		Provider:   SourceProvider,
		Kind:       SourceKind,
		ResourceID: strings.TrimSpace(meetingID),
	}
	if ts := strings.TrimSpace(timestamp); ts != "" {
		u.Anchor = "t=" + ts
	}
	return u.Format()
}

// ValidatePersonalIsolation enforces REQ-16 personal space isolation:
// personal wearable/companion `audio_ingest` payloads MUST land in a `personal-*` space
// unless the caller explicitly authorizes sharing into a team/public space.
func ValidatePersonalIsolation(source, spaceSlug string, isPersonalDevice, allowSharedSpace bool) error {
	if source != SourceAudioIngest || !isPersonalDevice {
		return nil
	}
	slug := strings.ToLower(strings.TrimSpace(spaceSlug))
	if strings.HasPrefix(slug, "personal-") {
		return nil
	}
	if allowSharedSpace {
		return nil
	}
	return fmt.Errorf("%w: target space %q is not a personal-* space", ErrPersonalIsolationRequired, spaceSlug)
}

// ComputePurgeRawAt calculates the raw audio/transcript purge deadline for a retention policy.
func ComputePurgeRawAt(policy string, base time.Time) *time.Time {
	b := base.UTC()
	switch policy {
	case RetentionBurn24h:
		t := b.Add(24 * time.Hour)
		return &t
	case RetentionBurn7d:
		t := b.Add(7 * 24 * time.Hour)
		return &t
	default:
		return nil
	}
}

// ParseSRT normalizes SubRip (.srt) subtitles (Tencent Meeting, Feishu, Zoom, Teams, Whisper)
// into canonical Markdown with `<!-- anchor: t=HH:MM:SS -->` timestamp anchors.
func ParseSRT(raw string) (*ParsedTranscript, error) {
	cleaned := normalizeLineEndings(raw)
	if strings.TrimSpace(cleaned) == "" {
		return nil, fmt.Errorf("%w: srt transcript is empty", ErrInvalidInput)
	}

	blocks := splitBlankLineBlocks(cleaned)
	segments := make([]TranscriptSegment, 0, len(blocks))
	for _, block := range blocks {
		lines := nonEmptyTrimmedLines(block)
		if len(lines) == 0 {
			continue
		}
		timeIdx := -1
		for i, line := range lines {
			if strings.Contains(line, "-->") {
				timeIdx = i
				break
			}
		}
		if timeIdx < 0 || timeIdx+1 >= len(lines) {
			continue
		}
		startSec, endSec, ok := parseCueRange(lines[timeIdx])
		if !ok {
			continue
		}
		body := strings.Join(lines[timeIdx+1:], " ")
		speaker, text := extractSpeakerAndText(body)
		if text == "" {
			continue
		}
		segments = append(segments, TranscriptSegment{
			StartSec:  startSec,
			EndSec:    endSec,
			Timestamp: FormatTimestamp(startSec),
			Speaker:   speaker,
			Text:      text,
		})
	}
	if len(segments) == 0 {
		return nil, fmt.Errorf("%w: no valid SRT cues found", ErrInvalidInput)
	}
	return buildParsedTranscript(FormatSRT, segments), nil
}

// ParseVTT normalizes WebVTT (.vtt) captions (Zoom, Teams, Google Meet, browser recorders)
// into canonical Markdown with `<!-- anchor: t=HH:MM:SS -->` timestamp anchors.
func ParseVTT(raw string) (*ParsedTranscript, error) {
	cleaned := normalizeLineEndings(raw)
	if strings.TrimSpace(cleaned) == "" {
		return nil, fmt.Errorf("%w: vtt transcript is empty", ErrInvalidInput)
	}

	blocks := splitBlankLineBlocks(cleaned)
	segments := make([]TranscriptSegment, 0, len(blocks))
	for _, block := range blocks {
		lines := nonEmptyTrimmedLines(block)
		if len(lines) == 0 {
			continue
		}
		firstUpper := strings.ToUpper(lines[0])
		if strings.HasPrefix(firstUpper, "WEBVTT") ||
			strings.HasPrefix(firstUpper, "NOTE") ||
			strings.HasPrefix(firstUpper, "STYLE") ||
			strings.HasPrefix(firstUpper, "REGION") {
			continue
		}
		timeIdx := -1
		for i, line := range lines {
			if strings.Contains(line, "-->") {
				timeIdx = i
				break
			}
		}
		if timeIdx < 0 || timeIdx+1 >= len(lines) {
			continue
		}
		startSec, endSec, ok := parseCueRange(lines[timeIdx])
		if !ok {
			continue
		}
		body := strings.Join(lines[timeIdx+1:], " ")
		speaker, text := extractSpeakerAndText(body)
		if text == "" {
			continue
		}
		segments = append(segments, TranscriptSegment{
			StartSec:  startSec,
			EndSec:    endSec,
			Timestamp: FormatTimestamp(startSec),
			Speaker:   speaker,
			Text:      text,
		})
	}
	if len(segments) == 0 {
		return nil, fmt.Errorf("%w: no valid WebVTT cues found", ErrInvalidInput)
	}
	return buildParsedTranscript(FormatVTT, segments), nil
}

type rawStructuredPayload struct {
	Title       string                `json:"title"`
	DurationSec int                   `json:"duration_sec"`
	Markdown    string                `json:"markdown"`
	Segments    []rawStructuredSeg    `json:"segments"`
	Bookmarks   []rawStructuredBmk    `json:"bookmarks"`
	Utterances  []rawStructuredSeg    `json:"utterances"`
	Transcript  []rawStructuredSeg    `json:"transcript"`
	Anchors     []rawStructuredBmk    `json:"anchors"`
}

type rawStructuredSeg struct {
	StartSec     *int    `json:"start_sec"`
	EndSec       *int    `json:"end_sec"`
	Start        any     `json:"start"`
	End          any     `json:"end"`
	Timestamp    string  `json:"timestamp"`
	Time         string  `json:"time"`
	T            string  `json:"t"`
	Speaker      string  `json:"speaker"`
	SpeakerName  string  `json:"speaker_name"`
	Role         string  `json:"role"`
	Text         string  `json:"text"`
	Content      string  `json:"content"`
	Bookmarked   bool    `json:"bookmarked"`
	Bookmark     bool    `json:"bookmark"`
	BookmarkNote string  `json:"bookmark_note"`
	Note         string  `json:"note"`
}

type rawStructuredBmk struct {
	StartSec  *int   `json:"start_sec"`
	Timestamp string `json:"timestamp"`
	Time      string `json:"time"`
	T         string `json:"t"`
	Note      string `json:"note"`
	Label     string `json:"label"`
	Text      string `json:"text"`
}

// ParseStructuredTranscript normalizes FDBase Audio & Context Ingest payloads:
//   - Companion-device JSON (`{"segments":[...],"bookmarks":[...]}` or segment array `[...]`)
//   - Hybrid Markdown + fenced ```json ... ``` payloads (e.g. companion app incremental sync)
//   - Markdown / plain-text transcripts carrying `<!-- anchor: t=HH:MM:SS -->` or `[HH:MM:SS]` markers
//
// All outputs are standardized into Markdown with `<!-- anchor: t=HH:MM:SS -->` timestamps.
func ParseStructuredTranscript(raw string) (*ParsedTranscript, error) {
	return parseStructuredTranscript(raw, false)
}

func parseStructuredTranscript(raw string, strictJSON bool) (*ParsedTranscript, error) {
	cleaned := normalizeLineEndings(raw)
	trimmed := strings.TrimSpace(cleaned)
	if trimmed == "" {
		return nil, fmt.Errorf("%w: structured transcript is empty", ErrInvalidInput)
	}

	var segments []TranscriptSegment
	var bookmarks []rawStructuredBmk
	var declaredDuration int
	var format string

	// Case 1: Pure JSON object or array.
	// Note: Standard timestamped plain-text transcripts like "[00:00:12] Alice: ..." also begin with '[',
	// so unless strictJSON is requested, fall back cleanly to Markdown/timestamp/plain parsing on JSON decode error.
	parsedAsJSON := false
	if strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") {
		segs, bmks, dur, extraMD, err := decodeStructuredJSON([]byte(trimmed))
		if err != nil {
			if strictJSON {
				return nil, fmt.Errorf("%w: invalid structured JSON transcript: %v", ErrInvalidInput, err)
			}
		} else {
			segments = append(segments, segs...)
			bookmarks = append(bookmarks, bmks...)
			declaredDuration = dur
			if len(segments) == 0 && strings.TrimSpace(extraMD) != "" {
				segments = append(segments, parseMarkdownTranscriptSegments(extraMD)...)
			}
			format = FormatJSON
			parsedAsJSON = true
		}
	}
	if !parsedAsJSON {
		// Case 2: Markdown / timestamped text + optional fenced ```json ... ``` payload.
		format = FormatMarkdown
		mdWithoutJSON := cleaned
		if matches := reJSONFence.FindAllStringSubmatch(cleaned, -1); len(matches) > 0 {
			for _, m := range matches {
				if len(m) >= 2 {
					segs, bmks, dur, _, err := decodeStructuredJSON([]byte(m[1]))
					if err == nil {
						segments = append(segments, segs...)
						bookmarks = append(bookmarks, bmks...)
						if dur > declaredDuration {
							declaredDuration = dur
						}
					}
				}
			}
			mdWithoutJSON = reJSONFence.ReplaceAllString(cleaned, "")
		}
		mdSegs := parseMarkdownTranscriptSegments(mdWithoutJSON)
		if len(segments) == 0 {
			segments = mdSegs
		} else if len(mdSegs) > 0 {
			// Merge unique markdown segments not already represented at the same timestamp+text.
			seen := make(map[string]struct{}, len(segments))
			for _, s := range segments {
				seen[s.Timestamp+"|"+strings.TrimSpace(s.Text)] = struct{}{}
			}
			for _, ms := range mdSegs {
				key := ms.Timestamp + "|" + strings.TrimSpace(ms.Text)
				if _, exists := seen[key]; !exists {
					segments = append(segments, ms)
					seen[key] = struct{}{}
				}
			}
		}
	}

	// Merge standalone bookmarks ("记一下" anchors) onto matching or new segments.
	for _, b := range bookmarks {
		sec := resolveBookmarkSec(b)
		note := firstNonEmpty(b.Note, b.Label, b.Text)
		if note == "" {
			note = "Bookmark"
		}
		matched := false
		for i := range segments {
			diff := segments[i].StartSec - sec
			if diff < 0 {
				diff = -diff
			}
			if diff <= 3 {
				segments[i].Bookmarked = true
				if segments[i].BookmarkNote == "" {
					segments[i].BookmarkNote = note
				}
				matched = true
				break
			}
		}
		if !matched {
			segments = append(segments, TranscriptSegment{
				StartSec:     sec,
				Timestamp:    FormatTimestamp(sec),
				Text:         note,
				Bookmarked:   true,
				BookmarkNote: note,
			})
		}
	}

	if len(segments) == 0 {
		// Plain text fallback: wrap paragraphs with anchor t=00:00:00.
		for _, line := range nonEmptyTrimmedLines(cleaned) {
			speaker, text := extractSpeakerAndText(line)
			if text == "" {
				continue
			}
			segments = append(segments, TranscriptSegment{
				StartSec:  0,
				Timestamp: FormatTimestamp(0),
				Speaker:   speaker,
				Text:      text,
			})
		}
		format = FormatPlain
	}

	if len(segments) == 0 {
		return nil, fmt.Errorf("%w: transcript contained no parseable content", ErrInvalidInput)
	}

	sort.SliceStable(segments, func(i, j int) bool {
		return segments[i].StartSec < segments[j].StartSec
	})

	parsed := buildParsedTranscript(format, segments)
	if declaredDuration > parsed.DurationSec {
		parsed.DurationSec = declaredDuration
	}
	return parsed, nil
}

// ParseTranscript dispatches transcript normalization by explicit format or auto-detection.
func ParseTranscript(raw, format string) (*ParsedTranscript, error) {
	trimmed := strings.TrimSpace(normalizeLineEndings(raw))
	if trimmed == "" {
		return &ParsedTranscript{
			Format:    FormatPlain,
			Markdown:  "",
			Segments:  []TranscriptSegment{},
			Speakers:  []string{},
			Bookmarks: []TranscriptSegment{},
		}, nil
	}

	switch strings.ToLower(strings.TrimSpace(format)) {
	case FormatSRT:
		return ParseSRT(trimmed)
	case FormatVTT:
		return ParseVTT(trimmed)
	case FormatJSON:
		return parseStructuredTranscript(trimmed, true)
	case FormatMarkdown:
		return parseStructuredTranscript(trimmed, false)
	case FormatPlain:
		if mdSegs := parseMarkdownTranscriptSegments(trimmed); len(mdSegs) > 0 {
			return buildParsedTranscript(FormatPlain, mdSegs), nil
		}
		lines := nonEmptyTrimmedLines(trimmed)
		segs := make([]TranscriptSegment, 0, len(lines))
		for _, l := range lines {
			spk, txt := extractSpeakerAndText(l)
			if txt == "" {
				continue
			}
			segs = append(segs, TranscriptSegment{
				StartSec:  0,
				Timestamp: FormatTimestamp(0),
				Speaker:   spk,
				Text:      txt,
			})
		}
		return buildParsedTranscript(FormatPlain, segs), nil
	case "", FormatAuto:
		if strings.HasPrefix(strings.ToUpper(trimmed), "WEBVTT") {
			return ParseVTT(trimmed)
		}
		if strings.Contains(trimmed, "-->") {
			if p, err := ParseSRT(trimmed); err == nil {
				return p, nil
			}
			if p, err := ParseVTT(trimmed); err == nil {
				return p, nil
			}
		}
		return parseStructuredTranscript(trimmed, false)
	default:
		return nil, fmt.Errorf("%w: unsupported transcript format %q", ErrInvalidInput, format)
	}
}

// IngestTranscript implements FDBase Audio & Context Ingest:
//   - Enforces personal wearable/companion isolation (`personal-*` space required unless explicitly authorized)
//   - Enforces compliance rules (cross-meeting voiceprint prohibited, `consent_ack_at` recorded, `purge_raw_at` computed)
//   - Normalizes SRT / VTT / Markdown+JSON / Plain into canonical `<!-- anchor: t=HH:MM:SS -->` Markdown
//   - Persists the meeting into `meetings` and indexes it polymorphically into microkernel `document_chunks`
func (s *Service) IngestTranscript(ctx context.Context, in IngestInput) (*Meeting, error) {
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

	// Resolve canonical org_id and space_slug from microkernel spaces table.
	var dbOrgID, dbSpaceSlug string
	if err := s.pool.QueryRow(ctx, `
		SELECT org_id::text, slug FROM spaces WHERE id = $1::uuid
	`, spaceID).Scan(&dbOrgID, &dbSpaceSlug); err != nil {
		if err == pgx.ErrNoRows {
			return nil, fmt.Errorf("%w: space %q", ErrNotFound, spaceID)
		}
		return nil, fmt.Errorf("meetings: lookup space %s: %w", spaceID, err)
	}

	orgID := strings.TrimSpace(in.OrgID)
	if orgID == "" {
		orgID = dbOrgID
	}
	spaceSlug := strings.TrimSpace(in.SpaceSlug)
	if spaceSlug == "" {
		spaceSlug = dbSpaceSlug
	}

	// REQ-16 personal wearable/companion device isolation guardrail.
	if err := ValidatePersonalIsolation(source, dbSpaceSlug, in.IsPersonalDevice, in.AllowSharedSpace); err != nil {
		return nil, err
	}

	parsed, err := ParseTranscript(in.TranscriptRaw, in.Format)
	if err != nil {
		return nil, err
	}

	durationSec := in.DurationSec
	if durationSec <= 0 {
		durationSec = parsed.DurationSec
	}
	if durationSec < 0 {
		durationSec = 0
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

	purgeRawAt := ComputePurgeRawAt(retention, now)

	// Merge any companion device bookmarks into initial user_notes_md if user_notes_md is empty
	// (never overwrites user-supplied notes).
	userNotes := in.UserNotesMD
	if strings.TrimSpace(userNotes) == "" && len(parsed.Bookmarks) > 0 {
		var sb strings.Builder
		for _, bm := range parsed.Bookmarks {
			note := bm.BookmarkNote
			if note == "" {
				note = bm.Text
			}
			fmt.Fprintf(&sb, "- [%s] %s\n", bm.Timestamp, note)
		}
		userNotes = strings.TrimSpace(sb.String())
	}

	var audioFileIDArg any
	if af := strings.TrimSpace(in.AudioFileID); af != "" {
		if _, err := uuid.Parse(af); err != nil {
			return nil, fmt.Errorf("%w: invalid audio_file_id %q", ErrInvalidInput, af)
		}
		audioFileIDArg = af
	}
	var createdByArg any
	if cb := strings.TrimSpace(in.CreatedBy); cb != "" {
		if _, err := uuid.Parse(cb); err != nil {
			return nil, fmt.Errorf("%w: invalid created_by %q", ErrInvalidInput, cb)
		}
		createdByArg = cb
	}

	summary := normalizeSummaryData(SummaryData{
		Speakers: parsed.Speakers,
	})
	summaryJSON, err := json.Marshal(summary)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal summary_json: %w", err)
	}

	var meeting Meeting
	var audioFileIDPtr, createdByPtr *string
	var rawSummary, rawActions []byte
	err = s.pool.QueryRow(ctx, `
		INSERT INTO meetings (
			org_id, space_id, title, source, audio_file_id,
			transcript_md_path, transcript_md, user_notes_md, enhanced_md,
			summary_json, action_items,
			consent_mode, consent_ack_at, retention_policy, purge_raw_at,
			duration_sec, created_by, created_at, updated_at
		)
		VALUES (
			$1::uuid, $2::uuid, $3, $4, $5::uuid,
			$6, $7, $8, '',
			$9::jsonb, '[]'::jsonb,
			$10, $11, $12, $13,
			$14, $15::uuid, $16, $16
		)
		RETURNING
			id::text, org_id::text, space_id::text, title, source,
			audio_file_id::text, transcript_md_path, transcript_md, user_notes_md, enhanced_md,
			summary_json, action_items,
			consent_mode, consent_ack_at, retention_policy, purge_raw_at, raw_purged_at,
			duration_sec, created_by::text, created_at, updated_at
	`,
		orgID, spaceID, title, source, audioFileIDArg,
		strings.TrimSpace(in.TranscriptMDPath), parsed.Markdown, userNotes,
		string(summaryJSON),
		consentMode, consentAckAt, retention, purgeRawAt,
		durationSec, createdByArg, now,
	).Scan(
		&meeting.ID, &meeting.OrgID, &meeting.SpaceID, &meeting.Title, &meeting.Source,
		&audioFileIDPtr, &meeting.TranscriptMDPath, &meeting.TranscriptMD, &meeting.UserNotesMD, &meeting.EnhancedMD,
		&rawSummary, &rawActions,
		&meeting.ConsentMode, &meeting.ConsentAckAt, &meeting.RetentionPolicy, &meeting.PurgeRawAt, &meeting.RawPurgedAt,
		&meeting.DurationSec, &createdByPtr, &meeting.CreatedAt, &meeting.UpdatedAt,
	)
	if err != nil {
		return nil, fmt.Errorf("meetings: insert meeting: %w", err)
	}
	if audioFileIDPtr != nil {
		meeting.AudioFileID = *audioFileIDPtr
	}
	if createdByPtr != nil {
		meeting.CreatedBy = *createdByPtr
	}
	meeting.SpaceSlug = spaceSlug
	meeting.SourceURI = BuildMeetingURI(spaceSlug, meeting.ID, "")
	if err := unmarshalMeetingJSON(&meeting, rawSummary, rawActions); err != nil {
		return nil, err
	}

	if err := s.indexMeetingChunks(ctx, &meeting); err != nil {
		return nil, err
	}

	s.publishEvent(ctx, "ext.meetings.ingested", meeting.OrgID, meeting.SpaceID, meeting.SourceURI, map[string]any{
		"meeting_id":       meeting.ID,
		"source":           meeting.Source,
		"retention_policy": meeting.RetentionPolicy,
		"duration_sec":     meeting.DurationSec,
	})
	return &meeting, nil
}

// indexMeetingChunks writes a meeting's notes, enhanced summary, action items, and (if not purged)
// timestamped transcript into the microkernel polymorphic `document_chunks` table with
// source_provider='ext:meetings', source_kind='meeting', and dual-track CJK+English tsvector.
func (s *Service) indexMeetingChunks(ctx context.Context, m *Meeting) error {
	if s.pool == nil || m == nil {
		return nil
	}
	spaceSlug := m.SpaceSlug
	if spaceSlug == "" {
		if err := s.pool.QueryRow(ctx, `SELECT slug FROM spaces WHERE id = $1::uuid`, m.SpaceID).Scan(&spaceSlug); err != nil {
			return fmt.Errorf("meetings: resolve space slug for indexing: %w", err)
		}
		m.SpaceSlug = spaceSlug
	}
	sourceURI := BuildMeetingURI(spaceSlug, m.ID, "")
	m.SourceURI = sourceURI

	type chunkPayload struct {
		HeadingPath string
		Content     string
		AnchorMeta  map[string]any
	}
	chunks := make([]chunkPayload, 0, 4)

	// Chunk 0: Always indexes title + handwritten user notes + enhanced notes + action items
	// so structured meeting knowledge stays searchable even after raw transcript burn_24h/burn_7d purge.
	var overview strings.Builder
	overview.WriteString("# ")
	overview.WriteString(m.Title)
	overview.WriteString("\n")
	if strings.TrimSpace(m.UserNotesMD) != "" {
		overview.WriteString("\n## User Notes\n")
		overview.WriteString(strings.TrimSpace(m.UserNotesMD))
		overview.WriteString("\n")
	}
	if strings.TrimSpace(m.EnhancedMD) != "" {
		overview.WriteString("\n## Enhanced Notes\n")
		overview.WriteString(strings.TrimSpace(m.EnhancedMD))
		overview.WriteString("\n")
	}
	if len(m.ActionItems) > 0 {
		overview.WriteString("\n## Action Items\n")
		for _, ai := range m.ActionItems {
			fmt.Fprintf(&overview, "- %s", ai.Title)
			if ai.Owner != "" {
				fmt.Fprintf(&overview, " (Owner: %s)", ai.Owner)
			}
			if ai.Timestamp != "" {
				fmt.Fprintf(&overview, " [%s]", ai.Timestamp)
			}
			overview.WriteString("\n")
		}
	}
	overviewText := strings.TrimSpace(overview.String())
	if overviewText != "" {
		firstTS := firstAnchorTimestamp(m.EnhancedMD)
		if firstTS == "" {
			firstTS = "00:00:00"
		}
		chunks = append(chunks, chunkPayload{
			HeadingPath: m.Title + " / Notes & Summary",
			Content:     overviewText,
			AnchorMeta: map[string]any{
				"meeting_id": m.ID,
				"title":      m.Title,
				"section":    "notes_summary",
				"t":          firstTS,
			},
		})
	}

	// Subsequent chunks: Raw transcript (omitted once raw_purged_at is set or transcript_md is empty).
	if m.RawPurgedAt == nil && strings.TrimSpace(m.TranscriptMD) != "" {
		segs := parseMarkdownTranscriptSegments(m.TranscriptMD)
		if len(segs) == 0 {
			chunks = append(chunks, chunkPayload{
				HeadingPath: m.Title + " / Transcript",
				Content:     strings.TrimSpace(m.TranscriptMD),
				AnchorMeta: map[string]any{
					"meeting_id": m.ID,
					"title":      m.Title,
					"section":    "transcript",
					"t":          "00:00:00",
				},
			})
		} else {
			const maxChunkRunes = 900
			var cur strings.Builder
			curStartTS := ""
			flush := func() {
				txt := strings.TrimSpace(cur.String())
				if txt == "" {
					return
				}
				if curStartTS == "" {
					curStartTS = "00:00:00"
				}
				chunks = append(chunks, chunkPayload{
					HeadingPath: fmt.Sprintf("%s / Transcript [%s]", m.Title, curStartTS),
					Content:     txt,
					AnchorMeta: map[string]any{
						"meeting_id": m.ID,
						"title":      m.Title,
						"section":    "transcript",
						"t":          curStartTS,
					},
				})
				cur.Reset()
				curStartTS = ""
			}
			for _, seg := range segs {
				line := formatSegmentLine(seg)
				if cur.Len() > 0 && utf8.RuneCountInString(cur.String())+utf8.RuneCountInString(line) > maxChunkRunes {
					flush()
				}
				if curStartTS == "" {
					curStartTS = seg.Timestamp
				}
				if cur.Len() > 0 {
					cur.WriteString("\n")
				}
				cur.WriteString(line)
			}
			flush()
		}
	}

	// Compute deterministic content revision hash.
	hasher := sha256.New()
	for _, ch := range chunks {
		hasher.Write([]byte(ch.HeadingPath))
		hasher.Write([]byte{0})
		hasher.Write([]byte(ch.Content))
		hasher.Write([]byte{0})
	}
	sourceRev := hex.EncodeToString(hasher.Sum(nil))[:16]

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("meetings: begin document_chunks tx: %w", err)
	}
	defer tx.Rollback(ctx)

	if _, err := tx.Exec(ctx, `
		DELETE FROM document_chunks
		WHERE space_id = $1::uuid AND source_provider = $2 AND source_uri = $3
	`, m.SpaceID, SourceProvider, sourceURI); err != nil {
		return fmt.Errorf("meetings: delete prior document_chunks: %w", err)
	}

	for idx, ch := range chunks {
		tokenInput := strings.TrimSpace(ch.HeadingPath + " " + ch.Content)
		parts := db.SplitSearchQuery(tokenInput)
		anchorJSON, err := json.Marshal(ch.AnchorMeta)
		if err != nil {
			return fmt.Errorf("meetings: marshal chunk anchor_meta: %w", err)
		}
		if _, err := tx.Exec(ctx, `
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
		`,
			m.SpaceID, SourceProvider, SourceKind, sourceURI, sourceRev,
			idx, ch.HeadingPath, ch.Content, string(anchorJSON),
			parts.SimpleTerms, parts.EnglishTerms,
		); err != nil {
			return fmt.Errorf("meetings: upsert document_chunk %d: %w", idx, err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("meetings: commit document_chunks tx: %w", err)
	}

	s.publishEvent(ctx, extsdk.EventKBSourceIndexed, m.OrgID, m.SpaceID, sourceURI, map[string]any{
		"provider":       SourceProvider,
		"kind":           SourceKind,
		"source_rev":     sourceRev,
		"chunks_indexed": len(chunks),
	})
	return nil
}

// --- Parsing helpers ---

func normalizeLineEndings(s string) string {
	s = strings.TrimPrefix(s, "\ufeff")
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	return s
}

func splitBlankLineBlocks(s string) []string {
	lines := strings.Split(s, "\n")
	var blocks []string
	var cur []string
	for _, line := range lines {
		if strings.TrimSpace(line) == "" {
			if len(cur) > 0 {
				blocks = append(blocks, strings.Join(cur, "\n"))
				cur = cur[:0]
			}
			continue
		}
		cur = append(cur, line)
	}
	if len(cur) > 0 {
		blocks = append(blocks, strings.Join(cur, "\n"))
	}
	return blocks
}

func nonEmptyTrimmedLines(s string) []string {
	rawLines := strings.Split(s, "\n")
	out := make([]string, 0, len(rawLines))
	for _, line := range rawLines {
		t := strings.TrimSpace(line)
		if t != "" {
			out = append(out, t)
		}
	}
	return out
}

func parseCueRange(line string) (startSec int, endSec int, ok bool) {
	parts := strings.SplitN(line, "-->", 2)
	if len(parts) != 2 {
		return 0, 0, false
	}
	startStr := strings.Fields(strings.TrimSpace(parts[0]))
	endStr := strings.Fields(strings.TrimSpace(parts[1]))
	if len(startStr) == 0 || len(endStr) == 0 {
		return 0, 0, false
	}
	sSec, ok1 := ParseTimestamp(startStr[0])
	eSec, ok2 := ParseTimestamp(endStr[0])
	if !ok1 {
		return 0, 0, false
	}
	if !ok2 || eSec < sSec {
		eSec = sSec
	}
	return sSec, eSec, true
}

func extractSpeakerAndText(raw string) (speaker string, text string) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", ""
	}
	// WebVTT voice tag: <v Alice>Hello world</v>
	if m := reVTTVoiceTag.FindStringSubmatch(s); len(m) == 3 {
		speaker = strings.TrimSpace(m[1])
		text = strings.TrimSpace(reHTMLTag.ReplaceAllString(m[2], ""))
		return speaker, text
	}
	s = strings.TrimSpace(reHTMLTag.ReplaceAllString(s, ""))
	if m := reBracketSpk.FindStringSubmatch(s); len(m) == 3 {
		cand := strings.TrimSpace(m[1])
		if _, isTS := ParseTimestamp(cand); !isTS {
			return cand, strings.TrimSpace(m[2])
		}
	}
	if m := reSpeakerPrefix.FindStringSubmatch(s); len(m) == 3 {
		cand := strings.TrimSpace(m[1])
		low := strings.ToLower(cand)
		if !strings.HasPrefix(low, "http") && !strings.HasPrefix(low, "fdb") &&
			low != "todo" && low != "action" && low != "note" && low != "decision" && low != "risk" {
			return cand, strings.TrimSpace(m[2])
		}
	}
	return "", s
}

func decodeStructuredJSON(data []byte) ([]TranscriptSegment, []rawStructuredBmk, int, string, error) {
	trimmed := strings.TrimSpace(string(data))
	if strings.HasPrefix(trimmed, "[") {
		var arr []rawStructuredSeg
		if err := json.Unmarshal(data, &arr); err != nil {
			return nil, nil, 0, "", err
		}
		return convertRawSegments(arr), nil, 0, "", nil
	}
	var payload rawStructuredPayload
	if err := json.Unmarshal(data, &payload); err != nil {
		return nil, nil, 0, "", err
	}
	rawSegs := payload.Segments
	if len(rawSegs) == 0 {
		rawSegs = payload.Utterances
	}
	if len(rawSegs) == 0 {
		rawSegs = payload.Transcript
	}
	bmks := make([]rawStructuredBmk, 0, len(payload.Bookmarks)+len(payload.Anchors))
	bmks = append(bmks, payload.Bookmarks...)
	bmks = append(bmks, payload.Anchors...)
	return convertRawSegments(rawSegs), bmks, payload.DurationSec, payload.Markdown, nil
}

func convertRawSegments(rawSegs []rawStructuredSeg) []TranscriptSegment {
	out := make([]TranscriptSegment, 0, len(rawSegs))
	for _, rs := range rawSegs {
		text := strings.TrimSpace(firstNonEmpty(rs.Text, rs.Content))
		if text == "" {
			continue
		}
		startSec := resolveSegmentTime(rs.StartSec, rs.Start, rs.Timestamp, rs.Time, rs.T)
		endSec := resolveSegmentEnd(rs.EndSec, rs.End, startSec)
		speaker := strings.TrimSpace(firstNonEmpty(rs.Speaker, rs.SpeakerName, rs.Role))
		if speaker == "" {
			spk, stripped := extractSpeakerAndText(text)
			if spk != "" {
				speaker = spk
				text = stripped
			}
		}
		note := strings.TrimSpace(firstNonEmpty(rs.BookmarkNote, rs.Note))
		bookmarked := rs.Bookmarked || rs.Bookmark || note != ""
		out = append(out, TranscriptSegment{
			StartSec:     startSec,
			EndSec:       endSec,
			Timestamp:    FormatTimestamp(startSec),
			Speaker:      speaker,
			Text:         text,
			Bookmarked:   bookmarked,
			BookmarkNote: note,
		})
	}
	return out
}

func resolveSegmentTime(secPtr *int, anyVal any, fallbacks ...string) int {
	if secPtr != nil && *secPtr >= 0 {
		return *secPtr
	}
	switch v := anyVal.(type) {
	case float64:
		if v >= 0 {
			return int(v)
		}
	case string:
		if sec, ok := ParseTimestamp(v); ok {
			return sec
		}
	}
	for _, f := range fallbacks {
		if sec, ok := ParseTimestamp(f); ok {
			return sec
		}
	}
	return 0
}

func resolveSegmentEnd(endPtr *int, anyVal any, startSec int) int {
	if endPtr != nil && *endPtr >= startSec {
		return *endPtr
	}
	switch v := anyVal.(type) {
	case float64:
		if int(v) >= startSec {
			return int(v)
		}
	case string:
		if sec, ok := ParseTimestamp(v); ok && sec >= startSec {
			return sec
		}
	}
	return startSec
}

func resolveBookmarkSec(b rawStructuredBmk) int {
	if b.StartSec != nil && *b.StartSec >= 0 {
		return *b.StartSec
	}
	for _, f := range []string{b.Timestamp, b.Time, b.T} {
		if sec, ok := ParseTimestamp(f); ok {
			return sec
		}
	}
	return 0
}

func parseMarkdownTranscriptSegments(md string) []TranscriptSegment {
	lines := strings.Split(normalizeLineEndings(md), "\n")
	segments := make([]TranscriptSegment, 0, len(lines))
	pendingTS := -1
	for _, rawLine := range lines {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if m := reAnchorComment.FindStringSubmatch(line); len(m) == 2 {
			if sec, ok := ParseTimestamp(m[1]); ok {
				pendingTS = sec
			}
			continue
		}

		bookmarked := strings.Contains(line, "🔖") || strings.Contains(line, "记一下") || strings.Contains(strings.ToLower(line), "[bookmark]")
		cleanLine := strings.TrimSpace(strings.TrimPrefix(line, "- "))
		cleanLine = strings.TrimSpace(strings.TrimPrefix(cleanLine, "* "))

		if m := reBracketTime.FindStringSubmatch(cleanLine); len(m) == 4 {
			sec, _ := ParseTimestamp(m[1])
			spk := strings.TrimSpace(strings.Trim(m[2], "* "))
			txt := strings.TrimSpace(m[3])
			segments = append(segments, TranscriptSegment{
				StartSec:   sec,
				Timestamp:  FormatTimestamp(sec),
				Speaker:    spk,
				Text:       txt,
				Bookmarked: bookmarked,
			})
			pendingTS = -1
			continue
		}
		if m := reBracketOnly.FindStringSubmatch(cleanLine); len(m) == 3 {
			sec, _ := ParseTimestamp(m[1])
			spk, txt := extractSpeakerAndText(m[2])
			segments = append(segments, TranscriptSegment{
				StartSec:   sec,
				Timestamp:  FormatTimestamp(sec),
				Speaker:    spk,
				Text:       txt,
				Bookmarked: bookmarked,
			})
			pendingTS = -1
			continue
		}

		if pendingTS >= 0 {
			spk, txt := extractSpeakerAndText(cleanLine)
			if txt != "" {
				segments = append(segments, TranscriptSegment{
					StartSec:   pendingTS,
					Timestamp:  FormatTimestamp(pendingTS),
					Speaker:    spk,
					Text:       txt,
					Bookmarked: bookmarked,
				})
			}
			pendingTS = -1
		}
	}
	return segments
}

func buildParsedTranscript(format string, segments []TranscriptSegment) *ParsedTranscript {
	if segments == nil {
		segments = []TranscriptSegment{}
	}
	speakers := make([]string, 0)
	seenSpk := make(map[string]struct{})
	bookmarks := make([]TranscriptSegment, 0)
	duration := 0

	var sb strings.Builder
	for i, seg := range segments {
		if seg.EndSec > duration {
			duration = seg.EndSec
		}
		if seg.StartSec > duration {
			duration = seg.StartSec
		}
		if seg.Speaker != "" {
			if _, ok := seenSpk[seg.Speaker]; !ok {
				seenSpk[seg.Speaker] = struct{}{}
				speakers = append(speakers, seg.Speaker)
			}
		}
		if seg.Bookmarked {
			bookmarks = append(bookmarks, seg)
		}
		if i > 0 {
			sb.WriteString("\n\n")
		}
		fmt.Fprintf(&sb, "<!-- anchor: t=%s -->\n", seg.Timestamp)
		sb.WriteString(formatSegmentLine(seg))
	}

	return &ParsedTranscript{
		Format:      format,
		Markdown:    sb.String(),
		Segments:    segments,
		DurationSec: duration,
		Speakers:    speakers,
		Bookmarks:   bookmarks,
	}
}

func formatSegmentLine(seg TranscriptSegment) string {
	var b strings.Builder
	if seg.Speaker != "" {
		fmt.Fprintf(&b, "**[%s] %s**: %s", seg.Timestamp, seg.Speaker, seg.Text)
	} else {
		fmt.Fprintf(&b, "**[%s]** %s", seg.Timestamp, seg.Text)
	}
	if seg.Bookmarked {
		if seg.BookmarkNote != "" && seg.BookmarkNote != seg.Text {
			fmt.Fprintf(&b, " *(🔖 %s)*", seg.BookmarkNote)
		} else {
			b.WriteString(" *(🔖)*")
		}
	}
	return b.String()
}

func firstAnchorTimestamp(md string) string {
	if m := reAnchorComment.FindStringSubmatch(md); len(m) == 2 {
		if sec, ok := ParseTimestamp(m[1]); ok {
			return FormatTimestamp(sec)
		}
	}
	return ""
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

func (s *Service) publishEvent(ctx context.Context, eventType, orgID, spaceID, subjectURI string, data any) {
	if s.bus == nil {
		return
	}
	payload, _ := json.Marshal(data)
	_ = s.bus.Publish(ctx, drivers.Event{
		SpecVersion: extsdk.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Type:        eventType,
		Source:      "/modules/meetings",
		OrgID:       orgID,
		SpaceID:     spaceID,
		SubjectURI:  subjectURI,
		Time:        time.Now().UTC(),
		Data:        payload,
	})
}
