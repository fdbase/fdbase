package providers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	mcpPluginSlug       = "fdbase-mcp-builtin"
	mcpMaxTableLimit    = 100
	mcpDefaultListLimit = 25
	mcpDefaultOrgID     = "00000000-0000-0000-0000-000000000010"
)

// MCPCoreDeps supplies ONLY Layer 1 microkernel dependencies to the 3 core `fdbase_*` MCP tools
// (`fdbase_list_spaces`, `fdbase_read_resource`, `fdbase_get_approval`), keeping bare-kernel
// activation 100% free of Layer 3 module leakage.
type MCPCoreDeps struct {
	Auth      *auth.Service
	Store     storage.Store
	Approvals *approvals.Service
}

// MCPBuiltinDeps supplies core microkernel and optional Layer 3 services to built-in `fdbase_*` MCP tools.
type MCPBuiltinDeps struct {
	Auth           *auth.Service
	Store          storage.Store
	Gateway        *gateway.Store
	KBSearch       *kb.SearchService
	Tables         *tables.Store
	Approvals      *approvals.Service
	RunnerRegistry *conversations.RunnerRegistry
}

// MCPBuiltinSpecs returns the canonical ToolSpec definitions for all 8 built-in `fdbase_*` MCP tools.
func MCPBuiltinSpecs() []extsdk.ToolSpec {
	return []extsdk.ToolSpec{
		{
			Name:        "fdbase_list_spaces",
			Description: "List spaces the caller is authorized to read.",
			PluginSlug:  mcpPluginSlug,
			RiskLevel:   extsdk.RiskL0,
			ReadOnly:    true,
			InputSchema: map[string]any{
				"type":       "object",
				"properties": map[string]any{},
			},
		},
		{
			Name:        "fdbase_search",
			Description: "Permission-first search across authorized FDBase spaces and indexed knowledge chunks.",
			PluginSlug:  mcpPluginSlug,
			RiskLevel:   extsdk.RiskL0,
			ReadOnly:    true,
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"query"},
				"properties": map[string]any{
					"query": map[string]any{"type": "string", "description": "Search query string"},
					"space": map[string]any{"type": "string", "description": "Optional space slug filter"},
					"limit": map[string]any{"type": "integer", "description": "Maximum results (default 10, max 50)"},
				},
			},
		},
		{
			Name:        "fdbase_list_tables",
			Description: "List multi-dimensional tables inside an authorized space.",
			PluginSlug:  mcpPluginSlug,
			RiskLevel:   extsdk.RiskL0,
			ReadOnly:    true,
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"space": map[string]any{"type": "string", "description": "Optional space slug"},
				},
			},
		},
		{
			Name:        "fdbase_query_table",
			Description: "Query table records under caller RBAC. Columns marked sensitive=true are physically omitted when the caller lacks sensitive access, and filtering on sensitive columns is rejected.",
			PluginSlug:  mcpPluginSlug,
			RiskLevel:   extsdk.RiskL0,
			ReadOnly:    true,
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"table_id"},
				"properties": map[string]any{
					"table_id": map[string]any{"type": "string", "description": "Table UUID"},
					"filter":   map[string]any{"type": "object", "description": "Optional exact-match field filter map"},
					"limit":    map[string]any{"type": "integer", "description": "Maximum records (default 25, max 100)"},
					"cursor":   map[string]any{"type": "string", "description": "Optional pagination cursor"},
				},
			},
		},
		{
			Name:        "fdbase_propose_table_upsert",
			Description: "Stage table row upserts for human-in-the-loop approval instead of mutating live records. Immediately returns status=pending_approval, approval_id, and action=suspend_turn so the agent can release compute resources.",
			PluginSlug:  mcpPluginSlug,
			RiskLevel:   extsdk.RiskL2,
			ReadOnly:    false,
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"table_id", "rows"},
				"properties": map[string]any{
					"table_id": map[string]any{"type": "string", "description": "Target table UUID"},
					"summary":  map[string]any{"type": "string", "description": "Human-readable change summary"},
					"rows":     map[string]any{"type": "array", "items": map[string]any{"type": "object"}, "description": "Staged upsert row operations"},
				},
			},
		},
		{
			Name:        "fdbase_read_resource",
			Description: "Parse and resolve a canonical fdb:// resource URI under caller permissions.",
			PluginSlug:  mcpPluginSlug,
			RiskLevel:   extsdk.RiskL0,
			ReadOnly:    true,
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"uri"},
				"properties": map[string]any{
					"uri": map[string]any{"type": "string", "description": "Canonical fdb:// URI"},
				},
			},
		},
		{
			Name:        "fdbase_get_approval",
			Description: "Check the current status and decision of a HITL approval request.",
			PluginSlug:  mcpPluginSlug,
			RiskLevel:   extsdk.RiskL0,
			ReadOnly:    true,
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"approval_id"},
				"properties": map[string]any{
					"approval_id": map[string]any{"type": "string", "description": "Approval request UUID"},
				},
			},
		},
		{
			Name:        "fdbase_list_runtimes",
			Description: "List available execution runtimes and space local_only eligibility.",
			PluginSlug:  mcpPluginSlug,
			RiskLevel:   extsdk.RiskL0,
			ReadOnly:    true,
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"space": map[string]any{"type": "string", "description": "Optional space slug"},
				},
			},
		},
	}
}

