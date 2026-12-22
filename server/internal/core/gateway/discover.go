package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

// DiscoveredModel represents a model discovered from an upstream provider's /models or /api/tags
// endpoint, enriched with catalog/inferred capability metadata.
type DiscoveredModel struct {
	ID              string         `json:"id"`
	Name            string         `json:"name,omitempty"`
	OwnedBy         string         `json:"owned_by,omitempty"`
	ContextWindow   int            `json:"context_window,omitempty"`
	MaxOutputTokens int            `json:"max_output_tokens,omitempty"`
	Capabilities    map[string]any `json:"capabilities,omitempty"`
	Pricing         map[string]any `json:"pricing,omitempty"`
}

// DiscoverDraftInput defines parameters for discovering models from an unsaved draft provider.
//
// Security invariant: draft discovery ONLY accepts plaintext API keys from the request body
// and NEVER accepts a stored provider_id to combine with an arbitrary URL.
type DiscoverDraftInput struct {
	ProviderID   string            `json:"provider_id,omitempty"` // Forbidden in draft mode; non-empty -> SSRF_BLOCKED
	PresetSlug   string            `json:"preset_slug,omitempty"`
	Protocol     string            `json:"protocol"`
	BaseURL      string            `json:"base_url"`
	APIKey       string            `json:"api_key,omitempty"`
	AuthMode     string            `json:"auth_mode,omitempty"`
	IsLocal      bool              `json:"is_local,omitempty"`
	ExtraHeaders map[string]string `json:"extra_headers,omitempty"`
}

// DiscoverRequest is the internal control-plane request for upstream model discovery.
type DiscoverRequest struct {
	PresetSlug   string
	Protocol     string
	BaseURL      string
	APIKey       string
	AuthMode     string
	IsLocal      bool
	ExtraHeaders map[string]string
}

// DiscoverModelsResult is the normalized output of DiscoverDraft / DiscoverModels / Store.DiscoverModels.
type DiscoverModelsResult struct {
	OK         bool              `json:"ok"`
	ProviderID string            `json:"provider_id,omitempty"`
	Protocol   string            `json:"protocol"`
	TargetURL  string            `json:"target_url"`
	LatencyMS  int64             `json:"latency_ms"`
	Models     []DiscoveredModel `json:"models"`
}

// DiscoverDraft discovers upstream models for an unsaved draft provider config without
// ever reading saved provider credentials from the database.
func DiscoverDraft(ctx context.Context, in DiscoverDraftInput, policyCfg NetworkPolicyConfig) (DiscoverModelsResult, error) {
	if strings.TrimSpace(in.ProviderID) != "" {
		return DiscoverModelsResult{}, NewGatewayError(ErrCodeSSRFBlocked, "draft discovery cannot reference a stored provider_id").
			WithDetail("Supply a plaintext api_key in draft mode, or call the saved provider discover endpoint.")
	}
	return DiscoverModels(ctx, DiscoverRequest{
		PresetSlug:   in.PresetSlug,
		Protocol:     in.Protocol,
		BaseURL:      in.BaseURL,
		APIKey:       in.APIKey,
		AuthMode:     in.AuthMode,
		IsLocal:      in.IsLocal,
		ExtraHeaders: in.ExtraHeaders,
	}, policyCfg, nil)
}

