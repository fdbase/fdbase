package meetings

import (
	"context"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"

	"github.com/fdbase/fdbase/server/internal/platform/db"
)

// RetrievalState is the canonical 7-state honest retrieval enum shared across FDBase control plane,
// OpenAPI, Cordis v2 tools, and official templates (ADR-0011 Step 3).
type RetrievalState string

const (
	RetrievalStateAnsweredExact        RetrievalState = "answered_exact"
	RetrievalStateAnsweredPartial      RetrievalState = "answered_partial"
	RetrievalStateAmbiguousConflict    RetrievalState = "ambiguous_conflict"
	RetrievalStateProcessingPending    RetrievalState = "processing_pending"
	RetrievalStateRawBurned            RetrievalState = "raw_burned"
	RetrievalStatePermissionRestricted RetrievalState = "permission_restricted"
	RetrievalStateNoCoverage           RetrievalState = "no_coverage"
)

// AllRetrievalStates returns the 7 canonical retrieval states in specification order.
func AllRetrievalStates() []RetrievalState {
	return []RetrievalState{
		RetrievalStateAnsweredExact,
		RetrievalStateAnsweredPartial,
		RetrievalStateAmbiguousConflict,
		RetrievalStateProcessingPending,
		RetrievalStateRawBurned,
		RetrievalStatePermissionRestricted,
		RetrievalStateNoCoverage,
	}
}

// MeetingEvidenceAnchor is a verifiable millisecond-precision quote anchor pointing into a meeting transcript.
type MeetingEvidenceAnchor struct {
	MeetingID    string  `json:"meeting_id"`
	MeetingTitle string  `json:"meeting_title"`
	SegmentIdx   int     `json:"segment_idx"`
	StartMS      int64   `json:"start_ms"`
	EndMS        int64   `json:"end_ms"`
	Speaker      string  `json:"speaker"`
	Quote        string  `json:"quote"`
	DeepLink     string  `json:"deep_link"`
	Confidence   float64 `json:"confidence"`
}

// FormatEvidenceDeepLink builds the canonical millisecond deep link `fdbase://meetings/{meeting_id}#t={start_ms}-{end_ms}`.
func FormatEvidenceDeepLink(meetingID string, startMS, endMS int64) string {
	if startMS < 0 {
		startMS = 0
	}
	if endMS < startMS {
		endMS = startMS
	}
	return fmt.Sprintf("fdbase://meetings/%s#t=%d-%d", strings.TrimSpace(meetingID), startMS, endMS)
}

// HonestSearchTimeRange describes the optional time window applied during honest search.
type HonestSearchTimeRange struct {
	From *time.Time `json:"from,omitempty"`
	To   *time.Time `json:"to,omitempty"`
}

// HonestSearchCoverage reports transparent search scope & gap metadata so callers never hallucinate missing facts.
type HonestSearchCoverage struct {
	SearchedMeetingsCount int                   `json:"searched_meetings_count"`
	MatchedMeetingsCount  int                   `json:"matched_meetings_count"`
	PendingMeetingsCount  int                   `json:"pending_meetings_count,omitempty"`
	BurnedMeetingsCount   int                   `json:"burned_meetings_count,omitempty"`
	RestrictedSpacesCount int                   `json:"restricted_spaces_count,omitempty"`
	TimeRange             HonestSearchTimeRange `json:"time_range"`
	CoverageGaps          []string              `json:"coverage_gaps,omitempty"`
}

// EvidenceConflictPair records two conflicting millisecond evidence anchors for human adjudication.
type EvidenceConflictPair struct {
	Reason  string                `json:"reason"`
	AnchorA MeetingEvidenceAnchor `json:"anchor_a"`
	AnchorB MeetingEvidenceAnchor `json:"anchor_b"`
}

