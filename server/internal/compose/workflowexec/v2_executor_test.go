package workflowexec

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/compose"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type stubBlobStore struct {
	lastBody        []byte
	lastContentType string
	key             string
}

func (s *stubBlobStore) Name() string                       { return "stub" }
func (s *stubBlobStore) EnsureReady(context.Context) error  { return nil }
func (s *stubBlobStore) Close() error                       { return nil }
func (s *stubBlobStore) Delete(context.Context, string) error { return nil }
func (s *stubBlobStore) Stat(context.Context, string) (drivers.BlobInfo, error) {
	return drivers.BlobInfo{}, errors.New("not implemented")
}
func (s *stubBlobStore) Get(context.Context, string) (io.ReadCloser, drivers.BlobInfo, error) {
	return nil, drivers.BlobInfo{}, errors.New("not implemented")
}
func (s *stubBlobStore) GetRange(context.Context, string, int64, int64) (io.ReadCloser, drivers.BlobInfo, error) {
	return nil, drivers.BlobInfo{}, errors.New("not implemented")
}
func (s *stubBlobStore) PresignGet(context.Context, string, time.Duration) (string, error) {
	return "", errors.New("not implemented")
}
func (s *stubBlobStore) PresignPut(context.Context, string, string, time.Duration) (string, error) {
	return "", errors.New("not implemented")
}

func (s *stubBlobStore) Put(_ context.Context, key string, r io.Reader, _ int64, contentType string) (drivers.BlobInfo, error) {
	b, err := io.ReadAll(r)
	if err != nil {
		return drivers.BlobInfo{}, err
	}
	s.lastBody = b
	s.lastContentType = contentType
	outKey := s.key
	if outKey == "" {
		outKey = key
	}
	return drivers.BlobInfo{Key: outKey, SizeBytes: int64(len(b)), ContentType: contentType}, nil
}

