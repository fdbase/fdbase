package auth

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	coreauth "github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/brand"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

// EnrollPairNodeInput describes a personal desktop ComputeNode enrollment triggered during pair-code redemption.
type EnrollPairNodeInput struct {
	OrgID        string
	ActorUserID  string
	ActorRole    string
	Slug         string
	Name         string
	Capabilities map[string]any
}

// EnrollPairNodeResult returns the JSON-serializable enrolled node and its one-time node token.
type EnrollPairNodeResult struct {
	Node      any
	NodeToken string
}

// Handler exposes Setup, Auth, Organization, API Tokens, Users, Space Grants, OIDC, and Auth Lifecycle endpoints.
type Handler struct {
	SetupToken        string
	PublicURL         string
	TrustedProxies    []string
	Auth              *coreauth.Service
	AuthEvents        *coreauth.EventHub
	OIDC              *coreauth.OIDCService
	Brand             *brand.Manager
	Store              storage.Store
	OnSpaceProvisioned func(ctx context.Context, mountPath, orgID, spaceID, slug, name, description string)
	Gateway            *gateway.Store
	Audit             *coreops.AuditService
	OnRevokeUser      func(ctx context.Context, orgID, userID, reason string, closeCode int)
	OnRevokeUserNodes func(ctx context.Context, orgID, userID, reason string, closeCode int)
	OnRoleUpdated     func(ctx context.Context, orgID, userID, newRole string)
	EnrollPairNode    func(ctx context.Context, in EnrollPairNodeInput) (*EnrollPairNodeResult, error)
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) currentBrand() brand.Config {
	if h.Brand != nil {
		return h.Brand.Current()
	}
	return brand.DefaultConfig()
}

func (h *Handler) RegisterRaw(r chi.Router, mountStreaming httpx.StreamingMounter) {
	r.Get("/api/v1/auth/oidc/{slug}/login", h.handleOIDCLogin)
	r.Get("/api/v1/auth/oidc/{slug}/callback", h.handleOIDCCallback)
	mountStreaming(http.MethodGet, "/api/v1/auth/events", h.handleAuthEvents)
}

// --- Setup & Auth Schemas ---

type SpaceSlugPathInput struct {
	Slug string `path:"slug"`
}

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
		Initialized       bool                  `json:"initialized"`
		Org               coreauth.Organization `json:"org"`
		User              coreauth.User         `json:"user"`
		PersonalSpaceID   string                `json:"personal_space_id"`
		PersonalSpaceSlug string                `json:"personal_space_slug"`
		SessionID         string                `json:"session_id"`
		SessionExpiresAt  time.Time             `json:"session_expires_at"`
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
		SessionID             string                `json:"session_id"`
		ExpiresAt             time.Time             `json:"expires_at"`
		User                  coreauth.User         `json:"user"`
		Org                   coreauth.Organization `json:"org"`
		DesktopToken          string                `json:"desktop_token,omitempty"`
		DesktopTokenID        string                `json:"desktop_token_id,omitempty"`
		DesktopTokenExpiresAt *time.Time            `json:"desktop_token_expires_at,omitempty"`
		DesktopTokenScopes    []string              `json:"desktop_token_scopes,omitempty"`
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
		User               coreauth.User         `json:"user"`
		Org                coreauth.Organization `json:"org"`
		AuthMethod         string                `json:"auth_method"`
		SessionID          string                `json:"session_id,omitempty"`
		HasPassword        bool                  `json:"has_password"`
		MustChangePassword bool                  `json:"must_change_password"`
		Scopes             []string              `json:"scopes,omitempty"`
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
		Org coreauth.Organization `json:"org"`
	}
}

