package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

const (
	defaultProviderProbeTimeout  = 20 * time.Second
	maxProviderProbeModelsSample = 10
)

// NetworkPolicyConfig carries SSRF and timeout settings for gateway outbound HTTP requests
// (proxy, direct client, probe, and model discovery).
type NetworkPolicyConfig struct {
	AllowPrivateLAN bool
	BlockedPorts    []int
	ProbeTimeout    time.Duration
	DiscoverTimeout time.Duration
}

func (c NetworkPolicyConfig) probeTimeout() time.Duration {
	if c.ProbeTimeout > 0 {
		return c.ProbeTimeout
	}
	return defaultProviderProbeTimeout
}

func (c NetworkPolicyConfig) discoverTimeout() time.Duration {
	if c.DiscoverTimeout > 0 {
		return c.DiscoverTimeout
	}
	return defaultProviderProbeTimeout
}

func (c NetworkPolicyConfig) policyFor(isLocal bool) netsec.Policy {
	return netsec.PolicyForProvider(isLocal, c.AllowPrivateLAN, c.BlockedPorts...)
}

// ProviderTestResult reports live connectivity, latency, and discovered model samples
// from Store.TestProvider (legacy endpoint compatibility).
type ProviderTestResult struct {
	OK           bool     `json:"ok"`
	LatencyMS    int64    `json:"latency_ms"`
	StatusCode   int      `json:"status_code"`
	ModelsSample []string `json:"models_sample"`
	Message      string   `json:"message"`
}

// ProbeDraftInput defines parameters for probing an unsaved draft provider configuration.
//
// Security invariant (SSRF credential exfiltration guard):
// Draft probing ONLY accepts plaintext API keys from the request body and NEVER accepts
// a stored provider_id to combine with an arbitrary URL. If ProviderID is populated,
// ProbeDraft unconditionally rejects the request with ErrCodeSSRFBlocked.
type ProbeDraftInput struct {
	ProviderID   string            `json:"provider_id,omitempty"` // Forbidden in draft mode; non-empty -> SSRF_BLOCKED
	Protocol     string            `json:"protocol"`
	BaseURL      string            `json:"base_url"`
	APIKey       string            `json:"api_key,omitempty"`
	AuthMode     string            `json:"auth_mode,omitempty"`
	Model        string            `json:"model"`
	IsLocal      bool              `json:"is_local,omitempty"`
	ExtraHeaders map[string]string `json:"extra_headers,omitempty"`
}

// ProbeRequest is the internal control-plane request for executing a minimal real model probe.
type ProbeRequest struct {
	Protocol     string
	BaseURL      string
	APIKey       string
	AuthMode     string
	Model        string
	IsLocal      bool
	ExtraHeaders map[string]string
}

// ProbeModelResult summarizes a real minimal-request model probe.
type ProbeModelResult struct {
	OK           bool   `json:"ok"`
	ProviderID   string `json:"provider_id,omitempty"`
	Protocol     string `json:"protocol"`
	Model        string `json:"model"`
	TargetURL    string `json:"target_url"`
	StatusCode   int    `json:"status_code"`
	LatencyMS    int64  `json:"latency_ms"`
	HealthStatus string `json:"health_status"`
	ErrorCode    string `json:"error_code,omitempty"`
	Message      string `json:"message"`
	Detail       string `json:"detail,omitempty"`
}

// ProbeDraft executes a minimal real inference probe for an unsaved draft provider config.
// It strictly forbids referencing a saved provider_id to prevent SSRF credential theft.
func ProbeDraft(ctx context.Context, in ProbeDraftInput, policyCfg NetworkPolicyConfig) (ProbeModelResult, error) {
	if strings.TrimSpace(in.ProviderID) != "" {
		return ProbeModelResult{
				OK:           false,
				HealthStatus: HealthStatusUnhealthy,
				ErrorCode:    ErrCodeSSRFBlocked,
				Message:      "draft probe cannot reference a stored provider_id",
			}, NewGatewayError(ErrCodeSSRFBlocked, "draft probe cannot reference a stored provider_id").
				WithDetail("Supply a plaintext api_key in draft mode, or call the saved provider probe endpoint.")
	}
	return ProbeModel(ctx, ProbeRequest{
		Protocol:     in.Protocol,
		BaseURL:      in.BaseURL,
		APIKey:       in.APIKey,
		AuthMode:     in.AuthMode,
		Model:        in.Model,
		IsLocal:      in.IsLocal,
		ExtraHeaders: in.ExtraHeaders,
	}, policyCfg, nil)
}

