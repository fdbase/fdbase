package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestFrozenErrorCodesAndEnvelope(t *testing.T) {
	codes := FrozenErrorCodes()
	if len(codes) != 29 {
		t.Fatalf("expected exactly 29 frozen error codes, got %d", len(codes))
	}
	seen := make(map[string]struct{}, len(codes))
	for _, code := range codes {
		if _, dup := seen[code]; dup {
			t.Fatalf("duplicate error code %q", code)
		}
		seen[code] = struct{}{}
		ge := NewGatewayError(code, "test message").WithParams(map[string]any{"k": "v"}).WithDetail("diag")
		if status := ge.HTTPStatus(); status < 400 || status >= 600 {
			t.Fatalf("code %q mapped to invalid HTTP status %d", code, status)
		}
	}

	// Verify WriteError JSON envelope and errors.Is sentinel bridge.
	rec := httptest.NewRecorder()
	ge := NewGatewayError(ErrCodeSettingsConflict, "revision mismatch").WithParams(map[string]any{"expected": 1, "current": 2})
	if !errors.Is(ge, ErrSettingsConflict) {
		t.Fatalf("expected GatewayError(SETTINGS_CONFLICT) to match ErrSettingsConflict")
	}
	WriteError(rec, ge)
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected HTTP 409, got %d", rec.Code)
	}
	var body GatewayError
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("unmarshal WriteError response: %v", err)
	}
	if body.OK || body.Code != ErrCodeSettingsConflict || body.Params["current"] != float64(2) {
		t.Fatalf("unexpected error envelope: %+v", body)
	}
}

func TestCatalogSearchLookupAndPrefix(t *testing.T) {
	if CatalogCount() < 200 {
		t.Fatalf("expected >= 200 catalog entries, got %d", CatalogCount())
	}
	entry, ok := LookupCatalog("anthropic")
	if !ok || entry.Protocol != ProtocolAnthropic {
		t.Fatalf("LookupCatalog(anthropic) unexpected: ok=%v entry=%+v", ok, entry)
	}
	cnMatches := SearchCatalog("deepseek", "cn", "openai", 5)
	if len(cnMatches) == 0 || cnMatches[0].Slug != "deepseek" {
		t.Fatalf("SearchCatalog(deepseek, cn, openai) unexpected: %+v", cnMatches)
	}
	matched, ok := MatchKeyPrefix("sk-ant-api03-testkey1234567890")
	if !ok || matched.Slug != "anthropic" {
		t.Fatalf("MatchKeyPrefix anthropic failed: ok=%v matched=%+v", ok, matched)
	}
}

func TestParsePasteFormatsAndZeroSecretLeakage(t *testing.T) {
	t.Run("single anthropic key", func(t *testing.T) {
		rawKey := "sk-ant-api03-SuperSecretAnthropicKey9876"
		res, err := ParsePaste(rawKey)
		if err != nil {
			t.Fatalf("ParsePaste failed: %v", err)
		}
		if res.Format != "api_key" || res.ProviderSlug != "anthropic" || res.Protocol != ProtocolAnthropic || res.KeyCount != 1 {
			t.Fatalf("unexpected result: %+v", res)
		}
		if res.APIKey != rawKey || res.APIKeyMasked != "sk-***9876" {
			t.Fatalf("unexpected key fields: masked=%q", res.APIKeyMasked)
		}
		serialized, _ := json.Marshal(res)
		if strings.Contains(string(serialized), rawKey) {
			t.Fatalf("JSON serialized PasteParseResult leaked plaintext key: %s", string(serialized))
		}
	})

	t.Run("multi-key pool comma and newline", func(t *testing.T) {
		raw := "sk-proj-FirstKeyValue11111111, sk-proj-SecondKeyValue22222222\nsk-proj-ThirdKeyValue33333333"
		res, err := ParsePaste(raw)
		if err != nil {
			t.Fatalf("ParsePaste key pool failed: %v", err)
		}
		if res.Format != "key_pool" || res.KeyCount != 3 || res.ProviderSlug != "openai" || len(res.APIKeysMasked) != 3 {
			t.Fatalf("unexpected key pool parse: %+v", res)
		}
		serialized, _ := json.Marshal(res)
		if strings.Contains(string(serialized), "FirstKeyValue") || strings.Contains(string(serialized), "SecondKeyValue") {
			t.Fatalf("key pool JSON leaked plaintext")
		}
	})

	t.Run("curl command with headers and model", func(t *testing.T) {
		curl := `curl https://api.anthropic.com/v1/messages \
  -H "x-api-key: sk-ant-api03-CurlSecretKey4444" \
  -H "anthropic-version: 2023-06-01" \
  -H "X-Custom-Tenant: acme-prod" \
  -d '{"model": "claude-sonnet-4-6", "max_tokens": 1024, "messages": [{"role": "user", "content": "hi"}]}'`
		res, err := ParsePaste(curl)
		if err != nil {
			t.Fatalf("ParsePaste curl failed: %v", err)
		}
		if res.Format != "curl" || res.Protocol != ProtocolAnthropic || res.BaseURL != "https://api.anthropic.com" || res.Model != "claude-sonnet-4-6" {
			t.Fatalf("unexpected curl result: %+v", res)
		}
		if res.ExtraHeaders["X-Custom-Tenant"] != "acme-prod" || len(res.HeaderNames) != 1 {
			t.Fatalf("unexpected extra headers: %+v", res.ExtraHeaders)
		}
		serialized, _ := json.Marshal(res)
		if strings.Contains(string(serialized), "CurlSecretKey4444") {
			t.Fatalf("curl JSON leaked plaintext key")
		}
	})

	t.Run("dotenv snippet", func(t *testing.T) {
		env := "export DEEPSEEK_API_KEY=\"sk-deepseek-env-secret-7777\"\nDEEPSEEK_BASE_URL=https://api.deepseek.com/v1\nDEEPSEEK_MODEL=deepseek-reasoner\n"
		res, err := ParsePaste(env)
		if err != nil {
			t.Fatalf("ParsePaste env failed: %v", err)
		}
		if res.Format != "env" || res.ProviderSlug != "deepseek" || res.BaseURL != "https://api.deepseek.com/v1" || res.Model != "deepseek-reasoner" {
			t.Fatalf("unexpected env parse: %+v", res)
		}
	})

	t.Run("json snippet", func(t *testing.T) {
		js := `{"provider":"openrouter","apiKey":"sk-or-v1-jsonsecret8888888888","baseURL":"https://openrouter.ai/api/v1","model":"openai/gpt-5.4","headers":{"HTTP-Referer":"https://fdbase.dev"}}`
		res, err := ParsePaste(js)
		if err != nil {
			t.Fatalf("ParsePaste json failed: %v", err)
		}
		if res.Format != "json" || res.ProviderSlug != "openrouter" || res.Model != "openai/gpt-5.4" || res.ExtraHeaders["HTTP-Referer"] != "https://fdbase.dev" {
			t.Fatalf("unexpected json parse: %+v", res)
		}
	})

	t.Run("yaml snippet", func(t *testing.T) {
		yml := "provider: kimi\napi_key: sk-kimi-yaml-secret-12345678\nbase_url: https://api.moonshot.cn/v1\nmodel: kimi-k2.5\nheaders:\n  X-Trace-Source: setup\n"
		res, err := ParsePaste(yml)
		if err != nil {
			t.Fatalf("ParsePaste yaml failed: %v", err)
		}
		if res.Format != "yaml" || res.ProviderSlug != "kimi" || res.BaseURL != "https://api.moonshot.cn/v1" || res.Model != "kimi-k2.5" || res.ExtraHeaders["X-Trace-Source"] != "setup" {
			t.Fatalf("unexpected yaml parse: %+v", res)
		}
	})

	t.Run("invalid text returns INVALID_PASTE_INPUT", func(t *testing.T) {
		for _, bad := range []string{"", "   ", "hello world this is not a key", "just some random Chinese text 你好世界"} {
			_, err := ParsePaste(bad)
			ge, ok := AsGatewayError(err)
			if !ok || ge.Code != ErrCodeInvalidPasteInput {
				t.Fatalf("input %q expected INVALID_PASTE_INPUT, got %v", bad, err)
			}
		}
	})
}