type ListAPITokensOutput struct {
	Body struct {
		Items []coreauth.APIToken `json:"items"`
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
	Body coreauth.CreatedAPIToken
}

type ListAPITokenScopesOutput struct {
	Body struct {
		Items []coreauth.APITokenScopeInfo `json:"items"`
	}
}

type RotateAPITokenInput struct {
	ID   string `path:"id"`
	Body *struct {
		ExpiresInDays int `json:"expires_in_days,omitempty"`
	}
}

type TestOIDCProviderInput struct {
	Body struct {
		IssuerURL string `json:"issuer_url" minLength:"1"`
	}
}

type TestOIDCProviderOutput struct {
	Body coreauth.OIDCDiscoveryTestResult
}

type ListUsersOutput struct {
	Body struct {
		Items []coreauth.User `json:"items"`
	}
}

type CreateUserInput struct {
	Body coreauth.CreateUserInput
}

type UserOutput struct {
	Body coreauth.User
}

type DisableUserOutput struct {
	Body struct {
		User     coreauth.User `json:"user"`
		Disabled bool          `json:"disabled"`
	}
}

type ListSpaceGrantsOutput struct {
	Body struct {
		SpaceID string                `json:"space_id"`
		Slug    string                `json:"slug"`
		Items   []coreauth.SpaceGrant `json:"items"`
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
	Body coreauth.SpaceGrant
}

type DeleteSpaceGrantInput struct {
	Slug        string `path:"slug"`
	SubjectType string `query:"subject_type" default:"user" enum:"org,department,user"`
	SubjectID   string `query:"subject_id" minLength:"1"`
}

// --- OIDC Schemas ---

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

func toPublicOIDCProviderView(p coreauth.OIDCProvider) OIDCProviderView {
	return OIDCProviderView{
		Slug:        p.Slug,
		DisplayName: p.DisplayName,
		Enabled:     p.Enabled,
		LoginURL:    "/api/v1/auth/oidc/" + url.PathEscape(p.Slug) + "/login",
	}
}

func toAdminOIDCProviderView(p coreauth.OIDCProvider) OIDCProviderView {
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

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "get-setup-status",
		Method:      http.MethodGet,
		Path:        "/api/v1/setup/status",
		Summary:     "Check whether FDBase cold-start initialization is complete",
		Tags:        []string{"Setup"},
	}, func(ctx context.Context, _ *struct{}) (*SetupStatusOutput, error) {
		out := &SetupStatusOutput{}
		out.Body.Brand = h.currentBrand()
		out.Body.SetupTokenRequired = strings.TrimSpace(h.SetupToken) != ""
		if h.Auth == nil {
			out.Body.Initialized = true
			out.Body.Mode = coreauth.ModeOPC
			out.Body.BaseCurrency = "USD"
			out.Body.DefaultLocale = "en"
			out.Body.DefaultTimezone = "UTC"
			return out, nil
		}
		st, err := h.Auth.SetupStatus(ctx)
		if err != nil {
			return nil, httpx.MapErr(err)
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
		if h.Auth == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "auth service requires PostgreSQL backend")
		}
		meta := httpx.MetaFromContext(ctx)
		if allowed, retryAfter := h.Auth.RateLimiter().AllowIP(meta.ClientIP); !allowed {
			return nil, httpx.NewCodedError(http.StatusTooManyRequests, "RATE_LIMITED",
				fmt.Sprintf("too many setup attempts; retry after %ds", max(1, int(retryAfter.Seconds()))))
		}
		if expectedToken := strings.TrimSpace(h.SetupToken); expectedToken != "" {
			provided := strings.TrimSpace(in.SetupTokenHeader)
			if provided == "" {
				provided = strings.TrimSpace(in.Body.SetupToken)
			}
			if subtle.ConstantTimeCompare([]byte(provided), []byte(expectedToken)) != 1 {
				return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "valid setup token required")
			}
		}
		res, err := h.Auth.Bootstrap(ctx, coreauth.BootstrapInput{
			OrgName:         in.Body.OrgName,
			Mode:            in.Body.Mode,
			BaseCurrency:    in.Body.BaseCurrency,
			DefaultLocale:   in.Body.DefaultLocale,
			DefaultTimezone: in.Body.DefaultTimezone,
			Username:        in.Body.Username,
			Email:           in.Body.Email,
			DisplayName:     in.Body.DisplayName,
			Password:        in.Body.Password,
			IP:              meta.ClientIP,
			UserAgent:       meta.UserAgent,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}

		if h.OnSpaceProvisioned != nil && res.PersonalSpaceSlug != "" {
			h.OnSpaceProvisioned(ctx, "spaces/"+res.Org.ID+"/"+res.PersonalSpaceID, res.Org.ID, res.PersonalSpaceID, res.PersonalSpaceSlug, res.User.DisplayName+" Space", "Personal workspace")
		}

		// Reconcile the empty seeded "personal" placeholder space after bootstrap creates the
		// owner's personal-<username> space so the workspace only exposes a single personal space.
		if res.PersonalSpaceSlug != "" && res.PersonalSpaceSlug != "personal" {
			if ext, ok := h.Store.(storage.ExtendedStore); ok {
				ext.ReconcilePlaceholderPersonalSpace(ctx, res.Org.ID)
			}
		}

		// Optional initial provider + default alias onboarding during cold-start
		if in.Body.Provider != nil && h.Gateway != nil {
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
				created, pErr := h.Gateway.CreateProvider(ctx, gateway.CreateProviderInput{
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
					_, _ = h.Gateway.UpsertAlias(ctx, gateway.UpsertAliasInput{
						OrgID:         res.Org.ID,
						Alias:         "default",
						ProviderID:    created.ID,
						UpstreamModel: strings.TrimSpace(pIn.DefaultModel),
					})
				}
			}
		}

		out := &SetupBootstrapOutput{
			SetCookie: httpx.BuildSessionCookieHeader(res.SessionToken, res.SessionExpiresAt, meta.IsSecure),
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
		if h.Auth == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "auth service requires PostgreSQL backend")
		}
		meta := httpx.MetaFromContext(ctx)
		res, err := h.Auth.LoginWithUserAgent(ctx, in.Body.Username, in.Body.Password, meta.ClientIP, meta.UserAgent)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &LoginOutput{
			SetCookie: httpx.BuildSessionCookieHeader(res.SessionToken, res.ExpiresAt, meta.IsSecure),
		}
		out.Body.SessionID = res.SessionID
		out.Body.ExpiresAt = res.ExpiresAt
		out.Body.User = res.User
		out.Body.Org = res.Org
		if in.Body.IssueDesktopToken || strings.EqualFold(strings.TrimSpace(in.Body.ClientType), "desktop") {
			dt, dtErr := h.Auth.CreateDesktopToken(ctx, res.User, in.Body.DeviceName, nil, nil)
			if dtErr != nil {
				return nil, httpx.MapErr(dtErr)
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
		meta := httpx.MetaFromContext(ctx)
		if h.Auth != nil && meta.SessionCookie != "" {
			_ = h.Auth.Logout(ctx, meta.SessionCookie)
		}
		out := &LogoutOutput{
			SetCookie: httpx.BuildClearSessionCookieHeader(meta.IsSecure),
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
		p, ok := coreauth.PrincipalFromContext(ctx)
		if !ok {
			if h.Auth == nil {
				out := &AuthMeOutput{}
				out.Body.User = coreauth.User{
					ID:          "00000000-0000-0000-0000-000000000001",
					OrgID:       httpx.DefaultOrgID,
					Username:    "local-dev",
					DisplayName: "Local Developer",
					Role:        coreauth.RoleOwner,
					Locale:      "en",
					Timezone:    "UTC",
					Status:      coreauth.StatusActive,
				}
				out.Body.Org = coreauth.Organization{
					ID:              httpx.DefaultOrgID,
					Slug:            "default",
					Name:            "FDBase Local",
					Mode:            coreauth.ModeOPC,
					BaseCurrency:    "USD",
					DefaultLocale:   "en",
					DefaultTimezone: "UTC",
				}
				out.Body.AuthMethod = "none"
				return out, nil
			}
			return nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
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
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		if in.Body.Mode != nil && h.Auth != nil && p.User.Role != coreauth.RoleOwner {
			return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "only organization owner may switch operating mode")
		}
		if h.Auth == nil {
			org := coreauth.Organization{
				ID:              httpx.DefaultOrgID,
				Slug:            "default",
				Name:            "FDBase Local",
				Mode:            coreauth.ModeOPC,
				BaseCurrency:    "USD",
				DefaultLocale:   "en",
				DefaultTimezone: "UTC",
			}
			if in.Body.Name != nil && strings.TrimSpace(*in.Body.Name) != "" {
				org.Name = strings.TrimSpace(*in.Body.Name)
			}
			if in.Body.Mode != nil && coreauth.ValidMode(strings.ToLower(strings.TrimSpace(*in.Body.Mode))) {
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
		org, err := h.Auth.UpdateOrganization(ctx, coreauth.UpdateOrganizationInput{
			OrgID:           p.Org.ID,
			Name:            in.Body.Name,
			Mode:            in.Body.Mode,
			BaseCurrency:    in.Body.BaseCurrency,
			DefaultLocale:   in.Body.DefaultLocale,
			DefaultTimezone: in.Body.DefaultTimezone,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "org.updated",
			TargetType: "organization",
			TargetID:   p.Org.ID,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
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
		if h.Auth == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "auth service unavailable")
		}
		p, ok := coreauth.PrincipalFromContext(ctx)
		if !ok {
			return nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
		}
		items, err := h.Auth.ListAPITokens(ctx, p.User.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []coreauth.APIToken{}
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
		if h.Auth != nil {
			if _, ok := coreauth.PrincipalFromContext(ctx); !ok {
				return nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
			}
		}
		out := &ListAPITokenScopesOutput{}
		out.Body.Items = coreauth.DefaultAPITokenScopes()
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
		if h.Auth == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "auth service unavailable")
		}
		p, err := httpx.RequireSessionCookie(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		var exp *time.Time
		if in.Body.ExpiresInDays > 0 {
			t := time.Now().UTC().AddDate(0, 0, in.Body.ExpiresInDays)
			exp = &t
		}
		created, err := h.Auth.CreateAPIToken(ctx, p.User, in.Body.Name, in.Body.Scopes, exp)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "auth.api_token_created",
			TargetType: "api_token",
			TargetID:   created.Token.ID,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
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
		if h.Auth == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "auth service unavailable")
		}
		p, err := httpx.RequireSessionCookie(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		expDays := 0
		if in.Body != nil {
			expDays = in.Body.ExpiresInDays
		}
		created, err := h.Auth.RotateAPIToken(ctx, p.User, in.ID, expDays)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "auth.api_token_rotated",
			TargetType: "api_token",
			TargetID:   created.Token.ID,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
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

	revokeAPITokenHandler := func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.Auth == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "auth service unavailable")
		}
		p, ok := coreauth.PrincipalFromContext(ctx)
		if !ok {
			return nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
		}
		if err := h.Auth.RevokeAPIToken(ctx, p.User, in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "auth.api_token_revoked",
			TargetType: "api_token",
			TargetID:   in.ID,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
		})
		out := &httpx.DeletedOutput{}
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
		if h.Auth == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "auth service unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		items, err := h.Auth.ListUsers(ctx, p.Org.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []coreauth.User{}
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
		if h.Auth == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "auth service unavailable")
		}
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		u, err := h.Auth.CreateUser(ctx, p.User, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "user.created",
			TargetType: "user",
			TargetID:   u.ID,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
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
	}, func(ctx context.Context, in *httpx.IDPathInput) (*DisableUserOutput, error) {
		if h.Auth == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "auth service unavailable")
		}
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		if err := h.Auth.DisableUser(ctx, p.User, in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.OnRevokeUser != nil {
			h.OnRevokeUser(ctx, p.Org.ID, in.ID, "user_disabled", int(bridge.StatusCodeUserDisabled))
		}
		u, err := h.Auth.GetUser(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "user.disabled",
			TargetType: "user",
			TargetID:   u.ID,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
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
		if h.Auth == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "auth service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, coreauth.PermAdmin); err != nil {
			return nil, err
		}
		items, err := h.Auth.ListSpaceGrants(ctx, sp.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []coreauth.SpaceGrant{}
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
		if h.Auth == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "auth service unavailable")
		}
		p, ok := coreauth.PrincipalFromContext(ctx)
		if !ok {
			return nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		grant, err := h.Auth.UpsertSpaceGrant(ctx, p.User, coreauth.UpsertSpaceGrantInput{
			SpaceID:     sp.ID,
			SubjectType: in.Body.SubjectType,
			SubjectID:   in.Body.SubjectID,
			Permission:  in.Body.Permission,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			SpaceID:    sp.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "space.grant_upserted",
			TargetType: "space_grant",
			TargetID:   grant.ID,
			Detail: map[string]any{
				"space_slug":   sp.Slug,
				"subject_type": grant.SubjectType,
				"subject_id":   grant.SubjectID,
				"permission":   grant.Permission,
			},
			IPAddr: httpx.MetaFromContext(ctx).ClientIP,
		})
		return &SpaceGrantOutput{Body: grant}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-space-grant",
		Method:      http.MethodDelete,
		Path:        "/api/v1/spaces/{slug}/grants",
		Summary:     "Revoke an RBAC grant on a space",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *DeleteSpaceGrantInput) (*httpx.DeletedOutput, error) {
		if h.Auth == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "auth service unavailable")
		}
		p, ok := coreauth.PrincipalFromContext(ctx)
		if !ok {
			return nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		subjectType := strings.TrimSpace(in.SubjectType)
		if subjectType == "" {
			subjectType = "user"
		}
		if err := h.Auth.DeleteSpaceGrant(ctx, p.User, sp.ID, subjectType, strings.TrimSpace(in.SubjectID)); err != nil {
			return nil, httpx.MapErr(err)
		}
		subjectID := strings.TrimSpace(in.SubjectID)
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			SpaceID:    sp.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "space.grant_deleted",
			TargetType: "space_grant",
			TargetID:   subjectType + ":" + subjectID,
			Detail: map[string]any{
				"space_slug":   sp.Slug,
				"subject_type": subjectType,
				"subject_id":   subjectID,
			},
			IPAddr: httpx.MetaFromContext(ctx).ClientIP,
		})
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = subjectID
		return out, nil
	})

	h.registerLifecycleRoutes(api)
	h.registerOIDCRoutes(api)
}

