package meetings

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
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
	reAnchorComment = regexp.MustCompile(`<!--\s*anchor:\s*t=([0-9]{1,2}:[0-9]{2}(?::[0-9]{2})?(?:[.,][0-9]{1,3})?|\d+)\s*-->`)
	reBracketTime   = regexp.MustCompile(`^\*{0,2}\[([0-9]{1,2}:[0-9]{2}(?::[0-9]{2})?(?:[.,][0-9]{1,3})?)\]\s*([^:\n*]{0,40}?)\*{0,2}\s*[:：]\s*(.+)$`)
	reBracketOnly   = regexp.MustCompile(`^\*{0,2}\[([0-9]{1,2}:[0-9]{2}(?::[0-9]{2})?(?:[.,][0-9]{1,3})?)\]\*{0,2}\s+(.+)$`)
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

// ParseTimestampMS parses HH:MM:SS(.mmm|,mmm), MM:SS(.mmm|,mmm), or plain seconds(.mmm) into milliseconds.
func ParseTimestampMS(raw string) (int64, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, false
	}

	var fracMS int64
	if idx := strings.IndexAny(s, ",."); idx >= 0 {
		frac := strings.TrimSpace(s[idx+1:])
		s = s[:idx]
		if frac != "" {
			if len(frac) > 3 {
				frac = frac[:3]
			}
			for len(frac) < 3 {
				frac += "0"
			}
			v, err := strconv.ParseInt(frac, 10, 64)
			if err != nil || v < 0 {
				return 0, false
			}
			fracMS = v
		}
	}

	if !strings.Contains(s, ":") {
		v, err := strconv.ParseInt(s, 10, 64)
		if err != nil || v < 0 {
			return 0, false
		}
		return v*1000 + fracMS, true
	}

	parts := strings.Split(s, ":")
	if len(parts) == 2 {
		m, err1 := strconv.ParseInt(parts[0], 10, 64)
		sec, err2 := strconv.ParseInt(parts[1], 10, 64)
		if err1 != nil || err2 != nil || m < 0 || sec < 0 || sec >= 60 {
			return 0, false
		}
		return (m*60+sec)*1000 + fracMS, true
	}
	if len(parts) == 3 {
		h, err1 := strconv.ParseInt(parts[0], 10, 64)
		m, err2 := strconv.ParseInt(parts[1], 10, 64)
		sec, err3 := strconv.ParseInt(parts[2], 10, 64)
		if err1 != nil || err2 != nil || err3 != nil || h < 0 || m < 0 || m >= 60 || sec < 0 || sec >= 60 {
			return 0, false
		}
		return (h*3600+m*60+sec)*1000 + fracMS, true
	}
	return 0, false
}

// ParseTimestamp parses HH:MM:SS(.mmm|,mmm), MM:SS(.mmm|,mmm), or plain seconds into integer seconds.
func ParseTimestamp(raw string) (int, bool) {
	ms, ok := ParseTimestampMS(raw)
	if !ok {
		return 0, false
	}
	return int(ms / 1000), true
}

// ParseAnchorTimeMS parses a URI anchor `t=<value>` where value may be integer milliseconds (e.g. "62000")
// or HH:MM:SS(.mmm) / MM:SS.
func ParseAnchorTimeMS(raw string) (int64, bool) {
	s := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(raw), "t="))
	if s == "" {
		return 0, false
	}
	if !strings.Contains(s, ":") && !strings.ContainsAny(s, ".,") {
		v, err := strconv.ParseInt(s, 10, 64)
		if err != nil || v < 0 {
			return 0, false
		}
		return v, true
	}
	return ParseTimestampMS(s)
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

// BuildMeetingURIWithMS formats `fdb://<space>/ext:meetings/meeting/<id>#t=<startMS>` for precise seeking.
func BuildMeetingURIWithMS(spaceSlug, meetingID string, startMS int64) string {
	u := extsdk.ResourceURI{
		Space:      strings.TrimSpace(spaceSlug),
		Provider:   SourceProvider,
		Kind:       SourceKind,
		ResourceID: strings.TrimSpace(meetingID),
	}
	if startMS > 0 {
		u.Anchor = fmt.Sprintf("t=%d", startMS)
	}
	return u.Format()
}

// ValidatePersonalIsolation enforces personal space isolation:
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

