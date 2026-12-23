package toolproviders

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/compose"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
)

// ConversationsProvider exposes native conversation browsing and recent-message recall tools
// (`conversations_list`, `conversations_read_messages`) with zero dependency on document_chunks.
type ConversationsProvider struct {
	Store            conversations.Store
	ResolveSpaceSlug SpaceSlugResolver
}

var _ compose.ToolProvider = (*ConversationsProvider)(nil)

func (p *ConversationsProvider) Name() string { return "conversations" }

func (p *ConversationsProvider) Handles(toolName string) bool {
	return toolName == "conversations_list" || toolName == "conversations_read_messages"
}

func (p *ConversationsProvider) ListTools(_ context.Context, _ conversations.RunRequest) []conversations.ToolDef {
	if p.Store == nil {
		return nil
	}
	return []conversations.ToolDef{
		{
			Name:        "conversations_list",
			Description: "列出当前空间近期的会话列表（支持标题/摘要关键词过滤）。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"query":{"type":"string","description":"可选标题或摘要过滤关键词"},"limit":{"type":"integer","description":"返回条数，默认 10，最大 30"}},"required":[]}`),
		},
		{
			Name:        "conversations_read_messages",
			Description: "读取当前空间中指定会话的最新消息历史。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"conversation_id":{"type":"string","description":"会话 UUID"},"limit":{"type":"integer","description":"返回最新消息条数，默认 20，最大 80"}},"required":["conversation_id"]}`),
		},
	}
}

func (p *ConversationsProvider) Execute(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	if p.Store == nil {
		return conversations.ToolResult{IsError: true, Content: "conversations store unavailable"}, nil
	}
	spaceSlug := resolveSlug(ctx, p.ResolveSpaceSlug, inv)

	switch inv.ToolName {
	case "conversations_list":
		var args struct {
			Query string `json:"query"`
			Limit int    `json:"limit"`
		}
		_ = json.Unmarshal(inv.Arguments, &args)
		limit := args.Limit
		if limit <= 0 {
			limit = 10
		}
		if limit > 30 {
			limit = 30
		}
		convs, err := p.Store.ListConversations(ctx, conversations.ListConversationsFilter{
			OrgID:   inv.OrgID,
			SpaceID: inv.SpaceID,
			Limit:   limit * 2,
		})
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
		qLower := strings.ToLower(strings.TrimSpace(args.Query))
		matched := make([]conversations.Conversation, 0, limit)
		for _, c := range convs {
			if qLower != "" &&
				!strings.Contains(strings.ToLower(c.Title), qLower) &&
				!strings.Contains(strings.ToLower(c.SummaryText), qLower) {
				continue
			}
			matched = append(matched, c)
			if len(matched) >= limit {
				break
			}
		}
		if len(matched) == 0 {
			return conversations.ToolResult{
				Content: "当前空间未找到匹配的会话记录。",
				Data:    json.RawMessage(`{"items":[]}`),
			}, nil
		}
		var sb strings.Builder
		citations := make([]conversations.CitationRef, 0, len(matched))
		for i, c := range matched {
			uri := fmt.Sprintf("fdb://%s/conversations/conversation/%s", spaceSlug, c.ID)
			fmt.Fprintf(&sb, "%d. **%s** (`%s`, mode=`%s`)\n", i+1, c.Title, c.ID, c.Mode)
			if s := strings.TrimSpace(c.SummaryText); s != "" {
				fmt.Fprintf(&sb, "   %s\n", ClipRunes(CollapseWhitespace(s), 160))
			}
			citations = append(citations, conversations.CitationRef{URI: uri, Title: c.Title, Kind: "conversation"})
		}
		return conversations.ToolResult{
			Content:   strings.TrimSpace(sb.String()),
			Citations: citations,
			Data:      conversations.FormatJSON(map[string]any{"items": matched}),
		}, nil

	case "conversations_read_messages":
		var args struct {
			ConversationID string `json:"conversation_id"`
			Limit          int    `json:"limit"`
		}
		_ = json.Unmarshal(inv.Arguments, &args)
		convID := strings.TrimSpace(args.ConversationID)
		if convID == "" {
			return conversations.ToolResult{IsError: true, Content: "conversation_id is required"}, nil
		}
		conv, err := p.Store.GetConversation(ctx, convID)
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
		if strings.TrimSpace(inv.SpaceID) != "" && conv.SpaceID != inv.SpaceID {
			return conversations.ToolResult{IsError: true, Content: "conversation does not belong to current space"}, nil
		}
		limit := args.Limit
		if limit <= 0 {
			limit = 20
		}
		if limit > 80 {
			limit = 80
		}
		var msgs []conversations.Message
		if recent, ok := p.Store.(interface {
			ListRecentMessages(ctx context.Context, convID string, limit int) ([]conversations.Message, error)
		}); ok {
			msgs, err = recent.ListRecentMessages(ctx, conv.ID, limit)
		} else {
			msgs, err = p.Store.ListMessages(ctx, conv.ID, 0, limit)
		}
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
		var sb strings.Builder
		fmt.Fprintf(&sb, "会话 **%s** (`%s`) 最新 %d 条消息:\n", conv.Title, conv.ID, len(msgs))
		for _, m := range msgs {
			fmt.Fprintf(&sb, "- [#%d %s] %s\n", m.Seq, m.SenderType, ClipRunes(CollapseWhitespace(m.ContentMD), 400))
		}
		uri := fmt.Sprintf("fdb://%s/conversations/conversation/%s", spaceSlug, conv.ID)
		return conversations.ToolResult{
			Content:   strings.TrimSpace(sb.String()),
			Citations: []conversations.CitationRef{{URI: uri, Title: conv.Title, Kind: "conversation"}},
			Data:      conversations.FormatJSON(map[string]any{"conversation": conv, "messages": msgs}),
		}, nil

	default:
		return conversations.ToolResult{IsError: true, Content: fmt.Sprintf("unknown conversations tool %q", inv.ToolName)}, nil
	}
}
