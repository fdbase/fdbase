package workflowexec

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	workflowMCPPluginSlug = "builtin-workflows"
	maxMCPToolNameLen     = 64
)

type workflowCallDepthKey struct{}

// WithWorkflowCallDepth attaches a workflow recursion depth to ctx so nested
// Workflow-as-MCP-Tool calls inherit and enforce workflows.MaxDepth (3).
func WithWorkflowCallDepth(ctx context.Context, depth int) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	if depth < 0 {
		depth = 0
	}
	return context.WithValue(ctx, workflowCallDepthKey{}, depth)
}

// WorkflowCallDepthFromContext extracts an inherited workflow recursion depth from ctx.
func WorkflowCallDepthFromContext(ctx context.Context) (int, bool) {
	if ctx == nil {
		return 0, false
	}
	d, ok := ctx.Value(workflowCallDepthKey{}).(int)
	return d, ok
}

// WorkflowToolSource abstracts the workflow service methods needed by WorkflowMCPPublisher.
type WorkflowToolSource interface {
	ListWorkflows(ctx context.Context, filter workflows.ListWorkflowsFilter) ([]workflows.Workflow, error)
	GetWorkflow(ctx context.Context, id string) (workflows.Workflow, error)
	TriggerRun(ctx context.Context, workflowID string, in workflows.TriggerRunInput) (workflows.WorkflowRunWithNodes, error)
}

type publishedWorkflowEntry struct {
	regID      uint64
	toolName   string
	orgID      string
	spaceID    string
	fingerprint string
}

// SpaceAccessChecker abstracts auth.Service.CanAccessSpace for space ACL enforcement.
type SpaceAccessChecker interface {
	CanAccessSpace(ctx context.Context, user auth.User, spaceID, requiredPerm string) (bool, error)
}

// WorkflowMCPPublisher projects enabled workflows with published_as_tool=true into
// the unified Cordis extruntime.ToolRegistry so they become immediately callable
// via `/api/v1/mcp` (including MCP 2025-06-18 outputSchema + structuredContent)
// as well as by internal Agents, with strict Space ACL and anti-storm depth guards.
type WorkflowMCPPublisher struct {
	Registry  *extruntime.ToolRegistry
	Workflows WorkflowToolSource
	Auth      *auth.Service
	SpaceAuth SpaceAccessChecker
	Store     storage.Store

	mu      sync.Mutex
	entries map[string]publishedWorkflowEntry // workflowID -> entry
	byName  map[string]string                 // toolName -> workflowID
}

// NewWorkflowMCPPublisher creates a new WorkflowMCPPublisher bound to a ToolRegistry and workflow source.
func NewWorkflowMCPPublisher(
	reg *extruntime.ToolRegistry,
	wf WorkflowToolSource,
	authSvc *auth.Service,
	store storage.Store,
) *WorkflowMCPPublisher {
	return &WorkflowMCPPublisher{
		Registry:  reg,
		Workflows: wf,
		Auth:      authSvc,
		Store:     store,
		entries:   make(map[string]publishedWorkflowEntry),
		byName:    make(map[string]string),
	}
}

// SyncAll loads all enabled workflows across spaces and reconciles ToolRegistry so
// every published+enabled workflow is registered and any stale entry is removed.
func (p *WorkflowMCPPublisher) SyncAll(ctx context.Context) error {
	if p == nil || p.Registry == nil || p.Workflows == nil {
		return nil
	}
	list, err := p.Workflows.ListWorkflows(ctx, workflows.ListWorkflowsFilter{EnabledOnly: true})
	if err != nil {
		return fmt.Errorf("workflow mcp publisher sync all: %w", err)
	}
	return p.reconcileSubset(ctx, list, func(publishedWorkflowEntry) bool { return true })
}