// ProbeModel sends a real, minimal-token inference request for the target protocol and model
// through an SSRF-hardened netsec HTTP client (20s timeout, 5 same-origin redirects max, 1 MiB body cap).
func ProbeModel(
	ctx context.Context,
	req ProbeRequest,
	policyCfg NetworkPolicyConfig,
	httpClient *http.Client,
) (ProbeModelResult, error) {
	protocol := NormalizeProtocol(req.Protocol)
	if protocol == "" {
		protocol = ProtocolOpenAI
	}
	if !IsValidProtocol(protocol) {
		return ProbeModelResult{
			OK:           false,
			Protocol:     protocol,
			HealthStatus: HealthStatusUnhealthy,
			ErrorCode:    ErrCodeInvalidAPI,
			Message:      fmt.Sprintf("unsupported protocol %q", req.Protocol),
		}, NewGatewayError(ErrCodeInvalidAPI, fmt.Sprintf("unsupported protocol %q", req.Protocol))
	}

	rawBase := strings.TrimSpace(req.BaseURL)
	if rawBase == "" {
		return ProbeModelResult{
			OK:           false,
			Protocol:     protocol,
			HealthStatus: HealthStatusUnhealthy,
			ErrorCode:    ErrCodeInvalidBaseURL,
			Message:      "base_url is required",
		}, NewGatewayError(ErrCodeInvalidBaseURL, "base_url is required")
	}

	if err := validateExtraHeaders(req.ExtraHeaders); err != nil {
		return ProbeModelResult{
			OK:           false,
			Protocol:     protocol,
			HealthStatus: HealthStatusUnhealthy,
			ErrorCode:    ErrCodeInvalidHeaders,
			Message:      err.Error(),
		}, err
	}

	model := strings.TrimSpace(req.Model)
	if model == "" {
		return ProbeModelResult{
			OK:           false,
			Protocol:     protocol,
			HealthStatus: HealthStatusUnhealthy,
			ErrorCode:    ErrCodeInvalidModel,
			Message:      "model is required for probe",
		}, NewGatewayError(ErrCodeInvalidModel, "model is required for probe")
	}

	targetURL, payload, err := buildProbePayload(rawBase, protocol, model)
	if err != nil {
		ge, _ := AsGatewayError(err)
		code := ErrCodeInvalidBaseURL
		if ge != nil {
			code = ge.Code
		}
		return ProbeModelResult{
			OK:           false,
			Protocol:     protocol,
			Model:        model,
			HealthStatus: HealthStatusUnhealthy,
			ErrorCode:    code,
			Message:      err.Error(),
		}, err
	}

	policy := policyCfg.policyFor(req.IsLocal)
	if _, err := policy.ValidateURL(targetURL); err != nil {
		ge := mapNetsecError(err, true)
		return ProbeModelResult{
			OK:           false,
			Protocol:     protocol,
			Model:        model,
			TargetURL:    targetURL,
			HealthStatus: HealthStatusUnhealthy,
			ErrorCode:    ge.Code,
			Message:      ge.Message,
			Detail:       ge.Detail,
		}, ge
	}

	timeout := policyCfg.probeTimeout()
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	client := httpClient
	if client == nil {
		client = netsec.NewSafeHTTPClient(policy, timeout)
		client.CheckRedirect = netsec.SameOriginCheckRedirect(netsec.DefaultMaxRedirects)
	}

	httpReq, err := http.NewRequestWithContext(probeCtx, http.MethodPost, targetURL, bytes.NewReader(payload))
	if err != nil {
		ge := NewGatewayError(ErrCodeInvalidBaseURL, "failed to construct probe request").WithCause(err)
		return ProbeModelResult{
			OK:           false,
			Protocol:     protocol,
			Model:        model,
			TargetURL:    targetURL,
			HealthStatus: HealthStatusUnhealthy,
			ErrorCode:    ge.Code,
			Message:      ge.Message,
		}, ge
	}

	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")
	httpReq.Header.Set("Accept-Encoding", "identity")
	applyExtraHeaders(httpReq.Header, req.ExtraHeaders)
	applyUpstreamAuthHeaders(httpReq.Header, protocol, req.AuthMode, firstAPIKey(req.APIKey))

	start := time.Now()
	resp, err := client.Do(httpReq)
	latency := time.Since(start).Milliseconds()
	if err != nil {
		ge := mapNetsecError(err, true)
		return ProbeModelResult{
			OK:           false,
			Protocol:     protocol,
			Model:        model,
			TargetURL:    targetURL,
			LatencyMS:    latency,
			HealthStatus: HealthStatusUnhealthy,
			ErrorCode:    ge.Code,
			Message:      ge.Message,
			Detail:       ge.Detail,
		}, ge
	}
	defer resp.Body.Close()

	body, readErr := netsec.ReadBodyCapped(resp.Body, netsec.MaxProbeBodyBytes)
	latency = time.Since(start).Milliseconds()
	if readErr != nil {
		ge := mapNetsecError(readErr, true)
		return ProbeModelResult{
			OK:           false,
			Protocol:     protocol,
			Model:        model,
			TargetURL:    targetURL,
			StatusCode:   resp.StatusCode,
			LatencyMS:    latency,
			HealthStatus: HealthStatusUnhealthy,
			ErrorCode:    ge.Code,
			Message:      ge.Message,
			Detail:       ge.Detail,
		}, ge
	}

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return ProbeModelResult{
			OK:           true,
			Protocol:     protocol,
			Model:        model,
			TargetURL:    targetURL,
			StatusCode:   resp.StatusCode,
			LatencyMS:    latency,
			HealthStatus: HealthStatusHealthy,
			Message:      fmt.Sprintf("Model %s responded in %dms", model, latency),
		}, nil
	}

	ge := classifyUpstreamProbeHTTPError(resp.StatusCode, body, true)
	health := HealthStatusUnhealthy
	if resp.StatusCode == http.StatusTooManyRequests {
		health = HealthStatusDegraded
	}
	return ProbeModelResult{
		OK:           false,
		Protocol:     protocol,
		Model:        model,
		TargetURL:    targetURL,
		StatusCode:   resp.StatusCode,
		LatencyMS:    latency,
		HealthStatus: health,
		ErrorCode:    ge.Code,
		Message:      ge.Message,
		Detail:       ge.Detail,
	}, ge
}

