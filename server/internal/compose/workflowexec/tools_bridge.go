package workflowexec

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/fdbase/fdbase/server/internal/compose"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// NodePortSpec describes a connectable output port handle on a Workflow v2 node.
type NodePortSpec struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Kind  string `json:"kind,omitempty"` // default | branch | error | loop
}

// NodeCatalogItem represents a unified 5-in-1 node/tool entry rendered by the Workflow v2 canvas palette.
type NodeCatalogItem struct {
	ID               string          `json:"id"`
	Type             string          `json:"type"`
	NodeType         string          `json:"node_type"`
	ToolName         string          `json:"tool_name,omitempty"`
	Name             string          `json:"name"`
	NameZH           string          `json:"name_zh,omitempty"`
	Description      string          `json:"description"`
	Category         string          `json:"category"`  // trigger | control | ai | data | approval | ontology | mcp | plugin | tool
	Ecosystem        string          `json:"ecosystem"` // native | ontology | mcp | dify | activepieces | n8n_community | plugin
	Class            string          `json:"class,omitempty"`
	PluginSlug       string          `json:"plugin_slug,omitempty"`
	Icon             string          `json:"icon,omitempty"`
	InputSchema      json.RawMessage `json:"input_schema,omitempty"`
	DefaultConfig    json.RawMessage `json:"default_config,omitempty"`
	SourceHandles    []string        `json:"source_handles,omitempty"`
	Outputs          []NodePortSpec  `json:"outputs,omitempty"`
	RequiresCredKind string          `json:"requires_credential_kind,omitempty"`
	ReadOnly         bool            `json:"read_only,omitempty"`
	RiskLevel        string          `json:"risk_level,omitempty"`
}

// CatalogQuery scopes a UnifiedNodeCatalog request to an organization/space and optional caller principal.
type CatalogQuery struct {
	OrgID     string
	SpaceID   string
	SpaceSlug string
}

// CompositeToolRegistry unifies extruntime.ToolRegistry (built-in / Ontology / ext-wire v2 plugins)
// and compose.CompositeToolRegistry (module ToolProviders including devstudio_mcp external MCP servers)
// for Workflow v2 canvas discovery (ListUnifiedNodeCatalog) and Space-ACL-guarded execution (InvokeTool).
type CompositeToolRegistry struct {
	Composite *compose.CompositeToolRegistry
	Runtime   *extruntime.ToolRegistry
	Auth      *auth.Service
	Store     storage.Store
}

// NewCompositeToolRegistry constructs a unified workflow tool bridge.
func NewCompositeToolRegistry(
	comp *compose.CompositeToolRegistry,
	rt *extruntime.ToolRegistry,
	authSvc *auth.Service,
	store storage.Store,
) *CompositeToolRegistry {
	if rt == nil && comp != nil {
		rt = comp.RuntimeTools()
	}
	return &CompositeToolRegistry{
		Composite: comp,
		Runtime:   rt,
		Auth:      authSvc,
		Store:     store,
	}
}

func (r *CompositeToolRegistry) runtimeRegistry() *extruntime.ToolRegistry {
	if r == nil {
		return nil
	}
	if r.Runtime != nil {
		return r.Runtime
	}
	if r.Composite != nil {
		return r.Composite.RuntimeTools()
	}
	return nil
}