// SyncSpace reconciles all published workflows belonging to a single org+space,
// unregistering any disabled, unpublished, or deleted workflows in that space.
func (p *WorkflowMCPPublisher) SyncSpace(ctx context.Context, orgID, spaceID string) error {
	if p == nil || p.Registry == nil || p.Workflows == nil {
		return nil
	}
	orgID = strings.TrimSpace(orgID)
	spaceID = strings.TrimSpace(spaceID)
	if spaceID == "" {
		return p.SyncAll(ctx)
	}
	list, err := p.Workflows.ListWorkflows(ctx, workflows.ListWorkflowsFilter{
		OrgID:       orgID,
		SpaceID:     spaceID,
		EnabledOnly: true,
	})
	if err != nil {
		return fmt.Errorf("workflow mcp publisher sync space %s: %w", spaceID, err)
	}
	return p.reconcileSubset(ctx, list, func(e publishedWorkflowEntry) bool {
		if orgID != "" && e.orgID != "" && e.orgID != orgID {
			return false
		}
		return e.spaceID == spaceID
	})
}

// SyncWorkflow registers, updates, or unregisters a single workflow based on its
// current published_as_tool and enabled state.
func (p *WorkflowMCPPublisher) SyncWorkflow(ctx context.Context, wf workflows.Workflow) error {
	if p == nil || p.Registry == nil {
		return nil
	}
	wfID := strings.TrimSpace(wf.ID)
	if wfID == "" {
		return nil
	}
	if !wf.PublishedAsTool || !wf.Enabled {
		p.UnregisterWorkflow(wfID)
		return nil
	}
	spaceSlug := p.resolveSpaceSlug(ctx, wf)

	p.mu.Lock()
	defer p.mu.Unlock()
	return p.upsertLocked(wf, spaceSlug)
}

// SyncWorkflowByID fetches the latest workflow record and syncs or unregisters it.
func (p *WorkflowMCPPublisher) SyncWorkflowByID(ctx context.Context, workflowID string) error {
	if p == nil || p.Registry == nil || p.Workflows == nil {
		return nil
	}
	workflowID = strings.TrimSpace(workflowID)
	if workflowID == "" {
		return nil
	}
	wf, err := p.Workflows.GetWorkflow(ctx, workflowID)
	if err != nil {
		if errors.Is(err, workflows.ErrNotFound) {
			p.UnregisterWorkflow(workflowID)
			return nil
		}
		return err
	}
	return p.SyncWorkflow(ctx, wf)
}

// UnregisterWorkflow removes a workflow's projected MCP tool if present.
func (p *WorkflowMCPPublisher) UnregisterWorkflow(workflowID string) {
	if p == nil || p.Registry == nil {
		return
	}
	workflowID = strings.TrimSpace(workflowID)
	if workflowID == "" {
		return
	}
	p.mu.Lock()
	entry, ok := p.entries[workflowID]
	if ok {
		delete(p.entries, workflowID)
		if p.byName[entry.toolName] == workflowID {
			delete(p.byName, entry.toolName)
		}
	}
	p.mu.Unlock()

	if ok && entry.regID != 0 {
		p.Registry.Unregister(entry.regID)
	}
}

// Close unregisters every workflow tool managed by this publisher.
func (p *WorkflowMCPPublisher) Close() {
	if p == nil || p.Registry == nil {
		return
	}
	p.mu.Lock()
	regIDs := make([]uint64, 0, len(p.entries))
	for _, entry := range p.entries {
		if entry.regID != 0 {
			regIDs = append(regIDs, entry.regID)
		}
	}
	p.entries = make(map[string]publishedWorkflowEntry)
	p.byName = make(map[string]string)
	p.mu.Unlock()

	for _, id := range regIDs {
		p.Registry.Unregister(id)
	}
}