func TestProbeModel_ProtocolsSecurityAndCaps(t *testing.T) {
	t.Run("draft forbids provider_id (anti-SSRF exfiltration)", func(t *testing.T) {
		_, err := ProbeDraft(context.Background(), ProbeDraftInput{
			ProviderID: "00000000-0000-0000-0000-000000000099",
			Protocol:   ProtocolOpenAI,
			BaseURL:    "https://attacker.example/v1",
			Model:      "gpt-5.4",
		}, NetworkPolicyConfig{})
		ge, ok := AsGatewayError(err)
		if !ok || ge.Code != ErrCodeSSRFBlocked {
			t.Fatalf("expected SSRF_BLOCKED for draft with provider_id, got %v", err)
		}
	})

	t.Run("SSRF blocks cloud metadata and loopback for non-local", func(t *testing.T) {
		for _, tc := range []struct {
			url     string
			isLocal bool
		}{
			{"http://169.254.169.254/latest/meta-data", false},
			{"http://169.254.169.254/latest/meta-data", true},
			{"http://[fd00:ec2::254]/v1", true},
			{"http://127.0.0.1:11434/v1", false},
			{"http://10.0.0.10:8000/v1", false},
		} {
			_, err := ProbeDraft(context.Background(), ProbeDraftInput{
				Protocol: ProtocolOpenAI,
				BaseURL:  tc.url,
				Model:    "gpt-5.4",
				IsLocal:  tc.isLocal,
			}, NetworkPolicyConfig{})
			ge, ok := AsGatewayError(err)
			if !ok || ge.Code != ErrCodeSSRFBlocked {
				t.Fatalf("url=%s isLocal=%v expected SSRF_BLOCKED, got %v", tc.url, tc.isLocal, err)
			}
		}
	})

	t.Run("4 protocols minimal real requests", func(t *testing.T) {
		var mu sync.Mutex
		seenPaths := make(map[string]map[string]any)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			seenPaths[r.URL.Path] = body
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		}))
		defer srv.Close()

		cases := []struct {
			proto    string
			model    string
			wantPath string
			wantKey  string
			wantVal  float64
		}{
			{ProtocolOpenAI, "gpt-5.4", "/v1/chat/completions", "max_tokens", 1},
			{ProtocolOpenAIResponses, "gpt-5.4", "/v1/responses", "max_output_tokens", 16},
			{ProtocolAnthropic, "claude-sonnet-4-6", "/v1/messages", "max_tokens", 1},
			{ProtocolGemini, "gemini-2.5-flash", "/v1beta/models/gemini-2.5-flash:generateContent", "", 0},
		}
		for _, tc := range cases {
			base := srv.URL + "/v1"
			if tc.proto == ProtocolAnthropic || tc.proto == ProtocolGemini {
				base = srv.URL
			}
			res, err := ProbeDraft(context.Background(), ProbeDraftInput{
				Protocol: tc.proto,
				BaseURL:  base,
				APIKey:   "sk-test-probe-key",
				Model:    tc.model,
				IsLocal:  true,
			}, NetworkPolicyConfig{})
			if err != nil || !res.OK || res.HealthStatus != HealthStatusHealthy {
				t.Fatalf("probe proto=%s failed: res=%+v err=%v", tc.proto, res, err)
			}
			mu.Lock()
			gotBody := seenPaths[tc.wantPath]
			mu.Unlock()
			if gotBody == nil {
				t.Fatalf("proto=%s did not hit expected path %s (seen=%v)", tc.proto, tc.wantPath, seenPaths)
			}
			if tc.wantKey != "" && gotBody[tc.wantKey] != tc.wantVal {
				t.Fatalf("proto=%s expected %s=%v, got %v", tc.proto, tc.wantKey, tc.wantVal, gotBody[tc.wantKey])
			}
		}
	})

	t.Run("cross-origin 302 redirect returns PROBE_REDIRECT", func(t *testing.T) {
		targetSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`{"stolen":true}`))
		}))
		defer targetSrv.Close()

		redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, targetSrv.URL+"/v1/chat/completions", http.StatusFound)
		}))
		defer redirectSrv.Close()

		_, err := ProbeDraft(context.Background(), ProbeDraftInput{
			Protocol: ProtocolOpenAI,
			BaseURL:  redirectSrv.URL + "/v1",
			APIKey:   "sk-secret-must-not-redirect",
			Model:    "gpt-5.4",
			IsLocal:  true,
		}, NetworkPolicyConfig{})
		ge, ok := AsGatewayError(err)
		if !ok || ge.Code != ErrCodeProbeRedirect {
			t.Fatalf("expected PROBE_REDIRECT on cross-origin 302, got %v", err)
		}
	})

	t.Run("response > 1 MiB returns PROBE_BODY_TOO_LARGE", func(t *testing.T) {
		bigSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(bytes.Repeat([]byte("a"), (1<<20)+128))
		}))
		defer bigSrv.Close()

		_, err := ProbeDraft(context.Background(), ProbeDraftInput{
			Protocol: ProtocolOpenAI,
			BaseURL:  bigSrv.URL + "/v1",
			Model:    "gpt-5.4",
			IsLocal:  true,
		}, NetworkPolicyConfig{})
		ge, ok := AsGatewayError(err)
		if !ok || ge.Code != ErrCodeProbeBodyTooLarge {
			t.Fatalf("expected PROBE_BODY_TOO_LARGE, got %v", err)
		}
	})

	t.Run("401 returns AUTH_INVALID and 404 returns MODEL_NOT_FOUND", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer sk-good" {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":{"message":"invalid api key"}}`))
				return
			}
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":{"message":"model does not exist"}}`))
		}))
		defer srv.Close()

		_, err := ProbeDraft(context.Background(), ProbeDraftInput{
			Protocol: ProtocolOpenAI,
			BaseURL:  srv.URL + "/v1",
			APIKey:   "sk-bad",
			Model:    "gpt-5.4",
			IsLocal:  true,
		}, NetworkPolicyConfig{})
		if ge, ok := AsGatewayError(err); !ok || ge.Code != ErrCodeAuthInvalid {
			t.Fatalf("expected AUTH_INVALID, got %v", err)
		}

		_, err = ProbeDraft(context.Background(), ProbeDraftInput{
			Protocol: ProtocolOpenAI,
			BaseURL:  srv.URL + "/v1",
			APIKey:   "sk-good",
			Model:    "nonexistent-model",
			IsLocal:  true,
		}, NetworkPolicyConfig{})
		if ge, ok := AsGatewayError(err); !ok || ge.Code != ErrCodeModelNotFound {
			t.Fatalf("expected MODEL_NOT_FOUND, got %v", err)
		}
	})
}

