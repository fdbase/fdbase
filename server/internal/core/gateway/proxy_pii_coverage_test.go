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
	"time"
)

func TestProxyPII_RestoreRedactedJSON_AndFastPaths(t *testing.T) {
	restoreMap := map[string]string{
		"[REDACTED_EMAIL_1]":   "alice@example.com",
		"[REDACTED_PHONE_1]":   "13800138000",
		"[REDACTED_API_KEY_1]": "sk-\"q\"\\line\n\t\r",
	}

	// 1. Empty / whitespace / nil map / clean JSON -> returns original slice untouched.
	if got := restoreRedactedJSON(nil, restoreMap); got != nil {
		t.Fatalf("expected nil, got %q", got)
	}
	ws := []byte("   \n\t ")
	if got := restoreRedactedJSON(ws, restoreMap); string(got) != string(ws) {
		t.Fatalf("whitespace altered: %q", got)
	}
	clean := []byte(`{"id":"1","choices":[{"message":{"content":"hello world [not_a_key]"}}],"n":42,"ok":true,"nil":null}`)
	if got := restoreRedactedJSON(clean, restoreMap); !bytes.Equal(got, clean) {
		t.Fatalf("clean JSON altered: %s", got)
	}
	if got := restoreRedactedJSON(clean, map[string]string{"": "ignored"}); !bytes.Equal(got, clean) {
		t.Fatalf("empty-key map altered clean JSON: %s", got)
	}

	// 2. Unicode-escaped placeholder (\u005b == '[') MUST bypass fast-path and restore accurately!
	uniJSON := []byte(`{"msg":"\u005bREDACTED_EMAIL_1]"}`)
	uniRestored := restoreRedactedJSON(uniJSON, restoreMap)
	var uniObj map[string]string
	if err := json.Unmarshal(uniRestored, &uniObj); err != nil || uniObj["msg"] != "alice@example.com" {
		t.Fatalf("unicode escape restore failed: %s (err=%v)", uniRestored, err)
	}

	// 3. Key containing JSON-escapable chars ('"', '\\', '/') with backslash in JSON.
	specialMap := map[string]string{`k"1/a`: `val"1`}
	specialJSON := []byte(`{"v":"prefix k\"1\/a suffix"}`)
	specialOut := restoreRedactedJSON(specialJSON, specialMap)
	var specialObj map[string]string
	if err := json.Unmarshal(specialOut, &specialObj); err != nil || specialObj["v"] != `prefix val"1 suffix` {
		t.Fatalf("special-key restore failed: %s (err=%v)", specialOut, err)
	}

	// 4. Nested stringified JSON (object & array) + secret containing quotes/backslashes/newlines.
	nested := []byte(`{"tool_calls":[{"function":{"arguments":"{\"secret\":\"[REDACTED_API_KEY_1]\",\"arr\":[\"[REDACTED_EMAIL_1]\"]}"}}],"other":"{\"clean\":true}"}`)
	nestedOut := restoreRedactedJSON(nested, restoreMap)
	var parsed map[string]any
	if err := json.Unmarshal(nestedOut, &parsed); err != nil {
		t.Fatalf("nested restored JSON invalid: %v (%s)", err, nestedOut)
	}
	tc := parsed["tool_calls"].([]any)[0].(map[string]any)["function"].(map[string]any)["arguments"].(string)
	var inner map[string]any
	if err := json.Unmarshal([]byte(tc), &inner); err != nil {
		t.Fatalf("inner stringified JSON invalid: %v (%s)", err, tc)
	}
	if inner["secret"] != restoreMap["[REDACTED_API_KEY_1]"] {
		t.Fatalf("inner secret mismatch: %q", inner["secret"])
	}
	if inner["arr"].([]any)[0] != "alice@example.com" {
		t.Fatalf("inner array mismatch: %v", inner["arr"])
	}

	// 5. Non-JSON raw payloads (clean & dirty).
	nonJSONClean := []byte("plain text without json")
	if got := restoreRedactedJSON(nonJSONClean, restoreMap); string(got) != string(nonJSONClean) {
		t.Fatalf("clean non-JSON altered: %q", got)
	}
	nonJSONDirty := []byte("plain text [REDACTED_EMAIL_1]!")
	if got := restoreRedactedJSON(nonJSONDirty, restoreMap); string(got) != "plain text alice@example.com!" {
		t.Fatalf("dirty non-JSON restore = %q", got)
	}

	// 6. Disjoint first bytes in piiRestorePlan & single-key plan.
	disjointMap := map[string]string{"ALPHA_1": "Alice", "BETA_2": "Bob"}
	disjointJSON := []byte(`{"a":"hi ALPHA_1","b":"no match","c":"and BETA_2"}`)
	disjointOut := restoreRedactedJSON(disjointJSON, disjointMap)
	if !strings.Contains(string(disjointOut), "hi Alice") || !strings.Contains(string(disjointOut), "and Bob") {
		t.Fatalf("disjoint restore failed: %s", disjointOut)
	}
	singleOut := restoreRedactedJSON([]byte(`{"a":"[K]","b":"clean"}`), map[string]string{"[K]": "VAL"})
	if !strings.Contains(string(singleOut), `"a":"VAL"`) {
		t.Fatalf("single-key restore failed: %s", singleOut)
	}

	// 7. restoreJSONValue direct helper & jsonStringInterior edge cases (HTML chars preserved, \u2028/\u2029, invalid UTF-8).
	if v, changed := restoreJSONValue("x", map[string]string{"": "v"}); changed || v != "x" {
		t.Fatalf("empty plan should not change: %v %v", v, changed)
	}
	if got := jsonStringInterior("plain@example.com"); got != "plain@example.com" {
		t.Fatalf("plain interior = %q", got)
	}
	if got := jsonStringInterior("a<b>&\"c\"\nd\u2028\u2029"); !strings.Contains(got, "a<b>&") || !strings.Contains(got, `\"c\"\nd`) {
		t.Fatalf("escaped interior = %q", got)
	}
	if got := jsonEscapedRestoreMap(map[string]string{"": "skip", "[K]": "a\"b"}); len(got) != 1 || got["[K]"] != `a\"b` {
		t.Fatalf("jsonEscapedRestoreMap = %+v", got)
	}
	if !bytesContainsString([]byte("abc"), "") || !bytesContainsString([]byte("x"), "x") || bytesContainsString([]byte("ab"), "abc") {
		t.Fatal("bytesContainsString edge failed")
	}
}