// HonestSearch executes the canonical 7-state honest retrieval across authorized spaces,
// returning millisecond-anchored evidence or an explicit honest state (never fabricating answers).
func (s *Service) HonestSearch(ctx context.Context, in HonestSearchInput) (*HonestSearchResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	query := strings.TrimSpace(in.Query)
	if query == "" {
		return nil, fmt.Errorf("%w: query is required", ErrInvalidInput)
	}
	limit := in.Limit
	if limit <= 0 {
		limit = defaultHonestSearchLimit
	}
	if limit > maxHonestSearchLimit {
		limit = maxHonestSearchLimit
	}

	authorizedSpaces := collectValidSpaceIDs(in.SpaceID, in.AllowedSpaceIDs)
	restrictedSpaces := dedupeNonEmptyStrings(in.RestrictedSpaceIDs)
	if len(authorizedSpaces) == 0 && len(restrictedSpaces) == 0 {
		return nil, fmt.Errorf("%w: at least one space_id is required", ErrInvalidInput)
	}

	timeRange := resolveHonestTimeRange(in)
	coverageGaps := make([]string, 0)

	speakerQuery := strings.TrimSpace(in.Speaker)
	voiceprintDisabled := false
	if strings.TrimSpace(in.OrgID) != "" {
		if pol, pErr := s.GetVoiceprintPolicy(ctx, in.OrgID); pErr == nil && pol.Policy == VoiceprintPolicyDisabled {
			voiceprintDisabled = true
		}
	}
	if len(restrictedSpaces) > 0 {
		coverageGaps = append(coverageGaps, fmt.Sprintf("%d candidate space(s) excluded due to insufficient permissions", len(restrictedSpaces)))
	}

	if len(authorizedSpaces) == 0 {
		return &HonestSearchResult{
			Status:                HonestStatusNoPermission,
			Message:               fmt.Sprintf("Access restricted: %d requested space(s) cannot be searched with current permissions.", len(restrictedSpaces)),
			Query:                 query,
			Matches:               []HonestSearchHit{},
			RetrievalState:        RetrievalStatePermissionRestricted,
			HonestReason:          fmt.Sprintf("Access restricted: %d requested space(s) cannot be searched with current permissions.", len(restrictedSpaces)),
			SearchedMeetingsCount: 0,
			TimeRange:             timeRange,
			CoverageGaps:          coverageGaps,
			Coverage: HonestSearchCoverage{
				SearchedMeetingsCount: 0,
				MatchedMeetingsCount:  0,
				RestrictedSpacesCount: len(restrictedSpaces),
				TimeRange:             timeRange,
				CoverageGaps:          coverageGaps,
			},
			Anchors: []MeetingEvidenceAnchor{},
		}, nil
	}

	mtgs, err := s.listMeetingsForHonestSearch(ctx, authorizedSpaces, timeRange.From, timeRange.To)
	if err != nil {
		return nil, err
	}

	queryTerms := extractHonestQueryTerms(query)
	lowQuery := strings.ToLower(query)
	lowSpeaker := strings.ToLower(speakerQuery)

	var (
		anchors              = make([]MeetingEvidenceAnchor, 0)
		hits                 = make([]HonestSearchHit, 0)
		matchedMeetingIDs    = make(map[string]struct{})
		pendingMeetingsCount = 0
		burnedMeetingsCount  = 0
		metadataOnlyMatches  = 0
		speakerHiddenByVP    = false
		anyPartialTermOnly   = false
	)

	for _, m := range mtgs {
		if isMeetingProcessingStatus(m.Status) {
			pendingMeetingsCount++
		}
		if m.RawPurgedAt != nil {
			if meetingMetadataMatchesQuery(&m, lowQuery, queryTerms) {
				burnedMeetingsCount++
				matchedMeetingIDs[m.ID] = struct{}{}
				coverageGaps = append(coverageGaps, fmt.Sprintf("meeting %q (%s) raw transcript was purged under %s retention", m.Title, m.ID, m.RetentionPolicy))
			}
			continue
		}

		segs := collectSearchableSegments(&m)
		meetingMatchedAnchor := false
		for idx, seg := range segs {
			segText := strings.TrimSpace(seg.Text)
			if segText == "" {
				continue
			}
			segSpeaker := resolveSegmentSpeakerLabel(seg)
			if voiceprintDisabled && speakerQuery != "" && isVoiceprintOnlySpeakerMatch(&m, seg, lowSpeaker) {
				speakerHiddenByVP = true
				continue
			}
			if lowSpeaker != "" && !matchesSpeakerFilter(seg, segSpeaker, lowSpeaker) {
				continue
			}
			conf, fullMatch := scoreSegmentMatch(segText, segSpeaker, lowQuery, queryTerms)
			if conf <= 0 {
				continue
			}
			if !fullMatch {
				anyPartialTermOnly = true
			}
			meetingMatchedAnchor = true
			matchedMeetingIDs[m.ID] = struct{}{}
			anchors = append(anchors, MeetingEvidenceAnchor{
				MeetingID:    m.ID,
				MeetingTitle: m.Title,
				SegmentIdx:   idx,
				StartMS:      seg.StartMS,
				EndMS:        seg.EndMS,
				Speaker:      segSpeaker,
				Quote:        segText,
				DeepLink:     FormatEvidenceDeepLink(m.ID, seg.StartMS, seg.EndMS),
				Confidence:   math.Round(conf*100) / 100,
			})
			hits = append(hits, HonestSearchHit{
				MeetingID:        m.ID,
				MeetingTitle:     m.Title,
				SpaceID:          m.SpaceID,
				SpaceSlug:        m.SpaceSlug,
				SegmentID:        seg.ID,
				Speaker:          segSpeaker,
				StartMS:          seg.StartMS,
				EndMS:            seg.EndMS,
				Timestamp:        seg.Timestamp,
				Text:             segText,
				EvidenceURI:      BuildCanonicalEvidenceURI(m.SpaceSlug, m.ID, seg.StartMS, seg.EndMS),
				MeetingCreatedAt: m.CreatedAt,
			})
		}

		if !meetingMatchedAnchor && meetingMetadataMatchesQuery(&m, lowQuery, queryTerms) {
			if speakerQuery != "" && voiceprintDisabled {
				speakerHiddenByVP = true
			} else if speakerQuery == "" {
				metadataOnlyMatches++
				matchedMeetingIDs[m.ID] = struct{}{}
				coverageGaps = append(coverageGaps, fmt.Sprintf("meeting %q (%s) matched summary/metadata only without millisecond transcript segments", m.Title, m.ID))
			}
		}
	}

	if pendingMeetingsCount > 0 {
		coverageGaps = append(coverageGaps, fmt.Sprintf("%d meeting(s) in scope are still queued/transcribing/enhancing", pendingMeetingsCount))
	}
	if speakerHiddenByVP {
		coverageGaps = append(coverageGaps, "tenant voiceprint_policy=disabled restricts cross-meeting speaker voiceprint matching")
	}

	sort.SliceStable(anchors, func(i, j int) bool {
		if anchors[i].Confidence != anchors[j].Confidence {
			return anchors[i].Confidence > anchors[j].Confidence
		}
		if anchors[i].MeetingID != anchors[j].MeetingID {
			return anchors[i].MeetingID < anchors[j].MeetingID
		}
		return anchors[i].StartMS < anchors[j].StartMS
	})
	totalHits := len(anchors)
	truncated := false
	if len(anchors) > limit {
		anchors = anchors[:limit]
		truncated = true
	}
	if len(hits) > limit {
		hits = hits[:limit]
	}

	conflicts := detectEvidenceConflicts(anchors)

	var (
		state     RetrievalState
		legacySt  string
		reason    string
	)
	switch {
	case len(anchors) > 0 && len(conflicts) > 0:
		state = RetrievalStateAmbiguousConflict
		legacySt = HonestStatusFound
		reason = fmt.Sprintf("Found %d evidence anchor(s) with %d conflicting statement pair(s) across meetings or speakers; human adjudication required.", len(anchors), len(conflicts))
	case len(anchors) == 0 && burnedMeetingsCount > 0:
		state = RetrievalStateRawBurned
		legacySt = HonestStatusNotFound
		reason = fmt.Sprintf("Matched %d meeting summary/metadata record(s), but raw transcript segments were burned under retention policy; millisecond quotes are unavailable.", burnedMeetingsCount)
	case len(anchors) == 0 && pendingMeetingsCount > 0:
		state = RetrievalStateProcessingPending
		legacySt = HonestStatusNotFound
		reason = fmt.Sprintf("%d meeting(s) in the search window are still processing (queued/transcribing/enhancing); results are not yet final.", pendingMeetingsCount)
	case len(anchors) == 0 && (len(restrictedSpaces) > 0 || speakerHiddenByVP || (speakerQuery != "" && voiceprintDisabled)):
		state = RetrievalStatePermissionRestricted
		legacySt = HonestStatusNoPermission
		if len(restrictedSpaces) > 0 {
			reason = fmt.Sprintf("No accessible evidence found; %d candidate space(s) were excluded by permissions.", len(restrictedSpaces))
		} else {
			reason = "Speaker matching is restricted because tenant voiceprint_policy is disabled."
		}
	case len(anchors) == 0:
		state = RetrievalStateNoCoverage
		legacySt = HonestStatusNoCoverage
		reason = fmt.Sprintf("No supporting meeting evidence found for %q across %d searched meeting(s) in the requested scope.", query, len(mtgs))
	case pendingMeetingsCount > 0:
		state = RetrievalStateProcessingPending
		legacySt = HonestStatusFound
		reason = fmt.Sprintf("Found %d anchor(s), but %d meeting(s) in scope are still processing; conclusions may change once transcription completes.", len(anchors), pendingMeetingsCount)
	case len(restrictedSpaces) > 0 || speakerHiddenByVP:
		state = RetrievalStatePermissionRestricted
		legacySt = HonestStatusFound
		reason = fmt.Sprintf("Found %d anchor(s) in accessible scope, but partial spaces or voiceprint speaker matches were restricted.", len(anchors))
	case burnedMeetingsCount > 0 || metadataOnlyMatches > 0 || anyPartialTermOnly || truncated:
		state = RetrievalStateAnsweredPartial
		if truncated {
			legacySt = HonestStatusTruncated
		} else {
			legacySt = HonestStatusFound
		}
		reason = fmt.Sprintf("Found %d anchor(s) with partial coverage (%d coverage gap(s) noted).", len(anchors), len(coverageGaps))
	default:
		state = RetrievalStateAnsweredExact
		legacySt = HonestStatusFound
		reason = fmt.Sprintf("Found %d exact millisecond-anchored quote(s) across %d meeting(s).", len(anchors), len(matchedMeetingIDs))
	}

	coverage := HonestSearchCoverage{
		SearchedMeetingsCount: len(mtgs),
		MatchedMeetingsCount:  len(matchedMeetingIDs),
		PendingMeetingsCount:  pendingMeetingsCount,
		BurnedMeetingsCount:   burnedMeetingsCount,
		RestrictedSpacesCount: len(restrictedSpaces),
		TimeRange:             timeRange,
		CoverageGaps:          coverageGaps,
	}
	return &HonestSearchResult{
		Status:                legacySt,
		Message:               reason,
		Query:                 query,
		TotalHits:             totalHits,
		Truncated:             truncated,
		Matches:               hits,
		PromptDataBlock:       buildHonestPromptDataBlock(hits),
		RetrievalState:        state,
		HonestReason:          reason,
		SearchedMeetingsCount: len(mtgs),
		TimeRange:             timeRange,
		CoverageGaps:          coverageGaps,
		Coverage:              coverage,
		Anchors:               anchors,
		ConflictPairs:         conflicts,
	}, nil
}

