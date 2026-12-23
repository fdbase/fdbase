package gateway

import (
	"context"
	"crypto/subtle"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	coregateway "github.com/realchendahuang/fdbase/server/internal/core/gateway"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

// Handler exposes Model Gateway provider, alias, usage, and RunToken endpoints.
type Handler struct {
	Auth            *auth.Service
	Store           storage.Store
	Gateway         *coregateway.Store
	RunTokens       *coregateway.RunTokenManager
	Audit           *coreops.AuditService
	SetupToken      string
	ListenPort      string
	AllowPrivateLAN bool
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(chi.Router, httpx.StreamingMounter) {}

// --- Gateway Schemas ---

type ProbeGatewayAliasOutput struct {
	Body coregateway.ProbeAliasResult
}

type ListGatewayPresetsOutput struct {
	Body struct {
		Items []coregateway.ProviderPreset `json:"items"`
	}
}

type SearchGatewayCatalogInput struct {
	Q        string `query:"q"`
	Region   string `query:"region"`
	Protocol string `query:"protocol"`
	Limit    int    `query:"limit"`
}

type SearchGatewayCatalogOutput struct {
	Body struct {
		Items        []coregateway.CatalogEntry `json:"items"`
		Total        int                        `json:"total"`
		CuratedCount int                        `json:"curated_count"`
	}
}

type ParseGatewayPasteInput struct {
	SetupTokenHeader string `header:"X-FDBase-Setup-Token"`
	Body             struct {
		Raw  string `json:"raw,omitempty"`
		Text string `json:"text,omitempty"`
	}
}

type ParseGatewayPasteOutput struct {
	Body coregateway.PasteParseResult
}

type ProbeGatewayDraftInput struct {
	SetupTokenHeader string `header:"X-FDBase-Setup-Token"`
	Body             coregateway.ProbeDraftInput
}

type ProbeGatewayProviderInput struct {
	ID    string `path:"id"`
	Model string `query:"model"`
	Body  *struct {
		Model string `json:"model,omitempty"`
	}
}

type ProbeGatewayModelOutput struct {
	Body coregateway.ProbeModelResult
}

type DiscoverGatewayDraftInput struct {
	SetupTokenHeader string `header:"X-FDBase-Setup-Token"`
	Body             coregateway.DiscoverDraftInput
}

type DiscoverGatewayModelsOutput struct {
	Body coregateway.DiscoverModelsResult
}

type GatewayAliasPathInput struct {
	Alias string `path:"alias"`
}

type ListGatewayProvidersOutput struct {
	Body struct {
		Items []coregateway.Provider `json:"items"`
	}
}

type CreateGatewayProviderInput struct {
	Body struct {
		Slug                  string                        `json:"slug" minLength:"1"`
		Name                  string                        `json:"name" minLength:"1"`
		ProviderPreset        string                        `json:"provider_preset,omitempty"`
		PresetSlug            string                        `json:"preset_slug,omitempty"`
		Protocol              string                        `json:"protocol,omitempty" enum:",openai,openai_responses,anthropic,gemini,bedrock,vertex"`
		AuthMode              string                        `json:"auth_mode,omitempty" enum:",api_key,none,oauth2,aws_sigv4,vertex_sa"`
		PricingCurrency       string                        `json:"pricing_currency,omitempty"`
		BaseURL               string                        `json:"base_url,omitempty"`
		APIKey                string                        `json:"api_key,omitempty"`
		ExtraHeaders          map[string]string             `json:"extra_headers,omitempty"`
		IsLocal               *bool                         `json:"is_local,omitempty"`
		GatewayRewriteProfile *string                       `json:"gateway_rewrite_profile,omitempty"`
		Capabilities          map[string]any                `json:"capabilities,omitempty"`
		CompatFlags           map[string]any                `json:"compat_flags,omitempty"`
		RequestOptions        map[string]any                `json:"request_options,omitempty"`
		DiscoveredModels      []coregateway.DiscoveredModel `json:"discovered_models,omitempty"`
		Enabled               *bool                         `json:"enabled,omitempty"`
	}
}

type UpdateGatewayProviderInput struct {
	ID   string `path:"id"`
	Body struct {
		Name                  *string                       `json:"name,omitempty"`
		Protocol              *string                       `json:"protocol,omitempty"`
		AuthMode              *string                       `json:"auth_mode,omitempty"`
		PricingCurrency       *string                       `json:"pricing_currency,omitempty"`
		BaseURL               *string                       `json:"base_url,omitempty"`
		APIKey                *string                       `json:"api_key,omitempty"`
		ExtraHeaders          map[string]string             `json:"extra_headers,omitempty"`
		ClearExtraHeaders     bool                          `json:"clear_extra_headers,omitempty"`
		RemoveExtraHeaderKeys []string                      `json:"remove_extra_header_keys,omitempty"`
		IsLocal               *bool                         `json:"is_local,omitempty"`
		GatewayRewriteProfile *string                       `json:"gateway_rewrite_profile,omitempty"`
		Capabilities          map[string]any                `json:"capabilities,omitempty"`
		CompatFlags           map[string]any                `json:"compat_flags,omitempty"`
		RequestOptions        map[string]any                `json:"request_options,omitempty"`
		DiscoveredModels      []coregateway.DiscoveredModel `json:"discovered_models,omitempty"`
		ExpectedRevision      *int64                        `json:"expected_revision,omitempty"`
		Revision              *int64                        `json:"revision,omitempty"`
		Enabled               *bool                         `json:"enabled,omitempty"`
	}
}

type DiscoverGatewayProviderInput struct {
	ID      string `path:"id"`
	Persist string `query:"persist"`
}

type GatewayProviderOutput struct {
	Body coregateway.Provider
}

type GatewayProviderTestOutput struct {
	Body coregateway.ProviderTestResult
}

type ListGatewayAliasesOutput struct {
	Body struct {
		Items []coregateway.ModelAlias `json:"items"`
	}
}

type UpsertGatewayAliasInput struct {
	Body struct {
		Alias                      string                       `json:"alias" minLength:"1"`
		ProviderID                 string                       `json:"provider_id" minLength:"1"`
		UpstreamModel              string                       `json:"upstream_model" minLength:"1"`
		FallbackProviderID         *string                      `json:"fallback_provider_id,omitempty"`
		FallbackModel              *string                      `json:"fallback_model,omitempty"`
		FallbackChain              []coregateway.FallbackTarget `json:"fallback_chain,omitempty"`
		RoutingStrategy            string                       `json:"routing_strategy,omitempty"`
		RateLimitRPM               *int                         `json:"rate_limit_rpm,omitempty"`
		RateLimitTPM               *int                         `json:"rate_limit_tpm,omitempty"`
		DailyBudgetMicros          *int64                       `json:"daily_budget_micros,omitempty"`
		PricingCurrency            string                       `json:"pricing_currency,omitempty"`
		PricingOverrides           map[string]any               `json:"pricing_overrides,omitempty"`
		ModelCapabilities          map[string]any               `json:"model_capabilities,omitempty"`
		EmbeddingDim               *int                         `json:"embedding_dim,omitempty"`
		InputPricePer1MCents       float64                      `json:"input_price_per_1m_cents,omitempty"`
		OutputPricePer1MCents      float64                      `json:"output_price_per_1m_cents,omitempty"`
		CachedInputPricePer1MCents float64                      `json:"cached_input_price_per_1m_cents,omitempty"`
	}
}

type GatewayAliasOutput struct {
	Body coregateway.ModelAlias
}

type UsageSummaryInput struct {
	Days int `query:"days" default:"30"`
}

type UsageSummaryOutput struct {
	Body coregateway.UsageSummaryReport
}

type IssueRunTokenInput struct {
	Body struct {
		RunID          string   `json:"run_id,omitempty"`
		SpaceID        string   `json:"space_id,omitempty"`
		SpaceSlug      string   `json:"space_slug,omitempty"`
		ConversationID string   `json:"conversation_id,omitempty"`
		ModelPolicy    string   `json:"model_policy,omitempty" enum:",any,local_only"`
		Scopes         []string `json:"scopes,omitempty"`
		TTLSeconds     int      `json:"ttl_seconds,omitempty"`
	}
}

type IssueRunTokenOutput struct {
	Body struct {
		Token       string `json:"token"`
		RunID       string `json:"run_id"`
		ModelPolicy string `json:"model_policy"`
		ExpiresAt   int64  `json:"expires_at"`
	}
}

func (h *Handler) isSystemUninitialized(ctx context.Context) bool {
	if h.Auth == nil {
		return false
	}
	st, err := h.Auth.SetupStatus(ctx)
	if err != nil {
		return false
	}
	return !st.Initialized
}

func (h *Handler) checkSetupToken(provided string) error {
	expected := strings.TrimSpace(h.SetupToken)
	if expected == "" {
		return nil
	}
	if subtle.ConstantTimeCompare([]byte(strings.TrimSpace(provided)), []byte(expected)) != 1 {
		return httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "valid setup token required")
	}
	return nil
}

func (h *Handler) requireAuthOrUninitialized(ctx context.Context, setupTokenHeader string) error {
	if h.Auth == nil {
		return nil
	}
	if _, ok := auth.PrincipalFromContext(ctx); ok {
		return nil
	}
	if h.isSystemUninitialized(ctx) {
		return h.checkSetupToken(setupTokenHeader)
	}
	return httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
}

func (h *Handler) requireAdminOrUninitialized(ctx context.Context, setupTokenHeader string) error {
	if h.Auth == nil {
		return nil
	}
	if p, ok := auth.PrincipalFromContext(ctx); ok {
		if p.User.Role != auth.RoleOwner && p.User.Role != auth.RoleAdmin {
			return httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "owner or admin role required")
		}
		return nil
	}
	if h.isSystemUninitialized(ctx) {
		return h.checkSetupToken(setupTokenHeader)
	}
	return httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
}

