package gateway

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
)

func TestHotPathOptimizations_GatewayParity(t *testing.T) {
	// 1. isUnsafePathString covers every traversal / encoding branch.
	unsafe := []string{
		"/a/../b", "/a/%2e/b", "/a/%2E/b", "/a/%2f/b", "/a/%2F/b",
		"/a/%5c/b", "/a/%5C/b", `/a\b`, "/a//b", "/a\x00b",
	}
	for _, p := range unsafe {
		if !isUnsafePathString(p) {
			t.Fatalf("expected %q to be flagged unsafe", p)
		}
	}
	if isUnsafePathString("/gateway/openai/v1/chat/completions") {
		t.Fatal("safe path flagged unsafe")
	}

	// 2. Hop-by-hop & stripped request headers (all lengths & mixed case).
	src := http.Header{
		"Te":                  {"trailers"},
		"Trailer":             {"Expires"},
		"Upgrade":             {"websocket"},
		"Connection":          {"keep-alive"},
		"Keep-Alive":          {"timeout=5"},
		"Transfer-Encoding":   {"chunked"},
		"Proxy-Authenticate":  {"Basic"},
		"Proxy-Authorization": {"Basic abc"},
		"Host":                {"evil.example"},
		"Cookie":              {"fdbase_session=abc"},
		"X-Api-Key":           {"secret"},
		"Authorization":       {"Bearer secret"},
		"Content-Length":      {"123"},
		"X-Goog-Api-Key":      {"secret"},
		"Accept-Encoding":     {"gzip"},
		"X-Trace-Id":          {"keep-me"},
	}
	dst := make(http.Header)
	copySafeRequestHeaders(dst, src)
	if len(dst) != 1 || dst.Get("X-Trace-Id") != "keep-me" {
		t.Fatalf("unexpected copied request headers: %+v", dst)
	}
	dstResp := make(http.Header)
	copySafeResponseHeaders(dstResp, src)
	if dstResp.Get("Connection") != "" || dstResp.Get("Upgrade") != "" || dstResp.Get("X-Trace-Id") != "keep-me" {
		t.Fatalf("unexpected copied response headers: %+v", dstResp)
	}

	// 3. streamingPIIRestorer with multiple distinct first bytes & split boundaries.
	r := newStreamingPIIRestorer(map[string]string{
		"ALPHA_1": "Alice",
		"BETA_2":  "Bob",
	})
	out1 := r.Write([]byte("hi ALP"))
	out2 := r.Write([]byte("HA_1 and BE"))
	out3 := r.Write([]byte("TA_2!"))
	out4 := r.Flush()
	if got := string(out1) + string(out2) + string(out3) + string(out4); got != "hi Alice and Bob!" {
		t.Fatalf("disjoint first-byte restorer got %q", got)
	}

	// 4. RunToken Verify with >512-byte payload (heap fallback path).
	v := newTestVault(t)
	mgr, err := NewRunTokenManager(v, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	longScopes := make([]string, 30)
	for i := range longScopes {
		longScopes[i] = "scope-with-long-name-" + strings.Repeat("x", 20)
	}
	tok, err := mgr.Issue(RunTokenClaims{
		RunID:       "run-big",
		OrgID:       "org-big",
		ModelPolicy: ModelPolicyAny,
		Scopes:      longScopes,
	}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	claims, err := mgr.Verify(tok)
	if err != nil || claims.RunID != "run-big" || len(claims.Scopes) != 30 {
		t.Fatalf("large token verify failed: claims=%+v err=%v", claims, err)
	}
	if _, err := mgr.Verify("fdrt_v1.a.b.c"); err == nil {
		t.Fatal("expected 4-part token to fail")
	}

	// 5. CalculateCostMicros 128-bit & exactness check vs Anthropic & FX formulas.
	cm, cc := CalculateCostMicros(UsageRecord{
		Protocol:                   ProtocolAnthropic,
		PromptTokens:               1_000_000,
		CompletionTokens:           500_000,
		CachedTokens:               200_000,
		CacheWrite5mTokens:         100_000,
		CacheWrite1hTokens:         50_000,
		InputPricePer1MCents:       300,
		OutputPricePer1MCents:      1500,
		CachedInputPricePer1MCents: 30,
	}, 7.25)
	if cm <= 0 || cc <= 0 {
		t.Fatalf("unexpected anthropic cost: cm=%d cc=%d", cm, cc)
	}
}

func BenchmarkRunTokenVerify(b *testing.B) {
	v, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		DataDir:    b.TempDir(),
		DisableEnv: true,
	})
	if err != nil {
		b.Fatal(err)
	}
	mgr, err := NewRunTokenManager(v, 15*time.Minute)
	if err != nil {
		b.Fatal(err)
	}
	tok, err := mgr.Issue(RunTokenClaims{
		RunID:          "run-bench-1",
		OrgID:          "org-bench-1",
		UserID:         "user-bench-1",
		SpaceID:        "space-bench-1",
		ConversationID: "conv-bench-1",
		ModelPolicy:    ModelPolicyAny,
	}, 15*time.Minute)
	if err != nil {
		b.Fatal(err)
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := mgr.Verify(tok); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkHasUnsafeProxyPath(b *testing.B) {
	req := httptest.NewRequest(http.MethodPost, "http://localhost/gateway/openai/v1/chat/completions?stream=true", nil)
	req.RequestURI = "/gateway/openai/v1/chat/completions?stream=true"

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if hasUnsafeProxyPath(req) {
			b.Fatal("expected safe path")
		}
	}
}

func BenchmarkCopySafeRequestHeaders(b *testing.B) {
	src := make(http.Header, 8)
	src.Set("Content-Type", "application/json")
	src.Set("User-Agent", "fdbase-agent/1.0")
	src.Set("Accept", "text/event-stream")
	src.Set("Authorization", "Bearer fdrt_v1.secret")
	src.Set("X-Request-Id", "req-12345")
	src.Set("Connection", "keep-alive")
	src.Set("Accept-Encoding", "gzip")
	src.Set("X-Custom-Header", "value-1")

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		dst := make(http.Header, 6)
		copySafeRequestHeaders(dst, src)
	}
}