// ToolNameForWorkflow returns the active MCP tool name registered for workflowID.
func (p *WorkflowMCPPublisher) ToolNameForWorkflow(workflowID string) (string, bool) {
	if p == nil {
		return "", false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	e, ok := p.entries[strings.TrimSpace(workflowID)]
	if !ok {
		return "", false
	}
	return e.toolName, true
}

// PublishedCount returns the number of workflows currently registered as MCP tools.
func (p *WorkflowMCPPublisher) PublishedCount() int {
	if p == nil {
		return 0
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.entries)
}

func (p *WorkflowMCPPublisher) reconcileSubset(
	ctx context.Context,
	list []workflows.Workflow,
	inScope func(publishedWorkflowEntry) bool,
) error {
	desired := make(map[string]workflows.Workflow, len(list))
	spaceSlugs := make(map[string]string, len(list))
	for _, wf := range list {
		if wf.PublishedAsTool && wf.Enabled && strings.TrimSpace(wf.ID) != "" {
			desired[wf.ID] = wf
			spaceSlugs[wf.ID] = p.resolveSpaceSlug(ctx, wf)
		}
	}

	p.mu.Lock()
	var staleIDs []uint64
	for wfID, entry := range p.entries {
		if !inScope(entry) {
			continue
		}
		if _, keep := desired[wfID]; !keep {
			delete(p.entries, wfID)
			if p.byName[entry.toolName] == wfID {
				delete(p.byName, entry.toolName)
			}
			if entry.regID != 0 {
				staleIDs = append(staleIDs, entry.regID)
			}
		}
	}
	p.mu.Unlock()

	for _, regID := range staleIDs {
		p.Registry.Unregister(regID)
	}

	var firstErr error
	p.mu.Lock()
	defer p.mu.Unlock()
	for wfID, wf := range desired {
		if err := p.upsertLocked(wf, spaceSlugs[wfID]); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func (p *WorkflowMCPPublisher) upsertLocked(wf workflows.Workflow, spaceSlug string) error {
	wfID := strings.TrimSpace(wf.ID)
	toolName := buildWorkflowToolName(spaceSlug, wf.Name, wfID, wf.ToolSchema, func(candidate string) bool {
		if owner, taken := p.byName[candidate]; taken && owner != wfID {
			return true
		}
		if existing, exists := p.entries[wfID]; exists && existing.toolName == candidate {
			return false
		}
		_, externalTaken := p.Registry.Lookup(candidate)
		return externalTaken
	})

	inputSchema, outputSchema, customDesc := parseWorkflowToolSchemas(wf.ToolSchema)
	description := buildWorkflowToolDescription(wf, customDesc)
	fp := workflowToolFingerprint(toolName, description, inputSchema, outputSchema)

	if prev, ok := p.entries[wfID]; ok {
		if prev.fingerprint == fp && prev.toolName == toolName {
			return nil
		}
		delete(p.entries, wfID)
		if p.byName[prev.toolName] == wfID {
			delete(p.byName, prev.toolName)
		}
		if prev.regID != 0 {
			p.Registry.Unregister(prev.regID)
		}
	}

	spec := extsdk.ToolSpec{
		Name:         toolName,
		Title:        strings.TrimSpace(wf.Name),
		Description:  description,
		PluginSlug:   workflowMCPPluginSlug,
		RiskLevel:    extsdk.RiskL1,
		ReadOnly:     false,
		InputSchema:  inputSchema,
		OutputSchema: outputSchema,
		Ecosystem:    "native",
		Category:     "workflow",
	}

	capturedID := wfID
	capturedOrgID := strings.TrimSpace(wf.OrgID)
	capturedSpaceID := strings.TrimSpace(wf.SpaceID)
	visFn := func(ctx context.Context, sdkPrincipal extsdk.Principal) bool {
		return p.authorizeInvocation(ctx, capturedOrgID, capturedSpaceID, sdkPrincipal) == nil
	}
	regID, err := p.Registry.RegisterWithVisibility(workflowMCPPluginSlug, spec, "", visFn, func(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return p.invokePublishedWorkflow(ctx, capturedID, capturedOrgID, capturedSpaceID, req)
	})
	if err != nil {
		return fmt.Errorf("register workflow tool %q: %w", toolName, err)
	}

	p.entries[wfID] = publishedWorkflowEntry{
		regID:       regID,
		toolName:    toolName,
		orgID:       capturedOrgID,
		spaceID:     capturedSpaceID,
		fingerprint: fp,
	}
	p.byName[toolName] = wfID
	return nil
}

func (p *WorkflowMCPPublisher) invokePublishedWorkflow(
	ctx context.Context,
	workflowID, expectedOrgID, expectedSpaceID string,
	req extsdk.ToolInvocation,
) (*extsdk.ToolResult, error) {
	if p.Workflows == nil {
		return nil, errors.New("workflow mcp tool: workflows service unavailable")
	}

	wf, err := p.Workflows.GetWorkflow(ctx, workflowID)
	if err != nil {
		if errors.Is(err, workflows.ErrNotFound) {
			p.UnregisterWorkflow(workflowID)
		}
		return nil, err
	}
	if !wf.PublishedAsTool || !wf.Enabled {
		p.UnregisterWorkflow(workflowID)
		return nil, workflows.ErrWorkflowDisabled
	}

	targetOrgID := strings.TrimSpace(wf.OrgID)
	if targetOrgID == "" {
		targetOrgID = expectedOrgID
	}
	targetSpaceID := strings.TrimSpace(wf.SpaceID)
	if targetSpaceID == "" {
		targetSpaceID = expectedSpaceID
	}

	if err := p.authorizeInvocation(ctx, targetOrgID, targetSpaceID, req.Principal); err != nil {
		return nil, err
	}

	depth := resolveInvocationDepth(ctx, req.Arguments)
	if depth > workflows.MaxDepth {
		return nil, fmt.Errorf("%w: mcp workflow tool depth=%d", workflows.ErrMaxDepthExceeded, depth)
	}

	triggerEvent := normalizeToolArguments(req.Arguments)
	runCtx := WithWorkflowCallDepth(ctx, depth+1)
	run, err := p.Workflows.TriggerRun(runCtx, wf.ID, workflows.TriggerRunInput{
		Depth:        depth,
		TriggerEvent: triggerEvent,
	})
	if err != nil {
		return nil, err
	}

	return formatWorkflowToolResult(wf, run), nil
}

func (p *WorkflowMCPPublisher) spaceChecker() SpaceAccessChecker {
	if p == nil {
		return nil
	}
	if p.SpaceAuth != nil {
		return p.SpaceAuth
	}
	if p.Auth != nil {
		return p.Auth
	}
	return nil
}

func (p *WorkflowMCPPublisher) authorizeInvocation(
	ctx context.Context,
	targetOrgID, targetSpaceID string,
	sdkPrincipal extsdk.Principal,
) error {
	principal, hasAuthPrincipal := auth.PrincipalFromContext(ctx)
	checker := p.spaceChecker()
	if checker != nil {
		if !hasAuthPrincipal {
			return auth.ErrUnauthorized
		}
		if principal.User.Status != "" && principal.User.Status != auth.StatusActive {
			return auth.ErrForbidden
		}
		if targetOrgID != "" && strings.TrimSpace(principal.Org.ID) != targetOrgID {
			return fmt.Errorf("%w: cross-org workflow MCP invocation denied", ErrScopeForbidden)
		}
		if targetSpaceID != "" {
			allowed, err := checker.CanAccessSpace(ctx, principal.User, targetSpaceID, auth.PermWrite)
			if err != nil {
				return err
			}
			if !allowed {
				return fmt.Errorf("%w: caller lacks execute permission on target space", auth.ErrForbidden)
			}
		}
		return nil
	}

	if hasAuthPrincipal && targetOrgID != "" && strings.TrimSpace(principal.Org.ID) != "" &&
		strings.TrimSpace(principal.Org.ID) != targetOrgID {
		return fmt.Errorf("%w: cross-org workflow MCP invocation denied", ErrScopeForbidden)
	}
	if targetOrgID != "" && strings.TrimSpace(sdkPrincipal.OrgID) != "" &&
		strings.TrimSpace(sdkPrincipal.OrgID) != targetOrgID {
		return fmt.Errorf("%w: cross-org workflow MCP invocation denied", ErrScopeForbidden)
	}
	return nil
}

func (p *WorkflowMCPPublisher) resolveSpaceSlug(ctx context.Context, wf workflows.Workflow) string {
	if slug := strings.TrimSpace(wf.SpaceSlug); slug != "" {
		return slug
	}
	if p.Store != nil && strings.TrimSpace(wf.SpaceID) != "" {
		if getter, ok := p.Store.(interface {
			GetSpaceByID(ctx context.Context, spaceID string) (storage.Space, error)
		}); ok {
			if sp, err := getter.GetSpaceByID(ctx, wf.SpaceID); err == nil && strings.TrimSpace(sp.Slug) != "" {
				return sp.Slug
			}
		}
	}
	if sid := shortWorkflowID(wf.SpaceID); sid != "" {
		return sid
	}
	return "default"
}

func resolveInvocationDepth(ctx context.Context, rawArgs json.RawMessage) int {
	depth, _ := WorkflowCallDepthFromContext(ctx)
	if depth < 0 {
		depth = 0
	}
	if len(rawArgs) > 0 {
		var argMap map[string]any
		if json.Unmarshal(rawArgs, &argMap) == nil {
			if v, ok := argMap["_depth"]; ok {
				if n, ok := toInt(v); ok && n > depth {
					depth = n
				}
			}
		}
	}
	return depth
}

func toInt(v any) (int, bool) {
	switch x := v.(type) {
	case float64:
		return int(x), true
	case int:
		return x, true
	case int64:
		return int(x), true
	case json.Number:
		n, err := x.Int64()
		return int(n), err == nil
	default:
		return 0, false
	}
}

func normalizeToolArguments(raw json.RawMessage) json.RawMessage {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return json.RawMessage(`{}`)
	}
	if !json.Valid(raw) {
		return json.RawMessage(`{}`)
	}
	var obj map[string]any
	if json.Unmarshal(raw, &obj) == nil && obj != nil {
		return raw
	}
	var anyVal any
	if json.Unmarshal(raw, &anyVal) == nil {
		wrapped, err := json.Marshal(map[string]any{"input": anyVal})
		if err == nil {
			return wrapped
		}
	}
	return json.RawMessage(`{}`)
}

func formatWorkflowToolResult(wf workflows.Workflow, run workflows.WorkflowRunWithNodes) *extsdk.ToolResult {
	finalOutput := extractWorkflowRunOutput(run)
	nodeSummaries := make([]map[string]any, 0, len(run.Nodes))
	for _, nr := range run.Nodes {
		nodeID := strings.TrimSpace(nr.NodeID)
		if nodeID == "" {
			nodeID = fmt.Sprintf("step_%d", nr.StepIndex)
		}
		item := map[string]any{
			"node_id":   nodeID,
			"step_type": nr.StepType,
			"status":    nr.Status,
		}
		if len(nr.OutputJSON) > 0 && json.Valid(nr.OutputJSON) {
			var parsed any
			if json.Unmarshal(nr.OutputJSON, &parsed) == nil {
				item["output"] = parsed
			}
		}
		if nr.Error != "" {
			item["error"] = nr.Error
		}
		nodeSummaries = append(nodeSummaries, item)
	}

	structured := map[string]any{
		"workflow_id":   wf.ID,
		"workflow_name": wf.Name,
		"run_id":        run.ID,
		"status":        run.Status,
		"depth":         run.Depth,
		"output":        finalOutput,
		"nodes":         nodeSummaries,
	}
	if run.WaitingApprovalID != "" {
		structured["waiting_approval_id"] = run.WaitingApprovalID
	}
	if run.Error != "" {
		structured["error"] = run.Error
	}

	dataBytes, err := json.Marshal(structured)
	if err != nil {
		slog.Warn("workflow mcp tool marshal structured result failed", "workflow_id", wf.ID, "error", err)
		dataBytes = json.RawMessage(`{}`)
	}

	summary := buildHumanWorkflowSummary(wf.Name, run, finalOutput)
	res := &extsdk.ToolResult{
		Content: summary,
		Data:    dataBytes,
		IsError: run.Status == workflows.RunStatusFailed,
	}
	if run.Status == workflows.RunStatusWaitingApproval && run.WaitingApprovalID != "" {
		res.NeedsHITL = true
		res.ApprovalID = run.WaitingApprovalID
	}
	return res
}

func extractWorkflowRunOutput(run workflows.WorkflowRunWithNodes) any {
	// Prefer explicit end node output, then last succeeded node output, then run context.
	for i := len(run.Nodes) - 1; i >= 0; i-- {
		nr := run.Nodes[i]
		if nr.StepType == workflows.NodeTypeEnd && len(nr.OutputJSON) > 0 && json.Valid(nr.OutputJSON) {
			var parsed any
			if json.Unmarshal(nr.OutputJSON, &parsed) == nil {
				return parsed
			}
		}
	}
	for i := len(run.Nodes) - 1; i >= 0; i-- {
		nr := run.Nodes[i]
		if nr.Status == workflows.NodeStatusSucceeded && len(nr.OutputJSON) > 0 && json.Valid(nr.OutputJSON) {
			var parsed any
			if json.Unmarshal(nr.OutputJSON, &parsed) == nil {
				return parsed
			}
		}
	}
	if len(run.ContextJSON) > 0 && json.Valid(run.ContextJSON) {
		var parsed any
		if json.Unmarshal(run.ContextJSON, &parsed) == nil {
			return parsed
		}
	}
	return map[string]any{}
}

func buildHumanWorkflowSummary(name string, run workflows.WorkflowRunWithNodes, output any) string {
	if run.Status == workflows.RunStatusFailed {
		if strings.TrimSpace(run.Error) != "" {
			return fmt.Sprintf("Workflow %q failed (run_id=%s): %s", name, run.ID, strings.TrimSpace(run.Error))
		}
		return fmt.Sprintf("Workflow %q failed (run_id=%s)", name, run.ID)
	}
	if run.Status == workflows.RunStatusWaitingApproval {
		return fmt.Sprintf("Workflow %q paused waiting for human approval (run_id=%s, approval_id=%s)", name, run.ID, run.WaitingApprovalID)
	}
	outBytes, err := json.Marshal(output)
	if err != nil || len(outBytes) == 0 || string(outBytes) == "{}" {
		return fmt.Sprintf("Workflow %q completed (status=%s, run_id=%s)", name, run.Status, run.ID)
	}
	snippet := string(outBytes)
	if len(snippet) > 1000 {
		snippet = snippet[:1000] + "..."
	}
	return fmt.Sprintf("Workflow %q completed (status=%s, run_id=%s): %s", name, run.Status, run.ID, snippet)
}

func parseWorkflowToolSchemas(raw json.RawMessage) (inputSchema map[string]any, outputSchema map[string]any, customDesc string) {
	defaultInput := map[string]any{
		"type":                 "object",
		"properties":           map[string]any{},
		"additionalProperties": true,
	}
	var outputPropSchema any = map[string]any{}

	trimmed := strings.TrimSpace(string(raw))
	if trimmed != "" && trimmed != "{}" && json.Valid(raw) {
		var parsed map[string]any
		if json.Unmarshal(raw, &parsed) == nil && len(parsed) > 0 {
			if desc, ok := parsed["description"].(string); ok {
				customDesc = strings.TrimSpace(desc)
			}
			if inMap, ok := parsed["input_schema"].(map[string]any); ok && len(inMap) > 0 {
				inputSchema = ensureObjectJSONSchema(inMap)
			} else if inMap, ok := parsed["inputSchema"].(map[string]any); ok && len(inMap) > 0 {
				inputSchema = ensureObjectJSONSchema(inMap)
			} else if _, hasProps := parsed["properties"]; hasProps {
				inputSchema = ensureObjectJSONSchema(parsed)
			} else if t, hasType := parsed["type"].(string); hasType && t == "object" {
				inputSchema = ensureObjectJSONSchema(parsed)
			}

			if outMap, ok := parsed["output_schema"].(map[string]any); ok && len(outMap) > 0 {
				outputPropSchema = outMap
			} else if outMap, ok := parsed["outputSchema"].(map[string]any); ok && len(outMap) > 0 {
				outputPropSchema = outMap
			}
		}
	}
	if len(inputSchema) == 0 {
		inputSchema = defaultInput
	}

	// MCP 2025-06-18 structured output schema matching formatWorkflowToolResult().
	outputSchema = map[string]any{
		"type": "object",
		"properties": map[string]any{
			"workflow_id":   map[string]any{"type": "string"},
			"workflow_name": map[string]any{"type": "string"},
			"run_id":        map[string]any{"type": "string"},
			"status":        map[string]any{"type": "string"},
			"depth":         map[string]any{"type": "integer"},
			"output":        outputPropSchema,
			"nodes": map[string]any{
				"type": "array",
				"items": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"node_id":   map[string]any{"type": "string"},
						"step_type": map[string]any{"type": "string"},
						"status":    map[string]any{"type": "string"},
					},
				},
			},
		},
		"required": []string{"workflow_id", "run_id", "status"},
	}
	return inputSchema, outputSchema, customDesc
}

