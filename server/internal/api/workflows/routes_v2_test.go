package workflows

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/compose"
	"github.com/fdbase/fdbase/server/internal/compose/workflowexec"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	modworkflows "github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestWorkflowsV2ErrorMapperAndNilServicePaths(t *testing.T) {
	cases := []struct {
		err      error
		wantCode int
	}{
		{modworkflows.ErrNodeNotFound, http.StatusNotFound},
		{modworkflows.ErrGraphCycle, http.StatusBadRequest},
		{modworkflows.ErrInvalidGraph, http.StatusBadRequest},
		{modworkflows.ErrCredentialDomainDenied, http.StatusForbidden},
		{modworkflows.ErrSandboxTimeout, http.StatusRequestTimeout},
		{modworkflows.ErrSandboxOOM, http.StatusBadRequest},
		{modworkflows.ErrVaultRequired, http.StatusServiceUnavailable},
	}
	for _, tc := range cases {
		mapped := httpx.MapErr(tc.err)
		statusErr, ok := mapped.(huma.StatusError)
		if !ok || statusErr.GetStatus() != tc.wantCode {
			t.Fatalf("MapErr(%v) = %v, want HTTP %d", tc.err, mapped, tc.wantCode)
		}
	}

	h := &Handler{}
	router := mountWorkflowsUnitRouter(h)

	// Node catalog degrades to built-in catalog when store & provider are nil.
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces/ops/workflows/node-catalog", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"if_else"`) {
		t.Fatalf("GET node-catalog nil expected 200 with built-in nodes, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Credentials list degrades to empty items when Workflows service is nil.
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces/ops/workflow-credentials", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"items":[]`) {
		t.Fatalf("GET workflow-credentials nil expected 200 empty items, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Mutating v2 endpoints return 503 when Workflows service is nil.
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/v1/workflows/wf-1/partial-run", `{"target_node_id":"n1"}`},
		{http.MethodPost, "/api/v1/spaces/ops/workflow-credentials", `{"name":"API","kind":"http_bearer","secret":{"token":"x"}}`},
		{http.MethodDelete, "/api/v1/workflow-credentials/cred-1", ""},
	} {
		var req *http.Request
		if tc.body != "" {
			req = httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
		} else {
			req = httptest.NewRequest(tc.method, tc.path, nil)
		}
		rec = httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s %s nil svc expected 503, got %d body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}

func TestWorkflowsAPI_V2GraphNodeCatalogPartialRunAndCredentialsPG17(t *testing.T) {
	ctx := context.Background()

	h := &Handler{}
	k := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	if err := modworkflows.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("modworkflows.Migrate: %v", err)
	}

	rt := extruntime.NewToolRegistry()
	if _, err := rt.Register("ontology", extsdk.ToolSpec{
		Name:        "ontology_query_invoices",
		Description: "Query invoices from semantic ontology",
		ReadOnly:    true,
		RiskLevel:   extsdk.RiskL0,
	}, func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return &extsdk.ToolResult{Content: "ok", Data: json.RawMessage(`{"count":2}`)}, nil
	}); err != nil {
		t.Fatalf("register ontology tool: %v", err)
	}
	compTools := compose.NewCompositeToolRegistryWithRuntime(rt)

	wfExec := workflowexec.BuildHardenedV2Executor(workflowexec.Deps{
		EventBus:             k.EventBus,
		ToolRegistry:         compTools,
		ExtToolRegistry:      rt,
		Auth:                 k.Auth,
		Store:                k.Store,
		AllowPrivateWebhooks: true,
	})

	mod := modworkflows.NewModule(k.Pool, wfExec, k.EventBus)
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("mod.Start: %v", err)
	}
	t.Cleanup(func() { _ = mod.Stop(context.Background()) })

	wfSvc := mod.Service()
	wfSvc.SetVault(k.Vault)
	wfSvc.SetV2Executor(wfExec)

	h.Auth = k.Auth
	h.Store = k.Store
	h.Workflows = wfSvc
	h.SetNodeCatalog(wfExec.ToolBridge())

	space := k.CreateSpace(t, "wf-v2-ops", "Workflows V2 Ops")
	reader := k.CreateUser(t, "wfv2_reader", "wfv2_reader@test.local", "StrongPass!1234", auth.RoleMember)
	writer := k.CreateUser(t, "wfv2_writer", "wfv2_writer@test.local", "StrongPass!1234", auth.RoleMember)
	outsider := k.CreateUser(t, "wfv2_outsider", "wfv2_outsider@test.local", "StrongPass!1234", auth.RoleMember)
	k.GrantSpaceAccess(t, space.Slug, reader.User.ID, auth.PermRead)
	k.GrantSpaceAccess(t, space.Slug, writer.User.ID, auth.PermWrite)

	// 1. GET /api/v1/spaces/{slug}/workflows/node-catalog (ACL + dynamic Ontology tool merge).
	resp, _ := k.AuthRequest(t, outsider, http.MethodGet, "/api/v1/spaces/"+space.Slug+"/workflows/node-catalog", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider GET node-catalog expected 403, got %d", resp.StatusCode)
	}
	resp, body := k.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+space.Slug+"/workflows/node-catalog", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reader GET node-catalog failed: %d %s", resp.StatusCode, body)
	}
	if !strings.Contains(string(body), `"if_else"`) || !strings.Contains(string(body), `"ontology_query_invoices"`) {
		t.Fatalf("expected built-in + ontology tools in node-catalog, got %s", body)
	}

	// 2. Create v2 DAG workflow with schema_version=2 and graph (omitting steps).
	graphPayload := map[string]any{
		"schema_version": 2,
		"nodes": []map[string]any{
			{"id": "trig", "type": "trigger", "name": "Start", "position": map[string]any{"x": 0, "y": 0}},
			{"id": "n_set", "type": "set", "name": "Prepare", "position": map[string]any{"x": 200, "y": 0}, "config": map[string]any{"values": map[string]any{"tier": "gold"}}},
			{"id": "n_tool", "type": "tool", "name": "Query Invoices", "position": map[string]any{"x": 400, "y": 0}, "config": map[string]any{"tool_name": "ontology_query_invoices", "arguments": map[string]any{}}},
		},
		"edges": []map[string]any{
			{"id": "e1", "source": "trig", "source_handle": "default", "target": "n_set", "target_handle": "default"},
			{"id": "e2", "source": "n_set", "source_handle": "default", "target": "n_tool", "target_handle": "default"},
		},
	}
	resp, body = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+space.Slug+"/workflows", map[string]any{
		"name":           "V2 DAG Workflow",
		"trigger_type":   "manual",
		"schema_version": 2,
		"graph":          graphPayload,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST v2 workflow failed: %d %s", resp.StatusCode, body)
	}
	var createdWf modworkflows.Workflow
	if err := json.Unmarshal(body, &createdWf); err != nil || createdWf.ID == "" || createdWf.SchemaVersion != 2 {
		t.Fatalf("unexpected v2 workflow response: err=%v body=%s", err, body)
	}

	// 3. POST /api/v1/workflows/{id}/partial-run with target_node_id + pin_data (ACL + execution).
	resp, _ = k.AuthRequest(t, reader, http.MethodPost, "/api/v1/workflows/"+createdWf.ID+"/partial-run", map[string]any{
		"target_node_id": "n_set",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader POST partial-run expected 403, got %d", resp.StatusCode)
	}
	resp, body = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/workflows/"+createdWf.ID+"/partial-run", map[string]any{
		"target_node_id": "n_set",
		"pin_data": map[string]any{
			"n_set": map[string]any{"tier": "pinned_platinum"},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("writer POST partial-run failed: %d %s", resp.StatusCode, body)
	}
	if !strings.Contains(string(body), `"pinned_platinum"`) || !strings.Contains(string(body), `"is_partial_run":true`) {
		t.Fatalf("expected pinned output & is_partial_run=true, got %s", body)
	}

	// 4. Credentials CRUD (POST/GET/DELETE) with strict Space ACL and zero plaintext echo.
	secretValue := "sk-live-never-echo-987654321"
	resp, _ = k.AuthRequest(t, reader, http.MethodPost, "/api/v1/spaces/"+space.Slug+"/workflow-credentials", map[string]any{
		"name":   "Denied",
		"kind":   "http_bearer",
		"secret": map[string]any{"token": secretValue},
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader POST workflow-credentials expected 403, got %d", resp.StatusCode)
	}

	resp, body = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+space.Slug+"/workflow-credentials", map[string]any{
		"name":            "Stripe API",
		"slug":            "stripe-api",
		"kind":            "http_bearer",
		"secret":          map[string]any{"token": secretValue},
		"allowed_domains": []string{"api.stripe.com"},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("writer POST workflow-credentials failed: %d %s", resp.StatusCode, body)
	}
	if strings.Contains(string(body), secretValue) {
		t.Fatalf("POST workflow-credentials leaked plaintext secret: %s", body)
	}
	var createdCred modworkflows.Credential
	if err := json.Unmarshal(body, &createdCred); err != nil || createdCred.ID == "" {
		t.Fatalf("unexpected credential response: err=%v body=%s", err, body)
	}

	// List credentials: outsider forbidden, reader allowed, zero plaintext echo.
	resp, _ = k.AuthRequest(t, outsider, http.MethodGet, "/api/v1/spaces/"+space.Slug+"/workflow-credentials", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider GET workflow-credentials expected 403, got %d", resp.StatusCode)
	}
	resp, body = k.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+space.Slug+"/workflow-credentials", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reader GET workflow-credentials failed: %d %s", resp.StatusCode, body)
	}
	if strings.Contains(string(body), secretValue) || !strings.Contains(string(body), `"stripe-api"`) {
		t.Fatalf("unexpected GET workflow-credentials body: %s", body)
	}

	// Delete credential: reader forbidden, writer succeeds.
	resp, _ = k.AuthRequest(t, reader, http.MethodDelete, "/api/v1/workflow-credentials/"+createdCred.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader DELETE workflow-credentials expected 403, got %d", resp.StatusCode)
	}
	resp, body = k.AuthRequest(t, writer, http.MethodDelete, "/api/v1/workflow-credentials/"+createdCred.ID, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), createdCred.ID) {
		t.Fatalf("writer DELETE workflow-credentials failed: %d %s", resp.StatusCode, body)
	}

	// 5. Security regression: PartialRunWorkflow must reject cross-space and cross-workflow base_run_id (IDOR).
	secretSpaceA := k.CreateSpace(t, "wf-v2-secret-a", "Confidential Space A")
	writerA := k.CreateUser(t, "wfv2_writer_a", "wfv2_writer_a@test.local", "StrongPass!1234", auth.RoleMember)
	k.GrantSpaceAccess(t, secretSpaceA.Slug, writerA.User.ID, auth.PermWrite)

	const spaceACanary = "CONFIDENTIAL_SPACE_A_CANARY_999"
	const otherWfCanary = "OTHER_WORKFLOW_SAME_SPACE_CANARY_888"

	graphA := map[string]any{
		"schema_version": 2,
		"nodes": []map[string]any{
			{"id": "trig", "type": "trigger", "name": "Start", "position": map[string]any{"x": 0, "y": 0}},
			{"id": "n_set", "type": "set", "name": "Secret", "position": map[string]any{"x": 200, "y": 0}, "config": map[string]any{"values": map[string]any{"secret": spaceACanary}}},
		},
		"edges": []map[string]any{
			{"id": "e1", "source": "trig", "source_handle": "default", "target": "n_set", "target_handle": "default"},
		},
	}
	resp, body = k.AuthRequest(t, writerA, http.MethodPost, "/api/v1/spaces/"+secretSpaceA.Slug+"/workflows", map[string]any{
		"name":           "Confidential Workflow A",
		"trigger_type":   "manual",
		"schema_version": 2,
		"graph":          graphA,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create workflow A failed: %d %s", resp.StatusCode, body)
	}
	var wfA modworkflows.Workflow
	if err := json.Unmarshal(body, &wfA); err != nil || wfA.ID == "" {
		t.Fatalf("unmarshal workflow A failed: %v %s", err, body)
	}
	resp, body = k.AuthRequest(t, writerA, http.MethodPost, "/api/v1/workflows/"+wfA.ID+"/trigger", map[string]any{
		"trigger_event": map[string]any{"secret": spaceACanary},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("trigger workflow A failed: %d %s", resp.StatusCode, body)
	}
	var runA modworkflows.WorkflowRunWithNodes
	if err := json.Unmarshal(body, &runA); err != nil || runA.ID == "" {
		t.Fatalf("unmarshal run A failed: %v %s", err, body)
	}

	// Space B writer (no access to Space A) must get 404 and zero canary leakage when passing runA.ID as base_run_id.
	resp, body = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/workflows/"+createdWf.ID+"/partial-run", map[string]any{
		"target_node_id": "n_tool",
		"base_run_id":    runA.ID,
	})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("cross-space base_run_id expected 404, got %d body=%s", resp.StatusCode, body)
	}
	if strings.Contains(string(body), spaceACanary) {
		t.Fatalf("cross-space base_run_id leaked Space A data: %s", body)
	}

	// Different workflow in the SAME space must also be rejected with 404.
	graphB2 := map[string]any{
		"schema_version": 2,
		"nodes": []map[string]any{
			{"id": "trig", "type": "trigger", "name": "Start", "position": map[string]any{"x": 0, "y": 0}},
			{"id": "n_set", "type": "set", "name": "Other", "position": map[string]any{"x": 200, "y": 0}, "config": map[string]any{"values": map[string]any{"secret": otherWfCanary}}},
		},
		"edges": []map[string]any{
			{"id": "e1", "source": "trig", "source_handle": "default", "target": "n_set", "target_handle": "default"},
		},
	}
	resp, body = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+space.Slug+"/workflows", map[string]any{
		"name":           "Other Workflow In Same Space",
		"trigger_type":   "manual",
		"schema_version": 2,
		"graph":          graphB2,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create workflow B2 failed: %d %s", resp.StatusCode, body)
	}
	var wfB2 modworkflows.Workflow
	if err := json.Unmarshal(body, &wfB2); err != nil || wfB2.ID == "" {
		t.Fatalf("unmarshal workflow B2 failed: %v %s", err, body)
	}
	resp, body = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/workflows/"+wfB2.ID+"/trigger", map[string]any{
		"trigger_event": map[string]any{"secret": otherWfCanary},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("trigger workflow B2 failed: %d %s", resp.StatusCode, body)
	}
	var runB2 modworkflows.WorkflowRunWithNodes
	if err := json.Unmarshal(body, &runB2); err != nil || runB2.ID == "" {
		t.Fatalf("unmarshal run B2 failed: %v %s", err, body)
	}
	resp, body = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/workflows/"+createdWf.ID+"/partial-run", map[string]any{
		"target_node_id": "n_tool",
		"base_run_id":    runB2.ID,
	})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("cross-workflow base_run_id expected 404, got %d body=%s", resp.StatusCode, body)
	}
	if strings.Contains(string(body), otherWfCanary) {
		t.Fatalf("cross-workflow base_run_id leaked other workflow data: %s", body)
	}

	// 6. POST /api/v1/spaces/{slug}/workflows/import/dify (ACL, dry-run diagnostics, and persist).
	sampleDifyYAML := `version: "0.7.0"
kind: app
app:
  name: Imported Dify RAG Flow
  mode: workflow
  description: Dify YAML import E2E test
workflow:
  graph:
    nodes:
      - id: s1
        position: { x: 0, y: 0 }
        data: { type: start, title: Start }
      - id: k1
        position: { x: 200, y: 0 }
        data: { type: knowledge-retrieval, title: KB Lookup, query_variable_selector: [s1, query], dataset_ids: ["enc-1"] }
      - id: l1
        position: { x: 400, y: 0 }
        data:
          type: llm
          title: Answer
          model: { provider: openai, name: gpt-4o-mini }
          prompt_template:
            - { role: user, text: "Context: {{#k1.result#}}" }
      - id: e1
        position: { x: 600, y: 0 }
        data: { type: end, title: End }
    edges:
      - { id: ed1, source: s1, target: k1 }
      - { id: ed2, source: k1, target: l1 }
      - { id: ed3, source: l1, target: e1 }
`
	// Reader cannot import (PermWrite required).
	resp, _ = k.AuthRequest(t, reader, http.MethodPost, "/api/v1/spaces/"+space.Slug+"/workflows/import/dify", map[string]any{
		"yaml":    sampleDifyYAML,
		"dry_run": true,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader POST import/dify expected 403, got %d", resp.StatusCode)
	}
	// Dry-run returns diagnostics without persisting.
	resp, body = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+space.Slug+"/workflows/import/dify", map[string]any{
		"yaml":    sampleDifyYAML,
		"dry_run": true,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("writer POST import/dify dry_run failed: %d %s", resp.StatusCode, body)
	}
	var dryImportResp struct {
		DryRun   bool                          `json:"dry_run"`
		Result   modworkflows.DifyImportResult `json:"result"`
		Workflow *modworkflows.Workflow        `json:"workflow"`
	}
	if err := json.Unmarshal(body, &dryImportResp); err != nil || !dryImportResp.DryRun || dryImportResp.Workflow != nil {
		t.Fatalf("unexpected dry_run import response: err=%v body=%s", err, body)
	}
	if dryImportResp.Result.MappedNodes != 4 || dryImportResp.Result.TotalNodes != 4 || len(dryImportResp.Result.MissingKnowledgeBases) != 1 {
		t.Fatalf("unexpected dry_run diagnostics: %+v", dryImportResp.Result)
	}

	// Oversized YAML (> 2 MiB) is rejected.
	resp, _ = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+space.Slug+"/workflows/import/dify", map[string]any{
		"yaml":    strings.Repeat("x", modworkflows.MaxDifyYAMLBytes+10),
		"dry_run": true,
	})
	if resp.StatusCode != http.StatusRequestEntityTooLarge && resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("oversized YAML expected 413/400, got %d", resp.StatusCode)
	}

	// Non-dry-run persists a Workflow v2 record.
	resp, body = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+space.Slug+"/workflows/import/dify", map[string]any{
		"yaml":    sampleDifyYAML,
		"name":    "Custom Imported Dify Flow",
		"dry_run": false,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("writer POST import/dify persist failed: %d %s", resp.StatusCode, body)
	}
	var persistImportResp struct {
		DryRun   bool                          `json:"dry_run"`
		Result   modworkflows.DifyImportResult `json:"result"`
		Workflow *modworkflows.Workflow        `json:"workflow"`
	}
	if err := json.Unmarshal(body, &persistImportResp); err != nil || persistImportResp.DryRun || persistImportResp.Workflow == nil {
		t.Fatalf("unexpected persist import response: err=%v body=%s", err, body)
	}
	if persistImportResp.Workflow.SchemaVersion != 2 || persistImportResp.Workflow.Name != "Custom Imported Dify Flow" || persistImportResp.Workflow.Graph == nil {
		t.Fatalf("unexpected persisted v2 workflow: %+v", persistImportResp.Workflow)
	}
}