// ParseSRT normalizes SubRip (.srt) subtitles into canonical Markdown and millisecond segments.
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
		startMS, endMS, ok := parseCueRangeMS(lines[timeIdx])
		if !ok {
			continue
		}
		body := strings.Join(lines[timeIdx+1:], " ")
		speaker, text := extractSpeakerAndText(body)
		if text == "" {
			continue
		}
		startSec := int(startMS / 1000)
		endSec := int(math.Round(float64(endMS) / 1000.0))
		segments = append(segments, TranscriptSegment{
			StartMS:     startMS,
			EndMS:       endMS,
			StartSec:    startSec,
			EndSec:      endSec,
			Timestamp:   FormatTimestamp(startSec),
			Speaker:     speaker,
			SpeakerName: speaker,
			Text:        text,
		})
	}
	if len(segments) == 0 {
		return nil, fmt.Errorf("%w: no valid SRT cues found", ErrInvalidInput)
	}
	return buildParsedTranscript(FormatSRT, segments), nil
}

// ParseVTT normalizes WebVTT (.vtt) captions into canonical Markdown and millisecond segments.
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
		startMS, endMS, ok := parseCueRangeMS(lines[timeIdx])
		if !ok {
			continue
		}
		body := strings.Join(lines[timeIdx+1:], " ")
		speaker, text := extractSpeakerAndText(body)
		if text == "" {
			continue
		}
		startSec := int(startMS / 1000)
		endSec := int(math.Round(float64(endMS) / 1000.0))
		segments = append(segments, TranscriptSegment{
			StartMS:     startMS,
			EndMS:       endMS,
			StartSec:    startSec,
			EndSec:      endSec,
			Timestamp:   FormatTimestamp(startSec),
			Speaker:     speaker,
			SpeakerName: speaker,
			Text:        text,
		})
	}
	if len(segments) == 0 {
		return nil, fmt.Errorf("%w: no valid WebVTT cues found", ErrInvalidInput)
	}
	return buildParsedTranscript(FormatVTT, segments), nil
}

type rawStructuredPayload struct {
	Title       string             `json:"title"`
	DurationSec int                `json:"duration_sec"`
	DurationMS  int64              `json:"duration_ms"`
	Markdown    string             `json:"markdown"`
	Segments    []rawStructuredSeg `json:"segments"`
	Bookmarks   []rawStructuredBmk `json:"bookmarks"`
	Utterances  []rawStructuredSeg `json:"utterances"`
	Transcript  []rawStructuredSeg `json:"transcript"`
	Anchors     []rawStructuredBmk `json:"anchors"`
}

type rawStructuredSeg struct {
	ID           string `json:"id"`
	StartMS      *int64 `json:"start_ms"`
	EndMS        *int64 `json:"end_ms"`
	StartSec     *int   `json:"start_sec"`
	EndSec       *int   `json:"end_sec"`
	Start        any    `json:"start"`
	End          any    `json:"end"`
	Timestamp    string `json:"timestamp"`
	Time         string `json:"time"`
	T            string `json:"t"`
	SpeakerID    string `json:"speaker_id"`
	Speaker      string `json:"speaker"`
	SpeakerName  string `json:"speaker_name"`
	Role         string `json:"role"`
	Text         string `json:"text"`
	Content      string `json:"content"`
	Edited       bool   `json:"edited"`
	Bookmarked   bool   `json:"bookmarked"`
	Bookmark     bool   `json:"bookmark"`
	BookmarkNote string `json:"bookmark_note"`
	Note         string `json:"note"`
}

type rawStructuredBmk struct {
	StartMS   *int64 `json:"start_ms"`
	StartSec  *int   `json:"start_sec"`
	Timestamp string `json:"timestamp"`
	Time      string `json:"time"`
	T         string `json:"t"`
	Note      string `json:"note"`
	Label     string `json:"label"`
	Text      string `json:"text"`
}

