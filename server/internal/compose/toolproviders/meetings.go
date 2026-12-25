package toolproviders

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/internal/compose"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/modules/meetings"
)

// MeetingsProvider exposes `meeting_list`, `meeting_get`, `transcript_query`, and `transcript_seek`.
type MeetingsProvider struct {
	GetService       func() *meetings.Service
	ResolveSpaceSlug SpaceSlugResolver
}

var _ compose.ToolProvider = (*MeetingsProvider)(nil)

func (p *MeetingsProvider) Name() string { return "meetings" }

func (p *MeetingsProvider) Handles(toolName string) bool {
	switch toolName {
	case "meeting_list", "meeting_get", "transcript_query", "transcript_seek":
		return true
	default:
		return false
	}
}

func (p *MeetingsProvider) ListTools(_ context.Context, _ contracts.RunRequest) []contracts.ToolDef {
	if p.GetService == nil || p.GetService() == nil {
		return nil
	}
	return []contracts.ToolDef{
		{
			Name:        "meeting_list",
			Description: "列出当前空间近期会议纪要、摘要与待办行动项。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"limit":{"type":"integer","description":"最多返回条数，默认 10"}},"required":[]}`),
		},
		{
			Name:        "meeting_get",
			Description: "读取单场会议的完整结构化纪要、智能章节、行动项、附件摘要与带毫秒时间戳的逐字稿。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"meeting_id":{"type":"string","description":"会议 UUID"}},"required":["meeting_id"]}`),
		},
		{
			Name:        "transcript_query",
			Description: "在当前空间的会议逐字稿与纪要中按关键词/说话人检索原话，返回精确毫秒证据锚点（fdb://...#t=start_ms-end_ms）。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"query":{"type":"string","description":"检索关键词（支持中文/英文）"},"speaker":{"type":"string","description":"可选说话人过滤"},"limit":{"type":"integer","description":"最多返回命中条数，默认 10"}},"required":["query"]}`),
		},
		{
			Name:        "transcript_seek",
			Description: "按毫秒时间戳或 HH:MM:SS 定位单场会议的逐字稿窗口片段，返回上下文原话与精确证据锚点。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"meeting_id":{"type":"string","description":"会议 UUID"},"start_ms":{"type":"integer","description":"目标起始毫秒"},"end_ms":{"type":"integer","description":"可选目标结束毫秒"},"timestamp":{"type":"string","description":"可选时间字符串（如 00:05:30）"},"window_ms":{"type":"integer","description":"上下文时间窗毫秒，默认 30000"}},"required":["meeting_id"]}`),
		},
	}
}

func (p *MeetingsProvider) Execute(ctx context.Context, inv contracts.ToolInvocation) (contracts.ToolResult, error) {
	var meetingsSvc *meetings.Service
	if p.GetService != nil {
		meetingsSvc = p.GetService()
	}
	if meetingsSvc == nil {
		return contracts.ToolResult{IsError: true, Content: "meetings module not enabled"}, nil
	}
	switch inv.ToolName {
	case "meeting_list":
		return p.execList(ctx, meetingsSvc, inv)
	case "meeting_get":
		return p.execGet(ctx, meetingsSvc, inv)
	case "transcript_query":
		return p.execTranscriptQuery(ctx, meetingsSvc, inv)
	case "transcript_seek":
		return p.execTranscriptSeek(ctx, meetingsSvc, inv)
	default:
		return contracts.ToolResult{IsError: true, Content: fmt.Sprintf("unknown meeting tool %q", inv.ToolName)}, nil
	}
}

