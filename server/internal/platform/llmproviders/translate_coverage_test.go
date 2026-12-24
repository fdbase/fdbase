package llmproviders

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
)

type failingWriter struct {
	failAfter int
	written   int
}

func (f *failingWriter) Write(p []byte) (int, error) {
	if f.written >= f.failAfter {
		return 0, errors.New("injected write error")
	}
	f.written++
	return len(p), nil
}

func TestStreamingPIIRestorer_ChunksAndFlush(t *testing.T) {
	// Empty map (or empty-key-only map) returns nil restorer; 1-byte placeholder keys restore cleanly.
	if r := NewStreamingPIIRestorer(nil); r != nil {
		t.Fatalf("expected nil for nil map")
	}
	if r := NewStreamingPIIRestorer(map[string]string{"": "y"}); r != nil {
		t.Fatalf("expected nil for empty-key-only map")
	}
	if r := NewStreamingPIIRestorer(map[string]string{"x": "y"}); r == nil || r.WriteString("axb") != "ayb" {
		t.Fatalf("expected 1-byte placeholder key to restore cleanly")
	}

	var nilRestorer *StreamingPIIRestorer
	if got := nilRestorer.WriteString("hello"); got != "hello" {
		t.Fatalf("nil WriteString = %q", got)
	}
	if got := string(nilRestorer.Write([]byte("abc"))); got != "abc" {
		t.Fatalf("nil Write = %q", got)
	}
	if got := nilRestorer.FlushString(); got != "" {
		t.Fatalf("nil FlushString = %q", got)
	}
	if got := nilRestorer.Flush(); got != nil {
		t.Fatalf("nil Flush = %v", got)
	}

	r := NewStreamingPIIRestorer(map[string]string{
		"[PII_PHONE_1]": "13800138000",
	})
	if got := r.Write(nil); got != nil {
		t.Fatalf("empty Write should return nil, got %q", got)
	}

	// Split placeholder across 3 chunks
	var out strings.Builder
	out.Write(r.Write([]byte("call [PII_")))
	out.Write(r.Write([]byte("PHO")))
	out.Write(r.Write([]byte("NE_1] ok")))
	out.Write(r.Flush())
	if out.String() != "call 13800138000 ok" {
		t.Fatalf("unexpected restored output: %q", out.String())
	}

	// Partial prefix that never completes should flush literally
	r2 := NewStreamingPIIRestorer(map[string]string{
		"[PII_EMAIL_1]": "a@b.com",
	})
	p1 := r2.WriteString("hi [PII_")
	if p1 != "hi " {
		t.Fatalf("expected buffered prefix, got %q", p1)
	}
	p2 := r2.FlushString()
	if p2 != "[PII_" {
		t.Fatalf("expected literal flush, got %q", p2)
	}
	if r2.Flush() != nil {
		t.Fatalf("second flush should return nil")
	}
}