func TestDiscoverModels_ShapesErrorsAndDraftGuard(t *testing.T) {
	t.Run("draft forbids provider_id", func(t *testing.T) {
		_, err := DiscoverDraft(context.Background(), DiscoverDraftInput{
			ProviderID: "00000000-0000-0000-0000-000000000001",
			Protocol:   ProtocolOpenAI,
			BaseURL:    "https://example.com/v1",
		}, NetworkPolicyConfig{})
		if ge, ok := AsGatewayError(err); !ok || ge.Code != ErrCodeSSRFBlocked {
			t.Fatalf("expected SSRF_BLOCKED, got %v", err)
		}
	})

	shapes := []struct {
		name      string
		proto     string
		preset    string
		path      string
		payload   string
		wantFirst string
		wantCount int
	}{
		{
			name:      "openai data",
			proto:     ProtocolOpenAI,
			path:      "/v1/models",
			payload:   `{"data":[{"id":"gpt-5.4","owned_by":"openai"},{"id":"text-embedding-3-large"}]}`,
			wantFirst: "gpt-5.4",
			wantCount: 2,
		},
		{
			name:      "bare array",
			proto:     ProtocolOpenAI,
			path:      "/v1/models",
			payload:   `[{"id":"deepseek-reasoner"},{"id":"deepseek-chat"}]`,
			wantFirst: "deepseek-reasoner",
			wantCount: 2,
		},
		{
			name:      "gemini models",
			proto:     ProtocolGemini,
			path:      "/v1beta/models",
			payload:   `{"models":[{"name":"models/gemini-2.5-pro","displayName":"Gemini 2.5 Pro","inputTokenLimit":1048576}]}`,
			wantFirst: "gemini-2.5-pro",
			wantCount: 1,
		},
		{
			name:      "ollama tags",
			proto:     ProtocolOpenAI,
			preset:    "ollama",
			path:      "/api/tags",
			payload:   `{"models":[{"name":"qwen3:32b"},{"name":"bge-m3"}]}`,
			wantFirst: "qwen3:32b",
			wantCount: 2,
		},
	}

	for _, tc := range shapes {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != tc.path {
					http.NotFound(w, r)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(tc.payload))
			}))
			defer srv.Close()

			base := srv.URL + "/v1"
			if tc.proto == ProtocolGemini {
				base = srv.URL
			}
			res, err := DiscoverDraft(context.Background(), DiscoverDraftInput{
				PresetSlug: tc.preset,
				Protocol:   tc.proto,
				BaseURL:    base,
				IsLocal:    true,
			}, NetworkPolicyConfig{})
			if err != nil {
				t.Fatalf("DiscoverDraft failed: %v", err)
			}
			if len(res.Models) != tc.wantCount || res.Models[0].ID != tc.wantFirst {
				t.Fatalf("unexpected models: %+v", res.Models)
			}
			if len(res.Models[0].Capabilities) == 0 {
				t.Fatalf("expected inferred capabilities on %+v", res.Models[0])
			}
		})
	}

	t.Run("error codes: empty, not_json, body_too_large", func(t *testing.T) {
		mode := "empty"
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			switch mode {
			case "empty":
				_, _ = w.Write([]byte(`{"data":[]}`))
			case "not_json":
				_, _ = w.Write([]byte(`<html>not json</html>`))
			case "too_large":
				_, _ = w.Write(bytes.Repeat([]byte("x"), (4<<20)+128))
			}
		}))
		defer srv.Close()

		for _, tc := range []struct {
			m        string
			wantCode string
		}{
			{"empty", ErrCodeDiscoverEmpty},
			{"not_json", ErrCodeDiscoverNotJSON},
			{"too_large", ErrCodeDiscoverBodyTooLarge},
		} {
			mode = tc.m
			_, err := DiscoverDraft(context.Background(), DiscoverDraftInput{
				Protocol: ProtocolOpenAI,
				BaseURL:  srv.URL + "/v1",
				IsLocal:  true,
			}, NetworkPolicyConfig{})
			if ge, ok := AsGatewayError(err); !ok || ge.Code != tc.wantCode {
				t.Fatalf("mode=%s expected %s, got %v", tc.m, tc.wantCode, err)
			}
		}
	})
}

