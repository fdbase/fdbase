package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestStreamResponsesToOpenAIChat(t *testing.T) {
	sse := strings.Join([]string{
		`event: response.created`,
		`data: {"type":"response.created","response":{"id":"resp_42","model":"gpt-5.4"}}`,
		``,
		`event: response.reasoning_summary_text.delta`,
		`data: {"type":"response.reasoning_summary_text.delta","delta":"thinking..."}`,
		``,
		`event: response.output_text.delta`,
		`data: {"type":"response.output_text.delta","delta":"Call [REDACTED_PHONE_1] now."}`,
		``,
		`event: response.completed`,
		`data: {"type":"response.completed","response":{"id":"resp_42","model":"gpt-5.4","status":"completed","usage":{"input_tokens":120,"output_tokens":45,"input_tokens_details":{"cached_tokens":80},"output_tokens_details":{"reasoning_tokens":15}}}}`,
		``,
	}, "\n")

	var out bytes.Buffer
	firstCalled := false
	metrics, err := StreamResponsesToOpenAIChat(
		strings.NewReader(sse),
		&out,
		nil,
		"gpt-5.4",
		map[string]string{"[REDACTED_PHONE_1]": "13800138000"},
		func() { firstCalled = true },
	)
	if err != nil {
		t.Fatalf("StreamResponsesToOpenAIChat error: %v", err)
	}
	if !firstCalled {
		t.Fatalf("expected onFirstChunk to be called")
	}
	if !metrics.Exact || metrics.PromptTokens != 120 || metrics.CompletionTokens != 45 || metrics.CachedTokens != 80 || metrics.ReasoningTokens != 15 {
		t.Fatalf("unexpected usage metrics: %+v", metrics)
	}
	got := out.String()
	if !strings.Contains(got, `"reasoning_content":"thinking..."`) {
		t.Fatalf("missing reasoning_content chunk: %s", got)
	}
	if !strings.Contains(got, `Call 13800138000 now.`) {
		t.Fatalf("expected PII placeholder restored: %s", got)
	}
	if !strings.Contains(got, `data: [DONE]`) {
		t.Fatalf("missing [DONE]: %s", got)
	}
}

func TestStreamGeminiToOpenAIChat(t *testing.T) {
	sse := strings.Join([]string{
		`data: {"candidates":[{"content":{"parts":[{"text":"plan step","thought":true}]}}]}`,
		``,
		`data: {"candidates":[{"content":{"parts":[{"text":"Phone: [REDACTED_PHONE_1]"}]},"finishReason":"MAX_TOKENS"}],"usageMetadata":{"promptTokenCount":90,"candidatesTokenCount":30,"cachedContentTokenCount":20,"thoughtsTokenCount":12}}`,
		``,
	}, "\n")

	var out bytes.Buffer
	metrics, err := StreamGeminiToOpenAIChat(
		strings.NewReader(sse),
		&out,
		nil,
		"gemini-2.5-pro",
		map[string]string{"[REDACTED_PHONE_1]": "13911112222"},
		nil,
	)
	if err != nil {
		t.Fatalf("StreamGeminiToOpenAIChat error: %v", err)
	}
	if !metrics.Exact || metrics.PromptTokens != 90 || metrics.CompletionTokens != 30 || metrics.CachedTokens != 20 || metrics.ReasoningTokens != 12 {
		t.Fatalf("unexpected usage metrics: %+v", metrics)
	}
	got := out.String()
	if !strings.Contains(got, `"reasoning_content":"plan step"`) {
		t.Fatalf("missing thought reasoning_content chunk: %s", got)
	}
	if !strings.Contains(got, `Phone: 13911112222`) {
		t.Fatalf("expected PII placeholder restored: %s", got)
	}
	if !strings.Contains(got, `"finish_reason":"length"`) {
		t.Fatalf("expected MAX_TOKENS mapped to finish_reason=length: %s", got)
	}
	if !strings.Contains(got, `data: [DONE]`) {
		t.Fatalf("missing [DONE]: %s", got)
	}
}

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
