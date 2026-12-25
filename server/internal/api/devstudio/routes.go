package devstudio

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/manifest"
	moddevstudio "github.com/fdbase/fdbase/server/internal/modules/devstudio"
	platformwebhooks "github.com/fdbase/fdbase/server/internal/platform/webhooks"
	"github.com/fdbase/fdbase/server/internal/storage"
)

// Handler exposes Dev Studio Apps, Releases, Skills, MCP Servers & Developer Portal Webhooks HTTP endpoints.
type Handler struct {
	Auth      *auth.Service
	Store     storage.Store
	DevStudio *moddevstudio.Service
	Webhooks  *platformwebhooks.Service
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(chi.Router, httpx.StreamingMounter) {}

type DevAppView struct {
	ID                   string                    `json:"id"`
	OrgID                string                    `json:"org_id"`
	SpaceID              string                    `json:"space_id,omitempty"`
	Slug                 string                    `json:"slug"`
	Name                 string                    `json:"name"`
	Kind                 string                    `json:"kind"`
	IsolationMode        string                    `json:"isolation_mode"`
	PGRoleName           string                    `json:"pg_role_name,omitempty"`
	PGSchemaName         string                    `json:"pg_schema_name,omitempty"`
	ActiveReleaseVersion string                    `json:"active_release_version,omitempty"`
	CurrentVersion       string                    `json:"current_version,omitempty"`
	Version              string                    `json:"version,omitempty"`
	PreviousVersion      string                    `json:"previous_version,omitempty"`
	Releases             []moddevstudio.AppRelease `json:"releases"`
	Manifest             map[string]any            `json:"manifest"`
	ManifestJSON         map[string]any            `json:"manifest_json"`
	HasHMACSecret        bool                      `json:"has_hmac_secret"`
	UpstreamURL          string                    `json:"upstream_url,omitempty"`
	Enabled              bool                      `json:"enabled"`
	CreatedAt            time.Time                 `json:"created_at"`
	UpdatedAt            time.Time                 `json:"updated_at"`
}

func toDevAppView(a moddevstudio.App) DevAppView {
	releases := a.Releases
	if releases == nil {
		releases = []moddevstudio.AppRelease{}
	}
	manifestMap := a.Manifest
	if manifestMap == nil {
		manifestMap = map[string]any{}
	}
	prev := ""
	for i := len(releases) - 1; i >= 0; i-- {
		if releases[i].Version == a.ActiveReleaseVersion && releases[i].PreviousVersion != "" {
			prev = releases[i].PreviousVersion
			break
		}
	}
	return DevAppView{
		ID:                   a.ID,
		OrgID:                a.OrgID,
		SpaceID:              a.SpaceID,
		Slug:                 a.Slug,
		Name:                 a.Name,
		Kind:                 a.Kind,
		IsolationMode:        a.IsolationMode,
		PGRoleName:           a.PGRoleName,
		PGSchemaName:         a.PGSchemaName,
		ActiveReleaseVersion: a.ActiveReleaseVersion,
		CurrentVersion:       a.ActiveReleaseVersion,
		Version:              a.ActiveReleaseVersion,
		PreviousVersion:      prev,
		Releases:             releases,
		Manifest:             manifestMap,
		ManifestJSON:         manifestMap,
		HasHMACSecret:        a.HasHMACSecret,
		UpstreamURL:          a.UpstreamURL,
		Enabled:              a.Enabled,
		CreatedAt:            a.CreatedAt,
		UpdatedAt:            a.UpdatedAt,
	}
}

type ListAppsOutput struct {
	Body struct {
		Items []DevAppView `json:"items"`
	}
}

type CreateAppBodyInput struct {
	Body struct {
		SpaceID       string         `json:"space_id,omitempty"`
		Slug          string         `json:"slug" minLength:"1"`
		Name          string         `json:"name,omitempty"`
		Kind          string         `json:"kind,omitempty"`
		IsolationMode string         `json:"isolation_mode,omitempty"`
		Manifest      map[string]any `json:"manifest,omitempty"`
		ManifestJSON  map[string]any `json:"manifest_json,omitempty"`
		HMACSecret    string         `json:"hmac_secret,omitempty"`
		UpstreamURL   string         `json:"upstream_url,omitempty"`
		Version       string         `json:"version,omitempty"`
		Enabled       *bool          `json:"enabled,omitempty"`
	}
}

type AppOutput struct {
	Body DevAppView
}

type PublishAppBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Version         string         `json:"version" minLength:"1"`
		Notes           string         `json:"notes,omitempty"`
		ArtifactPayload map[string]any `json:"artifact_payload,omitempty"`
		ManifestJSON    map[string]any `json:"manifest_json,omitempty"`
	}
}

type RollbackAppBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		TargetVersion string `json:"target_version,omitempty"`
	}
}

type ListSkillsInput struct {
	SpaceID     string `query:"space_id"`
	EnabledOnly bool   `query:"enabled_only"`
}

type ListSkillsOutput struct {
	Body struct {
		Items []moddevstudio.Skill `json:"items"`
	}
}

type ScanSkillBodyInput struct {
	Body struct {
		Content   string `json:"content,omitempty"`
		ContentMD string `json:"content_md,omitempty"`
	}
}

type ScanSkillOutput struct {
	Body manifest.SkillScanSummary
}

type CreateSkillBodyInput struct {
	Body struct {
		SpaceID     string `json:"space_id,omitempty"`
		Slug        string `json:"slug" minLength:"1"`
		Name        string `json:"name,omitempty"`
		Description string `json:"description,omitempty"`
		Version     string `json:"version,omitempty"`
		SourcePath  string `json:"source_path,omitempty"`
		Content     string `json:"content,omitempty"`
		ContentMD   string `json:"content_md,omitempty"`
		Enabled     *bool  `json:"enabled,omitempty"`
	}
}

type SkillOutput struct {
	Body moddevstudio.Skill
}

type ListMCPServersOutput struct {
	Body struct {
		Items []moddevstudio.MCPServer `json:"items"`
	}
}

type CreateMCPServerBodyInput struct {
	Body struct {
		SpaceID     string         `json:"space_id,omitempty"`
		Slug        string         `json:"slug" minLength:"1"`
		Name        string         `json:"name,omitempty"`
		Transport   string         `json:"transport,omitempty"`
		EndpointURL string         `json:"endpoint_url" minLength:"1"`
		AuthConfig  map[string]any `json:"auth_config,omitempty"`
		AuthToken   string         `json:"auth_token,omitempty"`
		Exposure    string         `json:"exposure,omitempty"`
		Enabled     *bool          `json:"enabled,omitempty"`
	}
}

type MCPServerOutput struct {
	Body moddevstudio.MCPServer
}

type UpdateSkillBodyInput struct {
	ID   string `path:"id"`
	Body moddevstudio.UpdateSkillInput
}

type UpdateMCPServerBodyInput struct {
	ID   string `path:"id"`
	Body moddevstudio.UpdateMCPServerInput
}

type MCPProbeOutput struct {
	Body moddevstudio.MCPProbeResult
}

type CallMCPToolBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		ToolName  string         `json:"tool_name" minLength:"1"`
		Arguments map[string]any `json:"arguments,omitempty"`
	}
}

type CallMCPToolOutput struct {
	Body struct {
		ServerID  string         `json:"server_id"`
		ToolName  string         `json:"tool_name"`
		Content   string         `json:"content"`
		IsError   bool           `json:"is_error,omitempty"`
		RawResult map[string]any `json:"raw_result,omitempty"`
		LatencyMS int64          `json:"latency_ms"`
	}
}

type ListAppReleasesOutput struct {
	Body struct {
		AppID         string                    `json:"app_id"`
		ActiveVersion string                    `json:"active_version"`
		Items         []moddevstudio.AppRelease `json:"items"`
	}
}

type ListWebhookEndpointsOutput struct {
	Body struct {
		Items []platformwebhooks.WebhookEndpoint `json:"items"`
	}
}

type CreateWebhookEndpointBodyInput struct {
	Body struct {
		SpaceID     string   `json:"space_id,omitempty"`
		Name        string   `json:"name,omitempty"`
		URL         string   `json:"url" minLength:"1"`
		Events      []string `json:"events,omitempty"`
		Description string   `json:"description,omitempty"`
		Enabled     *bool    `json:"enabled,omitempty"`
	}
}

type CreatedWebhookEndpointOutput struct {
	Body platformwebhooks.CreatedWebhookEndpoint
}