// RegisterMCPCoreTools registers ONLY the 3 Layer 1 core `fdbase_*` MCP tools directly into reg
// (idempotently skipping any tool name already registered).
func RegisterMCPCoreTools(reg *extruntime.ToolRegistry, deps MCPCoreDeps) {
	if reg == nil {
		return
	}
	full := MCPBuiltinDeps{
		Auth:      deps.Auth,
		Store:     deps.Store,
		Approvals: deps.Approvals,
	}
	registerMCPToolSubset(reg, full, map[string]bool{
		"fdbase_list_spaces":   true,
		"fdbase_read_resource": true,
		"fdbase_get_approval":  true,
	})
}

// RegisterMCPCoreToolsInScope binds ONLY the 3 Layer 1 core `fdbase_*` MCP tools
// (`fdbase_list_spaces`, `fdbase_read_resource`, `fdbase_get_approval`) to Cordis Scope s.
func RegisterMCPCoreToolsInScope(s *extruntime.Scope, deps MCPCoreDeps) {
	if s == nil {
		return
	}
	full := MCPBuiltinDeps{
		Auth:      deps.Auth,
		Store:     deps.Store,
		Approvals: deps.Approvals,
	}
	registerMCPToolSubsetInScope(s, full, map[string]bool{
		"fdbase_list_spaces":   true,
		"fdbase_read_resource": true,
		"fdbase_get_approval":  true,
	})
}

// RegisterMCPKBToolsInScope binds the Layer 3 KB search MCP tool (`fdbase_search`) to the kb plugin Scope.
func RegisterMCPKBToolsInScope(s *extruntime.Scope, deps MCPBuiltinDeps) {
	registerMCPToolSubsetInScope(s, deps, map[string]bool{
		"fdbase_search": true,
	})
}

// RegisterMCPTablesToolsInScope binds the 3 Layer 3 Tables MCP tools to the tables plugin Scope.
func RegisterMCPTablesToolsInScope(s *extruntime.Scope, deps MCPBuiltinDeps) {
	registerMCPToolSubsetInScope(s, deps, map[string]bool{
		"fdbase_list_tables":          true,
		"fdbase_query_table":          true,
		"fdbase_propose_table_upsert": true,
	})
}

// RegisterMCPRuntimeToolsInScope binds the Layer 3 runtime listing MCP tool (`fdbase_list_runtimes`)
// to the conversations plugin Scope.
func RegisterMCPRuntimeToolsInScope(s *extruntime.Scope, deps MCPBuiltinDeps) {
	registerMCPToolSubsetInScope(s, deps, map[string]bool{
		"fdbase_list_runtimes": true,
	})
}

