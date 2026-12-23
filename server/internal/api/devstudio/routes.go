package devstudio

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/ext/manifest"
	moddevstudio "github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	modworkflows "github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func init() {
	httpx.RegisterErrorMapper(func(err error) int {
		switch {
		case errors.Is(err, moddevstudio.ErrInvalidNodeToken):
			return http.StatusUnauthorized
		case errors.Is(err, moddevstudio.ErrTableNotAllowed),
			errors.Is(err, moddevstudio.ErrPermissionDenied):
			return http.StatusForbidden
		case errors.Is(err, moddevstudio.ErrNotFound),
			errors.Is(err, moddevstudio.ErrReleaseNotFound):
			return http.StatusNotFound
		case errors.Is(err, moddevstudio.ErrConflict),
			errors.Is(err, moddevstudio.ErrReleaseExists):
			return http.StatusConflict
		case errors.Is(err, moddevstudio.ErrInvalidInput),
			errors.Is(err, moddevstudio.ErrInvalidToneBlocks),
			errors.Is(err, moddevstudio.ErrMaliciousSkill),
			errors.Is(err, moddevstudio.ErrUnsafeSQL),
			errors.Is(err, moddevstudio.ErrUnsupportedDriver),
			errors.Is(err, moddevstudio.ErrUnsafeSQPKG),
			errors.Is(err, moddevstudio.ErrUnsafeArtifact):
			return http.StatusBadRequest
		case errors.Is(err, moddevstudio.ErrHealthCheckFailed):
			return http.StatusBadGateway
		case errors.Is(err, moddevstudio.ErrDatabaseRequired),
			errors.Is(err, moddevstudio.ErrVaultRequired):
			return http.StatusServiceUnavailable
		default:
			return 0
		}
	})
}

// Handler exposes Dev Studio Apps, Releases, Skills, MCP Servers, ERP Connectors, Webhooks, Compute Nodes, SQPKG & L2 Sandbox Hosting HTTP endpoints.
type Handler struct {
	PublicURL string
	Auth      *auth.Service
	Store     storage.Store
	DevStudio *moddevstudio.Service
	Tables    *tables.Store
	KBVFS     *kb.VFSService
	Workflows *modworkflows.Service
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(r chi.Router, mountStreaming httpx.StreamingMounter) {
	appAssetTokens := newAppAssetTokenSigner()
	if h.Auth != nil {
		r.With(auth.OptionalAuth(h.Auth, h.PublicURL)).Get("/apps/{slug}", h.handleAppSandboxAsset(appAssetTokens))
		r.With(auth.OptionalAuth(h.Auth, h.PublicURL)).Get("/apps/{slug}/*", h.handleAppSandboxAsset(appAssetTokens))
	} else {
		r.Get("/apps/{slug}", h.handleAppSandboxAsset(appAssetTokens))
		r.Get("/apps/{slug}/*", h.handleAppSandboxAsset(appAssetTokens))
	}
	mountStreaming(http.MethodPost, "/api/v1/spaces/{slug}/sqpkg/export", h.handleSQPKGExport)
	mountStreaming(http.MethodPost, "/api/v1/spaces/{slug}/sqpkg/import", h.handleSQPKGImport)
	mountStreaming(http.MethodGet, "/api/v1/apps/{id}/logs", h.handleAppLogs)
}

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

type ProbeL3AppBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		StagingURL      string `json:"staging_url,omitempty"`
		HealthcheckPath string `json:"healthcheck_path,omitempty"`
	}
}

type ProbeL3AppOutput struct {
	Body moddevstudio.L3HealthProbeResult
}

type UpdateERPConnectorBodyInput struct {
	ID   string `path:"id"`
	Body moddevstudio.UpdateERPConnectorInput
}

type TestERPConnectorOutput struct {
	Body moddevstudio.ERPTestResult
}

type ERPSchemaOutput struct {
	Body moddevstudio.ERPSchemaResult
}

