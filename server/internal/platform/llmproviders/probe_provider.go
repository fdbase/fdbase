package llmproviders

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

const maxProviderProbeModelsSample = 10

// ProbeProviderInput carries the decrypted provider metadata needed to run a legacy
// reachability probe without coupling L2 llmproviders to L1 gateway.ProviderSecret.
type ProbeProviderInput struct {
	Protocol              string
	BaseURL               string
	APIKey                string
	AuthMode              string
	IsLocal               bool
	ProviderPreset        string
	GatewayRewriteProfile string
	Slug                  string
	ExtraHeaders          map[string]string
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

// ProbeProvider executes a bounded, netsec SSRF-guarded reachability probe against a provider target.
// When httpClient is nil, a dedicated netsec.NewSafeHTTPClient with SameOriginCheckRedirect(5) is created.
func ProbeProvider(ctx context.Context, sec *ProbeProviderInput, httpClient *http.Client) *ProviderTestResult {
	res := &ProviderTestResult{
		ModelsSample: []string{},
	}
	if sec == nil {
		res.Message = "provider secret is nil"
		return res
	}

	baseURL := strings.TrimSpace(sec.BaseURL)
	if baseURL == "" {
		res.Message = "provider base_url is empty"
		return res
	}

	policy := netsec.PolicyForProvider(sec.IsLocal, false)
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
	isOllama := strings.EqualFold(sec.ProviderPreset, "ollama") ||
		strings.EqualFold(sec.GatewayRewriteProfile, "ollama") ||
		strings.EqualFold(sec.Slug, "ollama")
	isAnthropic := strings.EqualFold(sec.Protocol, ProtocolAnthropic)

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

func probeOllamaProvider(ctx context.Context, client *http.Client, parsedBase *url.URL, sec *ProbeProviderInput) *ProviderTestResult {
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

func probeOpenAIProvider(ctx context.Context, client *http.Client, sec *ProbeProviderInput) *ProviderTestResult {
	modelsURL := BuildProviderEndpointURL(sec.BaseURL, ProtocolOpenAI, "/models", "")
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

func probeAnthropicProvider(ctx context.Context, client *http.Client, sec *ProbeProviderInput) *ProviderTestResult {
	modelsURL := BuildProviderEndpointURL(sec.BaseURL, ProtocolAnthropic, "/models", "")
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
		msgURL := BuildProviderEndpointURL(sec.BaseURL, ProtocolAnthropic, "/messages", "")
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
	sec *ProbeProviderInput,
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
	ApplyExtraHeaders(req.Header, sec.ExtraHeaders)
	key := FirstAPIKey(sec.APIKey)
	if anthropicHeaders {
		req.Header.Set("anthropic-version", DefaultAnthropicVersion)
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