func TestTranslateOpenAIChatToAnthropic_FullFeatures(t *testing.T) {
	// Invalid JSON
	if _, _, err := TranslateOpenAIChatToAnthropic([]byte(`{bad`), "claude"); err == nil {
		t.Fatalf("expected error on invalid JSON")
	}

	reqBody := `{
		"model": "gpt-fallback",
		"stream": true,
		"max_completion_tokens": 2048,
		"temperature": 0.4,
		"top_p": 0.9,
		"stop": ["END", "STOP"],
		"messages": [
			"ignored-non-object",
			{"role": "system", "content": "You are helpful."},
			{"role": "developer", "content": [{"type":"text","text":"Be concise."}]},
			{"role": "user", "content": [
				"ignored",
				{"type": "text", "text": "Look at these:"},
				{"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,AAAA"}},
				{"type": "image_url", "image_url": {"url": "data:,BBBB"}},
				{"type": "image_url", "image_url": {"url": "https://example.com/img.png"}}
			]},
			{"role": "user", "content": "Follow-up coalesced user message"},
			{"role": "assistant", "content": "Checking tool", "tool_calls": [
				"bad-tc",
				{"id": "tc_no_fn"},
				{"id": "call_1", "type": "function", "function": {"name": "search", "arguments": "{\"q\":\"go\"}"}}
			]},
			{"role": "assistant", "content": ""},
			{"role": "tool", "tool_call_id": "call_1", "content": "result-1"},
			{"role": "tool", "tool_call_id": "call_2", "content": [{"type":"text","text":"result-2"}]}
		],
		"tools": [
			"bad-tool",
			{"type": "function"},
			{"type": "function", "function": {"name": ""}},
			{"type": "function", "function": {"name": "search", "description": "web search"}}
		],
		"tool_choice": {"type": "function", "function": {"name": "search"}}
	}`

	encoded, stream, err := TranslateOpenAIChatToAnthropic([]byte(reqBody), "")
	if err != nil {
		t.Fatalf("TranslateOpenAIChatToAnthropic failed: %v", err)
	}
	if !stream {
		t.Fatalf("expected stream=true")
	}

	var out map[string]any
	if err := json.Unmarshal(encoded, &out); err != nil {
		t.Fatalf("unmarshal output: %v", err)
	}
	if out["model"] != "gpt-fallback" {
		t.Fatalf("model = %v", out["model"])
	}
	if out["system"] != "You are helpful.\n\nBe concise." {
		t.Fatalf("system = %q", out["system"])
	}
	if int(out["max_tokens"].(float64)) != 2048 {
		t.Fatalf("max_tokens = %v", out["max_tokens"])
	}
	if out["temperature"].(float64) != 0.4 || out["top_p"].(float64) != 0.9 {
		t.Fatalf("temp/top_p mismatch: %v / %v", out["temperature"], out["top_p"])
	}
	stops := out["stop_sequences"].([]any)
	if len(stops) != 2 || stops[0] != "END" || stops[1] != "STOP" {
		t.Fatalf("stop_sequences = %v", stops)
	}
	tools := out["tools"].([]any)
	if len(tools) != 1 {
		t.Fatalf("expected 1 valid tool, got %d", len(tools))
	}
	tool0 := tools[0].(map[string]any)
	if tool0["name"] != "search" || tool0["input_schema"] == nil {
		t.Fatalf("unexpected tool0: %+v", tool0)
	}
	tc := out["tool_choice"].(map[string]any)
	if tc["type"] != "tool" || tc["name"] != "search" {
		t.Fatalf("unexpected tool_choice: %+v", tc)
	}

	msgs := out["messages"].([]any)
	// Expected coalescing: user (multimodal+followup), assistant (text+tool_use + empty coalesced), user (2 tool_results coalesced)
	if len(msgs) != 3 {
		t.Fatalf("expected 3 coalesced messages, got %d: %s", len(msgs), string(encoded))
	}
	u0Blocks := msgs[0].(map[string]any)["content"].([]any)
	if len(u0Blocks) != 5 {
		t.Fatalf("expected 5 user blocks (text + 3 images + coalesced text), got %d: %+v", len(u0Blocks), u0Blocks)
	}
	// Verify default image/png on empty media type in data:,BBBB
	img2 := u0Blocks[2].(map[string]any)["source"].(map[string]any)
	if img2["media_type"] != "image/png" || img2["data"] != "BBBB" {
		t.Fatalf("unexpected data URI default media type: %+v", img2)
	}
	// Verify remote url image
	img3 := u0Blocks[3].(map[string]any)["source"].(map[string]any)
	if img3["type"] != "url" || img3["url"] != "https://example.com/img.png" {
		t.Fatalf("unexpected url image: %+v", img3)
	}

	// Verify string stop, max_tokens, and string tool_choice variants
	for _, tcCase := range []struct {
		in   string
		want string
	}{
		{"auto", "auto"},
		{"required", "any"},
		{"none", "none"},
	} {
		b, _, err := TranslateOpenAIChatToAnthropic([]byte(`{
			"messages": [{"role":"user","content":[]},{"role":"user","content":123}],
			"max_tokens": 512,
			"stop": "HALT",
			"tool_choice": "`+tcCase.in+`"
		}`), "claude-sonnet")
		if err != nil {
			t.Fatalf("case %s failed: %v", tcCase.in, err)
		}
		var m map[string]any
		_ = json.Unmarshal(b, &m)
		if m["model"] != "claude-sonnet" || int(m["max_tokens"].(float64)) != 512 {
			t.Fatalf("unexpected model/max_tokens: %+v", m)
		}
		gotTC := m["tool_choice"].(map[string]any)
		if gotTC["type"] != tcCase.want {
			t.Fatalf("tool_choice %s -> %+v, want %s", tcCase.in, gotTC, tcCase.want)
		}
		if seqs := m["stop_sequences"].([]any); len(seqs) != 1 || seqs[0] != "HALT" {
			t.Fatalf("unexpected stop_sequences: %+v", seqs)
		}
	}
	if convertOpenAIToolChoiceToAnthropic("unknown") != nil {
		t.Fatalf("unknown tool_choice should return nil")
	}
}

