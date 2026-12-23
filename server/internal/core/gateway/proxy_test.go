package gateway

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type mockProxyBackend struct {
	mu           sync.Mutex
	resolved     map[string]*ResolvedModel
	spacePolicy  map[string]string
	usageRecords []UsageRecord
	usageCh      chan UsageRecord
}

func newMockProxyBackend() *mockProxyBackend {
	return &mockProxyBackend{
		resolved:    make(map[string]*ResolvedModel),
		spacePolicy: make(map[string]string),
		usageCh:     make(chan UsageRecord, 16),
	}
}

func (m *mockProxyBackend) ResolveModelForProtocol(_ context.Context, _, _, aliasOrModel string) (*ResolvedModel, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if res, ok := m.resolved[aliasOrModel]; ok {
		return res, nil
	}
	if res, ok := m.resolved["*"]; ok {
		return res, nil
	}
	return nil, ErrModelNotFound
}

func (m *mockProxyBackend) SpaceModelPolicy(_ context.Context, _, spaceID string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if p, ok := m.spacePolicy[spaceID]; ok {
		return p, nil
	}
	return ModelPolicyAny, nil
}

func (m *mockProxyBackend) RecordUsage(_ context.Context, rec UsageRecord) error {
	m.mu.Lock()
	m.usageRecords = append(m.usageRecords, rec)
	m.mu.Unlock()
	select {
	case m.usageCh <- rec:
	default:
	}
	return nil
}

func TestProxyOpenAISSEStreamingCompatAndUsage(t *testing.T) {
	var (
		capturedAuth  string
		capturedPath  string
		capturedBody  map[string]any
		upstreamCalls atomic.Int32
	)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls.Add(1)
		capturedAuth = r.Header.Get("Authorization")
		capturedPath = r.URL.Path
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &capturedBody)

		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)

		events := []string{
			`data: {"id":"chatcmpl-1","choices":[{"delta":{"reasoning_content":"let me think"}}]}`,
			`data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"hello world"}}]}`,
			`data: {"id":"chatcmpl-1","choices":[],"usage":{"prompt_tokens":120,"completion_tokens":35,"prompt_tokens_details":{"cached_tokens":80}}}`,
			`data: [DONE]`,
		}
		for _, ev := range events {
			_, _ = w.Write([]byte(ev + "\n\n"))
			flusher.Flush()
		}
	}))
	defer upstream.Close()

	vault := newTestVault(t)
	tokens, err := NewRunTokenManager(vault, 10*time.Minute)
	if err != nil {
		t.Fatalf("NewRunTokenManager: %v", err)
	}

	backend := newMockProxyBackend()
	backend.resolved["default"] = &ResolvedModel{
		Alias:         "default",
		UpstreamModel: "deepseek-reasoner",
		Provider: Provider{
			ID:                    "00000000-0000-0000-0000-000000000101",
			Slug:                  "deepseek",
			Protocol:              ProtocolOpenAI,
			PricingCurrency:       "CNY",
			BaseURL:               upstream.URL + "/v1",
			IsLocal:               false,
			GatewayRewriteProfile: "deepseek",
			Enabled:               true,
		},
		APIKey:                     "sk-real-upstream-deepseek-9999",
		InputPricePer1MCents:       200,
		OutputPricePer1MCents:      800,
		CachedInputPricePer1MCents: 50,
	}

	proxy, err := NewProxyHandler(tokens, backend, WithSyncUsage(true), WithHTTPClient(upstream.Client()))
	if err != nil {
		t.Fatalf("NewProxyHandler: %v", err)
	}
	gwServer := httptest.NewServer(proxy)
	defer gwServer.Close()

	runTok, err := tokens.Issue(RunTokenClaims{
		RunID:       "00000000-0000-0000-0000-000000000201",
		OrgID:       "00000000-0000-0000-0000-000000000010",
		UserID:      "00000000-0000-0000-0000-000000000011",
		SpaceID:     "00000000-0000-0000-0000-000000000001",
		ModelPolicy: ModelPolicyAny,
	}, 10*time.Minute)
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}

	reqBody := `{
		"model": "default",
		"store": true,
		"max_completion_tokens": 512,
		"stream": true,
		"messages": [
			{"role": "assistant", "content": "prev", "reasoning_content": "prior-thought"},
			{"role": "user", "content": "say hi"}
		]
	}`
	req, _ := http.NewRequest(http.MethodPost, gwServer.URL+"/gateway/openai/v1/chat/completions", strings.NewReader(reqBody))
	req.Header.Set("Authorization", "Bearer "+runTok)
	req.Header.Set("Content-Type", "application/json")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("proxy request: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("expected 200, got %d: %s", resp.StatusCode, string(b))
	}
	streamed, _ := io.ReadAll(resp.Body)
	if !strings.Contains(string(streamed), "hello world") || !strings.Contains(string(streamed), "[DONE]") {
		t.Fatalf("unexpected streamed body: %s", string(streamed))
	}

	// Verify real upstream key was injected and RunToken was NOT leaked.
	if capturedAuth != "Bearer sk-real-upstream-deepseek-9999" {
		t.Fatalf("unexpected upstream Authorization: %q", capturedAuth)
	}
	if capturedPath != "/v1/chat/completions" {
		t.Fatalf("unexpected upstream path: %q", capturedPath)
	}
	// Verify alias substitution + deepseek compat rewrite.
	if capturedBody["model"] != "deepseek-reasoner" {
		t.Errorf("expected model deepseek-reasoner, got %v", capturedBody["model"])
	}
	if _, hasStore := capturedBody["store"]; hasStore {
		t.Errorf("expected store to be stripped")
	}
	if capturedBody["max_tokens"] != float64(512) {
		t.Errorf("expected max_tokens=512, got %v", capturedBody["max_tokens"])
	}
	if capturedBody["messages"].([]any)[0].(map[string]any)["reasoning_content"] != "prior-thought" {
		t.Errorf("expected assistant reasoning_content preserved")
	}

	// Verify exact usage recording including cached_tokens.
	if len(backend.usageRecords) != 1 {
		t.Fatalf("expected 1 usage record, got %d", len(backend.usageRecords))
	}
	u := backend.usageRecords[0]
	if u.PromptTokens != 120 || u.CompletionTokens != 35 || u.CachedTokens != 80 || u.IsEstimated {
		t.Fatalf("unexpected usage record: %+v", u)
	}
	if u.Model != "deepseek-reasoner" || u.OriginalCurrency != "CNY" {
		t.Fatalf("unexpected usage metadata: %+v", u)
	}
}