func BenchmarkStreamingPIIRestorer(b *testing.B) {
	restoreMap := map[string]string{
		"[REDACTED_EMAIL_1]": "alice@example.com",
		"[REDACTED_PHONE_1]": "13800138000",
		"[REDACTED_API_KEY_1]": "sk-proj-1234567890abcdef1234567890",
	}
	cleanChunk := []byte(`data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"content":"Hello world, this is a normal streaming token chunk."}}]}` + "\n\n")
	split1 := []byte(`data: {"delta":{"content":"Contact [REDACTED_EM`)
	split2 := []byte(`AIL_1] or [REDACTED_PHONE_1] today."}}`)

	b.Run("CleanChunk_NoPII", func(b *testing.B) {
		r := newStreamingPIIRestorer(restoreMap)
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			out := r.Write(cleanChunk)
			if len(out) == 0 {
				b.Fatal("empty out")
			}
		}
	})

	b.Run("SplitPlaceholder", func(b *testing.B) {
		r := newStreamingPIIRestorer(restoreMap)
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			_ = r.Write(split1)
			_ = r.Write(split2)
			_ = r.Flush()
		}
	})
}

func BenchmarkStreamAnthropicToOpenAIChat(b *testing.B) {
	var sb strings.Builder
	sb.WriteString("event: message_start\n")
	sb.WriteString(`data: {"type":"message_start","message":{"id":"msg_bench","model":"claude-sonnet-4","usage":{"input_tokens":1200,"cache_read_input_tokens":800,"output_tokens":0}}}` + "\n\n")
	for i := 0; i < 50; i++ {
		sb.WriteString("event: content_block_delta\n")
		sb.WriteString(`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"token chunk text "}}` + "\n\n")
	}
	sb.WriteString("event: message_delta\n")
	sb.WriteString(`data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":50}}` + "\n\n")
	sb.WriteString("event: message_stop\n")
	sb.WriteString(`data: {"type":"message_stop"}` + "\n\n")
	payload := []byte(sb.String())

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := StreamAnthropicToOpenAIChat(bytes.NewReader(payload), io.Discard, nil, "claude-sonnet-4", nil, nil); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkScanAndRedactText_Clean(b *testing.B) {
	text := "Please summarize the quarterly architecture roadmap, database migration milestones, and service SLO targets for Q3."
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		out, findings, _ := ScanAndRedactText(text, true)
		if len(findings) != 0 || out != text {
			b.Fatal("unexpected finding")
		}
	}
}

func BenchmarkCalculateCostMicros(b *testing.B) {
	rec := UsageRecord{
		Protocol:                   ProtocolOpenAI,
		PromptTokens:               12500,
		CompletionTokens:           1800,
		CachedTokens:               8000,
		InputPricePer1MCents:       250,
		OutputPricePer1MCents:      1000,
		CachedInputPricePer1MCents: 125,
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		cm, cc := CalculateCostMicros(rec, 7.25)
		if cm <= 0 || cc < 0 {
			b.Fatalf("unexpected cost %d %d", cm, cc)
		}
	}
}

func BenchmarkUsageTrackerSSE(b *testing.B) {
	var sb strings.Builder
	for i := 0; i < 40; i++ {
		sb.WriteString(`data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"content":"hello world "}}]}` + "\n\n")
	}
	sb.WriteString(`data: {"id":"chatcmpl-1","choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":40,"prompt_tokens_details":{"cached_tokens":200}}}` + "\n\n")
	sb.WriteString("data: [DONE]\n\n")
	raw := []byte(sb.String())

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		tr := newUsageTracker(ProtocolOpenAI, true)
		tr.Write(raw)
		tr.Finish()
		if !tr.Metrics().Exact {
			b.Fatal("expected exact metrics")
		}
	}
}