type ListWebhookEndpointsOutput struct {
	Body struct {
		Items []moddevstudio.WebhookEndpoint `json:"items"`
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
	Body moddevstudio.CreatedWebhookEndpoint
}

type UpdateWebhookEndpointBodyInput struct {
	ID   string `path:"id"`
	Body moddevstudio.UpdateWebhookEndpointInput
}

type WebhookEndpointOutput struct {
	Body moddevstudio.WebhookEndpoint
}

type TestWebhookEndpointBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Payload map[string]any `json:"payload,omitempty"`
	}
}

type WebhookDeliveryOutput struct {
	Body moddevstudio.WebhookDelivery
}

type ListWebhookDeliveriesInput struct {
	EndpointID string `query:"endpoint_id"`
	Direction  string `query:"direction"`
	Status     string `query:"status"`
	Limit      int    `query:"limit" default:"50"`
}

type ListWebhookDeliveriesOutput struct {
	Body struct {
		Items []moddevstudio.WebhookDelivery `json:"items"`
	}
}

type InspectSQPKGBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		Filename      string `json:"filename,omitempty"`
		ArchiveBase64 string `json:"archive_base64" minLength:"1"`
	}
}

type InspectSQPKGOutput struct {
	Body struct {
		Valid          bool                            `json:"valid"`
		Manifest       moddevstudio.SQPKGManifest      `json:"manifest"`
		Audit          *moddevstudio.SQPKGAuditSummary `json:"audit,omitempty"`
		Tables         []string                        `json:"tables"`
		ExistingTables []string                        `json:"existing_tables"`
		Skills         []string                        `json:"skills"`
		ExistingSkills []string                        `json:"existing_skills"`
		Apps           []string                        `json:"apps"`
		ExistingApps   []string                        `json:"existing_apps"`
		Workflows      []string                        `json:"workflows"`
		ExtraFiles     []string                        `json:"extra_files"`
	}
}

type ListERPConnectorsOutput struct {
	Body struct {
		Items []moddevstudio.ERPConnector `json:"items"`
	}
}

type CreateERPConnectorBodyInput struct {
	Body struct {
		Slug          string   `json:"slug" minLength:"1"`
		Name          string   `json:"name,omitempty"`
		Driver        string   `json:"driver,omitempty"`
		DSN           string   `json:"dsn" minLength:"1"`
		AllowedTables []string `json:"allowed_tables"`
		RowLimit      int      `json:"row_limit,omitempty"`
		TimeoutMS     int      `json:"timeout_ms,omitempty"`
		Enabled       *bool    `json:"enabled,omitempty"`
	}
}

type ERPConnectorOutput struct {
	Body moddevstudio.ERPConnector
}

type QueryERPConnectorBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		SQL string `json:"sql" minLength:"1"`
	}
}

type ERPQueryOutput struct {
	Body moddevstudio.ERPQueryResult
}

type ListComputeNodesOutput struct {
	Body struct {
		Items []moddevstudio.ComputeNode `json:"items"`
	}
}

type HeartbeatComputeNodeBodyInput struct {
	Body struct {
		Slug            string                              `json:"slug" minLength:"1"`
		Name            string                              `json:"name,omitempty"`
		Kind            string                              `json:"kind,omitempty"`
		RuntimeDriver   string                              `json:"runtime_driver,omitempty"`
		Transport       string                              `json:"transport,omitempty"`
		Labels          map[string]any                      `json:"labels,omitempty"`
		Capabilities    map[string]any                      `json:"capabilities,omitempty"`
		InstalledAgents []moddevstudio.InstalledAgentInfo   `json:"installed_agents,omitempty"`
		LocalModels     []moddevstudio.LocalModelServerInfo `json:"local_models,omitempty"`
		MaxSlots        int                                 `json:"max_slots,omitempty"`
		ActiveSlots     int                                 `json:"active_slots,omitempty"`
		EndpointURL     string                              `json:"endpoint_url,omitempty"`
		Status          string                              `json:"status,omitempty"`
		LeaseTTLSec     int                                 `json:"lease_ttl_sec,omitempty"`
	}
}

