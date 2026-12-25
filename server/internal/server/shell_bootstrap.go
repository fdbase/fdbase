package server

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"golang.org/x/sync/errgroup"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/brand"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/storage"
)

// ShellSetupStatus mirrors GET /api/v1/setup/status inside the 1-RTT bootstrap envelope.
type ShellSetupStatus struct {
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

// ShellAuthMe mirrors GET /api/v1/auth/me inside the 1-RTT bootstrap envelope.
type ShellAuthMe struct {
	User               auth.User         `json:"user"`
	Org                auth.Organization `json:"org"`
	AuthMethod         string            `json:"auth_method"`
	SessionID          string            `json:"session_id,omitempty"`
	HasPassword        bool              `json:"has_password"`
	MustChangePassword bool              `json:"must_change_password"`
	Scopes             []string          `json:"scopes,omitempty"`
}

// ShellBootstrapResponse is returned by GET /api/v1/shell/bootstrap to hydrate the entire
// thin UI Shell (setup + auth/me + brand + spaces + pending_approvals_count + capabilities + profile + ui_manifest)
// in a single HTTP round-trip.
type ShellBootstrapResponse struct {
	Setup                 ShellSetupStatus           `json:"setup"`
	Me                    *ShellAuthMe               `json:"me"`
	AuthDisabled          bool                       `json:"auth_disabled,omitempty"`
	Brand                 brand.Config               `json:"brand"`
	Spaces                []storage.Space            `json:"spaces"`
	PendingApprovalsCount int64                      `json:"pending_approvals_count"`
	Capabilities          map[string]bool            `json:"capabilities"`
	Profile               string                     `json:"profile"`
	UIManifest            httpx.UIManifestPayload `json:"ui_manifest"`
	UpdateStatus          *coreops.UpdateStatus   `json:"update_status,omitempty"`
}

func shellBootstrapHandler(cfg ShellConfig) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		brandCfg := currentBrand(cfg.Brand)
		profile := config.NormalizeProfile(cfg.Config.Profile)

		p, authed := httpx.AuthenticateOptional(r, cfg.Auth)
		authDisabled := cfg.Auth == nil
		reqCtx := ctx
		if authed {
			reqCtx = auth.WithPrincipal(ctx, p)
		}

		extPrincipal := httpx.ExtsdkPrincipalFromAuth(p, authed, cfg.Auth != nil)
		trustedESM := httpx.LoadVerifiedTrustedESMDescriptors(httpx.ResolveTrustedESMDir(cfg.Config.DataDir))
		uiManifest := httpx.BuildUIManifest(reqCtx, httpx.UIManifestOptions{
			Profile:             profile,
			Container:           cfg.Container,
			ExtRegistry:         cfg.ExtRegistry,
			HasPGVector:         cfg.HasPGVector,
			RefineryEnabled:     cfg.RefineryEnabled,
			Principal:           extPrincipal,
			AllowedEntryOrigins: httpx.ResolveAllowedEntryOrigins(cfg.AllowedEntryOrigins),
			StrictSlots:         cfg.StrictSlots,
			TrustedESM:          trustedESM,
		})

		resp := ShellBootstrapResponse{
			Setup: ShellSetupStatus{
				Initialized:        true,
				SetupTokenRequired: strings.TrimSpace(cfg.Config.SetupToken) != "",
				Mode:               auth.DefaultOrgMode,
				BaseCurrency:       "USD",
				DefaultLocale:      "en",
				DefaultTimezone:    "UTC",
				Brand:              brandCfg,
			},
			AuthDisabled: authDisabled,
			Brand:        brandCfg,
			Spaces:       []storage.Space{},
			Capabilities: uiManifest.Capabilities,
			Profile:      profile,
			UIManifest:   uiManifest,
		}

		isAdmin := authDisabled
		orgID := httpx.DefaultOrgID
		if authed {
			isAdmin = p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin
			if strings.TrimSpace(p.Org.ID) != "" {
				orgID = p.Org.ID
			}
			normalizedOrg := p.Org
			normalizedOrg.Mode = auth.NormalizeMode(normalizedOrg.Mode)
			resp.Me = &ShellAuthMe{
				User:               p.User,
				Org:                normalizedOrg,
				AuthMethod:         p.AuthMethod,
				SessionID:          p.SessionID,
				HasPassword:        p.User.HasPassword,
				MustChangePassword: p.User.MustChangePassword,
				Scopes:             p.Scopes,
			}
		}

		// Execute independent bootstrap DB lookups concurrently via errgroup (1 RTT).
		g, gCtx := errgroup.WithContext(reqCtx)

		// 1. Setup status
		if cfg.Auth != nil {
			g.Go(func() error {
				if st, err := cfg.Auth.SetupStatus(gCtx); err == nil {
					resp.Setup.Initialized = st.Initialized
					resp.Setup.OrgID = st.OrgID
					resp.Setup.OrgName = st.OrgName
					resp.Setup.Mode = auth.NormalizeMode(st.Mode)
					resp.Setup.BaseCurrency = st.BaseCurrency
					resp.Setup.DefaultLocale = st.DefaultLocale
					resp.Setup.DefaultTimezone = st.DefaultTimezone
				}
				return nil
			})
		}

		// 2. Spaces + 3. Pending approvals COUNT(*) (only when caller is authenticated or auth is disabled,
		//    and NEVER when MustChangePassword is required).
		mustChangePassword := authed && p.User.MustChangePassword
		if (authed || authDisabled) && !mustChangePassword {
			var spaces []storage.Space
			var pendingCount int64

			// Single ListAccessibleSpaces lookup shared by both Spaces response and non-admin pending approval filtering.
			g.Go(func() error {
				if list, err := httpx.ListAccessibleSpaces(gCtx, cfg.Auth, cfg.Store, auth.PermRead); err == nil && list != nil {
					spaces = list
				}
				var allowedIDs []string
				if !isAdmin {
					allowedIDs = make([]string, 0, len(spaces))
					for _, sp := range spaces {
						allowedIDs = append(allowedIDs, sp.ID)
					}
				}
				if cfg.CountPendingApprovals != nil {
					if cnt, err := cfg.CountPendingApprovals(gCtx, orgID, allowedIDs, isAdmin); err == nil {
						pendingCount = cnt
					}
					return nil
				}
				if cfg.Approvals != nil {
					filter := approvals.ListFilter{
						OrgID: orgID,
						Limit: 1,
					}
					if !isAdmin {
						filter.AllowedSpaceIDs = allowedIDs
						filter.RestrictSpaceAccess = true
					}
					if _, _, counts, err := cfg.Approvals.ListWithMeta(gCtx, filter); err == nil {
						pendingCount = counts.Pending
					}
				}
				return nil
			})

			if isAdmin && cfg.Updates != nil {
				g.Go(func() error {
					st := cfg.Updates.Status(gCtx)
					resp.UpdateStatus = &st
					return nil
				})
			}

			_ = g.Wait()
			if spaces != nil {
				if authed {
					spaces = httpx.NewDefaultSpaceResolver().ConvergeList(p.Org.Mode, p.User.Username, spaces, false)
				}
				resp.Spaces = spaces
			}
			resp.PendingApprovalsCount = pendingCount
		} else {
			_ = g.Wait()
		}

		encoded, err := json.Marshal(resp)
		if err != nil {
			httpx.WriteJSONStatusError(w, http.StatusInternalServerError, "failed to encode bootstrap response")
			return
		}
		sum := sha256.Sum256(encoded)
		etag := `"sha256:` + hex.EncodeToString(sum[:16]) + `"`

		w.Header().Set("ETag", etag)
		w.Header().Set("Cache-Control", "private, no-cache")
		w.Header().Set("Vary", "Authorization, Cookie")

		if httpx.ETagMatches(r.Header.Get("If-None-Match"), etag) {
			w.WriteHeader(http.StatusNotModified)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(encoded)
	}
}

func registerShellBootstrapOpenAPI(api huma.API) {
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "get-shell-bootstrap",
		Method:      http.MethodGet,
		Path:        "/api/v1/shell/bootstrap",
		Summary:     "1-RTT aggregated thin UI Shell bootstrap (setup, me, brand, spaces, pending_approvals_count, capabilities, profile, ui_manifest)",
		Tags:        []string{"System"},
		Responses: map[string]*huma.Response{
			"200": {Description: "Aggregated shell bootstrap payload"},
			"304": {Description: "Not Modified (matching If-None-Match ETag)"},
		},
	})
}