func registerMCPToolSubset(reg *extruntime.ToolRegistry, deps MCPBuiltinDeps, allow map[string]bool) {
	if reg == nil {
		return
	}
	handlers := buildMCPBuiltinHandlers(deps)
	for _, spec := range MCPBuiltinSpecs() {
		if allow != nil && !allow[spec.Name] {
			continue
		}
		if _, exists := reg.Lookup(spec.Name); exists {
			continue
		}
		if fn, ok := handlers[spec.Name]; ok {
			_, _ = reg.Register(spec.PluginSlug, spec, fn)
		}
	}
}

func registerMCPToolSubsetInScope(s *extruntime.Scope, deps MCPBuiltinDeps, allow map[string]bool) {
	if s == nil {
		return
	}
	handlers := buildMCPBuiltinHandlers(deps)
	for _, spec := range MCPBuiltinSpecs() {
		if allow != nil && !allow[spec.Name] {
			continue
		}
		if fn, ok := handlers[spec.Name]; ok {
			s.RegisterTool(spec, fn)
		}
	}
}

// RegisterMCPBuiltinTools registers the 8 built-in `fdbase_*` MCP tools directly into reg
// (idempotently skipping any tool name already registered).
func RegisterMCPBuiltinTools(reg *extruntime.ToolRegistry, deps MCPBuiltinDeps) {
	registerMCPToolSubset(reg, deps, nil)
}

// RegisterMCPBuiltinToolsInScope binds the 8 built-in `fdbase_*` MCP tools to Cordis Scope s.
func RegisterMCPBuiltinToolsInScope(s *extruntime.Scope, deps MCPBuiltinDeps) {
	registerMCPToolSubsetInScope(s, deps, nil)
}

func buildMCPBuiltinHandlers(deps MCPBuiltinDeps) map[string]extsdk.ToolHandler {
	return map[string]extsdk.ToolHandler{
		"fdbase_list_spaces":          deps.handleListSpaces,
		"fdbase_search":               deps.handleSearch,
		"fdbase_list_tables":          deps.handleListTables,
		"fdbase_query_table":          deps.handleQueryTable,
		"fdbase_propose_table_upsert": deps.handleProposeTableUpsert,
		"fdbase_read_resource":        deps.handleReadResource,
		"fdbase_get_approval":         deps.handleGetApproval,
		"fdbase_list_runtimes":        deps.handleListRuntimes,
	}
}

func (d MCPBuiltinDeps) handleListSpaces(ctx context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	spaces, err := listAccessibleSpacesMCP(ctx, d.Auth, d.Store, auth.PermRead)
	if err != nil {
		return mcpToolErr(err), nil
	}
	return mcpToolJSON(map[string]any{"items": spaces}), nil
}

func (d MCPBuiltinDeps) handleSearch(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	var args struct {
		Query string `json:"query"`
		Space string `json:"space"`
		Limit int    `json:"limit"`
	}
	if err := decodeJSONArgs(req.Arguments, &args); err != nil {
		return mcpToolErr(err), nil
	}
	args.Query = strings.TrimSpace(args.Query)
	if args.Query == "" {
		return mcpToolErr(errors.New("query is required")), nil
	}
	limit := args.Limit
	if limit <= 0 {
		limit = 10
	}
	if limit > 50 {
		limit = 50
	}
	if d.KBSearch == nil {
		return mcpToolJSON(map[string]any{"items": []any{}, "note": "kb search unavailable"}), nil
	}
	var allowedIDs []string
	if slug := strings.TrimSpace(args.Space); slug != "" {
		if d.Store == nil {
			return mcpToolErr(errors.New("space store unavailable")), nil
		}
		sp, err := d.Store.GetSpaceBySlug(ctx, currentOrgIDMCP(ctx), slug)
		if err != nil {
			return mcpToolErr(err), nil
		}
		if err := checkSpacePermMCP(ctx, d.Auth, sp.ID, auth.PermRead); err != nil {
			return mcpToolErr(err), nil
		}
		allowedIDs = []string{sp.ID}
	} else {
		spList, err := listAccessibleSpacesMCP(ctx, d.Auth, d.Store, auth.PermRead)
		if err != nil {
			return mcpToolErr(err), nil
		}
		for _, sp := range spList {
			allowedIDs = append(allowedIDs, sp.ID)
		}
	}
	if len(allowedIDs) == 0 {
		return mcpToolJSON(map[string]any{"items": []any{}}), nil
	}
	res, err := d.KBSearch.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: allowedIDs,
		Query:           args.Query,
		TopK:            limit,
	})
	if err != nil {
		return mcpToolErr(err), nil
	}
	return mcpToolJSON(res), nil
}