// ListUnifiedNodeCatalog returns the 5-in-1 Workflow v2 node & tool catalog:
// 1) Built-in Workflow v2 nodes (triggers, control flow, AI, data, approvals)
// 2) Ontology Semantic & Kinetic tools (ontology_*, action_*)
// 3) Built-in & External MCP tools (mcp__*, devstudio_mcp)
// 4) ext/wire v2 Tier C/D ecosystem plugin tools (dify__*, ap__*, n8n__*, custom plugins)
// 5) First-party module tools registered via compose.CompositeToolRegistry
func (r *CompositeToolRegistry) ListUnifiedNodeCatalog(ctx context.Context, q CatalogQuery) ([]NodeCatalogItem, error) {
	if r != nil && r.Auth != nil && strings.TrimSpace(q.SpaceID) != "" {
		if p, ok := auth.PrincipalFromContext(ctx); ok {
			if strings.TrimSpace(q.OrgID) != "" && p.Org.ID != q.OrgID {
				return nil, fmt.Errorf("workflows node catalog: %w: cross-org access denied", ErrScopeForbidden)
			}
			allowed, err := r.Auth.CanAccessSpace(ctx, p.User, q.SpaceID, auth.PermRead)
			if err != nil {
				return nil, err
			}
			if !allowed {
				return nil, auth.ErrForbidden
			}
		}
	}

	items := BuiltinWorkflowNodeCatalog()
	if r == nil {
		return items, nil
	}

	seenTools := make(map[string]struct{}, 32)
	dynamicItems := make([]NodeCatalogItem, 0, 32)

	// 1. Collect tools from Cordis ext/runtime.ToolRegistry (Ontology, ext/wire v2 plugins, built-in runtime tools).
	if rt := r.runtimeRegistry(); rt != nil {
		var specs []extsdk.ToolSpec
		if p, ok := auth.PrincipalFromContext(ctx); ok {
			specs = rt.ListVisible(ctx, extsdkPrincipalFromAuth(p))
		} else {
			specs = rt.ListVisible(ctx, extsdk.Principal{OrgID: strings.TrimSpace(q.OrgID)})
		}
		for _, sp := range specs {
			name := strings.TrimSpace(sp.Name)
			if name == "" {
				continue
			}
			if _, dup := seenTools[name]; dup {
				continue
			}
			seenTools[name] = struct{}{}
			dynamicItems = append(dynamicItems, toolSpecToCatalogItem(sp))
		}
	}

	// 2. Collect dynamic / org-scoped tools from compose.CompositeToolRegistry (including devstudio_mcp).
	if r.Composite != nil {
		runReq := contracts.RunRequest{
			OrgID:   strings.TrimSpace(q.OrgID),
			SpaceID: strings.TrimSpace(q.SpaceID),
		}
		if runReq.OrgID == "" {
			if p, ok := auth.PrincipalFromContext(ctx); ok {
				runReq.OrgID = p.Org.ID
			}
		}
		for _, def := range r.Composite.ListTools(ctx, runReq) {
			name := strings.TrimSpace(def.Name)
			if name == "" {
				continue
			}
			if _, dup := seenTools[name]; dup {
				continue
			}
			seenTools[name] = struct{}{}
			dynamicItems = append(dynamicItems, toolDefToCatalogItem(def))
		}
	}

	sort.Slice(dynamicItems, func(i, j int) bool {
		if dynamicItems[i].Ecosystem != dynamicItems[j].Ecosystem {
			return dynamicItems[i].Ecosystem < dynamicItems[j].Ecosystem
		}
		return dynamicItems[i].ToolName < dynamicItems[j].ToolName
	})

	items = append(items, dynamicItems...)
	return items, nil
}

