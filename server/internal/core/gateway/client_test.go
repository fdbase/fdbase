package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

type stubProxyBackend struct {
	mu       sync.Mutex
	resolved *ResolvedModel
	err      error
	policy   string
	usage    []UsageRecord
}

func (s *stubProxyBackend) ResolveModelForProtocol(_ context.Context, _, _, _ string) (*ResolvedModel, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.err != nil {
		return nil, s.err
	}
	if s.resolved == nil {
		return nil, ErrModelNotFound
	}
	cp := *s.resolved
	return &cp, nil
}

func (s *stubProxyBackend) SpaceModelPolicy(_ context.Context, _ string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.policy == "" {
		return ModelPolicyAny, nil
	}
	return s.policy, nil
}

func (s *stubProxyBackend) RecordUsage(_ context.Context, rec UsageRecord) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.usage = append(s.usage, rec)
	return nil
}

func TestClient_StreamChatCompletion_OpenAI_ToolsAndThinking(t *testing.T) {
	var capturedAuth string
	var capturedBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			t.Errorf("unexpected path: %s", r.URL.Path)
		}
		capturedAuth = r.Header.Get("Authorization")
		_ = json.NewDecoder(r.Body).Decode(&capturedBody)

		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		chunks := []string{
			`{"choices":[{"delta":{"reasoning_content":"Let me check "}}]}`,
			`{"choices":[{"delta":{"content":"Searching KB..."}}]}`,
			`{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_kb_1","type":"function","function":{"name":"kb_search","arguments":"{\"query\":"}}]}}]}`,
			`{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"Q3 revenue\"}"}}]}}]}`,
			`{"choices":[{"finish_reason":"tool_calls","delta":{}}],"usage":{"prompt_tokens":120,"completion_tokens":45,"prompt_tokens_details":{"cached_tokens":20}}}`,
		}
		for _, c := range chunks {
			fmt.Fprintf(w, "data: %s\n\n", c)
			if flusher != nil {
				flusher.Flush()
			}
		}
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer srv.Close()

	backend := &stubProxyBackend{
		resolved: &ResolvedModel{
			Alias:         "default",
			UpstreamModel: "deepseek-chat",
			Provider: Provider{
				ID:                    "prov-1",
				Slug:                  "deepseek",
				ProviderPreset:        "deepseek",
				Protocol:              ProtocolOpenAI,
				PricingCurrency:       "CNY",
				BaseURL:               srv.URL + "/v1",
				HasAPIKey:             true,
				GatewayRewriteProfile: "deepseek",
				Enabled:               true,
			},
			APIKey:                "sk-test-secret",
			InputPricePer1MCents:  100,
			OutputPricePer1MCents: 200,
		},
	}

	cl := NewClient(backend, WithAllowEnvFallback(false), WithClientHTTP(srv.Client()))
	var gotThink, gotText strings.Builder
	resp, err := cl.StreamChatCompletion(context.Background(), ChatRequest{
		OrgID:      "00000000-0000-0000-0000-000000000001",
		SpaceID:    "00000000-0000-0000-0000-000000000002",
		ModelAlias: "default",
		Messages: []ChatMessage{
			{Role: "system", Content: "You are helpful."},
			{Role: "user", Content: "Find Q3 revenue"},
		},
		Tools: []ChatToolDef{
			{
				Name:        "kb_search",
				Description: "Search knowledge base",
				Parameters:  json.RawMessage(`{"type":"object","properties":{"query":{"type":"string"}}}`),
			},
		},
	}, func(d ChatDelta) {
		gotThink.WriteString(d.ThinkingDelta)
		gotText.WriteString(d.TextDelta)
	})
	if err != nil {
		t.Fatalf("StreamChatCompletion failed: %v", err)
	}
	if capturedAuth != "Bearer sk-test-secret" {
		t.Fatalf("expected Bearer auth header, got %q", capturedAuth)
	}
	if resp.Content != "Searching KB..." || gotText.String() != "Searching KB..." {
		t.Fatalf("unexpected content=%q streamed=%q", resp.Content, gotText.String())
	}
	if resp.ReasoningContent != "Let me check " || gotThink.String() != "Let me check " {
		t.Fatalf("unexpected reasoning=%q", resp.ReasoningContent)
	}
	if len(resp.ToolCalls) != 1 || resp.ToolCalls[0].ID != "call_kb_1" || resp.ToolCalls[0].Function.Name != "kb_search" {
		t.Fatalf("unexpected tool calls: %+v", resp.ToolCalls)
	}
	if resp.ToolCalls[0].Function.Arguments != `{"query":"Q3 revenue"}` {
		t.Fatalf("unexpected tool args: %s", resp.ToolCalls[0].Function.Arguments)
	}
	if resp.Usage.PromptTokens != 120 || resp.Usage.CompletionTokens != 45 || resp.Usage.CachedTokens != 20 {
		t.Fatalf("unexpected usage: %+v", resp.Usage)
	}
	if len(backend.usage) != 1 || backend.usage[0].Model != "deepseek-chat" {
		t.Fatalf("expected recorded usage, got %+v", backend.usage)
	}
}