type ComputeNodeOutput struct {
	Body moddevstudio.ComputeNode
}

type BuildL2AppBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Version   string            `json:"version,omitempty"`
		EntryHTML string            `json:"entry_html,omitempty"`
		ScriptJS  string            `json:"script_js,omitempty"`
		StylesCSS string            `json:"styles_css,omitempty"`
		Assets    map[string]string `json:"assets,omitempty"`
		Notes     string            `json:"notes,omitempty"`
	}
}

type BuildL2AppOutput struct {
	Body moddevstudio.L2BuildResult
}

type DeployL3AppBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Version         string `json:"version" minLength:"1"`
		Image           string `json:"image,omitempty"`
		HealthcheckPath string `json:"healthcheck_path,omitempty"`
		StagingURL      string `json:"staging_url,omitempty"`
		Notes           string `json:"notes,omitempty"`
	}
}

type L3DeployView struct {
	AppID                 string    `json:"app_id"`
	Slug                  string    `json:"slug"`
	Version               string    `json:"version"`
	Image                 string    `json:"image"`
	Slot                  string    `json:"slot"`
	PreviousSlot          string    `json:"previous_slot,omitempty"`
	PreviousActiveVersion string    `json:"previous_active_version,omitempty"`
	ActiveVersion         string    `json:"active_version"`
	Stage                 string    `json:"stage"`
	Status                string    `json:"status"`
	Stages                []string  `json:"stages"`
	HealthcheckPath       string    `json:"healthcheck_path"`
	HealthPassed          bool      `json:"health_passed"`
	Healthy               bool      `json:"healthy"`
	HealthStatus          string    `json:"health_status"`
	RolledBack            bool      `json:"rolled_back"`
	Error                 string    `json:"error,omitempty"`
	DeployedAt            time.Time `json:"deployed_at"`
}

func toL3DeployView(res moddevstudio.L3DeployResult) L3DeployView {
	stages := res.Stages
	if stages == nil {
		stages = []string{}
	}
	healthStatus := "unhealthy"
	if res.HealthPassed {
		healthStatus = "healthy"
	}
	return L3DeployView{
		AppID:                 res.AppID,
		Slug:                  res.Slug,
		Version:               res.Version,
		Image:                 res.Image,
		Slot:                  res.Slot,
		PreviousSlot:          res.PreviousSlot,
		PreviousActiveVersion: res.PreviousActiveVersion,
		ActiveVersion:         res.ActiveVersion,
		Stage:                 res.Stage,
		Status:                res.Stage,
		Stages:                stages,
		HealthcheckPath:       res.HealthcheckPath,
		HealthPassed:          res.HealthPassed,
		Healthy:               res.HealthPassed,
		HealthStatus:          healthStatus,
		RolledBack:            res.RolledBack,
		Error:                 res.Error,
		DeployedAt:            res.DeployedAt,
	}
}