// InvokeTool executes a named tool from either compose.CompositeToolRegistry or extruntime.ToolRegistry
// while strictly enforcing organization/space ACL boundaries and caller principal propagation.
func (r *CompositeToolRegistry) InvokeTool(ctx context.Context, sc workflows.StepContext, toolName string, rawArgs json.RawMessage) (json.RawMessage, error) {
	if r == nil || (r.Composite == nil && r.runtimeRegistry() == nil) {
		return nil, fmt.Errorf("workflows tool: tool registry unavailable")
	}

	name := strings.TrimSpace(toolName)
	if name == "" {
		return nil, fmt.Errorf("workflows tool: tool_name is required")
	}
	expectedOrg := strings.TrimSpace(sc.OrgID)
	if expectedOrg == "" {
		return nil, fmt.Errorf("workflows tool: %w: missing workflow org_id", ErrScopeForbidden)
	}

	// Normalize arguments JSON and enforce cross-space argument guard (anti-IDOR).
	args := rawArgs
	if len(strings.TrimSpace(string(args))) == 0 {
		args = json.RawMessage(`{}`)
	}
	if !json.Valid(args) {
		return nil, fmt.Errorf("workflows tool %q: invalid arguments JSON", name)
	}
	if err := validateToolArgsSpaceScope(sc, args); err != nil {
		return nil, fmt.Errorf("workflows tool %q: %w", name, err)
	}

	// Determine tool read-only metadata for Space ACL permission rank.
	requiredPerm := auth.PermWrite
	if rt := r.runtimeRegistry(); rt != nil {
		if spec, found := rt.Lookup(name); found && spec.ReadOnly {
			requiredPerm = auth.PermRead
		}
	}

	// Verify caller principal and Space ACL.
	callerUserID := "workflow:" + sc.WorkflowID
	callerRole := auth.RoleMember
	callerDeptID := ""
	var callerAttrs map[string]any

	if p, ok := auth.PrincipalFromContext(ctx); ok {
		if strings.TrimSpace(p.Org.ID) != "" && p.Org.ID != expectedOrg {
			return nil, fmt.Errorf("workflows tool %q: %w: caller org mismatch", name, ErrScopeForbidden)
		}
		if r.Auth != nil && strings.TrimSpace(sc.SpaceID) != "" && !sc.RunAsServicePrincipal {
			allowed, err := r.Auth.CanAccessSpace(ctx, p.User, sc.SpaceID, requiredPerm)
			if err != nil {
				return nil, fmt.Errorf("workflows tool %q: space permission check: %w", name, err)
			}
			if !allowed {
				return nil, fmt.Errorf("workflows tool %q: %w: caller lacks %s permission on space", name, auth.ErrForbidden, requiredPerm)
			}
		}
		callerUserID = p.User.ID
		callerRole = p.User.Role
		if p.User.DepartmentID != nil {
			callerDeptID = *p.User.DepartmentID
		}
		callerAttrs = p.CloneAttrs()
	} else if !sc.RunAsServicePrincipal && r.Auth != nil {
		return nil, fmt.Errorf("workflows tool %q: %w: caller principal required when run_as_service_principal is false", name, auth.ErrUnauthorized)
	}

	// Resolve space slug when only SpaceID is provided.
	spaceSlug := strings.TrimSpace(sc.SpaceSlug)
	if spaceSlug == "" && r.Store != nil && strings.TrimSpace(sc.SpaceID) != "" {
		if getter, ok := r.Store.(interface {
			GetSpaceByID(ctx context.Context, spaceID string) (storage.Space, error)
		}); ok {
			if sp, err := getter.GetSpaceByID(ctx, sc.SpaceID); err == nil && sp.OrgID == expectedOrg {
				spaceSlug = sp.Slug
			}
		}
	}

	// Propagate incremented workflow recursion depth so nested workflow-as-MCP-tool
	// invocations inherit the anti-storm depth ceiling (MaxDepth = 3).
	callCtx := WithWorkflowCallDepth(ctx, sc.Depth+1)

	// 1. Prefer compose.CompositeToolRegistry which routes static providers, Cordis runtime tools,
	//    and dynamic providers (including devstudio_mcp external MCP tools).
	if r.Composite != nil {
		inv := contracts.ToolInvocation{
			OrgID:     expectedOrg,
			SpaceID:   strings.TrimSpace(sc.SpaceID),
			SpaceSlug: spaceSlug,
			RunID:     sc.RunID,
			UserID:    callerUserID,
			UserRole:  callerRole,
			CallerIdentity: contracts.CallerIdentity{
				OrgID:        expectedOrg,
				UserID:       callerUserID,
				DepartmentID: callerDeptID,
				Role:         callerRole,
			},
			ToolName:  name,
			Arguments: args,
		}
		res, err := r.Composite.ExecuteTool(callCtx, inv)
		if err != nil {
			return nil, fmt.Errorf("workflows tool %q: %w", name, err)
		}
		if res.IsError {
			return nil, fmt.Errorf("workflows tool %q: %s", name, strings.TrimSpace(res.Content))
		}
		return marshalToolOutput(name, res.Content, res.Data)
	}

	// 2. Fallback direct dispatch to extruntime.ToolRegistry when Composite is nil.
	rt := r.runtimeRegistry()
	res, err := rt.Execute(callCtx, extsdk.ToolInvocation{
		ToolName:  name,
		Arguments: args,
		SpaceSlug: spaceSlug,
		Principal: extsdk.Principal{
			UserID: callerUserID,
			OrgID:  expectedOrg,
			Role:   callerRole,
			Attrs:  callerAttrs,
		},
	})
	if err != nil {
		if errors.Is(err, extruntime.ErrToolNotFound) {
			return nil, fmt.Errorf("workflows tool %q: not found", name)
		}
		return nil, fmt.Errorf("workflows tool %q: %w", name, err)
	}
	if res == nil {
		return marshalToolOutput(name, "", nil)
	}
	if res.IsError {
		return nil, fmt.Errorf("workflows tool %q: %s", name, strings.TrimSpace(res.Content))
	}
	return marshalToolOutput(name, res.Content, res.Data)
}