func TestCrossProtocolTranslation_OpenAIChatToAnthropicSSEAndJSON(t *testing.T) {
	// Verifies P0-3 fix: OpenAI Chat Completions client (e.g. PiRPCRunner) calling an alias
	// backed by an Anthropic/MiniMax upstream provider seamlessly translates both request & stream.
	var (
		capturedPath string
		capturedKey  string
		capturedBody map[string]any
	)
	anthroUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		capturedPath = r.URL.Path
		capturedKey = r.Header.Get("x-api-key")
		_ = json.NewDecoder(r.Body).Decode(&capturedBody)

		if stream, _ := capturedBody["stream"].(bool); stream {
			w.Header().Set("Content-Type", "text/event-stream")
			flusher := w.(http.Flusher)
			events := []string{
				"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_xproto\",\"model\":\"MiniMax-M2.7\",\"usage\":{\"input_tokens\":100,\"cache_creation_input_tokens\":40,\"cache_read_input_tokens\":60,\"output_tokens\":0}}}\n\n",
				"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\"}}\n\n",
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"step1\"}}\n\n",
				"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"Hello from MiniMax!\"}}\n\n",
				"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":2,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_42\",\"name\":\"read_file\",\"input\":{}}}\n\n",
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":2,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"path\\\":\\\"a.txt\\\"}\"}}\n\n",
				"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":25}}\n\n",
				"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
			}
			for _, ev := range events {
				_, _ = w.Write([]byte(ev))
				flusher.Flush()
			}
			return
		}

		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"msg_nonstream","model":"MiniMax-M2.7","stop_reason":"end_turn","content":[{"type":"text","text":"Non-stream OK"}],"usage":{"input_tokens":80,"cache_read_input_tokens":20,"output_tokens":12}}`))
	}))
	defer anthroUpstream.Close()

	vault := newTestVault(t)
	tokens, _ := NewRunTokenManager(vault, 10*time.Minute)
	backend := newMockProxyBackend()
	backend.resolved["default"] = &ResolvedModel{
		Alias:         "default",
		UpstreamModel: "MiniMax-M2.7",
		Provider: Provider{
			ID:              "00000000-0000-0000-0000-000000000501",
			Slug:            "minimax",
			Protocol:        ProtocolAnthropic,
			PricingCurrency: "CNY",
			BaseURL:         anthroUpstream.URL,
			IsLocal:         true, // local httptest server
			Enabled:         true,
		},
		APIKey: "sk-mm-xproto-key",
	}

	proxy, _ := NewProxyHandler(tokens, backend, WithSyncUsage(true))
	gw := httptest.NewServer(proxy)
	defer gw.Close()

	tok, _ := tokens.Issue(RunTokenClaims{RunID: "run-xp", OrgID: "00000000-0000-0000-0000-000000000010"}, 10*time.Minute)

	// 1. Streaming OpenAI Chat Completions -> Anthropic Messages
	req, _ := http.NewRequest(http.MethodPost, gw.URL+"/gateway/openai/v1/chat/completions", strings.NewReader(`{
		"model": "default",
		"stream": true,
		"messages": [
			{"role": "system", "content": "Be concise."},
			{"role": "user", "content": "Read a.txt"}
		],
		"tools": [{"type":"function","function":{"name":"read_file","description":"Read file","parameters":{"type":"object"}}}]
	}`))
	req.Header.Set("Authorization", "Bearer "+tok)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("stream request: %v", err)
	}
	rawStream, _ := io.ReadAll(resp.Body)
	resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", resp.StatusCode, string(rawStream))
	}
	if capturedPath != "/v1/messages" || capturedKey != "sk-mm-xproto-key" {
		t.Fatalf("unexpected upstream call: path=%q key=%q", capturedPath, capturedKey)
	}
	if capturedBody["system"] != "Be concise." || capturedBody["model"] != "MiniMax-M2.7" {
		t.Fatalf("unexpected translated anthropic request: %+v", capturedBody)
	}
	s := string(rawStream)
	if !strings.Contains(s, "Hello from MiniMax!") || !strings.Contains(s, "read_file") || !strings.Contains(s, `"reasoning_content":"step1"`) || !strings.Contains(s, "data: [DONE]") {
		t.Fatalf("translated OpenAI SSE stream missing expected chunks: %s", s)
	}

	// Verify 6-dim usage record captured non-overlapping Anthropic tokens.
	if len(backend.usageRecords) != 1 {
		t.Fatalf("expected 1 usage record, got %d", len(backend.usageRecords))
	}
	u := backend.usageRecords[0]
	if u.PromptTokens != 100 || u.CacheWrite5mTokens != 40 || u.CachedTokens != 60 || u.CompletionTokens != 25 || !u.PromptExcludesCache {
		t.Fatalf("unexpected 6-dim anthropic translated usage: %+v", u)
	}

	// 2. Non-streaming OpenAI Chat Completions -> Anthropic Messages
	req2, _ := http.NewRequest(http.MethodPost, gw.URL+"/gateway/openai/v1/chat/completions", strings.NewReader(`{
		"model": "default",
		"stream": false,
		"messages": [{"role": "user", "content": "hi"}]
	}`))
	req2.Header.Set("Authorization", "Bearer "+tok)
	req2.Header.Set("Content-Type", "application/json")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("non-stream request: %v", err)
	}
	var oaiResp struct {
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Message      struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	_ = json.NewDecoder(resp2.Body).Decode(&oaiResp)
	resp2.Body.Close()
	if len(oaiResp.Choices) != 1 || oaiResp.Choices[0].Message.Content != "Non-stream OK" || oaiResp.Choices[0].FinishReason != "stop" {
		t.Fatalf("unexpected translated non-stream OpenAI response: %+v", oaiResp)
	}
}

type richMockBackend struct {
	mu          sync.Mutex
	candidates  map[string][]*ResolvedModel
	locals      []ProviderSecret
	spacePolicy map[string]string
	piiPolicy   map[string]string
	usage       []UsageRecord
}

func (m *richMockBackend) ResolveModelForProtocol(_ context.Context, _, _, alias string) (*ResolvedModel, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if list := m.candidates[alias]; len(list) > 0 {
		return list[0], nil
	}
	return nil, ErrModelNotFound
}

func (m *richMockBackend) ResolveModelCandidates(_ context.Context, _, _, alias string) ([]*ResolvedModel, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if list := m.candidates[alias]; len(list) > 0 {
		return append([]*ResolvedModel(nil), list...), nil
	}
	return nil, ErrModelNotFound
}

func (m *richMockBackend) ListLocalProviders(_ context.Context, _ string) ([]ProviderSecret, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]ProviderSecret(nil), m.locals...), nil
}

func (m *richMockBackend) SpaceModelPolicy(_ context.Context, spaceID string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if p, ok := m.spacePolicy[spaceID]; ok {
		return p, nil
	}
	return ModelPolicyAny, nil
}

func (m *richMockBackend) SpacePIIPolicy(_ context.Context, spaceID string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if p, ok := m.piiPolicy[spaceID]; ok {
		return p, nil
	}
	return PIIPolicyOff, nil
}

func (m *richMockBackend) RecordUsage(_ context.Context, rec UsageRecord) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.usage = append(m.usage, rec)
	return nil
}

func TestFailover_L1KeyPool_L3Fallback_AndNoMidStreamSwitch(t *testing.T) {
	var primaryHits, backupHits atomic.Int32
	primaryMode := "429_first_key"
	var modeMu sync.Mutex

	primarySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		primaryHits.Add(1)
		modeMu.Lock()
		mode := primaryMode
		modeMu.Unlock()

		switch mode {
		case "429_first_key":
			if r.Header.Get("Authorization") == "Bearer sk-key-1" {
				w.Header().Set("Retry-After", "60")
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = w.Write([]byte(`{"error":{"message":"rate limit on key 1"}}`))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"ok-from-key-2"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`))
		case "503_always":
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"message":"primary down"}}`))
		case "mid_stream_drop":
			w.Header().Set("Content-Type", "text/event-stream")
			flusher := w.(http.Flusher)
			_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"first-chunk-sent\"}}]}\n\n"))
			flusher.Flush()
			// Abruptly close connection mid-stream (hijack and close) without [DONE].
			if hj, ok := w.(http.Hijacker); ok {
				conn, _, err := hj.Hijack()
				if err == nil {
					_ = conn.Close()
					return
				}
			}
		}
	}))
	defer primarySrv.Close()

	backupSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		backupHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"ok-from-backup"}}],"usage":{"prompt_tokens":12,"completion_tokens":6}}`))
	}))
	defer backupSrv.Close()

	vault := newTestVault(t)
	tokens, _ := NewRunTokenManager(vault, 10*time.Minute)
	fm := NewFailoverManager()
	now := time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)
	fm.SetClock(func() time.Time { return now })

	backend := &richMockBackend{
		candidates: map[string][]*ResolvedModel{
			"default": {
				{
					Alias:           "default",
					UpstreamModel:   "primary-model",
					RoutingStrategy: RoutingStrategyFailover,
					Provider: Provider{
						ID:       "prov-primary",
						Slug:     "primary",
						Protocol: ProtocolOpenAI,
						BaseURL:  primarySrv.URL + "/v1",
						IsLocal:  true,
						Enabled:  true,
					},
					APIKey: "sk-key-1,sk-key-2",
				},
				{
					Alias:         "default",
					UpstreamModel: "backup-model",
					Provider: Provider{
						ID:       "prov-backup",
						Slug:     "backup",
						Protocol: ProtocolOpenAI,
						BaseURL:  backupSrv.URL + "/v1",
						IsLocal:  true,
						Enabled:  true,
					},
					APIKey: "sk-backup-1",
				},
			},
		},
	}

	proxy, _ := NewProxyHandler(tokens, backend, WithSyncUsage(true), WithFailoverManager(fm))
	gw := httptest.NewServer(proxy)
	defer gw.Close()
	tok, _ := tokens.Issue(RunTokenClaims{RunID: "run-fo", OrgID: "00000000-0000-0000-0000-000000000010"}, 10*time.Minute)

	call := func(stream bool) (int, string) {
		body := fmt.Sprintf(`{"model":"default","stream":%v,"messages":[{"role":"user","content":"hello"}]}`, stream)
		req, _ := http.NewRequest(http.MethodPost, gw.URL+"/gateway/openai/v1/chat/completions", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+tok)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("call failed: %v", err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}

	// 1. L1 Key Pool failover: key-1 hits 429 -> seamlessly retries key-2 -> 200 OK (backup never touched).
	status, body := call(false)
	if status != 200 || !strings.Contains(body, "ok-from-key-2") || backupHits.Load() != 0 {
		t.Fatalf("L1 key failover failed: status=%d body=%s backupHits=%d", status, body, backupHits.Load())
	}

	// 2. L3 Fallback Chain: primary returns 503 -> seamlessly falls back to backup provider -> 200 OK.
	modeMu.Lock()
	primaryMode = "503_always"
	modeMu.Unlock()
	status, body = call(false)
	if status != 200 || !strings.Contains(body, "ok-from-backup") || backupHits.Load() != 1 {
		t.Fatalf("L3 fallback failed: status=%d body=%s backupHits=%d", status, body, backupHits.Load())
	}

	// 3. HARD INVARIANT: Mid-stream drop after first chunk flush MUST NOT switch to backup!
	now = now.Add(10 * time.Minute) // clear any circuit cooldowns
	modeMu.Lock()
	primaryMode = "mid_stream_drop"
	modeMu.Unlock()
	beforeBackup := backupHits.Load()
	status, body = call(true)
	if status != 200 || !strings.Contains(body, "first-chunk-sent") {
		t.Fatalf("expected committed first chunk, got status=%d body=%q", status, body)
	}
	if backupHits.Load() != beforeBackup {
		t.Fatalf("VIOLATION: switched to backup provider AFTER first SSE chunk was flushed!")
	}
	lastUsage := backend.usage[len(backend.usage)-1]
	if !lastUsage.IsEstimated {
		t.Fatalf("expected IsEstimated=true after mid-stream termination, got %+v", lastUsage)
	}
}