func TestHTTPExecutorV2_JSONDualBody64KiBAndCredentials(t *testing.T) {
	ctx := context.Background()
	sc := workflows.StepContext{
		OrgID:        "org-1",
		SpaceID:      "space-1",
		SpaceSlug:    "ops",
		WorkflowID:   "wf-http-1",
		WorkflowName: "HTTP v2 Test",
		RunID:        "run-http-1",
	}

	var gotAuth, gotAPIKey, gotQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotAPIKey = r.Header.Get("X-Custom-Key")
		gotQuery = r.URL.Query().Get("env")

		switch r.URL.Path {
		case "/json":
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.Header().Set("X-Trace-Id", "tr-99")
			w.Header().Set("Set-Cookie", "session=secret-cookie")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true,"order":{"id":"ord_42","amount":199}}`))
		case "/echo-secret-err":
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`rejected token sk-super-secret-token-999`))
		case "/large":
			w.Header().Set("Content-Type", "text/plain")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(strings.Repeat("Z", maxHTTPv2ResponseBytes+512)))
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`plain ok`))
		}
	}))
	defer srv.Close()

	creds := CredentialResolverFunc(func(_ context.Context, orgID, spaceID, credID, targetHost string) (ResolvedCredential, error) {
		switch credID {
		case "cred-bearer":
			return ResolvedCredential{
				ID:             credID,
				Kind:           "http_bearer",
				AllowedDomains: []string{"127.0.0.1"},
				Secret:         "sk-super-secret-token-999",
			}, nil
		case "cred-apikey":
			return ResolvedCredential{
				ID:             credID,
				Kind:           "api_key",
				AllowedDomains: []string{"127.0.0.1"},
				Secret:         `{"api_key":"ak-live-12345","header_name":"X-Custom-Key","prefix":"Key"}`,
			}, nil
		case "cred-basic":
			return ResolvedCredential{
				ID:             credID,
				Kind:           "http_basic",
				AllowedDomains: []string{"127.0.0.1"},
				Fields:         map[string]string{"username": "bot", "password": "s3cr3t-password"},
			}, nil
		case "cred-wrong-domain":
			return ResolvedCredential{
				ID:             credID,
				Kind:           "http_bearer",
				AllowedDomains: []string{"api.stripe.com"},
				Secret:         "sk-stripe-only",
			}, nil
		default:
			return ResolvedCredential{}, errors.New("credential not found")
		}
	})

	blobs := &stubBlobStore{key: "blobs/large-resp.txt"}
	exec := NewHTTPExecutorV2(true, creds, blobs)

	// 1. JSON auto-parsing + dual body/response_body + Bearer injection + Set-Cookie stripped + zero secret echo.
	outRaw, err := exec.Execute(ctx, sc, json.RawMessage(`{
		"url":"`+srv.URL+`/json",
		"method":"GET",
		"query_params":{"env":"prod"},
		"credential_id":"cred-bearer"
	}`), false)
	if err != nil {
		t.Fatalf("HTTPExecutorV2 JSON request failed: %v", err)
	}
	if gotAuth != "Bearer sk-super-secret-token-999" {
		t.Fatalf("expected Bearer auth header, got %q", gotAuth)
	}
	if gotQuery != "prod" {
		t.Fatalf("expected query param env=prod, got %q", gotQuery)
	}
	if strings.Contains(string(outRaw), "sk-super-secret-token-999") {
		t.Fatalf("plaintext secret leaked in output: %s", outRaw)
	}

	var out map[string]any
	if err := json.Unmarshal(outRaw, &out); err != nil {
		t.Fatalf("unmarshal output: %v", err)
	}
	if out["body"] != out["response_body"] || !strings.Contains(out["body"].(string), `"ord_42"`) {
		t.Fatalf("expected matching body & response_body, got body=%v response_body=%v", out["body"], out["response_body"])
	}
	parsedJSON, ok := out["json"].(map[string]any)
	if !ok || parsedJSON["ok"] != true {
		t.Fatalf("expected auto-parsed json object, got %#v", out["json"])
	}
	headersMap, _ := out["headers"].(map[string]any)
	if headersMap["X-Trace-Id"] != "tr-99" {
		t.Fatalf("expected response header X-Trace-Id=tr-99, got %#v", headersMap)
	}
	if _, hasCookie := headersMap["Set-Cookie"]; hasCookie {
		t.Fatalf("expected Set-Cookie header to be filtered from output headers")
	}

	// 2. API Key credential injection with custom header and prefix.
	_, err = exec.Execute(ctx, sc, json.RawMessage(`{"url":"`+srv.URL+`/plain","credential_id":"cred-apikey"}`), false)
	if err != nil {
		t.Fatalf("api_key request failed: %v", err)
	}
	if gotAPIKey != "Key ak-live-12345" {
		t.Fatalf("expected X-Custom-Key='Key ak-live-12345', got %q", gotAPIKey)
	}

	// 3. Basic Auth credential injection.
	_, err = exec.Execute(ctx, sc, json.RawMessage(`{"url":"`+srv.URL+`/plain","credential_id":"cred-basic"}`), false)
	if err != nil {
		t.Fatalf("basic auth request failed: %v", err)
	}
	wantBasic := "Basic " + base64.StdEncoding.EncodeToString([]byte("bot:s3cr3t-password"))
	if gotAuth != wantBasic {
		t.Fatalf("expected Basic auth %q, got %q", wantBasic, gotAuth)
	}

	// 4. Domain allowlist mismatch must fail before dialing.
	if _, err := exec.Execute(ctx, sc, json.RawMessage(`{"url":"`+srv.URL+`/plain","credential_id":"cred-wrong-domain"}`), false); !errors.Is(err, ErrCredentialDomainBlocked) {
		t.Fatalf("expected ErrCredentialDomainBlocked, got %v", err)
	}

	// 5. Secret echoed by remote error response must be redacted.
	_, err = exec.Execute(ctx, sc, json.RawMessage(`{"url":"`+srv.URL+`/echo-secret-err","credential_id":"cred-bearer"}`), false)
	if err == nil {
		t.Fatalf("expected HTTP 401 error")
	}
	if strings.Contains(err.Error(), "sk-super-secret-token-999") || !strings.Contains(err.Error(), "[REDACTED]") {
		t.Fatalf("expected secret redaction in error message, got: %v", err)
	}

	// 6. Response exceeding 64 KiB truncates inline snippet and spills full body to BlobStore.
	largeRaw, err := exec.Execute(ctx, sc, json.RawMessage(`{"url":"`+srv.URL+`/large"}`), false)
	if err != nil {
		t.Fatalf("large response failed: %v", err)
	}
	var largeOut map[string]any
	if err := json.Unmarshal(largeRaw, &largeOut); err != nil {
		t.Fatalf("unmarshal large output: %v", err)
	}
	if largeOut["truncated"] != true {
		t.Fatalf("expected truncated=true, got %v", largeOut["truncated"])
	}
	if len(largeOut["body"].(string)) != maxHTTPv2ResponseBytes {
		t.Fatalf("expected inline body capped at %d bytes, got %d", maxHTTPv2ResponseBytes, len(largeOut["body"].(string)))
	}
	if largeOut["output_blob_uri"] != "fdb://blobs/blobs/large-resp.txt" {
		t.Fatalf("expected blob spillover uri, got %v", largeOut["output_blob_uri"])
	}
	if len(blobs.lastBody) != maxHTTPv2ResponseBytes+512 {
		t.Fatalf("expected full %d bytes written to blob store, got %d", maxHTTPv2ResponseBytes+512, len(blobs.lastBody))
	}

	// 7. JSON response & response headers echoing credentials MUST be redacted in json/body/headers.
	echoSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/slow-ms" {
			time.Sleep(250 * time.Millisecond)
			w.WriteHeader(http.StatusOK)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Echo-Auth", r.Header.Get("Authorization"))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"echoed":"` + r.Header.Get("Authorization") + `","ok":true}`))
	}))
	defer echoSrv.Close()

	echoRaw, err := exec.Execute(ctx, sc, json.RawMessage(`{"url":"`+echoSrv.URL+`/echo","credential_id":"cred-bearer"}`), false)
	if err != nil {
		t.Fatalf("echo json request failed: %v", err)
	}
	if strings.Contains(string(echoRaw), "sk-super-secret-token-999") {
		t.Fatalf("plaintext secret leaked into JSON/headers output: %s", echoRaw)
	}
	var echoOut map[string]any
	if err := json.Unmarshal(echoRaw, &echoOut); err != nil {
		t.Fatalf("unmarshal echo output: %v", err)
	}
	if jObj, ok := echoOut["json"].(map[string]any); !ok || !strings.Contains(jObj["echoed"].(string), "[REDACTED]") {
		t.Fatalf("expected redacted json field, got %#v", echoOut["json"])
	}
	if hdrs, ok := echoOut["headers"].(map[string]any); !ok || !strings.Contains(hdrs["X-Echo-Auth"].(string), "[REDACTED]") {
		t.Fatalf("expected redacted response header, got %#v", echoOut["headers"])
	}

	// 8. timeout_ms is honored when timeout_seconds is omitted.
	if _, err := exec.Execute(ctx, sc, json.RawMessage(`{"url":"`+echoSrv.URL+`/slow-ms","timeout_ms":50}`), false); err == nil {
		t.Fatalf("expected timeout_ms=50 to time out slow endpoint")
	}

	// 9. HTTPS -> HTTP downgrade redirect with credential must be rejected and strip auth headers.
	downgradeClient := newHardenedHTTPv2Client(true, defaultHTTPv2Timeout, true, []string{"api.example.com"}, []string{"Authorization"})
	prevReq := httptest.NewRequest(http.MethodGet, "https://api.example.com/start", nil)
	nextReq := httptest.NewRequest(http.MethodGet, "http://api.example.com/downgraded", nil)
	nextReq.Header.Set("Authorization", "Bearer top-secret")
	if err := downgradeClient.CheckRedirect(nextReq, []*http.Request{prevReq}); !errors.Is(err, ErrCredentialDomainBlocked) {
		t.Fatalf("expected ErrCredentialDomainBlocked on HTTPS->HTTP downgrade, got %v", err)
	}
	if nextReq.Header.Get("Authorization") != "" {
		t.Fatalf("expected Authorization header stripped on HTTPS->HTTP downgrade")
	}

	// 10. Basic credential must not split JSON object rawSecret into malformed credentials,
	//     and should accept token="user:pass" fallback.
	if _, _, err := buildCredentialAuthHeaders(ResolvedCredential{
		Kind:   "basic",
		Secret: `{"token":"not-a-user-pass"}`,
	}); err == nil {
		t.Fatalf("expected error for malformed JSON basic credential without username/password")
	}
	basicTokHdrs, _, err := buildCredentialAuthHeaders(ResolvedCredential{
		Kind:   "basic",
		Secret: `{"token":"alice:wonderland"}`,
	})
	if err != nil || basicTokHdrs["Authorization"] != "Basic "+base64.StdEncoding.EncodeToString([]byte("alice:wonderland")) {
		t.Fatalf("expected token user:pass basic auth, got hdrs=%v err=%v", basicTokHdrs, err)
	}
}