func marshalToolOutput(toolName, content string, data json.RawMessage) (json.RawMessage, error) {
	out := map[string]any{
		"tool_name": toolName,
		"content":   content,
		"is_error":  false,
		"mode":      "kernel",
	}
	if len(data) > 0 && json.Valid(data) {
		var parsed any
		if json.Unmarshal(data, &parsed) == nil {
			out["data"] = parsed
		}
	}
	return json.Marshal(out)
}

func validateToolArgsSpaceScope(sc workflows.StepContext, rawArgs json.RawMessage) error {
	var argMap map[string]any
	if err := json.Unmarshal(rawArgs, &argMap); err != nil || len(argMap) == 0 {
		return nil
	}
	if expectedSpaceID := strings.TrimSpace(sc.SpaceID); expectedSpaceID != "" {
		if v, ok := argMap["space_id"].(string); ok {
			if target := strings.TrimSpace(v); target != "" && target != expectedSpaceID {
				return fmt.Errorf("%w: tool argument space_id %q outside workflow space", ErrScopeForbidden, target)
			}
		}
	}
	if expectedSlug := strings.TrimSpace(sc.SpaceSlug); expectedSlug != "" {
		if v, ok := argMap["space_slug"].(string); ok {
			if target := strings.TrimSpace(v); target != "" && !strings.EqualFold(target, expectedSlug) {
				return fmt.Errorf("%w: tool argument space_slug %q outside workflow space", ErrScopeForbidden, target)
			}
		}
	}
	return nil
}

func extsdkPrincipalFromAuth(p auth.Principal) extsdk.Principal {
	return extsdk.Principal{
		UserID: p.User.ID,
		OrgID:  p.Org.ID,
		Role:   p.User.Role,
		Scopes: append([]string(nil), p.Scopes...),
		Attrs:  p.CloneAttrs(),
	}
}

func classifyToolNamespace(name, pluginSlug string) (ecosystem string, category string) {
	lowerName := strings.ToLower(strings.TrimSpace(name))
	lowerSlug := strings.ToLower(strings.TrimSpace(pluginSlug))
	switch {
	case strings.HasPrefix(lowerName, "ontology_") || strings.HasPrefix(lowerName, "action_") ||
		strings.Contains(lowerSlug, "ontology"):
		return "ontology", "ontology"
	case strings.HasPrefix(lowerName, "mcp__") || lowerName == "mcp_discover" ||
		strings.Contains(lowerSlug, "mcp"):
		return "mcp", "mcp"
	case strings.HasPrefix(lowerName, "dify__") || strings.HasPrefix(lowerSlug, "dify"):
		return "dify", "plugin"
	case strings.HasPrefix(lowerName, "ap__") || strings.Contains(lowerSlug, "activepieces"):
		return "activepieces", "plugin"
	case strings.HasPrefix(lowerName, "n8n__") || strings.Contains(lowerSlug, "n8n"):
		return "n8n_community", "plugin"
	case lowerSlug != "" && !strings.HasPrefix(lowerSlug, "builtin-") && lowerSlug != "core":
		return "plugin", "plugin"
	default:
		return "native", "tool"
	}
}

