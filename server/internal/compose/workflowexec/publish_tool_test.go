package workflowexec

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/fdbase/fdbase/server/internal/compose"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type stubWorkflowToolSource struct {
	mu        sync.RWMutex
	workflows map[string]workflows.Workflow
	onTrigger func(ctx context.Context, wf workflows.Workflow, in workflows.TriggerRunInput) (workflows.WorkflowRunWithNodes, error)
}

func newStubWorkflowToolSource(wfs ...workflows.Workflow) *stubWorkflowToolSource {
	s := &stubWorkflowToolSource{workflows: make(map[string]workflows.Workflow)}
	for _, wf := range wfs {
		s.workflows[wf.ID] = wf
	}
	return s
}

func (s *stubWorkflowToolSource) Upsert(wf workflows.Workflow) {
	s.mu.Lock()
	s.workflows[wf.ID] = wf
	s.mu.Unlock()
}

func (s *stubWorkflowToolSource) Delete(id string) {
	s.mu.Lock()
	delete(s.workflows, id)
	s.mu.Unlock()
}

func (s *stubWorkflowToolSource) ListWorkflows(_ context.Context, filter workflows.ListWorkflowsFilter) ([]workflows.Workflow, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]workflows.Workflow, 0, len(s.workflows))
	for _, wf := range s.workflows {
		if filter.OrgID != "" && wf.OrgID != filter.OrgID {
			continue
		}
		if filter.SpaceID != "" && wf.SpaceID != filter.SpaceID {
			continue
		}
		if filter.EnabledOnly && !wf.Enabled {
			continue
		}
		out = append(out, wf)
	}
	return out, nil
}

func (s *stubWorkflowToolSource) GetWorkflow(_ context.Context, id string) (workflows.Workflow, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	wf, ok := s.workflows[id]
	if !ok {
		return workflows.Workflow{}, workflows.ErrNotFound
	}
	return wf, nil
}

func (s *stubWorkflowToolSource) TriggerRun(ctx context.Context, workflowID string, in workflows.TriggerRunInput) (workflows.WorkflowRunWithNodes, error) {
	s.mu.RLock()
	wf, ok := s.workflows[workflowID]
	cb := s.onTrigger
	s.mu.RUnlock()
	if !ok {
		return workflows.WorkflowRunWithNodes{}, workflows.ErrNotFound
	}
	if in.Depth > workflows.MaxDepth {
		return workflows.WorkflowRunWithNodes{}, workflows.ErrMaxDepthExceeded
	}
	if cb != nil {
		return cb(ctx, wf, in)
	}
	var triggerObj map[string]any
	_ = json.Unmarshal(in.TriggerEvent, &triggerObj)
	outJSON, _ := json.Marshal(map[string]any{
		"approved": true,
		"echo":     triggerObj,
	})
	return workflows.WorkflowRunWithNodes{
		WorkflowRun: workflows.WorkflowRun{
			ID:         "run-" + shortWorkflowID(wf.ID),
			WorkflowID: wf.ID,
			OrgID:      wf.OrgID,
			SpaceID:    wf.SpaceID,
			Status:     workflows.RunStatusSucceeded,
			Depth:      in.Depth,
		},
		Nodes: []workflows.WorkflowNodeRun{
			{
				NodeID:     "end_1",
				StepIndex:  0,
				StepType:   workflows.NodeTypeEnd,
				Status:     workflows.NodeStatusSucceeded,
				OutputJSON: outJSON,
			},
		},
	}, nil
}

type stubSpaceAccessChecker struct {
	allow map[string]bool // key: userID + ":" + spaceID + ":" + perm
}

func (c *stubSpaceAccessChecker) CanAccessSpace(_ context.Context, user auth.User, spaceID, requiredPerm string) (bool, error) {
	if c == nil {
		return true, nil
	}
	return c.allow[user.ID+":"+spaceID+":"+requiredPerm], nil
}

func mcpJSONRPCRequest(t *testing.T, svc *compose.MCPService, ctx context.Context, payload map[string]any) (int, map[string]any) {
	t.Helper()
	body, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal rpc payload: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/mcp", bytes.NewReader(body)).WithContext(ctx)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	rec := httptest.NewRecorder()
	svc.ServeHTTP(rec, req)

	var resp map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal mcp response (status=%d body=%s): %v", rec.Code, rec.Body.String(), err)
	}
	return rec.Code, resp
}