type DeployL3AppOutput struct {
	Body L3DeployView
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

	h.registerDevStudioP2Routes(api)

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
		OperationID: "probe-l3-app",
		Method:      http.MethodPost,
		Path:        "/api/v1/apps/{id}/probe-l3",
		Summary:     "Run a non-destructive L3 health check against staging or upstream URL",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *ProbeL3AppBodyInput) (*ProbeL3AppOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		res, err := h.DevStudio.ProbeL3Health(ctx, p.Org.ID, in.ID, in.Body.StagingURL, in.Body.HealthcheckPath)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ProbeL3AppOutput{Body: *res}, nil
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
			resolved, rErr := httpx.ResolveSpaceID(ctx, h.Store, spaceID, spaceID)
			if rErr == nil && resolved != "" {
				spaceID = resolved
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

	huma.Register(api, huma.Operation{
		OperationID: "list-erp-connectors",
		Method:      http.MethodGet,
		Path:        "/api/v1/erp-connectors",
		Summary:     "List read-only external ERP database connectors",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, _ *struct{}) (*ListERPConnectorsOutput, error) {
		out := &ListERPConnectorsOutput{}
		out.Body.Items = []moddevstudio.ERPConnector{}
		if h.DevStudio == nil {
			return out, nil
		}
		items, err := h.DevStudio.ListERPConnectors(ctx, httpx.CurrentOrgID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items != nil {
			out.Body.Items = items
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-erp-connector",
		Method:        http.MethodPost,
		Path:          "/api/v1/erp-connectors",
		Summary:       "Register a read-only external ERP connector with encrypted DSN and allowed_tables whitelist",
		Tags:          []string{"DevStudio"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateERPConnectorBodyInput) (*ERPConnectorOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		conn, err := h.DevStudio.RegisterERPConnector(ctx, moddevstudio.RegisterERPConnectorInput{
			OrgID:         httpx.CurrentOrgID(ctx),
			Slug:          in.Body.Slug,
			Name:          in.Body.Name,
			Driver:        in.Body.Driver,
			DSN:           in.Body.DSN,
			AllowedTables: in.Body.AllowedTables,
			RowLimit:      in.Body.RowLimit,
			TimeoutMS:     in.Body.TimeoutMS,
			Enabled:       in.Body.Enabled,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ERPConnectorOutput{Body: *conn}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "query-erp-connector",
		Method:      http.MethodPost,
		Path:        "/api/v1/erp-connectors/{id}/query",
		Summary:     "Execute a strictly whitelisted read-only SELECT query against an external ERP connector",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *QueryERPConnectorBodyInput) (*ERPQueryOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireMemberOrWriteAccess(ctx, h.Auth, h.Store)
		if err != nil {
			return nil, err
		}
		conns, err := h.DevStudio.ListERPConnectors(ctx, p.Org.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		target := strings.TrimSpace(in.ID)
		matchedID := ""
		for _, c := range conns {
			if c.ID == target || c.Slug == target {
				matchedID = c.ID
				break
			}
		}
		if matchedID == "" {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "erp connector not found")
		}
		res, err := h.DevStudio.ExecuteReadOnlyQueryForOrg(ctx, p.Org.ID, matchedID, in.Body.SQL)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ERPQueryOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-erp-connector",
		Method:      http.MethodPatch,
		Path:        "/api/v1/erp-connectors/{id}",
		Summary:     "Update a read-only external ERP connector configuration",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *UpdateERPConnectorBodyInput) (*ERPConnectorOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		updated, err := h.DevStudio.UpdateERPConnector(ctx, p.Org.ID, in.ID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ERPConnectorOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-erp-connector",
		Method:      http.MethodDelete,
		Path:        "/api/v1/erp-connectors/{id}",
		Summary:     "Delete a read-only external ERP connector",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		if err := h.DevStudio.DeleteERPConnector(ctx, p.Org.ID, in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "test-erp-connector",
		Method:      http.MethodPost,
		Path:        "/api/v1/erp-connectors/{id}/test",
		Summary:     "Run a live read-only connectivity check against an external ERP connector",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*TestERPConnectorOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		res, err := h.DevStudio.TestERPConnector(ctx, p.Org.ID, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &TestERPConnectorOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "inspect-erp-connector-schema",
		Method:      http.MethodGet,
		Path:        "/api/v1/erp-connectors/{id}/schema",
		Summary:     "Introspect columns strictly for whitelisted allowed_tables on an external ERP connector",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*ERPSchemaOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireMemberOrWriteAccess(ctx, h.Auth, h.Store)
		if err != nil {
			return nil, err
		}
		res, err := h.DevStudio.InspectERPSchema(ctx, p.Org.ID, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ERPSchemaOutput{Body: *res}, nil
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
		out.Body.Items = []moddevstudio.WebhookEndpoint{}
		if h.DevStudio == nil {
			return out, nil
		}
		items, err := h.DevStudio.ListWebhookEndpoints(ctx, httpx.CurrentOrgID(ctx))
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
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		created, err := h.DevStudio.CreateWebhookEndpoint(ctx, moddevstudio.CreateWebhookEndpointInput{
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
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		updated, err := h.DevStudio.UpdateWebhookEndpoint(ctx, p.Org.ID, in.ID, in.Body)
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
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		if err := h.DevStudio.DeleteWebhookEndpoint(ctx, p.Org.ID, in.ID); err != nil {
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
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		res, err := h.DevStudio.RotateWebhookEndpointSecret(ctx, p.Org.ID, in.ID)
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
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		del, err := h.DevStudio.TestWebhookEndpoint(ctx, p.Org.ID, in.ID, in.Body.Payload)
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
		out.Body.Items = []moddevstudio.WebhookDelivery{}
		if h.DevStudio == nil {
			return out, nil
		}
		items, err := h.DevStudio.ListWebhookDeliveries(ctx, moddevstudio.ListWebhookDeliveriesFilter{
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
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		del, err := h.DevStudio.ReplayWebhookDelivery(ctx, p.Org.ID, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &WebhookDeliveryOutput{Body: *del}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "inspect-sqpkg-archive",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/sqpkg/inspect",
		Summary:     "Dry-run security audit and conflict preview for an SQPKG archive prior to import",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *InspectSQPKGBodyInput) (*InspectSQPKGOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		zipBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(in.Body.ArchiveBase64))
		if err != nil {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "archive_base64 must be valid base64")
		}
		pkg, err := h.DevStudio.ValidateAndImportSQPKG(ctx, zipBytes)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		orgID := httpx.CurrentOrgID(ctx)
		out := &InspectSQPKGOutput{}
		out.Body.Valid = true
		out.Body.Manifest = pkg.Manifest
		out.Body.Audit = pkg.Audit
		out.Body.Tables = []string{}
		out.Body.ExistingTables = []string{}
		out.Body.Skills = []string{}
		out.Body.ExistingSkills = []string{}
		out.Body.Apps = []string{}
		out.Body.ExistingApps = []string{}
		out.Body.Workflows = []string{}
		out.Body.ExtraFiles = []string{}

		for _, tbl := range pkg.Tables {
			out.Body.Tables = append(out.Body.Tables, tbl.Slug)
			if h.Tables != nil {
				if _, gErr := h.Tables.GetTableBySlug(ctx, sp.ID, tbl.Slug); gErr == nil {
					out.Body.ExistingTables = append(out.Body.ExistingTables, tbl.Slug)
				}
			}
		}
		existingSkillSet := map[string]bool{}
		if skList, sErr := h.DevStudio.ListSkills(ctx, moddevstudio.ListSkillsFilter{OrgID: orgID, SpaceID: sp.ID, Limit: 200}); sErr == nil {
			for _, sk := range skList {
				existingSkillSet[sk.Slug] = true
			}
		}
		for _, sk := range pkg.Skills {
			out.Body.Skills = append(out.Body.Skills, sk.Slug)
			if existingSkillSet[sk.Slug] {
				out.Body.ExistingSkills = append(out.Body.ExistingSkills, sk.Slug)
			}
		}
		for i, tb := range pkg.ToneBlocks {
			appSlug := sanitizeSQPKGAppSlug(tb.ID, pkg.Manifest.Slug, i+1)
			out.Body.Apps = append(out.Body.Apps, appSlug)
			if _, gErr := h.DevStudio.GetApp(ctx, orgID, appSlug); gErr == nil {
				out.Body.ExistingApps = append(out.Body.ExistingApps, appSlug)
			}
		}
		for rel := range pkg.ExtraFiles {
			if strings.HasPrefix(rel, "workflows/") && strings.HasSuffix(rel, ".json") {
				out.Body.Workflows = append(out.Body.Workflows, rel)
			} else {
				out.Body.ExtraFiles = append(out.Body.ExtraFiles, rel)
			}
		}
		sort.Strings(out.Body.Workflows)
		sort.Strings(out.Body.ExtraFiles)
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-compute-nodes",
		Method:      http.MethodGet,
		Path:        "/api/v1/compute-nodes",
		Summary:     "List heterogeneous compute nodes with heartbeat lease status",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, _ *struct{}) (*ListComputeNodesOutput, error) {
		out := &ListComputeNodesOutput{}
		out.Body.Items = []moddevstudio.ComputeNode{}
		if h.DevStudio == nil {
			return out, nil
		}
		filter := moddevstudio.ListNodesFilter{OrgID: httpx.CurrentOrgID(ctx)}
		if h.Auth != nil {
			if p, ok := auth.PrincipalFromContext(ctx); ok && p.User.Role != auth.RoleOwner && p.User.Role != auth.RoleAdmin {
				filter.OwnerUserID = p.User.ID
				filter.IncludeOrgWide = true
			}
		}
		items, err := h.DevStudio.ListNodes(ctx, filter)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items != nil {
			out.Body.Items = items
		}
		return out, nil
	})

	heartbeatHandler := func(ctx context.Context, in *HeartbeatComputeNodeBodyInput) (*ComputeNodeOutput, error) {
		if h.DevStudio == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "dev-studio module unavailable")
		}

		orgID := httpx.CurrentOrgID(ctx)
		ownerUserID := ""
		kind := strings.TrimSpace(in.Body.Kind)
		name := strings.TrimSpace(in.Body.Name)
		runtimeDriver := strings.TrimSpace(in.Body.RuntimeDriver)
		maxSlots := in.Body.MaxSlots
		meta := httpx.MetaFromContext(ctx)
		if strings.HasPrefix(meta.BearerToken, moddevstudio.NodeTokenPrefix) {
			verified, err := h.DevStudio.VerifyNodeToken(ctx, in.Body.Slug, meta.BearerToken)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			orgID = verified.OrgID
			ownerUserID = verified.OwnerUserID
			if kind == "" {
				kind = verified.Kind
			}
			if name == "" {
				name = verified.Name
			}
			if runtimeDriver == "" {
				runtimeDriver = verified.RuntimeDriver
			}
			if maxSlots <= 0 {
				maxSlots = verified.MaxSlots
			}
		} else {
			p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
			if err != nil {
				return nil, err
			}
			orgID = p.Org.ID
		}

		lease := time.Duration(in.Body.LeaseTTLSec) * time.Second
		node, err := h.DevStudio.HeartbeatNode(ctx, moddevstudio.HeartbeatNodeInput{
			OrgID:           orgID,
			OwnerUserID:     ownerUserID,
			Slug:            in.Body.Slug,
			Name:            name,
			Kind:            kind,
			RuntimeDriver:   runtimeDriver,
			Transport:       in.Body.Transport,
			Labels:          in.Body.Labels,
			Capabilities:    in.Body.Capabilities,
			InstalledAgents: in.Body.InstalledAgents,
			LocalModels:     in.Body.LocalModels,
			MaxSlots:        maxSlots,
			ActiveSlots:     in.Body.ActiveSlots,
			EndpointURL:     in.Body.EndpointURL,
			Status:          in.Body.Status,
			LeaseTTL:        lease,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ComputeNodeOutput{Body: *node}, nil
	}

	huma.Register(api, huma.Operation{
		OperationID: "heartbeat-compute-node",
		Method:      http.MethodPost,
		Path:        "/api/v1/compute-nodes/heartbeat",
		Summary:     "Register or renew a heterogeneous compute node heartbeat lease (accepts Admin/Owner or Bearer node_token)",
		Tags:        []string{"DevStudio"},
	}, heartbeatHandler)

	huma.Register(api, huma.Operation{
		OperationID: "heartbeat-devstudio-compute-node",
		Method:      http.MethodPost,
		Path:        "/api/v1/devstudio/compute-nodes/heartbeat",
		Summary:     "Alias for registering or renewing a heterogeneous compute node heartbeat lease",
		Tags:        []string{"DevStudio"},
	}, heartbeatHandler)
}

func (h *Handler) registerDevStudioP2Routes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "build-l2-app",
		Method:      http.MethodPost,
		Path:        "/api/v1/apps/{id}/build-l2",
		Summary:     "Build and publish an immutable L2 static microapp bundle with strict CSP sandbox hosting",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *BuildL2AppBodyInput) (*BuildL2AppOutput, error) {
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
		version := strings.TrimSpace(in.Body.Version)
		if version == "" {
			version = fmt.Sprintf("v0.1.%d", time.Now().UTC().Unix())
		}
		res, err := h.DevStudio.BuildAndPublishL2(ctx, moddevstudio.L2BuildInput{
			AppID:     owned.ID,
			Version:   version,
			EntryHTML: in.Body.EntryHTML,
			ScriptJS:  in.Body.ScriptJS,
			StylesCSS: in.Body.StylesCSS,
			Assets:    in.Body.Assets,
			Notes:     in.Body.Notes,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &BuildL2AppOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "deploy-l3-app",
		Method:      http.MethodPost,
		Path:        "/api/v1/apps/{id}/deploy-l3",
		Summary:     "Execute L3 blue-green deployment with staging health probe and zero-downtime fallback",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *DeployL3AppBodyInput) (*DeployL3AppOutput, error) {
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
		image := strings.TrimSpace(in.Body.Image)
		if image == "" && strings.TrimSpace(owned.UpstreamURL) != "" {
			image = fmt.Sprintf("fdbase-local/%s:%s", owned.Slug, strings.TrimSpace(in.Body.Version))
		}
		res, err := h.DevStudio.DeployL3BlueGreen(ctx, moddevstudio.L3DeployInput{
			AppID:           owned.ID,
			Version:         strings.TrimSpace(in.Body.Version),
			Image:           image,
			HealthcheckPath: strings.TrimSpace(in.Body.HealthcheckPath),
			StagingURL:      strings.TrimSpace(in.Body.StagingURL),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &DeployL3AppOutput{Body: toL3DeployView(*res)}, nil
	})

	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "get-app-logs",
		Method:      http.MethodGet,
		Path:        "/api/v1/apps/{id}/logs",
		Summary:     "Fetch Dev Studio build/deploy log history (JSON) or live SSE stream (?stream=1 or Accept: text/event-stream)",
		Tags:        []string{"DevStudio"},
		Parameters: []*huma.Param{
			{Name: "id", In: "path", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
			{Name: "stream", In: "query", Required: false, Schema: &huma.Schema{Type: huma.TypeString}},
			{Name: "limit", In: "query", Required: false, Schema: &huma.Schema{Type: huma.TypeInteger}},
		},
		Responses: map[string]*huma.Response{
			"200": {
				Description: "JSON deploy log history or live SSE log stream",
				Content: map[string]*huma.MediaType{
					"application/json": {
						Schema: &huma.Schema{
							Type: huma.TypeObject,
							Properties: map[string]*huma.Schema{
								"items": {Type: huma.TypeArray, Items: &huma.Schema{Type: huma.TypeObject}},
							},
						},
					},
					"text/event-stream": {
						Schema: &huma.Schema{Type: huma.TypeString},
					},
				},
			},
			"404": {Description: "Application not found"},
		},
	})
}