func TestTranslateAnthropicToOpenAIChat_FullFeatures(t *testing.T) {
	if _, _, err := TranslateAnthropicToOpenAIChat([]byte(`{bad`), "gpt-4o"); err == nil {
		t.Fatalf("expected invalid JSON error")
	}

	body := `{
		"model": "claude-3-7",
		"stream": true,
		"max_tokens": 1024,
		"temperature": 0.2,
		"top_p": 0.8,
		"stop_sequences": ["DONE"],
		"system": [{"type":"text","text":"Sys A"},{"type":"text","text":"Sys B"}],
		"messages": [
			"skip",
			{"role": "user", "content": "Hello"},
			{"role": "assistant", "content": [
				"skip-blk",
				{"type": "thinking", "thinking": "deep thought"},
				{"type": "text", "text": "calling tool"},
				{"type": "tool_use", "id": "tu_1", "name": "calc", "input": {"x": 1}},
				{"type": "tool_use", "id": "tu_2", "name": "noop", "input": null}
			]},
			{"role": "user", "content": [
				{"type": "tool_result", "tool_use_id": "tu_1", "content": "42"},
				{"type": "text", "text": "continue"}
			]}
		],
		"tools": [
			"skip-tool",
			{"name": ""},
			{"name": "calc", "description": "math", "input_schema": {"type": "object"}},
			{"name": "default_schema", "description": "no schema"}
		]
	}`

	encoded, stream, err := TranslateAnthropicToOpenAIChat([]byte(body), "")
	if err != nil {
		t.Fatalf("TranslateAnthropicToOpenAIChat failed: %v", err)
	}
	if !stream {
		t.Fatalf("expected stream=true")
	}
	var out map[string]any
	if err := json.Unmarshal(encoded, &out); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if out["model"] != "claude-3-7" {
		t.Fatalf("model = %v", out["model"])
	}
	if so := out["stream_options"].(map[string]any); so["include_usage"] != true {
		t.Fatalf("expected stream_options.include_usage=true, got %+v", so)
	}
	msgs := out["messages"].([]any)
	// system, user("Hello"), assistant(thinking+text+2 tool_calls), tool(tu_1), user("continue")
	if len(msgs) != 5 {
		t.Fatalf("expected 5 messages, got %d: %s", len(msgs), string(encoded))
	}
	if msgs[0].(map[string]any)["content"] != "Sys A\nSys B" {
		t.Fatalf("system msg = %+v", msgs[0])
	}
	asst := msgs[2].(map[string]any)
	if asst["reasoning_content"] != "deep thought" {
		t.Fatalf("reasoning_content = %v", asst["reasoning_content"])
	}
	tcs := asst["tool_calls"].([]any)
	if len(tcs) != 2 {
		t.Fatalf("expected 2 tool_calls, got %d", len(tcs))
	}
	if tcs[1].(map[string]any)["function"].(map[string]any)["arguments"] != "{}" {
		t.Fatalf("expected null input defaulted to {}, got %+v", tcs[1])
	}
	if msgs[3].(map[string]any)["role"] != "tool" || msgs[3].(map[string]any)["tool_call_id"] != "tu_1" {
		t.Fatalf("unexpected tool result msg: %+v", msgs[3])
	}
	if tools := out["tools"].([]any); len(tools) != 2 {
		t.Fatalf("expected 2 tools, got %d", len(tools))
	}
}