func toolSpecToCatalogItem(sp extsdk.ToolSpec) NodeCatalogItem {
	eco, cat := classifyToolNamespace(sp.Name, sp.PluginSlug)
	schema := json.RawMessage(`{"type":"object","properties":{}}`)
	if len(sp.InputSchema) > 0 {
		if raw, err := json.Marshal(sp.InputSchema); err == nil && json.Valid(raw) {
			schema = raw
		}
	}
	defCfg, _ := json.Marshal(map[string]any{
		"tool_name": sp.Name,
		"arguments": map[string]any{},
	})
	return NodeCatalogItem{
		ID:            "tool:" + sp.Name,
		Type:          workflows.NodeTypeTool,
		NodeType:      workflows.NodeTypeTool,
		ToolName:      sp.Name,
		Name:          sp.Name,
		Description:   sp.Description,
		Category:      cat,
		Ecosystem:     eco,
		Class:         string(workflows.NodeClassExecutable),
		PluginSlug:    sp.PluginSlug,
		Icon:          iconForEcosystem(eco),
		InputSchema:   schema,
		DefaultConfig: defCfg,
		SourceHandles: []string{"default"},
		Outputs:       defaultOutputs(),
		ReadOnly:      sp.ReadOnly,
		RiskLevel:     string(sp.RiskLevel),
	}
}

func toolDefToCatalogItem(def contracts.ToolDef) NodeCatalogItem {
	eco, cat := classifyToolNamespace(def.Name, "")
	schema := json.RawMessage(`{"type":"object","properties":{}}`)
	if len(def.Parameters) > 0 && json.Valid(def.Parameters) {
		schema = def.Parameters
	}
	defCfg, _ := json.Marshal(map[string]any{
		"tool_name": def.Name,
		"arguments": map[string]any{},
	})
	return NodeCatalogItem{
		ID:            "tool:" + def.Name,
		Type:          workflows.NodeTypeTool,
		NodeType:      workflows.NodeTypeTool,
		ToolName:      def.Name,
		Name:          def.Name,
		Description:   def.Description,
		Category:      cat,
		Ecosystem:     eco,
		Class:         string(workflows.NodeClassExecutable),
		Icon:          iconForEcosystem(eco),
		InputSchema:   schema,
		DefaultConfig: defCfg,
		SourceHandles: []string{"default"},
		Outputs:       defaultOutputs(),
	}
}

func iconForEcosystem(eco string) string {
	switch eco {
	case "ontology":
		return "network"
	case "mcp":
		return "plug"
	case "dify", "activepieces", "n8n_community", "plugin":
		return "blocks"
	default:
		return "wrench"
	}
}

func defaultOutputs() []NodePortSpec {
	return []NodePortSpec{
		{ID: "default", Label: "Next", Kind: "default"},
	}
}