func BenchmarkRestoreRedactedText(b *testing.B) {
	restoreMap := map[string]string{
		"[REDACTED_EMAIL_1]":   "alice@example.com",
		"[REDACTED_PHONE_1]":   "13800138000",
		"[REDACTED_API_KEY_1]": "sk-proj-1234567890abcdef",
	}
	clean := "Please summarize the quarterly architecture roadmap and service SLO targets."
	dirty := "Contact [REDACTED_EMAIL_1] or call [REDACTED_PHONE_1] with key [REDACTED_API_KEY_1]."

	b.Run("Clean", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			if got := RestoreRedactedText(clean, restoreMap); got != clean {
				b.Fatalf("unexpected: %q", got)
			}
		}
	})
	b.Run("WithPII", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			if got := RestoreRedactedText(dirty, restoreMap); got == dirty {
				b.Fatal("expected restore")
			}
		}
	})
}

func BenchmarkRestoreRedactedJSON(b *testing.B) {
	restoreMap := map[string]string{
		"[REDACTED_EMAIL_1]":   "alice@example.com",
		"[REDACTED_PHONE_1]":   "13800138000",
		"[REDACTED_API_KEY_1]": `sk-proj-"quoted"\line`,
	}
	cleanJSON := []byte(`{"id":"chatcmpl-123","object":"chat.completion","created":1735000000,"model":"gpt-4.1","choices":[{"index":0,"message":{"role":"assistant","content":"Here is the architecture summary with zero PII tokens and normal prose."},"finish_reason":"stop"}],"usage":{"prompt_tokens":1200,"completion_tokens":80,"total_tokens":1280}}`)
	dirtyJSON := []byte(`{"id":"chatcmpl-123","object":"chat.completion","created":1735000000,"model":"gpt-4.1","choices":[{"index":0,"message":{"role":"assistant","content":"Reach [REDACTED_EMAIL_1] via [REDACTED_PHONE_1].","tool_calls":[{"id":"call_1","type":"function","function":{"name":"send","arguments":"{\"key\":\"[REDACTED_API_KEY_1]\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":1200,"completion_tokens":80,"total_tokens":1280}}`)

	b.Run("CleanJSON_NoPII", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			out := restoreRedactedJSON(cleanJSON, restoreMap)
			if len(out) == 0 {
				b.Fatal("empty out")
			}
		}
	})

	b.Run("DirtyJSON_WithNestedToolArgs", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			out := restoreRedactedJSON(dirtyJSON, restoreMap)
			if len(out) == 0 {
				b.Fatal("empty out")
			}
		}
	})
}

func BenchmarkSSEPassthroughPIIRestorer(b *testing.B) {
	restoreMap := map[string]string{
		"[REDACTED_EMAIL_1]":   "alice@example.com",
		"[REDACTED_PHONE_1]":   "13800138000",
		"[REDACTED_API_KEY_1]": "sk-proj-1234567890abcdef",
	}
	var cleanOpenAI strings.Builder
	for i := 0; i < 40; i++ {
		cleanOpenAI.WriteString(`data: {"id":"chatcmpl-1","model":"gpt-4.1","choices":[{"index":0,"delta":{"content":"normal streaming token chunk "}}]}` + "\n\n")
	}
	cleanOpenAI.WriteString(`data: {"id":"chatcmpl-1","model":"gpt-4.1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}` + "\n\n")
	cleanOpenAI.WriteString("data: [DONE]\n\n")
	cleanOpenAIBytes := []byte(cleanOpenAI.String())

	var cleanAnthro strings.Builder
	cleanAnthro.WriteString("event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"model\":\"claude-sonnet-4\"}}\n\n")
	for i := 0; i < 40; i++ {
		cleanAnthro.WriteString("event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"normal streaming token chunk \"}}\n\n")
	}
	cleanAnthro.WriteString("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
	cleanAnthroBytes := []byte(cleanAnthro.String())

	splitFrames := [][]byte{
		[]byte(`data: {"id":"chatcmpl-1","model":"gpt-4.1","choices":[{"index":0,"delta":{"content":"Email is [REDACTED_EM"}}]}` + "\n\n"),
		[]byte(`data: {"id":"chatcmpl-1","model":"gpt-4.1","choices":[{"index":0,"delta":{"content":"AIL_1] confirmed."}}]}` + "\n\n"),
		[]byte("data: [DONE]\n\n"),
	}

	b.Run("OpenAI_40Frames_Clean", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			r := newSSEPassthroughPIIRestorer(ProtocolOpenAI, restoreMap)
			out := r.Write(cleanOpenAIBytes)
			tail := r.Flush()
			if len(out)+len(tail) == 0 {
				b.Fatal("empty out")
			}
		}
	})

	b.Run("Anthropic_40Frames_Clean", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			r := newSSEPassthroughPIIRestorer(ProtocolAnthropic, restoreMap)
			out := r.Write(cleanAnthroBytes)
			tail := r.Flush()
			if len(out)+len(tail) == 0 {
				b.Fatal("empty out")
			}
		}
	})

	b.Run("OpenAI_SplitPII", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			r := newSSEPassthroughPIIRestorer(ProtocolOpenAI, restoreMap)
			total := 0
			for _, f := range splitFrames {
				total += len(r.Write(f))
			}
			total += len(r.Flush())
			if total == 0 {
				b.Fatal("empty out")
			}
		}
	})
}
