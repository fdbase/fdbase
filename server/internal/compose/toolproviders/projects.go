package toolproviders

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/compose"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
)

// ProjectsProvider exposes `project_context_pack`.
type ProjectsProvider struct {
	GetService       func() *projects.Service
	EvidenceFetcher  func() projects.EvidenceFetcher
	RenderPack       func(*projects.ContextPack) string
	ResolveSpaceSlug SpaceSlugResolver
}

var _ compose.ToolProvider = (*ProjectsProvider)(nil)

func (p *ProjectsProvider) Name() string { return "projects" }

func (p *ProjectsProvider) Handles(toolName string) bool { return toolName == "project_context_pack" }

func (p *ProjectsProvider) ListTools(_ context.Context, _ conversations.RunRequest) []conversations.ToolDef {
	if p.GetService == nil || p.GetService() == nil {
		return nil
	}
	return []conversations.ToolDef{
		{
			Name:        "project_context_pack",
			Description: "组装并读取指定项目的 7 段式 Context Pack（项目简介、决策记忆、约束、术语、来源证据、会话摘要、待审批项）。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"project_id":{"type":"string","description":"项目 UUID（默认当前会话关联项目）"},"query":{"type":"string","description":"可选焦点问题"}},"required":[]}`),
		},
	}
}

func (p *ProjectsProvider) Execute(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	var projectsSvc *projects.Service
	if p.GetService != nil {
		projectsSvc = p.GetService()
	}
	if projectsSvc == nil {
		return conversations.ToolResult{IsError: true, Content: "projects module not enabled"}, nil
	}
	var args struct {
		ProjectID string `json:"project_id"`
		Query     string `json:"query"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	pid := strings.TrimSpace(args.ProjectID)
	if pid == "" {
		pid = strings.TrimSpace(inv.ProjectID)
	}
	if pid == "" {
		return conversations.ToolResult{IsError: true, Content: "project_id is required"}, nil
	}
	proj, err := projectsSvc.GetProject(ctx, pid)
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	if err := CheckToolProjectReadAccess(ctx, projectsSvc, inv, proj); err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	var fetcher projects.EvidenceFetcher
	if p.EvidenceFetcher != nil {
		fetcher = p.EvidenceFetcher()
	}
	pack, err := projectsSvc.AssembleContextPack(ctx, projects.AssembleInput{
		ProjectID:       pid,
		Query:           args.Query,
		BudgetTokens:    4000,
		EvidenceFetcher: fetcher,
	})
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	md := ""
	if p.RenderPack != nil {
		md = p.RenderPack(pack)
	}
	spaceSlug := pack.Manifest.SpaceSlug
	if spaceSlug == "" {
		spaceSlug = resolveSlug(ctx, p.ResolveSpaceSlug, inv)
	}
	projURI := fmt.Sprintf("fdb://%s/projects/project/%s", spaceSlug, pid)
	citations := []conversations.CitationRef{{URI: projURI, Title: proj.Name, Kind: "project"}}
	for _, sec := range pack.Sections {
		for _, it := range sec.Items {
			if strings.HasPrefix(it.Citation, "fdb://") {
				citations = append(citations, conversations.CitationRef{URI: it.Citation, Title: it.Title, Kind: it.Kind})
			}
		}
	}
	return conversations.ToolResult{
		Content:   md,
		Citations: citations,
		Data:      conversations.FormatJSON(pack),
	}, nil
}

// CheckToolProjectReadAccess verifies space isolation and private project membership for AI tool calls.
func CheckToolProjectReadAccess(ctx context.Context, projectsSvc *projects.Service, inv conversations.ToolInvocation, proj *projects.Project) error {
	if proj == nil {
		return projects.ErrNotFound
	}
	if strings.TrimSpace(inv.SpaceID) != "" && proj.SpaceID != strings.TrimSpace(inv.SpaceID) {
		return fmt.Errorf("project does not belong to current space")
	}
	if proj.Visibility == projects.VisibilityPrivate {
		uid := strings.TrimSpace(inv.UserID)
		if uid == "" {
			return fmt.Errorf("private project access denied: user context required")
		}
		role := strings.TrimSpace(inv.UserRole)
		if role == "" {
			role = "member"
		}
		allowed, err := projectsSvc.CanReadProject(ctx, uid, role, "read", proj.ID)
		if err != nil {
			return err
		}
		if !allowed {
			return fmt.Errorf("insufficient permission for private project")
		}
	}
	return nil
}