func TestTranslateAnthropicAndOpenAIResponses(t *testing.T) {
	// Invalid JSON checks
	if _, _, err := TranslateAnthropicResponseToOpenAIChat([]byte(`{bad`), "m"); err == nil {
		t.Fatalf("expected error on bad anthropic JSON")
	}
	if _, _, err := TranslateOpenAIChatResponseToAnthropic([]byte(`{bad`), "m"); err == nil {
		t.Fatalf("expected error on bad openai JSON")
	}

	// Anthropic response with thinking, text, tool_use (empty input), cache usage, empty id/model
	anthroResp := `{
		"stop_reason": "tool_use",
		"content": [
			{"type": "thinking", "thinking": "plan"},
			{"type": "text", "text": "calling"},
			{"type": "tool_use", "id": "tu_1", "name": "fn", "input": null}
		],
		"usage": {
			"input_tokens": 100,
			"cache_read_input_tokens": 40,
			"cache_creation_input_tokens": 10,
			"output_tokens": 25
		}
	}`
	oaiBytes, metrics, err := TranslateAnthropicResponseToOpenAIChat([]byte(anthroResp), "fallback-model")
	if err != nil {
		t.Fatalf("TranslateAnthropicResponseToOpenAIChat: %v", err)
	}
	if !metrics.Exact || metrics.CompletionTokens != 25 || metrics.CachedTokens != 40 || metrics.CacheWrite5mTokens != 10 {
		t.Fatalf("unexpected metrics: %+v", metrics)
	}
	var oai map[string]any
	_ = json.Unmarshal(oaiBytes, &oai)
	if oai["model"] != "fallback-model" || !strings.HasPrefix(oai["id"].(string), "chatcmpl-") {
		t.Fatalf("unexpected id/model: %v / %v", oai["id"], oai["model"])
	}
	ch0 := oai["choices"].([]any)[0].(map[string]any)
	if ch0["finish_reason"] != "tool_calls" {
		t.Fatalf("finish_reason = %v", ch0["finish_reason"])
	}
	msg := ch0["message"].(map[string]any)
	if msg["reasoning_content"] != "plan" || msg["content"] != "calling" {
		t.Fatalf("unexpected message: %+v", msg)
	}
	if len(msg["tool_calls"].([]any)) != 1 {
		t.Fatalf("expected 1 tool call: %+v", msg)
	}

	// OpenAI response -> Anthropic with reasoning, text, tool_calls, empty id/model
	oaiInput := `{
		"choices": [{
			"finish_reason": "length",
			"message": {
				"reasoning_content": "step 1",
				"content": "answer",
				"tool_calls": [
					{"id": "call_1", "type": "function", "function": {"name": "lookup", "arguments": "{\"k\":\"v\"}"}}
				]
			}
		}],
		"usage": {
			"prompt_tokens": 80,
			"completion_tokens": 20,
			"prompt_tokens_details": {"cached_tokens": 30}
		}
	}`
	anthroBytes, metrics2, err := TranslateOpenAIChatResponseToAnthropic([]byte(oaiInput), "gpt-fallback")
	if err != nil {
		t.Fatalf("TranslateOpenAIChatResponseToAnthropic: %v", err)
	}
	if metrics2.PromptTokens != 80 || metrics2.CompletionTokens != 20 || metrics2.CachedTokens != 30 {
		t.Fatalf("unexpected metrics2: %+v", metrics2)
	}
	var anthro map[string]any
	_ = json.Unmarshal(anthroBytes, &anthro)
	if anthro["model"] != "gpt-fallback" || !strings.HasPrefix(anthro["id"].(string), "msg_") {
		t.Fatalf("unexpected anthro id/model: %v / %v", anthro["id"], anthro["model"])
	}
	if anthro["stop_reason"] != "max_tokens" {
		t.Fatalf("stop_reason = %v", anthro["stop_reason"])
	}
	blocks := anthro["content"].([]any)
	if len(blocks) != 3 {
		t.Fatalf("expected 3 blocks (thinking, text, tool_use), got %d: %+v", len(blocks), blocks)
	}
	usageMap := anthro["usage"].(map[string]any)
	if int(usageMap["input_tokens"].(float64)) != 50 || int(usageMap["cache_read_input_tokens"].(float64)) != 30 {
		t.Fatalf("unexpected usage: %+v", usageMap)
	}
}