func TestWorkflowMCPPublisher_EndToEndViaMCPService(t *testing.T) {
	ctx := context.Background()
	rt := extruntime.NewToolRegistry()
	mcpSvc := compose.NewMCPService(compose.MCPService{
		ToolRegistry:  rt,
		CoreToolsOnly: true,
	})
	defer mcpSvc.Close()

	wf := workflows.Workflow{
		ID:              "11111111-2222-3333-4444-555555555555",
		OrgID:           "org-alpha",
		SpaceID:         "space-ops",
		SpaceSlug:       "ops",
		Name:            "Invoice Triage",
		Description:     "Classify incoming invoices and route approval",
		PublishedAsTool: true,
		Enabled:         true,
		ToolSchema: json.RawMessage(`{
			"type": "object",
			"properties": {
				"invoice_id": {"type": "string"},
				"amount": {"type": "number"}
			},
			"required": ["invoice_id"],
			"output_schema": {
				"type": "object",
				"properties": {
					"approved": {"type": "boolean"}
				}
			}
		}`),
	}
	src := newStubWorkflowToolSource(wf)
	acl := &stubSpaceAccessChecker{
		allow: map[string]bool{
			"u-ops-writer:space-ops:write": true,
		},
	}

	pub := NewWorkflowMCPPublisher(rt, src, nil, nil)
	pub.SpaceAuth = acl
	defer pub.Close()

	if err := pub.SyncAll(ctx); err != nil {
		t.Fatalf("SyncAll: %v", err)
	}

	toolName, ok := pub.ToolNameForWorkflow(wf.ID)
	if !ok || toolName != "wf__ops__invoice_triage" {
		t.Fatalf("expected tool name wf__ops__invoice_triage, got %q (ok=%v)", toolName, ok)
	}
	spec, found := rt.Lookup(toolName)
	if !found {
		t.Fatalf("expected %q in ToolRegistry", toolName)
	}
	if spec.Ecosystem != "native" {
		t.Fatalf("expected ecosystem=native, got %q", spec.Ecosystem)
	}
	if len(spec.OutputSchema) == 0 {
		t.Fatalf("expected MCP 2025-06-18 OutputSchema to be populated")
	}

	writerCtx := auth.WithPrincipal(ctx, auth.Principal{
		Org:  auth.Organization{ID: "org-alpha"},
		User: auth.User{ID: "u-ops-writer", Role: auth.RoleMember, Status: auth.StatusActive},
	})

	// 1. tools/list via real /api/v1/mcp advertises inputSchema & outputSchema.
	status, listResp := mcpJSONRPCRequest(t, mcpSvc, writerCtx, map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/list",
	})
	if status != http.StatusOK {
		t.Fatalf("tools/list HTTP status=%d", status)
	}
	resMap, _ := listResp["result"].(map[string]any)
	toolsAny, _ := resMap["tools"].([]any)
	var listedTool map[string]any
	for _, raw := range toolsAny {
		tm, _ := raw.(map[string]any)
		if tm["name"] == toolName {
			listedTool = tm
			break
		}
	}
	if listedTool == nil {
		t.Fatalf("published workflow tool %q missing from /api/v1/mcp tools/list", toolName)
	}
	inSchema, _ := listedTool["inputSchema"].(map[string]any)
	inProps, _ := inSchema["properties"].(map[string]any)
	if _, hasInv := inProps["invoice_id"]; !hasInv {
		t.Fatalf("expected invoice_id in inputSchema, got %#v", inSchema)
	}
	outSchema, _ := listedTool["outputSchema"].(map[string]any)
	outProps, _ := outSchema["properties"].(map[string]any)
	if _, hasRunID := outProps["run_id"]; !hasRunID {
		t.Fatalf("expected MCP 2025-06-18 outputSchema with run_id, got %#v", outSchema)
	}

	// 2. tools/call via real /api/v1/mcp returns both human-readable content & structuredContent.
	status, callResp := mcpJSONRPCRequest(t, mcpSvc, writerCtx, map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/call",
		"params": map[string]any{
			"name": toolName,
			"arguments": map[string]any{
				"invoice_id": "INV-2026-01",
				"amount":     4200,
			},
		},
	})
	if status != http.StatusOK {
		t.Fatalf("tools/call HTTP status=%d", status)
	}
	callRes, _ := callResp["result"].(map[string]any)
	if isErr, _ := callRes["isError"].(bool); isErr {
		t.Fatalf("expected non-error MCP tool call, got %#v", callRes)
	}
	contentArr, _ := callRes["content"].([]any)
	if len(contentArr) == 0 {
		t.Fatalf("expected human-readable content array, got %#v", callRes)
	}
	firstText, _ := contentArr[0].(map[string]any)["text"].(string)
	if !strings.Contains(firstText, "Invoice Triage") || !strings.Contains(firstText, "succeeded") {
		t.Fatalf("expected human-readable summary in content[0].text, got %q", firstText)
	}
	structured, _ := callRes["structuredContent"].(map[string]any)
	if structured == nil {
		t.Fatalf("expected MCP 2025-06-18 structuredContent in response, got %#v", callRes)
	}
	if structured["workflow_id"] != wf.ID || structured["status"] != workflows.RunStatusSucceeded {
		t.Fatalf("unexpected structuredContent: %#v", structured)
	}
	outObj, _ := structured["output"].(map[string]any)
	if outObj["approved"] != true {
		t.Fatalf("expected output.approved=true in structuredContent, got %#v", outObj)
	}

	// 3. Disabling workflow immediately unregisters tool (zero zombie tools in /api/v1/mcp).
	wf.Enabled = false
	src.Upsert(wf)
	if err := pub.SyncSpace(ctx, wf.OrgID, wf.SpaceID); err != nil {
		t.Fatalf("SyncSpace after disable: %v", err)
	}
	if _, stillExists := rt.Lookup(toolName); stillExists {
		t.Fatalf("zombie tool %q still registered after disabling workflow", toolName)
	}
	_, listAfter := mcpJSONRPCRequest(t, mcpSvc, writerCtx, map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "tools/list",
	})
	afterTools, _ := listAfter["result"].(map[string]any)["tools"].([]any)
	for _, raw := range afterTools {
		if tm, _ := raw.(map[string]any); tm["name"] == toolName {
			t.Fatalf("zombie tool %q still listed on /api/v1/mcp after disable", toolName)
		}
	}
}

