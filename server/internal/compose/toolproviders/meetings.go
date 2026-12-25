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
	case "meeting_list", "meeting_get", "transcript_query", "meetings.transcript_query", "transcript_seek", "meetings.propose_ontology_action", "propose_ontology_action":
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
			Description: "按 7 态诚实检索协议（found|truncated|not_found|disabled|privacy_off|no_permission|no_coverage）在当前空间的会议逐字稿与纪要中按关键词/说话人/UTC时间窗检索原话，返回精确毫秒证据锚点（fdb://...#t=start_ms-end_ms）与缺口区间（missing_intervals）。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"query":{"type":"string","description":"检索关键词（支持中文/英文）"},"speaker":{"type":"string","description":"可选说话人过滤"},"from_utc_ms":{"type":"integer","description":"可选检索起始 UTC 毫秒时间戳（用于检测 capture_sessions.coverage_gaps 缺口）"},"to_utc_ms":{"type":"integer","description":"可选检索结束 UTC 毫秒时间戳"},"limit":{"type":"integer","description":"最多返回命中条数，默认 10"}},"required":["query"]}`),
		},
		{
			Name:        "transcript_seek",
			Description: "按毫秒时间戳或 HH:MM:SS 定位单场会议的逐字稿窗口片段，返回上下文原话与精确证据锚点。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"meeting_id":{"type":"string","description":"会议 UUID"},"start_ms":{"type":"integer","description":"目标起始毫秒"},"end_ms":{"type":"integer","description":"可选目标结束毫秒"},"timestamp":{"type":"string","description":"可选时间字符串（如 00:05:30）"},"window_ms":{"type":"integer","description":"上下文时间窗毫秒，默认 30000"}},"required":["meeting_id"]}`),
		},
		{
			Name:        "meetings.propose_ontology_action",
			Description: "基于经后端核验的会议毫秒原话证据锚点提议 Ontology 变更（强制创建 L1 HITL 审批卡，严禁静默写 Ontology）。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"meeting_id":{"type":"string","description":"会议 UUID"},"segment_idx":{"type":"integer","description":"可选逐字稿分段下标"},"start_ms":{"type":"integer","description":"证据起始毫秒"},"end_ms":{"type":"integer","description":"证据结束毫秒"},"speaker":{"type":"string","description":"发言人"},"quote":{"type":"string","description":"必须与会议原始逐字稿一致的原话引用"},"namespace":{"type":"string","description":"Ontology 命名空间，默认 meetings"},"target_kind":{"type":"string","enum":["ontology_object","ontology_action","approval_card"],"description":"目标类型，默认 ontology_action"},"target_type":{"type":"string","description":"Ontology 对象/动作类型名（如 ProposeDecisionFromTranscript/CreateCommitmentWithHITL/EscalateRiskBlocker）"},"target_id":{"type":"string","description":"可选目标对象 ID"},"risk_level":{"type":"string","enum":["low","medium","high","critical"],"description":"风险等级，默认 medium"},"title":{"type":"string","description":"HITL 审批卡标题"},"parameters":{"type":"object","description":"Ontology 动作参数"}},"required":["meeting_id","start_ms","end_ms","quote","target_type"]}`),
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
	case "transcript_query", "meetings.transcript_query":
		return p.execTranscriptQuery(ctx, meetingsSvc, inv)
	case "transcript_seek":
		return p.execTranscriptSeek(ctx, meetingsSvc, inv)
	case "meetings.propose_ontology_action", "propose_ontology_action":
		return p.execProposeOntologyAction(ctx, meetingsSvc, inv)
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
		var segSB strings.Builder
		for i, seg := range m.Segments {
			if i >= 20 {
				break
			}
			fmt.Fprintf(&segSB, "- [%s] %s: %s (`%s#t=%d-%d`)\n", seg.Timestamp, seg.SpeakerName, seg.Text, uri, seg.StartMS, seg.EndMS)
		}
		sb.WriteString(meetings.FormatUntrustedTranscriptBlock("meeting_get:"+m.ID, segSB.String()))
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
		Query     string `json:"query"`
		Speaker   string `json:"speaker"`
		FromUTCMS *int64 `json:"from_utc_ms"`
		ToUTCMS   *int64 `json:"to_utc_ms"`
		Limit     int    `json:"limit"`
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
	spaceSlug := resolveSlug(ctx, p.ResolveSpaceSlug, inv)
	res, err := meetingsSvc.SearchMeetingsHonest(ctx, meetings.HonestSearchInput{
		OrgID:       inv.OrgID,
		SpaceID:     inv.SpaceID,
		SpaceSlug:   spaceSlug,
		ActorUserID: inv.UserID,
		Query:       q,
		Speaker:     strings.TrimSpace(args.Speaker),
		FromUTCMS:   args.FromUTCMS,
		ToUTCMS:     args.ToUTCMS,
		Limit:       limit,
	})
	if err != nil {
		return contracts.ToolResult{IsError: true, Content: err.Error()}, nil
	}

	citations := make([]contracts.CitationRef, 0, len(res.Matches))
	for _, h := range res.Matches {
		citations = append(citations, contracts.CitationRef{
			URI:     h.EvidenceURI,
			Title:   h.MeetingTitle,
			Kind:    "meeting",
			Snippet: ClipRunes(h.Text, 160),
		})
	}

	var content string
	switch res.Status {
	case meetings.HonestStatusFound, meetings.HonestStatusTruncated:
		var rawSB strings.Builder
		for _, h := range res.Matches {
			fmt.Fprintf(&rawSB, "- **%s** [%s] %s: %s (`%s`)\n", h.MeetingTitle, h.Timestamp, h.Speaker, ClipRunes(h.Text, 180), h.EvidenceURI)
		}
		header := fmt.Sprintf("[honest_retrieval status=%s total_hits=%d truncated=%t]", res.Status, res.TotalHits, res.Truncated)
		content = header + "\n" + meetings.FormatUntrustedTranscriptBlock("transcript_query", rawSB.String())
	case meetings.HonestStatusNoCoverage:
		content = fmt.Sprintf("[honest_retrieval status=no_coverage] 请求时段存在录音缺口或无录音覆盖（missing_intervals=%d），不得编造未录制内容。", len(res.MissingIntervals))
	case meetings.HonestStatusPrivacyOff:
		content = "[honest_retrieval status=privacy_off] 仅在未晋升的个人隐私空间存在可能相关会议，当前团队空间不可见。"
	case meetings.HonestStatusNoPermission:
		content = "[honest_retrieval status=no_permission] 无权检索目标空间会议。"
	case meetings.HonestStatusDisabled:
		content = "[honest_retrieval status=disabled] 会议检索模块已关闭。"
	default:
		content = "[honest_retrieval status=not_found] 未检索到匹配的会议原话。"
	}

	return contracts.ToolResult{
		Content:   strings.TrimSpace(content),
		Citations: citations,
		Data:      contracts.FormatJSON(res),
	}, nil
}