func TestStreamOpenAIChatToAnthropic_TextToolsUsageAndPII(t *testing.T) {
	sse := strings.Join([]string{
		`data: {invalid-json}`,
		``,
		`data: {"id":"chatcmpl-99","model":"gpt-4o","choices":[{"index":0,"delta":{"content":"Hello [PII_1] "}}]}`,
		``,
		`data: {"id":"chatcmpl-99","model":"gpt-4o","choices":[{"index":0,"delta":{"content":"world"}}]}`,
		``,
		`data: {"id":"chatcmpl-99","model":"gpt-4o","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"","function":{"name":"get_weather","arguments":"{\"city\":"}}]}}]}`,
		``,
		`data: {"id":"chatcmpl-99","model":"gpt-4o","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"Tokyo\"}"}}]},"finish_reason":"tool_calls"}]}`,
		``,
		`data: {"id":"chatcmpl-99","model":"gpt-4o","choices":[],"usage":{"prompt_tokens":60,"completion_tokens":18,"prompt_tokens_details":{"cached_tokens":10}}}`,
		``,
		`data: [DONE]`,
		``,
	}, "\n")

	rec := httptest.NewRecorder()
	firstCalled := 0
	metrics, err := StreamOpenAIChatToAnthropic(
		strings.NewReader(sse),
		rec,
		rec,
		"fallback",
		map[string]string{"[PII_1]": "Alice"},
		func() { firstCalled++ },
	)
	if err != nil {
		t.Fatalf("StreamOpenAIChatToAnthropic error: %v", err)
	}
	if firstCalled != 1 {
		t.Fatalf("expected onFirstChunk called once, got %d", firstCalled)
	}
	if metrics.PromptTokens != 60 || metrics.CompletionTokens != 18 || metrics.CachedTokens != 10 {
		t.Fatalf("unexpected metrics: %+v", metrics)
	}
	got := rec.Body.String()
	for _, want := range []string{
		"event: message_start",
		`"id":"chatcmpl-99"`,
		`"model":"gpt-4o"`,
		"event: content_block_start",
		`"text":"Hello Alice "`,
		`"text":"world"`,
		`"type":"tool_use"`,
		`"id":"toolu_1"`,
		`"name":"get_weather"`,
		`"type":"input_json_delta"`,
		`\"Tokyo\"}`,
		"event: content_block_stop",
		"event: message_delta",
		`"stop_reason":"tool_use"`,
		"event: message_stop",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("missing %q in stream output:\n%s", want, got)
		}
	}

	// Empty stream still emits message_start/message_delta/message_stop cleanly
	var emptyOut bytes.Buffer
	_, err = StreamOpenAIChatToAnthropic(strings.NewReader(""), &emptyOut, nil, "m1", nil, nil)
	if err != nil {
		t.Fatalf("empty stream error: %v", err)
	}
	if !strings.Contains(emptyOut.String(), "event: message_start") || !strings.Contains(emptyOut.String(), "event: message_stop") {
		t.Fatalf("expected lifecycle events on empty stream: %s", emptyOut.String())
	}

	// Text-only stream closes open text block at end
	var textOnly bytes.Buffer
	_, err = StreamOpenAIChatToAnthropic(
		strings.NewReader("data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n"),
		&textOnly, nil, "m1", nil, nil,
	)
	if err != nil || !strings.Contains(textOnly.String(), "event: content_block_stop") {
		t.Fatalf("expected text block closed on EOF, err=%v out=%s", err, textOnly.String())
	}

	// Write failure propagates error
	_, err = StreamOpenAIChatToAnthropic(
		strings.NewReader("data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n"),
		&failingWriter{failAfter: 0}, nil, "m1", nil, nil,
	)
	if err == nil {
		t.Fatalf("expected write error to propagate")
	}
}

func TestStreamAnthropicToOpenAIChat_ThinkingToolsAndErrors(t *testing.T) {
	sse := strings.Join([]string{
		`event: message_start`,
		`data: {"type":"message_start","message":{"id":"msg_1","model":"claude-3-7","usage":{"input_tokens":50,"cache_read_input_tokens":10}}}`,
		``,
		`event: content_block_start`,
		`data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_1","name":"run","input":{"a":1}}}`,
		``,
		`event: content_block_delta`,
		`data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"pondering"}}`,
		``,
		`event: content_block_delta`,
		`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi [PII]"}}`,
		``,
		`event: content_block_delta`,
		`data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":",\"b\":2"}}`,
		``,
		`event: message_delta`,
		`data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":12}}`,
		``,
		`data: {bad}`,
		``,
	}, "\n")

	rec := httptest.NewRecorder()
	metrics, err := StreamAnthropicToOpenAIChat(
		strings.NewReader(sse), rec, rec, "fallback",
		map[string]string{"[PII]": "Bob"}, nil,
	)
	if err != nil {
		t.Fatalf("StreamAnthropicToOpenAIChat: %v", err)
	}
	if !metrics.Exact || metrics.PromptTokens != 50 || metrics.CompletionTokens != 12 {
		t.Fatalf("unexpected metrics: %+v", metrics)
	}
	got := rec.Body.String()
	for _, want := range []string{
		`"reasoning_content":"pondering"`,
		`"content":"hi Bob"`,
		`"name":"run"`,
		`"arguments":"{\"a\":1}"`,
		`"finish_reason":"tool_calls"`,
		`data: [DONE]`,
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("missing %q in output:\n%s", want, got)
		}
	}

	// Write failure propagates
	_, err = StreamAnthropicToOpenAIChat(strings.NewReader(sse), &failingWriter{failAfter: 0}, nil, "m", nil, nil)
	if err == nil {
		t.Fatalf("expected write error")
	}
}