// enrichHonestSearchResult populates the canonical 7-state RetrievalState, MeetingEvidenceAnchor list,
// and coverage metadata on results produced by SearchMeetingsHonest while preserving all legacy fields.
func (s *Service) enrichHonestSearchResult(ctx context.Context, in HonestSearchInput, res *HonestSearchResult) {
	if res == nil {
		return
	}
	timeRange := resolveHonestTimeRange(in)
	res.TimeRange = timeRange
	if res.Anchors == nil {
		res.Anchors = make([]MeetingEvidenceAnchor, 0, len(res.Matches))
	}
	for idx, h := range res.Matches {
		res.Anchors = append(res.Anchors, MeetingEvidenceAnchor{
			MeetingID:    h.MeetingID,
			MeetingTitle: h.MeetingTitle,
			SegmentIdx:   idx,
			StartMS:      h.StartMS,
			EndMS:        h.EndMS,
			Speaker:      h.Speaker,
			Quote:        h.Text,
			DeepLink:     FormatEvidenceDeepLink(h.MeetingID, h.StartMS, h.EndMS),
			Confidence:   0.92,
		})
	}
	res.ConflictPairs = detectEvidenceConflicts(res.Anchors)

	// Inspect space meetings for pending/burned counts when DB is available and spaces are known.
	spaceIDs := collectValidSpaceIDs(in.SpaceID, in.AllowedSpaceIDs)
	restricted := dedupeNonEmptyStrings(in.RestrictedSpaceIDs)
	searchedCount := 0
	pendingCount := 0
	burnedCount := 0
	matchedSet := make(map[string]struct{})
	for _, a := range res.Anchors {
		matchedSet[a.MeetingID] = struct{}{}
	}
	gaps := make([]string, 0, len(res.MissingIntervals)+len(restricted))
	for _, mi := range res.MissingIntervals {
		gaps = append(gaps, fmt.Sprintf("missing coverage %d..%d (%s)", mi.StartUTCMS, mi.EndUTCMS, mi.Reason))
	}
	if len(restricted) > 0 {
		gaps = append(gaps, fmt.Sprintf("%d candidate space(s) excluded due to insufficient permissions", len(restricted)))
	}
	if s != nil && s.pool != nil && len(spaceIDs) > 0 {
		if mtgs, err := s.listMeetingsForHonestSearch(ctx, spaceIDs, timeRange.From, timeRange.To); err == nil {
			searchedCount = len(mtgs)
			lowQ := strings.ToLower(strings.TrimSpace(in.Query))
			terms := extractHonestQueryTerms(in.Query)
			for _, m := range mtgs {
				if isMeetingProcessingStatus(m.Status) {
					pendingCount++
				}
				if m.RawPurgedAt != nil && (lowQ == "" || meetingMetadataMatchesQuery(&m, lowQ, terms)) {
					burnedCount++
					gaps = append(gaps, fmt.Sprintf("meeting %q (%s) raw transcript was purged under %s retention", m.Title, m.ID, m.RetentionPolicy))
				}
			}
		}
	}

	switch {
	case res.Status == HonestStatusNoPermission || res.Status == HonestStatusPrivacyOff || res.Status == HonestStatusDisabled:
		res.RetrievalState = RetrievalStatePermissionRestricted
	case len(res.Anchors) > 0 && len(res.ConflictPairs) > 0:
		res.RetrievalState = RetrievalStateAmbiguousConflict
	case len(res.Anchors) == 0 && burnedCount > 0:
		res.RetrievalState = RetrievalStateRawBurned
	case pendingCount > 0:
		res.RetrievalState = RetrievalStateProcessingPending
	case len(restricted) > 0:
		res.RetrievalState = RetrievalStatePermissionRestricted
	case len(res.Anchors) == 0:
		res.RetrievalState = RetrievalStateNoCoverage
	case res.Truncated || burnedCount > 0 || len(res.MissingIntervals) > 0:
		res.RetrievalState = RetrievalStateAnsweredPartial
	default:
		res.RetrievalState = RetrievalStateAnsweredExact
	}

	res.HonestReason = res.Message
	if strings.TrimSpace(res.HonestReason) == "" {
		res.HonestReason = fmt.Sprintf("retrieval_state=%s", res.RetrievalState)
	}
	res.SearchedMeetingsCount = searchedCount
	res.CoverageGaps = gaps
	res.Coverage = HonestSearchCoverage{
		SearchedMeetingsCount: searchedCount,
		MatchedMeetingsCount:  len(matchedSet),
		PendingMeetingsCount:  pendingCount,
		BurnedMeetingsCount:   burnedCount,
		RestrictedSpacesCount: len(restricted),
		TimeRange:             timeRange,
		CoverageGaps:          gaps,
	}
}