func (h *Handler) registerOIDCRoutes(api huma.API) {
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
			if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
				return nil, err
			}
		}
		if h.OIDC == nil {
			return out, nil
		}

		orgID := ""
		if wantAll {
			orgID = httpx.CurrentOrgID(ctx)
		}
		providers, err := h.OIDC.ListProviders(ctx, orgID, !wantAll)
		if err != nil {
			return nil, httpx.MapErr(err)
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
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.OIDC == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "oidc service requires PostgreSQL backend")
		}
		p, err := h.OIDC.UpsertProvider(ctx, coreauth.UpsertOIDCProviderInput{
			OrgID:             httpx.CurrentOrgID(ctx),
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
			return nil, httpx.MapErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      httpx.CurrentOrgID(ctx),
			ActorType:  "user",
			ActorID:    httpx.CurrentUserID(ctx),
			Action:     "oidc.provider_upserted",
			TargetType: "oidc_provider",
			TargetID:   p.Slug,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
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
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.OIDC == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "oidc service requires PostgreSQL backend")
		}
		res := h.OIDC.TestDiscovery(ctx, in.Body.IssuerURL)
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
	}, func(ctx context.Context, in *OIDCSlugPathInput) (*httpx.DeletedOutput, error) {
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		if h.OIDC == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "oidc service requires PostgreSQL backend")
		}
		if err := h.OIDC.DeleteProvider(ctx, p.Org.ID, in.Slug); err != nil {
			return nil, httpx.MapErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      p.Org.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "oidc.provider_deleted",
			TargetType: "oidc_provider",
			TargetID:   in.Slug,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
		})
		out := &httpx.DeletedOutput{}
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