func TestTranslateOpenAIChatAndResponses(t *testing.T) {
	if _, _, err := TranslateOpenAIChatToResponses([]byte(`{bad`), "gpt-5"); err == nil {
		t.Fatalf("expected invalid JSON error")
	}

	reqBody := `{
		"model": "gpt-5-fallback",
		"stream": true,
		"max_tokens": 500,
		"temperature": 0.7,
		"messages": [
			"skip",
			{"role": "system", "content": "Be brief."},
			{"role": "developer", "content": "Use JSON."},
			{"role": "user", "content": [{"type":"text","text":"Hi"}]},
			{"role": "assistant", "content": "Sure"},
			{"role": "tool", "tool_call_id": "call_9", "content": "done"}
		]
	}`
	encoded, stream, err := TranslateOpenAIChatToResponses([]byte(reqBody), "")
	if err != nil || !stream {
		t.Fatalf("TranslateOpenAIChatToResponses err=%v stream=%v", err, stream)
	}
	var out map[string]any
	_ = json.Unmarshal(encoded, &out)
	if out["model"] != "gpt-5-fallback" || out["instructions"] != "Be brief.\n\nUse JSON." {
		t.Fatalf("unexpected model/instructions: %+v", out)
	}
	if int(out["max_output_tokens"].(float64)) != 500 || out["temperature"].(float64) != 0.7 {
		t.Fatalf("unexpected max_output_tokens/temperature: %+v", out)
	}
	input := out["input"].([]any)
	if len(input) != 3 {
		t.Fatalf("expected 3 input items, got %d", len(input))
	}
	if input[2].(map[string]any)["type"] != "function_call_output" || input[2].(map[string]any)["call_id"] != "call_9" {
		t.Fatalf("unexpected tool input item: %+v", input[2])
	}

	// Also verify max_completion_tokens takes precedence
	b2, _, err := TranslateOpenAIChatToResponses([]byte(`{"max_completion_tokens":999,"messages":[]}`), "gpt-5.4")
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	var out2 map[string]any
	_ = json.Unmarshal(b2, &out2)
	if out2["model"] != "gpt-5.4" || int(out2["max_output_tokens"].(float64)) != 999 {
		t.Fatalf("unexpected out2: %+v", out2)
	}

	// Response -> OpenAI Chat (invalid JSON, output_text, nested output content fallback)
	if _, _, err := TranslateResponsesResponseToOpenAIChat([]byte(`{bad`), "m"); err == nil {
		t.Fatalf("expected invalid JSON error")
	}

	respJSON := `{
		"id": "resp_1",
		"output": [
			{"type": "message", "content": [{"type": "output_text", "text": "Part A "}, {"type": "output_text", "text": "Part B"}]}
		],
		"usage": {
			"input_tokens": 110,
			"output_tokens": 35,
			"input_tokens_details": {"cached_tokens": 25},
			"output_tokens_details": {"reasoning_tokens": 10}
		}
	}`
	oaiBytes, metrics, err := TranslateResponsesResponseToOpenAIChat([]byte(respJSON), "gpt-5.4")
	if err != nil {
		t.Fatalf("TranslateResponsesResponseToOpenAIChat: %v", err)
	}
	if !metrics.Exact || metrics.PromptTokens != 110 || metrics.CompletionTokens != 35 || metrics.CachedTokens != 25 || metrics.ReasoningTokens != 10 {
		t.Fatalf("unexpected metrics: %+v", metrics)
	}
	var oai map[string]any
	_ = json.Unmarshal(oaiBytes, &oai)
	if oai["model"] != "gpt-5.4" || oai["id"] != "resp_1" {
		t.Fatalf("unexpected model/id: %+v", oai)
	}
	content := oai["choices"].([]any)[0].(map[string]any)["message"].(map[string]any)["content"]
	if content != "Part A Part B" {
		t.Fatalf("content = %q", content)
	}
}