// ProbeModel loads a saved provider (with decrypted API key and extra_headers in memory),
// executes a real minimal probe, and persists health_status/last_probe_at/last_probe_latency_ms/last_probe_error.
func (s *Store) ProbeModel(ctx context.Context, orgID, providerID, model string) (ProbeModelResult, error) {
	if s == nil || s.pool == nil {
		return ProbeModelResult{}, NewGatewayError(ErrCodeInvalidAPI, "gateway store not initialized")
	}
	sec, err := s.GetProviderDecrypted(ctx, orgID, providerID)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return ProbeModelResult{}, NewGatewayError(ErrCodeProviderNotFound, "provider not found").WithCause(err)
		}
		return ProbeModelResult{}, err
	}

	targetModel := strings.TrimSpace(model)
	if targetModel == "" {
		targetModel = pickDefaultProbeModel(sec.Provider)
	}

	res, probeErr := ProbeModel(ctx, ProbeRequest{
		Protocol:     sec.Provider.Protocol,
		BaseURL:      sec.Provider.BaseURL,
		APIKey:       sec.APIKey,
		AuthMode:     sec.Provider.AuthMode,
		Model:        targetModel,
		IsLocal:      sec.Provider.IsLocal,
		ExtraHeaders: sec.ExtraHeaders,
	}, s.NetworkPolicy(), nil)
	res.ProviderID = sec.Provider.ID

	health := res.HealthStatus
	if !IsValidHealthStatus(health) {
		if res.OK {
			health = HealthStatusHealthy
		} else {
			health = HealthStatusUnhealthy
		}
	}
	probeErrMsg := ""
	if !res.OK {
		if res.ErrorCode != "" {
			probeErrMsg = fmt.Sprintf("[%s] %s", res.ErrorCode, res.Message)
		} else {
			probeErrMsg = res.Message
		}
	}
	_ = s.UpdateProviderProbeHealth(ctx, orgID, sec.Provider.ID, health, int(res.LatencyMS), probeErrMsg)

	return res, probeErr
}

// AliasProbeHopResult reports reachability and latency for one hop (primary or fallback) in a logical alias route.
type AliasProbeHopResult struct {
	HopIndex     int    `json:"hop_index"`
	Role         string `json:"role"` // "primary" | "fallback"
	ProviderID   string `json:"provider_id,omitempty"`
	ProviderName string `json:"provider_name,omitempty"`
	Model        string `json:"model"`
	OK           bool   `json:"ok"`
	LatencyMS    int64  `json:"latency_ms"`
	StatusCode   int    `json:"status_code,omitempty"`
	ErrorCode    string `json:"error_code,omitempty"`
	Message      string `json:"message,omitempty"`
}

// ProbeAliasResult reports end-to-end health of a logical alias route across its primary and fallback chain.
type ProbeAliasResult struct {
	Alias           string                `json:"alias"`
	OK              bool                  `json:"ok"`
	ReachableCount  int                   `json:"reachable_count"`
	TotalHops       int                   `json:"total_hops"`
	TotalLatencyMS  int64                 `json:"total_latency_ms"`
	RoutingStrategy string                `json:"routing_strategy"`
	Hops            []AliasProbeHopResult `json:"hops"`
}