// ParseStructuredTranscript normalizes FDBase Audio & Context Ingest payloads into canonical Markdown & segments.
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
	var declaredDurationMS int64
	var format string

	parsedAsJSON := false
	if strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") {
		segs, bmks, durMS, extraMD, err := decodeStructuredJSON([]byte(trimmed))
		if err != nil {
			if strictJSON {
				return nil, fmt.Errorf("%w: invalid structured JSON transcript: %v", ErrInvalidInput, err)
			}
		} else {
			segments = append(segments, segs...)
			bookmarks = append(bookmarks, bmks...)
			declaredDurationMS = durMS
			if len(segments) == 0 && strings.TrimSpace(extraMD) != "" {
				segments = append(segments, parseMarkdownTranscriptSegments(extraMD)...)
			}
			format = FormatJSON
			parsedAsJSON = true
		}
	}
	if !parsedAsJSON {
		format = FormatMarkdown
		mdWithoutJSON := cleaned
		if matches := reJSONFence.FindAllStringSubmatch(cleaned, -1); len(matches) > 0 {
			for _, m := range matches {
				if len(m) >= 2 {
					segs, bmks, durMS, _, err := decodeStructuredJSON([]byte(m[1]))
					if err == nil {
						segments = append(segments, segs...)
						bookmarks = append(bookmarks, bmks...)
						if durMS > declaredDurationMS {
							declaredDurationMS = durMS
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

	// Merge standalone bookmarks onto matching or new segments.
	for _, b := range bookmarks {
		ms := resolveBookmarkMS(b)
		sec := int(ms / 1000)
		note := firstNonEmpty(b.Note, b.Label, b.Text)
		if note == "" {
			note = "Bookmark"
		}
		matched := false
		for i := range segments {
			diff := segments[i].StartMS - ms
			if diff < 0 {
				diff = -diff
			}
			if diff <= 3000 {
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
				StartMS:      ms,
				EndMS:        ms,
				StartSec:     sec,
				EndSec:       sec,
				Timestamp:    FormatTimestamp(sec),
				Text:         note,
				Bookmarked:   true,
				BookmarkNote: note,
			})
		}
	}

	if len(segments) == 0 {
		for _, line := range nonEmptyTrimmedLines(cleaned) {
			speaker, text := extractSpeakerAndText(line)
			if text == "" {
				continue
			}
			segments = append(segments, TranscriptSegment{
				StartMS:     0,
				EndMS:       0,
				StartSec:    0,
				Timestamp:   FormatTimestamp(0),
				Speaker:     speaker,
				SpeakerName: speaker,
				Text:        text,
			})
		}
		format = FormatPlain
	}

	if len(segments) == 0 {
		return nil, fmt.Errorf("%w: transcript contained no parseable content", ErrInvalidInput)
	}

	sort.SliceStable(segments, func(i, j int) bool {
		return segments[i].StartMS < segments[j].StartMS
	})

	parsed := buildParsedTranscript(format, segments)
	if declaredDurationMS > parsed.DurationMS {
		parsed.DurationMS = declaredDurationMS
		parsed.DurationSec = int(math.Round(float64(declaredDurationMS) / 1000.0))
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
				StartMS:     0,
				StartSec:    0,
				Timestamp:   FormatTimestamp(0),
				Speaker:     spk,
				SpeakerName: spk,
				Text:        txt,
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

// IngestTranscript implements FDBase Audio & Context Ingest with compliance guardrails,
// structured millisecond segments, initial chapters/keywords, and polymorphic KB indexing.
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

	status := strings.TrimSpace(in.Status)
	if status == "" {
		status = StatusReady
	}
	if !isValidStatus(status) {
		return nil, fmt.Errorf("%w: unsupported status %q", ErrInvalidInput, status)
	}
	progressPct := 100
	if in.ProgressPct != nil {
		progressPct = *in.ProgressPct
	} else if status == StatusUploaded {
		progressPct = 20
	} else if status == StatusTranscribing {
		progressPct = 45
	} else if status == StatusAnalyzing {
		progressPct = 80
	} else if status == StatusAudioOnly {
		progressPct = 100
	} else if status == StatusFailed {
		progressPct = 0
	}

	templateKey := strings.ToLower(strings.TrimSpace(in.TemplateKey))
	if templateKey == "" {
		templateKey = TemplateGeneral
	} else if !IsValidTemplateKey(templateKey) {
		return nil, fmt.Errorf("%w: unsupported template_key %q", ErrInvalidInput, in.TemplateKey)
	}

	purgeRawAt := ComputePurgeRawAt(retention, now)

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
	var projectIDArg any
	if pid := strings.TrimSpace(in.ProjectID); pid != "" {
		if _, err := uuid.Parse(pid); err != nil {
			return nil, fmt.Errorf("%w: invalid project_id %q", ErrInvalidInput, pid)
		}
		projectIDArg = pid
	}

	segments := normalizeSegments(parsed.Segments)
	chapters := buildDeterministicChapters(segments, title, isChineseText(title+" "+parsed.Markdown))
	keywords := extractKeywordsFromSegments(segments, 12)

	summary := normalizeSummaryData(SummaryData{
		Speakers:    parsed.Speakers,
		TemplateKey: templateKey,
	})
	summaryJSON, err := json.Marshal(summary)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal summary_json: %w", err)
	}
	segmentsJSON, err := json.Marshal(segments)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal segments_json: %w", err)
	}
	chaptersJSON, err := json.Marshal(chapters)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal chapters_json: %w", err)
	}
	keywordsJSON, err := json.Marshal(keywords)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal keywords_json: %w", err)
	}

	row := s.pool.QueryRow(ctx, `
		INSERT INTO meetings (
			org_id, space_id, title, source,
			status, progress_pct, stage_message, error_message, asr_model,
			audio_file_id, audio_filename, audio_mime_type, audio_size_bytes,
			transcript_md_path, transcript_md, user_notes_md, enhanced_md,
			summary_json, action_items, segments_json, chapters_json, keywords_json,
			template_key, project_id,
			consent_mode, consent_ack_at, retention_policy, purge_raw_at,
			duration_sec, created_by, created_at, updated_at
		)
		VALUES (
			$1::uuid, $2::uuid, $3, $4,
			$5, $6, $7, $8, $9,
			$10::uuid, $11, $12, $13,
			$14, $15, $16, '',
			$17::jsonb, '[]'::jsonb, $18::jsonb, $19::jsonb, $20::jsonb,
			$21, $22::uuid,
			$23, $24, $25, $26,
			$27, $28::uuid, $29, $29
		)
		RETURNING
			id::text, org_id::text, space_id::text, $30::text,
			title, source,
			status, progress_pct, stage_message, error_message, asr_model,
			audio_file_id::text, audio_filename, audio_mime_type, audio_size_bytes,
			transcript_md_path, transcript_md, user_notes_md, enhanced_md,
			summary_json, action_items, segments_json, chapters_json, keywords_json,
			template_key, project_id::text,
			consent_mode, consent_ack_at, retention_policy, purge_raw_at, raw_purged_at,
			duration_sec, created_by::text, created_at, updated_at
	`,
		orgID, spaceID, title, source,
		status, progressPct, strings.TrimSpace(in.StageMessage), strings.TrimSpace(in.ErrorMessage), strings.TrimSpace(in.ASRModel),
		audioFileIDArg, strings.TrimSpace(in.AudioFilename), strings.TrimSpace(in.AudioMimeType), in.AudioSizeBytes,
		strings.TrimSpace(in.TranscriptMDPath), parsed.Markdown, userNotes,
		string(summaryJSON), string(segmentsJSON), string(chaptersJSON), string(keywordsJSON),
		templateKey, projectIDArg,
		consentMode, consentAckAt, retention, purgeRawAt,
		durationSec, createdByArg, now, spaceSlug,
	)

	meeting, err := scanMeetingRow(row)
	if err != nil {
		return nil, fmt.Errorf("meetings: insert meeting: %w", err)
	}

	if err := s.indexMeetingChunks(ctx, &meeting); err != nil {
		return nil, err
	}

	s.publishEvent(ctx, "ext.meetings.ingested", meeting.OrgID, meeting.SpaceID, meeting.SourceURI, map[string]any{
		"meeting_id":       meeting.ID,
		"source":           meeting.Source,
		"status":           meeting.Status,
		"retention_policy": meeting.RetentionPolicy,
		"duration_sec":     meeting.DurationSec,
	})
	return &meeting, nil
}

// indexMeetingChunks writes a meeting's notes, enhanced summary, chapters, action items,
// parsed attachments, and (if not purged) timestamped transcript into the microkernel polymorphic
// `document_chunks` table with source_provider='ext:meetings', source_kind='meeting',
// millisecond timestamp anchors (`start_ms`/`end_ms`), and dual-track CJK+English tsvector.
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
	chunks := make([]chunkPayload, 0, 6)

	// Chunk 0: Always indexes title + chapters + handwritten user notes + enhanced notes + action items
	// so structured meeting knowledge stays searchable even after raw transcript burn_24h/burn_7d purge.
	var overview strings.Builder
	overview.WriteString("# ")
	overview.WriteString(m.Title)
	overview.WriteString("\n")
	if m.RawPurgedAt == nil && len(m.Chapters) > 0 {
		overview.WriteString("\n## Chapters\n")
		for _, ch := range m.Chapters {
			fmt.Fprintf(&overview, "- [%s] %s: %s\n", firstNonEmpty(ch.Timestamp, FormatTimestamp(int(ch.StartMS/1000))), ch.Title, ch.Summary)
		}
	}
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
			if ai.DueDate != "" {
				fmt.Fprintf(&overview, " (Due: %s)", ai.DueDate)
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
		var firstMS int64
		if firstTS != "" {
			if parsedMS, ok := ParseTimestampMS(firstTS); ok {
				firstMS = parsedMS
			}
		} else {
			firstTS = "00:00:00"
		}
		chunks = append(chunks, chunkPayload{
			HeadingPath: m.Title + " / Notes & Summary",
			Content:     overviewText,
			AnchorMeta: map[string]any{
				"meeting_id":    m.ID,
				"title":         m.Title,
				"meeting_title": m.Title,
				"section":       "notes_summary",
				"t":             firstTS,
				"start_ms":      firstMS,
			},
		})
	}

	// Attachments chunks: extracted text from meeting documents (.docx/.pdf/.md/.txt/.srt/.vtt).
	attachments := m.Attachments
	if len(attachments) == 0 {
		if loaded, err := s.ListAttachments(ctx, m.ID); err == nil {
			attachments = loaded
		}
	}
	for _, att := range attachments {
		txt := strings.TrimSpace(att.ExtractedText)
		if txt == "" {
			continue
		}
		const maxAttChunkRunes = 1000
		runes := []rune(txt)
		for pos := 0; pos < len(runes); pos += maxAttChunkRunes {
			end := pos + maxAttChunkRunes
			if end > len(runes) {
				end = len(runes)
			}
			chunks = append(chunks, chunkPayload{
				HeadingPath: fmt.Sprintf("%s / Attachment: %s", m.Title, att.Filename),
				Content:     strings.TrimSpace(string(runes[pos:end])),
				AnchorMeta: map[string]any{
					"meeting_id":    m.ID,
					"title":         m.Title,
					"meeting_title": m.Title,
					"section":       "attachment",
					"attachment_id": att.ID,
					"filename":      att.Filename,
					"t":             "00:00:00",
					"start_ms":      int64(0),
				},
			})
		}
	}

	// Subsequent chunks: Raw transcript (omitted once raw_purged_at is set or transcript is empty).
	if m.RawPurgedAt == nil && (len(m.Segments) > 0 || strings.TrimSpace(m.TranscriptMD) != "") {
		segs := effectiveSegments(*m)
		if len(segs) == 0 {
			chunks = append(chunks, chunkPayload{
				HeadingPath: m.Title + " / Transcript",
				Content:     strings.TrimSpace(m.TranscriptMD),
				AnchorMeta: map[string]any{
					"meeting_id":    m.ID,
					"title":         m.Title,
					"meeting_title": m.Title,
					"section":       "transcript",
					"t":             "00:00:00",
					"start_ms":      int64(0),
				},
			})
		} else {
			const maxChunkRunes = 900
			var cur strings.Builder
			curStartTS := ""
			var curStartMS int64 = -1
			var curEndMS int64
			curSegID := ""
			flush := func() {
				txt := strings.TrimSpace(cur.String())
				if txt == "" {
					return
				}
				if curStartTS == "" {
					curStartTS = "00:00:00"
				}
				if curStartMS < 0 {
					curStartMS = 0
				}
				chunks = append(chunks, chunkPayload{
					HeadingPath: fmt.Sprintf("%s / Transcript [%s]", m.Title, curStartTS),
					Content:     txt,
					AnchorMeta: map[string]any{
						"meeting_id":    m.ID,
						"title":         m.Title,
						"meeting_title": m.Title,
						"section":       "transcript",
						"segment_id":    curSegID,
						"t":             curStartTS,
						"start_ms":      curStartMS,
						"end_ms":        curEndMS,
					},
				})
				cur.Reset()
				curStartTS = ""
				curStartMS = -1
				curEndMS = 0
				curSegID = ""
			}
			for _, seg := range segs {
				line := formatSegmentLine(seg)
				if cur.Len() > 0 && utf8.RuneCountInString(cur.String())+utf8.RuneCountInString(line) > maxChunkRunes {
					flush()
				}
				if curStartTS == "" {
					curStartTS = seg.Timestamp
					curStartMS = seg.StartMS
					curSegID = seg.ID
				}
				if seg.EndMS > curEndMS {
					curEndMS = seg.EndMS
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

// --- Parsing & normalization helpers ---

func normalizeSegments(in []TranscriptSegment) []TranscriptSegment {
	if len(in) == 0 {
		return []TranscriptSegment{}
	}
	out := make([]TranscriptSegment, 0, len(in))
	speakerIDByName := make(map[string]string)
	nextSpeakerIdx := 1

	for i, seg := range in {
		txt := strings.TrimSpace(seg.Text)
		if txt == "" {
			continue
		}
		startMS := seg.StartMS
		if startMS <= 0 && seg.StartSec > 0 {
			startMS = int64(seg.StartSec) * 1000
		}
		if startMS < 0 {
			startMS = 0
		}
		endMS := seg.EndMS
		if endMS <= 0 && seg.EndSec > 0 {
			endMS = int64(seg.EndSec) * 1000
		}
		if endMS < startMS {
			endMS = startMS
		}
		startSec := int(startMS / 1000)
		endSec := int(math.Round(float64(endMS) / 1000.0))

		spkName := strings.TrimSpace(firstNonEmpty(seg.SpeakerName, seg.Speaker))
		spkID := strings.TrimSpace(seg.SpeakerID)
		if spkName != "" {
			if spkID == "" {
				key := strings.ToLower(spkName)
				if existing, ok := speakerIDByName[key]; ok {
					spkID = existing
				} else {
					spkID = fmt.Sprintf("spk_%d", nextSpeakerIdx)
					nextSpeakerIdx++
					speakerIDByName[key] = spkID
				}
			}
		}

		id := strings.TrimSpace(seg.ID)
		if id == "" {
			id = fmt.Sprintf("seg_%d", i+1)
		}

		out = append(out, TranscriptSegment{
			ID:           id,
			SpeakerID:    spkID,
			SpeakerName:  spkName,
			Speaker:      spkName,
			StartMS:      startMS,
			EndMS:        endMS,
			StartSec:     startSec,
			EndSec:       endSec,
			Timestamp:    FormatTimestamp(startSec),
			Text:         txt,
			Edited:       seg.Edited,
			Bookmarked:   seg.Bookmarked,
			BookmarkNote: strings.TrimSpace(seg.BookmarkNote),
		})
	}
	return out
}

// ComputeSpeakerStats aggregates per-speaker talk duration, turn count, word count, and ratio
// strictly within a single meeting (zero cross-meeting voiceprint state).
func ComputeSpeakerStats(segments []TranscriptSegment, totalDurationSec int) []SpeakerStat {
	if len(segments) == 0 {
		return []SpeakerStat{}
	}
	type acc struct {
		stat  SpeakerStat
		order int
	}
	byKey := make(map[string]*acc)
	var totalDurMS int64
	orderIdx := 0

	for i, seg := range segments {
		name := strings.TrimSpace(firstNonEmpty(seg.SpeakerName, seg.Speaker))
		if name == "" {
			name = "Speaker 1"
		}
		spkID := strings.TrimSpace(seg.SpeakerID)
		key := strings.ToLower(name)
		entry, exists := byKey[key]
		if !exists {
			if spkID == "" {
				spkID = fmt.Sprintf("spk_%d", orderIdx+1)
			}
			entry = &acc{
				stat: SpeakerStat{
					SpeakerID: spkID,
					Name:      name,
				},
				order: orderIdx,
			}
			orderIdx++
			byKey[key] = entry
		}

		durMS := seg.EndMS - seg.StartMS
		if durMS <= 0 {
			if i+1 < len(segments) && segments[i+1].StartMS > seg.StartMS {
				durMS = segments[i+1].StartMS - seg.StartMS
			} else {
				// Fallback estimate based on text length (~4 chars/sec)
				runes := utf8.RuneCountInString(seg.Text)
				durMS = int64(runes) * 250
				if durMS < 1000 {
					durMS = 1000
				}
			}
		}
		entry.stat.DurationMS += durMS
		entry.stat.Turns++
		entry.stat.WordCount += utf8.RuneCountInString(strings.TrimSpace(seg.Text))
		totalDurMS += durMS
	}

	if totalDurMS <= 0 && totalDurationSec > 0 {
		totalDurMS = int64(totalDurationSec) * 1000
	}

	out := make([]SpeakerStat, 0, len(byKey))
	for _, e := range byKey {
		if totalDurMS > 0 {
			e.stat.Ratio = math.Round((float64(e.stat.DurationMS)/float64(totalDurMS))*1000) / 1000
		}
		out = append(out, e.stat)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].DurationMS != out[j].DurationMS {
			return out[i].DurationMS > out[j].DurationMS
		}
		return out[i].Name < out[j].Name
	})
	return out
}

func renderSegmentsMarkdown(segments []TranscriptSegment) string {
	var sb strings.Builder
	for i, seg := range segments {
		if i > 0 {
			sb.WriteString("\n\n")
		}
		fmt.Fprintf(&sb, "<!-- anchor: t=%s -->\n", seg.Timestamp)
		sb.WriteString(formatSegmentLine(seg))
	}
	return sb.String()
}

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

func parseCueRangeMS(line string) (startMS int64, endMS int64, ok bool) {
	parts := strings.SplitN(line, "-->", 2)
	if len(parts) != 2 {
		return 0, 0, false
	}
	startStr := strings.Fields(strings.TrimSpace(parts[0]))
	endStr := strings.Fields(strings.TrimSpace(parts[1]))
	if len(startStr) == 0 || len(endStr) == 0 {
		return 0, 0, false
	}
	sMS, ok1 := ParseTimestampMS(startStr[0])
	eMS, ok2 := ParseTimestampMS(endStr[0])
	if !ok1 {
		return 0, 0, false
	}
	if !ok2 || eMS < sMS {
		eMS = sMS
	}
	return sMS, eMS, true
}

func extractSpeakerAndText(raw string) (speaker string, text string) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", ""
	}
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

func decodeStructuredJSON(data []byte) ([]TranscriptSegment, []rawStructuredBmk, int64, string, error) {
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
	durMS := payload.DurationMS
	if durMS <= 0 && payload.DurationSec > 0 {
		durMS = int64(payload.DurationSec) * 1000
	}
	return convertRawSegments(rawSegs), bmks, durMS, payload.Markdown, nil
}

func convertRawSegments(rawSegs []rawStructuredSeg) []TranscriptSegment {
	out := make([]TranscriptSegment, 0, len(rawSegs))
	for _, rs := range rawSegs {
		text := strings.TrimSpace(firstNonEmpty(rs.Text, rs.Content))
		if text == "" {
			continue
		}
		startMS := resolveSegmentTimeMS(rs.StartMS, rs.StartSec, rs.Start, rs.Timestamp, rs.Time, rs.T)
		endMS := resolveSegmentEndMS(rs.EndMS, rs.EndSec, rs.End, startMS)
		startSec := int(startMS / 1000)
		endSec := int(math.Round(float64(endMS) / 1000.0))

		speaker := strings.TrimSpace(firstNonEmpty(rs.SpeakerName, rs.Speaker, rs.Role))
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
			ID:           strings.TrimSpace(rs.ID),
			SpeakerID:    strings.TrimSpace(rs.SpeakerID),
			SpeakerName:  speaker,
			Speaker:      speaker,
			StartMS:      startMS,
			EndMS:        endMS,
			StartSec:     startSec,
			EndSec:       endSec,
			Timestamp:    FormatTimestamp(startSec),
			Text:         text,
			Edited:       rs.Edited,
			Bookmarked:   bookmarked,
			BookmarkNote: note,
		})
	}
	return out
}

