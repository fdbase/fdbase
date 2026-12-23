package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// fullMockBackend implements ProxyBackend + CandidateResolver + SpacePIIPolicyProvider + LocalProviderLister + BudgetChecker.
type fullMockBackend struct {
	*mockProxyBackend
	candidates  map[string][]*ResolvedModel
	piiPolicy   map[string]string
	locals      []ProviderSecret
	budgetErr   error
	policyErr   error
	resolveErr  error
}

func newFullMockBackend() *fullMockBackend {
	return &fullMockBackend{
		mockProxyBackend: newMockProxyBackend(),
		candidates:       make(map[string][]*ResolvedModel),
		piiPolicy:        make(map[string]string),
	}
}

func (f *fullMockBackend) ResolveModelForProtocol(ctx context.Context, orgID, proto, alias string) (*ResolvedModel, error) {
	if f.resolveErr != nil {
		return nil, f.resolveErr
	}
	return f.mockProxyBackend.ResolveModelForProtocol(ctx, orgID, proto, alias)
}

func (f *fullMockBackend) SpaceModelPolicy(ctx context.Context, orgID, spaceID string) (string, error) {
	if f.policyErr != nil {
		return "", f.policyErr
	}
	return f.mockProxyBackend.SpaceModelPolicy(ctx, orgID, spaceID)
}

func (f *fullMockBackend) ResolveModelCandidates(_ context.Context, _, _, alias string) ([]*ResolvedModel, error) {
	if f.resolveErr != nil {
		return nil, f.resolveErr
	}
	if list, ok := f.candidates[alias]; ok {
		return list, nil
	}
	if res, ok := f.resolved[alias]; ok {
		return []*ResolvedModel{res}, nil
	}
	return nil, ErrModelNotFound
}

func (f *fullMockBackend) SpacePIIPolicy(_ context.Context, spaceID string) (string, error) {
	if p, ok := f.piiPolicy[spaceID]; ok {
		return p, nil
	}
	return PIIPolicyOff, nil
}

func (f *fullMockBackend) ListLocalProviders(_ context.Context, _ string) ([]ProviderSecret, error) {
	return f.locals, nil
}

func (f *fullMockBackend) CheckBudgetLimit(_ context.Context, _, _, _, _ string, _ int64) error {
	return f.budgetErr
}