// ProbeAlias tests the primary model and every configured fallback hop of a logical model alias.
func (s *Store) ProbeAlias(ctx context.Context, orgID, aliasName string) (ProbeAliasResult, error) {
	if s == nil || s.pool == nil {
		return ProbeAliasResult{}, NewGatewayError(ErrCodeInvalidAPI, "gateway store not initialized")
	}
	aliasName = strings.ToLower(strings.TrimSpace(aliasName))
	if aliasName == "" {
		return ProbeAliasResult{}, NewGatewayError(ErrCodeInvalidAPI, "alias is required")
	}

	aliases, err := s.ListAliases(ctx, orgID)
	if err != nil {
		return ProbeAliasResult{}, err
	}
	var target *ModelAlias
	for i := range aliases {
		if strings.EqualFold(aliases[i].Alias, aliasName) {
			target = &aliases[i]
			break
		}
	}
	if target == nil {
		return ProbeAliasResult{}, ErrNotFound
	}

	providers, _ := s.ListProviders(ctx, orgID)
	provByID := make(map[string]Provider, len(providers))
	provBySlug := make(map[string]Provider, len(providers))
	for _, p := range providers {
		provByID[p.ID] = p
		provBySlug[strings.ToLower(strings.TrimSpace(p.Slug))] = p
	}

	type hopSpec struct {
		role       string
		providerID string
		model      string
	}
	specs := []hopSpec{
		{role: "primary", providerID: target.ProviderID, model: target.UpstreamModel},
	}
	for _, fb := range target.FallbackChain {
		pid := strings.TrimSpace(fb.ProviderID)
		if pid == "" && strings.TrimSpace(fb.ProviderSlug) != "" {
			if matched, ok := provBySlug[strings.ToLower(strings.TrimSpace(fb.ProviderSlug))]; ok {
				pid = matched.ID
			}
		}
		if pid != "" && strings.TrimSpace(fb.Model) != "" {
			specs = append(specs, hopSpec{role: "fallback", providerID: pid, model: strings.TrimSpace(fb.Model)})
		}
	}
	if len(specs) == 1 && target.FallbackProviderID != nil && target.FallbackModel != nil &&
		strings.TrimSpace(*target.FallbackProviderID) != "" && strings.TrimSpace(*target.FallbackModel) != "" {
		specs = append(specs, hopSpec{
			role:       "fallback",
			providerID: strings.TrimSpace(*target.FallbackProviderID),
			model:      strings.TrimSpace(*target.FallbackModel),
		})
	}

	started := time.Now()
	totalCtx, cancel := context.WithTimeout(ctx, 18*time.Second)
	defer cancel()

	out := ProbeAliasResult{
		Alias:           target.Alias,
		RoutingStrategy: target.RoutingStrategy,
		TotalHops:       len(specs),
		Hops:            make([]AliasProbeHopResult, 0, len(specs)),
	}

	for idx, sp := range specs {
		hop := AliasProbeHopResult{
			HopIndex:   idx,
			Role:       sp.role,
			ProviderID: sp.providerID,
			Model:      sp.model,
		}
		if p, ok := provByID[sp.providerID]; ok {
			hop.ProviderName = p.Name
			if hop.ProviderName == "" {
				hop.ProviderName = p.Slug
			}
		}
		hopCtx, hopCancel := context.WithTimeout(totalCtx, 8*time.Second)
		probeRes, probeErr := s.ProbeModel(hopCtx, orgID, sp.providerID, sp.model)
		hopCancel()
		hop.LatencyMS = probeRes.LatencyMS
		hop.StatusCode = probeRes.StatusCode
		hop.ErrorCode = probeRes.ErrorCode
		if probeErr == nil && probeRes.OK {
			hop.OK = true
			hop.Message = probeRes.Message
			out.ReachableCount++
		} else {
			hop.OK = false
			if probeRes.Message != "" {
				hop.Message = probeRes.Message
			} else if probeErr != nil {
				hop.Message = probeErr.Error()
			}
		}
		out.Hops = append(out.Hops, hop)
	}

	out.OK = out.ReachableCount > 0
	out.TotalLatencyMS = time.Since(started).Milliseconds()
	return out, nil
}

func pickDefaultProbeModel(p Provider) string {
	for _, dm := range p.DiscoveredModels {
		if strings.TrimSpace(dm.ID) != "" {
			return strings.TrimSpace(dm.ID)
		}
	}
	if preset, ok := lookupPresetOrCatalog(p.ProviderPreset); ok && len(preset.SampleModels) > 0 {
		return preset.SampleModels[0]
	}
	if preset, ok := lookupPresetOrCatalog(p.Slug); ok && len(preset.SampleModels) > 0 {
		return preset.SampleModels[0]
	}
	switch NormalizeProtocol(p.Protocol) {
	case ProtocolAnthropic:
		return "claude-haiku-4-5"
	case ProtocolGemini:
		return "gemini-2.5-flash"
	default:
		return "gpt-4.1-mini"
	}
}