func resolveHonestTimeRange(in HonestSearchInput) HonestSearchTimeRange {
	tr := HonestSearchTimeRange{From: in.From, To: in.To}
	if tr.From == nil && in.FromUTCMS != nil {
		t := time.UnixMilli(*in.FromUTCMS).UTC()
		tr.From = &t
	}
	if tr.To == nil && in.ToUTCMS != nil {
		t := time.UnixMilli(*in.ToUTCMS).UTC()
		tr.To = &t
	}
	return tr
}

func (s *Service) listMeetingsForHonestSearch(ctx context.Context, spaceIDs []string, from, to *time.Time) ([]Meeting, error) {
	b := db.NewBuilder()
	b.WriteString(`SELECT ` + meetingSelectColumns + `
		FROM meetings m
		JOIN spaces sp ON sp.id = m.space_id
		WHERE m.space_id = ANY(`)
	b.WriteArg(spaceIDs)
	b.WriteString(`::uuid[])`)
	if from != nil {
		b.WriteString(` AND m.created_at >= `)
		b.WriteArg(from.UTC())
	}
	if to != nil {
		b.WriteString(` AND m.created_at <= `)
		b.WriteArg(to.UTC())
	}
	b.WriteString(` ORDER BY m.created_at DESC, m.id DESC LIMIT 200`)

	sqlStr, args := b.Build()
	rows, err := s.pool.Query(ctx, sqlStr, args...)
	if err != nil {
		return nil, fmt.Errorf("meetings: honest search query: %w", err)
	}
	defer rows.Close()

	out := make([]Meeting, 0)
	for rows.Next() {
		m, err := scanMeetingRow(rows)
		if err != nil {
			return nil, fmt.Errorf("meetings: honest search scan: %w", err)
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("meetings: honest search rows: %w", err)
	}
	return out, nil
}

func isMeetingProcessingStatus(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case StatusUploaded, "queued", StatusTranscribing, StatusAnalyzing, "enhancing":
		return true
	default:
		return false
	}
}