func TestTranslateOpenAIChatAndGemini(t *testing.T) {
	if _, _, err := TranslateOpenAIChatToGemini([]byte(`{bad`), "gemini-2.5-pro"); err == nil {
		t.Fatalf("expected invalid JSON error")
	}

	reqBody := `{
		"stream": true,
		"max_tokens": 1024,
		"temperature": 0.3,
		"top_p": 0.95,
		"messages": [
			"skip",
			{"role": "system", "content": "System 1"},
			{"role": "developer", "content": "System 2"},
			{"role": "user", "content": "Hello"},
			{"role": "assistant", "content": "Hi there"},
			{"role": "tool", "content": "tool out"}
		]
	}`
	encoded, stream, err := TranslateOpenAIChatToGemini([]byte(reqBody), "gemini-2.5-pro")
	if err != nil || !stream {
		t.Fatalf("TranslateOpenAIChatToGemini err=%v stream=%v", err, stream)
	}
	var out map[string]any
	_ = json.Unmarshal(encoded, &out)
	sysText := out["systemInstruction"].(map[string]any)["parts"].([]any)[0].(map[string]any)["text"]
	if sysText != "System 1\n\nSystem 2" {
		t.Fatalf("systemInstruction = %q", sysText)
	}
	contents := out["contents"].([]any)
	if len(contents) != 3 {
		t.Fatalf("expected 3 contents, got %d", len(contents))
	}
	if contents[1].(map[string]any)["role"] != "model" {
		t.Fatalf("expected assistant -> model, got %+v", contents[1])
	}
	genCfg := out["generationConfig"].(map[string]any)
	if int(genCfg["maxOutputTokens"].(float64)) != 1024 || genCfg["temperature"].(float64) != 0.3 || genCfg["topP"].(float64) != 0.95 {
		t.Fatalf("unexpected generationConfig: %+v", genCfg)
	}

	// max_completion_tokens branch
	b2, _, err := TranslateOpenAIChatToGemini([]byte(`{"max_completion_tokens":333,"messages":[]}`), "gemini")
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	var out2 map[string]any
	_ = json.Unmarshal(b2, &out2)
	if int(out2["generationConfig"].(map[string]any)["maxOutputTokens"].(float64)) != 333 {
		t.Fatalf("unexpected genCfg: %+v", out2)
	}

	// Gemini response -> OpenAI Chat
	if _, _, err := TranslateGeminiResponseToOpenAIChat([]byte(`{bad`), "gemini"); err == nil {
		t.Fatalf("expected invalid JSON error")
	}
	gemResp := `{
		"candidates": [{
			"finishReason": "MAX_TOKENS",
			"content": {
				"parts": [
					{"text": "let me think", "thought": true},
					{"text": "final answer", "thought": false}
				]
			}
		}],
		"usageMetadata": {
			"promptTokenCount": 70,
			"candidatesTokenCount": 25,
			"cachedContentTokenCount": 15,
			"thoughtsTokenCount": 8
		}
	}`
	oaiBytes, metrics, err := TranslateGeminiResponseToOpenAIChat([]byte(gemResp), "gemini-2.5-pro")
	if err != nil {
		t.Fatalf("TranslateGeminiResponseToOpenAIChat: %v", err)
	}
	if !metrics.Exact || metrics.PromptTokens != 70 || metrics.CompletionTokens != 25 || metrics.CachedTokens != 15 || metrics.ReasoningTokens != 8 {
		t.Fatalf("unexpected metrics: %+v", metrics)
	}
	var oai map[string]any
	_ = json.Unmarshal(oaiBytes, &oai)
	ch0 := oai["choices"].([]any)[0].(map[string]any)
	if ch0["finish_reason"] != "length" {
		t.Fatalf("finish_reason = %v", ch0["finish_reason"])
	}
	msg := ch0["message"].(map[string]any)
	if msg["reasoning_content"] != "let me think" || msg["content"] != "final answer" {
		t.Fatalf("unexpected msg: %+v", msg)
	}
}

func TestStreamResponsesAndGemini_ErrorAndEdgeBranches(t *testing.T) {
	// Responses stream error via top-level error object
	errSSE1 := "event: error\ndata: {\"error\":{\"message\":\"rate limit hit\"}}\n\n"
	if _, err := StreamResponsesToOpenAIChat(strings.NewReader(errSSE1), &bytes.Buffer{}, nil, "m", nil, nil); err == nil || !strings.Contains(err.Error(), "rate limit hit") {
		t.Fatalf("expected rate limit hit error, got %v", err)
	}
	// Responses stream error via response.failed nested response.error
	errSSE2 := "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"message\":\"backend crash\"}}}\n\n"
	if _, err := StreamResponsesToOpenAIChat(strings.NewReader(errSSE2), &bytes.Buffer{}, nil, "m", nil, nil); err == nil || !strings.Contains(err.Error(), "backend crash") {
		t.Fatalf("expected backend crash error, got %v", err)
	}
	// Responses stream incomplete + EOF without completed event
	incSSE := "data: {bad}\n\ndata: {\"type\":\"response.incomplete\",\"response\":{\"id\":\"r2\",\"model\":\"gpt-5\",\"status\":\"incomplete\"}}\n\n"
	rec := httptest.NewRecorder()
	if _, err := StreamResponsesToOpenAIChat(strings.NewReader(incSSE), rec, rec, "m", nil, nil); err != nil {
		t.Fatalf("unexpected error on response.incomplete: %v", err)
	}
	if !strings.Contains(rec.Body.String(), `"finish_reason":"length"`) {
		t.Fatalf("expected length finish_reason: %s", rec.Body.String())
	}
	// Responses stream EOF without completed event still emits finish + [DONE]
	var eofOut bytes.Buffer
	if _, err := StreamResponsesToOpenAIChat(strings.NewReader("data: {\"type\":\"response.output_text.delta\",\"delta\":\"abc\"}\n\n"), &eofOut, nil, "m", nil, nil); err != nil {
		t.Fatalf("unexpected EOF err: %v", err)
	}
	if !strings.Contains(eofOut.String(), "data: [DONE]") {
		t.Fatalf("expected [DONE] on EOF: %s", eofOut.String())
	}

	// Gemini stream error chunk + STOP finishReason + flusher
	gemErrSSE := "data: {\"error\":{\"message\":\"quota exhausted\"}}\n\n"
	if _, err := StreamGeminiToOpenAIChat(strings.NewReader(gemErrSSE), &bytes.Buffer{}, nil, "g", nil, nil); err == nil || !strings.Contains(err.Error(), "quota exhausted") {
		t.Fatalf("expected quota exhausted error, got %v", err)
	}
	gemStopSSE := "data: {bad}\n\ndata: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"\"},{\"text\":\"ok\"}]},\"finishReason\":\"STOP\"}]}\n\n"
	rec2 := httptest.NewRecorder()
	firstCalled := false
	if _, err := StreamGeminiToOpenAIChat(strings.NewReader(gemStopSSE), rec2, rec2, "g", nil, func() { firstCalled = true }); err != nil {
		t.Fatalf("unexpected gemini stream err: %v", err)
	}
	if !firstCalled || !strings.Contains(rec2.Body.String(), `"finish_reason":"stop"`) {
		t.Fatalf("unexpected gemini output: first=%v body=%s", firstCalled, rec2.Body.String())
	}
}

