package llmproviders

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestPasteParsing_AllFormatsAndEdgeCases(t *testing.T) {
	// maskHeaderValue
	if got := maskHeaderValue("X-API-Key", "sk-1234567890"); got != "sk-***7890" {
		t.Fatalf("maskHeaderValue secret = %q", got)
	}
	if got := maskHeaderValue("X-Region", "us-east-1"); got != "us-east-1" {
		t.Fatalf("maskHeaderValue non-secret = %q", got)
	}

	// normalizePastedEndpointURL
	normCases := []struct {
		in        string
		wantURL   string
		wantProto string
	}{
		{"", "", ""},
		{"https://custom.ai/v1/raw#", "https://custom.ai/v1/raw#", ""},
		{"not-a-url", "not-a-url", ""},
		{"https://api.openai.com/v1/chat/completions", "https://api.openai.com/v1", ProtocolOpenAI},
		{"https://api.openai.com/v1/completions", "https://api.openai.com/v1", ProtocolOpenAI},
		{"https://api.openai.com/v1/embeddings", "https://api.openai.com/v1", ProtocolOpenAI},
		{"https://api.openai.com/v1/responses", "https://api.openai.com/v1", ProtocolOpenAIResponses},
		{"https://api.anthropic.com/v1/messages", "https://api.anthropic.com", ProtocolAnthropic},
		{"https://proxy.example.com/messages", "https://proxy.example.com", ProtocolAnthropic},
		{"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent?key=abc", "https://generativelanguage.googleapis.com/v1beta", ProtocolGemini},
	}
	for _, tc := range normCases {
		gotURL, gotProto := normalizePastedEndpointURL(tc.in)
		if gotURL != tc.wantURL || gotProto != tc.wantProto {
			t.Fatalf("normalizePastedEndpointURL(%q) = (%q, %q), want (%q, %q)", tc.in, gotURL, gotProto, tc.wantURL, tc.wantProto)
		}
	}

	// parseCurlPaste with multiline, -X, -u, --header=, -Hinline, --data-raw=, --url=, Gemini ?key=
	curl1 := "$ curl -X POST -u foo:bar \\\n" +
		"  --url=https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent?key=AIzaSyDummyKeyValue1234567890 \\\n" +
		"  --header='X-Custom: abc' \\\n" +
		"  -H'Content-Type: application/json' \\\n" +
		"  --data-raw='{\"model\":\"gemini-2.5-pro\"}'"
	res1, err := ParsePaste(curl1)
	if err != nil || res1.Format != "curl" || res1.Protocol != ProtocolGemini || res1.APIKey != "AIzaSyDummyKeyValue1234567890" || res1.Model != "gemini-2.5-pro" || res1.ExtraHeaders["X-Custom"] != "abc" {
		t.Fatalf("curl1 parse unexpected: %+v err=%v", res1, err)
	}

	// curl with --url separate flag, x-api-key, anthropic-version, x-goog-api-key
	curl2 := `curl --url https://api.anthropic.com/v1/messages -H "x-api-key: sk-ant-api03-1234567890abcdef" -H "anthropic-version: 2023-06-01" -d '{"model":"claude-3-7"}'`
	res2, err := ParsePaste(curl2)
	if err != nil || res2.Protocol != ProtocolAnthropic || res2.APIKey != "sk-ant-api03-1234567890abcdef" {
		t.Fatalf("curl2 parse unexpected: %+v err=%v", res2, err)
	}
	curl3 := `curl https://generativelanguage.googleapis.com/v1beta/models/g:generateContent -H "x-goog-api-key: AIzaSyTestKey12345678901234"`
	res3, err := ParsePaste(curl3)
	if err != nil || res3.Protocol != ProtocolGemini || res3.APIKey != "AIzaSyTestKey12345678901234" {
		t.Fatalf("curl3 parse unexpected: %+v err=%v", res3, err)
	}
	if _, ok := parseCurlPaste("curl -X POST"); ok {
		t.Fatalf("empty curl should return false")
	}

	// parseJSONPaste: top-level with api_keys, headers, protocol, provider, name + nested wrapper
	json1 := `{
		"provider": "deepseek",
		"name": "My DeepSeek",
		"protocol": "openai",
		"base_url": "https://api.deepseek.com/v1",
		"api_keys": ["sk-ds-key111111111111", "sk-ds-key222222222222"],
		"default_model": "deepseek-chat",
		"extra_headers": {"X-Org": "acme"}
	}`
	jr1, err := ParsePaste(json1)
	if err != nil || jr1.Format != "json" || len(jr1.APIKeys) != 2 || jr1.ProviderSlug != "deepseek" || jr1.Model != "deepseek-chat" || jr1.ExtraHeaders["X-Org"] != "acme" {
		t.Fatalf("json1 parse unexpected: %+v err=%v", jr1, err)
	}
	jsonNested := `{"openai": {"apiKey": "sk-proj-nestedkey1234567890", "model": "gpt-4o"}}`
	jr2, err := ParsePaste(jsonNested)
	if err != nil || jr2.ProviderSlug != "openai" || jr2.APIKey != "sk-proj-nestedkey1234567890" {
		t.Fatalf("jsonNested parse unexpected: %+v err=%v", jr2, err)
	}
	if _, ok := parseJSONPaste(`{"unrelated": 123}`); ok {
		t.Fatalf("unrelated JSON should return false")
	}

	// parseKeyListPaste & looksLikeAPIKey & stripInlineComment & isPlaceholderSecret
	kl1, err := ParsePaste("Bearer sk-customkey1234567890")
	if err != nil || kl1.APIKey != "sk-customkey1234567890" {
		t.Fatalf("Bearer key paste failed: %+v err=%v", kl1, err)
	}
	// Zhipu dot-delimited key + high-entropy 24+ key + URL alone
	if !looksLikeAPIKey("abcdef1234567890.12345678") {
		t.Fatalf("expected dot-delimited key recognized")
	}
	if !looksLikeAPIKey("AbCdEfGhIjKlMnOpQrSt123456") {
		t.Fatalf("expected high-entropy 24+ key recognized")
	}
	if looksLikeAPIKey("your_api_key") || looksLikeAPIKey("short") || looksLikeAPIKey("onlylettersonlylettersonlyletters") {
		t.Fatalf("placeholder/short/letters-only should not look like API key")
	}
	if !isPlaceholderSecret("") || !isPlaceholderSecret("$OPENAI_API_KEY") || !isPlaceholderSecret("<YOUR_KEY>") || !isPlaceholderSecret("changeme") {
		t.Fatalf("placeholder detection failed")
	}
	if got := stripInlineComment(`"val # keep" # drop`); got != `"val # keep"` {
		t.Fatalf("stripInlineComment = %q", got)
	}
	if got := stripInlineComment(`'val # keep' # drop`); got != `'val # keep'` {
		t.Fatalf("stripInlineComment single = %q", got)
	}
	klURL, err := ParsePaste("https://api.deepseek.com/v1")
	if err != nil || klURL.BaseURL != "https://api.deepseek.com/v1" {
		t.Fatalf("URL-only paste failed: %+v err=%v", klURL, err)
	}
	// Env & YAML with inline comments
	envRes, err := ParsePaste("export DEEPSEEK_API_KEY=\"sk-ds-env1234567890\" # comment\nDEEPSEEK_BASE_URL=https://api.deepseek.com/v1")
	if err != nil || envRes.Format != "env" || envRes.APIKey != "sk-ds-env1234567890" {
		t.Fatalf("env paste failed: %+v err=%v", envRes, err)
	}
	yamlRes, err := ParsePaste("provider: anthropic\napi_key: sk-ant-api03-yaml12345678901234 # inline\nmodel: claude-3-7")
	if err != nil || yamlRes.Format != "yaml" || yamlRes.APIKey != "sk-ant-api03-yaml12345678901234" {
		t.Fatalf("yaml paste failed: %+v err=%v", yamlRes, err)
	}
}