func (d MCPBuiltinDeps) handleListTables(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	var args struct {
		Space string `json:"space"`
	}
	if err := decodeJSONArgs(req.Arguments, &args); err != nil {
		return mcpToolErr(err), nil
	}
	if d.Tables == nil {
		return mcpToolErr(errors.New("tables service unavailable")), nil
	}
	spaceID := ""
	if slug := strings.TrimSpace(args.Space); slug != "" {
		if d.Store == nil {
			return mcpToolErr(errors.New("space store unavailable")), nil
		}
		sp, err := d.Store.GetSpaceBySlug(ctx, currentOrgIDMCP(ctx), slug)
		if err != nil {
			return mcpToolErr(err), nil
		}
		if err := checkSpacePermMCP(ctx, d.Auth, sp.ID, auth.PermRead); err != nil {
			return mcpToolErr(err), nil
		}
		spaceID = sp.ID
	}
	items, err := d.Tables.ListTables(ctx, tables.ListTablesFilter{SpaceID: spaceID})
	if err != nil {
		return mcpToolErr(err), nil
	}
	if spaceID == "" {
		filtered := make([]tables.Table, 0, len(items))
		for _, tbl := range items {
			if checkSpacePermMCP(ctx, d.Auth, tbl.SpaceID, auth.PermRead) == nil {
				filtered = append(filtered, tbl)
			}
		}
		items = filtered
	}
	return mcpToolJSON(map[string]any{"items": items}), nil
}

func (d MCPBuiltinDeps) handleQueryTable(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	var args struct {
		TableID string         `json:"table_id"`
		Filter  map[string]any `json:"filter"`
		Limit   int            `json:"limit"`
		Cursor  string         `json:"cursor"`
	}
	if err := decodeJSONArgs(req.Arguments, &args); err != nil {
		return mcpToolErr(err), nil
	}
	args.TableID = strings.TrimSpace(args.TableID)
	if args.TableID == "" {
		return mcpToolErr(errors.New("table_id is required")), nil
	}
	if d.Tables == nil {
		return mcpToolErr(errors.New("tables service unavailable")), nil
	}
	tws, err := d.Tables.GetTableWithSchema(ctx, args.TableID)
	if err != nil {
		return mcpToolErr(err), nil
	}
	if err := checkSpacePermMCP(ctx, d.Auth, tws.Table.SpaceID, auth.PermRead); err != nil {
		return mcpToolErr(err), nil
	}
	limit := args.Limit
	if limit <= 0 {
		limit = mcpDefaultListLimit
	}
	if limit > mcpMaxTableLimit {
		limit = mcpMaxTableLimit
	}
	var filters []tables.QueryFilter
	for k, v := range args.Filter {
		filters = append(filters, tables.QueryFilter{Field: k, Op: "eq", Value: v})
	}
	canSensitive := canViewSensitiveMCP(ctx, d.Auth)
	res, err := d.Tables.QueryRecords(ctx, args.TableID, tables.QueryRecordsInput{
		Filters:          filters,
		Limit:            limit,
		Cursor:           strings.TrimSpace(args.Cursor),
		CanViewSensitive: canSensitive,
	})
	if err != nil {
		return mcpToolErr(err), nil
	}
	stripped := tables.StripSensitive(tws.Fields, res.Items, canSensitive)
	if stripped == nil {
		stripped = []tables.Record{}
	}
	return mcpToolJSON(map[string]any{
		"table_id":    tws.Table.ID,
		"table_name":  tws.Table.Name,
		"space_id":    tws.Table.SpaceID,
		"records":     stripped,
		"next_cursor": res.NextCursor,
		"total":       res.Total,
	}), nil
}

