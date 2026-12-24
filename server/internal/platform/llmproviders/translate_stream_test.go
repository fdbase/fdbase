package llmproviders

import (
	"bytes"
	"strings"
	"testing"
)

func TestStreamResponsesToOpenAIChat(t *testing.T) {
	sse := strings.Join([]string{
		`event: response.created`,
		`data: {"type":"response.created","response":{"id":"resp_42","model":"gpt-5.4"}}`,
		``,
		`event: response.reasoning_summary_text.delta`,
		`data: {"type":"response.reasoning_summary_text.delta","delta":"thinking..."}`,
		``,
		`event: response.output_text.delta`,
		`data: {"type":"response.output_text.delta","delta":"Call [REDACTED_PHONE_1] now."}`,
		``,
		`event: response.completed`,
		`data: {"type":"response.completed","response":{"id":"resp_42","model":"gpt-5.4","status":"completed","usage":{"input_tokens":120,"output_tokens":45,"input_tokens_details":{"cached_tokens":80},"output_tokens_details":{"reasoning_tokens":15}}}}`,
		``,
	}, "\n")

	var out bytes.Buffer
	firstCalled := false
	metrics, err := StreamResponsesToOpenAIChat(
		strings.NewReader(sse),
		&out,
		nil,
		"gpt-5.4",
		map[string]string{"[REDACTED_PHONE_1]": "13800138000"},
		func() { firstCalled = true },
	)
	if err != nil {
		t.Fatalf("StreamResponsesToOpenAIChat error: %v", err)
	}
	if !firstCalled {
		t.Fatalf("expected onFirstChunk to be called")
	}
	if !metrics.Exact || metrics.PromptTokens != 120 || metrics.CompletionTokens != 45 || metrics.CachedTokens != 80 || metrics.ReasoningTokens != 15 {
		t.Fatalf("unexpected usage metrics: %+v", metrics)
	}
	got := out.String()
	if !strings.Contains(got, `"reasoning_content":"thinking..."`) {
		t.Fatalf("missing reasoning_content chunk: %s", got)
	}
	if !strings.Contains(got, `Call 13800138000 now.`) {
		t.Fatalf("expected PII placeholder restored: %s", got)
	}
	if !strings.Contains(got, `data: [DONE]`) {
		t.Fatalf("missing [DONE]: %s", got)
	}
}

func TestStreamGeminiToOpenAIChat(t *testing.T) {
	sse := strings.Join([]string{
		`data: {"candidates":[{"content":{"parts":[{"text":"plan step","thought":true}]}}]}`,
		``,
		`data: {"candidates":[{"content":{"parts":[{"text":"Phone: [REDACTED_PHONE_1]"}]},"finishReason":"MAX_TOKENS"}],"usageMetadata":{"promptTokenCount":90,"candidatesTokenCount":30,"cachedContentTokenCount":20,"thoughtsTokenCount":12}}`,
		``,
	}, "\n")

	var out bytes.Buffer
	metrics, err := StreamGeminiToOpenAIChat(
		strings.NewReader(sse),
		&out,
		nil,
		"gemini-2.5-pro",
		map[string]string{"[REDACTED_PHONE_1]": "13911112222"},
		nil,
	)
	if err != nil {
		t.Fatalf("StreamGeminiToOpenAIChat error: %v", err)
	}
	if !metrics.Exact || metrics.PromptTokens != 90 || metrics.CompletionTokens != 30 || metrics.CachedTokens != 20 || metrics.ReasoningTokens != 12 {
		t.Fatalf("unexpected usage metrics: %+v", metrics)
	}
	got := out.String()
	if !strings.Contains(got, `"reasoning_content":"plan step"`) {
		t.Fatalf("missing thought reasoning_content chunk: %s", got)
	}
	if !strings.Contains(got, `Phone: 13911112222`) {
		t.Fatalf("expected PII placeholder restored: %s", got)
	}
	if !strings.Contains(got, `"finish_reason":"length"`) {
		t.Fatalf("expected MAX_TOKENS mapped to finish_reason=length: %s", got)
	}
	if !strings.Contains(got, `data: [DONE]`) {
		t.Fatalf("missing [DONE]: %s", got)
	}
}
