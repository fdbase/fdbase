package server

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/brand"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// --- Setup & Auth Schemas ---

type SetupStatusOutput struct {
	Body struct {
		Initialized        bool         `json:"initialized"`
		SetupTokenRequired bool         `json:"setup_token_required"`
		OrgID              string       `json:"org_id,omitempty"`
		OrgName            string       `json:"org_name,omitempty"`
		Mode               string       `json:"mode"`
		BaseCurrency       string       `json:"base_currency"`
		DefaultLocale      string       `json:"default_locale"`
		DefaultTimezone    string       `json:"default_timezone"`
		Brand              brand.Config `json:"brand"`
	}
}

type SetupBootstrapProviderInput struct {
	PresetSlug      string            `json:"preset_slug,omitempty"`
	Name            string            `json:"name,omitempty"`
	Protocol        string            `json:"protocol,omitempty"`
	AuthMode        string            `json:"auth_mode,omitempty"`
	PricingCurrency string            `json:"pricing_currency,omitempty"`
	BaseURL         string            `json:"base_url,omitempty"`
	APIKey          string            `json:"api_key,omitempty"`
	ExtraHeaders    map[string]string `json:"extra_headers,omitempty"`
	IsLocal         *bool             `json:"is_local,omitempty"`
	CompatFlags     map[string]any    `json:"compat_flags,omitempty"`
	RequestOptions  map[string]any    `json:"request_options,omitempty"`
	DefaultModel    string            `json:"default_model,omitempty"`
}

type SetupBootstrapInput struct {
	SetupTokenHeader string `header:"X-FDBase-Setup-Token"`
	Body             struct {
		OrgName         string                       `json:"org_name,omitempty"`
		Mode            string                       `json:"mode,omitempty" default:"opc"`
		BaseCurrency    string                       `json:"base_currency,omitempty" default:"USD"`
		DefaultLocale   string                       `json:"default_locale,omitempty" default:"en"`
		DefaultTimezone string                       `json:"default_timezone,omitempty" default:"UTC"`
		Username        string                       `json:"username" minLength:"2"`
		Email           string                       `json:"email,omitempty"`
		DisplayName     string                       `json:"display_name,omitempty"`
		Password        string                       `json:"password" minLength:"8"`
		SetupToken      string                       `json:"setup_token,omitempty"`
		Provider        *SetupBootstrapProviderInput `json:"provider,omitempty"`
	}
}

type SetupBootstrapOutput struct {
	SetCookie string `header:"Set-Cookie"`
	Body      struct {
		Initialized       bool              `json:"initialized"`
		Org               auth.Organization `json:"org"`
		User              auth.User         `json:"user"`
		PersonalSpaceID   string            `json:"personal_space_id"`
		PersonalSpaceSlug string            `json:"personal_space_slug"`
		SessionID         string            `json:"session_id"`
		SessionExpiresAt  time.Time         `json:"session_expires_at"`
	}
}

type LoginInput struct {
	Body struct {
		Username          string `json:"username" minLength:"1"`
		Password          string `json:"password" minLength:"1"`
		ClientType        string `json:"client_type,omitempty" doc:"Optional client type (e.g. 'desktop') to also mint a scoped fdb_dt_ Desktop Bearer Token"`
		IssueDesktopToken bool   `json:"issue_desktop_token,omitempty"`
		DeviceName        string `json:"device_name,omitempty"`
	}
}

type LoginOutput struct {
	SetCookie string `header:"Set-Cookie"`
	Body      struct {
		SessionID             string            `json:"session_id"`
		ExpiresAt             time.Time         `json:"expires_at"`
		User                  auth.User         `json:"user"`
		Org                   auth.Organization `json:"org"`
		DesktopToken          string            `json:"desktop_token,omitempty"`
		DesktopTokenID        string            `json:"desktop_token_id,omitempty"`
		DesktopTokenExpiresAt *time.Time        `json:"desktop_token_expires_at,omitempty"`
		DesktopTokenScopes    []string          `json:"desktop_token_scopes,omitempty"`
	}
}

type LogoutOutput struct {
	SetCookie string `header:"Set-Cookie"`
	Body      struct {
		OK bool `json:"ok"`
	}
}

type AuthMeOutput struct {
	Body struct {
		User               auth.User         `json:"user"`
		Org                auth.Organization `json:"org"`
		AuthMethod         string            `json:"auth_method"`
		SessionID          string            `json:"session_id,omitempty"`
		HasPassword        bool              `json:"has_password"`
		MustChangePassword bool              `json:"must_change_password"`
		Scopes             []string          `json:"scopes,omitempty"`
	}
}

type UpdateOrganizationInput struct {
	Body struct {
		Name            *string `json:"name,omitempty"`
		Mode            *string `json:"mode,omitempty"`
		BaseCurrency    *string `json:"base_currency,omitempty"`
		DefaultLocale   *string `json:"default_locale,omitempty"`
		DefaultTimezone *string `json:"default_timezone,omitempty"`
	}
}

type UpdateOrganizationOutput struct {
	Body struct {
		Org auth.Organization `json:"org"`
	}
}

type ListAPITokensOutput struct {
	Body struct {
		Items []auth.APIToken `json:"items"`
	}
}

type CreateAPITokenInput struct {
	Body struct {
		Name          string   `json:"name" minLength:"1"`
		Scopes        []string `json:"scopes,omitempty"`
		ExpiresInDays int      `json:"expires_in_days,omitempty"`
	}
}

type CreateAPITokenOutput struct {
	Body auth.CreatedAPIToken
}

type ListAPITokenScopesOutput struct {
	Body struct {
		Items []auth.APITokenScopeInfo `json:"items"`
	}
}

type RotateAPITokenInput struct {
	ID   string `path:"id"`
	Body *struct {
		ExpiresInDays int `json:"expires_in_days,omitempty"`
	}
}

type ProbeGatewayAliasOutput struct {
	Body gateway.ProbeAliasResult
}

type TestOIDCProviderInput struct {
	Body struct {
		IssuerURL string `json:"issuer_url" minLength:"1"`
	}
}

type TestOIDCProviderOutput struct {
	Body auth.OIDCDiscoveryTestResult
}

type ListUsersOutput struct {
	Body struct {
		Items []auth.User `json:"items"`
	}
}

type CreateUserInput struct {
	Body auth.CreateUserInput
}

type UserOutput struct {
	Body auth.User
}

type DisableUserOutput struct {
	Body struct {
		User     auth.User `json:"user"`
		Disabled bool      `json:"disabled"`
	}
}

type ListSpaceGrantsOutput struct {
	Body struct {
		SpaceID string            `json:"space_id"`
		Slug    string            `json:"slug"`
		Items   []auth.SpaceGrant `json:"items"`
	}
}

type UpsertSpaceGrantInput struct {
	Slug string `path:"slug"`
	Body struct {
		SubjectType string `json:"subject_type" enum:"org,department,user"`
		SubjectID   string `json:"subject_id" minLength:"1"`
		Permission  string `json:"permission" enum:"read,write,admin"`
	}
}

type SpaceGrantOutput struct {
	Body auth.SpaceGrant
}

type DeleteSpaceGrantInput struct {
	Slug        string `path:"slug"`
	SubjectType string `query:"subject_type" default:"user" enum:"org,department,user"`
	SubjectID   string `query:"subject_id" minLength:"1"`
}

// --- Gateway Schemas ---

type ListGatewayPresetsOutput struct {
	Body struct {
		Items []gateway.ProviderPreset `json:"items"`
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
		Items        []gateway.CatalogEntry `json:"items"`
		Total        int                    `json:"total"`
		CuratedCount int                    `json:"curated_count"`
	}
}

type ParseGatewayPasteInput struct {
	Body struct {
		Raw  string `json:"raw,omitempty"`
		Text string `json:"text,omitempty"`
	}
}

type ParseGatewayPasteOutput struct {
	Body gateway.PasteParseResult
}

type ProbeGatewayDraftInput struct {
	Body gateway.ProbeDraftInput
}

type ProbeGatewayProviderInput struct {
	ID    string `path:"id"`
	Model string `query:"model"`
	Body  *struct {
		Model string `json:"model,omitempty"`
	}
}

type ProbeGatewayModelOutput struct {
	Body gateway.ProbeModelResult
}

