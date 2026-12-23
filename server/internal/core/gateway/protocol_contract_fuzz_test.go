package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// ============================================================================
// 1. Comprehensive Inference, Embedding & Error Mapping Protocol Contract Suite
// ============================================================================

func TestGateway_InferenceAndEmbeddingProtocolContract(t *testing.T) {
	t.Run("OpenAI_Anthropic_Bidirectional_And_SplitPII_SSE", func(t *testing.T) {
		// 1. OpenAI -> Anthropic request translation: developer/system merge, consecutive user/tool coalescing, tools, tool_choice.
		reqJSON := []byte(`{
			"model": "gpt-alias",
			"stream": true,
			"max_completion_tokens": 1024,
			"temperature": 0.3,
			"stop": ["END", "STOP"],
			"messages": [
				{"role": "system", "content": "sys-1"},
				{"role": "developer", "content": "dev-2"},
				{"role": "user", "content": [{"type": "text", "text": "hello"}, {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,AAAA"}}]},
				{"role": "user", "content": "follow-up"},
				{"role": "assistant", "content": "calling", "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "lookup", "arguments": "{\"q\":\"go\"}"}}]},
				{"role": "tool", "tool_call_id": "call_1", "content": "result-1"},
				{"role": "tool", "tool_call_id": "call_2", "content": "result-2"}
			],
			"tools": [{"type": "function", "function": {"name": "lookup", "description": "desc", "parameters": {"type": "object"}}}],
			"tool_choice": "required"
		}`)
		outBytes, stream, err := TranslateOpenAIChatToAnthropic(reqJSON, "claude-sonnet-4")
		if err != nil || !stream {
			t.Fatalf("TranslateOpenAIChatToAnthropic: stream=%v err=%v", stream, err)
		}
		var out map[string]any
		if err := json.Unmarshal(outBytes, &out); err != nil {
			t.Fatalf("unmarshal translated anthropic req: %v", err)
		}
		if out["model"] != "claude-sonnet-4" || out["system"] != "sys-1\n\ndev-2" {
			t.Fatalf("unexpected model/system: %+v", out)
		}
		msgs, _ := out["messages"].([]any)
		// Consecutive user messages coalesced, consecutive tool messages coalesced into one user message => 3 alternating messages (user, assistant, user).
		if len(msgs) != 3 {
			t.Fatalf("expected 3 coalesced alternating messages, got %d: %s", len(msgs), string(outBytes))
		}
		tc, _ := out["tool_choice"].(map[string]any)
		if tc["type"] != "any" {
			t.Fatalf("expected tool_choice required -> any, got %+v", tc)
		}

		// 2. Anthropic SSE -> OpenAI SSE with split-chunk PII placeholder, UTF-8 CJK/emoji, tool_use, thinking, and malformed line tolerance.
		sse := strings.Join([]string{
			`: keep-alive comment`,
			`event: message_start`,
			`data: {"type":"message_start","message":{"id":"msg_split","model":"claude-sonnet-4","usage":{"input_tokens":100,"cache_read_input_tokens":50,"cache_creation":{"ephemeral_5m_input_tokens":20,"ephemeral_1h_input_tokens":10}}}}`,
			``,
			`event: content_block_delta`,
			`data: {not-valid-json`,
			``,
			`event: content_block_delta`,
			`data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Check [REDACTED_EM"}}`,
			``,
			`event: content_block_delta`,
			`data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"AIL_1] first."}}`,
			``,
			`event: content_block_delta`,
			`data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"你好世界 🚀 Contact [REDACTED_EM"}}`,
			``,
			`event: content_block_delta`,
			`data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"AIL_1] now"}}`,
			``,
			`event: content_block_start`,
			`data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"lookup","input":{}}}`,
			``,
			`event: content_block_delta`,
			`data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"q\":\"go\"}"}}`,
			``,
			`event: message_delta`,
			`data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":33}}`,
			``,
			`event: message_stop`,
			`data: {"type":"message_stop"}`,
			``,
		}, "\n")

		var buf bytes.Buffer
		metrics, err := StreamAnthropicToOpenAIChat(
			strings.NewReader(sse),
			&buf,
			nil,
			"claude-sonnet-4",
			map[string]string{"[REDACTED_EMAIL_1]": "alice@example.com"},
			nil,
		)
		if err != nil {
			t.Fatalf("StreamAnthropicToOpenAIChat: %v", err)
		}
		if !metrics.Exact || metrics.PromptTokens != 100 || metrics.CachedTokens != 50 || metrics.CacheWrite5mTokens != 20 || metrics.CacheWrite1hTokens != 10 || metrics.CompletionTokens != 33 {
			t.Fatalf("unexpected anthropic usage metrics: %+v", metrics)
		}
		fullText, fullThink, toolArgs, finishReason := collectOpenAISSE(t, buf.Bytes())
		if fullThink != "Check alice@example.com first." {
			t.Fatalf("split thinking PII not restored: %q", fullThink)
		}
		if fullText != "你好世界 🚀 Contact alice@example.com now" {
			t.Fatalf("split text PII / UTF-8 mismatch: %q", fullText)
		}
		if toolArgs != `{"q":"go"}` {
			t.Fatalf("tool args mismatch: %q", toolArgs)
		}
		if finishReason != "tool_calls" {
			t.Fatalf("finish_reason = %q, want tool_calls", finishReason)
		}

		// 3. Anthropic SSE mid-stream error event MUST propagate as error (regression test).
		errSSE := "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"upstream overloaded\"}}\n\n"
		var errBuf bytes.Buffer
		if _, err := StreamAnthropicToOpenAIChat(strings.NewReader(errSSE), &errBuf, nil, "claude-sonnet-4", nil, nil); err == nil || !strings.Contains(err.Error(), "upstream overloaded") {
			t.Fatalf("expected anthropic SSE error propagation, got %v", err)
		}

		// 4. Reverse OpenAI SSE -> Anthropic SSE with split-chunk PII placeholder.
		oaSSE := strings.Join([]string{
			`data: {"id":"chatcmpl-rev","model":"gpt-4.1","choices":[{"index":0,"delta":{"content":"Send to [REDACTED_PH"}}]}`,
			``,
			`data: {"id":"chatcmpl-rev","model":"gpt-4.1","choices":[{"index":0,"delta":{"content":"ONE_1] ok"},"finish_reason":"stop"}]}`,
			``,
			`data: {"id":"chatcmpl-rev","model":"gpt-4.1","choices":[],"usage":{"prompt_tokens":15,"completion_tokens":7}}`,
			``,
			`data: [DONE]`,
			``,
		}, "\n")
		var anthroOut bytes.Buffer
		revMetrics, err := StreamOpenAIChatToAnthropic(
			strings.NewReader(oaSSE),
			&anthroOut,
			nil,
			"gpt-4.1",
			map[string]string{"[REDACTED_PHONE_1]": "13800138000"},
			nil,
		)
		if err != nil {
			t.Fatalf("StreamOpenAIChatToAnthropic: %v", err)
		}
		if !revMetrics.Exact || revMetrics.PromptTokens != 15 || revMetrics.CompletionTokens != 7 {
			t.Fatalf("unexpected reverse metrics: %+v", revMetrics)
		}
		if !strings.Contains(anthroOut.String(), "13800138000") || strings.Contains(anthroOut.String(), "[REDACTED_PHONE_1]") {
			t.Fatalf("reverse stream failed to restore split PII: %s", anthroOut.String())
		}
	})

	t.Run("Gemini_FunctionCall_SafetyFilter_And_SplitPII_SSE", func(t *testing.T) {
		// 1. Non-streaming Gemini functionCall + thought + usage.
		gemResp := []byte(`{
			"candidates": [{
				"finishReason": "STOP",
				"content": {
					"parts": [
						{"text": "plan", "thought": true},
						{"functionCall": {"name": "get_weather", "args": {"city": "Tokyo"}}}
					]
				}
			}],
			"usageMetadata": {
				"promptTokenCount": 40,
				"candidatesTokenCount": 12,
				"cachedContentTokenCount": 10,
				"thoughtsTokenCount": 5
			}
		}`)
		encoded, m, err := TranslateGeminiResponseToOpenAIChat(gemResp, "gemini-2.5-pro")
		if err != nil {
			t.Fatalf("TranslateGeminiResponseToOpenAIChat: %v", err)
		}
		if !m.Exact || m.PromptTokens != 40 || m.CompletionTokens != 12 || m.CachedTokens != 10 || m.ReasoningTokens != 5 {
			t.Fatalf("unexpected gemini metrics: %+v", m)
		}
		var parsed struct {
			Choices []struct {
				FinishReason string `json:"finish_reason"`
				Message      struct {
					ReasoningContent string         `json:"reasoning_content"`
					ToolCalls        []ChatToolCall `json:"tool_calls"`
				} `json:"message"`
			} `json:"choices"`
		}
		if err := json.Unmarshal(encoded, &parsed); err != nil {
			t.Fatalf("unmarshal gemini openai resp: %v", err)
		}
		if len(parsed.Choices) != 1 || parsed.Choices[0].FinishReason != "tool_calls" || len(parsed.Choices[0].Message.ToolCalls) != 1 {
			t.Fatalf("expected Gemini functionCall -> tool_calls, got %s", string(encoded))
		}
		if parsed.Choices[0].Message.ToolCalls[0].Function.Name != "get_weather" || !strings.Contains(parsed.Choices[0].Message.ToolCalls[0].Function.Arguments, `"Tokyo"`) {
			t.Fatalf("unexpected tool call: %+v", parsed.Choices[0].Message.ToolCalls[0])
		}

		// 2. Streaming Gemini SSE with split PII, functionCall, and SAFETY -> content_filter.
		gemSSE := strings.Join([]string{
			`data: {"candidates":[{"content":{"parts":[{"text":"Email [REDACTED_EM"}]}}]}`,
			``,
			`data: {"candidates":[{"content":{"parts":[{"text":"AIL_1]"},{"functionCall":{"name":"notify","args":{"ok":true}}}]}}]}`,
			``,
			`data: {"candidates":[{"content":{"parts":[]},"finishReason":"SAFETY"}],"usageMetadata":{"promptTokenCount":25,"candidatesTokenCount":8,"cachedContentTokenCount":4,"thoughtsTokenCount":2}}`,
			``,
		}, "\n")
		var out bytes.Buffer
		sm, err := StreamGeminiToOpenAIChat(
			strings.NewReader(gemSSE),
			&out,
			nil,
			"gemini-2.5-pro",
			map[string]string{"[REDACTED_EMAIL_1]": "bob@example.com"},
			nil,
		)
		if err != nil {
			t.Fatalf("StreamGeminiToOpenAIChat: %v", err)
		}
		if !sm.Exact || sm.PromptTokens != 25 || sm.CompletionTokens != 8 {
			t.Fatalf("unexpected stream gemini metrics: %+v", sm)
		}
		txt, _, tArgs, finishReason := collectOpenAISSE(t, out.Bytes())
		if txt != "Email bob@example.com" {
			t.Fatalf("gemini split PII mismatch: %q", txt)
		}
		if tArgs != `{"ok":true}` {
			t.Fatalf("gemini stream functionCall args mismatch: %q", tArgs)
		}
		if finishReason != "content_filter" {
			t.Fatalf("expected SAFETY -> content_filter, got %q", finishReason)
		}
	})

	t.Run("Responses_SplitPII_Incomplete_And_Error", func(t *testing.T) {
		sse := strings.Join([]string{
			`event: response.created`,
			`data: {"type":"response.created","response":{"id":"resp_99","model":"gpt-5.4"}}`,
			``,
			`event: response.output_text.delta`,
			`data: {"type":"response.output_text.delta","delta":"Key=[REDACTED_KEY"}`,
			``,
			`event: response.output_text.delta`,
			`data: {"type":"response.output_text.delta","delta":"_1] done"}`,
			``,
			`event: response.incomplete`,
			`data: {"type":"response.incomplete","response":{"id":"resp_99","model":"gpt-5.4","status":"incomplete","usage":{"input_tokens":50,"output_tokens":10}}}`,
			``,
		}, "\n")
		var out bytes.Buffer
		m, err := StreamResponsesToOpenAIChat(
			strings.NewReader(sse),
			&out,
			nil,
			"gpt-5.4",
			map[string]string{"[REDACTED_KEY_1]": "sk-live-secret"},
			nil,
		)
		if err != nil {
			t.Fatalf("StreamResponsesToOpenAIChat: %v", err)
		}
		if !m.Exact || m.PromptTokens != 50 || m.CompletionTokens != 10 {
			t.Fatalf("unexpected responses metrics: %+v", m)
		}
		txt, _, _, finishReason := collectOpenAISSE(t, out.Bytes())
		if txt != "Key=sk-live-secret done" || finishReason != "length" {
			t.Fatalf("responses split PII / finishReason mismatch: txt=%q finish=%q", txt, finishReason)
		}
	})

	t.Run("Embeddings_Protocol_Contract", func(t *testing.T) {
		var gotBody map[string]any
		var mode string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(raw, &gotBody)
			w.Header().Set("Content-Type", "application/json")
			switch mode {
			case "count_mismatch":
				_, _ = io.WriteString(w, `{"model":"text-embedding-3-small","data":[{"index":0,"embedding":[0.1,0.2]}]}`)
			case "dim_mismatch":
				_, _ = io.WriteString(w, `{"model":"text-embedding-3-small","data":[{"index":0,"embedding":[0.1,0.2]},{"index":1,"embedding":[0.3]}]}`)
			default:
				// Intentionally return out-of-order indices [2, 0, 1] to verify index sorting contract.
				_, _ = io.WriteString(w, `{
					"model": "text-embedding-3-small",
					"data": [
						{"index": 2, "embedding": [0.7, 0.8]},
						{"index": 0, "embedding": [0.1, 0.2]},
						{"index": 1, "embedding": [0.4, 0.5]}
					],
					"usage": {"prompt_tokens": 12, "total_tokens": 12}
				}`)
			}
		}))
		defer srv.Close()

		backend := newMockProxyBackend()
		backend.resolved["embedding"] = &ResolvedModel{
			Alias:         "embedding",
			UpstreamModel: "text-embedding-3-small",
			EmbeddingDim:  512,
			Provider: Provider{
				ID:       "prov-emb",
				Slug:     "openai-emb",
				Protocol: ProtocolOpenAI,
				BaseURL:  srv.URL + "/v1",
				Enabled:  true,
			},
			APIKey: "sk-test",
		}
		client := NewClient(backend, WithClientHTTP(srv.Client()))

		resp, err := client.Embed(context.Background(), EmbedRequest{
			OrgID: "org-1",
			Texts: []string{"first", "second", "third"},
		})
		if err != nil {
			t.Fatalf("Embed: %v", err)
		}
		if resp.Dim != 2 || len(resp.Embeddings) != 3 {
			t.Fatalf("unexpected embed shape: dim=%d len=%d", resp.Dim, len(resp.Embeddings))
		}
		if resp.Embeddings[0][0] != 0.1 || resp.Embeddings[1][0] != 0.4 || resp.Embeddings[2][0] != 0.7 {
			t.Fatalf("embeddings not sorted by index: %+v", resp.Embeddings)
		}
		if gotBody["dimensions"] != float64(512) {
			t.Fatalf("expected dimensions=512 for text-embedding-3-small, got %+v", gotBody["dimensions"])
		}

		mode = "count_mismatch"
		if _, err := client.Embed(context.Background(), EmbedRequest{OrgID: "org-1", Texts: []string{"a", "b"}}); err == nil {
			t.Fatalf("expected count mismatch error")
		}
		mode = "dim_mismatch"
		if _, err := client.Embed(context.Background(), EmbedRequest{OrgID: "org-1", Texts: []string{"a", "b"}}); err == nil {
			t.Fatalf("expected inconsistent dimension error")
		}
	})

	t.Run("FrozenErrorCodes_And_HTTPMapping_Contract", func(t *testing.T) {
		codes := FrozenErrorCodes()
		if len(codes) != 29 {
			t.Fatalf("expected 29 frozen error codes, got %d", len(codes))
		}
		seen := make(map[string]bool, len(codes))
		for _, code := range codes {
			if seen[code] {
				t.Fatalf("duplicate frozen error code: %s", code)
			}
			seen[code] = true
			status := HTTPStatusForCode(code)
			if status < 400 || status >= 600 {
				t.Fatalf("code %s mapped to non-error HTTP status %d", code, status)
			}
			rec := httptest.NewRecorder()
			WriteError(rec, NewGatewayError(code, "msg").WithParams(map[string]any{"k": "v"}))
			if rec.Code != status {
				t.Fatalf("WriteError(%s) HTTP=%d, want %d", code, rec.Code, status)
			}
			var env GatewayError
			if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil || env.OK || env.Code != code {
				t.Fatalf("WriteError(%s) envelope invalid: %s err=%v", code, rec.Body.String(), err)
			}
		}

		// Sentinel wrapping round-trip via AsGatewayError.
		for sentinel, wantCode := range map[error]string{
			ErrLocalOnlyViolation: ErrCodeLocalOnlyViolation,
			ErrSettingsConflict:   ErrCodeSettingsConflict,
			ErrModelNotFound:      ErrCodeModelNotFound,
			ErrRateLimited:        ErrCodeRateLimited,
			ErrQuotaExceeded:      ErrCodeQuotaExceeded,
			ErrPIIBlocked:         ErrCodePIIBlocked,
			ErrSSRFBlocked:        ErrCodeSSRFBlocked,
		} {
			ge, ok := AsGatewayError(sentinel)
			if !ok || ge.Code != wantCode || !errors.Is(ge, sentinel) {
				t.Fatalf("AsGatewayError(%v) = (%+v, %v), want code %s", sentinel, ge, ok, wantCode)
			}
		}

		// Upstream error formatting.
		if err := formatUpstreamHTTPError(429, []byte(`{"error":{"message":"rate limit hit"}}`)); !strings.Contains(err.Error(), "429") || !strings.Contains(err.Error(), "rate limit hit") {
			t.Fatalf("unexpected formatUpstreamHTTPError JSON: %v", err)
		}
		longBody := bytes.Repeat([]byte("X"), 500)
		if err := formatUpstreamHTTPError(502, longBody); !strings.HasSuffix(err.Error(), "...") {
			t.Fatalf("expected truncated error body for >300 bytes, got %v", err)
		}
	})

	t.Run("FastPath_SemanticParity_Regressions", func(t *testing.T) {
		// 1. usageTracker(ProtocolOpenAI, true) MUST count OutputBytes on /v1/responses SSE deltas (no "choices", no "content":).
		trResp := newUsageTracker(ProtocolOpenAI, true)
		trResp.Write([]byte("event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"hello world\"}\n\n"))
		trResp.Finish()
		if got := trResp.Metrics().OutputBytes; got != len("hello world") {
			t.Fatalf("usageTracker /v1/responses OutputBytes = %d, want %d", got, len("hello world"))
		}

		// 2. usageTracker(ProtocolOpenAI, true) MUST count OutputBytes when JSON has whitespace before colon (`"content" : "..."`).
		trSpaced := newUsageTracker(ProtocolOpenAI, true)
		trSpaced.Write([]byte("data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\" : \"spaced text\"}}]}\n\n"))
		trSpaced.Finish()
		if got := trSpaced.Metrics().OutputBytes; got != len("spaced text") {
			t.Fatalf("usageTracker spaced content OutputBytes = %d, want %d", got, len("spaced text"))
		}

		// 3. usageTracker MUST ignore truncated/malformed JSON frames instead of counting bogus bytes.
		trBad := newUsageTracker(ProtocolOpenAI, true)
		trBad.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"bogus\"}\n\n"))
		trBad.Finish()
		if got := trBad.Metrics().OutputBytes; got != 0 {
			t.Fatalf("usageTracker malformed JSON OutputBytes = %d, want 0", got)
		}

		// 4. StreamAnthropicToOpenAIChat MUST NOT emit text from truncated JSON, raw control chars (<0x20),
		//    or non-content_block_delta frames containing `"type":"text_delta"`.
		badAnthroSSE := strings.Join([]string{
			`data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"truncated"`,
			``,
			"data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"bad\x01ctrl\"}}",
			``,
			`data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}`,
			``,
		}, "\n")
		var outBuf bytes.Buffer
		if _, err := StreamAnthropicToOpenAIChat(strings.NewReader(badAnthroSSE), &outBuf, nil, "claude-sonnet-4", nil, nil); err != nil {
			t.Fatalf("StreamAnthropicToOpenAIChat unexpected err: %v", err)
		}
		txt, _, _, _ := collectOpenAISSE(t, outBuf.Bytes())
		if txt != "ok" {
			t.Fatalf("expected only valid frame 'ok', got %q (raw=%s)", txt, outBuf.String())
		}

		// 5. Non-content_block_delta error frame containing `"type":"text_delta"` MUST propagate error, NOT emit text!
		spoofErrSSE := `data: {"type":"error","error":{"type":"text_delta","message":"real error","text":"spoof"}}` + "\n\n"
		var spoofOut bytes.Buffer
		_, err := StreamAnthropicToOpenAIChat(strings.NewReader(spoofErrSSE), &spoofOut, nil, "claude-sonnet-4", nil, nil)
		if err == nil || !strings.Contains(err.Error(), "real error") {
			t.Fatalf("expected error propagation 'real error', got err=%v out=%s", err, spoofOut.String())
		}
		if strings.Contains(spoofOut.String(), "spoof") {
			t.Fatalf("error frame leaked spoofed text: %s", spoofOut.String())
		}
	})
}