func TestProxyAnthropicSSEStreamingAndCacheUsage(t *testing.T) {
	var (
		capturedKey     string
		capturedVersion string
		capturedPath    string
	)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		capturedKey = r.Header.Get("x-api-key")
		capturedVersion = r.Header.Get("anthropic-version")
		capturedPath = r.URL.Path

		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)

		events := []string{
			"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"usage\":{\"input_tokens\":100,\"cache_creation_input_tokens\":50,\"cache_read_input_tokens\":250,\"output_tokens\":1}}}\n\n",
			"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Anthropic streamed reply\"}}\n\n",
			"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":48}}\n\n",
			"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
		}
		for _, ev := range events {
			_, _ = w.Write([]byte(ev))
			flusher.Flush()
		}
	}))
	defer upstream.Close()

	vault := newTestVault(t)
	tokens, _ := NewRunTokenManager(vault, 10*time.Minute)
	backend := newMockProxyBackend()
	backend.resolved["claude-sonnet-4-6"] = &ResolvedModel{
		UpstreamModel: "claude-sonnet-4-6",
		Provider: Provider{
			ID:              "00000000-0000-0000-0000-000000000102",
			Slug:            "anthropic",
			Protocol:        ProtocolAnthropic,
			PricingCurrency: "USD",
			BaseURL:         upstream.URL, // no /v1 suffix — proxy must append /v1/messages
			IsLocal:         false,
			Enabled:         true,
		},
		APIKey: "sk-ant-real-key-4321",
	}

	proxy, _ := NewProxyHandler(tokens, backend, WithSyncUsage(true), WithHTTPClient(upstream.Client()))
	gwServer := httptest.NewServer(proxy)
	defer gwServer.Close()

	runTok, _ := tokens.Issue(RunTokenClaims{
		RunID:       "run-anthro-1",
		OrgID:       "00000000-0000-0000-0000-000000000010",
		ModelPolicy: ModelPolicyAny,
	}, 10*time.Minute)

	req, _ := http.NewRequest(http.MethodPost, gwServer.URL+"/gateway/anthropic/v1/messages",
		strings.NewReader(`{"model":"claude-sonnet-4-6","max_tokens":1024,"stream":true,"messages":[{"role":"user","content":"hi"}]}`))
	req.Header.Set("x-api-key", runTok)
	req.Header.Set("Content-Type", "application/json")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("anthropic proxy request: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("expected 200, got %d: %s", resp.StatusCode, string(b))
	}
	bodyBytes, _ := io.ReadAll(resp.Body)
	if !strings.Contains(string(bodyBytes), "Anthropic streamed reply") {
		t.Fatalf("unexpected anthropic stream body: %s", string(bodyBytes))
	}

	if capturedKey != "sk-ant-real-key-4321" {
		t.Fatalf("expected real anthropic key, got %q", capturedKey)
	}
	if capturedVersion != defaultAnthropicVersion {
		t.Fatalf("expected default anthropic-version %q, got %q", defaultAnthropicVersion, capturedVersion)
	}
	if capturedPath != "/v1/messages" {
		t.Fatalf("expected upstream path /v1/messages, got %q", capturedPath)
	}

	if len(backend.usageRecords) != 1 {
		t.Fatalf("expected 1 usage record, got %d", len(backend.usageRecords))
	}
	u := backend.usageRecords[0]
	// Total prompt = input(100) + cache_creation(50) + cache_read(250) = 400; cached = 250; output = 48.
	if u.PromptTokens != 400 || u.CachedTokens != 250 || u.CompletionTokens != 48 || u.IsEstimated {
		t.Fatalf("unexpected anthropic usage: %+v", u)
	}
}

