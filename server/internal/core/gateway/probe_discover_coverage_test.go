package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

type fakeTimeoutErr struct{}

func (fakeTimeoutErr) Error() string   { return "i/o timeout" }
func (fakeTimeoutErr) Timeout() bool   { return true }
func (fakeTimeoutErr) Temporary() bool { return true }

func TestProbeHelpersAndURLBuilder(t *testing.T) {
	// pickDefaultProbeModel
	if got := pickDefaultProbeModel(Provider{DiscoveredModels: []DiscoveredModel{{ID: "dm-1"}}}); got != "dm-1" {
		t.Fatalf("discovered model = %q", got)
	}
	if got := pickDefaultProbeModel(Provider{ProviderPreset: "openai"}); got == "" {
		t.Fatalf("expected openai preset sample model")
	}
	if got := pickDefaultProbeModel(Provider{Slug: "anthropic"}); got == "" {
		t.Fatalf("expected anthropic slug sample model")
	}
	if got := pickDefaultProbeModel(Provider{Protocol: ProtocolAnthropic}); got != "claude-haiku-4-5" {
		t.Fatalf("anthropic fallback = %q", got)
	}
	if got := pickDefaultProbeModel(Provider{Protocol: ProtocolGemini}); got != "gemini-2.5-flash" {
		t.Fatalf("gemini fallback = %q", got)
	}
	if got := pickDefaultProbeModel(Provider{Protocol: ProtocolOpenAI}); got != "gpt-4.1-mini" {
		t.Fatalf("openai fallback = %q", got)
	}

	// buildProviderEndpointURL
	if got := buildProviderEndpointURL("https://x.com/custom#", ProtocolOpenAI, "/chat/completions", "a=1"); got != "https://x.com/custom?a=1" {
		t.Fatalf("literal # with query = %q", got)
	}
	if got := buildProviderEndpointURL("https://x.com/custom?k=v#", ProtocolOpenAI, "/chat/completions", "a=1"); got != "https://x.com/custom?k=v&a=1" {
		t.Fatalf("literal # with existing query = %q", got)
	}
	if got := buildProviderEndpointURL("https://x.com/custom#", ProtocolOpenAI, "/chat/completions", ""); got != "https://x.com/custom" {
		t.Fatalf("literal # without query = %q", got)
	}
	if got := buildProviderEndpointURL("https://api.anthropic.com/v1", ProtocolAnthropic, "/v1/messages", ""); got != "https://api.anthropic.com/v1/messages" {
		t.Fatalf("anthropic /v1 dedup = %q", got)
	}
	if got := buildProviderEndpointURL("https://api.anthropic.com", ProtocolAnthropic, "messages", ""); got != "https://api.anthropic.com/v1/messages" {
		t.Fatalf("anthropic auto /v1 = %q", got)
	}
	if got := buildProviderEndpointURL("https://generativelanguage.googleapis.com", ProtocolGemini, "/models/g:generateContent", "alt=sse"); got != "https://generativelanguage.googleapis.com/v1beta/models/g:generateContent?alt=sse" {
		t.Fatalf("gemini auto /v1beta = %q", got)
	}
	if got := buildProviderEndpointURL("https://api.openai.com/v1?x=1", ProtocolOpenAI, "/models", "y=2"); got != "https://api.openai.com/v1?x=1/models&y=2" && !strings.Contains(got, "&y=2") {
		t.Fatalf("append query with existing ? = %q", got)
	}

	// buildProbePayload unsupported protocol
	if _, _, err := buildProbePayload("https://x.com", "invalid_proto", "m"); err == nil {
		t.Fatalf("expected unsupported protocol error")
	}

	// isTimeoutError & classifyProbeNetworkError
	if isTimeoutError(nil) {
		t.Fatalf("nil is not timeout")
	}
	if !isTimeoutError(fakeTimeoutErr{}) {
		t.Fatalf("net.Error timeout should be true")
	}
	if !isTimeoutError(errors.New("dial tcp: context deadline timeout")) {
		t.Fatalf("string timeout should be true")
	}
	if !strings.Contains(classifyProbeNetworkError(netsec.ErrSSRFBlocked), "ssrf guard") {
		t.Fatalf("expected ssrf guard message")
	}
	if !strings.Contains(classifyProbeNetworkError(context.DeadlineExceeded), "timed out") {
		t.Fatalf("expected timed out message")
	}
	if classifyProbeNetworkError(errors.New("conn refused")) != "conn refused" {
		t.Fatalf("expected raw error message")
	}

	// mapNetsecError
	for _, tc := range []struct {
		err     error
		isProbe bool
		code    string
	}{
		{netsec.ErrSSRFBlocked, true, ErrCodeSSRFBlocked},
		{netsec.ErrCrossOriginRedirect, true, ErrCodeProbeRedirect},
		{netsec.ErrBodyTooLarge, true, ErrCodeProbeBodyTooLarge},
		{netsec.ErrBodyTooLarge, false, ErrCodeDiscoverBodyTooLarge},
		{netsec.ErrInvalidURL, true, ErrCodeInvalidBaseURL},
		{context.DeadlineExceeded, true, ErrCodeProbeTimeout},
		{errors.New("misc"), true, ErrCodeProbeFailed},
	} {
		if got := mapNetsecError(tc.err, tc.isProbe); got.Code != tc.code {
			t.Fatalf("mapNetsecError(%v, %v) = %s, want %s", tc.err, tc.isProbe, got.Code, tc.code)
		}
	}

	// classifyUpstreamProbeHTTPError
	if ge := classifyUpstreamProbeHTTPError(http.StatusUnauthorized, []byte(`{"error":{"message":"bad key"}}`), true); ge.Code != ErrCodeAuthInvalid {
		t.Fatalf("401 -> %s", ge.Code)
	}
	if ge := classifyUpstreamProbeHTTPError(http.StatusTooManyRequests, []byte(`{"message":"slow down"}`), true); ge.Code != ErrCodeRateLimited {
		t.Fatalf("429 -> %s", ge.Code)
	}
	if ge := classifyUpstreamProbeHTTPError(http.StatusBadRequest, []byte(`{"error":{"message":"model_not_found"}}`), true); ge.Code != ErrCodeModelNotFound {
		t.Fatalf("400 model_not_found -> %s", ge.Code)
	}
	if ge := classifyUpstreamProbeHTTPError(http.StatusBadGateway, []byte("plain bad gateway"), true); ge.Code != ErrCodeProbeHTTP {
		t.Fatalf("502 probe -> %s", ge.Code)
	}
	if ge := classifyUpstreamProbeHTTPError(http.StatusBadGateway, nil, false); ge.Code != ErrCodeDiscoverHTTP {
		t.Fatalf("502 discover -> %s", ge.Code)
	}

	// extractProbeErrorMessage long plain text + empty body
	if msg := extractProbeErrorMessage(500, []byte(strings.Repeat("a", 250))); !strings.HasSuffix(msg, "...") {
		t.Fatalf("expected truncated error msg, got %q", msg)
	}
	if msg := extractProbeErrorMessage(503, nil); !strings.Contains(msg, "503") {
		t.Fatalf("expected HTTP 503 status text, got %q", msg)
	}
	if formatProbeSuccessMessage(nil) != "Connected" {
		t.Fatalf("empty models message mismatch")
	}
	if len(extractProbeModels([]byte(`{bad`))) != 0 {
		t.Fatalf("bad JSON should return empty models")
	}

	// validateExtraHeaders & applyExtraHeaders
	if err := validateExtraHeaders(map[string]string{"X-Bad:Key": "v"}); err == nil {
		t.Fatalf("colon in header name should fail")
	}
	if err := validateExtraHeaders(map[string]string{"X-Bad\r\nKey": "v"}); err == nil {
		t.Fatalf("CRLF header name should fail")
	}
	if err := validateExtraHeaders(map[string]string{"X-Good": "bad\r\nval"}); err == nil {
		t.Fatalf("CRLF header value should fail")
	}
	h := http.Header{}
	applyExtraHeaders(h, map[string]string{"X-Custom": "val", "": "skip", "Host": "evil.com", "Content-Length": "99", "Transfer-Encoding": "chunked"})
	if h.Get("X-Custom") != "val" || h.Get("Host") != "" || h.Get("Content-Length") != "" {
		t.Fatalf("unexpected applied headers: %+v", h)
	}
}