func (d MCPBuiltinDeps) handleProposeTableUpsert(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	var args struct {
		TableID string                 `json:"table_id"`
		Summary string                 `json:"summary"`
		Rows    []tables.BatchRowInput `json:"rows"`
	}
	if err := decodeJSONArgs(req.Arguments, &args); err != nil {
		return mcpToolErr(err), nil
	}
	args.TableID = strings.TrimSpace(args.TableID)
	if args.TableID == "" {
		return mcpToolErr(errors.New("table_id is required")), nil
	}
	if len(args.Rows) == 0 {
		return mcpToolErr(errors.New("rows must contain at least one entry")), nil
	}
	if d.Tables == nil || d.Approvals == nil {
		return mcpToolErr(errors.New("tables and approvals services are required")), nil
	}
	tws, err := d.Tables.GetTableWithSchema(ctx, args.TableID)
	if err != nil {
		return mcpToolErr(err), nil
	}
	if err := checkSpacePermMCP(ctx, d.Auth, tws.Table.SpaceID, auth.PermWrite); err != nil {
		return mcpToolErr(err), nil
	}
	summaryText := strings.TrimSpace(args.Summary)
	if summaryText == "" {
		summaryText = fmt.Sprintf("MCP staged upsert of %d row(s) into table %s", len(args.Rows), tws.Table.Name)
	}
	prop, err := d.Tables.ProposeUpsertBatch(ctx, tws.Table.ID, currentTableActorMCP(ctx), args.Rows)
	if err != nil {
		return mcpToolErr(err), nil
	}
	proposalID := prop.ProposalID
	if proposalID == "" {
		proposalID = uuid.NewString()
		prop.ProposalID = proposalID
	}
	if d.Tables.Pool() != nil {
		_ = d.Tables.SaveStagedBatch(ctx, tables.StagedBatchRecord{
			ID:          proposalID,
			TableID:     tws.Table.ID,
			SpaceID:     tws.Table.SpaceID,
			SummaryText: summaryText,
			ExtractMode: "mcp",
			Rows:        args.Rows,
			Proposal:    prop,
			CreatedBy:   currentUserIDMCP(ctx),
			CreatedAt:   time.Now().UTC(),
			ExpiresAt:   time.Now().UTC().Add(24 * time.Hour),
		})
	}
	payloadRaw, _ := json.Marshal(map[string]any{
		"source":      "mcp",
		"proposal_id": proposalID,
		"table_id":    tws.Table.ID,
		"table_name":  tws.Table.Name,
		"rows":        args.Rows,
	})
	summaryRaw, _ := json.Marshal(map[string]any{
		"action":    "table_upsert",
		"summary":   summaryText,
		"table_id":  tws.Table.ID,
		"row_count": len(args.Rows),
	})
	created, err := d.Approvals.Create(ctx, approvals.CreateInput{
		OrgID:          currentOrgIDMCP(ctx),
		SpaceID:        tws.Table.SpaceID,
		Kind:           approvals.KindExtractImport,
		ContextSummary: summaryRaw,
		Payload:        payloadRaw,
		RequestedBy:    currentUserIDMCP(ctx),
	})
	if err != nil {
		return mcpToolErr(err), nil
	}
	out := mcpToolJSON(map[string]any{
		"status":      "pending_approval",
		"approval_id": created.ID,
		"proposal_id": proposalID,
		"action":      "suspend_turn",
		"table_id":    tws.Table.ID,
		"row_count":   len(args.Rows),
		"message":     "Staged for human approval; suspend turn to release compute resources (0 MB held).",
	})
	out.NeedsHITL = true
	out.ApprovalID = created.ID
	return out, nil
}