func buildProbePayload(baseURL, protocol, model string) (string, []byte, error) {
	switch protocol {
	case ProtocolOpenAI:
		targetURL := buildProviderEndpointURL(baseURL, ProtocolOpenAI, "/chat/completions", "")
		payload, _ := json.Marshal(map[string]any{
			"model":      model,
			"max_tokens": 1,
			"messages": []map[string]string{
				{"role": "user", "content": "hi"},
			},
		})
		return targetURL, payload, nil

	case ProtocolOpenAIResponses:
		targetURL := buildProviderEndpointURL(baseURL, ProtocolOpenAIResponses, "/responses", "")
		payload, _ := json.Marshal(map[string]any{
			"model":             model,
			"max_output_tokens": 16,
			"input":             "hi",
		})
		return targetURL, payload, nil

	case ProtocolAnthropic:
		targetURL := buildProviderEndpointURL(baseURL, ProtocolAnthropic, "/messages", "")
		payload, _ := json.Marshal(map[string]any{
			"model":      model,
			"max_tokens": 1,
			"messages": []map[string]string{
				{"role": "user", "content": "hi"},
			},
		})
		return targetURL, payload, nil

	case ProtocolGemini:
		cleanModel := strings.TrimPrefix(model, "models/")
		suffix := "/models/" + url.PathEscape(cleanModel) + ":generateContent"
		targetURL := buildProviderEndpointURL(baseURL, ProtocolGemini, suffix, "")
		payload, _ := json.Marshal(map[string]any{
			"contents": []map[string]any{
				{
					"role":  "user",
					"parts": []map[string]string{{"text": "hi"}},
				},
			},
			"generationConfig": map[string]any{
				"maxOutputTokens": 1,
			},
		})
		return targetURL, payload, nil

	default:
		return "", nil, NewGatewayError(ErrCodeInvalidAPI, fmt.Sprintf("probe does not support protocol %q yet", protocol))
	}
}

// buildProviderEndpointURL resolves baseURL + suffix while supporting:
//   - trailing '#' literal endpoint marker (disables suffix appending, per §4.1)
//   - Anthropic automatic /v1 deduplication
//   - Gemini /v1beta default prefix when omitted
func buildProviderEndpointURL(baseURL, protocol, suffix, rawQuery string) string {
	trimmed := strings.TrimSpace(baseURL)
	if strings.HasSuffix(trimmed, "#") {
		literal := strings.TrimSuffix(trimmed, "#")
		if rawQuery != "" {
			if strings.Contains(literal, "?") {
				return literal + "&" + rawQuery
			}
			return literal + "?" + rawQuery
		}
		return literal
	}
	base := strings.TrimRight(trimmed, "/")
	if suffix != "" && !strings.HasPrefix(suffix, "/") {
		suffix = "/" + suffix
	}
	switch NormalizeProtocol(protocol) {
	case ProtocolAnthropic:
		// Prevent duplicated /v1/v1/messages when user enters https://api.anthropic.com/v1
		if strings.HasSuffix(base, "/v1") && strings.HasPrefix(suffix, "/v1/") {
			suffix = strings.TrimPrefix(suffix, "/v1")
		} else if !strings.HasSuffix(base, "/v1") && !strings.HasPrefix(suffix, "/v1/") && suffix != "/v1" {
			base += "/v1"
		}
	case ProtocolGemini:
		if !strings.HasSuffix(base, "/v1beta") && !strings.HasSuffix(base, "/v1") &&
			!strings.HasPrefix(suffix, "/v1beta/") && !strings.HasPrefix(suffix, "/v1/") {
			base += "/v1beta"
		}
	}
	target := base + suffix
	if rawQuery != "" {
		if strings.Contains(target, "?") {
			target += "&" + rawQuery
		} else {
			target += "?" + rawQuery
		}
	}
	return target
}

func firstAPIKey(raw string) string {
	keys := SplitAPIKeys(raw)
	if len(keys) == 0 {
		return ""
	}
	return keys[0]
}

func applyUpstreamAuthHeaders(h http.Header, protocol, authMode, apiKey string) {
	if strings.EqualFold(strings.TrimSpace(authMode), AuthModeNone) {
		return
	}
	switch NormalizeProtocol(protocol) {
	case ProtocolAnthropic:
		if apiKey != "" {
			h.Set("x-api-key", apiKey)
		}
		if h.Get("anthropic-version") == "" {
			h.Set("anthropic-version", defaultAnthropicVersion)
		}
	case ProtocolGemini:
		if apiKey != "" {
			h.Set("x-goog-api-key", apiKey)
		}
	default:
		if apiKey != "" {
			h.Set("Authorization", "Bearer "+apiKey)
		}
	}
}

func applyExtraHeaders(dst http.Header, extra map[string]string) {
	for k, v := range extra {
		ck := strings.TrimSpace(k)
		if ck == "" {
			continue
		}
		lk := strings.ToLower(ck)
		if lk == "host" || lk == "content-length" || lk == "transfer-encoding" {
			continue
		}
		dst.Set(ck, v)
	}
}