func resolveSegmentTimeMS(msPtr *int64, secPtr *int, anyVal any, fallbacks ...string) int64 {
	if msPtr != nil && *msPtr >= 0 {
		return *msPtr
	}
	if secPtr != nil && *secPtr >= 0 {
		return int64(*secPtr) * 1000
	}
	switch v := anyVal.(type) {
	case float64:
		if v >= 0 {
			return int64(math.Round(v * 1000.0))
		}
	case string:
		if ms, ok := ParseTimestampMS(v); ok {
			return ms
		}
	}
	for _, f := range fallbacks {
		if ms, ok := ParseTimestampMS(f); ok {
			return ms
		}
	}
	return 0
}

func resolveSegmentEndMS(msPtr *int64, endPtr *int, anyVal any, startMS int64) int64 {
	if msPtr != nil && *msPtr >= startMS {
		return *msPtr
	}
	if endPtr != nil && int64(*endPtr)*1000 >= startMS {
		return int64(*endPtr) * 1000
	}
	switch v := anyVal.(type) {
	case float64:
		cand := int64(math.Round(v * 1000.0))
		if cand >= startMS {
			return cand
		}
	case string:
		if ms, ok := ParseTimestampMS(v); ok && ms >= startMS {
			return ms
		}
	}
	return startMS
}