func TestCompat_ThinkingQwenZaiOllamaAndFlags(t *testing.T) {
	// extractThinkingFromContent
	msg := map[string]any{
		"content": []any{
			"skip",
			map[string]any{"type": "thinking", "thinking": "t1"},
			map[string]any{"type": "reasoning", "text": "t2"},
			map[string]any{"type": "text", "text": "ignored"},
		},
	}
	if got := extractThinkingFromContent(msg); got != "t1\nt2" {
		t.Fatalf("extractThinkingFromContent = %q", got)
	}
	if got := extractThinkingFromContent(map[string]any{"content": "plain"}); got != "" {
		t.Fatalf("expected empty for string content, got %q", got)
	}

	// rewriteQwen across all effort levels
	for _, tc := range []struct {
		effort string
		enable bool
		budget int
	}{
		{"off", false, 0},
		{"low", true, 1024},
		{"medium", true, 4096},
		{"high", true, 8192},
		{"custom", true, 0},
	} {
		m := map[string]any{"reasoning_effort": tc.effort}
		rewriteQwen(m)
		if m["enable_thinking"] != tc.enable {
			t.Fatalf("qwen effort=%s enable_thinking=%v, want %v", tc.effort, m["enable_thinking"], tc.enable)
		}
		if tc.budget > 0 && m["thinking_budget"] != tc.budget {
			t.Fatalf("qwen effort=%s budget=%v, want %d", tc.effort, m["thinking_budget"], tc.budget)
		}
		if _, exists := m["reasoning_effort"]; exists {
			t.Fatalf("reasoning_effort should be deleted")
		}
	}

	// rewriteZai disabled + enabled + tool_stream
	mz1 := map[string]any{"reasoning_effort": "none", "stream": true, "tools": []any{map[string]any{"type": "function"}}}
	rewriteZai(mz1)
	if mz1["thinking"].(map[string]any)["type"] != "disabled" || mz1["tool_stream"] != true {
		t.Fatalf("rewriteZai disabled unexpected: %+v", mz1)
	}
	mz2 := map[string]any{"reasoning_effort": "high"}
	rewriteZai(mz2)
	if mz2["thinking"].(map[string]any)["type"] != "enabled" {
		t.Fatalf("rewriteZai enabled unexpected: %+v", mz2)
	}

	// rewriteOllama: non-stream strips stream_options; stream with OllamaIncludeUsage=false sets false
	mo1 := map[string]any{"stream": false, "stream_options": map[string]any{"include_usage": true}}
	rewriteOllama(mo1, RewriteOptions{})
	if _, ok := mo1["stream_options"]; ok {
		t.Fatalf("non-stream ollama should delete stream_options")
	}
	mo2 := map[string]any{"stream": true, "stream_options": map[string]any{}}
	includeUsageFalse := false
	rewriteOllama(mo2, RewriteOptions{OllamaIncludeUsage: &includeUsageFalse})
	if mo2["stream_options"].(map[string]any)["include_usage"] != false {
		t.Fatalf("ollama include_usage=false failed: %+v", mo2)
	}

	// ApplyCompatFlags OpenAI & Responses & edge cases
	if out, err := ApplyCompatFlags(ProtocolOpenAI, nil, []byte(`{}`)); err != nil || string(out) != `{}` {
		t.Fatalf("empty flags should be noop")
	}
	if out, err := ApplyCompatFlags(ProtocolOpenAI, map[string]any{"supportsStore": false}, []byte(`{bad`)); err != nil || string(out) != `{bad` {
		t.Fatalf("bad JSON should return body unchanged")
	}
	oaiBody := []byte(`{
		"store": true,
		"max_completion_tokens": 512,
		"reasoning_effort": "high",
		"stream_options": {"include_usage": true},
		"tools": [{"type": "function", "strict": true, "function": {"name": "f", "strict": true}}],
		"messages": [{"role": "assistant", "content": [{"type": "thinking", "thinking": "abc"}]}]
	}`)
	flags := map[string]any{
		"supportsStore":            false,
		"maxTokensField":           "max_tokens",
		"supportsStrictMode":       false,
		"supportsReasoningEffort":  false,
		"supportsUsageInStreaming": false,
		"preserveReasoningContent": true,
		"chatTemplateKwargs":       map[string]any{"enable_thinking": false},
	}
	patched, err := ApplyCompatFlags(ProtocolOpenAI, flags, oaiBody)
	if err != nil {
		t.Fatalf("ApplyCompatFlags openai: %v", err)
	}
	var pm map[string]any
	_ = json.Unmarshal(patched, &pm)
	if _, ok := pm["store"]; ok {
		t.Fatalf("store should be stripped")
	}
	if _, ok := pm["reasoning_effort"]; ok {
		t.Fatalf("reasoning_effort should be stripped")
	}
	if _, ok := pm["stream_options"]; ok {
		t.Fatalf("stream_options should be stripped")
	}
	if int(pm["max_tokens"].(float64)) != 512 {
		t.Fatalf("max_tokens not normalized: %+v", pm)
	}
	if pm["chat_template_kwargs"] == nil {
		t.Fatalf("chat_template_kwargs not injected")
	}

	// OpenAI Responses compat flags
	respPatched, err := ApplyCompatFlags(ProtocolOpenAIResponses, map[string]any{
		"supportsStore":           false,
		"supportsReasoningEffort": false,
	}, []byte(`{"store":true,"reasoning":{"effort":"high"}}`))
	if err != nil || strings.Contains(string(respPatched), "store") || strings.Contains(string(respPatched), "reasoning") {
		t.Fatalf("responses compat flags failed: %s err=%v", string(respPatched), err)
	}
}
