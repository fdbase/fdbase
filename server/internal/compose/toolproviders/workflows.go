package toolproviders

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/compose"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
)

// WorkflowsProvider exposes `workflow_trigger`.
type WorkflowsProvider struct {
	GetService       func() *workflows.Service
	ResolveSpaceSlug SpaceSlugResolver
}

var _ compose.ToolProvider = (*WorkflowsProvider)(nil)

func (p *WorkflowsProvider) Name() string { return "workflows" }

func (p *WorkflowsProvider) Handles(toolName string) bool { return toolName == "workflow_trigger" }

func (p *WorkflowsProvider) ListTools(_ context.Context, _ conversations.RunRequest) []conversations.ToolDef {
	if p.GetService == nil || p.GetService() == nil {
		return nil
	}
	return []conversations.ToolDef{
		{
			Name:        "workflow_trigger",
			Description: "手动触发指定自动化工作流（受防风暴深度/幂等/限流保护）。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"workflow_id":{"type":"string","description":"工作流 UUID"},"payload":{"type":"object","description":"可选触发事件负载 JSON"}},"required":["workflow_id"]}`),
		},
	}
}

func (p *WorkflowsProvider) Execute(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	var workflowsSvc *workflows.Service
	if p.GetService != nil {
		workflowsSvc = p.GetService()
	}
	if workflowsSvc == nil {
		return conversations.ToolResult{IsError: true, Content: "workflows module not enabled"}, nil
	}
	var args struct {
		WorkflowID string         `json:"workflow_id"`
		Payload    map[string]any `json:"payload"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	wfID := strings.TrimSpace(args.WorkflowID)
	if wfID == "" {
		return conversations.ToolResult{IsError: true, Content: "workflow_id is required"}, nil
	}
	evRaw := conversations.FormatJSON(args.Payload)
	if len(evRaw) == 0 {
		evRaw = json.RawMessage(`{}`)
	}
	res, err := workflowsSvc.TriggerRun(ctx, wfID, workflows.TriggerRunInput{
		TriggerEvent: evRaw,
		DedupeKey:    fmt.Sprintf("ai:%s:%s", inv.RunID, inv.ToolCallID),
	})
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	spaceSlug := resolveSlug(ctx, p.ResolveSpaceSlug, inv)
	uri := fmt.Sprintf("fdb://%s/workflows/workflow/%s", spaceSlug, wfID)
	return conversations.ToolResult{
		Content:   fmt.Sprintf("已触发工作流 `%s`（run_id=`%s`，status=`%s`）。", uri, res.ID, res.Status),
		Citations: []conversations.CitationRef{{URI: uri, Title: wfID, Kind: "workflow"}},
		Data:      conversations.FormatJSON(res),
	}, nil
}