func resolveBookmarkMS(b rawStructuredBmk) int64 {
	if b.StartMS != nil && *b.StartMS >= 0 {
		return *b.StartMS
	}
	if b.StartSec != nil && *b.StartSec >= 0 {
		return int64(*b.StartSec) * 1000
	}
	for _, f := range []string{b.Timestamp, b.Time, b.T} {
		if ms, ok := ParseTimestampMS(f); ok {
			return ms
		}
	}
	return 0
}

func parseMarkdownTranscriptSegments(md string) []TranscriptSegment {
	lines := strings.Split(normalizeLineEndings(md), "\n")
	segments := make([]TranscriptSegment, 0, len(lines))
	var pendingMS int64 = -1
	for _, rawLine := range lines {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if m := reAnchorComment.FindStringSubmatch(line); len(m) == 2 {
			if ms, ok := ParseAnchorTimeMS(m[1]); ok {
				pendingMS = ms
			}
			continue
		}

		bookmarked := strings.Contains(line, "🔖") || strings.Contains(line, "记一下") || strings.Contains(strings.ToLower(line), "[bookmark]")
		cleanLine := strings.TrimSpace(strings.TrimPrefix(line, "- "))
		cleanLine = strings.TrimSpace(strings.TrimPrefix(cleanLine, "* "))

		if m := reBracketTime.FindStringSubmatch(cleanLine); len(m) == 4 {
			ms, _ := ParseTimestampMS(m[1])
			sec := int(ms / 1000)
			spk := strings.TrimSpace(strings.Trim(m[2], "* "))
			txt := strings.TrimSpace(m[3])
			segments = append(segments, TranscriptSegment{
				StartMS:     ms,
				EndMS:       ms,
				StartSec:    sec,
				EndSec:      sec,
				Timestamp:   FormatTimestamp(sec),
				Speaker:     spk,
				SpeakerName: spk,
				Text:        txt,
				Bookmarked:  bookmarked,
			})
			pendingMS = -1
			continue
		}
		if m := reBracketOnly.FindStringSubmatch(cleanLine); len(m) == 3 {
			ms, _ := ParseTimestampMS(m[1])
			sec := int(ms / 1000)
			spk, txt := extractSpeakerAndText(m[2])
			segments = append(segments, TranscriptSegment{
				StartMS:     ms,
				EndMS:       ms,
				StartSec:    sec,
				EndSec:      sec,
				Timestamp:   FormatTimestamp(sec),
				Speaker:     spk,
				SpeakerName: spk,
				Text:        txt,
				Bookmarked:  bookmarked,
			})
			pendingMS = -1
			continue
		}

		if pendingMS >= 0 {
			spk, txt := extractSpeakerAndText(cleanLine)
			if txt != "" {
				sec := int(pendingMS / 1000)
				segments = append(segments, TranscriptSegment{
					StartMS:     pendingMS,
					EndMS:       pendingMS,
					StartSec:    sec,
					EndSec:      sec,
					Timestamp:   FormatTimestamp(sec),
					Speaker:     spk,
					SpeakerName: spk,
					Text:        txt,
					Bookmarked:  bookmarked,
				})
			}
			pendingMS = -1
		}
	}
	return segments
}

