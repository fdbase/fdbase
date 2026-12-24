package llmproviders

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestTranslateFastPathExtractorsAndFinishReasons(t *testing.T) {
	// 1. appendJSONBytes: every escape branch + UTF-8 + \u2028/\u2029 + invalid UTF-8.
	raw := []byte("hi \"q\" \\ \n\r\t<>&\x01中文\u2028\u2029\xffend")
	encoded := appendJSONBytes(nil, raw)
	var decoded string
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatalf("appendJSONBytes invalid JSON: %v (%s)", err, encoded)
	}
	if !strings.Contains(string(encoded), `\u0001`) || !strings.Contains(string(encoded), `\u2028`) || !strings.Contains(string(encoded), `\u2029`) || !strings.Contains(string(encoded), `\ufffd`) {
		t.Fatalf("appendJSONBytes missing expected escapes: %s", encoded)
	}

	// 2. Fast-path extractor positive + negative (fallback) coverage.
	if id, mod, txt, ok := extractOpenAIChatTextDeltaFast([]byte(`{"id":"c1","model":"m1","object":"chat.completion.chunk","created":1,"usage":null,"choices":[{"index":0,"logprobs":null,"finish_reason":null,"delta":{"role":"assistant","content":"hi"}}]}`)); !ok || string(id) != "c1" || string(mod) != "m1" || string(txt) != "hi" {
		t.Fatalf("extractOpenAIChatTextDeltaFast valid failed: %q %q %q %v", id, mod, txt, ok)
	}
	for _, bad := range []string{
		``, `{`, `{"choices":[]}`, `{"id":"c","usage":{"prompt_tokens":1},"choices":[{"delta":{"content":"x"}}]}`,
		`{"choices":[{"finish_reason":"stop","delta":{"content":"x"}}]}`,
		`{"choices":[{"delta":{"content":"a","content":"b"}}]}`,
		`{"choices":[{"delta":{"content":"a\nb"}}]}`,
		`{"choices":[{"delta":{"tool_calls":[]}}]}`,
		`{"unknown":1,"choices":[{"delta":{"content":"x"}}]}`,
		`{"choices":[{"delta":{"content":"x"}},{"delta":{"content":"y"}}]}`,
	} {
		if _, _, _, ok := extractOpenAIChatTextDeltaFast([]byte(bad)); ok {
			t.Fatalf("expected extractOpenAIChatTextDeltaFast(%s) to reject", bad)
		}
	}

	if txt, ok := extractResponsesTextDeltaFast([]byte(`{"type":"response.output_text.delta","item_id":"i1","output_index":0,"content_index":0,"sequence_number":1,"delta":"ok"}`)); !ok || string(txt) != "ok" {
		t.Fatalf("extractResponsesTextDeltaFast valid failed: %q %v", txt, ok)
	}
	for _, bad := range []string{
		``, `{`, `{"type":"response.completed","delta":"x"}`,
		`{"type":"response.output_text.delta","delta":"a","delta":"b"}`,
		`{"type":"response.output_text.delta","delta":"a\nb"}`,
		`{"type":"response.output_text.delta","delta":"a","extra":1}`,
	} {
		if _, ok := extractResponsesTextDeltaFast([]byte(bad)); ok {
			t.Fatalf("expected extractResponsesTextDeltaFast(%s) to reject", bad)
		}
	}

	if txt, ok := extractGeminiTextDeltaFast([]byte(`{"modelVersion":"gemini-2.5","candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"hi"}]}}]}`)); !ok || string(txt) != "hi" {
		t.Fatalf("extractGeminiTextDeltaFast valid failed: %q %v", txt, ok)
	}
	for _, bad := range []string{
		``, `{`, `{"candidates":[]}`,
		`{"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"x"}]}}]}`,
		`{"candidates":[{"content":{"parts":[{"text":"x","thought":true}]}}]}`,
		`{"candidates":[{"content":{"parts":[{"text":"x"},{"text":"y"}]}}]}`,
		`{"candidates":[{"content":{"parts":[{"text":"x"}]}}],"usageMetadata":{"promptTokenCount":1}}`,
	} {
		if _, ok := extractGeminiTextDeltaFast([]byte(bad)); ok {
			t.Fatalf("expected extractGeminiTextDeltaFast(%s) to reject", bad)
		}
	}

	// 3. mapGeminiFinishReason mapping table.
	for in, want := range map[string]string{
		"MAX_TOKENS": "length",
		"SAFETY":     "content_filter",
		"RECITATION": "content_filter",
		"STOP":       "stop",
		"OTHER":      "stop",
	} {
		if got := mapGeminiFinishReason(in); got != want {
			t.Fatalf("mapGeminiFinishReason(%q) = %q, want %q", in, got, want)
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