func TestClientOptionsAndHelpers(t *testing.T) {
	var nilClient *Client
	if nilClient.HasUsableModel(context.Background(), "org", "sp", "default") {
		t.Fatalf("nil client HasUsableModel should be false")
	}
	if _, err := nilClient.ResolveUsableModel(context.Background(), "org", "sp", "", "default"); !errors.Is(err, ErrNoUsableModel) {
		t.Fatalf("nil client ResolveUsableModel = %v", err)
	}
	if _, err := nilClient.StreamChatCompletion(context.Background(), ChatRequest{}, nil); !errors.Is(err, ErrNoUsableModel) {
		t.Fatalf("nil client StreamChatCompletion = %v", err)
	}
	if _, err := nilClient.Embed(context.Background(), EmbedRequest{Texts: []string{"hi"}}); !errors.Is(err, ErrNoUsableModel) {
		t.Fatalf("nil client Embed = %v", err)
	}

	b := newFullMockBackend()
	cl := NewClient(b,
		WithClientConfig(ClientConfig{AllowPrivateLAN: true}),
		WithClientAllowPrivateLAN(false),
		WithClientBlockedPorts(22, 6379),
		WithClientDefaultPIIPolicy("redact"),
		WithClientLogger(slog.Default()),
	)
	if cl.cfg.DefaultPIIPolicy != PIIPolicyRedact || len(cl.cfg.BlockedPorts) != 2 {
		t.Fatalf("client options not applied: %+v", cl.cfg)
	}

	// HasUsableModel false when missing, true when configured
	if cl.HasUsableModel(context.Background(), "org1", "", "default") {
		t.Fatalf("expected HasUsableModel=false")
	}
	b.resolved["default"] = &ResolvedModel{
		Alias:         "default",
		UpstreamModel: "default",
		Provider:      Provider{ID: "p1", Slug: "openai", ProviderPreset: "openai", Protocol: ProtocolOpenAI, Enabled: true},
		APIKey:        "sk-test-1234",
	}
	if !cl.HasUsableModel(context.Background(), "org1", "", "default") {
		t.Fatalf("expected HasUsableModel=true")
	}

	// normalizeResolvedModelName
	if got := normalizeResolvedModelName(nil, " foo "); got != "foo" {
		t.Fatalf("nil normalize = %q", got)
	}
	if got := normalizeResolvedModelName(&ResolvedModel{UpstreamModel: "default", Provider: Provider{Slug: "openai"}}, ""); got == "default" || got == "" {
		t.Fatalf("expected preset sample model for slug openai, got %q", got)
	}
	if got := normalizeResolvedModelName(&ResolvedModel{UpstreamModel: "", Provider: Provider{Slug: "unknown"}}, ""); got != "gpt-4.1" {
		t.Fatalf("expected gpt-4.1 fallback, got %q", got)
	}
	if got := normalizeResolvedModelName(&ResolvedModel{UpstreamModel: "fast", Provider: Provider{Slug: "unknown"}}, ""); got != "fast" {
		t.Fatalf("expected fast preserved when no preset, got %q", got)
	}

	// pickEmbeddingModelFromProvider
	if got := pickEmbeddingModelFromProvider(Provider{Capabilities: map[string]any{"embedding_model": "my-embed"}}); got != "my-embed" {
		t.Fatalf("capabilities embedding_model = %q", got)
	}
	if got := pickEmbeddingModelFromProvider(Provider{ProviderPreset: "openai"}); !strings.Contains(strings.ToLower(got), "embed") {
		t.Fatalf("preset openai embedding = %q", got)
	}
	if got := pickEmbeddingModelFromProvider(Provider{Slug: "openai"}); !strings.Contains(strings.ToLower(got), "embed") {
		t.Fatalf("slug openai embedding = %q", got)
	}
	if got := pickEmbeddingModelFromProvider(Provider{Slug: "nonexistent"}); got != "" {
		t.Fatalf("unknown provider embedding = %q", got)
	}

	// estimateCostCents nil
	if estimateCostCents(nil, 100, 100, 0) != 0 {
		t.Fatalf("nil estimateCostCents should be 0")
	}

	// formatUpstreamHTTPError
	if err := formatUpstreamHTTPError(500, []byte(`{"error":{"message":"bad upstream"}}`)); !strings.Contains(err.Error(), "bad upstream") {
		t.Fatalf("json error format = %v", err)
	}
	if err := formatUpstreamHTTPError(502, []byte("   ")); err.Error() != "gateway: upstream HTTP 502" {
		t.Fatalf("empty body error format = %v", err)
	}
	if err := formatUpstreamHTTPError(503, []byte(strings.Repeat("x", 400))); !strings.HasSuffix(err.Error(), "...") {
		t.Fatalf("long body should truncate: %v", err)
	}
}