// DiscoverModels queries an upstream provider's models endpoint through netsec.NewSafeHTTPClient
// (20s timeout, 5 same-origin redirects max, 4 MiB body cap), parses OpenAI {data:[{id}]},
// bare JSON arrays, Google/custom {models:[{id/name}]}, and Ollama /api/tags {models:[{name}]},
// and enriches entries with catalog/inferred capabilities.
func DiscoverModels(
	ctx context.Context,
	req DiscoverRequest,
	policyCfg NetworkPolicyConfig,
	httpClient *http.Client,
) (DiscoverModelsResult, error) {
	protocol := NormalizeProtocol(req.Protocol)
	if protocol == "" {
		protocol = ProtocolOpenAI
	}
	if !IsValidProtocol(protocol) {
		return DiscoverModelsResult{}, NewGatewayError(ErrCodeInvalidAPI, fmt.Sprintf("unsupported protocol %q", req.Protocol))
	}

	rawBase := strings.TrimSpace(req.BaseURL)
	if rawBase == "" {
		return DiscoverModelsResult{}, NewGatewayError(ErrCodeInvalidBaseURL, "base_url is required")
	}
	if err := validateExtraHeaders(req.ExtraHeaders); err != nil {
		return DiscoverModelsResult{}, err
	}

	policy := policyCfg.policyFor(req.IsLocal)
	parsedBase, err := policy.ValidateURL(strings.TrimSuffix(rawBase, "#"))
	if err != nil {
		return DiscoverModelsResult{}, mapNetsecError(err, false)
	}

	timeout := policyCfg.discoverTimeout()
	discCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	client := httpClient
	if client == nil {
		client = netsec.NewSafeHTTPClient(policy, timeout)
		client.CheckRedirect = netsec.SameOriginCheckRedirect(netsec.DefaultMaxRedirects)
	}

	candidateURLs := buildDiscoverCandidateURLs(rawBase, parsedBase, protocol, req.PresetSlug)
	start := time.Now()

	var lastErr error
	for idx, targetURL := range candidateURLs {
		if _, vErr := policy.ValidateURL(targetURL); vErr != nil {
			lastErr = mapNetsecError(vErr, false)
			continue
		}

		httpReq, reqErr := http.NewRequestWithContext(discCtx, http.MethodGet, targetURL, nil)
		if reqErr != nil {
			lastErr = NewGatewayError(ErrCodeInvalidBaseURL, "failed to construct discovery request").WithCause(reqErr)
			continue
		}
		httpReq.Header.Set("Accept", "application/json")
		httpReq.Header.Set("Accept-Encoding", "identity")
		applyExtraHeaders(httpReq.Header, req.ExtraHeaders)
		applyUpstreamAuthHeaders(httpReq.Header, protocol, req.AuthMode, firstAPIKey(req.APIKey))

		resp, doErr := client.Do(httpReq)
		if doErr != nil {
			ge := mapNetsecError(doErr, false)
			// Never fall back to secondary candidate on hard security/timeout errors.
			if ge.Code == ErrCodeSSRFBlocked || ge.Code == ErrCodeProbeRedirect || ge.Code == ErrCodeProbeTimeout {
				return DiscoverModelsResult{}, ge
			}
			lastErr = ge
			continue
		}

		body, readErr := netsec.ReadBodyCapped(resp.Body, netsec.MaxDiscoverBodyBytes)
		_ = resp.Body.Close()
		if readErr != nil {
			return DiscoverModelsResult{}, mapNetsecError(readErr, false)
		}

		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			ge := classifyUpstreamProbeHTTPError(resp.StatusCode, body, false)
			// Try fallback URL (e.g. Ollama /api/tags -> /v1/models) only on 404/405 when another candidate exists.
			if idx+1 < len(candidateURLs) && (resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed) {
				lastErr = ge
				continue
			}
			return DiscoverModelsResult{}, ge
		}

		models, parseErr := parseDiscoveredModelsPayload(body)
		if parseErr != nil {
			if idx+1 < len(candidateURLs) {
				lastErr = parseErr
				continue
			}
			return DiscoverModelsResult{}, parseErr
		}
		if len(models) == 0 {
			if idx+1 < len(candidateURLs) {
				lastErr = NewGatewayError(ErrCodeDiscoverEmpty, "upstream returned an empty model list")
				continue
			}
			return DiscoverModelsResult{}, NewGatewayError(ErrCodeDiscoverEmpty, "upstream returned an empty model list")
		}

		enrichDiscoveredModels(models, req.PresetSlug)
		return DiscoverModelsResult{
			OK:        true,
			Protocol:  protocol,
			TargetURL: targetURL,
			LatencyMS: time.Since(start).Milliseconds(),
			Models:    models,
		}, nil
	}

	if lastErr != nil {
		return DiscoverModelsResult{}, lastErr
	}
	return DiscoverModelsResult{}, NewGatewayError(ErrCodeDiscoverEmpty, "no models discovered from upstream")
}

// DiscoverModels fetches live models for a saved provider and persists discovered_models to PostgreSQL.
func (s *Store) DiscoverModels(ctx context.Context, orgID, providerID string) (DiscoverModelsResult, error) {
	return s.DiscoverModelsWithOptions(ctx, orgID, providerID, true)
}

