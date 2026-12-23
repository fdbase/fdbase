package toolproviders

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/compose"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
)

// MeetingsProvider exposes `meeting_list` and `meeting_get`.
type MeetingsProvider struct {
	GetService       func() *meetings.Service
	ResolveSpaceSlug SpaceSlugResolver
}

var _ compose.ToolProvider = (*MeetingsProvider)(nil)

func (p *MeetingsProvider) Name() string { return "meetings" }

func (p *MeetingsProvider) Handles(toolName string) bool {
	return toolName == "meeting_list" || toolName == "meeting_get"
}

func (p *MeetingsProvider) ListTools(_ context.Context, _ conversations.RunRequest) []conversations.ToolDef {
	if p.GetService == nil || p.GetService() == nil {
		return nil
	}
	return []conversations.ToolDef{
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
	}
}

func (p *MeetingsProvider) Execute(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	var meetingsSvc *meetings.Service
	if p.GetService != nil {
		meetingsSvc = p.GetService()
	}
	if meetingsSvc == nil {
		return conversations.ToolResult{IsError: true, Content: "meetings module not enabled"}, nil
	}
	switch inv.ToolName {
	case "meeting_list":
		return p.execList(ctx, meetingsSvc, inv)
	case "meeting_get":
		return p.execGet(ctx, meetingsSvc, inv)
	default:
		return conversations.ToolResult{IsError: true, Content: fmt.Sprintf("unknown meeting tool %q", inv.ToolName)}, nil
	}
}

func (p *MeetingsProvider) execList(ctx context.Context, meetingsSvc *meetings.Service, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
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
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	if len(items) == 0 {
		return conversations.ToolResult{Content: "当前空间暂无会议纪要。", Data: json.RawMessage(`{"meetings":[]}`)}, nil
	}
	spaceSlug := resolveSlug(ctx, p.ResolveSpaceSlug, inv)
	var sb strings.Builder
	citations := make([]conversations.CitationRef, 0, len(items))
	for _, m := range items {
		uri := fmt.Sprintf("fdb://%s/meetings/meeting/%s", spaceSlug, m.ID)
		overview := strings.TrimSpace(m.SummaryJSON.Overview)
		if overview == "" {
			overview = ClipRunes(CollapseWhitespace(m.EnhancedMD), 140)
		}
		fmt.Fprintf(&sb, "- **%s** (`%s`, 行动项: %d) %s\n", m.Title, uri, len(m.ActionItems), overview)
		citations = append(citations, conversations.CitationRef{
			URI:     uri,
			Title:   m.Title,
			Kind:    "meeting",
			Snippet: ClipRunes(overview, 140),
		})
	}
	return conversations.ToolResult{
		Content:   strings.TrimSpace(sb.String()),
		Citations: citations,
		Data:      conversations.FormatJSON(map[string]any{"meetings": items}),
	}, nil
}

func (p *MeetingsProvider) execGet(ctx context.Context, meetingsSvc *meetings.Service, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	var args struct {
		MeetingID string `json:"meeting_id"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	mid := strings.TrimSpace(args.MeetingID)
	if mid == "" {
		return conversations.ToolResult{IsError: true, Content: "meeting_id is required"}, nil
	}
	m, err := meetingsSvc.GetMeeting(ctx, mid)
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	if inv.SpaceID != "" && m.SpaceID != inv.SpaceID {
		return conversations.ToolResult{IsError: true, Content: "meeting does not belong to current space"}, nil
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
	return conversations.ToolResult{
		Content: strings.TrimSpace(sb.String()),
		Citations: []conversations.CitationRef{{
			URI:     uri,
			Title:   m.Title,
			Kind:    "meeting",
			Snippet: ClipRunes(m.SummaryJSON.Overview, 160),
		}},
		Data: conversations.FormatJSON(map[string]any{"meeting": m}),
	}, nil
}