func TestProxyLocalOnlyGateAndRevocation(t *testing.T) {
	var cloudHits atomic.Int32
	cloudUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		cloudHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"cloud"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`))
	}))
	defer cloudUpstream.Close()

	var localHits atomic.Int32
	localUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		localHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"local"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`))
	}))
	defer localUpstream.Close()

	vault := newTestVault(t)
	tokens, _ := NewRunTokenManager(vault, 10*time.Minute)
	backend := newMockProxyBackend()
	backend.resolved["cloud"] = &ResolvedModel{
		UpstreamModel: "gpt-5.4",
		Provider: Provider{
			ID:       "00000000-0000-0000-0000-000000000103",
			Slug:     "openai",
			Protocol: ProtocolOpenAI,
			BaseURL:  cloudUpstream.URL + "/v1",
			IsLocal:  false,
			Enabled:  true,
		},
		APIKey: "sk-cloud-secret",
	}
	backend.resolved["local"] = &ResolvedModel{
		UpstreamModel: "qwen3:32b",
		Provider: Provider{
			ID:                    "00000000-0000-0000-0000-000000000104",
			Slug:                  "ollama",
			Protocol:              ProtocolOpenAI,
			BaseURL:               localUpstream.URL + "/v1",
			IsLocal:               true,
			GatewayRewriteProfile: "ollama",
			Enabled:               true,
		},
	}
	backend.spacePolicy["space-strict"] = ModelPolicyLocalOnly

	proxy, _ := NewProxyHandler(tokens, backend, WithSyncUsage(true), WithHTTPClient(localUpstream.Client()))
	gw := httptest.NewServer(proxy)
	defer gw.Close()

	// 1. Token with local_only calling cloud -> 403 Forbidden (0 cloud hits).
	localOnlyTok, _ := tokens.Issue(RunTokenClaims{
		RunID:       "run-lo-1",
		OrgID:       "00000000-0000-0000-0000-000000000010",
		UserID:      "user-lo-1",
		ModelPolicy: ModelPolicyLocalOnly,
	}, 10*time.Minute)

	doPost := func(tok, model string) *http.Response {
		req, _ := http.NewRequest(http.MethodPost, gw.URL+"/gateway/openai/v1/chat/completions",
			strings.NewReader(`{"model":"`+model+`","messages":[{"role":"user","content":"ping"}]}`))
		if tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("doPost: %v", err)
		}
		return resp
	}

	resp := doPost(localOnlyTok, "cloud")
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for local_only token hitting cloud, got %d", resp.StatusCode)
	}
	if cloudHits.Load() != 0 {
		t.Fatalf("cloud upstream must never be called when local_only blocks it")
	}

	// 2. Token with model_policy=any, but live space in backend is local_only -> 403 Forbidden.
	spaceStrictTok, _ := tokens.Issue(RunTokenClaims{
		RunID:       "run-lo-2",
		OrgID:       "00000000-0000-0000-0000-000000000010",
		SpaceID:     "space-strict",
		ModelPolicy: ModelPolicyAny,
	}, 10*time.Minute)
	resp = doPost(spaceStrictTok, "cloud")
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for space-level local_only hitting cloud, got %d", resp.StatusCode)
	}
	if cloudHits.Load() != 0 {
		t.Fatalf("cloud upstream must never be called for local_only space")
	}

	// 3. Token with local_only calling local Ollama -> 200 OK.
	resp = doPost(localOnlyTok, "local")
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for local_only hitting local provider, got %d", resp.StatusCode)
	}
	if localHits.Load() != 1 {
		t.Fatalf("expected 1 local hit, got %d", localHits.Load())
	}

	// 4. Revoke run_id -> immediate 401 Unauthorized.
	tokens.RevokeRun("run-lo-1")
	resp = doPost(localOnlyTok, "local")
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 after RevokeRun, got %d", resp.StatusCode)
	}

	// 5. Missing token -> 401 Unauthorized.
	resp = doPost("", "local")
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 on missing token, got %d", resp.StatusCode)
	}
}