// DiscoverModelsWithOptions fetches live models for a saved provider and optionally persists them.
func (s *Store) DiscoverModelsWithOptions(ctx context.Context, orgID, providerID string, persist bool) (DiscoverModelsResult, error) {
	if s == nil || s.pool == nil {
		return DiscoverModelsResult{}, NewGatewayError(ErrCodeInvalidAPI, "gateway store not initialized")
	}
	sec, err := s.GetProviderDecrypted(ctx, orgID, providerID)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return DiscoverModelsResult{}, NewGatewayError(ErrCodeProviderNotFound, "provider not found").WithCause(err)
		}
		return DiscoverModelsResult{}, err
	}

	presetSlug := sec.Provider.ProviderPreset
	if presetSlug == "" || presetSlug == "custom" {
		presetSlug = sec.Provider.Slug
	}
	res, err := DiscoverModels(ctx, DiscoverRequest{
		PresetSlug:   presetSlug,
		Protocol:     sec.Provider.Protocol,
		BaseURL:      sec.Provider.BaseURL,
		APIKey:       sec.APIKey,
		AuthMode:     sec.Provider.AuthMode,
		IsLocal:      sec.Provider.IsLocal,
		ExtraHeaders: sec.ExtraHeaders,
	}, s.NetworkPolicy(), nil)
	if err != nil {
		return DiscoverModelsResult{}, err
	}
	res.ProviderID = sec.Provider.ID

	if persist {
		if err := s.UpdateProviderDiscoveredModels(ctx, orgID, sec.Provider.ID, res.Models); err != nil {
			return res, err
		}
	}
	return res, nil
}

func buildDiscoverCandidateURLs(rawBase string, parsedBase *url.URL, protocol, presetSlug string) []string {
	if strings.HasSuffix(strings.TrimSpace(rawBase), "#") {
		return []string{strings.TrimSuffix(strings.TrimSpace(rawBase), "#")}
	}
	isOllama := strings.EqualFold(presetSlug, "ollama") ||
		(parsedBase != nil && parsedBase.Port() == "11434")

	switch protocol {
	case ProtocolAnthropic:
		return []string{buildProviderEndpointURL(rawBase, ProtocolAnthropic, "/models", "")}
	case ProtocolGemini:
		return []string{buildProviderEndpointURL(rawBase, ProtocolGemini, "/models", "")}
	default:
		if isOllama && parsedBase != nil {
			tagsURL := fmt.Sprintf("%s://%s/api/tags", parsedBase.Scheme, parsedBase.Host)
			modelsURL := buildProviderEndpointURL(rawBase, ProtocolOpenAI, "/models", "")
			return []string{tagsURL, modelsURL}
		}
		return []string{buildProviderEndpointURL(rawBase, ProtocolOpenAI, "/models", "")}
	}
}

// parseDiscoveredModelsPayload parses the 4 standard upstream model-listing shapes:
//  1. OpenAI / Anthropic: {"data": [{"id": "...", "owned_by": "...", "display_name": "..."}]}
//  2. Bare JSON array: [{"id": "..."}] or ["model-a", "model-b"]
//  3. Google Gemini / Custom: {"models": [{"name": "models/gemini-2.5-pro", "id": "...", "displayName": "..."}]}
//  4. Ollama /api/tags: {"models": [{"name": "qwen3:32b", "model": "qwen3:32b", "details": {...}}]}
func parseDiscoveredModelsPayload(body []byte) ([]DiscoveredModel, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return nil, NewGatewayError(ErrCodeDiscoverEmpty, "upstream returned an empty response body")
	}

	var anyVal any
	if err := json.Unmarshal(trimmed, &anyVal); err != nil {
		return nil, NewGatewayError(ErrCodeDiscoverNotJSON, "upstream discovery response is not valid JSON").
			WithDetail(err.Error()).
			WithCause(err)
	}

	var rawItems []any
	switch typed := anyVal.(type) {
	case []any:
		rawItems = typed
	case map[string]any:
		if data, ok := typed["data"].([]any); ok {
			rawItems = data
		} else if models, ok := typed["models"].([]any); ok {
			rawItems = models
		} else if items, ok := typed["items"].([]any); ok {
			rawItems = items
		} else {
			return nil, NewGatewayError(ErrCodeDiscoverEmpty, "upstream JSON did not contain data or models list")
		}
	default:
		return nil, NewGatewayError(ErrCodeDiscoverNotJSON, "upstream discovery JSON must be an object or array")
	}

	out := make([]DiscoveredModel, 0, len(rawItems))
	seen := make(map[string]struct{}, len(rawItems))

	for _, raw := range rawItems {
		dm, ok := parseSingleDiscoveredModel(raw)
		if !ok || dm.ID == "" {
			continue
		}
		if _, dup := seen[dm.ID]; dup {
			continue
		}
		seen[dm.ID] = struct{}{}
		out = append(out, dm)
	}
	return out, nil
}