func oidcCallbackURL(r *http.Request, publicURL string, trustedProxies []string, slug string) string {
	escapedSlug := url.PathEscape(strings.TrimSpace(slug))
	origin := strings.TrimRight(httpx.ResolveCanonicalOrigin(r, publicURL, trustedProxies...), "/")
	return fmt.Sprintf("%s/api/v1/auth/oidc/%s/callback", origin, escapedSlug)
}

func (h *Handler) handleOIDCLogin(w http.ResponseWriter, r *http.Request) {
	if h.OIDC == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "oidc service unavailable")
		return
	}
	slug := strings.TrimSpace(chi.URLParam(r, "slug"))
	redirectURI := oidcCallbackURL(r, h.PublicURL, h.TrustedProxies, slug)
	clientMode := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("client")))
	codeChallenge := strings.TrimSpace(r.URL.Query().Get("code_challenge"))
	loopbackPort, err := parseOIDCLoopbackPort(r.URL.Query().Get("loopback_port"))
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	meta := httpx.MetaFromContext(r.Context())
	res, err := h.OIDC.StartLoginWithOptions(r.Context(), slug, redirectURI, coreauth.OIDCStartOptions{
		Client:        clientMode,
		CodeChallenge: codeChallenge,
		LoopbackPort:  loopbackPort,
		Origin:        meta.Origin,
	})
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, res.AuthorizationURL, http.StatusFound)
}