func ensureObjectJSONSchema(src map[string]any) map[string]any {
	out := make(map[string]any, len(src)+2)
	for k, v := range src {
		if k == "output_schema" || k == "outputSchema" || k == "tool_slug" || k == "slug" {
			continue
		}
		out[k] = v
	}
	if _, ok := out["type"]; !ok {
		out["type"] = "object"
	}
	if _, ok := out["properties"]; !ok {
		out["properties"] = map[string]any{}
	}
	return out
}

func buildWorkflowToolDescription(wf workflows.Workflow, customDesc string) string {
	if customDesc != "" {
		return customDesc
	}
	if d := strings.TrimSpace(wf.Description); d != "" {
		return d
	}
	return fmt.Sprintf("Execute published FDBase workflow %q", strings.TrimSpace(wf.Name))
}

func buildWorkflowToolName(
	spaceSlug, wfName, workflowID string,
	toolSchema json.RawMessage,
	takenByOther func(string) bool,
) string {
	sp := sanitizeToolToken(spaceSlug)
	if sp == "" {
		sp = "default"
	}
	if len(sp) > 20 {
		sp = strings.Trim(sp[:20], "_-")
		if sp == "" {
			sp = "space"
		}
	}

	shortID := shortWorkflowID(workflowID)
	if shortID == "" {
		shortID = "wf"
	}

	slug := extractCustomToolSlug(toolSchema)
	if slug == "" {
		slug = sanitizeToolToken(wfName)
	}
	if slug == "" {
		slug = shortID
	}

	prefix := "wf__" + sp + "__"
	maxSlugLen := maxMCPToolNameLen - len(prefix)
	if maxSlugLen < 8 {
		maxSlugLen = 8
	}
	if len(slug) > maxSlugLen {
		slug = strings.Trim(slug[:maxSlugLen], "_-")
		if slug == "" {
			slug = shortID
		}
	}

	candidate := prefix + slug
	if takenByOther != nil && takenByOther(candidate) {
		suffix := "_" + shortID
		trimMax := maxMCPToolNameLen - len(prefix) - len(suffix)
		if trimMax < 1 {
			candidate = prefix + shortID
		} else {
			base := slug
			if len(base) > trimMax {
				base = strings.Trim(base[:trimMax], "_-")
			}
			if base == "" {
				candidate = prefix + shortID
			} else {
				candidate = prefix + base + suffix
			}
		}
	}
	return candidate
}