func TestWorkflowsV2_Phase3N8nImportOpenAPIPreviewAndMCPHooks(t *testing.T) {
	h := &Handler{}
	router := mountWorkflowsUnitRouter(h)

	sampleN8n := `{
		"name": "Lead Enrichment",
		"nodes": [
			{"id": "1", "name": "Webhook", "type": "n8n-nodes-base.webhook", "position": [0, 0], "parameters": {"path": "leads"}},
			{"id": "2", "name": "Fetch CRM", "type": "n8n-nodes-base.httpRequest", "position": [220, 0], "parameters": {"url": "https://api.example.com/leads", "method": "GET"}},
			{"id": "3", "name": "AI Agent", "type": "@n8n/n8n-nodes-langchain.agent", "position": [440, 0], "parameters": {}}
		],
		"connections": {
			"Webhook": {"main": [[{"node": "Fetch CRM", "type": "main", "index": 0}]]},
			"Fetch CRM": {"main": [[{"node": "AI Agent", "type": "main", "index": 0}]]}
		}
	}`

	// 1. n8n import dry-run succeeds without DB and flags LangChain node.
	bodyBytes, _ := json.Marshal(map[string]any{"json": sampleN8n, "dry_run": true})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/spaces/ops/workflows/import/n8n", strings.NewReader(string(bodyBytes)))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST import/n8n dry_run expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	var n8nResp struct {
		DryRun bool                         `json:"dry_run"`
		Result modworkflows.N8nImportResult `json:"result"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &n8nResp); err != nil || !n8nResp.DryRun {
		t.Fatalf("unexpected import/n8n response: err=%v body=%s", err, rec.Body.String())
	}
	if n8nResp.Result.TotalNodes != 3 || len(n8nResp.Result.UnsupportedNodes) == 0 {
		t.Fatalf("expected 3 nodes and LangChain unsupported diagnostic, got %+v", n8nResp.Result)
	}

	// 2. n8n import non-dry-run with nil Workflows service returns 503.
	bodyBytes, _ = json.Marshal(map[string]any{"json": sampleN8n, "dry_run": false})
	req = httptest.NewRequest(http.MethodPost, "/api/v1/spaces/ops/workflows/import/n8n", strings.NewReader(string(bodyBytes)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("POST import/n8n nil svc expected 503, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 3. Oversized n8n JSON (> 2 MiB) returns 413.
	bigBody, _ := json.Marshal(map[string]any{"json": strings.Repeat("a", modworkflows.MaxN8nJSONBytes+16), "dry_run": true})
	req = httptest.NewRequest(http.MethodPost, "/api/v1/spaces/ops/workflows/import/n8n", strings.NewReader(string(bigBody)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusRequestEntityTooLarge && rec.Code != http.StatusBadRequest {
		t.Fatalf("oversized n8n JSON expected 413/400, got %d", rec.Code)
	}

	// 4. OpenAPI 3.0 YAML preview extracts declarative operations.
	sampleOpenAPI := `openapi: 3.0.3
info:
  title: CRM API
  version: 1.0.0
servers:
  - url: https://api.example.com/v1
paths:
  /customers/{id}:
    get:
      operationId: getCustomer
      summary: Fetch customer by ID
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      responses:
        '200':
          description: ok
`
	oapiBody, _ := json.Marshal(map[string]any{"spec": sampleOpenAPI, "slug_prefix": "crm"})
	req = httptest.NewRequest(http.MethodPost, "/api/v1/spaces/ops/workflows/openapi/preview", strings.NewReader(string(oapiBody)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST openapi/preview expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	var oapiResp modworkflows.OpenAPIConnectorPreview
	if err := json.Unmarshal(rec.Body.Bytes(), &oapiResp); err != nil {
		t.Fatalf("unmarshal openapi/preview: %v", err)
	}
	if len(oapiResp.Operations) != 1 || oapiResp.Operations[0].OperationID != "getCustomer" {
		t.Fatalf("unexpected OpenAPI preview operations: %+v", oapiResp)
	}

	// 5. OpenAPI oversized spec (> 2 MiB) returns 413.
	bigSpec, _ := json.Marshal(map[string]any{"spec": strings.Repeat("x", modworkflows.MaxOpenAPISpecBytes+16)})
	req = httptest.NewRequest(http.MethodPost, "/api/v1/spaces/ops/workflows/openapi/preview", strings.NewReader(string(bigSpec)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusRequestEntityTooLarge && rec.Code != http.StatusBadRequest {
		t.Fatalf("oversized OpenAPI spec expected 413/400, got %d", rec.Code)
	}

	// 6. MCP publisher hook delegation on Handler.
	rt := extruntime.NewToolRegistry()
	pub := workflowexec.NewWorkflowMCPPublisher(rt, nil, nil, nil)
	h.SetMCPPublisher(pub)
	wf := modworkflows.Workflow{
		ID:              "33333333-4444-5555-6666-777777777777",
		OrgID:           "org-1",
		SpaceID:         "sp-1",
		SpaceSlug:       "ops",
		Name:            "Order Router",
		PublishedAsTool: true,
		Enabled:         true,
	}
	h.syncWorkflowMCP(context.Background(), wf)
	if _, ok := rt.Lookup("wf__ops__order_router"); !ok {
		t.Fatalf("expected wf__ops__order_router registered via handler sync hook")
	}
	h.unregisterWorkflowMCP(wf.ID)
	if _, still := rt.Lookup("wf__ops__order_router"); still {
		t.Fatalf("expected wf__ops__order_router removed via handler unregister hook")
	}
}