func TestProbeProvider_AnthropicFallbackOllamaAndErrors(t *testing.T) {
	// nil & empty baseURL & SSRF
	if res := ProbeProvider(context.Background(), nil, nil); res.OK {
		t.Fatalf("nil sec should fail")
	}
	if res := ProbeProvider(context.Background(), &ProviderSecret{}, nil); res.OK {
		t.Fatalf("empty baseURL should fail")
	}
	if res := ProbeProvider(context.Background(), &ProviderSecret{Provider: Provider{BaseURL: "http://127.0.0.1:9999", IsLocal: false}}, nil); res.OK || !strings.Contains(res.Message, "ssrf") {
		t.Fatalf("expected ssrf block, got %+v", res)
	}

	// Anthropic fallback: /v1/models 404 -> /v1/messages 400 non-auth (reachable!) & 200 & 401
	var mode string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/tags":
			w.WriteHeader(http.StatusNotFound)
		case "/v1/models":
			switch mode {
			case "404":
				w.WriteHeader(http.StatusNotFound)
			case "401":
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":{"message":"invalid x-api-key"}}`))
			case "500":
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`internal error`))
			default:
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"data":[{"id":"m1"},{"id":"m2"}]}`))
			}
		case "/v1/messages":
			switch mode {
			case "404":
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":{"type":"invalid_request_error","message":"unknown model"}}`))
			}
		}
	}))
	defer srv.Close()

	// Ollama falls back to OpenAI /v1/models when /api/tags returns 404
	mode = "ok"
	ollamaRes := ProbeProvider(context.Background(), &ProviderSecret{
		Provider: Provider{ProviderPreset: "ollama", BaseURL: srv.URL + "/v1", IsLocal: true},
	}, srv.Client())
	if !ollamaRes.OK || len(ollamaRes.ModelsSample) != 2 {
		t.Fatalf("ollama fallback probe failed: %+v", ollamaRes)
	}

	// Anthropic /v1/models 404 -> /v1/messages 400 non-auth -> OK
	mode = "404"
	anthroFB := ProbeProvider(context.Background(), &ProviderSecret{
		Provider: Provider{Protocol: ProtocolAnthropic, BaseURL: srv.URL, IsLocal: true},
		APIKey:   "sk-ant-test",
	}, srv.Client())
	if !anthroFB.OK {
		t.Fatalf("anthropic 404->400 fallback should succeed: %+v", anthroFB)
	}

	// Anthropic 401 -> !OK
	mode = "401"
	if res := ProbeProvider(context.Background(), &ProviderSecret{
		Provider: Provider{Protocol: ProtocolAnthropic, BaseURL: srv.URL, IsLocal: true},
	}, srv.Client()); res.OK || res.StatusCode != 401 {
		t.Fatalf("expected anthropic 401 failure, got %+v", res)
	}

	// Anthropic 500 -> !OK
	mode = "500"
	if res := ProbeProvider(context.Background(), &ProviderSecret{
		Provider: Provider{Protocol: ProtocolAnthropic, BaseURL: srv.URL, IsLocal: true},
	}, srv.Client()); res.OK || res.StatusCode != 500 {
		t.Fatalf("expected anthropic 500 failure, got %+v", res)
	}
}