type DiscoverGatewayDraftInput struct {
	Body gateway.DiscoverDraftInput
}

type DiscoverGatewayModelsOutput struct {
	Body gateway.DiscoverModelsResult
}

type GatewayAliasPathInput struct {
	Alias string `path:"alias"`
}

type ListGatewayProvidersOutput struct {
	Body struct {
		Items []gateway.Provider `json:"items"`
	}
}

type CreateGatewayProviderInput struct {
	Body struct {
		Slug                  string            `json:"slug" minLength:"1"`
		Name                  string            `json:"name" minLength:"1"`
		ProviderPreset        string            `json:"provider_preset,omitempty"`
		PresetSlug            string            `json:"preset_slug,omitempty"`
		Protocol              string            `json:"protocol,omitempty" enum:",openai,openai_responses,anthropic,gemini,bedrock,vertex"`
		AuthMode              string            `json:"auth_mode,omitempty" enum:",api_key,none,oauth2,aws_sigv4,vertex_sa"`
		PricingCurrency       string            `json:"pricing_currency,omitempty"`
		BaseURL               string            `json:"base_url,omitempty"`
		APIKey                string            `json:"api_key,omitempty"`
		ExtraHeaders          map[string]string `json:"extra_headers,omitempty"`
		IsLocal               *bool             `json:"is_local,omitempty"`
		GatewayRewriteProfile *string           `json:"gateway_rewrite_profile,omitempty"`
		Capabilities          map[string]any            `json:"capabilities,omitempty"`
		CompatFlags           map[string]any            `json:"compat_flags,omitempty"`
		RequestOptions        map[string]any            `json:"request_options,omitempty"`
		DiscoveredModels      []gateway.DiscoveredModel `json:"discovered_models,omitempty"`
		Enabled               *bool                     `json:"enabled,omitempty"`
	}
}

type UpdateGatewayProviderInput struct {
	ID   string `path:"id"`
	Body struct {
		Name                  *string                   `json:"name,omitempty"`
		Protocol              *string                   `json:"protocol,omitempty"`
		AuthMode              *string                   `json:"auth_mode,omitempty"`
		PricingCurrency       *string                   `json:"pricing_currency,omitempty"`
		BaseURL               *string                   `json:"base_url,omitempty"`
		APIKey                *string                   `json:"api_key,omitempty"`
		ExtraHeaders          map[string]string         `json:"extra_headers,omitempty"`
		ClearExtraHeaders     bool                      `json:"clear_extra_headers,omitempty"`
		RemoveExtraHeaderKeys []string                  `json:"remove_extra_header_keys,omitempty"`
		IsLocal               *bool                     `json:"is_local,omitempty"`
		GatewayRewriteProfile *string                   `json:"gateway_rewrite_profile,omitempty"`
		Capabilities          map[string]any            `json:"capabilities,omitempty"`
		CompatFlags           map[string]any            `json:"compat_flags,omitempty"`
		RequestOptions        map[string]any            `json:"request_options,omitempty"`
		DiscoveredModels      []gateway.DiscoveredModel `json:"discovered_models,omitempty"`
		ExpectedRevision      *int64                    `json:"expected_revision,omitempty"`
		Revision              *int64                    `json:"revision,omitempty"`
		Enabled               *bool                     `json:"enabled,omitempty"`
	}
}

type DiscoverGatewayProviderInput struct {
	ID      string `path:"id"`
	Persist string `query:"persist"`
}

type GatewayProviderOutput struct {
	Body gateway.Provider
}

type GatewayProviderTestOutput struct {
	Body gateway.ProviderTestResult
}

type ListGatewayAliasesOutput struct {
	Body struct {
		Items []gateway.ModelAlias `json:"items"`
	}
}

type UpsertGatewayAliasInput struct {
	Body struct {
		Alias                      string                   `json:"alias" minLength:"1"`
		ProviderID                 string                   `json:"provider_id" minLength:"1"`
		UpstreamModel              string                   `json:"upstream_model" minLength:"1"`
		FallbackProviderID         *string                  `json:"fallback_provider_id,omitempty"`
		FallbackModel              *string                  `json:"fallback_model,omitempty"`
		FallbackChain              []gateway.FallbackTarget `json:"fallback_chain,omitempty"`
		RoutingStrategy            string                   `json:"routing_strategy,omitempty"`
		RateLimitRPM               *int                     `json:"rate_limit_rpm,omitempty"`
		RateLimitTPM               *int                     `json:"rate_limit_tpm,omitempty"`
		DailyBudgetMicros          *int64                   `json:"daily_budget_micros,omitempty"`
		PricingCurrency            string                   `json:"pricing_currency,omitempty"`
		PricingOverrides           map[string]any           `json:"pricing_overrides,omitempty"`
		ModelCapabilities          map[string]any           `json:"model_capabilities,omitempty"`
		EmbeddingDim               *int                     `json:"embedding_dim,omitempty"`
		InputPricePer1MCents       float64                  `json:"input_price_per_1m_cents,omitempty"`
		OutputPricePer1MCents      float64                  `json:"output_price_per_1m_cents,omitempty"`
		CachedInputPricePer1MCents float64                  `json:"cached_input_price_per_1m_cents,omitempty"`
	}
}

type GatewayAliasOutput struct {
	Body gateway.ModelAlias
}

type UsageSummaryInput struct {
	Days int `query:"days" default:"30"`
}