func (p *MeetingsProvider) execProposeOntologyAction(ctx context.Context, meetingsSvc *meetings.Service, inv contracts.ToolInvocation) (contracts.ToolResult, error) {
	var args struct {
		MeetingID  string         `json:"meeting_id"`
		SegmentIdx int            `json:"segment_idx"`
		StartMS    int64          `json:"start_ms"`
		EndMS      int64          `json:"end_ms"`
		Speaker    string         `json:"speaker"`
		Quote      string         `json:"quote"`
		Namespace  string         `json:"namespace"`
		TargetKind string         `json:"target_kind"`
		TargetType string         `json:"target_type"`
		TargetID   string         `json:"target_id"`
		RiskLevel  string         `json:"risk_level"`
		Title      string         `json:"title"`
		Parameters map[string]any `json:"parameters"`
	}
	if err := json.Unmarshal(inv.Arguments, &args); err != nil {
		return contracts.ToolResult{IsError: true, Content: "invalid JSON arguments: " + err.Error()}, nil
	}
	if strings.TrimSpace(args.MeetingID) == "" || strings.TrimSpace(args.Quote) == "" || strings.TrimSpace(args.TargetType) == "" {
		return contracts.ToolResult{IsError: true, Content: "meeting_id, quote, and target_type are required"}, nil
	}
	if strings.TrimSpace(args.TargetKind) == "" {
		args.TargetKind = meetings.TargetKindOntologyAction
	}

	// AI tool proposals MUST unconditionally pass through L1 HITL approval cards (never silent write).
	forceHITL := true
	res, err := meetingsSvc.ProposeEvidenceAction(ctx, meetings.ProposeEvidenceActionInput{
		OrgID:       inv.OrgID,
		SpaceID:     inv.SpaceID,
		SpaceSlug:   resolveSlug(ctx, p.ResolveSpaceSlug, inv),
		MeetingID:   args.MeetingID,
		SegmentIdx:  args.SegmentIdx,
		StartMS:     args.StartMS,
		EndMS:       args.EndMS,
		Speaker:     args.Speaker,
		Quote:       args.Quote,
		Namespace:   args.Namespace,
		TargetKind:  args.TargetKind,
		TargetType:  args.TargetType,
		TargetID:    args.TargetID,
		RiskLevel:   args.RiskLevel,
		Title:       args.Title,
		Parameters:  args.Parameters,
		RequireHITL: &forceHITL,
		ActorType:   "agent",
		ActorUserID: inv.UserID,
		ActorRole:   inv.UserRole,
	})
	if err != nil {
		return contracts.ToolResult{IsError: true, Content: err.Error()}, nil
	}

	content := fmt.Sprintf("已校验原话证据锚点（%s）并创建 L1 HITL 审批卡 `%s`（状态：%s，目标：%s/%s）。等待人工审批后落盘 Ontology。",
		res.DeepLink, res.ApprovalID, res.Status, res.Link.TargetKind, res.Link.TargetType)
	return contracts.ToolResult{
		Content: content,
		Citations: []contracts.CitationRef{{
			URI:     res.DeepLink,
			Title:   res.Link.TargetType,
			Kind:    "meeting",
			Snippet: ClipRunes(res.Link.Quote, 160),
		}},
		Data: contracts.FormatJSON(res),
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
	var rawSB strings.Builder
	for _, seg := range m.Segments {
		if seg.EndMS >= lo && seg.StartMS <= hi {
			windowSegs = append(windowSegs, seg)
			fmt.Fprintf(&rawSB, "- [%s] %s: %s (`%s#t=%d-%d`)\n", seg.Timestamp, seg.SpeakerName, seg.Text, baseURI, seg.StartMS, seg.EndMS)
		}
	}
	evURI := fmt.Sprintf("%s#t=%d-%d", baseURI, targetStart, hi)
	var sb strings.Builder
	fmt.Fprintf(&sb, "# %s (`%s#t=%d-%d`)\n", m.Title, baseURI, lo, hi)
	if len(windowSegs) == 0 {
		sb.WriteString("该时间窗内无逐字稿分段。")
	} else {
		sb.WriteString(meetings.FormatUntrustedTranscriptBlock("transcript_seek:"+m.ID, rawSB.String()))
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