func TestWorkflowMCPPublisher_SecurityACLAndAntiIDOR(t *testing.T) {
	ctx := context.Background()
	rt := extruntime.NewToolRegistry()
	wf := workflows.Workflow{
		ID:              "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
		OrgID:           "org-1",
		SpaceID:         "space-secret",
		SpaceSlug:       "finance",
		Name:            "Approve Wire",
		PublishedAsTool: true,
		Enabled:         true,
	}
	src := newStubWorkflowToolSource(wf)
	pub := NewWorkflowMCPPublisher(rt, src, nil, nil)
	pub.SpaceAuth = &stubSpaceAccessChecker{
		allow: map[string]bool{
			"u-allowed:space-secret:write": true,
		},
	}
	defer pub.Close()

	if err := pub.SyncWorkflow(ctx, wf); err != nil {
		t.Fatalf("SyncWorkflow: %v", err)
	}
	toolName, _ := pub.ToolNameForWorkflow(wf.ID)

	// 1. Unauthenticated caller must be denied.
	if _, err := rt.Execute(ctx, extsdk.ToolInvocation{ToolName: toolName}); !errors.Is(err, auth.ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized without principal, got %v", err)
	}

	// 2. Cross-org caller must be denied (anti-IDOR).
	crossOrgCtx := auth.WithPrincipal(ctx, auth.Principal{
		Org:  auth.Organization{ID: "org-2"},
		User: auth.User{ID: "u-allowed", Role: auth.RoleAdmin, Status: auth.StatusActive},
	})
	if _, err := rt.Execute(crossOrgCtx, extsdk.ToolInvocation{ToolName: toolName}); !errors.Is(err, ErrScopeForbidden) {
		t.Fatalf("expected ErrScopeForbidden for cross-org caller, got %v", err)
	}

	// 3. Same-org user lacking space write permission must be denied.
	readOnlyCtx := auth.WithPrincipal(ctx, auth.Principal{
		Org:  auth.Organization{ID: "org-1"},
		User: auth.User{ID: "u-viewer", Role: auth.RoleMember, Status: auth.StatusActive},
	})
	if _, err := rt.Execute(readOnlyCtx, extsdk.ToolInvocation{ToolName: toolName}); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("expected ErrForbidden for unauthorized space member, got %v", err)
	}

	// 4. Authorized same-org space writer succeeds.
	okCtx := auth.WithPrincipal(ctx, auth.Principal{
		Org:  auth.Organization{ID: "org-1"},
		User: auth.User{ID: "u-allowed", Role: auth.RoleMember, Status: auth.StatusActive},
	})
	res, err := rt.Execute(okCtx, extsdk.ToolInvocation{
		ToolName:  toolName,
		Arguments: json.RawMessage(`{"amount":99}`),
	})
	if err != nil || res == nil || res.IsError {
		t.Fatalf("expected authorized call to succeed, got res=%+v err=%v", res, err)
	}
}