func validateExtraHeaders(headers map[string]string) error {
	for k, v := range headers {
		if strings.TrimSpace(k) == "" || strings.ContainsAny(k, "\r\n:") {
			return NewGatewayError(ErrCodeInvalidHeaders, fmt.Sprintf("invalid header name %q", k))
		}
		if strings.ContainsAny(v, "\r\n") {
			return NewGatewayError(ErrCodeInvalidHeaders, fmt.Sprintf("invalid header value for %q", k))
		}
	}
	return nil
}

func mapNetsecError(err error, isProbe bool) *GatewayError {
	switch {
	case errors.Is(err, netsec.ErrSSRFBlocked):
		return NewGatewayError(ErrCodeSSRFBlocked, "upstream target blocked by SSRF policy").
			WithDetail(err.Error()).
			WithCause(err)
	case errors.Is(err, netsec.ErrCrossOriginRedirect), errors.Is(err, netsec.ErrTooManyRedirects):
		return NewGatewayError(ErrCodeProbeRedirect, "upstream redirect blocked (cross-origin or too many hops)").
			WithDetail(err.Error()).
			WithCause(err)
	case errors.Is(err, netsec.ErrBodyTooLarge):
		code := ErrCodeDiscoverBodyTooLarge
		msg := "upstream discovery response exceeded 4 MiB safety limit"
		if isProbe {
			code = ErrCodeProbeBodyTooLarge
			msg = "upstream probe response exceeded 1 MiB safety limit"
		}
		return NewGatewayError(code, msg).WithDetail(err.Error()).WithCause(err)
	case errors.Is(err, netsec.ErrInvalidURL):
		return NewGatewayError(ErrCodeInvalidBaseURL, "invalid upstream URL").
			WithDetail(err.Error()).
			WithCause(err)
	case errors.Is(err, context.DeadlineExceeded) || isTimeoutError(err):
		return NewGatewayError(ErrCodeProbeTimeout, "upstream request timed out").
			WithDetail(err.Error()).
			WithCause(err)
	default:
		return NewGatewayError(ErrCodeProbeFailed, "upstream request failed").
			WithDetail(err.Error()).
			WithCause(err)
	}
}

func isTimeoutError(err error) bool {
	if err == nil {
		return false
	}
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return true
	}
	return strings.Contains(strings.ToLower(err.Error()), "timeout")
}

func classifyUpstreamProbeHTTPError(status int, body []byte, isProbe bool) *GatewayError {
	msg := extractProbeErrorMessage(status, body)
	lower := strings.ToLower(string(body))

	if status == http.StatusUnauthorized || status == http.StatusForbidden || isAuthErrorBody(body) {
		return NewGatewayError(ErrCodeAuthInvalid, msg).
			WithParams(map[string]any{"status": status}).
			WithDetail(msg)
	}
	if status == http.StatusTooManyRequests {
		return NewGatewayError(ErrCodeRateLimited, msg).
			WithParams(map[string]any{"status": status}).
			WithDetail(msg)
	}
	if isProbe && (status == http.StatusNotFound ||
		((status == http.StatusBadRequest || status == http.StatusUnprocessableEntity) &&
			(strings.Contains(lower, "model_not_found") ||
				strings.Contains(lower, "model not found") ||
				strings.Contains(lower, "does not exist") ||
				strings.Contains(lower, "unknown model") ||
				strings.Contains(lower, "not_found_error")))) {
		return NewGatewayError(ErrCodeModelNotFound, msg).
			WithParams(map[string]any{"status": status}).
			WithDetail(msg)
	}
	if isProbe {
		return NewGatewayError(ErrCodeProbeHTTP, msg).
			WithParams(map[string]any{"status": status}).
			WithDetail(msg)
	}
	return NewGatewayError(ErrCodeDiscoverHTTP, msg).
		WithParams(map[string]any{"status": status}).
		WithDetail(msg)
}

// --- Legacy TestProvider / ProbeProvider compatibility (upgraded to platform/netsec) ---

// TestProvider probes the real upstream base_url of a configured model provider
// (OpenAI-compatible /models, Anthropic /v1/models with minimal reachability fallback,
// or Ollama /api/tags) using the decrypted API key in control-plane memory through netsec.
func (s *Store) TestProvider(ctx context.Context, orgID, providerID string) (*ProviderTestResult, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: gateway store not initialized", ErrInvalid)
	}
	sec, err := s.GetProviderDecrypted(ctx, orgID, providerID)
	if err != nil {
		return nil, err
	}
	res := ProbeProvider(ctx, &sec, nil)
	health := HealthStatusUnhealthy
	probeErr := res.Message
	if res.OK {
		health = HealthStatusHealthy
		probeErr = ""
	}
	_ = s.UpdateProviderProbeHealth(ctx, orgID, sec.Provider.ID, health, int(res.LatencyMS), probeErr)
	return res, nil
}