func TestProxyClientAbortRecordsEstimatedUsage(t *testing.T) {
	chunkSent := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)

		_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"partial output chunk one two three four\"}}]}\n\n"))
		flusher.Flush()
		close(chunkSent)

		// Hold connection open until client aborts.
		<-r.Context().Done()
	}))
	defer upstream.Close()

	vault := newTestVault(t)
	tokens, _ := NewRunTokenManager(vault, 10*time.Minute)
	backend := newMockProxyBackend()
	backend.resolved["default"] = &ResolvedModel{
		UpstreamModel: "gpt-5.4",
		Provider: Provider{
			ID:              "00000000-0000-0000-0000-000000000105",
			Slug:            "openai",
			Protocol:        ProtocolOpenAI,
			PricingCurrency: "USD",
			BaseURL:         upstream.URL + "/v1",
			IsLocal:         false,
			Enabled:         true,
		},
		APIKey: "sk-test-abort",
	}

	proxy, _ := NewProxyHandler(tokens, backend, WithHTTPClient(upstream.Client()))
	gw := httptest.NewServer(proxy)
	defer gw.Close()

	runTok, _ := tokens.Issue(RunTokenClaims{
		RunID:       "00000000-0000-0000-0000-000000000299",
		OrgID:       "00000000-0000-0000-0000-000000000010",
		ModelPolicy: ModelPolicyAny,
	}, 10*time.Minute)

	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, gw.URL+"/gateway/openai/v1/chat/completions",
		bytes.NewBufferString(`{"model":"default","stream":true,"messages":[{"role":"user","content":"write a very long essay about distributed systems"}]}`))
	req.Header.Set("Authorization", "Bearer "+runTok)
	req.Header.Set("Content-Type", "application/json")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("abort request: %v", err)
	}

	// Read first SSE event to verify zero-buffer immediate flush, then abort!
	reader := bufio.NewReader(resp.Body)
	line, err := reader.ReadString('\n')
	if err != nil {
		t.Fatalf("read first SSE line: %v", err)
	}
	if !strings.Contains(line, "partial output chunk") {
		t.Fatalf("expected immediate streamed chunk, got %q", line)
	}
	<-chunkSent
	cancel()
	_ = resp.Body.Close()

	select {
	case rec := <-backend.usageCh:
		if !rec.IsEstimated {
			t.Fatalf("expected IsEstimated=true on client abort, got %+v", rec)
		}
		if rec.PromptTokens <= 0 || rec.CompletionTokens <= 0 {
			t.Fatalf("expected non-zero estimated tokens on abort, got %+v", rec)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for detached abort usage record")
	}
	proxy.Wait()
}
