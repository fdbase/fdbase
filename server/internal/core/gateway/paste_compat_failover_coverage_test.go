package gateway

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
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
	rewriteOllama(mo2, RewriteOptions{OllamaIncludeUsage: ptr(false)})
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

func TestFailover_OrderRetryAfterRateLimiterAndPIIGuard(t *testing.T) {
	// backoffCooldown
	if backoffCooldown(1) != 30*time.Second || backoffCooldown(2) != 60*time.Second || backoffCooldown(3) != 300*time.Second {
		t.Fatalf("unexpected backoffCooldown schedule")
	}

	// ParseRetryAfter
	if ParseRetryAfter("") != 0 || ParseRetryAfter("not-a-date") != 0 {
		t.Fatalf("empty/invalid Retry-After should be 0")
	}
	if ParseRetryAfter("45") != 45*time.Second {
		t.Fatalf("delta seconds mismatch")
	}
	if ParseRetryAfter("9999") != 600*time.Second {
		t.Fatalf("delta > 600 should clamp to 600s")
	}
	futureDate := time.Now().Add(20 * time.Minute).UTC().Format(http.TimeFormat)
	if d := ParseRetryAfter(futureDate); d != 10*time.Minute {
		t.Fatalf("HTTP-date > 10m should clamp to 10m, got %v", d)
	}
	nearDate := time.Now().Add(30 * time.Second).UTC().Format(http.TimeFormat)
	if d := ParseRetryAfter(nearDate); d <= 0 || d > 31*time.Second {
		t.Fatalf("near HTTP-date unexpected: %v", d)
	}

	// OrderCandidates: round_robin, latency, cost, and open-circuit partitioning
	fm := NewFailoverManager()
	fm.SetClock(nil) // resets to time.Now
	now := time.Now()
	fm.SetClock(func() time.Time { return now })

	c1 := &ResolvedModel{Provider: Provider{ID: "p1"}, InputPricePer1MCents: 300, OutputPricePer1MCents: 900}
	c2 := &ResolvedModel{Provider: Provider{ID: "p2"}, InputPricePer1MCents: 100, OutputPricePer1MCents: 200}
	c3 := &ResolvedModel{Provider: Provider{ID: "p3"}, InputPricePer1MCents: 200, OutputPricePer1MCents: 400}

	// Cost strategy: p2 (300) < p3 (600) < p1 (1200)
	byCost := fm.OrderCandidates([]*ResolvedModel{c1, c2, c3}, RoutingStrategyCost)
	if byCost[0].Provider.ID != "p2" || byCost[1].Provider.ID != "p3" || byCost[2].Provider.ID != "p1" {
		t.Fatalf("cost ordering wrong: %s,%s,%s", byCost[0].Provider.ID, byCost[1].Provider.ID, byCost[2].Provider.ID)
	}

	// Latency strategy: p1=120ms, p3=80ms, p2=unmeasured(500ms)
	fm.ReportProviderSuccess("p1", 120)
	fm.ReportProviderSuccess("p3", 80)
	byLat := fm.OrderCandidates([]*ResolvedModel{c1, c2, c3}, RoutingStrategyLatency)
	if byLat[0].Provider.ID != "p3" || byLat[1].Provider.ID != "p1" || byLat[2].Provider.ID != "p2" {
		t.Fatalf("latency ordering wrong: %s,%s,%s", byLat[0].Provider.ID, byLat[1].Provider.ID, byLat[2].Provider.ID)
	}

	// Round-robin strategy rotates on consecutive calls
	rr1 := fm.OrderCandidates([]*ResolvedModel{c1, c2, c3}, RoutingStrategyRoundRobin)
	rr2 := fm.OrderCandidates([]*ResolvedModel{c1, c2, c3}, RoutingStrategyRoundRobin)
	if rr1[0].Provider.ID == rr2[0].Provider.ID {
		t.Fatalf("round robin did not rotate: %s vs %s", rr1[0].Provider.ID, rr2[0].Provider.ID)
	}

	// Open circuit on p2 moves p2 to the end even under cost strategy
	fm.ReportProviderFailure("p2", 500)
	fm.ReportProviderFailure("p2", 500)
	fm.ReportProviderFailure("p2", 500)
	byCostOpen := fm.OrderCandidates([]*ResolvedModel{c1, c2, c3}, RoutingStrategyCost)
	if byCostOpen[len(byCostOpen)-1].Provider.ID != "p2" {
		t.Fatalf("open circuit provider should be last, got %s", byCostOpen[len(byCostOpen)-1].Provider.ID)
	}

	// RateLimiter TPM + SetClock(nil) + pruning
	rl := NewRateLimiter()
	rl.SetClock(nil)
	t0 := time.Now()
	rl.SetClock(func() time.Time { return t0 })
	if ok, _ := rl.Allow("k", 0, 0, 100); !ok {
		t.Fatalf("unlimited should allow")
	}
	if ok, _ := rl.Allow("tpm-k", 0, 100, 80); !ok {
		t.Fatalf("first TPM 80/100 should allow")
	}
	if ok, retry := rl.Allow("tpm-k", 0, 100, 30); ok || retry <= 0 {
		t.Fatalf("second TPM 110/100 should deny with positive retryAfter, got ok=%v retry=%v", ok, retry)
	}
	// Advance 61s -> old event pruned -> allowed again
	t0 = t0.Add(61 * time.Second)
	if ok, _ := rl.Allow("tpm-k", 0, 100, 50); !ok {
		t.Fatalf("after window expiry should allow again")
	}

	// ScanAndRedactText across all 8 PII/secret categories + checksum edge cases
	if validChineseIDCard("123") || validChineseIDCard("11010519491231002A") || validChineseIDCard("110105194912310029") {
		t.Fatalf("invalid CN ID cards should fail")
	}
	if !validChineseIDCard("11010519491231002x") {
		t.Fatalf("lowercase x valid CN ID should pass")
	}
	if validLuhn("123") || validLuhn("411111111111111a") {
		t.Fatalf("invalid Luhn inputs should fail")
	}
	rich := "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY----- " +
		"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk123456 " +
		"AKIAIOSFODNN7EXAMPLE " +
		"sk-ant-api03-abcdefghijklmnopqrstuv " +
		"alice@example.com " +
		"11010519491231002X " +
		"110105194912310029 " + // invalid ID checksum, left untouched
		"4111111111111111 " +
		"4111111111111112 " + // invalid Luhn, left untouched
		"13800138000"
	redacted, findings, rm := ScanAndRedactText(rich, true)
	if len(findings) != 8 || len(rm) != 8 {
		t.Fatalf("expected 8 findings/placeholders, got %d/%d (%+v)", len(findings), len(rm), findings)
	}
	if !strings.Contains(redacted, "110105194912310029") || !strings.Contains(redacted, "4111111111111112") {
		t.Fatalf("invalid checksum numbers should not be redacted: %s", redacted)
	}
	if restored := RestoreRedactedText(redacted, rm); restored != rich {
		t.Fatalf("RestoreRedactedText did not round-trip")
	}

	// ApplyPIIGuard wrapper
	if out, _, _, _, err := ApplyPIIGuard([]byte(`{"messages":[]}`), PIIPolicyOff); err != nil || string(out) != `{"messages":[]}` {
		t.Fatalf("ApplyPIIGuard off failed")
	}
	if out, _, _, _, err := ApplyPIIGuard([]byte(`{bad`), PIIPolicyBlock); err != nil || string(out) != `{bad` {
		t.Fatalf("ApplyPIIGuard bad json should pass through")
	}
	if _, _, _, _, err := ApplyPIIGuard([]byte(`{"messages":[{"role":"user","content":"call 13800138000"}]}`), PIIPolicyBlock); err == nil {
		t.Fatalf("ApplyPIIGuard block should error")
	}
	if out, _, rm2, rlFlag, err := ApplyPIIGuard([]byte(`{"messages":[{"role":"user","content":"call 13800138000"}]}`), PIIPolicyRedact); err != nil || rlFlag || len(rm2) != 1 || strings.Contains(string(out), "13800138000") {
		t.Fatalf("ApplyPIIGuard redact failed: out=%s rm=%v err=%v", string(out), rm2, err)
	}
	if _, f3, _, rlFlag, err := ApplyPIIGuard([]byte(`{"messages":[{"role":"user","content":"call 13800138000"}]}`), PIIPolicyRouteLocal); err != nil || !rlFlag || len(f3) != 1 {
		t.Fatalf("ApplyPIIGuard route_local failed: f=%v rl=%v err=%v", f3, rlFlag, err)
	}
}
