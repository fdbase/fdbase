package llmproviders

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

const (
	defaultProviderProbeTimeout = 20 * time.Second
)

// NetworkPolicyConfig carries SSRF and timeout settings for gateway outbound HTTP requests
// (proxy, direct client, probe, and model discovery).
type NetworkPolicyConfig struct {
	AllowPrivateLAN bool
	BlockedPorts    []int
	ProbeTimeout    time.Duration
	DiscoverTimeout time.Duration
	DraftMode       bool
}

func (c NetworkPolicyConfig) ProbeTimeoutOrDefault() time.Duration {
	if c.ProbeTimeout > 0 {
		return c.ProbeTimeout
	}
	return defaultProviderProbeTimeout
}

func (c NetworkPolicyConfig) DiscoverTimeoutOrDefault() time.Duration {
	if c.DiscoverTimeout > 0 {
		return c.DiscoverTimeout
	}
	return defaultProviderProbeTimeout
}

func (c NetworkPolicyConfig) PolicyFor(isLocal bool) netsec.Policy {
	if c.DraftMode {
		return netsec.PolicyForDraftProvider(isLocal, c.AllowPrivateLAN, c.BlockedPorts...)
	}
	return netsec.PolicyForProvider(isLocal, c.AllowPrivateLAN, c.BlockedPorts...)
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
		}, NewError(ErrCodeSSRFBlocked, "draft probe cannot reference a stored provider_id").
			WithDetail("Supply a plaintext api_key in draft mode, or call the saved provider probe endpoint.")
	}
	draftPolicy := policyCfg
	draftPolicy.DraftMode = true
	return ProbeModel(ctx, ProbeRequest{
		Protocol:     in.Protocol,
		BaseURL:      in.BaseURL,
		APIKey:       in.APIKey,
		AuthMode:     in.AuthMode,
		Model:        in.Model,
		IsLocal:      in.IsLocal,
		ExtraHeaders: in.ExtraHeaders,
	}, draftPolicy, nil)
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
		}, NewError(ErrCodeInvalidAPI, fmt.Sprintf("unsupported protocol %q", req.Protocol))
	}

	rawBase := strings.TrimSpace(req.BaseURL)
	if rawBase == "" {
		return ProbeModelResult{
			OK:           false,
			Protocol:     protocol,
			HealthStatus: HealthStatusUnhealthy,
			ErrorCode:    ErrCodeInvalidBaseURL,
			Message:      "base_url is required",
		}, NewError(ErrCodeInvalidBaseURL, "base_url is required")
	}

	if err := ValidateExtraHeaders(req.ExtraHeaders); err != nil {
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
		}, NewError(ErrCodeInvalidModel, "model is required for probe")
	}

	targetURL, payload, err := buildProbePayload(rawBase, protocol, model)
	if err != nil {
		ge, _ := AsError(err)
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

	policy := policyCfg.PolicyFor(req.IsLocal)
	if _, err := policy.ValidateURL(targetURL); err != nil {
		ge := MapNetsecError(err, true)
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

	timeout := policyCfg.ProbeTimeoutOrDefault()
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	client := httpClient
	if client == nil {
		client = netsec.NewSafeHTTPClient(policy, timeout)
		client.CheckRedirect = netsec.SameOriginCheckRedirect(netsec.DefaultMaxRedirects)
	}

	httpReq, err := http.NewRequestWithContext(probeCtx, http.MethodPost, targetURL, bytes.NewReader(payload))
	if err != nil {
		ge := NewError(ErrCodeInvalidBaseURL, "failed to construct probe request").WithCause(err)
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
	ApplyExtraHeaders(httpReq.Header, req.ExtraHeaders)
	ApplyUpstreamAuthHeaders(httpReq.Header, protocol, req.AuthMode, FirstAPIKey(req.APIKey))

	start := time.Now()
	resp, err := client.Do(httpReq)
	latency := time.Since(start).Milliseconds()
	if err != nil {
		ge := MapNetsecError(err, true)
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
		ge := MapNetsecError(readErr, true)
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

	ge := ClassifyUpstreamProbeHTTPError(resp.StatusCode, body, true)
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

func buildProbePayload(baseURL, protocol, model string) (string, []byte, error) {
	switch protocol {
	case ProtocolOpenAI:
		targetURL := BuildProviderEndpointURL(baseURL, ProtocolOpenAI, "/chat/completions", "")
		payload, _ := json.Marshal(map[string]any{
			"model":      model,
			"max_tokens": 1,
			"messages": []map[string]string{
				{"role": "user", "content": "hi"},
			},
		})
		return targetURL, payload, nil

	case ProtocolOpenAIResponses:
		targetURL := BuildProviderEndpointURL(baseURL, ProtocolOpenAIResponses, "/responses", "")
		payload, _ := json.Marshal(map[string]any{
			"model":             model,
			"max_output_tokens": 16,
			"input":             "hi",
		})
		return targetURL, payload, nil

	case ProtocolAnthropic:
		targetURL := BuildProviderEndpointURL(baseURL, ProtocolAnthropic, "/messages", "")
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
		targetURL := BuildProviderEndpointURL(baseURL, ProtocolGemini, suffix, "")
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
		return "", nil, NewError(ErrCodeInvalidAPI, fmt.Sprintf("probe does not support protocol %q yet", protocol))
	}
}

// BuildProviderEndpointURL resolves baseURL + suffix while supporting:
//   - trailing '#' literal endpoint marker (disables suffix appending, per §4.1)
//   - Anthropic automatic /v1 deduplication
//   - Gemini /v1beta default prefix when omitted
func BuildProviderEndpointURL(baseURL, protocol, suffix, rawQuery string) string {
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

func FirstAPIKey(raw string) string {
	keys := SplitAPIKeys(raw)
	if len(keys) == 0 {
		return ""
	}
	return keys[0]
}

func ApplyUpstreamAuthHeaders(h http.Header, protocol, authMode, apiKey string) {
	if strings.EqualFold(strings.TrimSpace(authMode), AuthModeNone) {
		return
	}
	switch NormalizeProtocol(protocol) {
	case ProtocolAnthropic:
		if apiKey != "" {
			h.Set("x-api-key", apiKey)
		}
		if h.Get("anthropic-version") == "" {
			h.Set("anthropic-version", DefaultAnthropicVersion)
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

func ApplyExtraHeaders(dst http.Header, extra map[string]string) {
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

func ValidateExtraHeaders(headers map[string]string) error {
	for k, v := range headers {
		if strings.TrimSpace(k) == "" || strings.ContainsAny(k, "\r\n:") {
			return NewError(ErrCodeInvalidHeaders, fmt.Sprintf("invalid header name %q", k))
		}
		if strings.ContainsAny(v, "\r\n") {
			return NewError(ErrCodeInvalidHeaders, fmt.Sprintf("invalid header value for %q", k))
		}
	}
	return nil
}

func MapNetsecError(err error, isProbe bool) *Error {
	switch {
	case errors.Is(err, netsec.ErrSSRFBlocked):
		return NewError(ErrCodeSSRFBlocked, "upstream target blocked by SSRF policy").
			WithDetail(err.Error()).
			WithCause(err)
	case errors.Is(err, netsec.ErrCrossOriginRedirect), errors.Is(err, netsec.ErrTooManyRedirects):
		return NewError(ErrCodeProbeRedirect, "upstream redirect blocked (cross-origin or too many hops)").
			WithDetail(err.Error()).
			WithCause(err)
	case errors.Is(err, netsec.ErrBodyTooLarge):
		code := ErrCodeDiscoverBodyTooLarge
		msg := "upstream discovery response exceeded 4 MiB safety limit"
		if isProbe {
			code = ErrCodeProbeBodyTooLarge
			msg = "upstream probe response exceeded 1 MiB safety limit"
		}
		return NewError(code, msg).WithDetail(err.Error()).WithCause(err)
	case errors.Is(err, netsec.ErrInvalidURL):
		return NewError(ErrCodeInvalidBaseURL, "invalid upstream URL").
			WithDetail(err.Error()).
			WithCause(err)
	case errors.Is(err, context.DeadlineExceeded) || isTimeoutError(err):
		return NewError(ErrCodeProbeTimeout, "upstream request timed out").
			WithDetail(err.Error()).
			WithCause(err)
	default:
		return NewError(ErrCodeProbeFailed, "upstream request failed").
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

func ClassifyUpstreamProbeHTTPError(status int, body []byte, isProbe bool) *Error {
	msg := extractProbeErrorMessage(status, body)
	lower := strings.ToLower(string(body))

	if status == http.StatusUnauthorized || status == http.StatusForbidden || isAuthErrorBody(body) {
		return NewError(ErrCodeAuthInvalid, msg).
			WithParams(map[string]any{"status": status}).
			WithDetail(msg)
	}
	if status == http.StatusTooManyRequests {
		return NewError(ErrCodeRateLimited, msg).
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
		return NewError(ErrCodeModelNotFound, msg).
			WithParams(map[string]any{"status": status}).
			WithDetail(msg)
	}
	if isProbe {
		return NewError(ErrCodeProbeHTTP, msg).
			WithParams(map[string]any{"status": status}).
			WithDetail(msg)
	}
	return NewError(ErrCodeDiscoverHTTP, msg).
		WithParams(map[string]any{"status": status}).
		WithDetail(msg)
}
