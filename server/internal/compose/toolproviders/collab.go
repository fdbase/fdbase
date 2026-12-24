package toolproviders

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/compose"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
)

// CollabProvider exposes native collaboration knowledge tools (`collab_list_comments`,
// `collab_search_comments`, `collab_list_backlinks`) directly over PostgreSQL tables.
type CollabProvider struct {
	GetService       func() *collab.Service
	ResolveSpaceSlug SpaceSlugResolver
}

var _ compose.ToolProvider = (*CollabProvider)(nil)

func (p *CollabProvider) Name() string { return "collab" }

func (p *CollabProvider) service() *collab.Service {
	if p == nil || p.GetService == nil {
		return nil
	}
	return p.GetService()
}

func (p *CollabProvider) Handles(toolName string) bool {
	switch toolName {
	case "collab_list_comments", "collab_search_comments", "collab_list_backlinks":
		return true
	default:
		return false
	}
}

func (p *CollabProvider) ListTools(_ context.Context, _ conversations.RunRequest) []conversations.ToolDef {
	if p.service() == nil {
		return nil
	}
	return []conversations.ToolDef{
		{
			Name:        "collab_list_comments",
			Description: "列出当前空间中指定 fdb:// 资源或整个空间的协作评论。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"target_uri":{"type":"string","description":"可选目标资源 fdb:// URI"},"limit":{"type":"integer","description":"最大条数，默认 20，最大 50"}},"required":[]}`),
		},
		{
			Name:        "collab_search_comments",
			Description: "在当前空间内按关键词搜索协作评论与批注。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"query":{"type":"string","description":"搜索关键词"},"limit":{"type":"integer","description":"最大条数，默认 15，最大 50"}},"required":["query"]}`),
		},
		{
			Name:        "collab_list_backlinks",
			Description: "查询当前空间中指定 fdb:// 资源的入链与出链关系图谱。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"target_uri":{"type":"string","description":"目标资源 fdb:// URI"}},"required":["target_uri"]}`),
		},
	}
}

func (p *CollabProvider) Execute(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	svc := p.service()
	if svc == nil {
		return conversations.ToolResult{IsError: true, Content: "collab service unavailable"}, nil
	}
	switch inv.ToolName {
	case "collab_list_comments":
		var args struct {
			TargetURI string `json:"target_uri"`
			Limit     int    `json:"limit"`
		}
		_ = json.Unmarshal(inv.Arguments, &args)
		limit := args.Limit
		if limit <= 0 {
			limit = 20
		}
		if limit > 50 {
			limit = 50
		}
		comments, err := svc.ListComments(ctx, inv.SpaceID, strings.TrimSpace(args.TargetURI))
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
		if len(comments) > limit {
			comments = comments[len(comments)-limit:]
		}
		if len(comments) == 0 {
			return conversations.ToolResult{Content: "暂无匹配的协作评论。", Data: json.RawMessage(`{"items":[]}`)}, nil
		}
		var sb strings.Builder
		citations := make([]conversations.CitationRef, 0, len(comments))
		for i, c := range comments {
			author := c.AuthorName
			if author == "" {
				author = "Member"
			}
			fmt.Fprintf(&sb, "%d. **%s** (`%s`): %s\n", i+1, author, c.TargetURI, ClipRunes(CollapseWhitespace(c.Body), 200))
			citations = append(citations, conversations.CitationRef{URI: c.TargetURI, Title: author, Kind: "comment", Snippet: ClipRunes(c.Body, 140)})
		}
		return conversations.ToolResult{
			Content:   strings.TrimSpace(sb.String()),
			Citations: citations,
			Data:      conversations.FormatJSON(map[string]any{"items": comments}),
		}, nil

	case "collab_search_comments":
		var args struct {
			Query string `json:"query"`
			Limit int    `json:"limit"`
		}
		_ = json.Unmarshal(inv.Arguments, &args)
		q := strings.TrimSpace(args.Query)
		if q == "" {
			return conversations.ToolResult{IsError: true, Content: "query is required"}, nil
		}
		limit := args.Limit
		if limit <= 0 {
			limit = 15
		}
		if limit > 50 {
			limit = 50
		}
		comments, err := svc.SearchComments(ctx, []string{inv.SpaceID}, q, limit)
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
		if len(comments) == 0 {
			return conversations.ToolResult{Content: fmt.Sprintf("未找到包含「%s」的评论。", q), Data: json.RawMessage(`{"items":[]}`)}, nil
		}
		var sb strings.Builder
		citations := make([]conversations.CitationRef, 0, len(comments))
		for i, c := range comments {
			author := c.AuthorName
			if author == "" {
				author = "Member"
			}
			fmt.Fprintf(&sb, "%d. **%s** (`%s`): %s\n", i+1, author, c.TargetURI, ClipRunes(CollapseWhitespace(c.Body), 200))
			citations = append(citations, conversations.CitationRef{URI: c.TargetURI, Title: author, Kind: "comment", Snippet: ClipRunes(c.Body, 140)})
		}
		return conversations.ToolResult{
			Content:   strings.TrimSpace(sb.String()),
			Citations: citations,
			Data:      conversations.FormatJSON(map[string]any{"items": comments}),
		}, nil

	case "collab_list_backlinks":
		var args struct {
			TargetURI string `json:"target_uri"`
		}
		_ = json.Unmarshal(inv.Arguments, &args)
		uri := strings.TrimSpace(args.TargetURI)
		if uri == "" {
			return conversations.ToolResult{IsError: true, Content: "target_uri is required"}, nil
		}
		graph, err := svc.ListBacklinks(ctx, inv.SpaceID, uri)
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
		var sb strings.Builder
		fmt.Fprintf(&sb, "资源 `%s` 关联图谱（入链 %d / 出链 %d）:\n", uri, len(graph.Inbound), len(graph.Outbound))
		for _, in := range graph.Inbound {
			fmt.Fprintf(&sb, "- [入链] `%s` (%s)\n", in.FromURI, in.Relation)
		}
		for _, out := range graph.Outbound {
			fmt.Fprintf(&sb, "- [出链] `%s` (%s)\n", out.ToURI, out.Relation)
		}
		return conversations.ToolResult{
			Content:   strings.TrimSpace(sb.String()),
			Citations: []conversations.CitationRef{{URI: uri, Title: uri, Kind: "backlinks"}},
			Data:      conversations.FormatJSON(graph),
		}, nil

	default:
		return conversations.ToolResult{IsError: true, Content: fmt.Sprintf("unknown collab tool %q", inv.ToolName)}, nil
	}
}