func (h *Handler) networkPolicy() coregateway.NetworkPolicyConfig {
	if h.Gateway != nil {
		return h.Gateway.NetworkPolicy()
	}
	var blocked []int
	if p := netsec.ParseListenPort(h.ListenPort); p > 0 {
		blocked = []int{p}
	}
	return coregateway.NetworkPolicyConfig{
		AllowPrivateLAN: h.AllowPrivateLAN,
		BlockedPorts:    blocked,
	}
}

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-gateway-presets",
		Method:      http.MethodGet,
		Path:        "/api/v1/gateway/presets",
		Summary:     "List built-in global and domestic model provider presets",
		Tags:        []string{"Gateway"},
	}, func(_ context.Context, _ *struct{}) (*ListGatewayPresetsOutput, error) {
		items := coregateway.BuiltinPresets()
		if items == nil {
			items = []coregateway.ProviderPreset{}
		}
		out := &ListGatewayPresetsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "search-gateway-catalog",
		Method:      http.MethodGet,
		Path:        "/api/v1/gateway/catalog",
		Summary:     "Search the embedded 200+ model provider catalog (public for /setup and Settings)",
		Tags:        []string{"Gateway"},
	}, func(_ context.Context, in *SearchGatewayCatalogInput) (*SearchGatewayCatalogOutput, error) {
		matched := coregateway.SearchCatalog(in.Q, in.Region, in.Protocol, 0)
		if matched == nil {
			matched = []coregateway.CatalogEntry{}
		}
		total := len(matched)
		curatedCount := 0
		for _, item := range matched {
			if item.Tier == "curated" {
				curatedCount++
			}
		}
		items := matched
		if in.Limit > 0 && len(items) > in.Limit {
			items = items[:in.Limit]
		}
		out := &SearchGatewayCatalogOutput{}
		out.Body.Items = items
		out.Body.Total = total
		out.Body.CuratedCount = curatedCount
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "parse-gateway-paste",
		Method:      http.MethodPost,
		Path:        "/api/v1/gateway/providers/parse-paste",
		Summary:     "Parse pasted API key(s), curl, .env, JSON, or YAML purely in memory (never persists or echoes full secrets)",
		Tags:        []string{"Gateway"},
	}, func(ctx context.Context, in *ParseGatewayPasteInput) (*ParseGatewayPasteOutput, error) {
		if err := h.requireAuthOrUninitialized(ctx, in.SetupTokenHeader); err != nil {
			return nil, err
		}
		raw := in.Body.Raw
		if strings.TrimSpace(raw) == "" {
			raw = in.Body.Text
		}
		res, err := coregateway.ParsePaste(raw)
		if err != nil {
			return nil, httpx.MapGatewayErr(err)
		}
		return &ParseGatewayPasteOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "probe-gateway-provider-draft",
		Method:      http.MethodPost,
		Path:        "/api/v1/gateway/providers/probe",
		Summary:     "Execute a minimal real inference probe against an unsaved draft provider (rejects stored provider_id)",
		Tags:        []string{"Gateway"},
	}, func(ctx context.Context, in *ProbeGatewayDraftInput) (*ProbeGatewayModelOutput, error) {
		if err := h.requireAdminOrUninitialized(ctx, in.SetupTokenHeader); err != nil {
			return nil, err
		}
		res, err := coregateway.ProbeDraft(ctx, in.Body, h.networkPolicy())
		if err != nil {
			return nil, httpx.MapGatewayErr(err)
		}
		return &ProbeGatewayModelOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "probe-gateway-provider",
		Method:      http.MethodPost,
		Path:        "/api/v1/gateway/providers/{id}/probe",
		Summary:     "Execute a minimal real inference probe against a saved provider and persist health/latency",
		Tags:        []string{"Gateway"},
	}, func(ctx context.Context, in *ProbeGatewayProviderInput) (*ProbeGatewayModelOutput, error) {
		if h.Gateway == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "model gateway requires PostgreSQL backend")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		model := strings.TrimSpace(in.Model)
		if in.Body != nil && strings.TrimSpace(in.Body.Model) != "" {
			model = strings.TrimSpace(in.Body.Model)
		}
		res, err := h.Gateway.ProbeModel(ctx, p.Org.ID, in.ID, model)
		if err != nil {
			return nil, httpx.MapGatewayErr(err)
		}
		return &ProbeGatewayModelOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "discover-gateway-provider-draft",
		Method:      http.MethodPost,
		Path:        "/api/v1/gateway/providers/discover",
		Summary:     "Discover upstream models for an unsaved draft provider (rejects stored provider_id)",
		Tags:        []string{"Gateway"},
	}, func(ctx context.Context, in *DiscoverGatewayDraftInput) (*DiscoverGatewayModelsOutput, error) {
		if err := h.requireAdminOrUninitialized(ctx, in.SetupTokenHeader); err != nil {
			return nil, err
		}
		res, err := coregateway.DiscoverDraft(ctx, in.Body, h.networkPolicy())
		if err != nil {
			return nil, httpx.MapGatewayErr(err)
		}
		if res.Models == nil {
			res.Models = []coregateway.DiscoveredModel{}
		}
		return &DiscoverGatewayModelsOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "discover-gateway-provider",
		Method:      http.MethodPost,
		Path:        "/api/v1/gateway/providers/{id}/discover",
		Summary:     "Discover upstream models for a saved provider and optionally cache results in discovered_models",
		Tags:        []string{"Gateway"},
	}, func(ctx context.Context, in *DiscoverGatewayProviderInput) (*DiscoverGatewayModelsOutput, error) {
		if h.Gateway == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "model gateway requires PostgreSQL backend")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		persistFlag := strings.ToLower(strings.TrimSpace(in.Persist))
		persist := persistFlag != "0" && persistFlag != "false"
		res, err := h.Gateway.DiscoverModelsWithOptions(ctx, p.Org.ID, in.ID, persist)
		if err != nil {
			return nil, httpx.MapGatewayErr(err)
		}
		if res.Models == nil {
			res.Models = []coregateway.DiscoveredModel{}
		}
		return &DiscoverGatewayModelsOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-gateway-providers",
		Method:      http.MethodGet,
		Path:        "/api/v1/gateway/providers",
		Summary:     "List configured model providers with redacted API key masks",
		Tags:        []string{"Gateway"},
	}, func(ctx context.Context, _ *struct{}) (*ListGatewayProvidersOutput, error) {
		if h.Gateway == nil {
			out := &ListGatewayProvidersOutput{}
			out.Body.Items = []coregateway.Provider{}
			return out, nil
		}
		items, err := h.Gateway.ListProviders(ctx, httpx.CurrentOrgID(ctx))
		if err != nil {
			return nil, httpx.MapGatewayErr(err)
		}
		if items == nil {
			items = []coregateway.Provider{}
		}
		out := &ListGatewayProvidersOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-gateway-provider",
		Method:        http.MethodPost,
		Path:          "/api/v1/gateway/providers",
		Summary:       "Register a model provider (encrypts API key and extra headers at rest and returns redacted mask only)",
		Tags:          []string{"Gateway"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateGatewayProviderInput) (*GatewayProviderOutput, error) {
		if h.Gateway == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "model gateway requires PostgreSQL backend")
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		preset := strings.TrimSpace(in.Body.ProviderPreset)
		if preset == "" {
			preset = strings.TrimSpace(in.Body.PresetSlug)
		}
		created, err := h.Gateway.CreateProvider(ctx, coregateway.CreateProviderInput{
			OrgID:                 httpx.CurrentOrgID(ctx),
			Slug:                  in.Body.Slug,
			Name:                  in.Body.Name,
			ProviderPreset:        preset,
			Protocol:              in.Body.Protocol,
			AuthMode:              in.Body.AuthMode,
			PricingCurrency:       in.Body.PricingCurrency,
			BaseURL:               in.Body.BaseURL,
			APIKey:                in.Body.APIKey,
			ExtraHeaders:          in.Body.ExtraHeaders,
			IsLocal:               in.Body.IsLocal,
			GatewayRewriteProfile: in.Body.GatewayRewriteProfile,
			Capabilities:          in.Body.Capabilities,
			CompatFlags:           in.Body.CompatFlags,
			RequestOptions:        in.Body.RequestOptions,
			DiscoveredModels:      in.Body.DiscoveredModels,
			Enabled:               in.Body.Enabled,
		})
		if err != nil {
			return nil, httpx.MapGatewayErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      httpx.CurrentOrgID(ctx),
			ActorType:  "user",
			ActorID:    httpx.CurrentUserID(ctx),
			Action:     "gateway.provider_created",
			TargetType: "model_provider",
			TargetID:   created.ID,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
			Detail: map[string]any{
				"slug":     created.Slug,
				"name":     created.Name,
				"protocol": created.Protocol,
			},
		})
		return &GatewayProviderOutput{Body: created}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-gateway-provider",
		Method:      http.MethodPatch,
		Path:        "/api/v1/gateway/providers/{id}",
		Summary:     "Update an existing model provider with optimistic revision locking and protocol-isolated compat flags",
		Tags:        []string{"Gateway"},
	}, func(ctx context.Context, in *UpdateGatewayProviderInput) (*GatewayProviderOutput, error) {
		if h.Gateway == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "model gateway requires PostgreSQL backend")
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		expectedRev := in.Body.ExpectedRevision
		if expectedRev == nil {
			expectedRev = in.Body.Revision
		}
		updated, err := h.Gateway.UpdateProvider(ctx, coregateway.UpdateProviderInput{
			OrgID:                 httpx.CurrentOrgID(ctx),
			ID:                    in.ID,
			Name:                  in.Body.Name,
			Protocol:              in.Body.Protocol,
			AuthMode:              in.Body.AuthMode,
			PricingCurrency:       in.Body.PricingCurrency,
			BaseURL:               in.Body.BaseURL,
			APIKey:                in.Body.APIKey,
			ExtraHeaders:          in.Body.ExtraHeaders,
			ClearExtraHeaders:     in.Body.ClearExtraHeaders,
			RemoveExtraHeaderKeys: in.Body.RemoveExtraHeaderKeys,
			IsLocal:               in.Body.IsLocal,
			GatewayRewriteProfile: in.Body.GatewayRewriteProfile,
			Capabilities:          in.Body.Capabilities,
			CompatFlags:           in.Body.CompatFlags,
			RequestOptions:        in.Body.RequestOptions,
			DiscoveredModels:      in.Body.DiscoveredModels,
			ExpectedRevision:      expectedRev,
			Enabled:               in.Body.Enabled,
		})
		if err != nil {
			return nil, httpx.MapGatewayErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      httpx.CurrentOrgID(ctx),
			ActorType:  "user",
			ActorID:    httpx.CurrentUserID(ctx),
			Action:     "gateway.provider_updated",
			TargetType: "model_provider",
			TargetID:   updated.ID,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
			Detail: map[string]any{
				"slug":     updated.Slug,
				"name":     updated.Name,
				"protocol": updated.Protocol,
				"enabled":  updated.Enabled,
			},
		})
		return &GatewayProviderOutput{Body: updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-gateway-provider",
		Method:      http.MethodDelete,
		Path:        "/api/v1/gateway/providers/{id}",
		Summary:     "Delete a model provider",
		Tags:        []string{"Gateway"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.Gateway == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "model gateway requires PostgreSQL backend")
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if err := h.Gateway.DeleteProvider(ctx, httpx.CurrentOrgID(ctx), in.ID); err != nil {
			return nil, httpx.MapGatewayErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      httpx.CurrentOrgID(ctx),
			ActorType:  "user",
			ActorID:    httpx.CurrentUserID(ctx),
			Action:     "gateway.provider_deleted",
			TargetType: "model_provider",
			TargetID:   in.ID,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
		})
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "test-gateway-provider",
		Method:      http.MethodPost,
		Path:        "/api/v1/gateway/providers/{id}/test",
		Summary:     "Probe a configured model provider's upstream reachability, auth, and latency",
		Tags:        []string{"Gateway"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*GatewayProviderTestOutput, error) {
		if h.Gateway == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "model gateway requires PostgreSQL backend")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		res, err := h.Gateway.TestProvider(ctx, p.Org.ID, in.ID)
		if err != nil {
			return nil, httpx.MapGatewayErr(err)
		}
		return &GatewayProviderTestOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-gateway-aliases",
		Method:      http.MethodGet,
		Path:        "/api/v1/gateway/aliases",
		Summary:     "List logical model aliases (default/fast/code/embedding/reasoning/vision)",
		Tags:        []string{"Gateway"},
	}, func(ctx context.Context, _ *struct{}) (*ListGatewayAliasesOutput, error) {
		if h.Gateway == nil {
			out := &ListGatewayAliasesOutput{}
			out.Body.Items = []coregateway.ModelAlias{}
			return out, nil
		}
		items, err := h.Gateway.ListAliases(ctx, httpx.CurrentOrgID(ctx))
		if err != nil {
			return nil, httpx.MapGatewayErr(err)
		}
		if items == nil {
			items = []coregateway.ModelAlias{}
		}
		out := &ListGatewayAliasesOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "upsert-gateway-alias",
		Method:      http.MethodPut,
		Path:        "/api/v1/gateway/aliases",
		Summary:     "Bind or update a logical model alias with multi-hop fallback chain, rate/budget limits, and pricing metadata",
		Tags:        []string{"Gateway"},
	}, func(ctx context.Context, in *UpsertGatewayAliasInput) (*GatewayAliasOutput, error) {
		if h.Gateway == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "model gateway requires PostgreSQL backend")
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		alias, err := h.Gateway.UpsertAlias(ctx, coregateway.UpsertAliasInput{
			OrgID:                      httpx.CurrentOrgID(ctx),
			Alias:                      in.Body.Alias,
			ProviderID:                 in.Body.ProviderID,
			UpstreamModel:              in.Body.UpstreamModel,
			FallbackProviderID:         in.Body.FallbackProviderID,
			FallbackModel:              in.Body.FallbackModel,
			FallbackChain:              in.Body.FallbackChain,
			RoutingStrategy:            in.Body.RoutingStrategy,
			RateLimitRPM:               in.Body.RateLimitRPM,
			RateLimitTPM:               in.Body.RateLimitTPM,
			DailyBudgetMicros:          in.Body.DailyBudgetMicros,
			PricingCurrency:            in.Body.PricingCurrency,
			PricingOverrides:           in.Body.PricingOverrides,
			ModelCapabilities:          in.Body.ModelCapabilities,
			EmbeddingDim:               in.Body.EmbeddingDim,
			InputPricePer1MCents:       in.Body.InputPricePer1MCents,
			OutputPricePer1MCents:      in.Body.OutputPricePer1MCents,
			CachedInputPricePer1MCents: in.Body.CachedInputPricePer1MCents,
		})
		if err != nil {
			return nil, httpx.MapGatewayErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      httpx.CurrentOrgID(ctx),
			ActorType:  "user",
			ActorID:    httpx.CurrentUserID(ctx),
			Action:     "gateway.alias_upserted",
			TargetType: "model_alias",
			TargetID:   alias.Alias,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
			Detail: map[string]any{
				"provider_id":      alias.ProviderID,
				"upstream_model":   alias.UpstreamModel,
				"routing_strategy": alias.RoutingStrategy,
			},
		})
		return &GatewayAliasOutput{Body: alias}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "probe-gateway-alias",
		Method:      http.MethodPost,
		Path:        "/api/v1/gateway/aliases/{alias}/probe",
		Summary:     "Probe primary and fallback hops for a configured logical model alias",
		Tags:        []string{"Gateway"},
	}, func(ctx context.Context, in *GatewayAliasPathInput) (*ProbeGatewayAliasOutput, error) {
		if h.Gateway == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "model gateway requires PostgreSQL backend")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		res, err := h.Gateway.ProbeAlias(ctx, p.Org.ID, in.Alias)
		if err != nil {
			return nil, httpx.MapGatewayErr(err)
		}
		return &ProbeGatewayAliasOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-gateway-alias",
		Method:      http.MethodDelete,
		Path:        "/api/v1/gateway/aliases/{alias}",
		Summary:     "Delete a logical model alias binding",
		Tags:        []string{"Gateway"},
	}, func(ctx context.Context, in *GatewayAliasPathInput) (*httpx.DeletedOutput, error) {
		if h.Gateway == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "model gateway requires PostgreSQL backend")
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if err := h.Gateway.DeleteAlias(ctx, httpx.CurrentOrgID(ctx), in.Alias); err != nil {
			return nil, httpx.MapGatewayErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      httpx.CurrentOrgID(ctx),
			ActorType:  "user",
			ActorID:    httpx.CurrentUserID(ctx),
			Action:     "gateway.alias_deleted",
			TargetType: "model_alias",
			TargetID:   in.Alias,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
		})
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.Alias
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-gateway-usage-summary",
		Method:      http.MethodGet,
		Path:        "/api/v1/gateway/usage/summary",
		Summary:     "Aggregate multi-currency model usage and cache savings",
		Tags:        []string{"Gateway"},
	}, func(ctx context.Context, in *UsageSummaryInput) (*UsageSummaryOutput, error) {
		days := in.Days
		if days <= 0 {
			days = 30
		}
		if h.Gateway == nil {
			return &UsageSummaryOutput{Body: coregateway.UsageSummaryReport{
				OrgID:        httpx.CurrentOrgID(ctx),
				BaseCurrency: "USD",
				Days:         days,
				BySpace:      []coregateway.SpaceUsageSummary{},
				ByModel:      []coregateway.ModelUsageSummary{},
				ByCurrency:   []coregateway.CurrencyUsageSummary{},
			}}, nil
		}
		report, err := h.Gateway.UsageSummary(ctx, httpx.CurrentOrgID(ctx), days)
		if err != nil {
			return nil, httpx.MapGatewayErr(err)
		}
		if report.BySpace == nil {
			report.BySpace = []coregateway.SpaceUsageSummary{}
		}
		if report.ByModel == nil {
			report.ByModel = []coregateway.ModelUsageSummary{}
		}
		if report.ByCurrency == nil {
			report.ByCurrency = []coregateway.CurrencyUsageSummary{}
		}
		return &UsageSummaryOutput{Body: report}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "issue-gateway-runtoken",
		Method:        http.MethodPost,
		Path:          "/api/v1/gateway/runtokens",
		Summary:       "Issue a short-lived signed RunToken bound to a space and model_policy",
		Tags:          []string{"Gateway"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *IssueRunTokenInput) (*IssueRunTokenOutput, error) {
		if h.RunTokens == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "run token manager unavailable")
		}
		orgID := httpx.CurrentOrgID(ctx)
		userID := httpx.CurrentUserID(ctx)

		isAdmin := false
		if h.Auth != nil {
			if p, ok := auth.PrincipalFromContext(ctx); ok {
				isAdmin = p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin
			}
		} else {
			isAdmin = true
		}

		validatedScopes, err := validateRunTokenScopes(in.Body.Scopes, isAdmin)
		if err != nil {
			return nil, err
		}

		runID := strings.TrimSpace(in.Body.RunID)
		if runID == "" {
			runID = uuid.NewString()
		} else if !runIDPattern.MatchString(runID) {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_RUN_ID", "run_id must match ^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
		}

		spaceID := strings.TrimSpace(in.Body.SpaceID)
		spaceSlug := strings.TrimSpace(in.Body.SpaceSlug)
		if spaceID == "" && spaceSlug != "" {
			if h.Store == nil {
				return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "space store unavailable")
			}
			sp, err := h.Store.GetSpaceBySlug(ctx, orgID, spaceSlug)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if orgID != "" && sp.OrgID != "" && sp.OrgID != orgID {
				return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "space does not belong to organization")
			}
			spaceID = sp.ID
		}
		if spaceID == "" {
			if !isAdmin {
				return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "space_id or space_slug is required for non-admin run tokens")
			}
		} else {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, auth.PermRead); err != nil {
				return nil, err
			}
		}

		policy := strings.TrimSpace(in.Body.ModelPolicy)
		if spaceID != "" && h.Gateway != nil {
			spPolicy, err := h.Gateway.SpaceModelPolicy(ctx, orgID, spaceID)
			if err != nil {
				return nil, httpx.MapGatewayErr(err)
			}
			if spPolicy == coregateway.ModelPolicyLocalOnly {
				policy = coregateway.ModelPolicyLocalOnly
			}
		}
		if policy == "" {
			policy = coregateway.ModelPolicyAny
		}

		ttl := time.Duration(in.Body.TTLSeconds) * time.Second
		claims := coregateway.RunTokenClaims{
			RunID:          runID,
			OrgID:          orgID,
			UserID:         userID,
			SpaceID:        spaceID,
			ConversationID: strings.TrimSpace(in.Body.ConversationID),
			ModelPolicy:    policy,
			Scopes:         validatedScopes,
		}
		tok, err := h.RunTokens.Issue(claims, ttl)
		if err != nil {
			return nil, httpx.MapGatewayErr(err)
		}
		verified, _ := h.RunTokens.Verify(tok)
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      orgID,
			SpaceID:    spaceID,
			ActorType:  "user",
			ActorID:    userID,
			Action:     "gateway.runtoken_issued",
			TargetType: "run_token",
			TargetID:   runID,
			Detail: map[string]any{
				"run_id":       runID,
				"space_slug":   spaceSlug,
				"model_policy": policy,
				"scopes":       validatedScopes,
				"expires_at":   verified.ExpiresAt,
			},
			IPAddr: httpx.MetaFromContext(ctx).ClientIP,
		})
		out := &IssueRunTokenOutput{}
		out.Body.Token = tok
		out.Body.RunID = runID
		out.Body.ModelPolicy = policy
		out.Body.ExpiresAt = verified.ExpiresAt
		return out, nil
	})
}

var runIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)

var allowedRunTokenScopes = map[string]bool{
	"llm:chat":       true,
	"llm:embed":      true,
	"llm:responses":  true,
	"gateway:invoke": true,
	"space:read":     true,
}

func validateRunTokenScopes(scopes []string, isAdmin bool) ([]string, error) {
	if len(scopes) == 0 {
		return nil, nil
	}
	if len(scopes) > 16 {
		return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_SCOPES", "too many run token scopes (max 16)")
	}
	out := make([]string, 0, len(scopes))
	seen := make(map[string]struct{}, len(scopes))
	for _, raw := range scopes {
		sc := strings.TrimSpace(raw)
		if sc == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_SCOPES", "empty run token scope is not allowed")
		}
		if sc == "system:gateway" {
			if !isAdmin {
				return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "system:gateway scope requires owner or admin role")
			}
		} else if !allowedRunTokenScopes[sc] {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_SCOPES", "unsupported run token scope: "+sc)
		}
		if _, dup := seen[sc]; !dup {
			seen[sc] = struct{}{}
			out = append(out, sc)
		}
	}
	return out, nil
}