func TestWorkflowMCPPublisher_RecursionDepthGuardAndLifecycle(t *testing.T) {
	ctx := context.Background()
	rt := extruntime.NewToolRegistry()
	wf := workflows.Workflow{
		ID:              "22222222-3333-4444-5555-666666666666",
		OrgID:           "org-1",
		SpaceID:         "space-1",
		SpaceSlug:       "eng",
		Name:            "Recursive Worker",
		PublishedAsTool: true,
		Enabled:         true,
	}
	var seenDepth atomic.Int64
	src := newStubWorkflowToolSource(wf)
	src.onTrigger = func(rCtx context.Context, w workflows.Workflow, in workflows.TriggerRunInput) (workflows.WorkflowRunWithNodes, error) {
		seenDepth.Store(int64(in.Depth))
		if nextD, ok := WorkflowCallDepthFromContext(rCtx); !ok || nextD != in.Depth+1 {
			t.Errorf("expected child context depth %d, got %d (ok=%v)", in.Depth+1, nextD, ok)
		}
		return workflows.WorkflowRunWithNodes{
			WorkflowRun: workflows.WorkflowRun{
				ID:         "run-depth",
				WorkflowID: w.ID,
				Status:     workflows.RunStatusSucceeded,
				Depth:      in.Depth,
			},
		}, nil
	}

	pub := NewWorkflowMCPPublisher(rt, src, nil, nil)
	defer pub.Close()
	if err := pub.SyncWorkflow(ctx, wf); err != nil {
		t.Fatalf("SyncWorkflow: %v", err)
	}
	toolName, _ := pub.ToolNameForWorkflow(wf.ID)

	// Depth 3 (at ceiling) succeeds.
	if _, err := rt.Execute(WithWorkflowCallDepth(ctx, 3), extsdk.ToolInvocation{ToolName: toolName}); err != nil {
		t.Fatalf("expected depth=3 to succeed, got %v", err)
	}
	if seenDepth.Load() != 3 {
		t.Fatalf("expected inherited depth=3, got %d", seenDepth.Load())
	}

	// Depth 4 via context is blocked.
	if _, err := rt.Execute(WithWorkflowCallDepth(ctx, 4), extsdk.ToolInvocation{ToolName: toolName}); !errors.Is(err, workflows.ErrMaxDepthExceeded) {
		t.Fatalf("expected ErrMaxDepthExceeded at depth=4, got %v", err)
	}

	// Depth 4 via workflow tool bridge (parent depth=3 -> child depth=4) is blocked.
	bridge := NewCompositeToolRegistry(nil, rt, nil, nil)
	_, err := bridge.InvokeTool(ctx, workflows.StepContext{
		OrgID:                 "org-1",
		SpaceID:               "space-1",
		SpaceSlug:             "eng",
		WorkflowID:            "parent-wf",
		Depth:                 3,
		RunAsServicePrincipal: true,
	}, toolName, json.RawMessage(`{}`))
	if !errors.Is(err, workflows.ErrMaxDepthExceeded) {
		t.Fatalf("expected ErrMaxDepthExceeded via CompositeToolRegistry at parent depth=3, got %v", err)
	}

	// Collision-safe naming + CJK fallback + delete cleanup + race safety.
	wfDup := workflows.Workflow{
		ID:              "99999999-aaaa-bbbb-cccc-dddddddddddd",
		OrgID:           "org-1",
		SpaceID:         "space-1",
		SpaceSlug:       "eng",
		Name:            "Recursive Worker",
		PublishedAsTool: true,
		Enabled:         true,
	}
	wfCJK := workflows.Workflow{
		ID:              "77777777-8888-9999-aaaa-bbbbbbbbbbbb",
		OrgID:           "org-1",
		SpaceID:         "space-1",
		SpaceSlug:       "eng",
		Name:            "财务审批流",
		PublishedAsTool: true,
		Enabled:         true,
	}
	src.Upsert(wfDup)
	src.Upsert(wfCJK)
	if err := pub.SyncSpace(ctx, "org-1", "space-1"); err != nil {
		t.Fatalf("SyncSpace: %v", err)
	}
	dupName, okDup := pub.ToolNameForWorkflow(wfDup.ID)
	cjkName, okCJK := pub.ToolNameForWorkflow(wfCJK.ID)
	if !okDup || dupName == toolName || !strings.HasPrefix(dupName, "wf__eng__") {
		t.Fatalf("expected collision-safe name for duplicate workflow, got %q", dupName)
	}
	if !okCJK || cjkName != "wf__eng__77777777" {
		t.Fatalf("expected shortid fallback wf__eng__77777777, got %q", cjkName)
	}

	// Concurrent sync & execute under -race.
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			if idx%2 == 0 {
				_ = pub.SyncSpace(ctx, "org-1", "space-1")
			} else {
				_, _ = rt.Execute(ctx, extsdk.ToolInvocation{ToolName: toolName})
			}
		}(i)
	}
	wg.Wait()

	// Deleting workflow cleans up tool completely.
	src.Delete(wf.ID)
	if err := pub.SyncWorkflowByID(ctx, wf.ID); err != nil {
		t.Fatalf("SyncWorkflowByID after delete: %v", err)
	}
	if _, still := rt.Lookup(toolName); still {
		t.Fatalf("deleted workflow tool %q still present in registry", toolName)
	}
}