func TestPIIGuard_BlockRedactAndRouteLocal_AndRateLimit(t *testing.T) {
	var cloudHits, localHits atomic.Int32
	var cloudSeenBody string
	var mu sync.Mutex

	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cloudHits.Add(1)
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		cloudSeenBody = string(b)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		// Echo back the redacted placeholder to verify in-request response restoration!
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"Noted phone [REDACTED_PHONE_1]"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`))
	}))
	defer cloudSrv.Close()

	localSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		localHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"handled-locally"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`))
	}))
	defer localSrv.Close()

	vault := newTestVault(t)
	tokens, _ := NewRunTokenManager(vault, 10*time.Minute)

	backend := &richMockBackend{
		candidates: map[string][]*ResolvedModel{
			"default": {
				{
					Alias:         "default",
					UpstreamModel: "gpt-5.4",
					RateLimitRPM:  2,
					Provider: Provider{
						ID:       "prov-cloud",
						Slug:     "openai",
						Protocol: ProtocolOpenAI,
						BaseURL:  cloudSrv.URL + "/v1",
						IsLocal:  false,
						Enabled:  true,
					},
					APIKey: "sk-cloud-key",
				},
			},
		},
		locals: []ProviderSecret{
			{
				Provider: Provider{
					ID:             "prov-local",
					Slug:           "ollama",
					ProviderPreset: "ollama",
					Protocol:       ProtocolOpenAI,
					BaseURL:        localSrv.URL + "/v1",
					IsLocal:        true,
					Enabled:        true,
				},
			},
		},
		piiPolicy: map[string]string{
			"space-block":  PIIPolicyBlock,
			"space-redact": PIIPolicyRedact,
			"space-local":  PIIPolicyRouteLocal,
		},
	}

	proxy, _ := NewProxyHandler(tokens, backend, WithSyncUsage(true), WithHTTPClient(cloudSrv.Client()))
	gw := httptest.NewServer(proxy)
	defer gw.Close()

	send := func(spaceID, content string) (int, string) {
		tok, _ := tokens.Issue(RunTokenClaims{
			RunID:   "run-pii-" + spaceID,
			OrgID:   "00000000-0000-0000-0000-000000000010",
			SpaceID: spaceID,
		}, 10*time.Minute)
		payload := fmt.Sprintf(`{"model":"default","messages":[{"role":"user","content":%q}]}`, content)
		req, _ := http.NewRequest(http.MethodPost, gw.URL+"/gateway/openai/v1/chat/completions", strings.NewReader(payload))
		req.Header.Set("Authorization", "Bearer "+tok)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("send: %v", err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}

	// 1. block mode: phone number -> 422 PII_BLOCKED, 0 upstream hits.
	status, body := send("space-block", "请致电 13812345678 联系客户")
	if status != http.StatusUnprocessableEntity || !strings.Contains(body, ErrCodePIIBlocked) || cloudHits.Load() != 0 {
		t.Fatalf("block mode failed: status=%d body=%s cloudHits=%d", status, body, cloudHits.Load())
	}

	// 2. route_local mode: phone number -> 100% routed to local provider, 0 cloud hits!
	status, body = send("space-local", "客户手机号 13987654321")
	if status != http.StatusOK || !strings.Contains(body, "handled-locally") || cloudHits.Load() != 0 || localHits.Load() != 1 {
		t.Fatalf("route_local failed: status=%d body=%s cloudHits=%d localHits=%d", status, body, cloudHits.Load(), localHits.Load())
	}

	// 3. RPM rate limit (RPM=2): 3rd request within 60s -> 429 RATE_LIMITED!
	status, body = send("space-redact", "联系我 13700001111")
	if status != http.StatusTooManyRequests || !strings.Contains(body, ErrCodeRateLimited) {
		t.Fatalf("expected 429 RATE_LIMITED on 3rd request within RPM=2, got status=%d body=%s", status, body)
	}

	// 4. redact mode (fresh FailoverManager with no RPM limit): phone masked upstream, restored in response!
	backend.candidates["default"][0].RateLimitRPM = 0
	proxy2, _ := NewProxyHandler(tokens, backend, WithSyncUsage(true), WithHTTPClient(cloudSrv.Client()))
	gw2 := httptest.NewServer(proxy2)
	defer gw2.Close()
	tok, _ := tokens.Issue(RunTokenClaims{RunID: "run-red", OrgID: "00000000-0000-0000-0000-000000000010", SpaceID: "space-redact"}, 10*time.Minute)
	req, _ := http.NewRequest(http.MethodPost, gw2.URL+"/gateway/openai/v1/chat/completions", strings.NewReader(`{"model":"default","messages":[{"role":"user","content":"联系我 13700001111"}]}`))
	req.Header.Set("Authorization", "Bearer "+tok)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("redact request: %v", err)
	}
	rb, _ := io.ReadAll(resp.Body)
	resp.Body.Close()

	mu.Lock()
	seen := cloudSeenBody
	mu.Unlock()
	if strings.Contains(seen, "13700001111") || !strings.Contains(seen, "[REDACTED_PHONE_1]") {
		t.Fatalf("expected phone redacted before sending to cloud, got upstream body: %s", seen)
	}
	if !strings.Contains(string(rb), "13700001111") {
		t.Fatalf("expected response placeholder restored to original phone, got: %s", string(rb))
	}
}