type UsageSummaryOutput struct {
	Body gateway.UsageSummaryReport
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

func registerAuthAndSetupRoutes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "get-setup-status",
		Method:      http.MethodGet,
		Path:        "/api/v1/setup/status",
		Summary:     "Check whether FDBase cold-start initialization is complete",
		Tags:        []string{"Setup"},
	}, func(ctx context.Context, _ *struct{}) (*SetupStatusOutput, error) {
		out := &SetupStatusOutput{}
		out.Body.Brand = currentBrand(deps)
		out.Body.SetupTokenRequired = strings.TrimSpace(deps.Config.SetupToken) != ""
		if deps.Auth == nil {
			out.Body.Initialized = true
			out.Body.Mode = auth.ModeOPC
			out.Body.BaseCurrency = "USD"
			out.Body.DefaultLocale = "en"
			out.Body.DefaultTimezone = "UTC"
			return out, nil
		}
		st, err := deps.Auth.SetupStatus(ctx)
		if err != nil {
			return nil, mapErr(err)
		}
		out.Body.Initialized = st.Initialized
		out.Body.OrgID = st.OrgID
		out.Body.OrgName = st.OrgName
		out.Body.Mode = st.Mode
		out.Body.BaseCurrency = st.BaseCurrency
		out.Body.DefaultLocale = st.DefaultLocale
		out.Body.DefaultTimezone = st.DefaultTimezone
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "bootstrap-setup",
		Method:        http.MethodPost,
		Path:          "/api/v1/setup/bootstrap",
		Summary:       "Initialize organization, owner account, personal space, and optional initial model provider",
		Tags:          []string{"Setup"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *SetupBootstrapInput) (*SetupBootstrapOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service requires PostgreSQL backend")
		}
		if expectedToken := strings.TrimSpace(deps.Config.SetupToken); expectedToken != "" {
			provided := strings.TrimSpace(in.SetupTokenHeader)
			if provided == "" {
				provided = strings.TrimSpace(in.Body.SetupToken)
			}
			if subtle.ConstantTimeCompare([]byte(provided), []byte(expectedToken)) != 1 {
				return nil, huma.Error403Forbidden("valid setup token required")
			}
		}
		meta := metaFromContext(ctx)
		res, err := deps.Auth.Bootstrap(ctx, auth.BootstrapInput{
			OrgName:         in.Body.OrgName,
			Mode:            in.Body.Mode,
			BaseCurrency:    in.Body.BaseCurrency,
			DefaultLocale:   in.Body.DefaultLocale,
			DefaultTimezone: in.Body.DefaultTimezone,
			Username:        in.Body.Username,
			Email:           in.Body.Email,
			DisplayName:     in.Body.DisplayName,
			Password:        in.Body.Password,
			IP:              meta.clientIP,
			UserAgent:       meta.userAgent,
		})
		if err != nil {
			return nil, mapErr(err)
		}

		if deps.KBVFS != nil && res.PersonalSpaceSlug != "" {
			_, _ = deps.KBVFS.EnsureSpaceRoot(res.PersonalSpaceSlug, res.User.DisplayName+" Space", "Personal workspace")
		}

		// Reconcile the empty seeded "personal" placeholder space after bootstrap creates the
		// owner's personal-<username> space so the workspace only exposes a single personal space.
		if res.PersonalSpaceSlug != "" && res.PersonalSpaceSlug != "personal" {
			if pool := pgPoolFromDeps(deps); pool != nil {
				reconcilePlaceholderPersonalSpace(ctx, pool, res.Org.ID)
			}
		}

		// Optional initial provider + default alias onboarding during cold-start
		if in.Body.Provider != nil && deps.Gateway != nil {
			pIn := in.Body.Provider
			isLocalPreset := (pIn.IsLocal != nil && *pIn.IsLocal) ||
				strings.EqualFold(strings.TrimSpace(pIn.AuthMode), gateway.AuthModeNone) ||
				strings.EqualFold(strings.TrimSpace(pIn.PresetSlug), "ollama")
			if !isLocalPreset && strings.TrimSpace(pIn.PresetSlug) != "" {
				if entry, ok := gateway.LookupCatalog(pIn.PresetSlug); ok && entry.IsLocal {
					isLocalPreset = true
				}
			}
			if strings.TrimSpace(pIn.APIKey) != "" || isLocalPreset {
				slug := strings.TrimSpace(pIn.PresetSlug)
				if slug == "" {
					slug = "primary"
				}
				name := strings.TrimSpace(pIn.Name)
				if name == "" {
					name = slug
				}
				created, pErr := deps.Gateway.CreateProvider(ctx, gateway.CreateProviderInput{
					OrgID:           res.Org.ID,
					Slug:            slug,
					Name:            name,
					ProviderPreset:  pIn.PresetSlug,
					Protocol:        pIn.Protocol,
					AuthMode:        pIn.AuthMode,
					PricingCurrency: pIn.PricingCurrency,
					BaseURL:         pIn.BaseURL,
					APIKey:          pIn.APIKey,
					ExtraHeaders:    pIn.ExtraHeaders,
					IsLocal:         pIn.IsLocal,
					CompatFlags:     pIn.CompatFlags,
					RequestOptions:  pIn.RequestOptions,
				})
				if pErr == nil && strings.TrimSpace(pIn.DefaultModel) != "" {
					_, _ = deps.Gateway.UpsertAlias(ctx, gateway.UpsertAliasInput{
						OrgID:         res.Org.ID,
						Alias:         "default",
						ProviderID:    created.ID,
						UpstreamModel: strings.TrimSpace(pIn.DefaultModel),
					})
				}
			}
		}

		out := &SetupBootstrapOutput{
			SetCookie: buildSessionCookieHeader(res.SessionToken, res.SessionExpiresAt, meta.isSecure),
		}
		out.Body.Initialized = true
		out.Body.Org = res.Org
		out.Body.User = res.User
		out.Body.PersonalSpaceID = res.PersonalSpaceID
		out.Body.PersonalSpaceSlug = res.PersonalSpaceSlug
		out.Body.SessionID = res.SessionID
		out.Body.SessionExpiresAt = res.SessionExpiresAt
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "auth-login",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/login",
		Summary:     "Authenticate with username and password and issue HttpOnly session cookie",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, in *LoginInput) (*LoginOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service requires PostgreSQL backend")
		}
		meta := metaFromContext(ctx)
		res, err := deps.Auth.LoginWithUserAgent(ctx, in.Body.Username, in.Body.Password, meta.clientIP, meta.userAgent)
		if err != nil {
			return nil, mapErr(err)
		}
		out := &LoginOutput{
			SetCookie: buildSessionCookieHeader(res.SessionToken, res.ExpiresAt, meta.isSecure),
		}
		out.Body.SessionID = res.SessionID
		out.Body.ExpiresAt = res.ExpiresAt
		out.Body.User = res.User
		out.Body.Org = res.Org
		if in.Body.IssueDesktopToken || strings.EqualFold(strings.TrimSpace(in.Body.ClientType), "desktop") {
			dt, dtErr := deps.Auth.CreateDesktopToken(ctx, res.User, in.Body.DeviceName, nil, nil)
			if dtErr != nil {
				return nil, mapErr(dtErr)
			}
			out.Body.DesktopToken = dt.RawToken
			out.Body.DesktopTokenID = dt.Token.ID
			out.Body.DesktopTokenExpiresAt = dt.Token.ExpiresAt
			out.Body.DesktopTokenScopes = dt.Token.Scopes
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "auth-logout",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/logout",
		Summary:     "Revoke current session and clear HttpOnly session cookie",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, _ *struct{}) (*LogoutOutput, error) {
		meta := metaFromContext(ctx)
		if deps.Auth != nil && meta.sessionCookie != "" {
			_ = deps.Auth.Logout(ctx, meta.sessionCookie)
		}
		out := &LogoutOutput{
			SetCookie: buildClearSessionCookieHeader(meta.isSecure),
		}
		out.Body.OK = true
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "auth-me",
		Method:      http.MethodGet,
		Path:        "/api/v1/auth/me",
		Summary:     "Get currently authenticated user and organization",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, _ *struct{}) (*AuthMeOutput, error) {
		p, ok := auth.PrincipalFromContext(ctx)
		if !ok {
			if deps.Auth == nil {
				out := &AuthMeOutput{}
				out.Body.User = auth.User{
					ID:          "00000000-0000-0000-0000-000000000001",
					OrgID:       defaultOrgID,
					Username:    "local-dev",
					DisplayName: "Local Developer",
					Role:        auth.RoleOwner,
					Locale:      "en",
					Timezone:    "UTC",
					Status:      auth.StatusActive,
				}
				out.Body.Org = auth.Organization{
					ID:              defaultOrgID,
					Slug:            "default",
					Name:            "FDBase Local",
					Mode:            auth.ModeOPC,
					BaseCurrency:    "USD",
					DefaultLocale:   "en",
					DefaultTimezone: "UTC",
				}
				out.Body.AuthMethod = "none"
				return out, nil
			}
			return nil, huma.Error401Unauthorized("authentication required")
		}
		out := &AuthMeOutput{}
		out.Body.User = p.User
		out.Body.Org = p.Org
		out.Body.AuthMethod = p.AuthMethod
		out.Body.SessionID = p.SessionID
		out.Body.HasPassword = p.User.HasPassword
		out.Body.MustChangePassword = p.User.MustChangePassword
		out.Body.Scopes = p.Scopes
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-organization",
		Method:      http.MethodPatch,
		Path:        "/api/v1/auth/organization",
		Summary:     "Update current organization preferences (name, currency, locale, timezone)",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, in *UpdateOrganizationInput) (*UpdateOrganizationOutput, error) {
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		if in.Body.Mode != nil && deps.Auth != nil && p.User.Role != auth.RoleOwner {
			return nil, huma.Error403Forbidden("only organization owner may switch operating mode")
		}
		if deps.Auth == nil {
			org := auth.Organization{
				ID:              defaultOrgID,
				Slug:            "default",
				Name:            "FDBase Local",
				Mode:            auth.ModeOPC,
				BaseCurrency:    "USD",
				DefaultLocale:   "en",
				DefaultTimezone: "UTC",
			}
			if in.Body.Name != nil && strings.TrimSpace(*in.Body.Name) != "" {
				org.Name = strings.TrimSpace(*in.Body.Name)
			}
			if in.Body.Mode != nil && auth.ValidMode(strings.ToLower(strings.TrimSpace(*in.Body.Mode))) {
				org.Mode = strings.ToLower(strings.TrimSpace(*in.Body.Mode))
			}
			if in.Body.BaseCurrency != nil && strings.TrimSpace(*in.Body.BaseCurrency) != "" {
				org.BaseCurrency = strings.ToUpper(strings.TrimSpace(*in.Body.BaseCurrency))
			}
			if in.Body.DefaultLocale != nil && strings.TrimSpace(*in.Body.DefaultLocale) != "" {
				org.DefaultLocale = strings.TrimSpace(*in.Body.DefaultLocale)
			}
			if in.Body.DefaultTimezone != nil && strings.TrimSpace(*in.Body.DefaultTimezone) != "" {
				org.DefaultTimezone = strings.TrimSpace(*in.Body.DefaultTimezone)
			}
			out := &UpdateOrganizationOutput{}
			out.Body.Org = org
			return out, nil
		}
		org, err := deps.Auth.UpdateOrganization(ctx, auth.UpdateOrganizationInput{
			OrgID:           p.Org.ID,
			Name:            in.Body.Name,
			Mode:            in.Body.Mode,
			BaseCurrency:    in.Body.BaseCurrency,
			DefaultLocale:   in.Body.DefaultLocale,
			DefaultTimezone: in.Body.DefaultTimezone,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		coreops.RecordAudit(ctx, pgPoolFromDeps(deps), coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "org.updated",
			TargetType: "organization",
			TargetID:   p.Org.ID,
			IPAddr:     metaFromContext(ctx).clientIP,
			Detail: map[string]any{
				"mode":             org.Mode,
				"base_currency":    org.BaseCurrency,
				"default_timezone": org.DefaultTimezone,
			},
		})
		out := &UpdateOrganizationOutput{}
		out.Body.Org = org
		return out, nil
	})

	listAPITokensHandler := func(ctx context.Context, _ *struct{}) (*ListAPITokensOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		p, ok := auth.PrincipalFromContext(ctx)
		if !ok {
			return nil, huma.Error401Unauthorized("authentication required")
		}
		items, err := deps.Auth.ListAPITokens(ctx, p.User.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []auth.APIToken{}
		}
		out := &ListAPITokensOutput{}
		out.Body.Items = items
		return out, nil
	}

	huma.Register(api, huma.Operation{
		OperationID: "list-api-tokens",
		Method:      http.MethodGet,
		Path:        "/api/v1/auth/tokens",
		Summary:     "List personal API tokens for current user",
		Tags:        []string{"Auth"},
	}, listAPITokensHandler)

	huma.Register(api, huma.Operation{
		OperationID: "list-api-tokens-alias",
		Method:      http.MethodGet,
		Path:        "/api/v1/auth/api-tokens",
		Summary:     "List personal API tokens for current user (alias for /auth/tokens)",
		Tags:        []string{"Auth"},
	}, listAPITokensHandler)

	listAPITokenScopesHandler := func(ctx context.Context, _ *struct{}) (*ListAPITokenScopesOutput, error) {
		if deps.Auth != nil {
			if _, ok := auth.PrincipalFromContext(ctx); !ok {
				return nil, huma.Error401Unauthorized("authentication required")
			}
		}
		out := &ListAPITokenScopesOutput{}
		out.Body.Items = auth.DefaultAPITokenScopes()
		return out, nil
	}

	huma.Register(api, huma.Operation{
		OperationID: "list-api-token-scopes",
		Method:      http.MethodGet,
		Path:        "/api/v1/auth/api-tokens/scopes",
		Summary:     "List supported scopes for personal API tokens",
		Tags:        []string{"Auth"},
	}, listAPITokenScopesHandler)

	huma.Register(api, huma.Operation{
		OperationID: "list-auth-token-scopes",
		Method:      http.MethodGet,
		Path:        "/api/v1/auth/tokens/scopes",
		Summary:     "List supported scopes for personal API tokens",
		Tags:        []string{"Auth"},
	}, listAPITokenScopesHandler)

	createAPITokenHandler := func(ctx context.Context, in *CreateAPITokenInput) (*CreateAPITokenOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		p, err := requireSessionCookie(ctx, deps)
		if err != nil {
			return nil, err
		}
		var exp *time.Time
		if in.Body.ExpiresInDays > 0 {
			t := time.Now().UTC().AddDate(0, 0, in.Body.ExpiresInDays)
			exp = &t
		}
		created, err := deps.Auth.CreateAPIToken(ctx, p.User, in.Body.Name, in.Body.Scopes, exp)
		if err != nil {
			return nil, mapErr(err)
		}
		coreops.RecordAudit(ctx, pgPoolFromDeps(deps), coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "auth.api_token_created",
			TargetType: "api_token",
			TargetID:   created.Token.ID,
			IPAddr:     metaFromContext(ctx).clientIP,
			Detail: map[string]any{
				"name":   created.Token.Name,
				"scopes": created.Token.Scopes,
			},
		})
		return &CreateAPITokenOutput{Body: created}, nil
	}

	huma.Register(api, huma.Operation{
		OperationID:   "create-api-token",
		Method:        http.MethodPost,
		Path:          "/api/v1/auth/tokens",
		Summary:       "Create a personal fdb_ API token",
		Tags:          []string{"Auth"},
		DefaultStatus: http.StatusCreated,
	}, createAPITokenHandler)

	huma.Register(api, huma.Operation{
		OperationID:   "create-api-token-alias",
		Method:        http.MethodPost,
		Path:          "/api/v1/auth/api-tokens",
		Summary:       "Create a personal fdb_ API token (alias for /auth/tokens)",
		Tags:          []string{"Auth"},
		DefaultStatus: http.StatusCreated,
	}, createAPITokenHandler)

	rotateAPITokenHandler := func(ctx context.Context, in *RotateAPITokenInput) (*CreateAPITokenOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		p, err := requireSessionCookie(ctx, deps)
		if err != nil {
			return nil, err
		}
		expDays := 0
		if in.Body != nil {
			expDays = in.Body.ExpiresInDays
		}
		created, err := deps.Auth.RotateAPIToken(ctx, p.User, in.ID, expDays)
		if err != nil {
			return nil, mapErr(err)
		}
		coreops.RecordAudit(ctx, pgPoolFromDeps(deps), coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "auth.api_token_rotated",
			TargetType: "api_token",
			TargetID:   created.Token.ID,
			IPAddr:     metaFromContext(ctx).clientIP,
			Detail: map[string]any{
				"previous_id": in.ID,
				"name":        created.Token.Name,
			},
		})
		return &CreateAPITokenOutput{Body: created}, nil
	}

	huma.Register(api, huma.Operation{
		OperationID: "rotate-api-token",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/api-tokens/{id}/rotate",
		Summary:     "Atomically rotate a personal API token, revoking the previous credential and issuing a new fdb_ token (cookie-only)",
		Tags:        []string{"Auth"},
	}, rotateAPITokenHandler)

	huma.Register(api, huma.Operation{
		OperationID: "rotate-auth-token",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/tokens/{id}/rotate",
		Summary:     "Atomically rotate a personal API token (cookie-only)",
		Tags:        []string{"Auth"},
	}, rotateAPITokenHandler)

	revokeAPITokenHandler := func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		p, ok := auth.PrincipalFromContext(ctx)
		if !ok {
			return nil, huma.Error401Unauthorized("authentication required")
		}
		if err := deps.Auth.RevokeAPIToken(ctx, p.User, in.ID); err != nil {
			return nil, mapErr(err)
		}
		coreops.RecordAudit(ctx, pgPoolFromDeps(deps), coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "auth.api_token_revoked",
			TargetType: "api_token",
			TargetID:   in.ID,
			IPAddr:     metaFromContext(ctx).clientIP,
		})
		out := &DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	}

	huma.Register(api, huma.Operation{
		OperationID: "revoke-api-token",
		Method:      http.MethodDelete,
		Path:        "/api/v1/auth/tokens/{id}",
		Summary:     "Revoke a personal API token",
		Tags:        []string{"Auth"},
	}, revokeAPITokenHandler)

	huma.Register(api, huma.Operation{
		OperationID: "revoke-api-token-alias",
		Method:      http.MethodDelete,
		Path:        "/api/v1/auth/api-tokens/{id}",
		Summary:     "Revoke a personal API token (alias for /auth/tokens/{id})",
		Tags:        []string{"Auth"},
	}, revokeAPITokenHandler)

	huma.Register(api, huma.Operation{
		OperationID: "list-users",
		Method:      http.MethodGet,
		Path:        "/api/v1/users",
		Summary:     "List organization users",
		Tags:        []string{"Users"},
	}, func(ctx context.Context, _ *struct{}) (*ListUsersOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := deps.Auth.ListUsers(ctx, p.Org.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []auth.User{}
		}
		out := &ListUsersOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-user",
		Method:        http.MethodPost,
		Path:          "/api/v1/users",
		Summary:       "Create a new organization user",
		Tags:          []string{"Users"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateUserInput) (*UserOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		if _, err := requireSessionCookie(ctx, deps); err != nil {
			return nil, err
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		u, err := deps.Auth.CreateUser(ctx, p.User, in.Body)
		if err != nil {
			return nil, mapErr(err)
		}
		coreops.RecordAudit(ctx, pgPoolFromDeps(deps), coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "user.created",
			TargetType: "user",
			TargetID:   u.ID,
			IPAddr:     metaFromContext(ctx).clientIP,
			Detail: map[string]any{
				"username": u.Username,
				"role":     u.Role,
			},
		})
		return &UserOutput{Body: u}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "disable-user",
		Method:      http.MethodPost,
		Path:        "/api/v1/users/{id}/disable",
		Summary:     "Disable user account and immediately revoke all sessions, API tokens, RunTokens, SSE streams, and personal ComputeNode WS tunnels",
		Tags:        []string{"Users"},
	}, func(ctx context.Context, in *IDPathInput) (*DisableUserOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		if _, err := requireSessionCookie(ctx, deps); err != nil {
			return nil, err
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := deps.Auth.DisableUser(ctx, p.User, in.ID); err != nil {
			return nil, mapErr(err)
		}
		executeUserRevocationCascade(ctx, deps, p.Org.ID, in.ID, "user_disabled", int(bridge.StatusCodeUserDisabled))
		u, err := deps.Auth.GetUser(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		coreops.RecordAudit(ctx, pgPoolFromDeps(deps), coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "user.disabled",
			TargetType: "user",
			TargetID:   u.ID,
			IPAddr:     metaFromContext(ctx).clientIP,
			Detail: map[string]any{
				"username": u.Username,
			},
		})
		out := &DisableUserOutput{}
		out.Body.User = u
		out.Body.Disabled = true
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-space-grants",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/grants",
		Summary:     "List RBAC grants for a space",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*ListSpaceGrantsOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermAdmin); err != nil {
			return nil, err
		}
		items, err := deps.Auth.ListSpaceGrants(ctx, sp.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []auth.SpaceGrant{}
		}
		out := &ListSpaceGrantsOutput{}
		out.Body.SpaceID = sp.ID
		out.Body.Slug = sp.Slug
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "upsert-space-grant",
		Method:      http.MethodPut,
		Path:        "/api/v1/spaces/{slug}/grants",
		Summary:     "Create or update an RBAC grant on a space",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *UpsertSpaceGrantInput) (*SpaceGrantOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		p, ok := auth.PrincipalFromContext(ctx)
		if !ok {
			return nil, huma.Error401Unauthorized("authentication required")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		grant, err := deps.Auth.UpsertSpaceGrant(ctx, p.User, auth.UpsertSpaceGrantInput{
			SpaceID:     sp.ID,
			SubjectType: in.Body.SubjectType,
			SubjectID:   in.Body.SubjectID,
			Permission:  in.Body.Permission,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &SpaceGrantOutput{Body: grant}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-space-grant",
		Method:      http.MethodDelete,
		Path:        "/api/v1/spaces/{slug}/grants",
		Summary:     "Revoke an RBAC grant on a space",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *DeleteSpaceGrantInput) (*DeletedOutput, error) {
		if deps.Auth == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "auth service unavailable")
		}
		p, ok := auth.PrincipalFromContext(ctx)
		if !ok {
			return nil, huma.Error401Unauthorized("authentication required")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		subjectType := strings.TrimSpace(in.SubjectType)
		if subjectType == "" {
			subjectType = "user"
		}
		if err := deps.Auth.DeleteSpaceGrant(ctx, p.User, sp.ID, subjectType, strings.TrimSpace(in.SubjectID)); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
		out.Body.Deleted = strings.TrimSpace(in.SubjectID)
		return out, nil
	})

	registerAuthLifecycleRoutes(api, deps)
	registerOIDCRoutes(api, deps)
}

func requireAuthOrUninitialized(ctx context.Context, deps Dependencies) error {
	if deps.Auth == nil {
		return nil
	}
	if _, ok := auth.PrincipalFromContext(ctx); ok {
		return nil
	}
	if isSystemUninitialized(ctx, deps) {
		return nil
	}
	return huma.Error401Unauthorized("authentication required")
}

func requireAdminOrUninitialized(ctx context.Context, deps Dependencies) error {
	if deps.Auth == nil {
		return nil
	}
	if p, ok := auth.PrincipalFromContext(ctx); ok {
		if p.User.Role != auth.RoleOwner && p.User.Role != auth.RoleAdmin {
			return huma.Error403Forbidden("owner or admin role required")
		}
		return nil
	}
	if isSystemUninitialized(ctx, deps) {
		return nil
	}
	return huma.Error401Unauthorized("authentication required")
}

func registerGatewayRoutes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "list-gateway-presets",
		Method:      http.MethodGet,
		Path:        "/api/v1/gateway/presets",
		Summary:     "List built-in global and domestic model provider presets",
		Tags:        []string{"Gateway"},
	}, func(_ context.Context, _ *struct{}) (*ListGatewayPresetsOutput, error) {
		items := gateway.BuiltinPresets()
		if items == nil {
			items = []gateway.ProviderPreset{}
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
		matched := gateway.SearchCatalog(in.Q, in.Region, in.Protocol, 0)
		if matched == nil {
			matched = []gateway.CatalogEntry{}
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
		if err := requireAuthOrUninitialized(ctx, deps); err != nil {
			return nil, err
		}
		raw := in.Body.Raw
		if strings.TrimSpace(raw) == "" {
			raw = in.Body.Text
		}
		res, err := gateway.ParsePaste(raw)
		if err != nil {
			return nil, mapGatewayErr(err)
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
		if err := requireAdminOrUninitialized(ctx, deps); err != nil {
			return nil, err
		}
		res, err := gateway.ProbeDraft(ctx, in.Body, gatewayNetworkPolicy(deps))
		if err != nil {
			return nil, mapGatewayErr(err)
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
		if deps.Gateway == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "model gateway requires PostgreSQL backend")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		model := strings.TrimSpace(in.Model)
		if in.Body != nil && strings.TrimSpace(in.Body.Model) != "" {
			model = strings.TrimSpace(in.Body.Model)
		}
		res, err := deps.Gateway.ProbeModel(ctx, p.Org.ID, in.ID, model)
		if err != nil {
			return nil, mapGatewayErr(err)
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
		if err := requireAdminOrUninitialized(ctx, deps); err != nil {
			return nil, err
		}
		res, err := gateway.DiscoverDraft(ctx, in.Body, gatewayNetworkPolicy(deps))
		if err != nil {
			return nil, mapGatewayErr(err)
		}
		if res.Models == nil {
			res.Models = []gateway.DiscoveredModel{}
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
		if deps.Gateway == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "model gateway requires PostgreSQL backend")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		persistFlag := strings.ToLower(strings.TrimSpace(in.Persist))
		persist := persistFlag != "0" && persistFlag != "false"
		res, err := deps.Gateway.DiscoverModelsWithOptions(ctx, p.Org.ID, in.ID, persist)
		if err != nil {
			return nil, mapGatewayErr(err)
		}
		if res.Models == nil {
			res.Models = []gateway.DiscoveredModel{}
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
		if deps.Gateway == nil {
			out := &ListGatewayProvidersOutput{}
			out.Body.Items = []gateway.Provider{}
			return out, nil
		}
		items, err := deps.Gateway.ListProviders(ctx, currentOrgID(ctx))
		if err != nil {
			return nil, mapGatewayErr(err)
		}
		if items == nil {
			items = []gateway.Provider{}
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
		if deps.Gateway == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "model gateway requires PostgreSQL backend")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		preset := strings.TrimSpace(in.Body.ProviderPreset)
		if preset == "" {
			preset = strings.TrimSpace(in.Body.PresetSlug)
		}
		created, err := deps.Gateway.CreateProvider(ctx, gateway.CreateProviderInput{
			OrgID:                 currentOrgID(ctx),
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
			return nil, mapGatewayErr(err)
		}
		coreops.RecordAudit(ctx, pgPoolFromDeps(deps), coreops.AuditWriteInput{
			OrgID:      currentOrgID(ctx),
			ActorType:  "user",
			ActorID:    currentUserID(ctx),
			Action:     "gateway.provider_created",
			TargetType: "model_provider",
			TargetID:   created.ID,
			IPAddr:     metaFromContext(ctx).clientIP,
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
		if deps.Gateway == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "model gateway requires PostgreSQL backend")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		expectedRev := in.Body.ExpectedRevision
		if expectedRev == nil {
			expectedRev = in.Body.Revision
		}
		updated, err := deps.Gateway.UpdateProvider(ctx, gateway.UpdateProviderInput{
			OrgID:                 currentOrgID(ctx),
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
			return nil, mapGatewayErr(err)
		}
		coreops.RecordAudit(ctx, pgPoolFromDeps(deps), coreops.AuditWriteInput{
			OrgID:      currentOrgID(ctx),
			ActorType:  "user",
			ActorID:    currentUserID(ctx),
			Action:     "gateway.provider_updated",
			TargetType: "model_provider",
			TargetID:   updated.ID,
			IPAddr:     metaFromContext(ctx).clientIP,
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
	}, func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.Gateway == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "model gateway requires PostgreSQL backend")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		if err := deps.Gateway.DeleteProvider(ctx, currentOrgID(ctx), in.ID); err != nil {
			return nil, mapGatewayErr(err)
		}
		coreops.RecordAudit(ctx, pgPoolFromDeps(deps), coreops.AuditWriteInput{
			OrgID:      currentOrgID(ctx),
			ActorType:  "user",
			ActorID:    currentUserID(ctx),
			Action:     "gateway.provider_deleted",
			TargetType: "model_provider",
			TargetID:   in.ID,
			IPAddr:     metaFromContext(ctx).clientIP,
		})
		out := &DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "test-gateway-provider",
		Method:      http.MethodPost,
		Path:        "/api/v1/gateway/providers/{id}/test",
		Summary:     "Probe a configured model provider's upstream reachability, auth, and latency",
		Tags:        []string{"Gateway"},
	}, func(ctx context.Context, in *IDPathInput) (*GatewayProviderTestOutput, error) {
		if deps.Gateway == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "model gateway requires PostgreSQL backend")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := deps.Gateway.TestProvider(ctx, p.Org.ID, in.ID)
		if err != nil {
			return nil, mapGatewayErr(err)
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
		if deps.Gateway == nil {
			out := &ListGatewayAliasesOutput{}
			out.Body.Items = []gateway.ModelAlias{}
			return out, nil
		}
		items, err := deps.Gateway.ListAliases(ctx, currentOrgID(ctx))
		if err != nil {
			return nil, mapGatewayErr(err)
		}
		if items == nil {
			items = []gateway.ModelAlias{}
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
		if deps.Gateway == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "model gateway requires PostgreSQL backend")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		alias, err := deps.Gateway.UpsertAlias(ctx, gateway.UpsertAliasInput{
			OrgID:                      currentOrgID(ctx),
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
			return nil, mapGatewayErr(err)
		}
		coreops.RecordAudit(ctx, pgPoolFromDeps(deps), coreops.AuditWriteInput{
			OrgID:      currentOrgID(ctx),
			ActorType:  "user",
			ActorID:    currentUserID(ctx),
			Action:     "gateway.alias_upserted",
			TargetType: "model_alias",
			TargetID:   alias.Alias,
			IPAddr:     metaFromContext(ctx).clientIP,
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
		if deps.Gateway == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "model gateway requires PostgreSQL backend")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := deps.Gateway.ProbeAlias(ctx, p.Org.ID, in.Alias)
		if err != nil {
			return nil, mapGatewayErr(err)
		}
		return &ProbeGatewayAliasOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-gateway-alias",
		Method:      http.MethodDelete,
		Path:        "/api/v1/gateway/aliases/{alias}",
		Summary:     "Delete a logical model alias binding",
		Tags:        []string{"Gateway"},
	}, func(ctx context.Context, in *GatewayAliasPathInput) (*DeletedOutput, error) {
		if deps.Gateway == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "model gateway requires PostgreSQL backend")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		if err := deps.Gateway.DeleteAlias(ctx, currentOrgID(ctx), in.Alias); err != nil {
			return nil, mapGatewayErr(err)
		}
		coreops.RecordAudit(ctx, pgPoolFromDeps(deps), coreops.AuditWriteInput{
			OrgID:      currentOrgID(ctx),
			ActorType:  "user",
			ActorID:    currentUserID(ctx),
			Action:     "gateway.alias_deleted",
			TargetType: "model_alias",
			TargetID:   in.Alias,
			IPAddr:     metaFromContext(ctx).clientIP,
		})
		out := &DeletedOutput{}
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
		if deps.Gateway == nil {
			return &UsageSummaryOutput{Body: gateway.UsageSummaryReport{
				OrgID:        currentOrgID(ctx),
				BaseCurrency: "USD",
				Days:         days,
				BySpace:      []gateway.SpaceUsageSummary{},
				ByModel:      []gateway.ModelUsageSummary{},
				ByCurrency:   []gateway.CurrencyUsageSummary{},
			}}, nil
		}
		report, err := deps.Gateway.UsageSummary(ctx, currentOrgID(ctx), days)
		if err != nil {
			return nil, mapGatewayErr(err)
		}
		if report.BySpace == nil {
			report.BySpace = []gateway.SpaceUsageSummary{}
		}
		if report.ByModel == nil {
			report.ByModel = []gateway.ModelUsageSummary{}
		}
		if report.ByCurrency == nil {
			report.ByCurrency = []gateway.CurrencyUsageSummary{}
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
		if deps.RunTokens == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "run token manager unavailable")
		}
		orgID := currentOrgID(ctx)
		userID := currentUserID(ctx)

		spaceID := strings.TrimSpace(in.Body.SpaceID)
		if spaceID == "" && strings.TrimSpace(in.Body.SpaceSlug) != "" && deps.Store != nil {
			sp, err := deps.Store.GetSpaceBySlug(ctx, strings.TrimSpace(in.Body.SpaceSlug))
			if err != nil {
				return nil, mapErr(err)
			}
			spaceID = sp.ID
		}
		if spaceID != "" {
			if err := checkSpacePermission(ctx, deps, spaceID, auth.PermRead); err != nil {
				return nil, err
			}
		}

		policy := strings.TrimSpace(in.Body.ModelPolicy)
		if spaceID != "" && deps.Gateway != nil {
			if spPolicy, err := deps.Gateway.SpaceModelPolicy(ctx, spaceID); err == nil && spPolicy == gateway.ModelPolicyLocalOnly {
				policy = gateway.ModelPolicyLocalOnly
			}
		}
		if policy == "" {
			policy = gateway.ModelPolicyAny
		}

		runID := strings.TrimSpace(in.Body.RunID)
		if runID == "" {
			runID = uuid.NewString()
		}
		ttl := time.Duration(in.Body.TTLSeconds) * time.Second
		claims := gateway.RunTokenClaims{
			RunID:          runID,
			OrgID:          orgID,
			UserID:         userID,
			SpaceID:        spaceID,
			ConversationID: strings.TrimSpace(in.Body.ConversationID),
			ModelPolicy:    policy,
			Scopes:         in.Body.Scopes,
		}
		tok, err := deps.RunTokens.Issue(claims, ttl)
		if err != nil {
			return nil, mapGatewayErr(err)
		}
		verified, _ := deps.RunTokens.Verify(tok)
		out := &IssueRunTokenOutput{}
		out.Body.Token = tok
		out.Body.RunID = runID
		out.Body.ModelPolicy = policy
		out.Body.ExpiresAt = verified.ExpiresAt
		return out, nil
	})
}

// --- P2: Enterprise OIDC SSO, Dev Studio L2/L3, PG17 Backups & Lazy NetMesh ---

type OIDCProviderView struct {
	ID              string     `json:"id,omitempty"`
	OrgID           string     `json:"org_id,omitempty"`
	Slug            string     `json:"slug"`
	DisplayName     string     `json:"display_name"`
	IssuerURL       string     `json:"issuer_url,omitempty"`
	ClientID        string     `json:"client_id,omitempty"`
	HasClientSecret *bool      `json:"has_client_secret,omitempty"`
	Scopes          []string   `json:"scopes,omitempty"`
	AutoProvision   *bool      `json:"auto_provision,omitempty"`
	DefaultRole     string     `json:"default_role,omitempty"`
	Enabled         bool       `json:"enabled"`
	LoginURL        string     `json:"login_url"`
	CreatedAt       *time.Time `json:"created_at,omitempty"`
	UpdatedAt       *time.Time `json:"updated_at,omitempty"`
}

func toPublicOIDCProviderView(p auth.OIDCProvider) OIDCProviderView {
	return OIDCProviderView{
		Slug:        p.Slug,
		DisplayName: p.DisplayName,
		Enabled:     p.Enabled,
		LoginURL:    "/api/v1/auth/oidc/" + url.PathEscape(p.Slug) + "/login",
	}
}

func toAdminOIDCProviderView(p auth.OIDCProvider) OIDCProviderView {
	hasSecret := p.HasClientSecret
	autoProv := p.AutoProvision
	created := p.CreatedAt
	updated := p.UpdatedAt
	scopes := p.Scopes
	if scopes == nil {
		scopes = []string{}
	}
	return OIDCProviderView{
		ID:              p.ID,
		OrgID:           p.OrgID,
		Slug:            p.Slug,
		DisplayName:     p.DisplayName,
		IssuerURL:       p.IssuerURL,
		ClientID:        p.ClientID,
		HasClientSecret: &hasSecret,
		Scopes:          scopes,
		AutoProvision:   &autoProv,
		DefaultRole:     p.DefaultRole,
		Enabled:         p.Enabled,
		LoginURL:        "/api/v1/auth/oidc/" + url.PathEscape(p.Slug) + "/login",
		CreatedAt:       &created,
		UpdatedAt:       &updated,
	}
}

type ListOIDCProvidersInput struct {
	All string `query:"all"`
}

type ListOIDCProvidersOutput struct {
	Body struct {
		Items []OIDCProviderView `json:"items"`
	}
}

type UpsertOIDCProviderBodyInput struct {
	Body struct {
		Slug              string   `json:"slug" minLength:"1"`
		DisplayName       string   `json:"display_name,omitempty"`
		IssuerURL         string   `json:"issuer_url" minLength:"1"`
		ClientID          string   `json:"client_id" minLength:"1"`
		ClientSecret      string   `json:"client_secret,omitempty"`
		ClearClientSecret bool     `json:"clear_client_secret,omitempty"`
		Scopes            []string `json:"scopes,omitempty"`
		AutoProvision     *bool    `json:"auto_provision,omitempty"`
		DefaultRole       string   `json:"default_role,omitempty"`
		Enabled           *bool    `json:"enabled,omitempty"`
	}
}

type OIDCProviderOutput struct {
	Body OIDCProviderView
}

type OIDCSlugPathInput struct {
	Slug string `path:"slug"`
}

func registerOIDCRoutes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "list-oidc-providers",
		Method:      http.MethodGet,
		Path:        "/api/v1/auth/oidc/providers",
		Summary:     "List enterprise OIDC SSO providers (public enabled-only sanitized view; ?all=1 requires owner/admin, never exposes client_secret)",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, in *ListOIDCProvidersInput) (*ListOIDCProvidersOutput, error) {
		out := &ListOIDCProvidersOutput{}
		out.Body.Items = []OIDCProviderView{}

		allFlag := strings.ToLower(strings.TrimSpace(in.All))
		wantAll := allFlag == "1" || allFlag == "true"
		if wantAll {
			if _, err := requireAdminOrOwner(ctx, deps); err != nil {
				return nil, err
			}
		}
		if deps.OIDC == nil {
			return out, nil
		}

		orgID := ""
		if wantAll {
			orgID = currentOrgID(ctx)
		}
		providers, err := deps.OIDC.ListProviders(ctx, orgID, !wantAll)
		if err != nil {
			return nil, mapErr(err)
		}
		items := make([]OIDCProviderView, 0, len(providers))
		for _, p := range providers {
			if wantAll {
				items = append(items, toAdminOIDCProviderView(p))
			} else {
				items = append(items, toPublicOIDCProviderView(p))
			}
		}
		out.Body.Items = items
		return out, nil
	})

	upsertOIDCHandler := func(ctx context.Context, in *UpsertOIDCProviderBodyInput) (*OIDCProviderOutput, error) {
		if _, err := requireSessionCookie(ctx, deps); err != nil {
			return nil, err
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		if deps.OIDC == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "oidc service requires PostgreSQL backend")
		}
		p, err := deps.OIDC.UpsertProvider(ctx, auth.UpsertOIDCProviderInput{
			OrgID:             currentOrgID(ctx),
			Slug:              in.Body.Slug,
			DisplayName:       in.Body.DisplayName,
			IssuerURL:         in.Body.IssuerURL,
			ClientID:          in.Body.ClientID,
			ClientSecret:      in.Body.ClientSecret,
			ClearClientSecret: in.Body.ClearClientSecret,
			Scopes:            in.Body.Scopes,
			AutoProvision:     in.Body.AutoProvision,
			DefaultRole:       in.Body.DefaultRole,
			Enabled:           in.Body.Enabled,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		coreops.RecordAudit(ctx, pgPoolFromDeps(deps), coreops.AuditWriteInput{
			OrgID:      currentOrgID(ctx),
			ActorType:  "user",
			ActorID:    currentUserID(ctx),
			Action:     "oidc.provider_upserted",
			TargetType: "oidc_provider",
			TargetID:   p.Slug,
			IPAddr:     metaFromContext(ctx).clientIP,
			Detail: map[string]any{
				"display_name":   p.DisplayName,
				"issuer_url":     p.IssuerURL,
				"enabled":        p.Enabled,
				"auto_provision": p.AutoProvision,
				"default_role":   p.DefaultRole,
			},
		})
		return &OIDCProviderOutput{Body: toAdminOIDCProviderView(p)}, nil
	}

	huma.Register(api, huma.Operation{
		OperationID: "test-oidc-provider",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/oidc/providers/test",
		Summary:     "Validate OIDC discovery document, JWKS reachability, and PKCE S256 support without persisting secrets (owner/admin cookie-only)",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, in *TestOIDCProviderInput) (*TestOIDCProviderOutput, error) {
		if _, err := requireSessionCookie(ctx, deps); err != nil {
			return nil, err
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		if deps.OIDC == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "oidc service requires PostgreSQL backend")
		}
		res := deps.OIDC.TestDiscovery(ctx, in.Body.IssuerURL)
		return &TestOIDCProviderOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "upsert-oidc-provider",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/oidc/providers",
		Summary:     "Create or update an enterprise OIDC SSO provider (owner/admin cookie-only, client_secret Vault-encrypted and never echoed)",
		Tags:        []string{"Auth"},
	}, upsertOIDCHandler)

	huma.Register(api, huma.Operation{
		OperationID: "put-oidc-provider",
		Method:      http.MethodPut,
		Path:        "/api/v1/auth/oidc/providers",
		Summary:     "Create or update an enterprise OIDC SSO provider via PUT (owner/admin cookie-only)",
		Tags:        []string{"Auth"},
	}, upsertOIDCHandler)

	huma.Register(api, huma.Operation{
		OperationID: "delete-oidc-provider",
		Method:      http.MethodDelete,
		Path:        "/api/v1/auth/oidc/providers/{slug}",
		Summary:     "Delete an enterprise OIDC SSO provider by slug scoped to current organization (owner/admin cookie-only)",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, in *OIDCSlugPathInput) (*DeletedOutput, error) {
		if _, err := requireSessionCookie(ctx, deps); err != nil {
			return nil, err
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		if deps.OIDC == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "oidc service requires PostgreSQL backend")
		}
		if err := deps.OIDC.DeleteProvider(ctx, p.Org.ID, in.Slug); err != nil {
			return nil, mapErr(err)
		}
		coreops.RecordAudit(ctx, pgPoolFromDeps(deps), coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "oidc.provider_deleted",
			TargetType: "oidc_provider",
			TargetID:   in.Slug,
			IPAddr:     metaFromContext(ctx).clientIP,
		})
		out := &DeletedOutput{}
		out.Body.Deleted = in.Slug
		return out, nil
	})

	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "oidc-login",
		Method:      http.MethodGet,
		Path:        "/api/v1/auth/oidc/{slug}/login",
		Summary:     "Initiate OIDC Authorization Code + PKCE S256 login flow via HTTP 302 redirect",
		Tags:        []string{"Auth"},
		Parameters: []*huma.Param{
			{Name: "slug", In: "path", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
		},
		Responses: map[string]*huma.Response{
			"302": {Description: "Redirect to enterprise OIDC identity provider authorization endpoint"},
			"404": {Description: "OIDC provider not found"},
		},
	})

	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "oidc-callback",
		Method:      http.MethodGet,
		Path:        "/api/v1/auth/oidc/{slug}/callback",
		Summary:     "Handle OIDC callback, verify JWKS RS256/ES256 ID token & PKCE, JIT provision user, and issue FDBase session cookie",
		Tags:        []string{"Auth"},
		Parameters: []*huma.Param{
			{Name: "slug", In: "path", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
			{Name: "code", In: "query", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
			{Name: "state", In: "query", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
		},
		Responses: map[string]*huma.Response{
			"302": {Description: "Session cookie issued and redirected to Web OS root"},
			"200": {Description: "JSON session response when Accept: application/json is requested"},
			"401": {Description: "ID token verification or OIDC authentication failed"},
		},
	})
}

func oidcCallbackURL(r *http.Request, publicURL, slug string) string {
	escapedSlug := url.PathEscape(strings.TrimSpace(slug))
	if r != nil {
		host := strings.TrimSpace(r.Header.Get("X-Forwarded-Host"))
		if host == "" {
			host = strings.TrimSpace(r.Host)
		}
		if host != "" {
			scheme := "http"
			if proto := strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")); proto != "" {
				if idx := strings.IndexByte(proto, ','); idx >= 0 {
					proto = strings.TrimSpace(proto[:idx])
				}
				scheme = strings.ToLower(proto)
			} else if r.TLS != nil {
				scheme = "https"
			}
			return fmt.Sprintf("%s://%s/api/v1/auth/oidc/%s/callback", scheme, host, escapedSlug)
		}
	}
	base := strings.TrimRight(strings.TrimSpace(publicURL), "/")
	if base == "" {
		base = "http://localhost:8080"
	}
	return fmt.Sprintf("%s/api/v1/auth/oidc/%s/callback", base, escapedSlug)
}

func handleOIDCLogin(deps Dependencies) http.HandlerFunc {
	return handleOIDCLoginV2(deps)
}

func handleOIDCCallback(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.OIDC == nil {
			writeJSONStatusError(w, http.StatusServiceUnavailable, "oidc service unavailable")
			return
		}
		if idpErr := strings.TrimSpace(r.URL.Query().Get("error")); idpErr != "" {
			desc := strings.TrimSpace(r.URL.Query().Get("error_description"))
			msg := idpErr
			if desc != "" {
				msg = fmt.Sprintf("%s: %s", idpErr, desc)
			}
			writeJSONStatusError(w, http.StatusUnauthorized, msg)
			return
		}

		slug := strings.TrimSpace(chi.URLParam(r, "slug"))
		code := strings.TrimSpace(r.URL.Query().Get("code"))
		state := strings.TrimSpace(r.URL.Query().Get("state"))
		redirectURI := oidcCallbackURL(r, deps.Config.PublicURL, slug)

		meta := metaFromContext(r.Context())
		res, err := deps.OIDC.HandleCallbackWithMeta(r.Context(), slug, code, state, redirectURI, meta.clientIP, meta.userAgent)
		if err != nil {
			writeRawErr(w, err)
			return
		}

		w.Header().Set("Cache-Control", "no-store")

		// Desktop PKCE flow: never set a long-lived session cookie in the system browser.
		// Redirect to the Desktop ephemeral loopback listener or render the fdb://auth-callback fallback page.
		if res.Client == "desktop" && res.DesktopCode != "" {
			origin := strings.TrimRight(strings.TrimSpace(res.Origin), "/")
			if origin == "" {
				origin = meta.origin
			}
			if res.LoopbackPort >= 1024 && res.LoopbackPort <= 65535 {
				q := url.Values{}
				q.Set("code", res.DesktopCode)
				q.Set("origin", origin)
				target := fmt.Sprintf("http://127.0.0.1:%d/cb?%s", res.LoopbackPort, q.Encode())
				http.Redirect(w, r, target, http.StatusFound)
				return
			}
			renderDesktopOIDCFallbackHTML(w, origin, res.DesktopCode)
			return
		}

		auth.SetSessionCookie(w, r, res.SessionToken, res.ExpiresAt)

		accept := strings.ToLower(r.Header.Get("Accept"))
		if strings.Contains(accept, "application/json") && !strings.Contains(accept, "text/html") {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"session_id":    res.SessionID,
				"expires_at":    res.ExpiresAt,
				"user":          res.User,
				"org":           res.Org,
				"provider_slug": res.ProviderSlug,
				"subject":       res.Subject,
				"provisioned":   res.Provisioned,
			})
			return
		}

		http.Redirect(w, r, "/", http.StatusFound)
	}
}