func TestDiscoverPayloadParsingAndHelpers(t *testing.T) {
	// Empty, bad JSON, primitive JSON, object without list
	if _, err := parseDiscoveredModelsPayload(nil); err == nil {
		t.Fatalf("empty body should error")
	}
	if _, err := parseDiscoveredModelsPayload([]byte(`{bad`)); err == nil {
		t.Fatalf("bad json should error")
	}
	if _, err := parseDiscoveredModelsPayload([]byte(`"just-a-string"`)); err == nil {
		t.Fatalf("primitive json should error")
	}
	if _, err := parseDiscoveredModelsPayload([]byte(`{"foo":"bar"}`)); err == nil {
		t.Fatalf("object without data/models/items should error")
	}

	// Rich object via "items" key + duplicates + non-object + rich capabilities
	payload := `{
		"items": [
			"models/gemini-2.5-pro",
			"gemini-2.5-pro",
			"",
			123,
			{},
			{
				"id": "openrouter/claude-sonnet-4",
				"displayName": "Claude Sonnet 4",
				"owned_by": "anthropic",
				"context_length": 200000,
				"max_output_tokens": 8192,
				"supported_parameters": ["tools", "reasoning"],
				"supportedGenerationMethods": ["embedContent"],
				"architecture": {"input_modalities": ["text", "image"]},
				"pricing": {"prompt": "0.003"}
			}
		]
	}`
	models, err := parseDiscoveredModelsPayload([]byte(payload))
	if err != nil || len(models) != 2 {
		t.Fatalf("parseDiscoveredModelsPayload failed: len=%d err=%v", len(models), err)
	}
	m1 := models[1]
	if m1.ContextWindow != 200000 || m1.MaxOutputTokens != 8192 || m1.Pricing == nil {
		t.Fatalf("unexpected m1 metadata: %+v", m1)
	}
	if m1.Capabilities["tools"] != true || m1.Capabilities["reasoning"] != true || m1.Capabilities["embedding"] != true || m1.Capabilities["vision"] != true {
		t.Fatalf("unexpected m1 capabilities: %+v", m1.Capabilities)
	}

	// firstPositiveInt with int and json.Number
	if v := firstPositiveInt(map[string]any{"a": 42}, "a"); v != 42 {
		t.Fatalf("firstPositiveInt int = %d", v)
	}
	if v := firstPositiveInt(map[string]any{"a": json.Number("128")}, "a"); v != 128 {
		t.Fatalf("firstPositiveInt json.Number = %d", v)
	}

	// buildDiscoverCandidateURLs literal # and Gemini
	urls := buildDiscoverCandidateURLs("https://x.com/models#", nil, ProtocolOpenAI, "")
	if len(urls) != 1 || urls[0] != "https://x.com/models" {
		t.Fatalf("literal # discover URL = %v", urls)
	}
	gURLs := buildDiscoverCandidateURLs("https://generativelanguage.googleapis.com", nil, ProtocolGemini, "gemini")
	if len(gURLs) != 1 || !strings.HasSuffix(gURLs[0], "/v1beta/models") {
		t.Fatalf("gemini discover URL = %v", gURLs)
	}
}

