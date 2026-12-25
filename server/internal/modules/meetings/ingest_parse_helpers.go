package meetings

import (
	"fmt"
	"math"
	"strings"
)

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