// BuiltinWorkflowNodeCatalog returns the static catalogue of native Workflow v2 DAG nodes.
func BuiltinWorkflowNodeCatalog() []NodeCatalogItem {
	items := []NodeCatalogItem{
		{
			ID:          "trigger",
			NodeType:    workflows.NodeTypeTrigger,
			Name:        "Trigger",
			NameZH:      "触发器",
			Description: "Start workflow manually, on schedule, via domain event, or inbound webhook",
			Category:    "trigger",
			Ecosystem:   "native",
			Icon:        "zap",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"trigger_type":{"type":"string","enum":["manual","schedule","event","webhook"]}}}`),
			Outputs:     defaultOutputs(),
		},
		{
			ID:          "if_else",
			NodeType:    workflows.NodeTypeIfElse,
			Name:        "IF / ELSE Branch",
			NameZH:      "条件分支",
			Description: "Route execution down true or false branches using expressions or field rules",
			Category:    "control",
			Ecosystem:   "native",
			Icon:        "git-branch",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"expression":{"type":"string","description":"Boolean expr expression"},"field":{"type":"string"},"operator":{"type":"string"},"value":{}}}`),
			Outputs: []NodePortSpec{
				{ID: "true", Label: "True", Kind: "branch"},
				{ID: "false", Label: "False", Kind: "branch"},
			},
		},
		{
			ID:          "switch",
			NodeType:    workflows.NodeTypeSwitch,
			Name:        "Switch Router",
			NameZH:      "多路分流",
			Description: "Evaluate ordered cases and route to the first matching branch or default",
			Category:    "control",
			Ecosystem:   "native",
			Icon:        "split",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"cases":{"type":"array","items":{"type":"object","properties":{"id":{"type":"string"},"label":{"type":"string"},"expression":{"type":"string"}}}},"default_handle":{"type":"string","default":"default"}}}`),
			Outputs: []NodePortSpec{
				{ID: "case_1", Label: "Case 1", Kind: "branch"},
				{ID: "default", Label: "Default", Kind: "branch"},
			},
		},
		{
			ID:          "merge",
			NodeType:    workflows.NodeTypeMerge,
			Name:        "Merge / Join",
			NameZH:      "并行汇聚",
			Description: "Synchronize and combine outputs from parallel branches (all / any / n_of_m)",
			Category:    "control",
			Ecosystem:   "native",
			Icon:        "git-merge",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"join_mode":{"type":"string","enum":["all","any","n_of_m"],"default":"all"},"join_required":{"type":"integer"}}}`),
			Outputs:     defaultOutputs(),
		},
		{
			ID:          "iteration",
			NodeType:    workflows.NodeTypeIteration,
			Name:        "Iteration (For Each)",
			NameZH:      "批量迭代",
			Description: "Execute a sub-flow across every item in an array with isolated execution frames",
			Category:    "control",
			Ecosystem:   "native",
			Icon:        "repeat",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"items_expr":{"type":"string"},"max_concurrency":{"type":"integer","default":3,"minimum":1,"maximum":10},"error_mode":{"type":"string","enum":["terminate","continue","omit"],"default":"terminate"}}}`),
			Outputs: []NodePortSpec{
				{ID: "loop_body", Label: "Each Item", Kind: "loop"},
				{ID: "done", Label: "Completed", Kind: "default"},
			},
		},
		{
			ID:          "loop",
			NodeType:    workflows.NodeTypeLoop,
			Name:        "Loop (While)",
			NameZH:      "条件循环",
			Description: "Repeat a sub-flow until a break expression evaluates true or max iterations reached",
			Category:    "control",
			Ecosystem:   "native",
			Icon:        "refresh-cw",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"break_expr":{"type":"string"},"max_iterations":{"type":"integer","default":20,"minimum":1,"maximum":500}}}`),
			Outputs: []NodePortSpec{
				{ID: "loop_body", Label: "Body", Kind: "loop"},
				{ID: "done", Label: "Exit", Kind: "default"},
			},
		},
		{
			ID:          "wait_timer",
			NodeType:    workflows.NodeTypeWaitTimer,
			Name:        "Wait / Delay",
			NameZH:      "定时等待",
			Description: "Suspend run with 0-RAM persistence until a duration elapses or timestamp arrives",
			Category:    "control",
			Ecosystem:   "native",
			Icon:        "clock",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"delay_seconds":{"type":"integer","minimum":1},"until":{"type":"string","format":"date-time"}}}`),
			Outputs:     defaultOutputs(),
		},
		{
			ID:          "wait_webhook",
			NodeType:    workflows.NodeTypeWaitWebhook,
			Name:        "Wait for Webhook",
			NameZH:      "等待外部回调",
			Description: "Suspend run with 0-RAM persistence until an inbound resume webhook arrives",
			Category:    "control",
			Ecosystem:   "native",
			Icon:        "webhook",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"external_key":{"type":"string"}}}`),
			Outputs:     defaultOutputs(),
		},
		{
			ID:          "sub_workflow",
			NodeType:    workflows.NodeTypeSubWorkflow,
			Name:        "Sub-Workflow",
			NameZH:      "调用子流程",
			Description: "Invoke another space workflow with anti-storm recursion depth enforcement",
			Category:    "control",
			Ecosystem:   "native",
			Icon:        "workflow",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"workflow_id":{"type":"string"},"trigger_event":{"type":"object"}},"required":["workflow_id"]}`),
			Outputs:     defaultOutputs(),
		},
		{
			ID:          "approval_gate",
			NodeType:    workflows.StepTypeApprovalGate,
			Name:        "Approval Gate",
			NameZH:      "人工审批",
			Description: "Suspend workflow with 0-RAM persistence until an approver approves or rejects",
			Category:    "approval",
			Ecosystem:   "native",
			Icon:        "shield-check",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"title":{"type":"string"},"summary":{"type":"string"},"approvers":{"type":"array","items":{"type":"string"}}},"required":["title"]}`),
			Outputs: []NodePortSpec{
				{ID: "approved", Label: "Approved", Kind: "branch"},
				{ID: "rejected", Label: "Rejected", Kind: "branch"},
			},
		},
		{
			ID:          "llm_chat",
			NodeType:    workflows.NodeTypeLLMChat,
			Name:        "LLM Direct",
			NameZH:      "大模型直调",
			Description: "Invoke Model Gateway directly without creating a conversation session",
			Category:    "ai",
			Ecosystem:   "native",
			Icon:        "sparkles",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"model":{"type":"string","default":"default"},"system_prompt":{"type":"string"},"prompt":{"type":"string"},"temperature":{"type":"number","default":0.3},"max_tokens":{"type":"integer","default":2048}},"required":["prompt"]}`),
			Outputs:     defaultOutputs(),
		},
		{
			ID:          "llm_classify",
			NodeType:    workflows.NodeTypeLLMClassify,
			Name:        "Intent Classifier",
			NameZH:      "AI 意图分类",
			Description: "Classify input text into predefined categories and route to the matching branch handle",
			Category:    "ai",
			Ecosystem:   "native",
			Icon:        "tags",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"model":{"type":"string","default":"default"},"prompt":{"type":"string"},"system_prompt":{"type":"string"},"categories":{"type":"array","items":{"type":"object","properties":{"id":{"type":"string"},"label":{"type":"string"},"description":{"type":"string"}},"required":["id","label"]}}},"required":["prompt","categories"]}`),
			Outputs: []NodePortSpec{
				{ID: "default", Label: "Fallback", Kind: "branch"},
			},
		},
		{
			ID:          "llm_extract",
			NodeType:    workflows.NodeTypeLLMExtract,
			Name:        "Structured Extractor",
			NameZH:      "AI 结构化提取",
			Description: "Extract typed JSON fields from unstructured text using a JSON Schema",
			Category:    "ai",
			Ecosystem:   "native",
			Icon:        "braces",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"model":{"type":"string","default":"default"},"prompt":{"type":"string"},"system_prompt":{"type":"string"},"response_schema":{"type":"object"}},"required":["prompt"]}`),
			Outputs:     defaultOutputs(),
		},
		{
			ID:          "agent_prompt",
			NodeType:    workflows.StepTypeAgentPrompt,
			Name:        "AI Agent Step",
			NameZH:      "AI 员工执行",
			Description: "Delegate a multi-turn task to an AI Agent profile with full tool access",
			Category:    "ai",
			Ecosystem:   "native",
			Icon:        "bot",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"agent_profile_id":{"type":"string"},"model_alias":{"type":"string"},"prompt":{"type":"string"},"wait":{"type":"boolean","default":true},"timeout_seconds":{"type":"integer","default":45}},"required":["prompt"]}`),
			Outputs:     defaultOutputs(),
		},
		{
			ID:          "kb_search",
			NodeType:    workflows.StepTypeKBSearch,
			Name:        "Knowledge Search",
			NameZH:      "知识库检索",
			Description: "Hybrid FTS + vector search across authorized space knowledge bases",
			Category:    "ai",
			Ecosystem:   "native",
			Icon:        "book-open",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"query":{"type":"string"},"top_k":{"type":"integer","default":5,"minimum":1,"maximum":20}},"required":["query"]}`),
			Outputs:     defaultOutputs(),
			ReadOnly:    true,
		},
		{
			ID:               "http_request",
			NodeType:         workflows.NodeTypeHTTPRequest,
			Name:             "HTTP Request",
			NameZH:           "HTTP 请求",
			Description:      "SSRF-hardened HTTP client with auto JSON parsing and domain-scoped Vault credentials",
			Category:         "data",
			Ecosystem:        "native",
			Icon:             "globe",
			InputSchema:      json.RawMessage(`{"type":"object","properties":{"url":{"type":"string"},"method":{"type":"string","enum":["GET","POST","PUT","PATCH","DELETE"],"default":"GET"},"headers":{"type":"object"},"query_params":{"type":"object"},"body":{},"credential_id":{"type":"string"},"timeout_seconds":{"type":"integer","default":15}},"required":["url"]}`),
			Outputs:          defaultOutputs(),
			RequiresCredKind: "http_bearer",
		},
		{
			ID:          "code",
			NodeType:    workflows.NodeTypeCode,
			Name:        "JavaScript Code",
			NameZH:      "JS 代码沙盒",
			Description: "Run sandboxed JavaScript in a memory-bounded WebAssembly runtime",
			Category:    "data",
			Ecosystem:   "native",
			Icon:        "code",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"code":{"type":"string"},"timeout_ms":{"type":"integer","default":3000,"maximum":10000}},"required":["code"]}`),
			Outputs:     defaultOutputs(),
		},
		{
			ID:          "set",
			NodeType:    workflows.NodeTypeSet,
			Name:        "Set Variables",
			NameZH:      "变量赋值",
			Description: "Set or compute workflow variables using safe expr expressions",
			Category:    "data",
			Ecosystem:   "native",
			Icon:        "sliders",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"values":{"type":"object"},"assignments":{"type":"object"}}}`),
			Outputs:     defaultOutputs(),
		},
		{
			ID:          "transform",
			NodeType:    workflows.NodeTypeTransform,
			Name:        "Transform Data",
			NameZH:      "数据转换",
			Description: "Transform upstream JSON payloads with expr expressions",
			Category:    "data",
			Ecosystem:   "native",
			Icon:        "wand",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"expr":{"type":"string"},"assignments":{"type":"object"}}}`),
			Outputs:     defaultOutputs(),
		},
		{
			ID:          "table_upsert",
			NodeType:    workflows.StepTypeTableUpsert,
			Name:        "Table Upsert",
			NameZH:      "数据表写入",
			Description: "Insert or update records in a space table with optional match_field idempotency",
			Category:    "data",
			Ecosystem:   "native",
			Icon:        "table",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"table_slug":{"type":"string"},"table_id":{"type":"string"},"match_field":{"type":"string"},"data":{"type":"object"}},"required":["data"]}`),
			Outputs:     defaultOutputs(),
		},
		{
			ID:          "notify",
			NodeType:    workflows.StepTypeNotify,
			Name:        "Send Notification",
			NameZH:      "发送通知",
			Description: "Send an event notification or interactive card to IM channels",
			Category:    "data",
			Ecosystem:   "native",
			Icon:        "bell",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"title":{"type":"string"},"message":{"type":"string"},"recipient":{"type":"string"},"channel":{"type":"string"},"channel_slugs":{"type":"array","items":{"type":"string"}}},"required":["message"]}`),
			Outputs:     defaultOutputs(),
		},
		{
			ID:          "end",
			NodeType:    workflows.NodeTypeEnd,
			Name:        "End / Output",
			NameZH:      "结束输出",
			Description: "Collect final workflow output variables and terminate branch cleanly",
			Category:    "control",
			Ecosystem:   "native",
			Icon:        "flag",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"outputs":{"type":"object"}}}`),
		},
	}
	for i := range items {
		items[i].Type = items[i].NodeType
		items[i].Class = string(workflows.NodeClassOf(items[i].NodeType))
		if len(items[i].Outputs) > 0 && len(items[i].SourceHandles) == 0 {
			handles := make([]string, 0, len(items[i].Outputs))
			for _, o := range items[i].Outputs {
				handles = append(handles, o.ID)
			}
			items[i].SourceHandles = handles
		}
	}
	return items
}