// ProbeProvider executes a bounded, netsec SSRF-guarded reachability probe against a decrypted ProviderSecret.
// When httpClient is nil, a dedicated netsec.NewSafeHTTPClient with SameOriginCheckRedirect(5) is created.
func ProbeProvider(ctx context.Context, sec *ProviderSecret, httpClient *http.Client) *ProviderTestResult {
	res := &ProviderTestResult{
		ModelsSample: []string{},
	}
	if sec == nil {
		res.Message = "provider secret is nil"
		return res
	}

	baseURL := strings.TrimSpace(sec.Provider.BaseURL)
	if baseURL == "" {
		res.Message = "provider base_url is empty"
		return res
	}

	policy := netsec.PolicyForProvider(sec.Provider.IsLocal, false)
	parsedBase, err := policy.ValidateURL(strings.TrimSuffix(baseURL, "#"))
	if err != nil {
		if netsec.IsSSRFBlocked(err) {
			res.Message = fmt.Sprintf("ssrf guard: %v", err)
		} else {
			res.Message = fmt.Sprintf("invalid provider base_url %q: %v", baseURL, err)
		}
		return res
	}

	probeCtx, cancel := context.WithTimeout(ctx, defaultProviderProbeTimeout)
	defer cancel()

	client := httpClient
	if client == nil {
		client = netsec.NewSafeHTTPClient(policy, defaultProviderProbeTimeout)
		client.CheckRedirect = netsec.SameOriginCheckRedirect(netsec.DefaultMaxRedirects)
	}

	start := time.Now()
	isOllama := strings.EqualFold(sec.Provider.ProviderPreset, "ollama") ||
		strings.EqualFold(sec.Provider.GatewayRewriteProfile, "ollama") ||
		strings.EqualFold(sec.Provider.Slug, "ollama")
	isAnthropic := strings.EqualFold(sec.Provider.Protocol, ProtocolAnthropic)

	switch {
	case isOllama:
		res = probeOllamaProvider(probeCtx, client, parsedBase, sec)
	case isAnthropic:
		res = probeAnthropicProvider(probeCtx, client, sec)
	default:
		res = probeOpenAIProvider(probeCtx, client, sec)
	}

	res.LatencyMS = time.Since(start).Milliseconds()
	if res.ModelsSample == nil {
		res.ModelsSample = []string{}
	}
	return res
}

func probeOllamaProvider(ctx context.Context, client *http.Client, parsedBase *url.URL, sec *ProviderSecret) *ProviderTestResult {
	tagsURL := fmt.Sprintf("%s://%s/api/tags", parsedBase.Scheme, parsedBase.Host)
	status, body, err := doProbeRequest(ctx, client, http.MethodGet, tagsURL, nil, sec, false)
	if err == nil && status >= 200 && status < 300 {
		models := extractProbeModels(body)
		return &ProviderTestResult{
			OK:           true,
			StatusCode:   status,
			ModelsSample: models,
			Message:      formatProbeSuccessMessage(models),
		}
	}
	return probeOpenAIProvider(ctx, client, sec)
}

func probeOpenAIProvider(ctx context.Context, client *http.Client, sec *ProviderSecret) *ProviderTestResult {
	modelsURL := buildProviderEndpointURL(sec.Provider.BaseURL, ProtocolOpenAI, "/models", "")
	status, body, err := doProbeRequest(ctx, client, http.MethodGet, modelsURL, nil, sec, false)
	if err != nil {
		return &ProviderTestResult{
			OK:           false,
			StatusCode:   status,
			ModelsSample: []string{},
			Message:      classifyProbeNetworkError(err),
		}
	}
	if status >= 200 && status < 300 {
		models := extractProbeModels(body)
		return &ProviderTestResult{
			OK:           true,
			StatusCode:   status,
			ModelsSample: models,
			Message:      formatProbeSuccessMessage(models),
		}
	}
	return &ProviderTestResult{
		OK:           false,
		StatusCode:   status,
		ModelsSample: []string{},
		Message:      extractProbeErrorMessage(status, body),
	}
}