func (d MCPBuiltinDeps) handleReadResource(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	var args struct {
		URI string `json:"uri"`
	}
	if err := decodeJSONArgs(req.Arguments, &args); err != nil {
		return mcpToolErr(err), nil
	}
	parsed, err := extsdk.ParseURI(strings.TrimSpace(args.URI))
	if err != nil {
		return mcpToolErr(err), nil
	}
	if d.Store == nil {
		return mcpToolErr(errors.New("space store unavailable")), nil
	}
	sp, err := d.Store.GetSpaceBySlug(ctx, currentOrgIDMCP(ctx), parsed.Space)
	if err != nil {
		return mcpToolErr(err), nil
	}
	if err := checkSpacePermMCP(ctx, d.Auth, sp.ID, auth.PermRead); err != nil {
		return mcpToolErr(err), nil
	}
	return mcpToolJSON(map[string]any{
		"uri":      parsed.String(),
		"parsed":   parsed,
		"space_id": sp.ID,
		"space":    sp.Slug,
	}), nil
}

func (d MCPBuiltinDeps) handleGetApproval(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	var args struct {
		ApprovalID string `json:"approval_id"`
	}
	if err := decodeJSONArgs(req.Arguments, &args); err != nil {
		return mcpToolErr(err), nil
	}
	args.ApprovalID = strings.TrimSpace(args.ApprovalID)
	if args.ApprovalID == "" {
		return mcpToolErr(errors.New("approval_id is required")), nil
	}
	if d.Approvals == nil {
		return mcpToolErr(errors.New("approvals service unavailable")), nil
	}
	apv, err := d.Approvals.Get(ctx, args.ApprovalID)
	if err != nil {
		return mcpToolErr(err), nil
	}
	if apv.SpaceID != "" {
		if err := checkSpacePermMCP(ctx, d.Auth, apv.SpaceID, auth.PermRead); err != nil {
			return mcpToolErr(err), nil
		}
	}
	return mcpToolJSON(apv), nil
}

func (d MCPBuiltinDeps) handleListRuntimes(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	var args struct {
		Space string `json:"space"`
	}
	if err := decodeJSONArgs(req.Arguments, &args); err != nil {
		return mcpToolErr(err), nil
	}
	modelPolicy := conversations.SpaceModelPolicyAny
	if slug := strings.TrimSpace(args.Space); slug != "" {
		if d.Store == nil {
			return mcpToolErr(errors.New("space store unavailable")), nil
		}
		sp, err := d.Store.GetSpaceBySlug(ctx, currentOrgIDMCP(ctx), slug)
		if err != nil {
			return mcpToolErr(err), nil
		}
		if err := checkSpacePermMCP(ctx, d.Auth, sp.ID, auth.PermRead); err != nil {
			return mcpToolErr(err), nil
		}
		modelPolicy = d.resolveSpaceModelPolicy(ctx, sp.ID)
	}
	var runtimes []conversations.RuntimeInfo
	if d.RunnerRegistry != nil {
		runtimes = d.RunnerRegistry.ListRuntimes(ctx, modelPolicy)
	} else {
		runtimes = []conversations.RuntimeInfo{}
	}
	return mcpToolJSON(map[string]any{
		"model_policy": modelPolicy,
		"items":        runtimes,
	}), nil
}

