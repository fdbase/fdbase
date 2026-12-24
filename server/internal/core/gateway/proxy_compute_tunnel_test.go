package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type mockNodeLLMProxy struct {
	gotSlug string
	gotReq  LocalLLMProxyRequest
}

func (m *mockNodeLLMProxy) ProxyLocalLLM(_ context.Context, nodeSlug string, req LocalLLMProxyRequest) (LocalLLMProxyResponse, error) {
	m.gotSlug = nodeSlug
	m.gotReq = req
	return LocalLLMProxyResponse{
		Status:      http.StatusOK,
		ContentType: "application/json",
		Body:        json.RawMessage(`{"id":"chatcmpl-node","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"hello from mac"}}],"usage":{"prompt_tokens":5,"completion_tokens":3}}`),
	}, nil
}

func TestProxyHandler_ComputeNodeLocalLLMTunnel(t *testing.T) {
	vault := newTestVault(t)
	tokens, err := NewRunTokenManager(vault, 10*time.Minute)
	if err != nil {
		t.Fatalf("NewRunTokenManager: %v", err)
	}
	tok, err := tokens.Issue(RunTokenClaims{
		RunID:       "run-node-1",
		OrgID:       "org-1",
		SpaceID:     "space-1",
		ModelPolicy: "local_only",
	}, 10*time.Minute)
	if err != nil {
		t.Fatalf("issue token: %v", err)
	}
	backend := newMockProxyBackend()
	backend.resolved["local-mac"] = &ResolvedModel{
		Alias:         "local-mac",
		UpstreamModel: "qwen3:14b",
		Provider: Provider{
			ID:       "prov-node-1",
			Slug:     "mac-ollama",
			Protocol: ProtocolOpenAI,
			BaseURL:  "compute-node://macbook-pro/ollama/v1",
			IsLocal:  true,
			Enabled:  true,
		},
	}
	backend.spacePolicy["space-1"] = "local_only"

	mockBridge := &mockNodeLLMProxy{}
	proxy, err := NewProxyHandler(tokens, backend, WithLocalLLMNodeProxy(mockBridge), WithSyncUsage(true))
	if err != nil {
		t.Fatalf("NewProxyHandler: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, OpenAIGatewayPrefix+"/chat/completions", strings.NewReader(`{"model":"local-mac","messages":[{"role":"user","content":"hi"}]}`))
	req.Header.Set("Authorization", "Bearer "+tok)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	proxy.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if mockBridge.gotSlug != "macbook-pro" || mockBridge.gotReq.Engine != "ollama" || mockBridge.gotReq.Path != "/v1/chat/completions" {
		t.Fatalf("unexpected tunnel call: slug=%q req=%+v", mockBridge.gotSlug, mockBridge.gotReq)
	}
	if !strings.Contains(rec.Body.String(), "hello from mac") {
		t.Fatalf("unexpected response body: %s", rec.Body.String())
	}
}

func TestValidateBaseURL_ComputeNodeScheme(t *testing.T) {
	if err := validateBaseURL("compute-node://macbook-pro/ollama/v1"); err != nil {
		t.Fatalf("expected valid compute-node URL, got %v", err)
	}
	if err := validateBaseURL("compute-node://macbook-pro"); err == nil {
		t.Fatalf("expected missing engine path to be rejected")
	}
}
