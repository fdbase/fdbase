package toolproviders

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/compose"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
)

// ExternalMCPProvider dynamically bridges enabled streamable_http external MCP servers
// registered in mod-dev-studio (`mcp_discover` + `mcp__<slug>__<tool>`).
type ExternalMCPProvider struct {
	GetService func() *devstudio.Service
}

var _ compose.ToolProvider = (*ExternalMCPProvider)(nil)

func (p *ExternalMCPProvider) Name() string { return "devstudio_mcp" }

func (p *ExternalMCPProvider) Handles(toolName string) bool {
	return toolName == "mcp_discover" || strings.HasPrefix(toolName, "mcp__")
}

func (p *ExternalMCPProvider) ListTools(ctx context.Context, req conversations.RunRequest) []conversations.ToolDef {
	if p.GetService == nil || strings.TrimSpace(req.OrgID) == "" {
		return nil
	}
	devStudioSvc := p.GetService()
	if devStudioSvc == nil {
		return nil
	}
	boundMCP := make(map[string]struct{})
	if req.AgentPolicy != nil {
		for _, slug := range req.AgentPolicy.MCPServerSlugs {
			if norm := strings.ToLower(strings.TrimSpace(slug)); norm != "" {
				boundMCP[norm] = struct{}{}
			}
		}
	}
	srvs, err := devStudioSvc.ListMCPServers(ctx, devstudio.ListMCPServersFilter{
		OrgID:       req.OrgID,
		SpaceID:     req.SpaceID,
		EnabledOnly: true,
		Limit:       20,
	})
	if err != nil || len(srvs) == 0 {
		return nil
	}

	var defs []conversations.ToolDef
	hasDeferred := false
	for _, srv := range srvs {
		if srv.Transport != devstudio.MCPTransportStreamableHTTP {
			continue
		}
		_, explicitlyBound := boundMCP[strings.ToLower(strings.TrimSpace(srv.Slug))]
		if srv.Exposure != devstudio.MCPExposureEager && !explicitlyBound {
			hasDeferred = true
			continue
		}
		probeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		mcpTools, mErr := devStudioSvc.ListMCPServerTools(probeCtx, req.OrgID, srv.ID)
		cancel()
		if mErr != nil || len(mcpTools) == 0 {
			continue
		}
		for _, mt := range mcpTools {
			fullName := fmt.Sprintf("mcp__%s__%s", srv.Slug, mt.Name)
			desc := strings.TrimSpace(mt.Description)
			if desc == "" {
				desc = fmt.Sprintf("External MCP tool %s on %s", mt.Name, srv.Name)
			} else {
				desc = fmt.Sprintf("[MCP:%s] %s", srv.Name, desc)
			}
			params := json.RawMessage(`{"type":"object","properties":{}}`)
			if len(mt.InputSchema) > 0 {
				if encoded, err := json.Marshal(mt.InputSchema); err == nil && json.Valid(encoded) {
					params = encoded
				}
			}
			defs = append(defs, conversations.ToolDef{
				Name:        fullName,
				Description: desc,
				Parameters:  params,
			})
		}
	}
	if hasDeferred {
		defs = append(defs, conversations.ToolDef{
			Name:        "mcp_discover",
			Description: "列出当前空间/组织已注册的延迟加载（deferred）外部 MCP 服务器及其可用工具清单。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"server_slug":{"type":"string","description":"可选指定 MCP 服务器 slug"}},"required":[]}`),
		})
	}
	return defs
}

func (p *ExternalMCPProvider) Execute(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	var devStudioSvc *devstudio.Service
	if p.GetService != nil {
		devStudioSvc = p.GetService()
	}
	if devStudioSvc == nil {
		return conversations.ToolResult{IsError: true, Content: "dev-studio module not enabled"}, nil
	}
	if inv.ToolName == "mcp_discover" {
		return p.execDiscover(ctx, devStudioSvc, inv)
	}
	return p.execExternalTool(ctx, devStudioSvc, inv)
}

func (p *ExternalMCPProvider) execDiscover(ctx context.Context, devStudioSvc *devstudio.Service, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	var args struct {
		ServerSlug string `json:"server_slug"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	targetSlug := strings.ToLower(strings.TrimSpace(args.ServerSlug))

	srvs, err := devStudioSvc.ListMCPServers(ctx, devstudio.ListMCPServersFilter{
		OrgID:       inv.OrgID,
		SpaceID:     inv.SpaceID,
		EnabledOnly: true,
		Limit:       20,
	})
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	var sb strings.Builder
	found := 0
	for _, srv := range srvs {
		if targetSlug != "" && strings.ToLower(srv.Slug) != targetSlug {
			continue
		}
		found++
		fmt.Fprintf(&sb, "- **%s** (`%s`, transport=%s, exposure=%s)\n", srv.Name, srv.Slug, srv.Transport, srv.Exposure)
		if srv.Transport == devstudio.MCPTransportStreamableHTTP {
			pCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
			tools, tErr := devStudioSvc.ListMCPServerTools(pCtx, inv.OrgID, srv.ID)
			cancel()
			if tErr == nil && len(tools) > 0 {
				for _, t := range tools {
					fmt.Fprintf(&sb, "  - `mcp__%s__%s`: %s\n", srv.Slug, t.Name, ClipRunes(t.Description, 120))
				}
			}
		}
	}
	if found == 0 {
		return conversations.ToolResult{Content: "当前未发现匹配的已启用外部 MCP 服务器。"}, nil
	}
	return conversations.ToolResult{Content: strings.TrimSpace(sb.String())}, nil
}

func (p *ExternalMCPProvider) execExternalTool(ctx context.Context, devStudioSvc *devstudio.Service, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	parts := strings.SplitN(inv.ToolName, "__", 3)
	if len(parts) != 3 || parts[1] == "" || parts[2] == "" {
		return conversations.ToolResult{IsError: true, Content: fmt.Sprintf("invalid MCP tool name %q", inv.ToolName)}, nil
	}
	serverSlug, rawToolName := parts[1], parts[2]
	srvs, err := devStudioSvc.ListMCPServers(ctx, devstudio.ListMCPServersFilter{
		OrgID:       inv.OrgID,
		SpaceID:     inv.SpaceID,
		EnabledOnly: true,
		Limit:       50,
	})
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	var targetID string
	for _, srv := range srvs {
		if strings.EqualFold(srv.Slug, serverSlug) {
			targetID = srv.ID
			break
		}
	}
	if targetID == "" {
		return conversations.ToolResult{IsError: true, Content: fmt.Sprintf("enabled MCP server %q not found", serverSlug)}, nil
	}
	var argsMap map[string]any
	if len(inv.Arguments) > 0 {
		_ = json.Unmarshal(inv.Arguments, &argsMap)
	}
	res, err := devStudioSvc.CallMCPTool(ctx, inv.OrgID, targetID, rawToolName, argsMap)
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	return conversations.ToolResult{
		Content: res.Content,
		IsError: res.IsError,
		Data:    conversations.FormatJSON(res.RawResult),
	}, nil
}