func TestStorePG17_ProbeAliasTestProviderAndDiscoverOptions(t *testing.T) {
	pool := openTestPGPool(t)
	ctx := context.Background()
	vault := newTestVault(t)
	store, err := NewStore(pool, vault)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	orgID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO organizations (id, slug, name, mode, base_currency)
		VALUES ($1, $2, 'Probe Test Org', 'enterprise', 'USD')
	`, orgID, "gw-probe-"+orgID[:8]); err != nil {
		t.Fatalf("insert org: %v", err)
	}
	t.Cleanup(func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM organizations WHERE id = $1`, orgID)
	})

	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/models") {
			_, _ = w.Write([]byte(`{"data":[{"id":"gpt-4o-mini"}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"id":"chatcmpl-1","choices":[{"message":{"content":"ok"}}]}`))
	}))
	defer okSrv.Close()

	failSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"message":"bad key"}}`))
	}))
	defer failSrv.Close()

	pOK, err := store.CreateProvider(ctx, CreateProviderInput{
		OrgID: orgID, Slug: "ok-local", Name: "OK Local", Protocol: ProtocolOpenAI,
		BaseURL: okSrv.URL + "/v1", APIKey: "sk-ok", IsLocal: ptr(true),
	})
	if err != nil {
		t.Fatalf("CreateProvider ok: %v", err)
	}
	pFail, err := store.CreateProvider(ctx, CreateProviderInput{
		OrgID: orgID, Slug: "fail-local", Name: "Fail Local", Protocol: ProtocolOpenAI,
		BaseURL: failSrv.URL + "/v1", APIKey: "sk-bad", IsLocal: ptr(true),
	})
	if err != nil {
		t.Fatalf("CreateProvider fail: %v", err)
	}

	// Store.TestProvider (healthy + unhealthy + missing)
	if _, err := store.TestProvider(ctx, orgID, uuid.NewString()); err == nil {
		t.Fatalf("TestProvider missing should fail")
	}
	trOK, err := store.TestProvider(ctx, orgID, pOK.ID)
	if err != nil || !trOK.OK {
		t.Fatalf("TestProvider ok failed: %+v err=%v", trOK, err)
	}
	trFail, err := store.TestProvider(ctx, orgID, pFail.ID)
	if err != nil || trFail.OK {
		t.Fatalf("TestProvider fail unexpected: %+v err=%v", trFail, err)
	}

	// Store.ProbeModel missing provider & failed probe persists error
	if _, err := store.ProbeModel(ctx, orgID, uuid.NewString(), "m"); err == nil {
		t.Fatalf("ProbeModel missing should fail")
	}
	pmFail, _ := store.ProbeModel(ctx, orgID, pFail.ID, "")
	if pmFail.OK {
		t.Fatalf("expected failed ProbeModel")
	}

	// Store.DiscoverModelsWithOptions(persist=false) & missing provider
	if _, err := store.DiscoverModelsWithOptions(ctx, orgID, uuid.NewString(), false); err == nil {
		t.Fatalf("DiscoverModels missing should fail")
	}
	discRes, err := store.DiscoverModelsWithOptions(ctx, orgID, pOK.ID, false)
	if err != nil || len(discRes.Models) != 1 {
		t.Fatalf("DiscoverModelsWithOptions(persist=false) failed: %+v err=%v", discRes, err)
	}

	// Store.ProbeAlias: empty alias, missing alias, multi-hop (primary OK + fallback by slug failing) + legacy fallback alias
	if _, err := store.ProbeAlias(ctx, orgID, ""); err == nil {
		t.Fatalf("ProbeAlias empty should fail")
	}
	if _, err := store.ProbeAlias(ctx, orgID, "missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("ProbeAlias missing = %v", err)
	}
	if _, err := store.UpsertAlias(ctx, UpsertAliasInput{
		OrgID:         orgID,
		Alias:         "chain-alias",
		ProviderID:    pOK.ID,
		UpstreamModel: "gpt-4o-mini",
		FallbackChain: []FallbackTarget{{ProviderSlug: "fail-local", Model: "gpt-4o-mini"}},
	}); err != nil {
		t.Fatalf("UpsertAlias chain: %v", err)
	}
	aliasRes, err := store.ProbeAlias(ctx, orgID, "chain-alias")
	if err != nil || !aliasRes.OK || aliasRes.TotalHops != 2 || aliasRes.ReachableCount != 1 {
		t.Fatalf("ProbeAlias chain unexpected: %+v err=%v", aliasRes, err)
	}

	// Legacy fallback_provider_id + fallback_model path
	if _, err := store.UpsertAlias(ctx, UpsertAliasInput{
		OrgID:              orgID,
		Alias:              "legacy-alias",
		ProviderID:         pOK.ID,
		UpstreamModel:      "gpt-4o-mini",
		FallbackProviderID: ptr(pFail.ID),
		FallbackModel:      ptr("gpt-4o-mini"),
	}); err != nil {
		t.Fatalf("UpsertAlias legacy: %v", err)
	}
	legRes, err := store.ProbeAlias(ctx, orgID, "legacy-alias")
	if err != nil || legRes.TotalHops != 2 || legRes.ReachableCount != 1 {
		t.Fatalf("ProbeAlias legacy unexpected: %+v err=%v", legRes, err)
	}
}
