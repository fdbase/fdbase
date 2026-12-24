package gateway

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

// DiscoverModels fetches live models for a saved provider and persists discovered_models to PostgreSQL.
func (s *Store) DiscoverModels(ctx context.Context, orgID, providerID string) (DiscoverModelsResult, error) {
	return s.DiscoverModelsWithOptions(ctx, orgID, providerID, true)
}

// DiscoverModelsWithOptions fetches live models for a saved provider and optionally persists them.
func (s *Store) DiscoverModelsWithOptions(ctx context.Context, orgID, providerID string, persist bool) (DiscoverModelsResult, error) {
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

// ProbeModel loads a saved provider (with decrypted API key and extra_headers in memory),
// executes a real minimal probe, and persists health_status/last_probe_at/last_probe_latency_ms/last_probe_error.
func (s *Store) ProbeModel(ctx context.Context, orgID, providerID, model string) (ProbeModelResult, error) {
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

// TestProvider probes the real upstream base_url of a configured model provider
// (OpenAI-compatible /models, Anthropic /v1/models with minimal reachability fallback,
// or Ollama /api/tags) using the decrypted API key in control-plane memory through netsec.
func (s *Store) TestProvider(ctx context.Context, orgID, providerID string) (*ProviderTestResult, error) {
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
