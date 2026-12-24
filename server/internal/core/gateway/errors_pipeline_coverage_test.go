package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

func TestGatewayErrors_FullMatrix(t *testing.T) {
	// Nil receiver safety
	var nilErr *GatewayError
	if nilErr.WithParams(map[string]any{"a": 1}) != nil ||
		nilErr.WithDetail("d") != nil ||
		nilErr.WithCause(errors.New("x")) != nil ||
		nilErr.WithStatus(418) != nil ||
		nilErr.Error() != "" ||
		nilErr.Unwrap() != nil ||
		nilErr.Is(ErrInvalid) ||
		nilErr.HTTPStatus() != http.StatusOK {
		t.Fatalf("nil GatewayError methods behaved unexpectedly")
	}

	// Error(), WithStatus(), WithDetail(), WithCause(), Unwrap(), Is()
	cause := errors.New("root cause")
	ge := NewGatewayError(ErrCodeProbeTimeout, "").WithDetail("timed out").WithStatus(http.StatusTeapot)
	if ge.Error() != "gateway [PROBE_TIMEOUT]" {
		t.Fatalf("empty message Error() = %q", ge.Error())
	}
	if ge.HTTPStatus() != http.StatusTeapot {
		t.Fatalf("WithStatus override = %d", ge.HTTPStatus())
	}
	if ge.Unwrap() != nil {
		t.Fatalf("expected nil Unwrap for PROBE_TIMEOUT without cause, got %v", ge.Unwrap())
	}
	ge.WithCause(cause)
	if !errors.Is(ge, cause) {
		t.Fatalf("expected errors.Is(ge, cause) to be true")
	}
	if ge.Is(nil) {
		t.Fatalf("Is(nil) should be false")
	}
	if !ge.Is(NewGatewayError(ErrCodeProbeTimeout, "other")) {
		t.Fatalf("Is(same code) should be true")
	}
	if ge.Is(NewGatewayError(ErrCodeAuthInvalid, "other")) {
		t.Fatalf("Is(different code) should be false")
	}

	// Every sentinelForCode mapping + Unwrap without cause
	sentinelCases := []struct {
		code     string
		sentinel error
	}{
		{ErrCodeInvalidBaseURL, ErrInvalid},
		{ErrCodeProviderNotFound, ErrNotFound},
		{ErrCodeAliasNotFound, ErrNotFound},
		{ErrCodeModelNotFound, ErrModelNotFound},
		{ErrCodeSettingsConflict, ErrSettingsConflict},
		{ErrCodeLocalOnlyViolation, ErrLocalOnlyViolation},
		{ErrCodeRateLimited, ErrRateLimited},
		{ErrCodeQuotaExceeded, ErrQuotaExceeded},
		{ErrCodePIIBlocked, ErrPIIBlocked},
		{ErrCodeSSRFBlocked, ErrSSRFBlocked},
	}
	for _, tc := range sentinelCases {
		e := NewGatewayError(tc.code, "msg")
		if !errors.Is(e, tc.sentinel) {
			t.Fatalf("code %s should match sentinel %v", tc.code, tc.sentinel)
		}
		if e.Unwrap() != tc.sentinel {
			t.Fatalf("Unwrap(%s) = %v, want %v", tc.code, e.Unwrap(), tc.sentinel)
		}
	}

	// HTTPStatusForCode unknown default
	if HTTPStatusForCode("UNKNOWN_CODE") != http.StatusInternalServerError {
		t.Fatalf("unknown code status = %d", HTTPStatusForCode("UNKNOWN_CODE"))
	}

	// AsGatewayError for nil, GatewayError, all sentinels, and unknown error
	if got, ok := AsGatewayError(nil); ok || got != nil {
		t.Fatalf("AsGatewayError(nil) should be nil, false")
	}
	asCases := []struct {
		err  error
		code string
	}{
		{ErrLocalOnlyViolation, ErrCodeLocalOnlyViolation},
		{ErrSettingsConflict, ErrCodeSettingsConflict},
		{ErrModelNotFound, ErrCodeModelNotFound},
		{ErrRateLimited, ErrCodeRateLimited},
		{ErrQuotaExceeded, ErrCodeQuotaExceeded},
		{ErrPIIBlocked, ErrCodePIIBlocked},
		{ErrSSRFBlocked, ErrCodeSSRFBlocked},
		{ErrNotFound, ErrCodeProviderNotFound},
		{ErrConflict, ErrCodeSettingsConflict},
		{ErrInvalid, ErrCodeInvalidAPI},
	}
	for _, tc := range asCases {
		got, ok := AsGatewayError(fmt.Errorf("wrap: %w", tc.err))
		if !ok || got.Code != tc.code {
			t.Fatalf("AsGatewayError(%v) = (%+v, %v), want code %s", tc.err, got, ok, tc.code)
		}
	}
	if _, ok := AsGatewayError(errors.New("plain error")); ok {
		t.Fatalf("plain error should not match AsGatewayError")
	}

	// WriteError with nil checks & plain error fallback
	WriteError(nil, errors.New("x"))
	rec := httptest.NewRecorder()
	WriteError(rec, nil)
	if rec.Body.Len() != 0 {
		t.Fatalf("WriteError(rec, nil) should write nothing")
	}
	WriteError(rec, errors.New("unexpected crash"))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("plain error WriteError status = %d", rec.Code)
	}
	var env GatewayError
	if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil || env.Code != ErrCodeProbeFailed || env.OK {
		t.Fatalf("unexpected WriteError envelope: %+v err=%v", env, err)
	}
}

