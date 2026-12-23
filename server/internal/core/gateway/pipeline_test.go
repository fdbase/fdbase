package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"
)

func TestSinglePassPipeline_PIIRewriteCompatAndMultiCandidateIsolation(t *testing.T) {
	raw := []byte(`{
		"model": "smart",
		"store": true,
		"max_completion_tokens": 512,
		"reasoning_effort": "high",
		"messages": [
			{"role": "user", "content": "Contact alice@example.com for details"}
		]
	}`)

	parsed := parseRequestBodyOnce(raw)
	if got := parsed.extractModel(nil, ProtocolOpenAI, "/chat/completions"); got != "smart" {
		t.Fatalf("extractModel = %q, want %q", got, "smart")
	}

	findings, restoreMap, routeLocal, err := parsed.applyPIIGuard(PIIPolicyRedact)
	if err != nil {
		t.Fatalf("applyPIIGuard: %v", err)
	}
	if routeLocal || len(findings) != 1 || len(restoreMap) != 1 {
		t.Fatalf("unexpected PII outcome: findings=%v restore=%v routeLocal=%v", findings, restoreMap, routeLocal)
	}

	// Candidate 1: DeepSeek same-protocol rewrite (strips store, reasoning_effort, normalizes max_tokens).
	cand1 := &ResolvedModel{
		UpstreamModel: "deepseek-reasoner",
		Provider: Provider{
			Protocol:              ProtocolOpenAI,
			GatewayRewriteProfile: "deepseek",
			CompatFlags:           map[string]any{"chatTemplateKwargs": map[string]any{"thinking": true}},
		},
	}
	prep1, err := parsed.prepareOutbound(cand1, ProtocolOpenAI, "/chat/completions", "", true, false)
	if err != nil {
		t.Fatalf("prepareOutbound cand1: %v", err)
	}
	b1, err := prep1.bytes()
	if err != nil {
		t.Fatalf("prep1.bytes: %v", err)
	}
	if bytes.Contains(b1, []byte("alice@example.com")) {
		t.Fatalf("cand1 body leaked raw email: %s", b1)
	}
	var m1 map[string]any
	if err := json.Unmarshal(b1, &m1); err != nil {
		t.Fatalf("unmarshal cand1: %v", err)
	}
	if m1["model"] != "deepseek-reasoner" {
		t.Fatalf("cand1 model = %v, want deepseek-reasoner", m1["model"])
	}
	if _, hasStore := m1["store"]; hasStore {
		t.Fatalf("cand1 should have stripped store")
	}
	if _, hasEffort := m1["reasoning_effort"]; hasEffort {
		t.Fatalf("cand1 should have stripped reasoning_effort")
	}
	if m1["max_tokens"] == nil {
		t.Fatalf("cand1 should have normalized max_completion_tokens -> max_tokens")
	}

	// Candidate 2: Qwen same-protocol rewrite must still see original reasoning_effort="high" (cloned cleanly).
	cand2 := &ResolvedModel{
		UpstreamModel: "qwen3-max",
		Provider: Provider{
			Protocol:              ProtocolOpenAI,
			GatewayRewriteProfile: "qwen",
		},
	}
	prep2, err := parsed.prepareOutbound(cand2, ProtocolOpenAI, "/chat/completions", "", true, false)
	if err != nil {
		t.Fatalf("prepareOutbound cand2: %v", err)
	}
	b2, err := prep2.bytes()
	if err != nil {
		t.Fatalf("prep2.bytes: %v", err)
	}
	var m2 map[string]any
	if err := json.Unmarshal(b2, &m2); err != nil {
		t.Fatalf("unmarshal cand2: %v", err)
	}
	if m2["model"] != "qwen3-max" || m2["enable_thinking"] != true || m2["thinking_budget"] != float64(8192) {
		t.Fatalf("cand2 did not see clean post-PII AST for qwen rewrite: %v", m2)
	}

	// Candidate 3: Cross-protocol translation to Anthropic reads post-PII AST directly without re-parsing.
	cand3 := &ResolvedModel{
		UpstreamModel: "claude-sonnet-4-6",
		Provider: Provider{
			Protocol: ProtocolAnthropic,
		},
	}
	prep3, err := parsed.prepareOutbound(cand3, ProtocolOpenAI, "/chat/completions", "", true, false)
	if err != nil {
		t.Fatalf("prepareOutbound cand3: %v", err)
	}
	if prep3.transMode != translateAnthropicToOpenAIChat || prep3.targetSuffix != "/messages" {
		t.Fatalf("unexpected cand3 translation routing: mode=%v suffix=%q", prep3.transMode, prep3.targetSuffix)
	}
	b3, err := prep3.bytes()
	if err != nil {
		t.Fatalf("prep3.bytes: %v", err)
	}
	if bytes.Contains(b3, []byte("alice@example.com")) || !bytes.Contains(b3, []byte("[REDACTED_EMAIL_1]")) {
		t.Fatalf("cand3 translated body missing PII redaction: %s", b3)
	}
}

func TestSinglePassPipeline_ZeroCopyPassthroughWhenUnmodified(t *testing.T) {
	raw := []byte(`{"model":"gpt-4.1","messages":[{"role":"user","content":"hi"}]}`)
	parsed := parseRequestBodyOnce(raw)
	cand := &ResolvedModel{
		UpstreamModel: "gpt-4.1",
		Provider:      Provider{Protocol: ProtocolOpenAI},
	}
	prep, err := parsed.prepareOutbound(cand, ProtocolOpenAI, "/chat/completions", "", false, false)
	if err != nil {
		t.Fatalf("prepareOutbound: %v", err)
	}
	if prep.obj != nil {
		t.Fatalf("expected zero-copy passthrough (obj == nil) when no mutations needed")
	}
	out, err := prep.bytes()
	if err != nil {
		t.Fatalf("bytes: %v", err)
	}
	if !bytes.Equal(out, raw) {
		t.Fatalf("expected identical raw bytes, got %s", out)
	}
}

func TestScanSSEEvents_EventsCommentsDoneAndCancel(t *testing.T) {
	stream := ": keepalive\r\n" +
		"event: message_start\r\n" +
		"data: {\"a\":1}\r\n" +
		"\r\n" +
		"data: {\"b\":2}\r\n" +
		"data: [DONE]\r\n" +
		"data: {\"ignored\":3}\r\n"

	var got []string
	err := scanSSEEvents(context.Background(), strings.NewReader(stream), func(ev, data string) (bool, error) {
		got = append(got, ev+"|"+data)
		return false, nil
	})
	if err != nil {
		t.Fatalf("scanSSEEvents: %v", err)
	}
	if len(got) != 2 || got[0] != `message_start|{"a":1}` || got[1] != `|{"b":2}` {
		t.Fatalf("unexpected parsed events: %v", got)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := scanSSEEvents(ctx, strings.NewReader("data: {\"x\":1}\n"), func(_, _ string) (bool, error) {
		return false, nil
	}); err != context.Canceled {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
}
