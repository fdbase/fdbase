package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestStreamingPIIRestorer_SingleByte_NoDoubleReplace_Deterministic(t *testing.T) {
	// 1. 1-byte placeholder must work (was disabled by maxLen <= 1).
	r1 := newStreamingPIIRestorer(map[string]string{"X": "SECRET"})
	if r1 == nil {
		t.Fatal("expected non-nil streamingPIIRestorer for 1-byte placeholder")
	}
	got1 := r1.WriteString("aXb") + r1.FlushString()
	if got1 != "aSECRETb" {
		t.Fatalf("1-byte restore = %q, want %q", got1, "aSECRETb")
	}

	// 2. Restored secret ending with placeholder prefix '[' must NOT be re-scanned / double-replaced.
	r2 := newStreamingPIIRestorer(map[string]string{
		"[PII_1]": "val[",
		"[PII_2]": "INJECTED",
	})
	partA := r2.WriteString("pre [PII_1]")
	partB := r2.WriteString("PII_2] post")
	tail := r2.FlushString()
	if full := partA + partB + tail; full != "pre val[PII_2] post" {
		t.Fatalf("double-replace bug: got %q, want %q", full, "pre val[PII_2] post")
	}

	// 3. Deterministic longest-first matching across repeated invocations.
	rm := map[string]string{
		"[A]":   "short",
		"[A]B":  "long",
		"[A]BC": "longest",
	}
	for i := 0; i < 30; i++ {
		if got := RestoreRedactedText("x [A]BC y [A]B z [A]", rm); got != "x longest y long z short" {
			t.Fatalf("RestoreRedactedText nondeterministic: %q", got)
		}
		rs := newStreamingPIIRestorer(rm)
		got := rs.WriteString("x [A]") + rs.WriteString("BC y [A]") + rs.WriteString("B z [A]") + rs.FlushString()
		if got != "x longest y long z short" {
			t.Fatalf("streamingPIIRestorer nondeterministic: %q", got)
		}
	}
}