func TestSSEPassthroughPIIRestorer_AllProtocolsAndEdgeCases(t *testing.T) {
	restoreMap := map[string]string{
		"[REDACTED_EMAIL_1]": "alice@example.com",
		"[REDACTED_KEY_1]":   "sk-\"quote\"\\slash\nend",
	}

	// Nil / empty map / empty-key-only map.
	var nilRestorer *ssePassthroughPIIRestorer
	if got := nilRestorer.Write([]byte("x")); string(got) != "x" {
		t.Fatalf("nil Write = %q", got)
	}
	if got := nilRestorer.Flush(); got != nil {
		t.Fatalf("nil Flush = %q", got)
	}
	if r := newSSEPassthroughPIIRestorer(ProtocolOpenAI, nil); r != nil {
		t.Fatal("expected nil for empty map")
	}
	if r := newSSEPassthroughPIIRestorer(ProtocolOpenAI, map[string]string{"": "x"}); r != nil {
		t.Fatal("expected nil for empty-key-only map")
	}

	t.Run("OpenAI text reasoning tool_calls CRLF partial-line finish_reason and DONE flush", func(t *testing.T) {
		r := newSSEPassthroughPIIRestorer(ProtocolOpenAI, restoreMap)
		// Clean whole-chunk passthrough (including comment + blank data + CRLF).
		cleanChunk := []byte(": keepalive\r\ndata: \r\ndata: {\"id\":\"c1\",\"model\":\"gpt-4.1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"clean\"}}]}\r\n\r\n")
		if got := r.Write(cleanChunk); !bytes.Equal(got, cleanChunk) {
			t.Fatalf("expected zero-copy clean passthrough, got %q", got)
		}

		// Split across Write calls mid-line + split placeholders across content, reasoning_content, reasoning, tool_calls + false-positive "[Running".
		chunks := []string{
			"data: {\"id\":\"c1\",\"model\":\"gpt-4.1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"[Running] mail [REDACTED_EM",
			"AIL_1] tail [REDACTED_\",\"reasoning_content\":\"think [REDACTED_E\",\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"{\\\"k\\\":\\\"[REDACTED_K\"}}]}}]}\r\n\r\n",
			"data: {\"id\":\"c1\",\"model\":\"gpt-4.1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"KEY_1]\",\"reasoning\":\"MAIL_1]\",\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"EY_1]\\\"}\"}}]}}]}\n\n",
			// Hold trailing proper prefixes across finish_reason to force flushOpenAIChoice!
			"data: {\"id\":\"c1\",\"model\":\"gpt-4.1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"end [RED\",\"reasoning_content\":\"th [RED\",\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"[RED\"}}]}}]}\n\n",
			"data: {\"id\":\"c1\",\"model\":\"gpt-4.1\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
			// Non-JSON / no-choices fallback line + trailing incomplete line flushed at Flush().
			"data: {\"no_choices\":\"[REDACTED_EMAIL_1]\"}\n",
			"data: not-json-[REDACTED_EMAIL_1]\n",
			"data: [DONE]\n\n",
			"data: {\"id\":\"c2\",\"choices\":[{\"index\":1,\"delta\":{\"content\":\"[RED\"}}]}",
		}
		var out bytes.Buffer
		for _, c := range chunks {
			out.Write(r.Write([]byte(c)))
		}
		out.Write(r.Flush())
		full := out.String()
		if !strings.Contains(full, "alice@example.com") {
			t.Fatalf("missing restored email in OpenAI SSE: %s", full)
		}
		if !strings.Contains(full, `sk-\\\"quote\\\"\\\\slash\\nend`) {
			t.Fatalf("missing JSON-escaped restored key in OpenAI SSE: %s", full)
		}
		if !strings.Contains(full, `"content":"[RED"`) || !strings.Contains(full, `"reasoning_content":"[RED"`) {
			t.Fatalf("missing flushed OpenAI pending tails: %s", full)
		}
		if !strings.Contains(full, "not-json-alice@example.com") || !strings.Contains(full, `"no_choices":"alice@example.com"`) {
			t.Fatalf("missing OpenAI fallback restoration: %s", full)
		}
	})

	t.Run("Anthropic text thinking input_json block_stop message_stop default and pendingEvent", func(t *testing.T) {
		r := newSSEPassthroughPIIRestorer(ProtocolAnthropic, restoreMap)
		// Clean whole-chunk passthrough with event + data + blank line.
		clean := []byte("event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"hello\"}}\n\n")
		if got := r.Write(clean); !bytes.Equal(got, clean) {
			t.Fatalf("Anthropic clean passthrough mismatch: %q", got)
		}

		// Split event/data across Write calls + all 3 delta types + pending tails flushed on content_block_stop & message_stop + default event.
		stream := []string{
			"event: content_block_delta\n",
			"data: {\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"t [REDACTED_EM\"}}\n\n",
			"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"AIL_1] [RED\"}}\n\n",
			"event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
			"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"hi [REDACTED_EM\"}}\n\n",
			"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"AIL_1] [RED\"}}\n\n",
			"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":2,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"k\\\":\\\"[REDACTED_K\"}}\n\n",
			"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":2,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"EY_1]\\\"}\"}}\n\n",
			"event: message_start\ndata: {\"type\":\"message_start\",\"note\":\"[REDACTED_EMAIL_1]\"}\n\n",
			"data: not-json-[REDACTED_EMAIL_1]\n\n",
			"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
		}
		var out bytes.Buffer
		for _, s := range stream {
			out.Write(r.Write([]byte(s)))
		}
		out.Write(r.Flush())
		full := out.String()
		if !strings.Contains(full, `"thinking":"t "`) || !strings.Contains(full, `"thinking":"alice@example.com "`) || !strings.Contains(full, `"text":"hi "`) || !strings.Contains(full, `"text":"alice@example.com "`) {
			t.Fatalf("missing restored Anthropic text/thinking: %s", full)
		}
		if !strings.Contains(full, `sk-\\\"quote\\\"\\\\slash\\nend`) && !strings.Contains(full, `sk-\"quote\"\\slash\nend`) {
			t.Fatalf("missing restored Anthropic tool partial_json: %s", full)
		}
		if !strings.Contains(full, `"note":"alice@example.com"`) || !strings.Contains(full, "not-json-alice@example.com") {
			t.Fatalf("missing Anthropic default/fallback restore: %s", full)
		}
	})

	t.Run("Responses output_text reasoning function_call_arguments done completed and Flush", func(t *testing.T) {
		r := newSSEPassthroughPIIRestorer(ProtocolOpenAIResponses, restoreMap)
		stream := []string{
			"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"clean\"}\n\n",
			"event: response.output_text.delta\ndata: {\"delta\":\"out [REDACTED_EM\"}\n\n",
			"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"AIL_1] [RED\"}\n\n",
			"event: response.reasoning_text.delta\ndata: {\"type\":\"response.reasoning_text.delta\",\"delta\":\"r [REDACTED_EM\"}\n\n",
			"event: response.reasoning_summary_text.delta\ndata: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"AIL_1] [RED\"}\n\n",
			"event: response.function_call_arguments.delta\ndata: {\"type\":\"response.function_call_arguments.delta\",\"item_id\":\"fc_1\",\"delta\":\"{\\\"k\\\":\\\"[REDACTED_K\"}\n\n",
			"event: response.function_call_arguments.delta\ndata: {\"type\":\"response.function_call_arguments.delta\",\"item_id\":\"fc_1\",\"delta\":\"EY_1]\\\"}\"} \n\n",
			"event: response.function_call_arguments.delta\ndata: {\"type\":\"response.function_call_arguments.delta\",\"item_id\":\"fc_2\",\"delta\":\"[RED\"}\n\n",
			"event: response.output_text.done\ndata: {\"type\":\"response.output_text.done\",\"text\":\"done [REDACTED_EMAIL_1]\"}\n\n",
			"event: response.other\ndata: {\"type\":\"response.other\",\"note\":\"[REDACTED_EMAIL_1]\"}\n\n",
			"data: invalid-json-[REDACTED_EMAIL_1]\n\n",
			"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"[RED\"}\n\n",
		}
		var out bytes.Buffer
		for _, s := range stream {
			out.Write(r.Write([]byte(s)))
		}
		out.Write(r.Flush())
		full := out.String()
		if !strings.Contains(full, `"delta":"out "`) || !strings.Contains(full, `"delta":"alice@example.com "`) || !strings.Contains(full, "done alice@example.com") {
			t.Fatalf("missing Responses text restore: %s", full)
		}
		if !strings.Contains(full, `"item_id":"fc_2"`) || !strings.Contains(full, `"note":"alice@example.com"`) {
			t.Fatalf("missing Responses tool flush or default restore: %s", full)
		}
	})

	t.Run("Gemini text thought functionCall finishReason and Flush", func(t *testing.T) {
		r := newSSEPassthroughPIIRestorer(ProtocolGemini, restoreMap)
		stream := []string{
			"data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"clean\"}]}}]}\n\n",
			"data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"th [REDACTED_EM\",\"thought\":true},{\"text\":\"tx [REDACTED_EM\"}]}}]}\n\n",
			"data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"AIL_1] [RED\",\"thought\":true},{\"text\":\"AIL_1] [RED\"},{\"functionCall\":{\"name\":\"f\",\"args\":{\"e\":\"[REDACTED_EMAIL_1]\"}}}]}}]}\n\n",
			"data: {\"candidates\":[{\"finishReason\":\"STOP\",\"content\":{\"parts\":[{\"text\":\" ok\"}]}}]}\n\n",
			"data: {\"no_candidates\":\"[REDACTED_EMAIL_1]\"}\n\n",
			"data: invalid-gem-[REDACTED_EMAIL_1]\n\n",
			"data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"[RED\"}]}}]}\n\n",
		}
		var out bytes.Buffer
		for _, s := range stream {
			out.Write(r.Write([]byte(s)))
		}
		out.Write(r.Flush())
		full := out.String()
		if !strings.Contains(full, `"text":"th "`) || !strings.Contains(full, `"text":"tx "`) || !strings.Contains(full, `"text":"alice@example.com "`) {
			t.Fatalf("missing Gemini text/thought restore: %s", full)
		}
		if !strings.Contains(full, `"e":"alice@example.com"`) || !strings.Contains(full, "invalid-gem-alice@example.com") {
			t.Fatalf("missing Gemini functionCall/fallback restore: %s", full)
		}
	})

	t.Run("Unknown protocol and all fastFilterModes", func(t *testing.T) {
		// Unknown protocol falls back to restoreRedactedJSON.
		rUnk := newSSEPassthroughPIIRestorer("custom_proto", restoreMap)
		if got := string(rUnk.Write([]byte("data: {\"x\":\"[REDACTED_EMAIL_1]\"}\n\n"))); !strings.Contains(got, "alice@example.com") {
			t.Fatalf("unknown proto restore = %q", got)
		}

		// sseFastSingleByte: common prefix len 1 (same first byte '[').
		rSingle := newSSEPassthroughPIIRestorer(ProtocolOpenAI, map[string]string{"[A]": "1", "[B]": "2"})
		if rSingle.fastMode != sseFastSingleByte {
			t.Fatalf("expected sseFastSingleByte, got %d", rSingle.fastMode)
		}
		if got := string(rSingle.Write([]byte("data: {\"id\":\"1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"[A] [B]\"}}]}\n\n"))); !strings.Contains(got, "1 2") {
			t.Fatalf("singleByte restore = %q", got)
		}

		// sseFastKeyScan: disjoint first bytes, len >= 2.
		rScan := newSSEPassthroughPIIRestorer(ProtocolOpenAI, map[string]string{"ALPHA_1": "Alice", "BETA_2": "Bob"})
		if rScan.fastMode != sseFastKeyScan {
			t.Fatalf("expected sseFastKeyScan, got %d", rScan.fastMode)
		}
		clean := []byte("data: {\"id\":\"1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hello\"}}]}\n\n")
		if got := rScan.Write(clean); !bytes.Equal(got, clean) {
			t.Fatalf("keyScan clean passthrough failed: %q", got)
		}
		if got := string(rScan.Write([]byte("data: {\"id\":\"1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ALPHA_1 BETA_2\"}}]}\n\n"))); !strings.Contains(got, "Alice Bob") {
			t.Fatalf("keyScan restore = %q", got)
		}
		// Trigger p0" and p0\ branches in keyScan.
		if !rScan.frameMayContainOrPrefix([]byte(`{"delta":{"content":"A"}}`)) {
			t.Fatal("expected A\" to trigger keyScan")
		}
		if !rScan.frameMayContainOrPrefix([]byte(`{"delta":{"content":"A\n"}}`)) {
			t.Fatal("expected A\\ to trigger keyScan")
		}

		// sseFastNone: key with special JSON char '"'.
		rNone := newSSEPassthroughPIIRestorer(ProtocolOpenAI, map[string]string{`K"1`: "V1"})
		if rNone.fastMode != sseFastNone {
			t.Fatalf("expected sseFastNone, got %d", rNone.fastMode)
		}
		if got := string(rNone.Write([]byte("data: {\"id\":\"1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"K\\\"1\"}}]}\n\n"))); !strings.Contains(got, "V1") {
			t.Fatalf("fastNone restore = %q", got)
		}
	})
}

func TestTranslateFastPaths_AndStreamEdgeCases(t *testing.T) {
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

	// 3. StreamResponsesToOpenAIChat comprehensive branches: tool calls + reasoning + split PII + incomplete + error.
	restoreMap := map[string]string{"[REDACTED_EMAIL_1]": "alice@example.com"}
	respSSE := strings.Join([]string{
		"event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.4\"}}\n",
		"event: response.reasoning_text.delta\ndata: {\"type\":\"response.reasoning_text.delta\",\"delta\":\"think [REDACTED_EM\"}\n",
		"event: response.reasoning_summary_text.delta\ndata: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"AIL_1] [RED\"}\n",
		"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"hi [REDACTED_EM\"}\n",
		"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"AIL_1] [RED\"}\n",
		"event: response.output_item.added\ndata: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"id\":\"item_1\",\"type\":\"function_call\",\"name\":\"lookup\",\"arguments\":\"{\\\"e\\\":\\\"[REDACTED_EM\"}}\n",
		"event: response.function_call_arguments.delta\ndata: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":0,\"item_id\":\"item_1\",\"delta\":\"AIL_1]\\\"}\"}\n",
		"event: response.function_call_arguments.done\ndata: {\"type\":\"response.function_call_arguments.done\",\"output_index\":0,\"item_id\":\"item_1\"}\n",
		// Second tool call without prior delta -> arguments delivered on .done!
		"event: response.output_item.added\ndata: {\"type\":\"response.output_item.added\",\"output_index\":1,\"item\":{\"type\":\"function_call\",\"name\":\"notify\"}}\n",
		"event: response.function_call_arguments.done\ndata: {\"type\":\"response.function_call_arguments.done\",\"output_index\":1,\"arguments\":\"{\\\"to\\\":\\\"[REDACTED_EMAIL_1]\\\"}\"}\n",
		// Delta arriving without prior output_item.added
		"event: response.function_call_arguments.delta\ndata: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":2,\"item_id\":\"orphan_item\",\"delta\":\"[RED\"}\n",
		"event: response.incomplete\ndata: {\"type\":\"response.incomplete\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.4\",\"status\":\"incomplete\",\"usage\":{\"input_tokens\":100,\"output_tokens\":25,\"input_tokens_details\":{\"cached_tokens\":40},\"output_tokens_details\":{\"reasoning_tokens\":10}}}}\n",
		"",
	}, "\n")
	var respOut bytes.Buffer
	mResp, err := StreamResponsesToOpenAIChat(strings.NewReader(respSSE), &respOut, nil, "gpt-5.4", restoreMap, nil)
	if err != nil {
		t.Fatalf("StreamResponsesToOpenAIChat: %v", err)
	}
	if !mResp.Exact || mResp.PromptTokens != 100 || mResp.CachedTokens != 40 || mResp.ReasoningTokens != 10 {
		t.Fatalf("unexpected responses metrics: %+v", mResp)
	}
	if !strings.Contains(respOut.String(), "alice@example.com") || !strings.Contains(respOut.String(), `"finish_reason":"length"`) {
		t.Fatalf("unexpected responses output: %s", respOut.String())
	}
	// Error event paths.
	if _, err := StreamResponsesToOpenAIChat(strings.NewReader("event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"error\":{\"message\":\"boom_resp\"}}}\n\n"), io.Discard, nil, "m", nil, nil); err == nil || !strings.Contains(err.Error(), "boom_resp") {
		t.Fatalf("expected response.failed error, got %v", err)
	}
	if _, err := StreamResponsesToOpenAIChat(strings.NewReader("event: error\ndata: {\"type\":\"error\",\"error\":{\"message\":\"boom_err\"}}\n\n"), io.Discard, nil, "m", nil, nil); err == nil || !strings.Contains(err.Error(), "boom_err") {
		t.Fatalf("expected error event, got %v", err)
	}

	// 4. StreamGeminiToOpenAIChat: thought + text + functionCall (null & PII args) + split PII + error.
	gemSSE := strings.Join([]string{
		`data: {"candidates":[{"content":{"parts":[{"text":"clean "}]}}]}` + "\n",
		`data: {"candidates":[{"content":{"parts":[{"text":"t [REDACTED_EM","thought":true},{"text":"p [REDACTED_EM"}]}}]}` + "\n",
		`data: {"candidates":[{"content":{"parts":[{"text":"AIL_1] [RED","thought":true},{"text":"AIL_1] [RED"},{"functionCall":{"name":"ping","args":null}},{"functionCall":{"name":"mail","args":{"to":"[REDACTED_EMAIL_1]"}}}]}}]}` + "\n",
		`data: {"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":50,"candidatesTokenCount":20,"cachedContentTokenCount":10,"thoughtsTokenCount":5}}` + "\n",
		"",
	}, "\n")
	var gemOut bytes.Buffer
	mGem, err := StreamGeminiToOpenAIChat(strings.NewReader(gemSSE), &gemOut, nil, "gemini-2.5", restoreMap, nil)
	if err != nil {
		t.Fatalf("StreamGeminiToOpenAIChat: %v", err)
	}
	if !mGem.Exact || mGem.ReasoningTokens != 5 || !strings.Contains(gemOut.String(), "alice@example.com") {
		t.Fatalf("unexpected gemini output/metrics: %+v %s", mGem, gemOut.String())
	}
	if _, err := StreamGeminiToOpenAIChat(strings.NewReader("data: {\"error\":{\"message\":\"gem_boom\"}}\n\n"), io.Discard, nil, "gemini-2.5", nil, nil); err == nil || !strings.Contains(err.Error(), "gem_boom") {
		t.Fatalf("expected gemini error, got %v", err)
	}

	// 5. StreamOpenAIChatToAnthropic: fast-path text + thinking + tool_calls + split PII.
	oaiSSE := strings.Join([]string{
		`data: {"id":"c1","model":"gpt-4.1","choices":[{"index":0,"delta":{"content":"fast "}}]}` + "\n",
		`data: {"id":"c1","model":"gpt-4.1","choices":[{"index":0,"delta":{"content":"[REDACTED_EM"}}]}` + "\n",
		`data: {"id":"c1","model":"gpt-4.1","choices":[{"index":0,"delta":{"content":"AIL_1] [RED"}}]}` + "\n",
		`data: {"id":"c1","model":"gpt-4.1","choices":[{"index":0,"delta":{"reasoning":"th [REDACTED_EM"}}]}` + "\n",
		`data: {"id":"c1","model":"gpt-4.1","choices":[{"index":0,"delta":{"reasoning_content":"AIL_1] [RED"}}]}` + "\n",
		`data: {"id":"c1","model":"gpt-4.1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"tc_1","function":{"name":"go","arguments":"{\"e\":\"[REDACTED_EM"}}]}}]} ` + "\n",
		`data: {"id":"c1","model":"gpt-4.1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"AIL_1]\"}"}}]}}]} ` + "\n",
		`data: {"id":"c1","model":"gpt-4.1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":30,"completion_tokens":15}}` + "\n",
		"data: [DONE]\n",
	}, "\n")
	var anthroOut bytes.Buffer
	mAnthro, err := StreamOpenAIChatToAnthropic(strings.NewReader(oaiSSE), &anthroOut, nil, "gpt-4.1", restoreMap, nil)
	if err != nil {
		t.Fatalf("StreamOpenAIChatToAnthropic: %v", err)
	}
	if !mAnthro.Exact || !strings.Contains(anthroOut.String(), "alice@example.com") {
		t.Fatalf("unexpected openai->anthropic output: %+v %s", mAnthro, anthroOut.String())
	}
}

func TestRunTokenRevokeUserLocal_PipelineAndProxyGuardrails(t *testing.T) {
	// 1. RunTokenManager.RevokeUserLocal & revokeUserLocalAt.
	v := newTestVault(t)
	mgr, err := NewRunTokenManager(v, 5*time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	tok, err := mgr.Issue(RunTokenClaims{RunID: "r-local", OrgID: "o1", UserID: "u-local", ModelPolicy: ModelPolicyAny}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.Verify(tok); err != nil {
		t.Fatalf("expected valid token before revoke: %v", err)
	}
	mgr.RevokeUserLocal("") // no-op
	mgr.RevokeUserLocal("u-local")
	if _, err := mgr.Verify(tok); !errors.Is(err, ErrRunTokenRevoked) {
		t.Fatalf("expected ErrRunTokenRevoked after RevokeUserLocal, got %v", err)
	}

	// 2. pipeline.go JSON scanner edge cases: scanJSONStringByteLen, scanOpenAIDeltaObject, skipJSONValue.
	if n, next, ok := scanJSONStringByteLen([]byte(`"a\nb\"c"`), 0); !ok || n != 5 || next != 9 {
		t.Fatalf("scanJSONStringByteLen escaped = %d %d %v", n, next, ok)
	}
	for _, bad := range []string{`noquote`, "\"\x01\"", `"a\u0041"`, `"unterminated`} {
		if _, _, ok := scanJSONStringByteLen([]byte(bad), 0); ok {
			t.Fatalf("expected scanJSONStringByteLen(%q) false", bad)
		}
	}
	if _, ok := skipJSONValue([]byte(`{"a":[1,true,false,null,"x\ny",-3.14e+2]}`), 0); !ok {
		t.Fatal("skipJSONValue valid composite failed")
	}
	for _, bad := range []string{``, `[1`, `{"a"`, `"unterm`, `,invalid`, "\"\x01\""} {
		if _, ok := skipJSONValue([]byte(bad), 0); ok {
			t.Fatalf("expected skipJSONValue(%q) false", bad)
		}
	}
	if n, _, ok := scanOpenAIDeltaObject([]byte(`{"role":"assistant","content":"hello","extra":null}`), 0); !ok || n != 5 {
		t.Fatalf("scanOpenAIDeltaObject = %d %v", n, ok)
	}
	if n, _, ok := scanOpenAIDeltaObject([]byte(`{"content":null}`), 0); !ok || n != 0 {
		t.Fatalf("scanOpenAIDeltaObject null content = %d %v", n, ok)
	}
	// reasoning_content & tool_calls intentionally fall back (return false) for full JSON parse.
	if _, _, ok := scanOpenAIDeltaObject([]byte(`{"reasoning_content":"th"}`), 0); ok {
		t.Fatal("expected scanOpenAIDeltaObject to reject reasoning_content")
	}
	if _, _, ok := scanOpenAIDeltaObject([]byte(`{"tool_calls":[{"function":{"arguments":"{}"}}]}`), 0); ok {
		t.Fatal("expected scanOpenAIDeltaObject to reject tool_calls")
	}

	// 3. ProxyHandler auth / expired / revoked / space policy error guardrails.
	backend := newMockProxyBackend()
	backend.resolved["gpt-remote"] = &ResolvedModel{
		Alias:         "gpt-remote",
		UpstreamModel: "gpt-remote",
		Provider:      Provider{ID: "p1", Slug: "openai", Protocol: ProtocolOpenAI, BaseURL: "https://remote.invalid/v1", IsLocal: false, Enabled: true},
		APIKey:        "sk-1",
	}
	proxy, err := NewProxyHandler(mgr, backend)
	if err != nil {
		t.Fatal(err)
	}

	// Missing token -> 401.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/gateway/openai/v1/chat/completions", strings.NewReader(`{"model":"gpt-remote"}`))
	proxy.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("missing token status = %d, want 401", rec.Code)
	}

	// Revoked token -> 401 revoked_run_token.
	rec2 := httptest.NewRecorder()
	req2 := httptest.NewRequest(http.MethodPost, "/gateway/openai/v1/chat/completions", strings.NewReader(`{"model":"gpt-remote"}`))
	req2.Header.Set("Authorization", "Bearer "+tok)
	proxy.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusUnauthorized || !strings.Contains(rec2.Body.String(), "revoked_run_token") {
		t.Fatalf("revoked token resp = %d %s", rec2.Code, rec2.Body.String())
	}

	// Expired token -> 401 expired_run_token.
	baseNow := time.Now()
	mgr.now = func() time.Time { return baseNow }
	expTok, _ := mgr.Issue(RunTokenClaims{RunID: "r-exp", OrgID: "o1", ModelPolicy: ModelPolicyAny}, time.Second)
	mgr.now = func() time.Time { return baseNow.Add(5 * time.Second) }
	rec3 := httptest.NewRecorder()
	req3 := httptest.NewRequest(http.MethodPost, "/gateway/openai/v1/chat/completions", strings.NewReader(`{"model":"gpt-remote"}`))
	req3.Header.Set("Authorization", "Bearer "+expTok)
	proxy.ServeHTTP(rec3, req3)
	if rec3.Code != http.StatusUnauthorized || !strings.Contains(rec3.Body.String(), "expired_run_token") {
		t.Fatalf("expired token resp = %d %s", rec3.Code, rec3.Body.String())
	}
	mgr.now = time.Now

	// Space local_only policy violation against remote provider -> 403.
	backend.spacePolicy["sp-local"] = ModelPolicyLocalOnly
	validTok, _ := mgr.Issue(RunTokenClaims{RunID: "r-ok", OrgID: "o1", SpaceID: "sp-local", ModelPolicy: ModelPolicyAny}, time.Minute)
	rec4 := httptest.NewRecorder()
	req4 := httptest.NewRequest(http.MethodPost, "/gateway/openai/v1/chat/completions", strings.NewReader(`{"model":"gpt-remote"}`))
	req4.Header.Set("Authorization", "Bearer "+validTok)
	proxy.ServeHTTP(rec4, req4)
	if rec4.Code != http.StatusForbidden {
		t.Fatalf("local_only violation status = %d, want 403 (%s)", rec4.Code, rec4.Body.String())
	}

	// Space policy lookup error -> 500 via custom wrapper backend.
	errProxy, err := NewProxyHandler(mgr, &spaceErrProxyBackend{mockProxyBackend: backend, err: context.DeadlineExceeded})
	if err != nil {
		t.Fatal(err)
	}
	rec5 := httptest.NewRecorder()
	req5 := httptest.NewRequest(http.MethodPost, "/gateway/openai/v1/chat/completions", strings.NewReader(`{"model":"gpt-remote"}`))
	req5.Header.Set("Authorization", "Bearer "+validTok)
	errProxy.ServeHTTP(rec5, req5)
	if rec5.Code != http.StatusInternalServerError {
		t.Fatalf("space policy err status = %d, want 500", rec5.Code)
	}
}

type spaceErrProxyBackend struct {
	*mockProxyBackend
	err error
}

func (b *spaceErrProxyBackend) SpaceModelPolicy(context.Context, string, string) (string, error) {
	return "", b.err
}

type budgetProxyBackend struct {
	*mockProxyBackend
	budgetErr error
}

func (b *budgetProxyBackend) CheckBudgetLimit(context.Context, string, string, string, string, int64) error {
	return b.budgetErr
}

type errBodyReader struct{}

func (errBodyReader) Read([]byte) (int, error) { return 0, errors.New("read failed") }
func (errBodyReader) Close() error             { return nil }

type fnLocalLLMProxy func(context.Context, string, LocalLLMProxyRequest) (LocalLLMProxyResponse, error)

func (f fnLocalLLMProxy) ProxyLocalLLM(ctx context.Context, nodeSlug string, req LocalLLMProxyRequest) (LocalLLMProxyResponse, error) {
	return f(ctx, nodeSlug, req)
}

func TestProxy_RateLimit_Budget_PII_Failover_AndDiscoverEdges(t *testing.T) {
	v := newTestVault(t)
	mgr, err := NewRunTokenManager(v, 5*time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	tok, _ := mgr.Issue(RunTokenClaims{RunID: "r-edge", OrgID: "o1", SpaceID: "sp1", UserID: "u1", ModelPolicy: ModelPolicyAny}, time.Minute)

	// 1. Body read error -> 400.
	backend := newMockProxyBackend()
	backend.resolved["gpt-rl"] = &ResolvedModel{
		Alias:             "gpt-rl",
		UpstreamModel:     "gpt-rl",
		RateLimitRPM:      1,
		DailyBudgetMicros: 100,
		Provider:          Provider{ID: "p-rl", Slug: "openai", Protocol: ProtocolOpenAI, BaseURL: "http://127.0.0.1:1/v1", IsLocal: true, Enabled: true},
		APIKey:            "sk-1",
	}
	proxy, err := NewProxyHandler(mgr, backend)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/gateway/openai/v1/chat/completions", errBodyReader{})
	req.Header.Set("Authorization", "Bearer "+tok)
	proxy.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("body read error status = %d, want 400", rec.Code)
	}

	// 2. Rate limit 429 on second call (RPM=1).
	okUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"c1","choices":[{"message":{"content":"ok"}}]}`)
	}))
	defer okUpstream.Close()
	backend.resolved["gpt-rl"].Provider.BaseURL = okUpstream.URL + "/v1"
	rlProxy, _ := NewProxyHandler(mgr, backend, WithHTTPClient(okUpstream.Client()))
	for i := 0; i < 2; i++ {
		r := httptest.NewRecorder()
		rq := httptest.NewRequest(http.MethodPost, "/gateway/openai/v1/chat/completions", strings.NewReader(`{"model":"gpt-rl","messages":[{"role":"user","content":"hi"}]}`))
		rq.Header.Set("Authorization", "Bearer "+tok)
		rlProxy.ServeHTTP(r, rq)
		if i == 0 && r.Code != http.StatusOK {
			t.Fatalf("first rl call = %d", r.Code)
		}
		if i == 1 && r.Code != http.StatusTooManyRequests {
			t.Fatalf("second rl call = %d, want 429", r.Code)
		}
	}

	// 3. Budget exceeded -> 402, budget DB error -> 500.
	backend.resolved["gpt-rl"].RateLimitRPM = 0
	bProxy402, _ := NewProxyHandler(mgr, &budgetProxyBackend{
		mockProxyBackend: backend,
		budgetErr:        NewGatewayError(ErrCodeQuotaExceeded, "budget exceeded"),
	}, WithHTTPClient(okUpstream.Client()))
	rec402 := httptest.NewRecorder()
	rq402 := httptest.NewRequest(http.MethodPost, "/gateway/openai/v1/chat/completions", strings.NewReader(`{"model":"gpt-rl"}`))
	rq402.Header.Set("Authorization", "Bearer "+tok)
	bProxy402.ServeHTTP(rec402, rq402)
	if rec402.Code != http.StatusPaymentRequired {
		t.Fatalf("budget exceeded status = %d, want 402", rec402.Code)
	}

	bProxy500, _ := NewProxyHandler(mgr, &budgetProxyBackend{
		mockProxyBackend: backend,
		budgetErr:        errors.New("db down"),
	}, WithHTTPClient(okUpstream.Client()))
	rec500 := httptest.NewRecorder()
	rq500 := httptest.NewRequest(http.MethodPost, "/gateway/openai/v1/chat/completions", strings.NewReader(`{"model":"gpt-rl"}`))
	rq500.Header.Set("Authorization", "Bearer "+tok)
	bProxy500.ServeHTTP(rec500, rq500)
	if rec500.Code != http.StatusInternalServerError {
		t.Fatalf("budget db err status = %d, want 500", rec500.Code)
	}

	// 4. PII block -> 422; PII route_local with no local candidates -> 403.
	piiBlockProxy, _ := NewProxyHandler(mgr, backend, WithHTTPClient(okUpstream.Client()), WithDefaultPIIPolicy(PIIPolicyBlock))
	rec422 := httptest.NewRecorder()
	rq422 := httptest.NewRequest(http.MethodPost, "/gateway/openai/v1/chat/completions", strings.NewReader(`{"model":"gpt-rl","messages":[{"role":"user","content":"email alice@example.com"}]}`))
	rq422.Header.Set("Authorization", "Bearer "+tok)
	piiBlockProxy.ServeHTTP(rec422, rq422)
	if rec422.Code != http.StatusUnprocessableEntity {
		t.Fatalf("pii block status = %d, want 422", rec422.Code)
	}

	backend.resolved["gpt-cloud"] = &ResolvedModel{
		Alias:         "gpt-cloud",
		UpstreamModel: "gpt-cloud",
		Provider:      Provider{ID: "p-cloud", Slug: "openai", Protocol: ProtocolOpenAI, BaseURL: okUpstream.URL + "/v1", IsLocal: false, Enabled: true},
		APIKey:        "sk-1",
	}
	piiLocalProxy, _ := NewProxyHandler(mgr, backend, WithHTTPClient(okUpstream.Client()), WithDefaultPIIPolicy(PIIPolicyRouteLocal))
	rec403 := httptest.NewRecorder()
	rq403 := httptest.NewRequest(http.MethodPost, "/gateway/openai/v1/chat/completions", strings.NewReader(`{"model":"gpt-cloud","messages":[{"role":"user","content":"email alice@example.com"}]}`))
	rq403.Header.Set("Authorization", "Bearer "+tok)
	piiLocalProxy.ServeHTTP(rec403, rq403)
	if rec403.Code != http.StatusForbidden {
		t.Fatalf("pii route_local no local candidate status = %d, want 403", rec403.Code)
	}

	// 5. Upstream 503 retryable error + SSRF blocked URL without custom client.
	errUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Retry-After", "1")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = io.WriteString(w, `{"error":"overloaded"}`)
	}))
	defer errUpstream.Close()
	backend.resolved["gpt-503"] = &ResolvedModel{
		Alias:         "gpt-503",
		UpstreamModel: "gpt-503",
		Provider:      Provider{ID: "p-503", Slug: "openai", Protocol: ProtocolOpenAI, BaseURL: errUpstream.URL + "/v1", IsLocal: true, Enabled: true},
		APIKey:        "sk-a,sk-b",
	}
	retryProxy, _ := NewProxyHandler(mgr, backend, WithHTTPClient(errUpstream.Client()))
	rec503 := httptest.NewRecorder()
	rq503 := httptest.NewRequest(http.MethodPost, "/gateway/openai/v1/chat/completions", strings.NewReader(`{"model":"gpt-503"}`))
	rq503.Header.Set("Authorization", "Bearer "+tok)
	retryProxy.ServeHTTP(rec503, rq503)
	if rec503.Code != http.StatusServiceUnavailable {
		t.Fatalf("503 exhaustion status = %d, want 503", rec503.Code)
	}

	// SSRF blocked remote candidate (loopback URL on IsLocal=false without custom HTTP client).
	backend.resolved["gpt-ssrf"] = &ResolvedModel{
		Alias:         "gpt-ssrf",
		UpstreamModel: "gpt-ssrf",
		Provider:      Provider{ID: "p-ssrf", Slug: "openai", Protocol: ProtocolOpenAI, BaseURL: "http://127.0.0.1:9/v1", IsLocal: false, Enabled: true},
		APIKey:        "sk-1",
	}
	ssrfProxy, _ := NewProxyHandler(mgr, backend)
	recSSRF := httptest.NewRecorder()
	rqSSRF := httptest.NewRequest(http.MethodPost, "/gateway/openai/v1/chat/completions", strings.NewReader(`{"model":"gpt-ssrf"}`))
	rqSSRF.Header.Set("Authorization", "Bearer "+tok)
	ssrfProxy.ServeHTTP(recSSRF, rqSSRF)
	if recSSRF.Code != http.StatusForbidden {
		t.Fatalf("ssrf blocked status = %d, want 403 (%s)", recSSRF.Code, recSSRF.Body.String())
	}

	// 6. DiscoverModels error & fallback branches.
	if _, err := DiscoverModels(context.Background(), DiscoverRequest{Protocol: "bogus", BaseURL: "http://127.0.0.1:1"}, NetworkPolicyConfig{}, nil); err == nil {
		t.Fatal("expected unsupported protocol error")
	}
	if _, err := DiscoverModels(context.Background(), DiscoverRequest{Protocol: ProtocolOpenAI, BaseURL: ""}, NetworkPolicyConfig{}, nil); err == nil {
		t.Fatal("expected empty base_url error")
	}
	if _, err := DiscoverModels(context.Background(), DiscoverRequest{Protocol: ProtocolOpenAI, BaseURL: "http://127.0.0.1:1", ExtraHeaders: map[string]string{"Authorization": "bad"}}, NetworkPolicyConfig{}, nil); err == nil {
		t.Fatal("expected invalid extra header error")
	}
	if _, err := DiscoverModels(context.Background(), DiscoverRequest{Protocol: ProtocolOpenAI, BaseURL: "http://127.0.0.1:1", IsLocal: false}, NetworkPolicyConfig{}, nil); err == nil {
		t.Fatal("expected SSRF error on remote loopback")
	}

	// Ollama fallback: first candidate 404, second candidate 200.
	fallbackCalls := 0
	discSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fallbackCalls++
		if strings.HasSuffix(r.URL.Path, "/api/tags") {
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, "not found")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"data":[{"id":"llama3.2:latest"}]}`)
	}))
	defer discSrv.Close()
	discRes, err := DiscoverModels(context.Background(), DiscoverRequest{
		Protocol:   ProtocolOpenAI,
		PresetSlug: "ollama",
		BaseURL:    discSrv.URL,
		IsLocal:    true,
	}, NetworkPolicyConfig{AllowPrivateLAN: true}, discSrv.Client())
	if err != nil || len(discRes.Models) != 1 || fallbackCalls < 2 {
		t.Fatalf("ollama fallback discover failed: res=%+v err=%v calls=%d", discRes, err, fallbackCalls)
	}

	// DiscoverModels 500 error & invalid JSON error.
	badDiscSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "badjson") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{not json`)
			return
		}
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = io.WriteString(w, `upstream fail`)
	}))
	defer badDiscSrv.Close()
	if _, err := DiscoverModels(context.Background(), DiscoverRequest{Protocol: ProtocolOpenAI, BaseURL: badDiscSrv.URL, IsLocal: true}, NetworkPolicyConfig{AllowPrivateLAN: true}, badDiscSrv.Client()); err == nil {
		t.Fatal("expected 500 discover error")
	}
	if _, err := DiscoverModels(context.Background(), DiscoverRequest{Protocol: ProtocolOpenAI, BaseURL: badDiscSrv.URL + "/badjson#", IsLocal: true}, NetworkPolicyConfig{AllowPrivateLAN: true}, badDiscSrv.Client()); err == nil {
		t.Fatal("expected bad json discover error")
	}

	// 7. mapGeminiFinishReason & CalculateCostMicros edge branches.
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
	// OpenAI CachedTokens > PromptTokens clamp + 128-bit overflow big.Int fallback for cost & FX.
	cm, cc := CalculateCostMicros(UsageRecord{
		Protocol:                   ProtocolOpenAI,
		PromptTokens:               100,
		CachedTokens:               500,
		CompletionTokens:           50,
		InputPricePer1MCents:       200,
		OutputPricePer1MCents:      400,
		CachedInputPricePer1MCents: 100,
	}, 1.0)
	if cm <= 0 || cc < 0 {
		t.Fatalf("CalculateCostMicros clamped = %d %d", cm, cc)
	}
	// Trigger 128-bit overflow fallback in origMicros and FX multiplication while staying < MaxInt64.
	bigCM, _ := CalculateCostMicros(UsageRecord{
		Protocol:             ProtocolOpenAI,
		PromptTokens:         1_000_000_000,
		InputPricePer1MCents: 1_000_000_000,
	}, 7.25)
	if bigCM <= 0 {
		t.Fatalf("expected positive bigInt overflow cost, got %d", bigCM)
	}

	// StreamResponsesToOpenAIChat EOF without response.completed (flushes held tails).
	var eofOut bytes.Buffer
	_, err = StreamResponsesToOpenAIChat(strings.NewReader(
		"event: response.reasoning_text.delta\ndata: {\"type\":\"response.reasoning_text.delta\",\"delta\":\"[RED\"}\n\n"+
			"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"[RED\"}\n\n"+
			"event: response.function_call_arguments.delta\ndata: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":0,\"item_id\":\"i1\",\"delta\":\"[RED\"}\n\n",
	), &eofOut, nil, "gpt-5.4", map[string]string{"[REDACTED_EMAIL_1]": "a@b.c"}, nil)
	if err != nil || !strings.Contains(eofOut.String(), "data: [DONE]") {
		t.Fatalf("responses EOF flush failed: err=%v out=%s", err, eofOut.String())
	}

	// StreamOpenAIChatToAnthropic EOF flushing held thinking, text, and tool tails + Anthropic fast-path & PII.
	var oaiEOF bytes.Buffer
	_, err = StreamOpenAIChatToAnthropic(strings.NewReader(
		"data: {\"id\":\"c1\",\"model\":\"gpt-4.1\",\"choices\":[{\"index\":0,\"delta\":{\"reasoning\":\"[RED\"}}]}\n\n"+
			"data: {\"id\":\"c1\",\"model\":\"gpt-4.1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"[RED\"}}]}\n\n"+
			"data: {\"id\":\"c1\",\"model\":\"gpt-4.1\",\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"t1\",\"function\":{\"name\":\"fn\",\"arguments\":\"[RED\"}}]}}]}\n\n",
	), &oaiEOF, nil, "gpt-4.1", map[string]string{"[REDACTED_EMAIL_1]": "a@b.c"}, nil)
	if err != nil || !strings.Contains(oaiEOF.String(), "message_stop") {
		t.Fatalf("openai->anthropic EOF flush failed: err=%v out=%s", err, oaiEOF.String())
	}

	// ssePassthroughPIIRestorer buffered-line processLine branches (comment, empty data, clean JSON line via processLine).
	rBuf := newSSEPassthroughPIIRestorer(ProtocolOpenAI, map[string]string{"[REDACTED_EMAIL_1]": "a@b.c"})
	if got := rBuf.Write([]byte(": partial-comment")); got != nil {
		t.Fatalf("expected nil for incomplete line, got %q", got)
	}
	gotBuf := string(rBuf.Write([]byte("-done\ndata: \ndata: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"clean\"}}]}\n\n")))
	if !strings.Contains(gotBuf, ": partial-comment-done") || !strings.Contains(gotBuf, `"content":"clean"`) {
		t.Fatalf("buffered processLine output = %q", gotBuf)
	}

	// ProxyHandler: upstream transport unreachable + compute-node tunnel error & 503 retry + cross-protocol streaming.
	deadSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}))
	deadURL := deadSrv.URL
	deadSrv.Close()
	backend.resolved["gpt-dead"] = &ResolvedModel{
		Alias:         "gpt-dead",
		UpstreamModel: "gpt-dead",
		Provider:      Provider{ID: "p-dead", Slug: "openai", Protocol: ProtocolOpenAI, BaseURL: deadURL + "/v1", IsLocal: true, Enabled: true},
		APIKey:        "sk-1",
	}
	deadProxy, _ := NewProxyHandler(mgr, backend, WithHTTPClient(&http.Client{Timeout: time.Second}))
	recDead := httptest.NewRecorder()
	rqDead := httptest.NewRequest(http.MethodPost, "/gateway/openai/v1/chat/completions", strings.NewReader(`{"model":"gpt-dead"}`))
	rqDead.Header.Set("Authorization", "Bearer "+tok)
	deadProxy.ServeHTTP(recDead, rqDead)
	if recDead.Code != http.StatusBadGateway {
		t.Fatalf("unreachable upstream status = %d, want 502", recDead.Code)
	}

	// Compute-node tunnel: error and retryable 503 paths.
	backend.resolved["node-err"] = &ResolvedModel{
		Alias:         "node-err",
		UpstreamModel: "llama3",
		Provider:      Provider{ID: "p-node", Slug: "node", Protocol: ProtocolOpenAI, BaseURL: "compute-node://gpu1/ollama", IsLocal: true, Enabled: true},
	}
	nodeProxyErr, _ := NewProxyHandler(mgr, backend, WithLocalLLMNodeProxy(fnLocalLLMProxy(func(context.Context, string, LocalLLMProxyRequest) (LocalLLMProxyResponse, error) {
		return LocalLLMProxyResponse{}, errors.New("tunnel disconnected")
	})))
	recNodeErr := httptest.NewRecorder()
	rqNodeErr := httptest.NewRequest(http.MethodPost, "/gateway/openai/v1/chat/completions", strings.NewReader(`{"model":"node-err"}`))
	rqNodeErr.Header.Set("Authorization", "Bearer "+tok)
	nodeProxyErr.ServeHTTP(recNodeErr, rqNodeErr)
	if recNodeErr.Code != http.StatusBadGateway {
		t.Fatalf("node tunnel err status = %d, want 502", recNodeErr.Code)
	}

	nodeProxy503, _ := NewProxyHandler(mgr, backend, WithLocalLLMNodeProxy(fnLocalLLMProxy(func(context.Context, string, LocalLLMProxyRequest) (LocalLLMProxyResponse, error) {
		return LocalLLMProxyResponse{
			Status:      http.StatusServiceUnavailable,
			ContentType: "application/json",
			Body:        json.RawMessage(`{"error":"busy"}`),
		}, nil
	})))
	recNode503 := httptest.NewRecorder()
	rqNode503 := httptest.NewRequest(http.MethodPost, "/gateway/openai/v1/chat/completions", strings.NewReader(`{"model":"node-err"}`))
	rqNode503.Header.Set("Authorization", "Bearer "+tok)
	nodeProxy503.ServeHTTP(recNode503, rqNode503)
	if recNode503.Code != http.StatusServiceUnavailable {
		t.Fatalf("node tunnel 503 status = %d, want 503", recNode503.Code)
	}

	// Cross-protocol streaming through ProxyHandler: OpenAI -> Anthropic, Responses -> OpenAI, Gemini -> OpenAI.
	sseMultiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		switch {
		case strings.Contains(r.URL.Path, "responses"):
			_, _ = io.WriteString(w, "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\nevent: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"r1\",\"model\":\"gpt-5.4\",\"status\":\"completed\"}}\n\n")
		case strings.Contains(r.URL.Path, "streamGenerateContent"):
			_, _ = io.WriteString(w, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hi\"}]},\"finishReason\":\"STOP\"}]}\n\n")
		default:
			_, _ = io.WriteString(w, "data: {\"id\":\"c1\",\"model\":\"gpt-4.1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"}}]}\n\ndata: [DONE]\n\n")
		}
	}))
	defer sseMultiSrv.Close()
	backend.resolved["x-oai"] = &ResolvedModel{Alias: "x-oai", UpstreamModel: "gpt-4.1", Provider: Provider{ID: "px1", Slug: "oai", Protocol: ProtocolOpenAI, BaseURL: sseMultiSrv.URL + "/v1", IsLocal: true, Enabled: true}, APIKey: "sk"}
	backend.resolved["x-resp"] = &ResolvedModel{Alias: "x-resp", UpstreamModel: "gpt-5.4", Provider: Provider{ID: "px2", Slug: "resp", Protocol: ProtocolOpenAIResponses, BaseURL: sseMultiSrv.URL + "/v1", IsLocal: true, Enabled: true}, APIKey: "sk"}
	backend.resolved["x-gem"] = &ResolvedModel{Alias: "x-gem", UpstreamModel: "gemini-2.5", Provider: Provider{ID: "px3", Slug: "gem", Protocol: ProtocolGemini, BaseURL: sseMultiSrv.URL + "/v1beta", IsLocal: true, Enabled: true}, APIKey: "sk"}
	xProxy, _ := NewProxyHandler(mgr, backend, WithHTTPClient(sseMultiSrv.Client()))

	for _, tc := range []struct {
		path string
		body string
	}{
		{"/gateway/anthropic/v1/messages", `{"model":"x-oai","stream":true,"max_tokens":16,"messages":[{"role":"user","content":"hi"}]}`},
		{"/gateway/openai/v1/chat/completions", `{"model":"x-resp","stream":true,"messages":[{"role":"user","content":"hi"}]}`},
		{"/gateway/openai/v1/chat/completions", `{"model":"x-gem","stream":true,"messages":[{"role":"user","content":"hi"}]}`},
	} {
		recX := httptest.NewRecorder()
		rqX := httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader(tc.body))
		rqX.Header.Set("Authorization", "Bearer "+tok)
		xProxy.ServeHTTP(recX, rqX)
		if recX.Code != http.StatusOK {
			t.Fatalf("cross-proto SSE %s status = %d body=%s", tc.path, recX.Code, recX.Body.String())
		}
	}

	// Non-streaming cross-protocol translation through ProxyHandler with L0 PII redaction & restore.
	nonStreamSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rawBody, _ := io.ReadAll(r.Body)
		bodyStr := string(rawBody)
		placeholder := "[REDACTED_EMAIL_1]"
		if idx := strings.Index(bodyStr, "[REDACTED_EMAIL_"); idx >= 0 {
			if end := strings.IndexByte(bodyStr[idx:], ']'); end > 0 {
				placeholder = bodyStr[idx : idx+end+1]
			}
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.Contains(r.URL.Path, "responses"):
			_, _ = io.WriteString(w, `{"id":"resp_ns","model":"gpt-5.4","status":"incomplete","output":[{"type":"reasoning","summary":[{"type":"summary_text","text":"think `+placeholder+`"}]},{"type":"message","content":[{"type":"output_text","text":"reply `+placeholder+`"}]},{"type":"function_call","id":"fc1","call_id":"call_1","name":"send","arguments":"{\"to\":\"`+placeholder+`\"}"}],"usage":{"input_tokens":50,"output_tokens":20,"input_tokens_details":{"cached_tokens":10},"output_tokens_details":{"reasoning_tokens":5}}}`)
		case strings.Contains(r.URL.Path, "generateContent"):
			_, _ = io.WriteString(w, `{"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"think","thought":true},{"text":"reply `+placeholder+`"}]}}],"usageMetadata":{"promptTokenCount":50,"candidatesTokenCount":20,"cachedContentTokenCount":5,"thoughtsTokenCount":3}}`)
		default:
			_, _ = io.WriteString(w, `{"id":"c1","model":"gpt-4.1","choices":[{"index":0,"message":{"role":"assistant","content":"reply `+placeholder+`"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`)
		}
	}))
	defer nonStreamSrv.Close()
	backend.resolved["ns-oai"] = &ResolvedModel{Alias: "ns-oai", UpstreamModel: "gpt-4.1", Provider: Provider{ID: "pns1", Slug: "oai", Protocol: ProtocolOpenAI, BaseURL: nonStreamSrv.URL + "/v1", IsLocal: true, Enabled: true}, APIKey: "sk"}
	backend.resolved["ns-resp"] = &ResolvedModel{Alias: "ns-resp", UpstreamModel: "gpt-5.4", Provider: Provider{ID: "pns2", Slug: "resp", Protocol: ProtocolOpenAIResponses, BaseURL: nonStreamSrv.URL + "/v1", IsLocal: true, Enabled: true}, APIKey: "sk"}
	backend.resolved["ns-gem"] = &ResolvedModel{Alias: "ns-gem", UpstreamModel: "gemini-2.5", Provider: Provider{ID: "pns3", Slug: "gem", Protocol: ProtocolGemini, BaseURL: nonStreamSrv.URL + "/v1beta", IsLocal: true, Enabled: true}, APIKey: "sk"}
	nsProxy, _ := NewProxyHandler(mgr, backend, WithHTTPClient(nonStreamSrv.Client()), WithDefaultPIIPolicy(PIIPolicyRedact))
	for _, tc := range []struct {
		path string
		body string
	}{
		{"/gateway/anthropic/v1/messages", `{"model":"ns-oai","max_tokens":16,"messages":[{"role":"user","content":"reach bob@example.com"}]}`},
		{"/gateway/openai/v1/chat/completions", `{"model":"ns-resp","messages":[{"role":"user","content":"reach bob@example.com"}]}`},
		{"/gateway/openai/v1/chat/completions", `{"model":"ns-gem","messages":[{"role":"user","content":"reach bob@example.com"}]}`},
	} {
		recNS := httptest.NewRecorder()
		rqNS := httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader(tc.body))
		rqNS.Header.Set("Authorization", "Bearer "+tok)
		nsProxy.ServeHTTP(recNS, rqNS)
		if recNS.Code != http.StatusOK || !strings.Contains(recNS.Body.String(), "bob@example.com") {
			t.Fatalf("non-stream cross-proto PII %s status=%d body=%s", tc.path, recNS.Code, recNS.Body.String())
		}
	}
}