func TestTranslateHelpers(t *testing.T) {
	if got := normalizeAnthropicBlocks(""); got != nil {
		t.Fatalf("expected nil for empty string, got %v", got)
	}
	if got := normalizeAnthropicBlocks("hi"); len(got) != 1 || got[0]["text"] != "hi" {
		t.Fatalf("unexpected blocks for string: %v", got)
	}
	if got := normalizeAnthropicBlocks(123); got != nil {
		t.Fatalf("expected nil for int, got %v", got)
	}
	if got := extractPlainTextContent(42); got != "" {
		t.Fatalf("expected empty for non-string/slice, got %q", got)
	}
	if got := extractPlainTextContent([]any{"skip", map[string]any{"text": "a"}, map[string]any{"text": "b"}}); got != "a\nb" {
		t.Fatalf("extractPlainTextContent = %q", got)
	}
	if v := jsonIntField(map[string]any{"a": json.Number("12"), "b": 7, "c": "str"}, "a"); v != 12 {
		t.Fatalf("jsonIntField json.Number = %d", v)
	}
	if v := jsonIntField(map[string]any{"b": 7}, "b"); v != 7 {
		t.Fatalf("jsonIntField int = %d", v)
	}
	if v := jsonIntField(map[string]any{"c": "str"}, "c"); v != 0 {
		t.Fatalf("jsonIntField str = %d", v)
	}
	if w5, w1 := SplitAnthropicCacheWrite(100, true, 30, 70); w5 != 30 || w1 != 70 {
		t.Fatalf("splitAnthropicCacheWrite detailed = %d,%d", w5, w1)
	}
	if w5, w1 := SplitAnthropicCacheWrite(100, false, 0, 0); w5 != 100 || w1 != 0 {
		t.Fatalf("splitAnthropicCacheWrite total = %d,%d", w5, w1)
	}
	if w5, w1 := SplitAnthropicCacheWrite(0, false, 0, 0); w5 != 0 || w1 != 0 {
		t.Fatalf("splitAnthropicCacheWrite zero = %d,%d", w5, w1)
	}

	stopCases := map[string]string{
		"end_turn":      "stop",
		"stop_sequence": "stop",
		"tool_use":      "tool_calls",
		"max_tokens":    "length",
		"":              "stop",
		"refusal":       "refusal",
	}
	for in, want := range stopCases {
		if got := mapAnthropicStopReason(in); got != want {
			t.Fatalf("mapAnthropicStopReason(%q) = %q, want %q", in, got, want)
		}
	}
	oaiCases := map[string]string{
		"tool_calls": "tool_use",
		"length":     "max_tokens",
		"stop":       "end_turn",
	}
	for in, want := range oaiCases {
		if got := mapOpenAIFinishReasonToAnthropic(in); got != want {
			t.Fatalf("mapOpenAIFinishReasonToAnthropic(%q) = %q, want %q", in, got, want)
		}
	}
}