func TestWorkflowMCPPublisher_DiscoveryVisibilityIsolationAndSchemaRefresh(t *testing.T) {
	ctx := context.Background()
	rt := extruntime.NewToolRegistry()
	mcpSvc := compose.NewMCPService(compose.MCPService{
		ToolRegistry:  rt,
		CoreToolsOnly: true,
	})
	defer mcpSvc.Close()

	wf := workflows.Workflow{
		ID:              "44444444-5555-6666-7777-888888888888",
		OrgID:           "org-private",
		SpaceID:         "space-hr",
		SpaceSlug:       "hr",
		Name:            "Payroll Export",
		Description:     "Confidential payroll export v1",
		PublishedAsTool: true,
		Enabled:         true,
		ToolSchema:      json.RawMessage(`{"type":"object","properties":{"month":{"type":"string"}}}`),
	}
	src := newStubWorkflowToolSource(wf)
	pub := NewWorkflowMCPPublisher(rt, src, nil, nil)
	pub.SpaceAuth = &stubSpaceAccessChecker{
		allow: map[string]bool{
			"u-hr-writer:space-hr:write": true,
		},
	}
	defer pub.Close()

	if err := pub.SyncWorkflow(ctx, wf); err != nil {
		t.Fatalf("SyncWorkflow: %v", err)
	}
	toolName, _ := pub.ToolNameForWorkflow(wf.ID)

	hasToolInMCPList := func(callCtx context.Context) (bool, map[string]any) {
		_, resp := mcpJSONRPCRequest(t, mcpSvc, callCtx, map[string]any{
			"jsonrpc": "2.0",
			"id":      10,
			"method":  "tools/list",
		})
		toolsAny, _ := resp["result"].(map[string]any)["tools"].([]any)
		for _, raw := range toolsAny {
			if tm, _ := raw.(map[string]any); tm["name"] == toolName {
				return true, tm
			}
		}
		return false, nil
	}
	hasToolInCatalog := func(callCtx context.Context) bool {
		cat := mcpSvc.BuildCatalog(callCtx, "https://fdbase.local")
		for _, td := range cat.Tools {
			if td.Name == toolName {
				return true
			}
		}
		return false
	}
	bridge := NewCompositeToolRegistry(nil, rt, nil, nil)
	hasToolInNodeCatalog := func(callCtx context.Context, orgID string) bool {
		items, err := bridge.ListUnifiedNodeCatalog(callCtx, CatalogQuery{OrgID: orgID})
		if err != nil {
			return false
		}
		for _, item := range items {
			if item.ToolName == toolName {
				return true
			}
		}
		return false
	}

	// Negative cases: unauthenticated, inactive, cross-Org, and unauthorized same-Org member MUST NOT see private workflow.
	deniedCases := []struct {
		label string
		ctx   context.Context
		orgID string
	}{
		{"unauthenticated", ctx, ""},
		{"inactive-user", auth.WithPrincipal(ctx, auth.Principal{
			Org:  auth.Organization{ID: "org-private"},
			User: auth.User{ID: "u-hr-writer", Role: auth.RoleMember, Status: auth.StatusDisabled},
		}), "org-private"},
		{"cross-org", auth.WithPrincipal(ctx, auth.Principal{
			Org:  auth.Organization{ID: "org-other"},
			User: auth.User{ID: "u-hr-writer", Role: auth.RoleAdmin, Status: auth.StatusActive},
		}), "org-other"},
		{"same-org-no-space-perm", auth.WithPrincipal(ctx, auth.Principal{
			Org:  auth.Organization{ID: "org-private"},
			User: auth.User{ID: "u-outsider", Role: auth.RoleMember, Status: auth.StatusActive},
		}), "org-private"},
	}
	for _, tc := range deniedCases {
		if visible, _ := hasToolInMCPList(tc.ctx); visible {
			t.Fatalf("[%s] leaked private workflow tool %q in /api/v1/mcp tools/list", tc.label, toolName)
		}
		if hasToolInCatalog(tc.ctx) {
			t.Fatalf("[%s] leaked private workflow tool %q in BuildCatalog", tc.label, toolName)
		}
		if hasToolInNodeCatalog(tc.ctx, tc.orgID) {
			t.Fatalf("[%s] leaked private workflow tool %q in ListUnifiedNodeCatalog", tc.label, toolName)
		}
	}

	// Positive case: authorized same-Org space writer sees the tool across all 3 discovery surfaces.
	allowedCtx := auth.WithPrincipal(ctx, auth.Principal{
		Org:  auth.Organization{ID: "org-private"},
		User: auth.User{ID: "u-hr-writer", Role: auth.RoleMember, Status: auth.StatusActive},
	})
	visible, listed := hasToolInMCPList(allowedCtx)
	if !visible || listed["description"] != "Confidential payroll export v1" {
		t.Fatalf("expected authorized writer to see %q v1 in tools/list, got visible=%v listed=%#v", toolName, visible, listed)
	}
	if !hasToolInCatalog(allowedCtx) {
		t.Fatalf("expected authorized writer to see %q in BuildCatalog", toolName)
	}
	if !hasToolInNodeCatalog(allowedCtx, "org-private") {
		t.Fatalf("expected authorized writer to see %q in ListUnifiedNodeCatalog", toolName)
	}

	// In-place update with identical tool name refreshes description & inputSchema on mcp.Server.
	wf.Description = "Confidential payroll export v2"
	wf.ToolSchema = json.RawMessage(`{"type":"object","properties":{"quarter":{"type":"string"}}}`)
	src.Upsert(wf)
	if err := pub.SyncWorkflow(ctx, wf); err != nil {
		t.Fatalf("SyncWorkflow v2: %v", err)
	}
	visible2, listed2 := hasToolInMCPList(allowedCtx)
	if !visible2 || listed2["description"] != "Confidential payroll export v2" {
		t.Fatalf("expected updated description v2 in tools/list, got visible=%v listed=%#v", visible2, listed2)
	}
	inProps, _ := listed2["inputSchema"].(map[string]any)["properties"].(map[string]any)
	if _, hasQuarter := inProps["quarter"]; !hasQuarter {
		t.Fatalf("expected updated inputSchema property quarter, got %#v", listed2["inputSchema"])
	}
}