func TestPipelineHelpers_TransportScanUsageAndOutbound(t *testing.T) {
	// classifyProxyTransportError
	if st, _, code, _, fatal := classifyProxyTransportError(netsec.ErrSSRFBlocked); st != http.StatusForbidden || code != ErrCodeSSRFBlocked || !fatal {
		t.Fatalf("SSRF classify mismatch: %d %s %v", st, code, fatal)
	}
	if st, _, code, _, fatal := classifyProxyTransportError(netsec.ErrCrossOriginRedirect); st != http.StatusBadGateway || code != ErrCodeProbeRedirect || !fatal {
		t.Fatalf("redirect classify mismatch: %d %s %v", st, code, fatal)
	}
	if st, _, code, _, fatal := classifyProxyTransportError(errors.New("connection refused")); st != http.StatusBadGateway || code != "upstream_unreachable" || fatal {
		t.Fatalf("network classify mismatch: %d %s %v", st, code, fatal)
	}

	// scanSSEEvents: comments, blank data, stop=true, ctx cancel, callback error
	sse := ": keepalive\n\nevent: ping\ndata:\n\nfoo: bar\nevent: msg\ndata: first\n\ndata: second\n\n"
	var seen []string
	err := scanSSEEvents(context.Background(), strings.NewReader(sse), func(ev, data string) (bool, error) {
		seen = append(seen, ev+":"+data)
		return true, nil // stop after first
	})
	if err != nil || len(seen) != 1 || seen[0] != "msg:first" {
		t.Fatalf("scanSSEEvents stop failed: seen=%v err=%v", seen, err)
	}

	cancelCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := scanSSEEvents(cancelCtx, strings.NewReader("data: hi\n\n"), func(_, _ string) (bool, error) { return false, nil }); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	if err := scanSSEEvents(context.Background(), strings.NewReader("data: hi\n\n"), func(_, _ string) (bool, error) { return false, errors.New("boom") }); err == nil || err.Error() != "boom" {
		t.Fatalf("expected callback error, got %v", err)
	}

	// rawAnthropicUsage nil + detailed SplitCacheWrite + ApplyDeltaTo all fields
	var nilAnthro *rawAnthropicUsage
	if w5, w1 := nilAnthro.SplitCacheWrite(); w5 != 0 || w1 != 0 {
		t.Fatalf("nil SplitCacheWrite = %d,%d", w5, w1)
	}
	nilAnthro.ApplyStartTo(nil)
	nilAnthro.ApplyDeltaTo(nil)

	var m UsageMetrics
	(&rawAnthropicUsage{
		InputTokens:              10,
		OutputTokens:             5,
		CacheReadInputTokens:     2,
		CacheCreationInputTokens: 30,
		CacheCreation:            &rawAnthropicCacheCreation{Ephemeral5mInputTokens: 12, Ephemeral1hInputTokens: 18},
	}).ApplyStartTo(&m)
	if m.CacheWrite5mTokens != 12 || m.CacheWrite1hTokens != 18 || m.CompletionTokens != 5 {
		t.Fatalf("ApplyStartTo unexpected: %+v", m)
	}
	var m2 UsageMetrics
	(&rawAnthropicUsage{
		InputTokens:              20,
		OutputTokens:             15,
		CacheReadInputTokens:     7,
		CacheCreationInputTokens: 9,
	}).ApplyDeltaTo(&m2)
	if m2.PromptTokens != 20 || m2.CompletionTokens != 15 || m2.CachedTokens != 7 || m2.CacheWrite5mTokens != 9 {
		t.Fatalf("ApplyDeltaTo unexpected: %+v", m2)
	}

	// usageTracker Finish() with trailing unterminated SSE line + non-stream JSON
	ut := newUsageTracker(ProtocolOpenAI, true)
	ut.Write([]byte(`data: {"usage":{"prompt_tokens":11,"completion_tokens":4}}`)) // no trailing newline
	ut.Finish()
	if ut.Metrics().PromptTokens != 11 || ut.Metrics().CompletionTokens != 4 {
		t.Fatalf("usageTracker Finish failed to flush line: %+v", ut.Metrics())
	}
	// usageTracker Responses & Gemini JSON parsing
	utResp := newUsageTracker(ProtocolOpenAIResponses, false)
	utResp.Write([]byte(`{"usage":{"input_tokens":50,"output_tokens":12,"input_tokens_details":{"cached_tokens":10},"output_tokens_details":{"reasoning_tokens":5}}}`))
	utResp.Finish()
	if got := utResp.Metrics(); got.PromptTokens != 50 || got.CompletionTokens != 12 || got.CachedTokens != 10 || got.ReasoningTokens != 5 {
		t.Fatalf("responses usageTracker mismatch: %+v", got)
	}
	utGem := newUsageTracker(ProtocolGemini, false)
	utGem.Write([]byte(`{"usageMetadata":{"promptTokenCount":30,"candidatesTokenCount":9,"cachedContentTokenCount":4,"thoughtsTokenCount":3}}`))
	utGem.Finish()
	if got := utGem.Metrics(); got.PromptTokens != 30 || got.CompletionTokens != 9 || got.CachedTokens != 4 || got.ReasoningTokens != 3 {
		t.Fatalf("gemini usageTracker mismatch: %+v", got)
	}

	// parsedRequestBody: empty, bad JSON, Gemini suffix model extraction, X-FDBase-Model header
	emptyParsed := parseRequestBodyOnce(nil)
	if emptyParsed.extractModel(nil, ProtocolOpenAI, "/chat/completions") != "" {
		t.Fatalf("expected empty model")
	}
	if emptyParsed.extractModel(nil, ProtocolGemini, "/models/gemini-2.5-pro:generateContent") != "gemini-2.5-pro" {
		t.Fatalf("failed gemini suffix model extract")
	}
	hdrReq := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	hdrReq.Header.Set("X-FDBase-Model", "custom-hdr-model")
	if emptyParsed.extractModel(hdrReq, ProtocolOpenAI, "/chat/completions") != "custom-hdr-model" {
		t.Fatalf("failed X-FDBase-Model extract")
	}
	if _, _, _, err := emptyParsed.applyPIIGuard(PIIPolicyBlock); err != nil {
		t.Fatalf("emptyParsed applyPIIGuard should be noop, got %v", err)
	}

	// preparedOutbound.bodyAny() on rawBytes (empty, valid, invalid) & obj
	if v, err := (&preparedOutbound{rawBytes: []byte("  ")}).bodyAny(); err != nil || v != nil {
		t.Fatalf("empty bodyAny = %v, %v", v, err)
	}
	if v, err := (&preparedOutbound{rawBytes: []byte(`{"k":1}`)}).bodyAny(); err != nil || v == nil {
		t.Fatalf("valid rawBytes bodyAny = %v, %v", v, err)
	}
	if _, err := (&preparedOutbound{rawBytes: []byte(`{bad`)}).bodyAny(); err == nil {
		t.Fatalf("invalid rawBytes bodyAny should fail")
	}

	// prepareOutbound cross-protocol error & Gemini/Responses/Anthropic branches + cloneJSONMap(nil)
	if cloneJSONMap(nil) != nil {
		t.Fatalf("cloneJSONMap(nil) should be nil")
	}
	badJSON := parseRequestBodyOnce([]byte(`{bad`))
	for _, tc := range []struct {
		clientProto string
		suffix      string
		targetProto string
		rewriteProf string
	}{
		{ProtocolOpenAI, "/chat/completions", ProtocolAnthropic, ""},
		{ProtocolAnthropic, "/messages", ProtocolOpenAI, ""},
		{ProtocolOpenAI, "/chat/completions", ProtocolOpenAIResponses, ""},
		{ProtocolOpenAI, "/chat/completions", ProtocolGemini, ""},
		{ProtocolOpenAI, "/chat/completions", ProtocolOpenAI, "deepseek"},
	} {
		cand := &ResolvedModel{UpstreamModel: "m", Provider: Provider{Protocol: tc.targetProto, GatewayRewriteProfile: tc.rewriteProf}}
		if _, err := badJSON.prepareOutbound(cand, tc.clientProto, tc.suffix, "", false, false); err == nil {
			t.Fatalf("expected error for bad JSON with %+v", tc)
		}
	}

	// prepareOutbound OpenAI -> Gemini (stream with existing query, non-stream) + Responses + cloneBeforeMutate
	oaiStream := parseRequestBodyOnce([]byte(`{"model":"alias","stream":true,"messages":[{"role":"user","content":"hi"}]}`))
	gemCand := &ResolvedModel{UpstreamModel: "models/gemini-2.5-pro", Provider: Provider{Protocol: ProtocolGemini}}
	outGem, err := oaiStream.prepareOutbound(gemCand, ProtocolOpenAI, "/chat/completions", "key=abc", true, false)
	if err != nil || outGem.targetSuffix != "/models/gemini-2.5-pro:streamGenerateContent" || outGem.rawQuery != "key=abc&alt=sse" || outGem.transMode != translateGeminiToOpenAIChat {
		t.Fatalf("unexpected gemini stream outbound: %+v err=%v", outGem, err)
	}
	oaiNonStream := parseRequestBodyOnce([]byte(`{"model":"alias","stream":false,"messages":[{"role":"user","content":"hi"}]}`))
	outGem2, err := oaiNonStream.prepareOutbound(gemCand, ProtocolOpenAI, "/chat/completions", "", false, false)
	if err != nil || outGem2.targetSuffix != "/models/gemini-2.5-pro:generateContent" {
		t.Fatalf("unexpected gemini non-stream outbound: %+v err=%v", outGem2, err)
	}
	respCand := &ResolvedModel{UpstreamModel: "gpt-5.4", Provider: Provider{Protocol: ProtocolOpenAIResponses}}
	outResp, err := oaiStream.prepareOutbound(respCand, ProtocolOpenAI, "/chat/completions", "", false, false)
	if err != nil || outResp.targetSuffix != "/responses" || outResp.transMode != translateResponsesToOpenAIChat {
		t.Fatalf("unexpected responses outbound: %+v err=%v", outResp, err)
	}
	// stream_options existing without include_usage gets include_usage injected
	oaiWithOpts := parseRequestBodyOnce([]byte(`{"model":"gpt-4o","stream":true,"stream_options":{},"messages":[{"role":"user","content":"hi"}]}`))
	sameCand := &ResolvedModel{UpstreamModel: "gpt-4o", Provider: Provider{Protocol: ProtocolOpenAI, CompatFlags: map[string]any{"supportsStore": false}}}
	outSame, err := oaiWithOpts.prepareOutbound(sameCand, ProtocolOpenAI, "/chat/completions", "", true, false)
	if err != nil {
		t.Fatalf("same-protocol prepareOutbound: %v", err)
	}
	b, err := outSame.bytes()
	if err != nil || !strings.Contains(string(b), `"include_usage":true`) {
		t.Fatalf("expected include_usage injected: %s err=%v", string(b), err)
	}
	// Cached encoded bytes returned on second call
	b2, err := outSame.bytes()
	if err != nil || string(b2) != string(b) {
		t.Fatalf("second bytes() call mismatch")
	}
}