func (d MCPBuiltinDeps) resolveSpaceModelPolicy(ctx context.Context, spaceID string) string {
	spaceID = strings.TrimSpace(spaceID)
	if spaceID == "" {
		return conversations.SpaceModelPolicyAny
	}
	if d.Gateway != nil {
		if p, ok := auth.PrincipalFromContext(ctx); ok && strings.TrimSpace(p.Org.ID) != "" {
			if policy, err := d.Gateway.SpaceModelPolicy(ctx, p.Org.ID, spaceID); err == nil && strings.TrimSpace(policy) != "" {
				return strings.TrimSpace(policy)
			}
		}
	}
	if ext, ok := d.Store.(storage.ExtendedStore); ok {
		if policy, err := ext.GetSpaceModelPolicy(ctx, spaceID); err == nil && strings.TrimSpace(policy) != "" {
			return strings.TrimSpace(policy)
		}
	}
	return conversations.SpaceModelPolicyAny
}

func decodeJSONArgs(raw json.RawMessage, dst any) error {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	return json.Unmarshal([]byte(trimmed), dst)
}

func mcpToolJSON(v any) *extsdk.ToolResult {
	encoded, err := json.Marshal(v)
	if err != nil {
		return mcpToolErr(err)
	}
	return &extsdk.ToolResult{
		Content: string(encoded),
		Data:    encoded,
	}
}

func mcpToolErr(err error) *extsdk.ToolResult {
	msg := "unknown error"
	if err != nil {
		msg = err.Error()
	}
	return &extsdk.ToolResult{
		Content: msg,
		IsError: true,
	}
}

func currentOrgIDMCP(ctx context.Context) string {
	if p, ok := auth.PrincipalFromContext(ctx); ok && strings.TrimSpace(p.Org.ID) != "" {
		return p.Org.ID
	}
	return mcpDefaultOrgID
}

func currentUserIDMCP(ctx context.Context) string {
	if p, ok := auth.PrincipalFromContext(ctx); ok && strings.TrimSpace(p.User.ID) != "" {
		return p.User.ID
	}
	return ""
}

func canViewSensitiveMCP(ctx context.Context, authSvc *auth.Service) bool {
	if authSvc == nil {
		return true
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return false
	}
	return p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin
}

func currentTableActorMCP(ctx context.Context) tables.Actor {
	if p, ok := auth.PrincipalFromContext(ctx); ok {
		return tables.Actor{Type: tables.ActorUser, ID: p.User.ID}
	}
	return tables.Actor{Type: tables.ActorUser, ID: "local-dev"}
}

func checkSpacePermMCP(ctx context.Context, authSvc *auth.Service, spaceID, requiredPerm string) error {
	if authSvc == nil {
		return nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return auth.ErrUnauthorized
	}
	allowed, err := authSvc.CanAccessSpace(ctx, p.User, spaceID, requiredPerm)
	if err != nil {
		return err
	}
	if !allowed {
		return auth.ErrForbidden
	}
	return nil
}

func listAccessibleSpacesMCP(ctx context.Context, authSvc *auth.Service, store storage.Store, requiredPerm string) ([]storage.Space, error) {
	if authSvc == nil {
		if store == nil {
			return []storage.Space{}, nil
		}
		return store.ListSpaces(ctx)
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return nil, auth.ErrUnauthorized
	}
	if p.User.Status != auth.StatusActive {
		return []storage.Space{}, nil
	}
	requiredPerm = strings.ToLower(strings.TrimSpace(requiredPerm))
	requiredRank := auth.PermissionRank(requiredPerm)
	if requiredRank == 0 {
		requiredPerm = auth.PermRead
		requiredRank = auth.PermissionRank(auth.PermRead)
	}
	if ext, ok := store.(storage.ExtendedStore); ok {
		isAdmin := p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin
		return ext.ListAccessibleSpaces(ctx, p.Org.ID, p.User.ID, p.User.DepartmentID, isAdmin, requiredRank)
	}
	if store == nil {
		return []storage.Space{}, nil
	}
	spList, err := store.ListSpaces(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]storage.Space, 0, len(spList))
	for _, sp := range spList {
		if checkSpacePermMCP(ctx, authSvc, sp.ID, requiredPerm) == nil {
			out = append(out, sp)
		}
	}
	return out, nil
}
