package toolproviders

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/internal/compose"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
)

// ApprovalsProvider exposes `approval_request`.
type ApprovalsProvider struct {
	Service          *approvals.Service
	ResolveSpaceSlug SpaceSlugResolver
}

var _ compose.ToolProvider = (*ApprovalsProvider)(nil)

func (p *ApprovalsProvider) Name() string { return "approvals" }

func (p *ApprovalsProvider) Handles(toolName string) bool { return toolName == "approval_request" }

func (p *ApprovalsProvider) ListTools(_ context.Context, _ contracts.RunRequest) []contracts.ToolDef {
	if p.Service == nil {
		return nil
	}
	return []contracts.ToolDef{
		{
			Name:        "approval_request",
			Description: "发起一条人工审批（HITL）请求，用于需要人类确认的敏感写操作或业务审批。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"kind":{"type":"string","description":"审批类型，如 table_mutation / external_action / general"},"title":{"type":"string","description":"审批标题"},"summary":{"type":"string","description":"审批背景与变更说明"},"payload":{"type":"object","description":"可选结构化负载"}},"required":["title","summary"]}`),
		},
	}
}

func (p *ApprovalsProvider) Execute(ctx context.Context, inv contracts.ToolInvocation) (contracts.ToolResult, error) {
	if p.Service == nil {
		return contracts.ToolResult{IsError: true, Content: "approvals service not configured"}, nil
	}
	var args struct {
		Kind    string         `json:"kind"`
		Title   string         `json:"title"`
		Summary string         `json:"summary"`
		Payload map[string]any `json:"payload"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	kind := strings.TrimSpace(args.Kind)
	if kind == "" {
		kind = "general"
	}
	title := strings.TrimSpace(args.Title)
	summary := strings.TrimSpace(args.Summary)
	if title == "" {
		title = "AI 发起的审批请求"
	}
	if summary == "" {
		return contracts.ToolResult{IsError: true, Content: "summary is required"}, nil
	}

	ctxSummary := contracts.FormatJSON(map[string]any{"title": title, "summary": summary})
	payloadRaw := contracts.FormatJSON(args.Payload)
	if len(payloadRaw) == 0 {
		payloadRaw = json.RawMessage(`{}`)
	}
	spaceSlug := resolveSlug(ctx, p.ResolveSpaceSlug, inv)
	req, err := p.Service.Create(ctx, approvals.CreateInput{
		OrgID:          inv.OrgID,
		SpaceID:        inv.SpaceID,
		SpaceSlug:      spaceSlug,
		ConversationID: inv.ConversationID,
		RunID:          inv.RunID,
		Kind:           kind,
		ContextSummary: ctxSummary,
		Payload:        payloadRaw,
		RequestedBy:    inv.UserID,
		ActorType:      "agent",
		ActorID:        inv.RunID,
	})
	if err != nil {
		return contracts.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	uri := fmt.Sprintf("fdb://%s/approvals/approval/%s", spaceSlug, req.ID)
	return contracts.ToolResult{
		Content:   fmt.Sprintf("已创建人工审批请求 **%s**（状态: `%s`，`%s`）。", title, req.Status, uri),
		Citations: []contracts.CitationRef{{URI: uri, Title: title, Kind: "approval"}},
		Data:      contracts.FormatJSON(req),
	}, nil
}