type UpdateWebhookEndpointBodyInput struct {
	ID   string `path:"id"`
	Body platformwebhooks.UpdateEndpointInput
}

type WebhookEndpointOutput struct {
	Body platformwebhooks.WebhookEndpoint
}

type TestWebhookEndpointBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Payload map[string]any `json:"payload,omitempty"`
	}
}

type WebhookDeliveryOutput struct {
	Body platformwebhooks.WebhookDelivery
}

type ListWebhookDeliveriesInput struct {
	EndpointID string `query:"endpoint_id"`
	Direction  string `query:"direction"`
	Status     string `query:"status"`
	Limit      int    `query:"limit" default:"50"`
}

type ListWebhookDeliveriesOutput struct {
	Body struct {
		Items []platformwebhooks.WebhookDelivery `json:"items"`
	}
}

func (h *Handler) requireOrgApp(ctx context.Context, idOrSlug string) (*moddevstudio.App, error) {
	orgID := ""
	if h.Auth != nil {
		orgID = httpx.CurrentOrgID(ctx)
	}
	app, err := h.DevStudio.GetApp(ctx, orgID, idOrSlug)
	if err != nil {
		return nil, httpx.MapErr(err)
	}
	return app, nil
}

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-apps",
		Method:      http.MethodGet,
		Path:        "/api/v1/apps",
		Summary:     "List L1/L2/L3 hosted applications (mod-dev-studio)",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, _ *struct{}) (*ListAppsOutput, error) {
		out := &ListAppsOutput{}
		out.Body.Items = []DevAppView{}
		if h.DevStudio == nil {
			return out, nil
		}
		apps, err := h.DevStudio.ListApps(ctx, moddevstudio.ListAppsFilter{OrgID: httpx.CurrentOrgID(ctx)})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		items := make([]DevAppView, 0, len(apps))
		for _, a := range apps {
			items = append(items, toDevAppView(a))
		}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-app",
		Method:        http.MethodPost,
		Path:          "/api/v1/apps",
		Summary:       "Register an L1 Tone Blocks / L2 static microapp / L3 container app",
		Tags:          []string{"DevStudio"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateAppBodyInput) (*AppOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		manifestMap := make(map[string]any)
		if in.Body.Manifest != nil {
			for k, v := range in.Body.Manifest {
				manifestMap[k] = v
			}
		} else if in.Body.ManifestJSON != nil {
			for k, v := range in.Body.ManifestJSON {
				manifestMap[k] = v
			}
		}
		if ver := strings.TrimSpace(in.Body.Version); ver != "" {
			manifestMap["initial_version"] = ver
		}
		app, err := h.DevStudio.RegisterApp(ctx, moddevstudio.RegisterAppInput{
			OrgID:         httpx.CurrentOrgID(ctx),
			SpaceID:       in.Body.SpaceID,
			Slug:          in.Body.Slug,
			Name:          in.Body.Name,
			Kind:          in.Body.Kind,
			IsolationMode: in.Body.IsolationMode,
			Manifest:      manifestMap,
			HMACSecret:    in.Body.HMACSecret,
			UpstreamURL:   in.Body.UpstreamURL,
			Enabled:       in.Body.Enabled,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &AppOutput{Body: toDevAppView(*app)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "publish-app-release",
		Method:      http.MethodPost,
		Path:        "/api/v1/apps/{id}/publish",
		Summary:     "Publish an immutable release version for an application",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *PublishAppBodyInput) (*AppOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		owned, err := h.requireOrgApp(ctx, in.ID)
		if err != nil {
			return nil, err
		}
		payload := in.Body.ArtifactPayload
		if payload == nil {
			payload = map[string]any{}
		}
		if in.Body.Notes != "" {
			payload["notes"] = in.Body.Notes
		}
		if in.Body.ManifestJSON != nil {
			payload["manifest_json"] = in.Body.ManifestJSON
		}
		app, err := h.DevStudio.PublishRelease(ctx, owned.ID, in.Body.Version, payload)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &AppOutput{Body: toDevAppView(*app)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "rollback-app-release",
		Method:      http.MethodPost,
		Path:        "/api/v1/apps/{id}/rollback",
		Summary:     "Atomically roll back an application to a prior immutable release within 1 second",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *RollbackAppBodyInput) (*AppOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		owned, err := h.requireOrgApp(ctx, in.ID)
		if err != nil {
			return nil, err
		}
		app, err := h.DevStudio.RollbackRelease(ctx, owned.ID, strings.TrimSpace(in.Body.TargetVersion))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &AppOutput{Body: toDevAppView(*app)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-app",
		Method:      http.MethodDelete,
		Path:        "/api/v1/apps/{id}",
		Summary:     "Delete a hosted application and clean up its local artifact directory",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		if err := h.DevStudio.DeleteApp(ctx, p.Org.ID, in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-app-releases",
		Method:      http.MethodGet,
		Path:        "/api/v1/apps/{id}/releases",
		Summary:     "List immutable release history for an application ordered newest first",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*ListAppReleasesOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		owned, err := h.requireOrgApp(ctx, in.ID)
		if err != nil {
			return nil, err
		}
		activeVer, items, err := h.DevStudio.ListAppReleases(ctx, owned.OrgID, owned.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ListAppReleasesOutput{}
		out.Body.AppID = owned.ID
		out.Body.ActiveVersion = activeVer
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-skills",
		Method:      http.MethodGet,
		Path:        "/api/v1/skills",
		Summary:     "List security-vetted AI SKILL.md definitions",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *ListSkillsInput) (*ListSkillsOutput, error) {
		out := &ListSkillsOutput{}
		out.Body.Items = []moddevstudio.Skill{}
		if h.DevStudio == nil {
			return out, nil
		}
		spaceID := strings.TrimSpace(in.SpaceID)
		if spaceID != "" {
			if _, parseErr := uuid.Parse(spaceID); parseErr != nil {
				resolved, rErr := httpx.ResolveSpaceID(ctx, h.Store, "", spaceID)
				if rErr != nil {
					return nil, httpx.MapErr(rErr)
				}
				if resolved != "" {
					spaceID = resolved
				}
			}
		}
		items, err := h.DevStudio.ListSkills(ctx, moddevstudio.ListSkillsFilter{
			OrgID:       httpx.CurrentOrgID(ctx),
			SpaceID:     spaceID,
			EnabledOnly: in.EnabledOnly,
			Limit:       200,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items != nil {
			out.Body.Items = items
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "scan-skill",
		Method:      http.MethodPost,
		Path:        "/api/v1/skills/scan",
		Summary:     "Dry-run static anti-social-engineering security scan and YAML frontmatter preview for a SKILL.md document",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *ScanSkillBodyInput) (*ScanSkillOutput, error) {
		content := in.Body.Content
		if strings.TrimSpace(content) == "" {
			content = in.Body.ContentMD
		}
		if strings.TrimSpace(content) == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "skill content is required")
		}
		return &ScanSkillOutput{Body: manifest.ScanAndParseSkill(content)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-skill",
		Method:        http.MethodPost,
		Path:          "/api/v1/skills",
		Summary:       "Install a SKILL.md after mandatory static anti-social-engineering security scanning",
		Tags:          []string{"DevStudio"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateSkillBodyInput) (*SkillOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		content := in.Body.Content
		if strings.TrimSpace(content) == "" {
			content = in.Body.ContentMD
		}
		skill, err := h.DevStudio.InstallSkill(ctx, moddevstudio.InstallSkillInput{
			OrgID:       httpx.CurrentOrgID(ctx),
			SpaceID:     in.Body.SpaceID,
			Slug:        in.Body.Slug,
			Name:        in.Body.Name,
			Description: in.Body.Description,
			Version:     in.Body.Version,
			SourcePath:  in.Body.SourcePath,
			Content:     content,
			Enabled:     in.Body.Enabled,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &SkillOutput{Body: *skill}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-skill",
		Method:      http.MethodPatch,
		Path:        "/api/v1/skills/{id}",
		Summary:     "Update an installed skill (re-runs mandatory security scan on content changes)",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *UpdateSkillBodyInput) (*SkillOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		updated, err := h.DevStudio.UpdateSkill(ctx, p.Org.ID, in.ID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &SkillOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-skill",
		Method:      http.MethodDelete,
		Path:        "/api/v1/skills/{id}",
		Summary:     "Delete an installed skill",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		if err := h.DevStudio.DeleteSkill(ctx, p.Org.ID, in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-mcp-servers",
		Method:      http.MethodGet,
		Path:        "/api/v1/mcp-servers",
		Summary:     "List registered external MCP servers",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, _ *struct{}) (*ListMCPServersOutput, error) {
		out := &ListMCPServersOutput{}
		out.Body.Items = []moddevstudio.MCPServer{}
		if h.DevStudio == nil {
			return out, nil
		}
		items, err := h.DevStudio.ListMCPServers(ctx, moddevstudio.ListMCPServersFilter{OrgID: httpx.CurrentOrgID(ctx)})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items != nil {
			out.Body.Items = items
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-mcp-server",
		Method:        http.MethodPost,
		Path:          "/api/v1/mcp-servers",
		Summary:       "Register an external MCP server with Vault-encrypted auth configuration",
		Tags:          []string{"DevStudio"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateMCPServerBodyInput) (*MCPServerOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		authCfg := in.Body.AuthConfig
		if authCfg == nil && strings.TrimSpace(in.Body.AuthToken) != "" {
			authCfg = map[string]any{"token": strings.TrimSpace(in.Body.AuthToken)}
		}
		srv, err := h.DevStudio.RegisterMCPServer(ctx, moddevstudio.RegisterMCPServerInput{
			OrgID:       httpx.CurrentOrgID(ctx),
			SpaceID:     in.Body.SpaceID,
			Slug:        in.Body.Slug,
			Name:        in.Body.Name,
			Transport:   in.Body.Transport,
			EndpointURL: in.Body.EndpointURL,
			AuthConfig:  authCfg,
			Exposure:    in.Body.Exposure,
			Enabled:     in.Body.Enabled,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &MCPServerOutput{Body: *srv}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-mcp-server",
		Method:      http.MethodPatch,
		Path:        "/api/v1/mcp-servers/{id}",
		Summary:     "Update a registered external MCP server",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *UpdateMCPServerBodyInput) (*MCPServerOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		updated, err := h.DevStudio.UpdateMCPServer(ctx, p.Org.ID, in.ID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &MCPServerOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-mcp-server",
		Method:      http.MethodDelete,
		Path:        "/api/v1/mcp-servers/{id}",
		Summary:     "Delete a registered external MCP server",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		if err := h.DevStudio.DeleteMCPServer(ctx, p.Org.ID, in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "probe-mcp-server",
		Method:      http.MethodPost,
		Path:        "/api/v1/mcp-servers/{id}/probe",
		Summary:     "Probe an MCP server via JSON-RPC initialize + tools/list",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*MCPProbeOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		res, err := h.DevStudio.ProbeMCPServer(ctx, p.Org.ID, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &MCPProbeOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "call-mcp-server-tool",
		Method:      http.MethodPost,
		Path:        "/api/v1/mcp-servers/{id}/tools/call",
		Summary:     "Invoke a tool on a registered external Streamable HTTP MCP server from Dev Studio Playground",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *CallMCPToolBodyInput) (*CallMCPToolOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireMemberOrWriteAccess(ctx, h.Auth, h.Store)
		if err != nil {
			return nil, err
		}
		start := time.Now()
		res, err := h.DevStudio.CallMCPTool(ctx, p.Org.ID, in.ID, in.Body.ToolName, in.Body.Arguments)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &CallMCPToolOutput{}
		out.Body.ServerID = in.ID
		out.Body.ToolName = strings.TrimSpace(in.Body.ToolName)
		out.Body.Content = res.Content
		out.Body.IsError = res.IsError
		out.Body.RawResult = res.RawResult
		out.Body.LatencyMS = time.Since(start).Milliseconds()
		return out, nil
	})

	// --- Developer Portal: Outbound Webhook Endpoints, Delivery Audit & One-Click Replay ---

	huma.Register(api, huma.Operation{
		OperationID: "list-devstudio-webhooks",
		Method:      http.MethodGet,
		Path:        "/api/v1/devstudio/webhooks",
		Summary:     "List outbound Developer Portal webhook subscription endpoints",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, _ *struct{}) (*ListWebhookEndpointsOutput, error) {
		out := &ListWebhookEndpointsOutput{}
		out.Body.Items = []platformwebhooks.WebhookEndpoint{}
		if h.Webhooks == nil {
			return out, nil
		}
		items, err := h.Webhooks.ListEndpoints(ctx, httpx.CurrentOrgID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-devstudio-webhook",
		Method:        http.MethodPost,
		Path:          "/api/v1/devstudio/webhooks",
		Summary:       "Create an outbound webhook subscription endpoint with Vault-encrypted HMAC signing secret",
		Tags:          []string{"DevStudio"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateWebhookEndpointBodyInput) (*CreatedWebhookEndpointOutput, error) {
		if h.Webhooks == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "webhooks service unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		created, err := h.Webhooks.CreateEndpoint(ctx, platformwebhooks.CreateEndpointInput{
			OrgID:       p.Org.ID,
			SpaceID:     in.Body.SpaceID,
			Name:        in.Body.Name,
			URL:         in.Body.URL,
			Events:      in.Body.Events,
			Description: in.Body.Description,
			Enabled:     in.Body.Enabled,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &CreatedWebhookEndpointOutput{Body: *created}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-devstudio-webhook",
		Method:      http.MethodPatch,
		Path:        "/api/v1/devstudio/webhooks/{id}",
		Summary:     "Update an outbound Developer Portal webhook endpoint",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *UpdateWebhookEndpointBodyInput) (*WebhookEndpointOutput, error) {
		if h.Webhooks == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "webhooks service unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		updated, err := h.Webhooks.UpdateEndpoint(ctx, p.Org.ID, in.ID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &WebhookEndpointOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-devstudio-webhook",
		Method:      http.MethodDelete,
		Path:        "/api/v1/devstudio/webhooks/{id}",
		Summary:     "Delete an outbound Developer Portal webhook endpoint",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.Webhooks == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "webhooks service unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		if err := h.Webhooks.DeleteEndpoint(ctx, p.Org.ID, in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "rotate-devstudio-webhook-secret",
		Method:      http.MethodPost,
		Path:        "/api/v1/devstudio/webhooks/{id}/rotate-secret",
		Summary:     "Rotate HMAC signing secret for an outbound webhook endpoint",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*CreatedWebhookEndpointOutput, error) {
		if h.Webhooks == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "webhooks service unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		res, err := h.Webhooks.RotateEndpointSecret(ctx, p.Org.ID, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &CreatedWebhookEndpointOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "test-devstudio-webhook",
		Method:      http.MethodPost,
		Path:        "/api/v1/devstudio/webhooks/{id}/test",
		Summary:     "Send a signed test ping event to an outbound webhook endpoint and record delivery",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *TestWebhookEndpointBodyInput) (*WebhookDeliveryOutput, error) {
		if h.Webhooks == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "webhooks service unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		del, err := h.Webhooks.TestEndpoint(ctx, p.Org.ID, in.ID, in.Body.Payload)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &WebhookDeliveryOutput{Body: *del}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-devstudio-webhook-deliveries",
		Method:      http.MethodGet,
		Path:        "/api/v1/devstudio/webhook-deliveries",
		Summary:     "List inbound and outbound webhook delivery logs for Developer Portal inspection",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *ListWebhookDeliveriesInput) (*ListWebhookDeliveriesOutput, error) {
		out := &ListWebhookDeliveriesOutput{}
		out.Body.Items = []platformwebhooks.WebhookDelivery{}
		if h.Webhooks == nil {
			return out, nil
		}
		items, err := h.Webhooks.ListDeliveries(ctx, platformwebhooks.ListDeliveriesFilter{
			OrgID:      httpx.CurrentOrgID(ctx),
			EndpointID: in.EndpointID,
			Direction:  in.Direction,
			Status:     in.Status,
			Limit:      in.Limit,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "replay-devstudio-webhook-delivery",
		Method:      http.MethodPost,
		Path:        "/api/v1/devstudio/webhook-deliveries/{id}/replay",
		Summary:     "Replay a prior outbound webhook delivery with a fresh timestamp and HMAC signature",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*WebhookDeliveryOutput, error) {
		if h.Webhooks == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "webhooks service unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		del, err := h.Webhooks.ReplayDelivery(ctx, p.Org.ID, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &WebhookDeliveryOutput{Body: *del}, nil
	})
}