func collectOpenAISSE(t *testing.T, raw []byte) (text, thinking, toolArgs, finishReason string) {
	t.Helper()
	var textSB, thinkSB, argsSB strings.Builder
	sawDone := false
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		payload := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if payload == "[DONE]" {
			sawDone = true
			continue
		}
		var chunk struct {
			Choices []struct {
				FinishReason *string `json:"finish_reason"`
				Delta        struct {
					Content          string `json:"content"`
					ReasoningContent string `json:"reasoning_content"`
					ToolCalls        []struct {
						Function struct {
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(payload), &chunk); err != nil {
			t.Fatalf("emitted invalid JSON SSE frame: %q err=%v", payload, err)
		}
		for _, ch := range chunk.Choices {
			textSB.WriteString(ch.Delta.Content)
			thinkSB.WriteString(ch.Delta.ReasoningContent)
			for _, tc := range ch.Delta.ToolCalls {
				argsSB.WriteString(tc.Function.Arguments)
			}
			if ch.FinishReason != nil && *ch.FinishReason != "" {
				finishReason = *ch.FinishReason
			}
		}
	}
	if !sawDone {
		t.Fatalf("expected terminal data: [DONE] marker in SSE output")
	}
	return textSB.String(), thinkSB.String(), argsSB.String(), finishReason
}

// assertValidSSEFrames verifies every emitted `data: ...` line (other than `[DONE]`) is valid JSON.
func assertValidSSEFrames(t *testing.T, raw []byte) {
	t.Helper()
	for _, line := range bytes.Split(raw, []byte{'\n'}) {
		line = bytes.TrimSpace(line)
		if !bytes.HasPrefix(line, []byte("data:")) {
			continue
		}
		payload := bytes.TrimSpace(line[len("data:"):])
		if len(payload) == 0 || bytes.Equal(payload, []byte("[DONE]")) {
			continue
		}
		if !json.Valid(payload) {
			t.Fatalf("translator emitted invalid JSON SSE frame: %q", string(payload))
		}
	}
}

// ============================================================================
// 2. Native Go Fuzz Targets
// ============================================================================

func FuzzTranslateAnthropicStream(f *testing.F) {
	f.Add("event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"m1\",\"model\":\"claude\",\"usage\":{\"input_tokens\":5}}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"hello\\n\\\"world\\\" 中文\"}}\n\nevent: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":2}}\n\n")
	f.Add("event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"t1\",\"name\":\"fn\",\"input\":{}}}\n\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"a\\\":1}\"}}\n\n")
	f.Add("event: error\ndata: {\"type\":\"error\",\"error\":{\"message\":\"boom\"}}\n\n")
	f.Add("data: {malformed\n\ndata: [DONE]\n\n")
	f.Add("data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"\xff\xfe<script>&\u2028\"}}\n\n")

	restoreMap := map[string]string{"[REDACTED_EMAIL_1]": "user@example.com"}
	f.Fuzz(func(t *testing.T, input string) {
		var out bytes.Buffer
		_, _ = StreamAnthropicToOpenAIChat(strings.NewReader(input), &out, nil, "claude-fuzz", restoreMap, nil)
		assertValidSSEFrames(t, out.Bytes())
	})
}

func FuzzTranslateGeminiStream(f *testing.F) {
	f.Add("data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hi\",\"thought\":true},{\"text\":\"world 中文\"}]}}]}\n\n")
	f.Add("data: {\"candidates\":[{\"content\":{\"parts\":[{\"functionCall\":{\"name\":\"calc\",\"args\":{\"x\":1}}}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":10,\"candidatesTokenCount\":5}}\n\n")
	f.Add("data: {\"candidates\":[{\"finishReason\":\"SAFETY\"}]}\n\n")
	f.Add("data: {\"error\":{\"message\":\"quota\"}}\n\n")
	f.Add("data: {bad json\n\ndata: \xff\xfe\n\n")

	restoreMap := map[string]string{"[REDACTED_PHONE_1]": "13800138000"}
	f.Fuzz(func(t *testing.T, input string) {
		var out bytes.Buffer
		_, _ = StreamGeminiToOpenAIChat(strings.NewReader(input), &out, nil, "gemini-fuzz", restoreMap, nil)
		assertValidSSEFrames(t, out.Bytes())
	})
}

func FuzzOpenAIRequestNormalize(f *testing.F) {
	f.Add(`{"model":"gpt-4.1","stream":true,"max_completion_tokens":512,"store":true,"reasoning_effort":"high","messages":[{"role":"system","content":"sys"},{"role":"user","content":"hi"},{"role":"assistant","reasoning":"think","tool_calls":[{"id":"1","type":"function","function":{"name":"f","arguments":"{}"}}]},{"role":"tool","tool_call_id":"1","content":"ok"}],"tools":[{"type":"function","strict":true,"function":{"name":"f","strict":true,"parameters":{"type":"object"}}}]}`, "deepseek", "deepseek-r1")
	f.Add(`{"model":"qwen","reasoning_effort":"low","messages":[{"role":"user","content":[{"type":"text","text":"hello"}]}]}`, "qwen", "qwen3-max")
	f.Add(`{"model":"glm","stream":true,"tools":[{"type":"function","function":{"name":"t"}}],"reasoning_effort":"none"}`, "zai", "glm-4.7")
	f.Add(`{"model":"kimi","messages":[{"role":"assistant","content":[{"type":"thinking","thinking":"abc"}]}]}`, "kimi", "kimi-k2")
	f.Add(`{"model":"llama","stream":false,"stream_options":{"include_usage":true}}`, "ollama", "llama3")
	f.Add(`not-json`, "deepseek", "")
	f.Add(`[]`, "qwen", "")
	f.Add(`{}`, "", "")

	flags := map[string]any{
		"supportsStore":           false,
		"maxTokensField":          "max_tokens",
		"supportsStrictMode":      false,
		"supportsReasoningEffort": false,
	}

	f.Fuzz(func(t *testing.T, rawBody, profile, upstreamModel string) {
		body := []byte(rawBody)
		if rewritten, err := RewriteRequest(profile, body); err == nil && len(bytes.TrimSpace(rewritten)) > 0 && json.Valid(body) {
			if !json.Valid(rewritten) {
				t.Fatalf("RewriteRequest produced invalid JSON: %q", string(rewritten))
			}
		}
		if compat, err := ApplyCompatFlags(ProtocolOpenAI, flags, body); err == nil && len(bytes.TrimSpace(compat)) > 0 && json.Valid(body) {
			if !json.Valid(compat) {
				t.Fatalf("ApplyCompatFlags produced invalid JSON: %q", string(compat))
			}
		}
		if anthro, _, err := TranslateOpenAIChatToAnthropic(body, upstreamModel); err == nil && !json.Valid(anthro) {
			t.Fatalf("TranslateOpenAIChatToAnthropic produced invalid JSON: %q", string(anthro))
		}
		if resp, _, err := TranslateOpenAIChatToResponses(body, upstreamModel); err == nil && !json.Valid(resp) {
			t.Fatalf("TranslateOpenAIChatToResponses produced invalid JSON: %q", string(resp))
		}
		if gem, _, err := TranslateOpenAIChatToGemini(body, upstreamModel); err == nil && !json.Valid(gem) {
			t.Fatalf("TranslateOpenAIChatToGemini produced invalid JSON: %q", string(gem))
		}
		_ = parseRequestBodyOnce(body)
	})
}

func FuzzStreamingPIIRestorer(f *testing.F) {
	f.Add("Contact [REDACTED_EMAIL_1] or [REDACTED_PHONE_1] 你好世界🚀", uint8(1))
	f.Add("No PII here at all just normal UTF-8 文本", uint8(3))
	f.Add("[REDACTED_EMAIL_1][REDACTED_PHONE_1][REDACTED_EMAIL_1]", uint8(2))
	f.Add("partial [REDACTED_EM at end", uint8(4))
	f.Add("[REDACTED_EMAIL_1] [REDACTED_API_KEY_1] [[[[", uint8(7))

	restoreMap := map[string]string{
		"[REDACTED_EMAIL_1]":   "alice@example.com",
		"[REDACTED_PHONE_1]":   "13800138000",
		"[REDACTED_API_KEY_1]": "sk-proj-999999999",
	}

	f.Fuzz(func(t *testing.T, full string, chunkStep uint8) {
		step := int(chunkStep%16) + 1 // 1..16 bytes, intentionally splitting UTF-8 & placeholder boundaries
		want := RestoreRedactedText(full, restoreMap)

		// Verify Write([]byte) + Flush() equivalence.
		rBytes := newStreamingPIIRestorer(restoreMap)
		var outBytes bytes.Buffer
		raw := []byte(full)
		for i := 0; i < len(raw); i += step {
			end := min(i+step, len(raw))
			if chunk := rBytes.Write(raw[i:end]); len(chunk) > 0 {
				outBytes.Write(chunk)
			}
		}
		if tail := rBytes.Flush(); len(tail) > 0 {
			outBytes.Write(tail)
		}
		if outBytes.String() != want {
			t.Fatalf("Write([]byte) mismatch for step=%d input=%q:\n got: %q\nwant: %q", step, full, outBytes.String(), want)
		}

		// Verify WriteString + FlushString equivalence.
		rStr := newStreamingPIIRestorer(restoreMap)
		var outStr strings.Builder
		for i := 0; i < len(full); i += step {
			end := min(i+step, len(full))
			outStr.WriteString(rStr.WriteString(full[i:end]))
		}
		outStr.WriteString(rStr.FlushString())
		if outStr.String() != want {
			t.Fatalf("WriteString mismatch for step=%d input=%q:\n got: %q\nwant: %q", step, full, outStr.String(), want)
		}
	})
}

// ============================================================================
// 3. Benchmarks (-benchmem)
// ============================================================================

func BenchmarkStreamGeminiToOpenAIChat(b *testing.B) {
	var sb strings.Builder
	for i := 0; i < 40; i++ {
		sb.WriteString(`data: {"candidates":[{"content":{"parts":[{"text":"gemini token chunk "}]}}]}` + "\n\n")
	}
	sb.WriteString(`data: {"candidates":[{"content":{"parts":[{"text":"final"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":400,"candidatesTokenCount":41,"cachedContentTokenCount":100,"thoughtsTokenCount":10}}` + "\n\n")
	payload := []byte(sb.String())

	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if _, err := StreamGeminiToOpenAIChat(bytes.NewReader(payload), io.Discard, nil, "gemini-2.5-pro", nil, nil); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkStreamResponsesToOpenAIChat(b *testing.B) {
	var sb strings.Builder
	sb.WriteString("event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_b\",\"model\":\"gpt-5.4\"}}\n\n")
	for i := 0; i < 40; i++ {
		sb.WriteString("event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"responses token chunk \"}\n\n")
	}
	sb.WriteString("event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_b\",\"model\":\"gpt-5.4\",\"status\":\"completed\",\"usage\":{\"input_tokens\":300,\"output_tokens\":40}}}\n\n")
	payload := []byte(sb.String())

	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if _, err := StreamResponsesToOpenAIChat(bytes.NewReader(payload), io.Discard, nil, "gpt-5.4", nil, nil); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkStreamOpenAIChatToAnthropic(b *testing.B) {
	var sb strings.Builder
	for i := 0; i < 40; i++ {
		sb.WriteString(`data: {"id":"chatcmpl-1","model":"gpt-4.1","choices":[{"index":0,"delta":{"content":"openai token chunk "}}]}` + "\n\n")
	}
	sb.WriteString(`data: {"id":"chatcmpl-1","model":"gpt-4.1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":200,"completion_tokens":40}}` + "\n\n")
	sb.WriteString("data: [DONE]\n\n")
	payload := []byte(sb.String())

	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if _, err := StreamOpenAIChatToAnthropic(bytes.NewReader(payload), io.Discard, nil, "gpt-4.1", nil, nil); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkAppendJSONString(b *testing.B) {
	buf := make([]byte, 0, 256)
	sample := `Hello "world", streaming token chunk with newline\n and 中文 text!`
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		buf = appendJSONString(buf[:0], sample)
	}
}