func (p *MeetingsProvider) execList(ctx context.Context, meetingsSvc *meetings.Service, inv contracts.ToolInvocation) (contracts.ToolResult, error) {
	var args struct {
		Limit int `json:"limit"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	limit := args.Limit
	if limit <= 0 || limit > 30 {
		limit = 10
	}
	items, err := meetingsSvc.ListMeetings(ctx, inv.SpaceID, limit, 0)
	if err != nil {
		return contracts.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	if len(items) == 0 {
		return contracts.ToolResult{Content: "当前空间暂无会议纪要。", Data: json.RawMessage(`{"meetings":[]}`)}, nil
	}
	spaceSlug := resolveSlug(ctx, p.ResolveSpaceSlug, inv)
	var sb strings.Builder
	citations := make([]contracts.CitationRef, 0, len(items))
	for _, m := range items {
		uri := fmt.Sprintf("fdb://%s/meetings/meeting/%s", spaceSlug, m.ID)
		overview := strings.TrimSpace(m.SummaryJSON.Overview)
		if overview == "" {
			overview = ClipRunes(CollapseWhitespace(m.EnhancedMD), 140)
		}
		fmt.Fprintf(&sb, "- **%s** (`%s`, 行动项: %d) %s\n", m.Title, uri, len(m.ActionItems), overview)
		citations = append(citations, contracts.CitationRef{
			URI:     uri,
			Title:   m.Title,
			Kind:    "meeting",
			Snippet: ClipRunes(overview, 140),
		})
	}
	return contracts.ToolResult{
		Content:   strings.TrimSpace(sb.String()),
		Citations: citations,
		Data:      contracts.FormatJSON(map[string]any{"meetings": items}),
	}, nil
}

func (p *MeetingsProvider) execGet(ctx context.Context, meetingsSvc *meetings.Service, inv contracts.ToolInvocation) (contracts.ToolResult, error) {
	var args struct {
		MeetingID string `json:"meeting_id"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	mid := strings.TrimSpace(args.MeetingID)
	if mid == "" {
		return contracts.ToolResult{IsError: true, Content: "meeting_id is required"}, nil
	}
	m, err := meetingsSvc.GetMeeting(ctx, mid)
	if err != nil {
		return contracts.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	if inv.SpaceID != "" && m.SpaceID != inv.SpaceID {
		return contracts.ToolResult{IsError: true, Content: "meeting does not belong to current space"}, nil
	}
	spaceSlug := m.SpaceSlug
	if spaceSlug == "" {
		spaceSlug = resolveSlug(ctx, p.ResolveSpaceSlug, inv)
	}
	uri := fmt.Sprintf("fdb://%s/meetings/meeting/%s", spaceSlug, m.ID)

	var sb strings.Builder
	fmt.Fprintf(&sb, "# %s (`%s`)\n", m.Title, uri)
	if m.SummaryJSON.Overview != "" {
		fmt.Fprintf(&sb, "概览：%s\n\n", m.SummaryJSON.Overview)
	}
	if len(m.Chapters) > 0 {
		sb.WriteString("## 智能章节\n")
		for _, ch := range m.Chapters {
			fmt.Fprintf(&sb, "- [%s] %s：%s (`%s#t=%d`)\n", ch.Timestamp, ch.Title, ch.Summary, uri, ch.StartMS)
		}
		sb.WriteString("\n")
	}
	if len(m.ActionItems) > 0 {
		sb.WriteString("## 行动项\n")
		for _, ai := range m.ActionItems {
			fmt.Fprintf(&sb, "- [%s] %s (负责人: %s, 截止: %s)\n", ai.Status, ai.Title, ai.Owner, ai.DueDate)
		}
		sb.WriteString("\n")
	}
	if strings.TrimSpace(m.EnhancedMD) != "" {
		sb.WriteString("## 纪要详情\n")
		sb.WriteString(ClipRunes(m.EnhancedMD, 2400))
		sb.WriteString("\n\n")
	}
	if len(m.Segments) > 0 {
		sb.WriteString("## 逐字稿节选\n")
		for i, seg := range m.Segments {
			if i >= 20 {
				break
			}
			fmt.Fprintf(&sb, "- [%s] %s: %s (`%s#t=%d`)\n", seg.Timestamp, seg.SpeakerName, seg.Text, uri, seg.StartMS)
		}
	}
	return contracts.ToolResult{
		Content: strings.TrimSpace(sb.String()),
		Citations: []contracts.CitationRef{{
			URI:     uri,
			Title:   m.Title,
			Kind:    "meeting",
			Snippet: ClipRunes(m.SummaryJSON.Overview, 160),
		}},
		Data: contracts.FormatJSON(map[string]any{"meeting": m}),
	}, nil
}

func (p *MeetingsProvider) execTranscriptQuery(ctx context.Context, meetingsSvc *meetings.Service, inv contracts.ToolInvocation) (contracts.ToolResult, error) {
	var args struct {
		Query   string `json:"query"`
		Speaker string `json:"speaker"`
		Limit   int    `json:"limit"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	q := strings.TrimSpace(args.Query)
	if q == "" {
		return contracts.ToolResult{IsError: true, Content: "query is required"}, nil
	}
	limit := args.Limit
	if limit <= 0 || limit > 30 {
		limit = 10
	}
	mtgs, err := meetingsSvc.ListMeetingsFiltered(ctx, inv.SpaceID, meetings.ListMeetingsFilter{
		Query:   q,
		Speaker: strings.TrimSpace(args.Speaker),
		Limit:   limit,
	})
	if err != nil {
		return contracts.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	if len(mtgs) == 0 {
		return contracts.ToolResult{
			Content: "未检索到匹配的会议原话。",
			Data:    json.RawMessage(`{"status":"not_found","matches":[]}`),
		}, nil
	}

	lowQ := strings.ToLower(q)
	lowSpk := strings.ToLower(strings.TrimSpace(args.Speaker))
	type matchItem struct {
		MeetingID    string `json:"meeting_id"`
		MeetingTitle string `json:"meeting_title"`
		SegmentID    string `json:"segment_id,omitempty"`
		Speaker      string `json:"speaker,omitempty"`
		StartMS      int64  `json:"start_ms"`
		EndMS        int64  `json:"end_ms"`
		Timestamp    string `json:"timestamp"`
		Text         string `json:"text"`
		EvidenceURI  string `json:"evidence_uri"`
	}
	matches := make([]matchItem, 0, limit)
	citations := make([]contracts.CitationRef, 0, limit)
	var sb strings.Builder

	for _, m := range mtgs {
		slug := m.SpaceSlug
		if slug == "" {
			slug = resolveSlug(ctx, p.ResolveSpaceSlug, inv)
		}
		baseURI := fmt.Sprintf("fdb://%s/ext:meetings/meeting/%s", slug, m.ID)
		matchedSeg := false
		for _, seg := range m.Segments {
			if lowSpk != "" && !strings.Contains(strings.ToLower(seg.SpeakerName+" "+seg.SpeakerID), lowSpk) {
				continue
			}
			if !strings.Contains(strings.ToLower(seg.Text), lowQ) && !strings.Contains(strings.ToLower(seg.SpeakerName), lowQ) {
				continue
			}
			matchedSeg = true
			evURI := fmt.Sprintf("%s#t=%d-%d", baseURI, seg.StartMS, seg.EndMS)
			matches = append(matches, matchItem{
				MeetingID:    m.ID,
				MeetingTitle: m.Title,
				SegmentID:    seg.ID,
				Speaker:      seg.SpeakerName,
				StartMS:      seg.StartMS,
				EndMS:        seg.EndMS,
				Timestamp:    seg.Timestamp,
				Text:         seg.Text,
				EvidenceURI:  evURI,
			})
			fmt.Fprintf(&sb, "- **%s** [%s] %s: %s (`%s`)\n", m.Title, seg.Timestamp, seg.SpeakerName, ClipRunes(seg.Text, 180), evURI)
			citations = append(citations, contracts.CitationRef{
				URI:     evURI,
				Title:   m.Title,
				Kind:    "meeting",
				Snippet: ClipRunes(seg.Text, 160),
			})
			if len(matches) >= limit {
				break
			}
		}
		if !matchedSeg && len(matches) < limit {
			snip := ClipRunes(CollapseWhitespace(firstNonEmptyStr(m.EnhancedMD, m.UserNotesMD, m.TranscriptMD)), 180)
			matches = append(matches, matchItem{
				MeetingID:    m.ID,
				MeetingTitle: m.Title,
				Text:         snip,
				EvidenceURI:  baseURI,
			})
			fmt.Fprintf(&sb, "- **%s**: %s (`%s`)\n", m.Title, snip, baseURI)
			citations = append(citations, contracts.CitationRef{
				URI:     baseURI,
				Title:   m.Title,
				Kind:    "meeting",
				Snippet: snip,
			})
		}
		if len(matches) >= limit {
			break
		}
	}
	return contracts.ToolResult{
		Content:   strings.TrimSpace(sb.String()),
		Citations: citations,
		Data:      contracts.FormatJSON(map[string]any{"status": "found", "matches": matches}),
	}, nil
}

func (p *MeetingsProvider) execTranscriptSeek(ctx context.Context, meetingsSvc *meetings.Service, inv contracts.ToolInvocation) (contracts.ToolResult, error) {
	var args struct {
		MeetingID string `json:"meeting_id"`
		StartMS   int64  `json:"start_ms"`
		EndMS     int64  `json:"end_ms"`
		Timestamp string `json:"timestamp"`
		WindowMS  int64  `json:"window_ms"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	mid := strings.TrimSpace(args.MeetingID)
	if mid == "" {
		return contracts.ToolResult{IsError: true, Content: "meeting_id is required"}, nil
	}
	m, err := meetingsSvc.GetMeeting(ctx, mid)
	if err != nil {
		return contracts.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	if inv.SpaceID != "" && m.SpaceID != inv.SpaceID {
		return contracts.ToolResult{IsError: true, Content: "meeting does not belong to current space"}, nil
	}
	targetStart := args.StartMS
	if targetStart <= 0 && strings.TrimSpace(args.Timestamp) != "" {
		if parsed, ok := meetings.ParseAnchorTimeMS(args.Timestamp); ok {
			targetStart = parsed
		}
	}
	windowMS := args.WindowMS
	if windowMS <= 0 {
		windowMS = 30_000
	}
	lo := targetStart - windowMS
	if lo < 0 {
		lo = 0
	}
	hi := args.EndMS
	if hi <= targetStart {
		hi = targetStart + windowMS
	}

	slug := m.SpaceSlug
	if slug == "" {
		slug = resolveSlug(ctx, p.ResolveSpaceSlug, inv)
	}
	baseURI := fmt.Sprintf("fdb://%s/ext:meetings/meeting/%s", slug, m.ID)

	windowSegs := make([]meetings.TranscriptSegment, 0)
	var sb strings.Builder
	fmt.Fprintf(&sb, "# %s (`%s#t=%d-%d`)\n", m.Title, baseURI, lo, hi)
	for _, seg := range m.Segments {
		if seg.EndMS >= lo && seg.StartMS <= hi {
			windowSegs = append(windowSegs, seg)
			fmt.Fprintf(&sb, "- [%s] %s: %s (`%s#t=%d-%d`)\n", seg.Timestamp, seg.SpeakerName, seg.Text, baseURI, seg.StartMS, seg.EndMS)
		}
	}
	evURI := fmt.Sprintf("%s#t=%d-%d", baseURI, targetStart, hi)
	if len(windowSegs) == 0 {
		sb.WriteString("该时间窗内无逐字稿分段。")
	}
	return contracts.ToolResult{
		Content: strings.TrimSpace(sb.String()),
		Citations: []contracts.CitationRef{{
			URI:     evURI,
			Title:   m.Title,
			Kind:    "meeting",
			Snippet: fmt.Sprintf("Seek window %d..%d ms (%d segments)", lo, hi, len(windowSegs)),
		}},
		Data: contracts.FormatJSON(map[string]any{
			"meeting_id":   m.ID,
			"evidence_uri": evURI,
			"start_ms":     lo,
			"end_ms":       hi,
			"segments":     windowSegs,
		}),
	}, nil
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}