func buildParsedTranscript(format string, segments []TranscriptSegment) *ParsedTranscript {
	segments = normalizeSegments(segments)
	speakers := make([]string, 0)
	seenSpk := make(map[string]struct{})
	bookmarks := make([]TranscriptSegment, 0)
	var durationMS int64

	for _, seg := range segments {
		if seg.EndMS > durationMS {
			durationMS = seg.EndMS
		}
		if seg.StartMS > durationMS {
			durationMS = seg.StartMS
		}
		spk := firstNonEmpty(seg.SpeakerName, seg.Speaker)
		if spk != "" {
			if _, ok := seenSpk[spk]; !ok {
				seenSpk[spk] = struct{}{}
				speakers = append(speakers, spk)
			}
		}
		if seg.Bookmarked {
			bookmarks = append(bookmarks, seg)
		}
	}

	return &ParsedTranscript{
		Format:      format,
		Markdown:    renderSegmentsMarkdown(segments),
		Segments:    segments,
		DurationMS:  durationMS,
		DurationSec: int(math.Round(float64(durationMS) / 1000.0)),
		Speakers:    speakers,
		Bookmarks:   bookmarks,
	}
}

func formatSegmentLine(seg TranscriptSegment) string {
	var b strings.Builder
	spk := firstNonEmpty(seg.SpeakerName, seg.Speaker)
	if spk != "" {
		fmt.Fprintf(&b, "**[%s] %s**: %s", seg.Timestamp, spk, seg.Text)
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
		if ms, ok := ParseAnchorTimeMS(m[1]); ok {
			return FormatTimestamp(int(ms / 1000))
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