func probeAnthropicProvider(ctx context.Context, client *http.Client, sec *ProviderSecret) *ProviderTestResult {
	modelsURL := buildProviderEndpointURL(sec.Provider.BaseURL, ProtocolAnthropic, "/models", "")
	status, body, err := doProbeRequest(ctx, client, http.MethodGet, modelsURL, nil, sec, true)
	if err != nil {
		return &ProviderTestResult{
			OK:           false,
			StatusCode:   status,
			ModelsSample: []string{},
			Message:      classifyProbeNetworkError(err),
		}
	}
	if status >= 200 && status < 300 {
		models := extractProbeModels(body)
		return &ProviderTestResult{
			OK:           true,
			StatusCode:   status,
			ModelsSample: models,
			Message:      formatProbeSuccessMessage(models),
		}
	}
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		return &ProviderTestResult{
			OK:           false,
			StatusCode:   status,
			ModelsSample: []string{},
			Message:      extractProbeErrorMessage(status, body),
		}
	}

	if status == http.StatusNotFound || status == http.StatusMethodNotAllowed {
		msgURL := buildProviderEndpointURL(sec.Provider.BaseURL, ProtocolAnthropic, "/messages", "")
		probePayload := []byte(`{"model":"__fdbase_probe__","max_tokens":1,"messages":[{"role":"user","content":"ping"}]}`)
		pStatus, pBody, pErr := doProbeRequest(ctx, client, http.MethodPost, msgURL, probePayload, sec, true)
		if pErr != nil {
			return &ProviderTestResult{
				OK:           false,
				StatusCode:   pStatus,
				ModelsSample: []string{},
				Message:      classifyProbeNetworkError(pErr),
			}
		}
		if pStatus >= 200 && pStatus < 300 {
			return &ProviderTestResult{
				OK:           true,
				StatusCode:   pStatus,
				ModelsSample: []string{},
				Message:      "Connected to Anthropic endpoint",
			}
		}
		if pStatus == http.StatusBadRequest && !isAuthErrorBody(pBody) {
			return &ProviderTestResult{
				OK:           true,
				StatusCode:   pStatus,
				ModelsSample: []string{},
				Message:      "Endpoint reachable and API key accepted (model listing unavailable)",
			}
		}
		return &ProviderTestResult{
			OK:           false,
			StatusCode:   pStatus,
			ModelsSample: []string{},
			Message:      extractProbeErrorMessage(pStatus, pBody),
		}
	}

	return &ProviderTestResult{
		OK:           false,
		StatusCode:   status,
		ModelsSample: []string{},
		Message:      extractProbeErrorMessage(status, body),
	}
}

func doProbeRequest(
	ctx context.Context,
	client *http.Client,
	method, targetURL string,
	payload []byte,
	sec *ProviderSecret,
	anthropicHeaders bool,
) (int, []byte, error) {
	var bodyReader io.Reader
	if len(payload) > 0 {
		bodyReader = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(ctx, method, targetURL, bodyReader)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Accept", "application/json")
	if len(payload) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	applyExtraHeaders(req.Header, sec.ExtraHeaders)
	key := firstAPIKey(sec.APIKey)
	if anthropicHeaders {
		req.Header.Set("anthropic-version", defaultAnthropicVersion)
		if key != "" {
			req.Header.Set("x-api-key", key)
		}
	} else if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}

	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()

	body, readErr := netsec.ReadBodyCapped(resp.Body, netsec.MaxProbeBodyBytes)
	if readErr != nil {
		return resp.StatusCode, nil, readErr
	}
	return resp.StatusCode, body, nil
}

func extractProbeModels(body []byte) []string {
	discovered, err := parseDiscoveredModelsPayload(body)
	if err != nil {
		return []string{}
	}
	out := make([]string, 0, min(len(discovered), maxProviderProbeModelsSample))
	for _, m := range discovered {
		if len(out) >= maxProviderProbeModelsSample {
			break
		}
		out = append(out, m.ID)
	}
	return out
}

func formatProbeSuccessMessage(models []string) string {
	if len(models) > 0 {
		return fmt.Sprintf("Connected (%d sample models discovered)", len(models))
	}
	return "Connected"
}

func extractProbeErrorMessage(status int, body []byte) string {
	var envelope struct {
		Error struct {
			Message string `json:"message"`
			Type    string `json:"type"`
		} `json:"error"`
		Message string `json:"message"`
	}
	if json.Unmarshal(body, &envelope) == nil {
		if msg := strings.TrimSpace(envelope.Error.Message); msg != "" {
			return fmt.Sprintf("HTTP %d: %s", status, msg)
		}
		if msg := strings.TrimSpace(envelope.Message); msg != "" {
			return fmt.Sprintf("HTTP %d: %s", status, msg)
		}
	}
	trimmed := strings.TrimSpace(string(body))
	if len(trimmed) > 200 {
		trimmed = trimmed[:200] + "..."
	}
	if trimmed != "" {
		return fmt.Sprintf("HTTP %d: %s", status, trimmed)
	}
	return fmt.Sprintf("HTTP %d %s", status, http.StatusText(status))
}

func isAuthErrorBody(body []byte) bool {
	lower := strings.ToLower(string(body))
	return strings.Contains(lower, "authentication_error") ||
		strings.Contains(lower, "invalid x-api-key") ||
		strings.Contains(lower, "invalid api key") ||
		strings.Contains(lower, "incorrect api key") ||
		strings.Contains(lower, "unauthorized")
}

func classifyProbeNetworkError(err error) string {
	if netsec.IsSSRFBlocked(err) {
		return fmt.Sprintf("ssrf guard: %v", err)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "connection timed out (20s limit)"
	}
	return err.Error()
}