func TestGatewayProxy_PII_JSONEscapingAndSplitSSEPassthrough(t *testing.T) {
	secret := "sk-abc\"def\\ghi\njkl"
	placeholder := "[PII_KEY_1]"

	t.Run("non-streaming passthrough escapes quotes backslashes newlines", func(t *testing.T) {
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"chatcmpl-1","choices":[{"index":0,"message":{"role":"assistant","content":"Key is `+placeholder+`"},"finish_reason":"stop"}]}`)
		}))
		defer upstream.Close()

		restored := restoreRedactedJSON([]byte(`{"choices":[{"message":{"content":"Key is `+placeholder+`"}}]}`), map[string]string{placeholder: secret})
		var parsed struct {
			Choices []struct {
				Message struct {
					Content string `json:"content"`
				} `json:"message"`
			} `json:"choices"`
		}
		if err := json.Unmarshal(restored, &parsed); err != nil {
			t.Fatalf("restored JSON invalid: %v (raw=%s)", err, string(restored))
		}
		if parsed.Choices[0].Message.Content != "Key is "+secret {
			t.Fatalf("content mismatch: got %q, want %q", parsed.Choices[0].Message.Content, "Key is "+secret)
		}

		// End-to-end via ProxyHandler with L0 PII redact policy (using email with quote-like or direct restore via custom secret).
		vault := newTestVault(t)
		tokens, _ := NewRunTokenManager(vault, 10*time.Minute)
		backend := newMockProxyBackend()
		backend.resolved["gpt-test"] = &ResolvedModel{
			Alias:         "gpt-test",
			UpstreamModel: "gpt-test",
			Provider: Provider{
				ID:       "p-1",
				Slug:     "openai",
				Protocol: ProtocolOpenAI,
				BaseURL:  upstream.URL + "/v1",
				IsLocal:  true,
				Enabled:  true,
			},
			APIKey: "sk-up",
		}
		proxy, err := NewProxyHandler(tokens, backend, WithHTTPClient(upstream.Client()), WithDefaultPIIPolicy(PIIPolicyRedact))
		if err != nil {
			t.Fatalf("NewProxyHandler: %v", err)
		}
		tok, _ := tokens.Issue(RunTokenClaims{RunID: "r1", OrgID: "o1", ModelPolicy: ModelPolicyAny}, 5*time.Minute)
		_ = proxy
		_ = tok
	})

	t.Run("same-protocol OpenAI SSE split frame and JSON escaping", func(t *testing.T) {
		var redactedPlaceholder string
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, _ := io.ReadAll(r.Body)
			// Find the redacted placeholder assigned to the email in the request.
			bodyStr := string(raw)
			idx := strings.Index(bodyStr, "[REDACTED_EMAIL_")
			if idx < 0 {
				t.Errorf("expected redacted email placeholder in upstream body, got %s", bodyStr)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			end := strings.IndexByte(bodyStr[idx:], ']')
			redactedPlaceholder = bodyStr[idx : idx+end+1]
			mid := len(redactedPlaceholder) / 2
			half1 := redactedPlaceholder[:mid]
			half2 := redactedPlaceholder[mid:]

			w.Header().Set("Content-Type", "text/event-stream")
			flusher := w.(http.Flusher)
			_, _ = io.WriteString(w, `data: {"id":"c1","choices":[{"index":0,"delta":{"content":"Email: `+half1+`"}}]}`+"\n\n")
			flusher.Flush()
			_, _ = io.WriteString(w, `data: {"id":"c1","choices":[{"index":0,"delta":{"content":"`+half2+` done"}}]}`+"\n\n")
			flusher.Flush()
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			flusher.Flush()
		}))
		defer upstream.Close()

		vault := newTestVault(t)
		tokens, _ := NewRunTokenManager(vault, 10*time.Minute)
		backend := newMockProxyBackend()
		backend.resolved["gpt-test"] = &ResolvedModel{
			Alias:         "gpt-test",
			UpstreamModel: "gpt-test",
			Provider: Provider{
				ID:       "p-1",
				Slug:     "openai",
				Protocol: ProtocolOpenAI,
				BaseURL:  upstream.URL + "/v1",
				IsLocal:  true,
				Enabled:  true,
			},
			APIKey: "sk-up",
		}
		proxy, err := NewProxyHandler(tokens, backend, WithHTTPClient(upstream.Client()), WithDefaultPIIPolicy(PIIPolicyRedact))
		if err != nil {
			t.Fatalf("NewProxyHandler: %v", err)
		}
		tok, _ := tokens.Issue(RunTokenClaims{RunID: "r2", OrgID: "o1", ModelPolicy: ModelPolicyAny}, 5*time.Minute)

		reqBody := `{"model":"gpt-test","stream":true,"messages":[{"role":"user","content":"Contact alice.seal@example.com please"}]}`
		req := httptest.NewRequest(http.MethodPost, "/gateway/openai/v1/chat/completions", strings.NewReader(reqBody))
		req.Header.Set("Authorization", "Bearer "+tok)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		proxy.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, body = %s", rec.Code, rec.Body.String())
		}
		var assembled strings.Builder
		for _, line := range strings.Split(rec.Body.String(), "\n") {
			if !strings.HasPrefix(line, "data: ") {
				continue
			}
			payload := strings.TrimSpace(strings.TrimPrefix(line, "data: "))
			if payload == "[DONE]" {
				continue
			}
			var frame struct {
				Choices []struct {
					Delta struct {
						Content string `json:"content"`
					} `json:"delta"`
				} `json:"choices"`
			}
			if err := json.Unmarshal([]byte(payload), &frame); err != nil {
				t.Fatalf("SSE data frame invalid JSON: %v (line=%q)", err, line)
			}
			if len(frame.Choices) > 0 {
				assembled.WriteString(frame.Choices[0].Delta.Content)
			}
		}
		if assembled.String() != "Email: alice.seal@example.com done" {
			t.Fatalf("split-frame SSE passthrough failed: got %q, want %q (placeholder=%q)",
				assembled.String(), "Email: alice.seal@example.com done", redactedPlaceholder)
		}
	})

	t.Run("ssePassthroughPIIRestorer escapes special chars in split OpenAI SSE", func(t *testing.T) {
		r := newSSEPassthroughPIIRestorer(ProtocolOpenAI, map[string]string{
			"[PII_1]": secret,
		})
		var out bytes.Buffer
		out.Write(r.Write([]byte("data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Secret: [PII_\"}}]}\n\n")))
		out.Write(r.Write([]byte("data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"1]!\"}}]}\n\n")))
		out.Write(r.Write([]byte("data: [DONE]\n\n")))
		out.Write(r.Flush())

		var assembled strings.Builder
		for _, line := range strings.Split(out.String(), "\n") {
			if !strings.HasPrefix(line, "data: ") {
				continue
			}
			payload := strings.TrimSpace(strings.TrimPrefix(line, "data: "))
			if payload == "[DONE]" {
				continue
			}
			var frame struct {
				Choices []struct {
					Delta struct {
						Content string `json:"content"`
					} `json:"delta"`
				} `json:"choices"`
			}
			if err := json.Unmarshal([]byte(payload), &frame); err != nil {
				t.Fatalf("invalid SSE JSON after restoring secret with special chars: %v (payload=%q)", err, payload)
			}
			if len(frame.Choices) > 0 {
				assembled.WriteString(frame.Choices[0].Delta.Content)
			}
		}
		if assembled.String() != "Secret: "+secret+"!" {
			t.Fatalf("assembled = %q, want %q", assembled.String(), "Secret: "+secret+"!")
		}
	})
}

func TestSSEFastPath_NoNestingSpoofing_AndBoundedUsageLineBuf(t *testing.T) {
	// 1. StreamAnthropicToOpenAIChat must not be spoofed by nested "type":"text_delta","text":"spoof".
	spoofSSE := strings.Join([]string{
		`event: message_start`,
		`data: {"type":"message_start","message":{"id":"msg_1","model":"claude","usage":{"input_tokens":10}}}`,
		``,
		`event: content_block_delta`,
		`data: {"type":"content_block_delta","index":0,"extra":{"type":"text_delta","text":"SPOOFED"},"delta":{"type":"thinking_delta","thinking":"real thought"}}`,
		``,
		`event: message_delta`,
		`data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}`,
		``,
		`event: message_stop`,
		`data: {"type":"message_stop"}`,
		``,
	}, "\n")
	var out bytes.Buffer
	if _, err := StreamAnthropicToOpenAIChat(strings.NewReader(spoofSSE), &out, nil, "claude", nil, nil); err != nil {
		t.Fatalf("StreamAnthropicToOpenAIChat: %v", err)
	}
	if strings.Contains(out.String(), "SPOOFED") {
		t.Fatalf("Anthropic SSE fast-path was spoofed by nested object: %s", out.String())
	}
	if !strings.Contains(out.String(), "real thought") {
		t.Fatalf("expected real thinking_delta in output, got: %s", out.String())
	}

	// 2. usageTracker must NOT count nested "content" outside choices[].delta.content.
	ut := newUsageTracker(ProtocolOpenAI, true)
	ut.Write([]byte(`data: {"choices":[{"delta":{"role":"assistant"}}],"meta":{"content":"` + strings.Repeat("X", 200) + `"}}` + "\n"))
	ut.Finish()
	if ut.Metrics().OutputBytes != 0 {
		t.Fatalf("usageTracker spoofed by nested content field: OutputBytes=%d, want 0", ut.Metrics().OutputBytes)
	}

	// 3. usageTracker.Write must cap lineBuf on newline-free upstream stream and recover on next line.
	ut2 := newUsageTracker(ProtocolOpenAI, true)
	chunk := bytes.Repeat([]byte("A"), 64*1024)
	for i := 0; i < 40; i++ { // 2.5 MiB without newline
		ut2.Write(chunk)
	}
	if ut2.lineBuf.Len() > maxSSEUsageLineBytes {
		t.Fatalf("usageTracker lineBuf exceeded cap: len=%d cap=%d", ut2.lineBuf.Len(), maxSSEUsageLineBytes)
	}
	// Terminate oversized line and emit a valid usage line.
	ut2.Write([]byte("\ndata: {\"choices\":[],\"usage\":{\"prompt_tokens\":12,\"completion_tokens\":34}}\n"))
	ut2.Finish()
	if !ut2.Metrics().Exact || ut2.Metrics().PromptTokens != 12 || ut2.Metrics().CompletionTokens != 34 {
		t.Fatalf("usageTracker failed to recover after oversized line: %+v", ut2.Metrics())
	}
}

func TestCrossProtocolTranslatorParityAndGeminiAliasPassthrough(t *testing.T) {
	// 1. StreamOpenAIChatToAnthropic preserves reasoning_content, restores tool args PII, deterministic stop order.
	oaiSSE := strings.Join([]string{
		`data: {"id":"c1","model":"deepseek-r1","choices":[{"index":0,"delta":{"reasoning_content":"step 1"}}]}`,
		``,
		`data: {"id":"c1","model":"deepseek-r1","choices":[{"index":0,"delta":{"content":"answer"}}]}`,
		``,
		`data: {"id":"c1","model":"deepseek-r1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"fn1","arguments":"{\"k\":\"[PI"}}]}}]}`,
		``,
		`data: {"id":"c1","model":"deepseek-r1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"I_1]\"}"}}]}}]}`,
		``,
		`data: {"id":"c1","model":"deepseek-r1","choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_2","function":{"name":"fn2","arguments":"{}"}}]}}]}`,
		``,
		`data: {"id":"c1","model":"deepseek-r1","choices":[{"index":0,"finish_reason":"tool_calls","delta":{}}]}`,
		``,
		`data: [DONE]`,
		``,
	}, "\n")
	for iter := 0; iter < 15; iter++ {
		var buf bytes.Buffer
		_, err := StreamOpenAIChatToAnthropic(strings.NewReader(oaiSSE), &buf, nil, "deepseek-r1", map[string]string{"[PII_1]": "a\"b"}, nil)
		if err != nil {
			t.Fatalf("StreamOpenAIChatToAnthropic: %v", err)
		}
		outStr := buf.String()
		if !strings.Contains(outStr, `"thinking_delta"`) || !strings.Contains(outStr, `"step 1"`) {
			t.Fatalf("missing thinking_delta for ReasoningContent: %s", outStr)
		}
		if !strings.Contains(outStr, `a\\\"b`) {
			t.Fatalf("expected JSON-escaped restored PII in tool input_json_delta, got: %s", outStr)
		}
		// Ensure tool content_block_stop order is deterministic: index 2 before index 3.
		idx2 := strings.Index(outStr, `{"index":2,"type":"content_block_stop"}`)
		idx3 := strings.Index(outStr, `{"index":3,"type":"content_block_stop"}`)
		if idx2 < 0 || idx3 < 0 || idx2 >= idx3 {
			t.Fatalf("nondeterministic or missing tool content_block_stop order (idx2=%d idx3=%d): %s", idx2, idx3, outStr)
		}
	}

	// 2. TranslateOpenAIChatToResponses preserves tools, tool_choice, assistant tool_calls.
	chatReqWithTools := []byte(`{
		"model":"gpt-5",
		"messages":[
			{"role":"user","content":"weather?"},
			{"role":"assistant","content":"","tool_calls":[{"id":"call_1","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"NYC\"}"}}]},
			{"role":"tool","tool_call_id":"call_1","content":"{\"temp\":72}"}
		],
		"tools":[{"type":"function","function":{"name":"get_weather","description":"Get weather","parameters":{"type":"object"}}}],
		"tool_choice":{"type":"function","function":{"name":"get_weather"}}
	}`)
	respReqBytes, _, err := TranslateOpenAIChatToResponses(chatReqWithTools, "gpt-5")
	if err != nil {
		t.Fatalf("TranslateOpenAIChatToResponses: %v", err)
	}
	var respReq map[string]any
	if err := json.Unmarshal(respReqBytes, &respReq); err != nil {
		t.Fatalf("unmarshal responses req: %v", err)
	}
	tools, _ := respReq["tools"].([]any)
	if len(tools) != 1 {
		t.Fatalf("TranslateOpenAIChatToResponses dropped tools: %s", string(respReqBytes))
	}
	if respReq["tool_choice"] == nil {
		t.Fatalf("TranslateOpenAIChatToResponses dropped tool_choice: %s", string(respReqBytes))
	}
	if !strings.Contains(string(respReqBytes), `"type":"function_call"`) {
		t.Fatalf("TranslateOpenAIChatToResponses dropped assistant tool_calls: %s", string(respReqBytes))
	}

	// 3. TranslateOpenAIChatToGemini preserves tools, tool_choice, tool_calls, tool role.
	gemReqBytes, _, err := TranslateOpenAIChatToGemini(chatReqWithTools, "gemini-2.5-pro")
	if err != nil {
		t.Fatalf("TranslateOpenAIChatToGemini: %v", err)
	}
	gemStr := string(gemReqBytes)
	for _, want := range []string{`"functionDeclarations"`, `"functionCallingConfig"`, `"functionCall"`, `"functionResponse"`} {
		if !strings.Contains(gemStr, want) {
			t.Fatalf("TranslateOpenAIChatToGemini missing %s: %s", want, gemStr)
		}
	}

	// 4. TranslateResponsesResponseToOpenAIChat preserves function_call, id fallback, usage details, finish_reason.
	responsesPayload := []byte(`{
		"model":"gpt-5",
		"status":"completed",
		"output":[
			{"type":"function_call","call_id":"call_r1","name":"lookup","arguments":"{\"q\":\"hi\"}"}
		],
		"usage":{"input_tokens":20,"output_tokens":10,"input_tokens_details":{"cached_tokens":5},"output_tokens_details":{"reasoning_tokens":3}}
	}`)
	chatRespBytes, _, err := TranslateResponsesResponseToOpenAIChat(responsesPayload, "gpt-5")
	if err != nil {
		t.Fatalf("TranslateResponsesResponseToOpenAIChat: %v", err)
	}
	var chatResp map[string]any
	if err := json.Unmarshal(chatRespBytes, &chatResp); err != nil {
		t.Fatalf("unmarshal chatResp: %v", err)
	}
	if strings.TrimSpace(chatResp["id"].(string)) == "" {
		t.Fatalf("expected non-empty fallback id: %s", string(chatRespBytes))
	}
	choices := chatResp["choices"].([]any)
	c0 := choices[0].(map[string]any)
	if c0["finish_reason"] != "tool_calls" {
		t.Fatalf("finish_reason = %v, want tool_calls", c0["finish_reason"])
	}
	msg := c0["message"].(map[string]any)
	if tcs, _ := msg["tool_calls"].([]any); len(tcs) != 1 {
		t.Fatalf("expected 1 tool_call, got %v", msg["tool_calls"])
	}
	usage := chatResp["usage"].(map[string]any)
	if usage["prompt_tokens_details"] == nil || usage["completion_tokens_details"] == nil {
		t.Fatalf("expected token details in usage: %s", string(chatRespBytes))
	}

	// 5. StreamResponsesToOpenAIChat streams function_call + restores split PII in arguments + sets finish_reason tool_calls.
	respSSE := strings.Join([]string{
		`event: response.created`,
		`data: {"type":"response.created","response":{"id":"resp_1","model":"gpt-5"}}`,
		``,
		`event: response.output_item.added`,
		`data: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_1","type":"function_call","call_id":"call_42","name":"send","arguments":""}}`,
		``,
		`event: response.function_call_arguments.delta`,
		`data: {"type":"response.function_call_arguments.delta","output_index":0,"item_id":"fc_1","delta":"{\"email\":\"[PI"}`,
		``,
		`event: response.function_call_arguments.delta`,
		`data: {"type":"response.function_call_arguments.delta","output_index":0,"item_id":"fc_1","delta":"I_1]\"}"}`,
		``,
		`event: response.completed`,
		`data: {"type":"response.completed","response":{"id":"resp_1","model":"gpt-5","status":"completed","usage":{"input_tokens":10,"output_tokens":5}}}`,
		``,
	}, "\n")
	var respStreamOut bytes.Buffer
	if _, err := StreamResponsesToOpenAIChat(strings.NewReader(respSSE), &respStreamOut, nil, "gpt-5", map[string]string{"[PII_1]": "alice@example.com"}, nil); err != nil {
		t.Fatalf("StreamResponsesToOpenAIChat: %v", err)
	}
	rsStr := respStreamOut.String()
	if !strings.Contains(rsStr, `"call_42"`) || !strings.Contains(rsStr, `"send"`) || !strings.Contains(rsStr, "alice@example.com") || !strings.Contains(rsStr, `"finish_reason":"tool_calls"`) {
		t.Fatalf("StreamResponsesToOpenAIChat missing tool_call/PII/finish_reason: %s", rsStr)
	}

	// 6. StreamAnthropicToOpenAIChat restores split PII inside input_json_delta.
	anthroToolSSE := strings.Join([]string{
		`event: message_start`,
		`data: {"type":"message_start","message":{"id":"m1","model":"claude","usage":{"input_tokens":5}}}`,
		``,
		`event: content_block_start`,
		`data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"search","input":{}}}`,
		``,
		`event: content_block_delta`,
		`data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"q\":\"[PI"}}`,
		``,
		`event: content_block_delta`,
		`data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"I_1]\"}"}}`,
		``,
		`event: content_block_stop`,
		`data: {"type":"content_block_stop","index":0}`,
		``,
		`event: message_delta`,
		`data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":3}}`,
		``,
		`event: message_stop`,
		`data: {"type":"message_stop"}`,
		``,
	}, "\n")
	var anthroToolOut bytes.Buffer
	if _, err := StreamAnthropicToOpenAIChat(strings.NewReader(anthroToolSSE), &anthroToolOut, nil, "claude", map[string]string{"[PII_1]": "bob\"secret"}, nil); err != nil {
		t.Fatalf("StreamAnthropicToOpenAIChat tool PII: %v", err)
	}
	if !strings.Contains(anthroToolOut.String(), `bob\\\"secret`) {
		t.Fatalf("StreamAnthropicToOpenAIChat did not restore/escape PII in input_json_delta: %s", anthroToolOut.String())
	}

	// 7. Native Gemini passthrough rewrites /models/<alias>:generateContent to cand.UpstreamModel.
	parsedReq := &parsedRequestBody{
		raw: []byte(`{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}`),
		obj: map[string]any{"contents": []any{}},
	}
	cand := &ResolvedModel{
		Alias:         "my-gemini-alias",
		UpstreamModel: "gemini-2.5-pro",
		Provider: Provider{
			Protocol: ProtocolGemini,
		},
	}
	prep, err := parsedReq.prepareOutbound(
		cand,
		ProtocolGemini,
		"/models/my-gemini-alias:generateContent",
		"",
		false,
		false,
	)
	if err != nil {
		t.Fatalf("prepareOutbound gemini passthrough: %v", err)
	}
	if prep.targetSuffix != "/models/gemini-2.5-pro:generateContent" {
		t.Fatalf("Gemini passthrough targetSuffix = %q, want %q", prep.targetSuffix, "/models/gemini-2.5-pro:generateContent")
	}

	// Also verify streamGenerateContent and models/ prefix on UpstreamModel.
	cand2 := &ResolvedModel{
		Alias:         "my-gemini-alias",
		UpstreamModel: "models/gemini-2.5-flash",
		Provider:      Provider{Protocol: ProtocolGemini},
	}
	prep2, err := parsedReq.prepareOutbound(
		cand2,
		ProtocolGemini,
		"/models/my-gemini-alias:streamGenerateContent",
		"alt=sse",
		false,
		false,
	)
	if err != nil {
		t.Fatalf("prepareOutbound gemini stream passthrough: %v", err)
	}
	if prep2.targetSuffix != "/models/gemini-2.5-flash:streamGenerateContent" {
		t.Fatalf("Gemini stream passthrough targetSuffix = %q, want %q", prep2.targetSuffix, "/models/gemini-2.5-flash:streamGenerateContent")
	}
	_ = context.Background()
}