func collectSearchableSegments(m *Meeting) []TranscriptSegment {
	if m == nil {
		return nil
	}
	if len(m.Segments) > 0 {
		return m.Segments
	}
	if len(m.RawSegments) == 0 {
		return nil
	}
	out := make([]TranscriptSegment, 0, len(m.RawSegments))
	for i, rs := range m.RawSegments {
		out = append(out, TranscriptSegment{
			ID:          fmt.Sprintf("raw_%d", i),
			SpeakerID:   rs.Speaker,
			SpeakerName: rs.Speaker,
			Speaker:     rs.Speaker,
			StartMS:     rs.StartMS,
			EndMS:       rs.EndMS,
			Text:        rs.Text,
		})
	}
	return out
}

func resolveSegmentSpeakerLabel(seg TranscriptSegment) string {
	for _, s := range []string{seg.SpeakerName, seg.Speaker, seg.SpeakerID} {
		if trimmed := strings.TrimSpace(s); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func matchesSpeakerFilter(seg TranscriptSegment, resolved, lowSpeaker string) bool {
	if lowSpeaker == "" {
		return true
	}
	hay := strings.ToLower(strings.TrimSpace(resolved + " " + seg.SpeakerName + " " + seg.Speaker + " " + seg.SpeakerID))
	return strings.Contains(hay, lowSpeaker)
}

func isVoiceprintOnlySpeakerMatch(m *Meeting, seg TranscriptSegment, lowSpeaker string) bool {
	if m == nil || len(m.SpeakerMatches) == 0 || lowSpeaker == "" {
		return false
	}
	for rawKey, match := range m.SpeakerMatches {
		if match.Source != "voiceprint" && strings.TrimSpace(match.VoiceprintID) == "" {
			continue
		}
		if strings.EqualFold(rawKey, seg.SpeakerID) || strings.EqualFold(match.Name, seg.SpeakerName) {
			if strings.Contains(strings.ToLower(match.Name), lowSpeaker) {
				return true
			}
		}
	}
	return false
}

func extractHonestQueryTerms(q string) []string {
	q = strings.TrimSpace(strings.ToLower(q))
	if q == "" {
		return nil
	}
	rawParts := strings.FieldsFunc(q, func(r rune) bool {
		return unicode.IsSpace(r) || r == ',' || r == '，' || r == ';' || r == '；' || r == '?' || r == '？' || r == '。'
	})
	terms := make([]string, 0, len(rawParts))
	seen := make(map[string]struct{}, len(rawParts))
	for _, p := range rawParts {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		if _, ok := seen[p]; !ok {
			seen[p] = struct{}{}
			terms = append(terms, p)
		}
	}
	return terms
}

func scoreSegmentMatch(text, speaker, lowQuery string, terms []string) (float64, bool) {
	lowText := strings.ToLower(text)
	lowSpk := strings.ToLower(speaker)
	if strings.Contains(lowText, lowQuery) {
		return 0.95, true
	}
	if len(terms) == 0 {
		return 0, false
	}
	matched := 0
	for _, t := range terms {
		if strings.Contains(lowText, t) || (lowSpk != "" && strings.Contains(lowSpk, t)) {
			matched++
		}
	}
	if matched == 0 {
		return 0, false
	}
	if matched == len(terms) {
		return 0.88, true
	}
	ratio := float64(matched) / float64(len(terms))
	return 0.50 + 0.30*ratio, false
}

func meetingMetadataMatchesQuery(m *Meeting, lowQuery string, terms []string) bool {
	if m == nil {
		return false
	}
	hay := strings.ToLower(strings.Join([]string{
		m.Title,
		m.SummaryJSON.Overview,
		strings.Join(m.SummaryJSON.KeyPoints, " "),
		strings.Join(m.SummaryJSON.Decisions, " "),
		strings.Join(m.SummaryJSON.Risks, " "),
		m.EnhancedMD,
		m.UserNotesMD,
	}, " "))
	if strings.Contains(hay, lowQuery) {
		return true
	}
	for _, t := range terms {
		if strings.Contains(hay, t) {
			return true
		}
	}
	return false
}

var (
	reConflictNumber = regexp.MustCompile(`\b\d+(?:\.\d+)?%?\b`)
	positiveMarkers  = []string{"同意", "批准", "通过", "确认", "继续", "提前", "上线", "approve", "approved", "confirm", "confirmed", "accept", "accepted", "proceed", "yes"}
	negativeMarkers  = []string{"反对", "驳回", "拒绝", "取消", "推迟", "延期", "暂停", "不通过", "不同意", "reject", "rejected", "cancel", "cancelled", "delay", "delayed", "postpone", "no "}
)

func detectEvidenceConflicts(anchors []MeetingEvidenceAnchor) []EvidenceConflictPair {
	if len(anchors) < 2 {
		return nil
	}
	pairs := make([]EvidenceConflictPair, 0)
	for i := 0; i < len(anchors) && len(pairs) < 5; i++ {
		for j := i + 1; j < len(anchors) && len(pairs) < 5; j++ {
			a, b := anchors[i], anchors[j]
			if a.MeetingID == b.MeetingID && strings.EqualFold(strings.TrimSpace(a.Speaker), strings.TrimSpace(b.Speaker)) {
				continue
			}
			if reason, ok := quotesConflict(a.Quote, b.Quote); ok {
				pairs = append(pairs, EvidenceConflictPair{
					Reason:  reason,
					AnchorA: a,
					AnchorB: b,
				})
			}
		}
	}
	if len(pairs) == 0 {
		return nil
	}
	return pairs
}

func quotesConflict(qA, qB string) (string, bool) {
	polA := quotePolarity(qA)
	polB := quotePolarity(qB)
	if polA != 0 && polB != 0 && polA != polB {
		return "opposing decision/stance statements detected across anchors", true
	}
	numsA := reConflictNumber.FindAllString(qA, -1)
	numsB := reConflictNumber.FindAllString(qB, -1)
	if len(numsA) > 0 && len(numsB) > 0 {
		setA := make(map[string]struct{}, len(numsA))
		for _, n := range numsA {
			setA[n] = struct{}{}
		}
		overlap := false
		for _, n := range numsB {
			if _, ok := setA[n]; ok {
				overlap = true
				break
			}
		}
		if !overlap {
			return fmt.Sprintf("conflicting numeric figures detected (%s vs %s)", numsA[0], numsB[0]), true
		}
	}
	return "", false
}

func quotePolarity(q string) int {
	low := " " + strings.ToLower(q) + " "
	neg := false
	for _, m := range negativeMarkers {
		if strings.Contains(low, m) {
			neg = true
			break
		}
	}
	pos := false
	for _, m := range positiveMarkers {
		if strings.Contains(low, m) {
			pos = true
			break
		}
	}
	if neg && !pos {
		return -1
	}
	if pos && !neg {
		return 1
	}
	if neg && pos {
		for _, m := range []string{"不同意", "不通过", "反对", "驳回", "拒绝", "取消", "推迟", "延期", "reject", "cancel", "delay", "postpone"} {
			if strings.Contains(low, m) {
				return -1
			}
		}
	}
	return 0
}

func dedupeNonEmptyStrings(in []string) []string {
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, raw := range in {
		s := strings.TrimSpace(raw)
		if s == "" {
			continue
		}
		if _, ok := seen[s]; ok {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	return out
}