type optionalSpaceGuard struct {
	table  string
	clause string
}

var placeholderPersonalSpaceOptionalGuards = []optionalSpaceGuard{
	{table: "projects", clause: "\n\t\t  AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.space_id = s.id)"},
	{table: "meetings", clause: "\n\t\t  AND NOT EXISTS (SELECT 1 FROM meetings m WHERE m.space_id = s.id)"},
	{table: "workflows", clause: "\n\t\t  AND NOT EXISTS (SELECT 1 FROM workflows w WHERE w.space_id = s.id)"},
	{table: "asset_stores", clause: "\n\t\t  AND NOT EXISTS (SELECT 1 FROM asset_stores a WHERE a.space_id = s.id)"},
	{table: "git_repositories", clause: "\n\t\t  AND NOT EXISTS (SELECT 1 FROM git_repositories g WHERE g.space_id = s.id)"},
}

// reconcilePlaceholderPersonalSpace deletes the empty seeded "personal" placeholder space
// once bootstrap creates the owner's personal-<username> space. Optional module tables are
// probed via to_regclass so microkernel-only deployments/tests never hit SQLSTATE 42P01.
func reconcilePlaceholderPersonalSpace(ctx context.Context, pool *pgxpool.Pool, orgID string) {
	if strings.TrimSpace(orgID) == "" {
		return
	}

	probeNames := make([]string, len(placeholderPersonalSpaceOptionalGuards))
	clauseByTable := make(map[string]string, len(placeholderPersonalSpaceOptionalGuards))
	for i, g := range placeholderPersonalSpaceOptionalGuards {
		probeNames[i] = g.table
		clauseByTable[g.table] = g.clause
	}

	rows, err := pool.Query(
		ctx,
		`SELECT tbl
		 FROM unnest($1::text[]) AS tbl
		 WHERE to_regclass(quote_ident(tbl)) IS NOT NULL`,
		probeNames,
	)
	if err != nil {
		slog.Warn("failed to probe optional module tables before reconciling placeholder personal space",
			"org_id", orgID, "error", err)
		return
	}

	var sb strings.Builder
	sb.WriteString(`
		DELETE FROM spaces s
		WHERE s.org_id = $1::uuid
		  AND s.id = '00000000-0000-0000-0000-000000000002'::uuid
		  AND s.slug = 'personal'
		  AND NOT EXISTS (SELECT 1 FROM space_files f WHERE f.space_id = s.id)
		  AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.space_id = s.id)
		  AND NOT EXISTS (SELECT 1 FROM tables t WHERE t.space_id = s.id)`)

	for rows.Next() {
		var tbl string
		if scanErr := rows.Scan(&tbl); scanErr != nil {
			rows.Close()
			slog.Warn("failed to scan optional module table probe result",
				"org_id", orgID, "error", scanErr)
			return
		}
		if clause, ok := clauseByTable[tbl]; ok {
			sb.WriteString(clause)
		}
	}
	if rowsErr := rows.Err(); rowsErr != nil {
		rows.Close()
		slog.Warn("failed to iterate optional module table probe rows",
			"org_id", orgID, "error", rowsErr)
		return
	}
	rows.Close()

	if _, err := pool.Exec(ctx, sb.String(), orgID); err != nil {
		slog.Warn("failed to reconcile empty placeholder personal space after bootstrap",
			"org_id", orgID, "error", err)
	}
}