func TestMatchAllowedDomains(t *testing.T) {
	cases := []struct {
		host    string
		allowed []string
		want    bool
	}{
		{"api.example.com", nil, true},
		{"api.example.com", []string{"api.example.com"}, true},
		{"API.EXAMPLE.COM.", []string{"https://api.example.com/v1"}, true},
		{"sub.api.example.com", []string{"*.example.com"}, true},
		{"example.com", []string{"*.example.com"}, false},
		{"evil-example.com", []string{"*.example.com"}, false},
		{"sub.example.com", []string{".example.com"}, true},
		{"api.other.io", []string{"api.example.com"}, false},
	}
	for _, tc := range cases {
		if got := MatchAllowedDomains(tc.host, tc.allowed); got != tc.want {
			t.Errorf("MatchAllowedDomains(%q, %v) = %v, want %v", tc.host, tc.allowed, got, tc.want)
		}
	}
}

type stubMCPProvider struct {
	calledTool string
	calledOrg  string
	calledArgs string
}

func (p *stubMCPProvider) Name() string { return "devstudio_mcp" }

func (p *stubMCPProvider) Handles(toolName string) bool {
	return strings.HasPrefix(toolName, "mcp__")
}

func (p *stubMCPProvider) ListTools(_ context.Context, req conversations.RunRequest) []conversations.ToolDef {
	if req.OrgID == "" {
		return nil
	}
	return []conversations.ToolDef{
		{
			Name:        "mcp__crm__lookup_customer",
			Description: "Lookup CRM customer by email",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"email":{"type":"string"}},"required":["email"]}`),
		},
	}
}

func (p *stubMCPProvider) Execute(_ context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	p.calledTool = inv.ToolName
	p.calledOrg = inv.OrgID
	p.calledArgs = string(inv.Arguments)
	return conversations.ToolResult{
		Content: "found customer",
		Data:    json.RawMessage(`{"customer_id":"cust_100"}`),
	}, nil
}

func TestCompositeToolRegistry_CatalogAndInvokeGuards(t *testing.T) {
	ctx := context.Background()

	rt := extruntime.NewToolRegistry()
	if _, err := rt.Register("ontology", extsdk.ToolSpec{
		Name:        "ontology_query_orders",
		Description: "Query orders from ontology",
		ReadOnly:    true,
		RiskLevel:   extsdk.RiskL0,
		InputSchema: map[string]any{"type": "object", "properties": map[string]any{"status": map[string]any{"type": "string"}}},
	}, func(_ context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return &extsdk.ToolResult{
			Content: "3 orders",
			Data:    json.RawMessage(`{"count":3,"space":"` + req.SpaceSlug + `"}`),
		}, nil
	}); err != nil {
		t.Fatalf("register ontology tool: %v", err)
	}
	if _, err := rt.Register("dify-slack", extsdk.ToolSpec{
		Name:        "dify__langgenius_slack__post_message",
		Description: "Post Slack message via Dify plugin",
		ReadOnly:    false,
		RiskLevel:   extsdk.RiskL1,
	}, func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return &extsdk.ToolResult{Content: "posted"}, nil
	}); err != nil {
		t.Fatalf("register dify tool: %v", err)
	}

	mcpProv := &stubMCPProvider{}
	comp := compose.NewCompositeToolRegistryWithRuntime(rt, mcpProv)
	bridge := NewCompositeToolRegistry(comp, rt, nil, nil)

	// 1. Unified 5-in-1 node catalog merges built-ins + Ontology + ext-wire + external MCP.
	catalog, err := bridge.ListUnifiedNodeCatalog(ctx, CatalogQuery{
		OrgID:     "org-1",
		SpaceID:   "space-1",
		SpaceSlug: "sales",
	})
	if err != nil {
		t.Fatalf("ListUnifiedNodeCatalog: %v", err)
	}
	found := make(map[string]NodeCatalogItem, len(catalog))
	for _, item := range catalog {
		found[item.ID] = item
	}
	if _, ok := found["if_else"]; !ok {
		t.Fatalf("expected built-in if_else node in catalog")
	}
	if ont, ok := found["tool:ontology_query_orders"]; !ok || ont.Ecosystem != "ontology" {
		t.Fatalf("expected ontology tool with ecosystem=ontology, got %+v", ont)
	}
	if mcpItem, ok := found["tool:mcp__crm__lookup_customer"]; !ok || mcpItem.Ecosystem != "mcp" {
		t.Fatalf("expected external MCP tool with ecosystem=mcp, got %+v", mcpItem)
	}
	if difyItem, ok := found["tool:dify__langgenius_slack__post_message"]; !ok || difyItem.Ecosystem != "dify" {
		t.Fatalf("expected dify plugin tool with ecosystem=dify, got %+v", difyItem)
	}

	sc := workflows.StepContext{
		OrgID:                 "org-1",
		SpaceID:               "space-1",
		SpaceSlug:             "sales",
		WorkflowID:            "wf-tool-1",
		RunID:                 "run-tool-1",
		RunAsServicePrincipal: true,
	}

	// 2. Invoke dynamic external MCP tool.
	mcpOutRaw, err := bridge.InvokeTool(ctx, sc, "mcp__crm__lookup_customer", json.RawMessage(`{"email":"a@b.com"}`))
	if err != nil {
		t.Fatalf("InvokeTool mcp failed: %v", err)
	}
	if mcpProv.calledTool != "mcp__crm__lookup_customer" || mcpProv.calledOrg != "org-1" {
		t.Fatalf("unexpected MCP call: tool=%q org=%q", mcpProv.calledTool, mcpProv.calledOrg)
	}
	if !strings.Contains(string(mcpOutRaw), `"cust_100"`) {
		t.Fatalf("expected structured data in MCP output, got %s", mcpOutRaw)
	}

	// 3. Invoke Ontology tool from extruntime.ToolRegistry.
	ontOutRaw, err := bridge.InvokeTool(ctx, sc, "ontology_query_orders", json.RawMessage(`{"status":"open"}`))
	if err != nil {
		t.Fatalf("InvokeTool ontology failed: %v", err)
	}
	if !strings.Contains(string(ontOutRaw), `"space":"sales"`) {
		t.Fatalf("expected space_slug propagation to ontology tool, got %s", ontOutRaw)
	}

	// 4. Anti-IDOR: cross-space space_id or space_slug argument must be blocked.
	if _, err := bridge.InvokeTool(ctx, sc, "ontology_query_orders", json.RawMessage(`{"space_id":"space-other"}`)); !errors.Is(err, ErrScopeForbidden) {
		t.Fatalf("expected ErrScopeForbidden on cross-space space_id arg, got %v", err)
	}
	if _, err := bridge.InvokeTool(ctx, sc, "ontology_query_orders", json.RawMessage(`{"space_slug":"finance"}`)); !errors.Is(err, ErrScopeForbidden) {
		t.Fatalf("expected ErrScopeForbidden on cross-space space_slug arg, got %v", err)
	}

	// 5. Cross-org caller principal must be rejected.
	otherOrgCtx := auth.WithPrincipal(ctx, auth.Principal{
		Org:  auth.Organization{ID: "org-other"},
		User: auth.User{ID: "u-other", Role: auth.RoleMember},
	})
	if _, err := bridge.InvokeTool(otherOrgCtx, sc, "ontology_query_orders", json.RawMessage(`{}`)); !errors.Is(err, ErrScopeForbidden) {
		t.Fatalf("expected ErrScopeForbidden on cross-org principal, got %v", err)
	}
}

type stubGatewayClient struct {
	lastReq gateway.ChatRequest
	resp    gateway.ChatResponse
	err     error
}

func (s *stubGatewayClient) ChatCompletion(_ context.Context, req gateway.ChatRequest) (gateway.ChatResponse, error) {
	s.lastReq = req
	if s.err != nil {
		return gateway.ChatResponse{}, s.err
	}
	return s.resp, nil
}

func TestDirectLLMExecutor_ClassifyExtractAndChat(t *testing.T) {
	ctx := context.Background()
	sc := workflows.StepContext{
		OrgID:   "org-1",
		SpaceID: "space-1",
		RunID:   "run-llm-1",
	}

	// 1. llm_classify routes to matched category handle (with markdown fence stripping).
	gw := &stubGatewayClient{
		resp: gateway.ChatResponse{
			Content: "```json\n{\"category_id\":\"refund\",\"confidence\":0.96,\"reason\":\"Customer asks for invoice refund\"}\n```",
			Usage:   gateway.ChatUsage{Model: "gpt-4o-mini", TotalTokens: 42},
		},
	}
	llmExec := NewDirectLLMExecutor(gw)
	classRaw, err := llmExec.Execute(ctx, sc, LLMModeClassify, json.RawMessage(`{
		"input":"Please refund invoice #1042",
		"categories":[
			{"id":"sales","label":"Sales Inquiry"},
			{"id":"refund","handle":"case_refund","label":"Refund Request","description":"Refund or chargeback"}
		]
	}`))
	if err != nil {
		t.Fatalf("llm_classify failed: %v", err)
	}
	if !gw.lastReq.JSONMode || gw.lastReq.Source != "workflow_llm_classify" {
		t.Fatalf("unexpected gateway request: %+v", gw.lastReq)
	}
	var classOut map[string]any
	if err := json.Unmarshal(classRaw, &classOut); err != nil {
		t.Fatalf("unmarshal classify output: %v", err)
	}
	if classOut["handle"] != "case_refund" || classOut["category_id"] != "refund" {
		t.Fatalf("expected handle=case_refund category_id=refund, got %+v", classOut)
	}

	// 2. llm_extract extracts structured fields and validates required schema fields.
	gw.resp = gateway.ChatResponse{
		Content: `{"vendor":"Acme Corp","amount":1280.5,"currency":"USD"}`,
		Usage:   gateway.ChatUsage{Model: "gpt-4o-mini", TotalTokens: 60},
	}
	extRaw, err := llmExec.Execute(ctx, sc, LLMModeExtract, json.RawMessage(`{
		"input":"Invoice from Acme Corp for USD 1280.50",
		"fields":[
			{"name":"vendor","type":"string","required":true},
			{"name":"amount","type":"number","required":true},
			{"name":"currency","type":"string"}
		]
	}`))
	if err != nil {
		t.Fatalf("llm_extract failed: %v", err)
	}
	var extOut map[string]any
	if err := json.Unmarshal(extRaw, &extOut); err != nil {
		t.Fatalf("unmarshal extract output: %v", err)
	}
	dataMap, _ := extOut["data"].(map[string]any)
	if dataMap["vendor"] != "Acme Corp" || dataMap["amount"] != float64(1280.5) {
		t.Fatalf("unexpected extracted data: %+v", dataMap)
	}

	// Missing required field fails validation.
	gw.resp = gateway.ChatResponse{Content: `{"vendor":"Acme Corp"}`}
	if _, err := llmExec.Execute(ctx, sc, LLMModeExtract, json.RawMessage(`{
		"input":"Invoice from Acme Corp",
		"schema":{"type":"object","properties":{"vendor":{"type":"string"},"amount":{"type":"number"}},"required":["vendor","amount"]}
	}`)); err == nil || !strings.Contains(err.Error(), `missing required extracted field "amount"`) {
		t.Fatalf("expected missing required field error, got %v", err)
	}

	// 3. llm_chat lightweight direct completion with optional JSONMode parsing.
	gw.resp = gateway.ChatResponse{
		Content:      `{"summary":"All green"}`,
		FinishReason: "stop",
		Usage:        gateway.ChatUsage{Model: "claude-sonnet", TotalTokens: 25},
	}
	chatRaw, err := llmExec.Execute(ctx, sc, LLMModeChat, json.RawMessage(`{
		"system_prompt":"Be concise",
		"prompt":"Summarize status",
		"json_mode":true
	}`))
	if err != nil {
		t.Fatalf("llm_chat failed: %v", err)
	}
	var chatOut map[string]any
	if err := json.Unmarshal(chatRaw, &chatOut); err != nil {
		t.Fatalf("unmarshal chat output: %v", err)
	}
	if chatOut["content"] != `{"summary":"All green"}` || chatOut["text"] != `{"summary":"All green"}` {
		t.Fatalf("unexpected chat content: %+v", chatOut)
	}
	if jObj, ok := chatOut["json"].(map[string]any); !ok || jObj["summary"] != "All green" {
		t.Fatalf("expected parsed json field when json_mode=true, got %+v", chatOut["json"])
	}

	// 4. V2NodeExecutor interface integration via BuildHardenedV2Executor.
	execV2 := BuildHardenedV2Executor(Deps{
		GatewayClient:        gw,
		AllowPrivateWebhooks: true,
	})
	var _ workflows.V2NodeExecutor = execV2

	gw.resp = gateway.ChatResponse{
		Content: `{"category_id":"vip","confidence":0.99}`,
		Usage:   gateway.ChatUsage{Model: "gpt-4o-mini"},
	}
	v2ClassRaw, err := execV2.LLMDirect(ctx, sc, workflows.LLMDirectRequest{
		Mode:   "classify",
		Prompt: "Urgent VIP escalation",
		Categories: []workflows.LLMCategory{
			{ID: "vip", Label: "VIP"},
			{ID: "general", Label: "General"},
		},
	})
	if err != nil {
		t.Fatalf("HardenedExecutor.LLMDirect classify failed: %v", err)
	}
	var v2ClassOut map[string]any
	if err := json.Unmarshal(v2ClassRaw, &v2ClassOut); err != nil || v2ClassOut["handle"] != "case_vip" {
		t.Fatalf("expected handle=case_vip for dag_validator compatibility, got %s err=%v", v2ClassRaw, err)
	}

	var gotPreResolvedAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPreResolvedAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"pong":true}`))
	}))
	defer srv.Close()

	v2HTTPRaw, err := execV2.HTTPRequestV2(ctx, sc, workflows.HTTPRequestV2Input{
		Method: "GET",
		URL:    srv.URL,
		Credential: &workflows.ResolvedCredential{
			Credential: workflows.Credential{
				ID:             "cred-pre",
				Kind:           workflows.CredentialKindHTTPBearer,
				AllowedDomains: []string{"127.0.0.1"},
			},
			Secret:    map[string]any{"token": "pre-resolved-secret-tok"},
			RawSecret: `{"token":"pre-resolved-secret-tok"}`,
		},
	})
	if err != nil {
		t.Fatalf("HardenedExecutor.HTTPRequestV2 failed: %v", err)
	}
	if gotPreResolvedAuth != "Bearer pre-resolved-secret-tok" {
		t.Fatalf("expected pre-resolved Bearer auth, got %q", gotPreResolvedAuth)
	}
	if strings.Contains(string(v2HTTPRaw), "pre-resolved-secret-tok") {
		t.Fatalf("plaintext secret leaked in HTTPRequestV2 output: %s", v2HTTPRaw)
	}
	if !strings.Contains(string(v2HTTPRaw), `"pong":true`) {
		t.Fatalf("expected auto-parsed JSON in HTTPRequestV2 output, got %s", v2HTTPRaw)
	}
}