func extractCustomToolSlug(raw json.RawMessage) string {
	if len(raw) == 0 || !json.Valid(raw) {
		return ""
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		return ""
	}
	for _, key := range []string{"tool_slug", "slug"} {
		if s, ok := m[key].(string); ok {
			if clean := sanitizeToolToken(s); clean != "" {
				return clean
			}
		}
	}
	return ""
}

func sanitizeToolToken(raw string) string {
	var b strings.Builder
	prevUnderscore := false
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			prevUnderscore = false
		} else if r == '_' || r == '-' || r == ' ' || r == '.' || r == '/' {
			if !prevUnderscore && b.Len() > 0 {
				b.WriteByte('_')
				prevUnderscore = true
			}
		}
	}
	return strings.Trim(b.String(), "_")
}

func shortWorkflowID(id string) string {
	clean := strings.ReplaceAll(strings.ToLower(strings.TrimSpace(id)), "-", "")
	var b strings.Builder
	for _, r := range clean {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			if b.Len() == 8 {
				break
			}
		}
	}
	return b.String()
}

func workflowToolFingerprint(name, desc string, inSchema, outSchema map[string]any) string {
	raw, _ := json.Marshal(map[string]any{
		"name":   name,
		"desc":   desc,
		"input":  inSchema,
		"output": outSchema,
	})
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:8])
}
