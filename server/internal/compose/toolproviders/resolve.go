package toolproviders

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/compose"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// ResourceResolveProvider exposes the cross-domain `resource_resolve` tool.
type ResourceResolveProvider struct {
	KBVFS       *kb.VFSService
	Tables      *tables.Store
	Approvals   *approvals.Service
	ConvStore   conversations.Store
	ExtRegistry *registry.Registry
	GetProjects func() *projects.Service
	GetMeetings func() *meetings.Service
	GetWorkflow func() *workflows.Service
}

var _ compose.ToolProvider = (*ResourceResolveProvider)(nil)

func (p *ResourceResolveProvider) Name() string { return "resource_resolve" }

func (p *ResourceResolveProvider) Handles(toolName string) bool {
	return toolName == "resource_resolve"
}

func (p *ResourceResolveProvider) ListTools(_ context.Context, _ conversations.RunRequest) []conversations.ToolDef {
	return []conversations.ToolDef{
		{
			Name:        "resource_resolve",
			Description: "解析任意 fdb://<space>/<provider>/<kind>/<id> 规范资源链接，返回对象元数据、摘要与可用扩展动作。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"uri":{"type":"string","description":"完整 fdb:// 资源 URI"}},"required":["uri"]}`),
		},
	}
}

func (p *ResourceResolveProvider) Execute(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	var args struct {
		URI string `json:"uri"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	rawURI := strings.TrimSpace(args.URI)
	if !strings.HasPrefix(rawURI, "fdb://") {
		return conversations.ToolResult{IsError: true, Content: "uri must start with fdb://"}, nil
	}

	var spaceSlug, provider, kind, target string
	if parsed, err := extsdk.ParseURI(rawURI); err == nil {
		spaceSlug = parsed.Space
		provider = parsed.Provider
		kind = parsed.Kind
		target = parsed.ResourceID
	} else {
		trimmed := strings.TrimPrefix(rawURI, "fdb://")
		if idx := strings.IndexAny(trimmed, "?#"); idx >= 0 {
			trimmed = trimmed[:idx]
		}
		parts := strings.Split(strings.Trim(trimmed, "/"), "/")
		if len(parts) < 3 {
			return conversations.ToolResult{IsError: true, Content: fmt.Sprintf("invalid fdb:// URI %q", rawURI)}, nil
		}
		spaceSlug = parts[0]
		if len(parts) >= 4 {
			provider = parts[1]
			kind = parts[2]
			target = strings.Join(parts[3:], "/")
		} else {
			kind = parts[1]
			target = strings.Join(parts[2:], "/")
		}
	}

	meta := map[string]any{
		"uri":        rawURI,
		"space_slug": spaceSlug,
		"provider":   provider,
		"kind":       kind,
		"target":     target,
	}

	var projectsSvc *projects.Service
	if p.GetProjects != nil {
		projectsSvc = p.GetProjects()
	}
	var meetingsSvc *meetings.Service
	if p.GetMeetings != nil {
		meetingsSvc = p.GetMeetings()
	}
	var workflowsSvc *workflows.Service
	if p.GetWorkflow != nil {
		workflowsSvc = p.GetWorkflow()
	}

	var summary string
	switch kind {
	case "file":
		if p.KBVFS != nil {
			if raw, sf, err := p.KBVFS.ReadFile(ctx, spaceSlug, target); err == nil {
				summary = fmt.Sprintf("文件 `%s` (%d bytes): %s", target, len(raw), ClipRunes(CollapseWhitespace(string(raw)), 240))
				if sf != nil {
					meta["file"] = sf
				}
			}
		}
	case "table":
		if p.Tables != nil {
			tbl, err := p.Tables.GetTableWithSchema(ctx, target)
			if err != nil {
				tbl, err = p.Tables.GetTableBySlug(ctx, spaceSlug, target)
			}
			if err == nil {
				summary = fmt.Sprintf("数据表 **%s** (`%s`, 字段数=%d)", tbl.Table.Name, tbl.Table.Slug, len(tbl.Fields))
				meta["table"] = tbl.Table
			}
		}
	case "record":
		if p.Tables != nil {
			if tblRef, recID, ok := strings.Cut(target, "/"); ok && tblRef != "" && recID != "" {
				tbl, err := p.Tables.GetTableWithSchema(ctx, tblRef)
				if err != nil {
					tbl, err = p.Tables.GetTableBySlug(ctx, spaceSlug, tblRef)
				}
				if err == nil {
					if rec, rErr := p.Tables.GetRecord(ctx, tbl.Table.ID, recID, false); rErr == nil {
						summary = fmt.Sprintf("记录 **%s #%d**: %s", tbl.Table.Name, rec.AutoNumber, FormatRecordSummary(rec.Data, rec.Computed, tbl.Fields))
						meta["table"] = tbl.Table
						meta["record"] = rec
					}
				}
			}
		}
	case "project":
		if projectsSvc != nil {
			if proj, err := projectsSvc.GetProject(ctx, target); err == nil && proj != nil {
				if permErr := CheckToolProjectReadAccess(ctx, projectsSvc, inv, proj); permErr != nil {
					return conversations.ToolResult{IsError: true, Content: permErr.Error()}, nil
				}
				summary = fmt.Sprintf("项目 **%s** (状态=%s)", proj.Name, proj.Status)
				meta["project"] = proj
			}
		}
	case "memory":
		if projectsSvc != nil {
			if mem, err := projectsSvc.GetMemoryByID(ctx, target); err == nil && mem != nil {
				if proj, pErr := projectsSvc.GetProject(ctx, mem.ProjectID); pErr == nil && proj != nil {
					if permErr := CheckToolProjectReadAccess(ctx, projectsSvc, inv, proj); permErr != nil {
						return conversations.ToolResult{IsError: true, Content: permErr.Error()}, nil
					}
					summary = fmt.Sprintf("项目记忆 **%s** (kind=%s, status=%s, v%d)", mem.Title, mem.Kind, mem.Status, mem.Version)
					meta["memory"] = mem
					meta["project_id"] = proj.ID
				}
			}
		}
	case "meeting":
		if meetingsSvc != nil {
			if m, err := meetingsSvc.GetMeeting(ctx, target); err == nil && m != nil {
				summary = fmt.Sprintf("会议 **%s** (行动项=%d)", m.Title, len(m.ActionItems))
				meta["meeting"] = m
			}
		}
	case "workflow":
		if workflowsSvc != nil {
			if wf, err := workflowsSvc.GetWorkflow(ctx, target); err == nil {
				summary = fmt.Sprintf("工作流 **%s** (enabled=%v)", wf.Name, wf.Enabled)
				meta["workflow"] = wf
			}
		}
	case "approval", "request":
		if p.Approvals != nil {
			if ap, err := p.Approvals.Get(ctx, target); err == nil {
				summary = fmt.Sprintf("审批单 `%s` (kind=%s, status=%s)", ap.ID, ap.Kind, ap.Status)
				meta["approval"] = ap
			}
		}
	case "conversation":
		if p.ConvStore != nil {
			if conv, err := p.ConvStore.GetConversation(ctx, target); err == nil {
				summary = fmt.Sprintf("会话 **%s** (mode=%s)", conv.Title, conv.Mode)
				meta["conversation"] = conv
			}
		}
	}

	if p.ExtRegistry != nil {
		if panels, err := p.ExtRegistry.PanelsForURI(rawURI); err == nil && len(panels) > 0 {
			meta["panels"] = panels
		}
		if actions, err := p.ExtRegistry.ActionsForURI(rawURI); err == nil && len(actions) > 0 {
			meta["actions"] = actions
		}
	}

	if summary == "" {
		summary = fmt.Sprintf("资源 `%s`（space=`%s`, kind=`%s`, target=`%s`）", rawURI, spaceSlug, kind, target)
	}
	return conversations.ToolResult{
		Content:   summary,
		Citations: []conversations.CitationRef{{URI: rawURI, Title: target, Kind: kind, Snippet: summary}},
		Data:      conversations.FormatJSON(meta),
	}, nil
}