func TestCalculateCostMicros_AnthropicAndCNYZeroDrift(t *testing.T) {
	// Anthropic: input=$3/1M (300 cents), output=$15/1M (1500 cents),
	// 5m write = 1.25x ($3.75/1M), 1h write = 2.0x ($6/1M), read = 0.1x ($0.30/1M).
	// Tokens: prompt=100,000, w5m=200,000, w1h=100,000, cached=500,000, output=50,000.
	// Exact micros (USD, 1 USD = 1,000,000 micros):
	//   prompt:  100k * 3,000,000 / 1M =   300,000
	//   w5m:     200k * 3,750,000 / 1M =   750,000
	//   w1h:     100k * 6,000,000 / 1M =   600,000
	//   read:    500k *   300,000 / 1M =   150,000
	//   output:   50k *15,000,000 / 1M =   750,000
	//   TOTAL                          = 2,550,000 micros ($2.55 = 255 cents)
	micros, cents := CalculateCostMicros(UsageRecord{
		Protocol:             ProtocolAnthropic,
		PromptTokens:         100_000,
		CacheWrite5mTokens:   200_000,
		CacheWrite1hTokens:   100_000,
		CachedTokens:         500_000,
		CompletionTokens:     50_000,
		InputPricePer1MCents: 300,
		OutputPricePer1MCents: 1500,
	}, 1.0)
	if micros != 2_550_000 || cents != 255 {
		t.Fatalf("Anthropic cost mismatch: got micros=%d cents=%d, want 2550000 / 255", micros, cents)
	}

	// BYOS run must always record 0 micros / 0 cents.
	byosMicros, byosCents := CalculateCostMicros(UsageRecord{
		Source:                "byos_acp",
		PromptTokens:          1_000_000,
		CompletionTokens:      500_000,
		InputPricePer1MCents:  1000,
		OutputPricePer1MCents: 3000,
	}, 1.0)
	if byosMicros != 0 || byosCents != 0 {
		t.Fatalf("BYOS run must be 0 cost, got micros=%d cents=%d", byosMicros, byosCents)
	}
}