func (h *Handler) handleOIDCCallback(w http.ResponseWriter, r *http.Request) {
	if h.OIDC == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "oidc service unavailable")
		return
	}
	if idpErr := strings.TrimSpace(r.URL.Query().Get("error")); idpErr != "" {
		desc := strings.TrimSpace(r.URL.Query().Get("error_description"))
		msg := idpErr
		if desc != "" {
			msg = fmt.Sprintf("%s: %s", idpErr, desc)
		}
		httpx.WriteJSONStatusError(w, http.StatusUnauthorized, msg)
		return
	}

	slug := strings.TrimSpace(chi.URLParam(r, "slug"))
	code := strings.TrimSpace(r.URL.Query().Get("code"))
	state := strings.TrimSpace(r.URL.Query().Get("state"))
	redirectURI := oidcCallbackURL(r, h.PublicURL, h.TrustedProxies, slug)

	meta := httpx.MetaFromContext(r.Context())
	res, err := h.OIDC.HandleCallbackWithMeta(r.Context(), slug, code, state, redirectURI, meta.ClientIP, meta.UserAgent)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}

	w.Header().Set("Cache-Control", "no-store")

	// Desktop PKCE flow: never set a long-lived session cookie in the system browser.
	// Redirect to the Desktop ephemeral loopback listener or render the fdb://auth-callback fallback page.
	if res.Client == "desktop" && res.DesktopCode != "" {
		origin := strings.TrimRight(strings.TrimSpace(res.Origin), "/")
		if origin == "" {
			origin = meta.Origin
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

	coreauth.SetSessionCookie(w, r, res.SessionToken, res.ExpiresAt, h.TrustedProxies...)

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