func TestClientChatAndEmbed_GovernanceNonStreamAndAnthropic(t *testing.T) {
	// Mock OpenAI non-stream + embeddings + error server
	oaiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/chat/completions":
			raw, _ := io.ReadAll(r.Body)
			if strings.Contains(string(raw), "trigger-error") {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"error":{"message":"oai boom"}}`))
				return
			}
			// Echo back redacted placeholder so PII restoration is verified end-to-end
			var req map[string]any
			_ = json.Unmarshal(raw, &req)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"choices": [{
					"finish_reason": "stop",
					"message": {
						"content": "Echo [REDACTED_PHONE_1] done",
						"reasoning": "thought [REDACTED_PHONE_1]"
					}
				}],
				"usage": {"prompt_tokens": 20, "completion_tokens": 10}
			}`))
		case "/v1/embeddings":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"index":0,"embedding":[0.1,0.2,0.3]}],"usage":{"prompt_tokens":5}}`))
		}
	}))
	defer oaiSrv.Close()

	// Mock Anthropic non-stream server
	anthroSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"id": "msg_1",
			"stop_reason": "tool_use",
			"content": [
				{"type": "thinking", "thinking": "step A"},
				{"type": "text", "text": "calling fn"},
				{"type": "tool_use", "id": "tu_1", "name": "lookup", "input": {"k": "v"}}
			],
			"usage": {"input_tokens": 40, "output_tokens": 15, "cache_read_input_tokens": 10}
		}`))
	}))
	defer anthroSrv.Close()

	// Mock local reroute server
	localCalled := atomic.Bool{}
	localSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		localCalled.Store(true)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"stop","message":{"content":"served locally"}}],"usage":{"prompt_tokens":5,"completion_tokens":2}}`))
	}))
	defer localSrv.Close()

	b := newFullMockBackend()
	b.resolved["oai"] = &ResolvedModel{
		Alias:         "oai",
		UpstreamModel: "gpt-4o",
		RateLimitRPM:  10,
		Provider:      Provider{ID: "p-oai", Slug: "openai", Protocol: ProtocolOpenAI, BaseURL: oaiSrv.URL + "/v1", Enabled: true},
		APIKey:        "sk-oai-1234",
	}
	b.resolved["anthro"] = &ResolvedModel{
		Alias:         "anthro",
		UpstreamModel: "claude-3-7",
		Provider:      Provider{ID: "p-anthro", Slug: "anthropic", Protocol: ProtocolAnthropic, BaseURL: anthroSrv.URL + "/v1", Enabled: true},
		APIKey:        "sk-ant-1234",
	}
	b.resolved["embedding"] = &ResolvedModel{
		Alias:         "embedding",
		UpstreamModel: "text-embedding-3-small",
		Provider:      Provider{ID: "p-oai", Slug: "openai", Protocol: ProtocolOpenAI, BaseURL: oaiSrv.URL + "/v1", Enabled: true},
		APIKey:        "sk-oai-1234",
	}
	b.locals = []ProviderSecret{{
		Provider: Provider{ID: "p-local", Slug: "ollama", Protocol: ProtocolOpenAI, BaseURL: localSrv.URL + "/v1", IsLocal: true, Enabled: true},
	}}

	cl := NewClient(b, WithClientHTTP(oaiSrv.Client()))

	// 1. OpenAI non-stream with PII redact + streaming restorer callback
	b.piiPolicy["sp-redact"] = PIIPolicyRedact
	var deltas []ChatDelta
	resp, err := cl.StreamChatCompletion(context.Background(), ChatRequest{
		OrgID:      "org1",
		SpaceID:    "sp-redact",
		ModelAlias: "oai",
		Messages:   []ChatMessage{{Role: "user", Content: "call 13800138000"}},
	}, func(d ChatDelta) { deltas = append(deltas, d) })
	if err != nil {
		t.Fatalf("OpenAI non-stream PII redact failed: %v", err)
	}
	if resp.FinishReason != "stop" || !strings.Contains(resp.Content, "13800138000") || !strings.Contains(resp.ReasoningContent, "13800138000") {
		t.Fatalf("unexpected OpenAI non-stream response: %+v", resp)
	}
	if len(deltas) == 0 {
		t.Fatalf("expected onDelta called for non-stream response")
	}

	// 2. PII block rejects chat & embed
	b.piiPolicy["sp-block"] = PIIPolicyBlock
	if _, err := cl.ChatCompletion(context.Background(), ChatRequest{
		OrgID: "org1", SpaceID: "sp-block", ModelAlias: "oai",
		Messages: []ChatMessage{{Role: "user", Content: "my phone 13800138000"}},
	}); err == nil {
		t.Fatalf("expected PII block on chat")
	}
	if _, err := cl.Embed(context.Background(), EmbedRequest{
		OrgID: "org1", SpaceID: "sp-block", Texts: []string{"phone 13800138000"},
	}); err == nil {
		t.Fatalf("expected PII block on embed")
	}

	// 3. PII route_local reroutes to local provider
	b.piiPolicy["sp-local"] = PIIPolicyRouteLocal
	localResp, err := cl.ChatCompletion(context.Background(), ChatRequest{
		OrgID: "org1", SpaceID: "sp-local", ModelAlias: "oai",
		Messages: []ChatMessage{{Role: "user", Content: "my phone 13800138000"}},
	})
	if err != nil || !localCalled.Load() || localResp.Content != "served locally" {
		t.Fatalf("expected local reroute success, got resp=%+v local=%v err=%v", localResp, localCalled.Load(), err)
	}

	// 4. Anthropic non-stream with system, assistant tool_calls, coalesced tool results, temperature, tools
	temp := 0.2
	anthroResp, err := cl.ChatCompletion(context.Background(), ChatRequest{
		OrgID:       "org1",
		ModelAlias:  "anthro",
		Temperature: &temp,
		Tools:       []ChatToolDef{{Name: "lookup", Description: "find"}},
		Messages: []ChatMessage{
			{Role: "system", Content: "sys"},
			{Role: "user", Content: "start"},
			{Role: "assistant", Content: "plain"},
			{Role: "assistant", Content: "call", ToolCalls: []ChatToolCall{{ID: "c1", Type: "function", Function: ChatToolFunctionCall{Name: "lookup", Arguments: `{"a":1}`}}}},
			{Role: "tool", ToolCallID: "c1", Content: "res1"},
			{Role: "tool", ToolCallID: "c2", Content: "res2"},
		},
	})
	if err != nil {
		t.Fatalf("Anthropic non-stream failed: %v", err)
	}
	if anthroResp.Content != "calling fn" || anthroResp.ReasoningContent != "step A" || len(anthroResp.ToolCalls) != 1 {
		t.Fatalf("unexpected anthropic response: %+v", anthroResp)
	}

	// 5. Embed with PII redact + empty texts + anthropic rejection + budget error + rate limit error
	embEmpty, err := cl.Embed(context.Background(), EmbedRequest{OrgID: "org1"})
	if err != nil || len(embEmpty.Embeddings) != 0 {
		t.Fatalf("empty embed failed: %+v err=%v", embEmpty, err)
	}
	embRes, err := cl.Embed(context.Background(), EmbedRequest{
		OrgID: "org1", SpaceID: "sp-redact", Texts: []string{"phone 13800138000"},
	})
	if err != nil || len(embRes.Embeddings) != 1 {
		t.Fatalf("embed with PII redact failed: %+v err=%v", embRes, err)
	}
	if _, err := cl.Embed(context.Background(), EmbedRequest{OrgID: "org1", ModelAlias: "anthro", Texts: []string{"hi"}}); !errors.Is(err, ErrNoUsableModel) {
		t.Fatalf("expected ErrNoUsableModel for anthropic embed, got %v", err)
	}

	// Rate limit exceeded
	b.resolved["limited"] = &ResolvedModel{
		Alias: "limited", UpstreamModel: "gpt-4o", RateLimitRPM: 1,
		Provider: Provider{ID: "p-oai", Slug: "openai", Protocol: ProtocolOpenAI, BaseURL: oaiSrv.URL + "/v1", Enabled: true},
		APIKey:   "sk-1234",
	}
	_, _ = cl.ChatCompletion(context.Background(), ChatRequest{OrgID: "org1", ModelAlias: "limited", Messages: []ChatMessage{{Role: "user", Content: "1"}}})
	if _, err := cl.ChatCompletion(context.Background(), ChatRequest{OrgID: "org1", ModelAlias: "limited", Messages: []ChatMessage{{Role: "user", Content: "2"}}}); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("expected ErrRateLimited on 2nd call, got %v", err)
	}

	// Budget exceeded
	b.budgetErr = NewGatewayError(ErrCodeQuotaExceeded, "over budget")
	if _, err := cl.ChatCompletion(context.Background(), ChatRequest{OrgID: "org1", ModelAlias: "oai", Messages: []ChatMessage{{Role: "user", Content: "hi"}}}); !errors.Is(err, ErrQuotaExceeded) {
		t.Fatalf("expected ErrQuotaExceeded, got %v", err)
	}
	b.budgetErr = nil

	// Upstream HTTP 500 error formatting
	if _, err := cl.ChatCompletion(context.Background(), ChatRequest{OrgID: "org1", ModelAlias: "oai", Messages: []ChatMessage{{Role: "user", Content: "trigger-error"}}}); err == nil || !strings.Contains(err.Error(), "oai boom") {
		t.Fatalf("expected oai boom error, got %v", err)
	}

	// Context canceled before request
	cCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := cl.ChatCompletion(cCtx, ChatRequest{OrgID: "org1", ModelAlias: "oai"}); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
}

func TestProxyHandler_HandlersCrossProtocolGovernanceAndFailover(t *testing.T) {
	vault := newTestVault(t)
	tokens, err := NewRunTokenManager(vault, 10*time.Minute)
	if err != nil {
		t.Fatalf("NewRunTokenManager: %v", err)
	}

	// Constructor validation
	if _, err := NewProxyHandler(nil, newFullMockBackend()); err == nil {
		t.Fatalf("expected error for nil tokens")
	}
	if _, err := NewProxyHandler(tokens, nil); err == nil {
		t.Fatalf("expected error for nil backend")
	}

	// Multi-protocol upstream mock
	var attemptCount atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := attemptCount.Add(1)
		switch {
		case r.Header.Get("X-Fail-Once") == "1" && n == 1:
			w.Header().Set("Retry-After", "1")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":"temporary 503"}`))
			return
		case r.URL.Path == "/v1/chat/completions":
			raw, _ := io.ReadAll(r.Body)
			if strings.Contains(string(raw), `"stream":true`) {
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = w.Write([]byte("data: {\"id\":\"c1\",\"model\":\"gpt-4o\",\"choices\":[{\"delta\":{\"content\":\"hi from oai\"}}]}\n\n"))
				_, _ = w.Write([]byte("data: {\"id\":\"c1\",\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5}}\n\n"))
				_, _ = w.Write([]byte("data: [DONE]\n\n"))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"c1","model":"gpt-4o","choices":[{"finish_reason":"stop","message":{"content":"oai nonstream"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`))
		case r.URL.Path == "/v1/responses":
			raw, _ := io.ReadAll(r.Body)
			if strings.Contains(string(raw), `"stream":true`) {
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = w.Write([]byte("event: response.output_text.delta\ndata: {\"delta\":\"resp stream\"}\n\n"))
				_, _ = w.Write([]byte("event: response.completed\ndata: {\"response\":{\"id\":\"r1\",\"model\":\"gpt-5\",\"status\":\"completed\",\"usage\":{\"input_tokens\":10,\"output_tokens\":4}}}\n\n"))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"r1","model":"gpt-5","output_text":"resp nonstream","usage":{"input_tokens":10,"output_tokens":4}}`))
		case strings.Contains(r.URL.Path, ":streamGenerateContent"):
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = w.Write([]byte("data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"gem stream\"}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":8,\"candidatesTokenCount\":3}}\n\n"))
		case strings.Contains(r.URL.Path, ":generateContent"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"candidates":[{"content":{"parts":[{"text":"gem nonstream"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":3}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	b := newFullMockBackend()
	b.resolved["oai-up"] = &ResolvedModel{
		Alias: "oai-up", UpstreamModel: "gpt-4o",
		Provider: Provider{ID: "p1", Slug: "openai", Protocol: ProtocolOpenAI, BaseURL: upstream.URL + "/v1", Enabled: true},
		APIKey:   "sk-k1,sk-k2",
	}
	b.resolved["resp-up"] = &ResolvedModel{
		Alias: "resp-up", UpstreamModel: "gpt-5",
		Provider: Provider{ID: "p2", Slug: "oai-resp", Protocol: ProtocolOpenAIResponses, BaseURL: upstream.URL + "/v1", Enabled: true},
		APIKey:   "sk-r1",
	}
	b.resolved["gem-up"] = &ResolvedModel{
		Alias: "gem-up", UpstreamModel: "gemini-2.5-pro",
		Provider: Provider{ID: "p3", Slug: "gemini", Protocol: ProtocolGemini, BaseURL: upstream.URL + "/v1beta", Enabled: true},
		APIKey:   "gem-key",
	}
	b.resolved["rate-lim"] = &ResolvedModel{
		Alias: "rate-lim", UpstreamModel: "gpt-4o", RateLimitRPM: 1,
		Provider: Provider{ID: "p1", Slug: "openai", Protocol: ProtocolOpenAI, BaseURL: upstream.URL + "/v1", Enabled: true},
		APIKey:   "sk-k1",
	}

	proxy, err := NewProxyHandler(tokens, b,
		WithProxyConfig(ProxyConfig{AllowPrivateLAN: true}),
		WithBlockedPorts(22),
		WithDefaultPIIPolicy(PIIPolicyOff),
		WithLogger(slog.Default()),
		WithHTTPClient(upstream.Client()),
		WithSyncUsage(true),
	)
	if err != nil {
		t.Fatalf("NewProxyHandler: %v", err)
	}

	tok, _ := tokens.Issue(RunTokenClaims{RunID: "run-1", OrgID: "org-1", SpaceID: "sp-1", ModelPolicy: ModelPolicyAny}, 10*time.Minute)

	// 1. Sub-handlers: OpenAIHandler (/responses), AnthropicHandler (cross-protocol SSE & non-stream to OpenAI), GeminiHandler
	reqOAI := httptest.NewRequest(http.MethodPost, OpenAIGatewayPrefix+"/responses", strings.NewReader(`{"model":"resp-up","input":"hi"}`))
	reqOAI.Header.Set("Authorization", "Bearer "+tok)
	recOAI := httptest.NewRecorder()
	proxy.OpenAIHandler().ServeHTTP(recOAI, reqOAI)
	if recOAI.Code != http.StatusOK || !strings.Contains(recOAI.Body.String(), "resp nonstream") {
		t.Fatalf("OpenAIHandler /responses failed: %d %s", recOAI.Code, recOAI.Body.String())
	}

	// AnthropicHandler -> OpenAI SSE translation
	reqAnthroSSE := httptest.NewRequest(http.MethodPost, AnthropicGatewayPrefix+"/messages", strings.NewReader(`{"model":"oai-up","stream":true,"messages":[{"role":"user","content":"hi"}]}`))
	reqAnthroSSE.Header.Set("x-api-key", tok)
	recAnthroSSE := httptest.NewRecorder()
	proxy.AnthropicHandler().ServeHTTP(recAnthroSSE, reqAnthroSSE)
	if recAnthroSSE.Code != http.StatusOK || !strings.Contains(recAnthroSSE.Body.String(), "hi from oai") {
		t.Fatalf("AnthropicHandler SSE translation failed: %d %s", recAnthroSSE.Code, recAnthroSSE.Body.String())
	}

	// AnthropicHandler -> OpenAI non-stream translation
	reqAnthroJSON := httptest.NewRequest(http.MethodPost, AnthropicGatewayPrefix+"/messages", strings.NewReader(`{"model":"oai-up","stream":false,"messages":[{"role":"user","content":"hi"}]}`))
	reqAnthroJSON.Header.Set("x-api-key", tok)
	recAnthroJSON := httptest.NewRecorder()
	proxy.AnthropicHandler().ServeHTTP(recAnthroJSON, reqAnthroJSON)
	if recAnthroJSON.Code != http.StatusOK || !strings.Contains(recAnthroJSON.Body.String(), "oai nonstream") {
		t.Fatalf("AnthropicHandler JSON translation failed: %d %s", recAnthroJSON.Code, recAnthroJSON.Body.String())
	}

	// GeminiHandler native passthrough
	reqGem := httptest.NewRequest(http.MethodPost, GeminiGatewayPrefix+"/models/gem-up:generateContent", strings.NewReader(`{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}`))
	reqGem.Header.Set("x-goog-api-key", tok)
	recGem := httptest.NewRecorder()
	proxy.GeminiHandler().ServeHTTP(recGem, reqGem)
	if recGem.Code != http.StatusOK || !strings.Contains(recGem.Body.String(), "gem nonstream") {
		t.Fatalf("GeminiHandler failed: %d %s", recGem.Code, recGem.Body.String())
	}

	// OpenAI chat -> Responses (SSE & non-stream) and OpenAI chat -> Gemini (SSE & non-stream) via ServeHTTP
	for _, tc := range []struct {
		model  string
		stream bool
		want   string
	}{
		{"resp-up", true, "resp stream"},
		{"resp-up", false, "resp nonstream"},
		{"gem-up", true, "gem stream"},
		{"gem-up", false, "gem nonstream"},
	} {
		body := `{"model":"` + tc.model + `","stream":` + map[bool]string{true: "true", false: "false"}[tc.stream] + `,"messages":[{"role":"user","content":"hi"}]}`
		req := httptest.NewRequest(http.MethodPost, OpenAIGatewayPrefix+"/chat/completions", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+tok)
		rec := httptest.NewRecorder()
		proxy.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), tc.want) {
			t.Fatalf("cross-proto %+v failed: %d %s", tc, rec.Code, rec.Body.String())
		}
	}

	// 2. Governance errors: rate limit (429), budget exceeded (402), budget DB error (500), PII block (422), PII route_local with no local (403), space policy error (500)
	// Rate limit
	for i := 0; i < 2; i++ {
		req := httptest.NewRequest(http.MethodPost, OpenAIGatewayPrefix+"/chat/completions", strings.NewReader(`{"model":"rate-lim","messages":[{"role":"user","content":"hi"}]}`))
		req.Header.Set("Authorization", "Bearer "+tok)
		rec := httptest.NewRecorder()
		proxy.ServeHTTP(rec, req)
		if i == 1 && rec.Code != http.StatusTooManyRequests {
			t.Fatalf("expected 429 on 2nd rate-limited request, got %d", rec.Code)
		}
	}
	// Budget exceeded -> 402
	b.budgetErr = NewGatewayError(ErrCodeQuotaExceeded, "quota hit")
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, OpenAIGatewayPrefix+"/chat/completions", strings.NewReader(`{"model":"oai-up","messages":[{"role":"user","content":"hi"}]}`))
	req.Header.Set("Authorization", "Bearer "+tok)
	proxy.ServeHTTP(rec, req)
	if rec.Code != http.StatusPaymentRequired {
		t.Fatalf("expected 402, got %d", rec.Code)
	}
	// Budget DB error -> 500
	b.budgetErr = errors.New("db down")
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, OpenAIGatewayPrefix+"/chat/completions", strings.NewReader(`{"model":"oai-up","messages":[{"role":"user","content":"hi"}]}`))
	req.Header.Set("Authorization", "Bearer "+tok)
	proxy.ServeHTTP(rec, req)
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on budget db error, got %d", rec.Code)
	}
	b.budgetErr = nil

	// PII block -> 422
	b.piiPolicy["sp-1"] = PIIPolicyBlock
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, OpenAIGatewayPrefix+"/chat/completions", strings.NewReader(`{"model":"oai-up","messages":[{"role":"user","content":"phone 13800138000"}]}`))
	req.Header.Set("Authorization", "Bearer "+tok)
	proxy.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 on PII block, got %d", rec.Code)
	}
	// PII route_local with no local providers -> 403
	b.piiPolicy["sp-1"] = PIIPolicyRouteLocal
	b.locals = nil
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, OpenAIGatewayPrefix+"/chat/completions", strings.NewReader(`{"model":"oai-up","messages":[{"role":"user","content":"phone 13800138000"}]}`))
	req.Header.Set("Authorization", "Bearer "+tok)
	proxy.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on route_local without local provider, got %d", rec.Code)
	}
	b.piiPolicy["sp-1"] = PIIPolicyOff

	// SpacePolicy DB error -> 500
	b.policyErr = errors.New("policy db err")
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, OpenAIGatewayPrefix+"/chat/completions", strings.NewReader(`{"model":"oai-up","messages":[]}`))
	req.Header.Set("Authorization", "Bearer "+tok)
	proxy.ServeHTTP(rec, req)
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on policy db error, got %d", rec.Code)
	}
	b.policyErr = nil

	// Path & route validators
	if !hasUnsafeProxyPath(nil) {
		t.Fatalf("nil request should be unsafe")
	}
	if isAllowedGatewayRoute("unknown", http.MethodPost, "/x") {
		t.Fatalf("unknown protocol should not be allowed")
	}
	for _, badSuffix := range []string{"/other", "/models/:generateContent", "/models/bad$char:generateContent", "/models/foo:otherAction"} {
		if isValidGeminiInferenceSuffix(badSuffix) {
			t.Fatalf("expected invalid gemini suffix %q", badSuffix)
		}
	}
	if !isValidGeminiInferenceSuffix("/models/gemini-2.5_pro.1:streamGenerateContent") {
		t.Fatalf("expected valid gemini stream suffix")
	}
}