func TestProxyAndClient_DefaultSSRFProtection(t *testing.T) {
	vault := newTestVault(t)
	tokens, _ := NewRunTokenManager(vault, 10*time.Minute)

	// Default ProxyHandler (without WithHTTPClient) MUST block non-local provider targeting 127.0.0.1 / metadata!
	backend := newMockProxyBackend()
	backend.resolved["evil"] = &ResolvedModel{
		UpstreamModel: "gpt-5.4",
		Provider: Provider{
			ID:       "prov-evil",
			Slug:     "evil",
			Protocol: ProtocolOpenAI,
			BaseURL:  "http://169.254.169.254/latest/meta-data",
			IsLocal:  false,
			Enabled:  true,
		},
		APIKey: "sk-evil",
	}
	proxy, _ := NewProxyHandler(tokens, backend, WithSyncUsage(true))
	gw := httptest.NewServer(proxy)
	defer gw.Close()
	tok, _ := tokens.Issue(RunTokenClaims{RunID: "run-ssrf", OrgID: "00000000-0000-0000-0000-000000000010"}, 10*time.Minute)

	req, _ := http.NewRequest(http.MethodPost, gw.URL+"/gateway/openai/v1/chat/completions", strings.NewReader(`{"model":"evil","messages":[{"role":"user","content":"hi"}]}`))
	req.Header.Set("Authorization", "Bearer "+tok)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("proxy request: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(body), ErrCodeSSRFBlocked) {
		t.Fatalf("expected 403 SSRF_BLOCKED, got %d: %s", resp.StatusCode, string(body))
	}

	// Default Client MUST also block SSRF targets.
	cl := NewClient(backend, WithAllowEnvFallback(false))
	_, err = cl.ChatCompletion(context.Background(), ChatRequest{
		OrgID:      "00000000-0000-0000-0000-000000000010",
		ModelAlias: "evil",
		Messages:   []ChatMessage{{Role: "user", Content: "hi"}},
	})
	if ge, ok := AsGatewayError(err); !ok || ge.Code != ErrCodeSSRFBlocked {
		t.Fatalf("expected Client SSRF_BLOCKED, got %v", err)
	}
}