func parseSingleDiscoveredModel(raw any) (DiscoveredModel, bool) {
	switch v := raw.(type) {
	case string:
		id := normalizeDiscoveredModelID(v)
		if id == "" {
			return DiscoveredModel{}, false
		}
		return DiscoveredModel{ID: id}, true

	case map[string]any:
		id := firstNonEmptyString(v, "id", "name", "model")
		id = normalizeDiscoveredModelID(id)
		if id == "" {
			return DiscoveredModel{}, false
		}
		dm := DiscoveredModel{
			ID:      id,
			Name:    firstNonEmptyString(v, "display_name", "displayName", "title"),
			OwnedBy: firstNonEmptyString(v, "owned_by", "ownedBy", "publisher"),
		}
		if dm.Name == "" {
			dm.Name = id
		}
		if ctxWin := firstPositiveInt(v, "context_length", "context_window", "inputTokenLimit", "input_token_limit", "max_model_len"); ctxWin > 0 {
			dm.ContextWindow = ctxWin
		}
		if maxOut := firstPositiveInt(v, "max_output_tokens", "outputTokenLimit", "output_token_limit", "max_completion_tokens"); maxOut > 0 {
			dm.MaxOutputTokens = maxOut
		}

		// Extract explicit capability hints when supplied (OpenRouter / Google / Ollama).
		caps := make(map[string]any)
		if supported, ok := v["supported_parameters"].([]any); ok {
			for _, sp := range supported {
				switch strings.ToLower(fmt.Sprint(sp)) {
				case "tools", "tool_choice":
					caps["tools"] = true
				case "reasoning", "include_reasoning":
					caps["reasoning"] = true
				}
			}
		}
		if methods, ok := v["supportedGenerationMethods"].([]any); ok {
			for _, m := range methods {
				if strings.EqualFold(fmt.Sprint(m), "embedContent") {
					caps["embedding"] = true
				}
			}
		}
		if arch, ok := v["architecture"].(map[string]any); ok {
			if mods, ok := arch["input_modalities"].([]any); ok {
				for _, m := range mods {
					if strings.EqualFold(fmt.Sprint(m), "image") {
						caps["vision"] = true
					}
				}
			}
		}
		if pricing, ok := v["pricing"].(map[string]any); ok && len(pricing) > 0 {
			dm.Pricing = pricing
		}
		if len(caps) > 0 {
			dm.Capabilities = caps
		}
		return dm, true
	default:
		return DiscoveredModel{}, false
	}
}

func normalizeDiscoveredModelID(id string) string {
	id = strings.TrimSpace(id)
	id = strings.TrimPrefix(id, "models/")
	return strings.TrimSpace(id)
}

func firstNonEmptyString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if s, ok := m[k].(string); ok && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s)
		}
	}
	return ""
}

func firstPositiveInt(m map[string]any, keys ...string) int {
	for _, k := range keys {
		switch n := m[k].(type) {
		case float64:
			if int(n) > 0 {
				return int(n)
			}
		case int:
			if n > 0 {
				return n
			}
		case json.Number:
			if iv, err := n.Int64(); err == nil && iv > 0 {
				return int(iv)
			}
		}
	}
	return 0
}

func enrichDiscoveredModels(models []DiscoveredModel, presetSlug string) {
	var catalogSampleSet map[string]struct{}
	if entry, ok := LookupCatalog(presetSlug); ok && len(entry.SampleModels) > 0 {
		catalogSampleSet = make(map[string]struct{}, len(entry.SampleModels))
		for _, sm := range entry.SampleModels {
			catalogSampleSet[strings.ToLower(strings.TrimSpace(sm))] = struct{}{}
		}
	}

	for i := range models {
		inferred := InferModelCapabilities(models[i].ID)
		if models[i].Capabilities == nil {
			models[i].Capabilities = make(map[string]any, len(inferred))
		}
		for k, v := range inferred {
			if k == "context_window" {
				if models[i].ContextWindow == 0 {
					if cw, ok := v.(int); ok {
						models[i].ContextWindow = cw
					}
				}
				continue
			}
			if _, exists := models[i].Capabilities[k]; !exists {
				models[i].Capabilities[k] = v
			}
		}
		if catalogSampleSet != nil {
			if _, recommended := catalogSampleSet[strings.ToLower(models[i].ID)]; recommended {
				models[i].Capabilities["recommended"] = true
			}
		}
	}
}