func TestClient_StreamChatCompletion_Anthropic_Protocol(t *testing.T) {
	var capturedKey string
	var capturedBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/messages" {
			t.Errorf("unexpected anthropic path: %s", r.URL.Path)
		}
		capturedKey = r.Header.Get("x-api-key")
		_ = json.NewDecoder(r.Body).Decode(&capturedBody)

		w.Header().Set("Content-Type", "text/event-stream")
		frames := []string{
			"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":50,\"output_tokens\":0}}}\n\n",
			"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
			"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Hello Claude\"}}\n\n",
			"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"table_list\",\"input\":{}}}\n\n",
			"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"limit\\\":5}\"}}\n\n",
			"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":18}}\n\n",
			"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
		}
		for _, f := range frames {
			fmt.Fprint(w, f)
		}
	}))
	defer srv.Close()

	backend := &stubProxyBackend{
		resolved: &ResolvedModel{
			Alias:         "default",
			UpstreamModel: "claude-sonnet-4-6",
			Provider: Provider{
				ID:        "prov-anthro",
				Slug:      "anthropic",
				Protocol:  ProtocolAnthropic,
				BaseURL:   srv.URL,
				HasAPIKey: true,
				Enabled:   true,
			},
			APIKey: "sk-ant-test",
		},
	}

	cl := NewClient(backend, WithAllowEnvFallback(false), WithClientHTTP(srv.Client()))
	var streamed strings.Builder
	resp, err := cl.StreamChatCompletion(context.Background(), ChatRequest{
		OrgID: "org-1",
		Messages: []ChatMessage{
			{Role: "system", Content: "System instruction"},
			{Role: "user", Content: "List tables"},
		},
		Tools: []ChatToolDef{
			{Name: "table_list", Description: "List tables"},
		},
	}, func(d ChatDelta) {
		streamed.WriteString(d.TextDelta)
	})
	if err != nil {
		t.Fatalf("anthropic stream failed: %v", err)
	}
	if capturedKey != "sk-ant-test" {
		t.Fatalf("expected x-api-key header, got %q", capturedKey)
	}
	if capturedBody["system"] != "System instruction" {
		t.Fatalf("expected top-level system prompt, got %#v", capturedBody["system"])
	}
	if resp.Content != "Hello Claude" || streamed.String() != "Hello Claude" {
		t.Fatalf("unexpected anthropic text: %q", resp.Content)
	}
	if len(resp.ToolCalls) != 1 || resp.ToolCalls[0].ID != "toolu_1" || resp.ToolCalls[0].Function.Name != "table_list" {
		t.Fatalf("unexpected anthropic tool calls: %+v", resp.ToolCalls)
	}
	if resp.Usage.PromptTokens != 50 || resp.Usage.CompletionTokens != 18 {
		t.Fatalf("unexpected anthropic usage: %+v", resp.Usage)
	}
}

func TestClient_LocalOnlyBlocksRemote(t *testing.T) {
	backend := &stubProxyBackend{
		policy: ModelPolicyLocalOnly,
		resolved: &ResolvedModel{
			UpstreamModel: "gpt-4.1",
			Provider: Provider{
				ID:        "prov-cloud",
				Slug:      "openai",
				Protocol:  ProtocolOpenAI,
				IsLocal:   false,
				HasAPIKey: true,
				Enabled:   true,
			},
			APIKey: "sk-cloud",
		},
	}
	cl := NewClient(backend, WithAllowEnvFallback(false))
	_, err := cl.ResolveUsableModel(context.Background(), "org-1", "space-1", "", "default")
	if !errors.Is(err, ErrLocalOnlyViolation) {
		t.Fatalf("expected ErrLocalOnlyViolation, got %v", err)
	}
}

func TestClient_Embed(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/embeddings" {
			t.Errorf("unexpected path: %s", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		// Return out-of-order indices to verify sorting.
		fmt.Fprint(w, `{"model":"text-embedding-3-small","data":[{"index":1,"embedding":[0.4,0.5,0.6]},{"index":0,"embedding":[0.1,0.2,0.3]}],"usage":{"prompt_tokens":12,"total_tokens":12}}`)
	}))
	defer srv.Close()

	backend := &stubProxyBackend{
		resolved: &ResolvedModel{
			Alias:         "embedding",
			UpstreamModel: "text-embedding-3-small",
			EmbeddingDim:  3,
			Provider: Provider{
				ID:        "prov-emb",
				Slug:      "openai",
				Protocol:  ProtocolOpenAI,
				BaseURL:   srv.URL + "/v1",
				HasAPIKey: true,
				Enabled:   true,
			},
			APIKey: "sk-emb",
		},
	}
	cl := NewClient(backend, WithAllowEnvFallback(false), WithClientHTTP(srv.Client()))
	res, err := cl.Embed(context.Background(), EmbedRequest{
		OrgID: "org-1",
		Texts: []string{"first", "second"},
	})
	if err != nil {
		t.Fatalf("Embed failed: %v", err)
	}
	if res.Dim != 3 || len(res.Embeddings) != 2 {
		t.Fatalf("unexpected embed result: dim=%d len=%d", res.Dim, len(res.Embeddings))
	}
	if res.Embeddings[0][0] != 0.1 || res.Embeddings[1][0] != 0.4 {
		t.Fatalf("expected sorted embeddings, got %+v", res.Embeddings)
	}
}