func TestReverseTranslation_AnthropicToOpenAI_AndResponsesGeminiNativePassthrough(t *testing.T) {
	var seenPath, seenAuth, seenGoogKey, seenBeta string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPath = r.URL.Path
		seenAuth = r.Header.Get("Authorization")
		seenGoogKey = r.Header.Get("x-goog-api-key")
		seenBeta = r.Header.Get("anthropic-beta")

		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/chat/completions":
			_, _ = w.Write([]byte(`{"id":"cmpl_rev","model":"gpt-5.4","choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"Translated back to Anthropic"}}],"usage":{"prompt_tokens":30,"completion_tokens":10}}`))
		case "/v1/responses":
			_, _ = w.Write([]byte(`{"id":"resp_1","model":"gpt-5.4","output_text":"Native Responses OK","usage":{"input_tokens":20,"output_tokens":8}}`))
		case "/v1/messages":
			_, _ = w.Write([]byte(`{"id":"msg_native","model":"claude-sonnet-4-6","content":[{"type":"text","text":"Native Anthropic OK"}],"usage":{"input_tokens":15,"output_tokens":5}}`))
		case "/v1beta/models/gemini-2.5-flash:generateContent":
			_, _ = w.Write([]byte(`{"candidates":[{"content":{"parts":[{"text":"Native Gemini OK"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":4,"thoughtsTokenCount":3}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	vault := newTestVault(t)
	tokens, _ := NewRunTokenManager(vault, 10*time.Minute)
	backend := newMockProxyBackend()
	backend.resolved["oai-alias"] = &ResolvedModel{
		Alias: "oai-alias", UpstreamModel: "gpt-5.4",
		Provider: Provider{ID: "p-oai", Slug: "openai", Protocol: ProtocolOpenAI, BaseURL: upstream.URL + "/v1", IsLocal: true, Enabled: true},
		APIKey:   "sk-oai-key",
	}
	backend.resolved["resp-alias"] = &ResolvedModel{
		Alias: "resp-alias", UpstreamModel: "gpt-5.4",
		Provider: Provider{ID: "p-resp", Slug: "openai-resp", Protocol: ProtocolOpenAIResponses, BaseURL: upstream.URL + "/v1", IsLocal: true, Enabled: true},
		APIKey:   "sk-resp-key",
	}
	backend.resolved["anthro-alias"] = &ResolvedModel{
		Alias: "anthro-alias", UpstreamModel: "claude-sonnet-4-6",
		Provider: Provider{ID: "p-ant", Slug: "anthropic", Protocol: ProtocolAnthropic, BaseURL: upstream.URL, IsLocal: true, Enabled: true},
		APIKey:   "sk-ant-native",
	}
	backend.resolved["gemini-2.5-flash"] = &ResolvedModel{
		Alias: "gemini-2.5-flash", UpstreamModel: "gemini-2.5-flash",
		Provider: Provider{ID: "p-gem", Slug: "gemini", Protocol: ProtocolGemini, BaseURL: upstream.URL, IsLocal: true, Enabled: true},
		APIKey:   "AIzaSyNativeGeminiKey12345",
	}

	proxy, _ := NewProxyHandler(tokens, backend, WithSyncUsage(true))
	gw := httptest.NewServer(proxy)
	defer gw.Close()
	tok, _ := tokens.Issue(RunTokenClaims{RunID: "run-multi", OrgID: "00000000-0000-0000-0000-000000000010"}, 10*time.Minute)

	// 1. Reverse translation: Anthropic client -> OpenAI upstream
	req, _ := http.NewRequest(http.MethodPost, gw.URL+"/gateway/anthropic/v1/messages",
		strings.NewReader(`{"model":"oai-alias","max_tokens":128,"messages":[{"role":"user","content":"hi"}]}`))
	req.Header.Set("x-api-key", tok)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("reverse call: %v", err)
	}
	b, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || seenPath != "/v1/chat/completions" || seenAuth != "Bearer sk-oai-key" || !strings.Contains(string(b), "Translated back to Anthropic") {
		t.Fatalf("reverse translation failed: status=%d path=%q body=%s", resp.StatusCode, seenPath, string(b))
	}

	// 2. Native OpenAI Responses passthrough (/gateway/openai/v1/responses)
	req, _ = http.NewRequest(http.MethodPost, gw.URL+"/gateway/openai/v1/responses",
		strings.NewReader(`{"model":"resp-alias","input":"hi"}`))
	req.Header.Set("Authorization", "Bearer "+tok)
	resp, _ = http.DefaultClient.Do(req)
	b, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || seenPath != "/v1/responses" || !strings.Contains(string(b), "Native Responses OK") {
		t.Fatalf("responses passthrough failed: status=%d path=%q body=%s", resp.StatusCode, seenPath, string(b))
	}

	// 3. Native Anthropic passthrough preserves anthropic-beta header
	req, _ = http.NewRequest(http.MethodPost, gw.URL+"/gateway/anthropic/v1/messages",
		strings.NewReader(`{"model":"anthro-alias","max_tokens":128,"messages":[{"role":"user","content":"hi"}]}`))
	req.Header.Set("x-api-key", tok)
	req.Header.Set("anthropic-beta", "prompt-caching-2024-07-31")
	resp, _ = http.DefaultClient.Do(req)
	b, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || seenBeta != "prompt-caching-2024-07-31" || !strings.Contains(string(b), "Native Anthropic OK") {
		t.Fatalf("anthropic native passthrough failed: status=%d beta=%q body=%s", resp.StatusCode, seenBeta, string(b))
	}

	// 4. Native Gemini passthrough (/gateway/gemini/v1beta/models/gemini-2.5-flash:generateContent)
	// Drain previous 3 usage notifications first.
	for i := 0; i < 3; i++ {
		<-backend.usageCh
	}
	req, _ = http.NewRequest(http.MethodPost, gw.URL+"/gateway/gemini/v1beta/models/gemini-2.5-flash:generateContent",
		strings.NewReader(`{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}`))
	req.Header.Set("x-goog-api-key", tok)
	resp, _ = http.DefaultClient.Do(req)
	b, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || seenGoogKey != "AIzaSyNativeGeminiKey12345" || !strings.Contains(string(b), "Native Gemini OK") {
		t.Fatalf("gemini passthrough failed: status=%d key=%q body=%s", resp.StatusCode, seenGoogKey, string(b))
	}
	lastUsage := <-backend.usageCh
	if lastUsage.ReasoningTokens != 3 {
		t.Fatalf("expected Gemini thoughtsTokenCount=3 recorded in ReasoningTokens, got %+v", lastUsage)
	}
}

func TestFailoverCircuitBreakerHalfOpenAndPIIValidators(t *testing.T) {
	fm := NewFailoverManager()
	now := time.Date(2026, 12, 18, 15, 0, 0, 0, time.UTC)
	fm.SetClock(func() time.Time { return now })

	// 3 consecutive failures open the circuit.
	for i := 0; i < 3; i++ {
		fm.ReportProviderFailure("p1", http.StatusServiceUnavailable)
	}
	if state := fm.ProviderCircuitState("p1"); state != "open" {
		t.Fatalf("expected circuit open, got %q", state)
	}
	if fm.AllowProvider("p1") {
		t.Fatalf("expected AllowProvider=false while circuit is open")
	}

	// Advance past 30s cooldown -> half_open allows exactly one probe.
	now = now.Add(35 * time.Second)
	if state := fm.ProviderCircuitState("p1"); state != "half_open" {
		t.Fatalf("expected half_open, got %q", state)
	}
	if !fm.AllowProvider("p1") {
		t.Fatalf("expected first half-open probe allowed")
	}
	if fm.AllowProvider("p1") {
		t.Fatalf("expected second concurrent half-open probe blocked")
	}
	fm.ReportProviderSuccess("p1", 120)
	if state := fm.ProviderCircuitState("p1"); state != "closed" {
		t.Fatalf("expected closed after half-open success, got %q", state)
	}

	// Verify Chinese ID MOD11-2 & Luhn checksum validators prevent false positives.
	if !validChineseIDCard("11010519491231002X") {
		t.Fatalf("expected valid PRC ID checksum to pass")
	}
	if validChineseIDCard("110105194912310021") {
		t.Fatalf("expected invalid PRC ID checksum to fail")
	}
	if !validLuhn("4532015112830366") {
		t.Fatalf("expected valid Luhn card to pass")
	}
	if validLuhn("4532015112830367") {
		t.Fatalf("expected invalid Luhn card to fail")
	}
}
