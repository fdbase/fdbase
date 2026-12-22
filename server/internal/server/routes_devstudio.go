package server

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/tables"
	"github.com/realchendahuang/fdbase/server/internal/ext/manifest"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"io"
	"net/http"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// --- M6: mod-dev-studio (Apps, Rollback, Skills, MCP, Read-Only ERP, Compute Nodes & SQPKG) ---

type DevAppView struct {
	ID                   string                 `json:"id"`
	OrgID                string                 `json:"org_id"`
	SpaceID              string                 `json:"space_id,omitempty"`
	Slug                 string                 `json:"slug"`
	Name                 string                 `json:"name"`
	Kind                 string                 `json:"kind"`
	IsolationMode        string                 `json:"isolation_mode"`
	PGRoleName           string                 `json:"pg_role_name,omitempty"`
	PGSchemaName         string                 `json:"pg_schema_name,omitempty"`
	ActiveReleaseVersion string                 `json:"active_release_version,omitempty"`
	CurrentVersion       string                 `json:"current_version,omitempty"`
	Version              string                 `json:"version,omitempty"`
	PreviousVersion      string                 `json:"previous_version,omitempty"`
	Releases             []devstudio.AppRelease `json:"releases"`
	Manifest             map[string]any         `json:"manifest"`
	ManifestJSON         map[string]any         `json:"manifest_json"`
	HasHMACSecret        bool                   `json:"has_hmac_secret"`
	UpstreamURL          string                 `json:"upstream_url,omitempty"`
	Enabled              bool                   `json:"enabled"`
	CreatedAt            time.Time              `json:"created_at"`
	UpdatedAt            time.Time              `json:"updated_at"`
}

func toDevAppView(a devstudio.App) DevAppView {
	releases := a.Releases
	if releases == nil {
		releases = []devstudio.AppRelease{}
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
		Items []devstudio.Skill `json:"items"`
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
	Body devstudio.Skill
}

type ListMCPServersOutput struct {
	Body struct {
		Items []devstudio.MCPServer `json:"items"`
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
	Body devstudio.MCPServer
}

type UpdateSkillBodyInput struct {
	ID   string `path:"id"`
	Body devstudio.UpdateSkillInput
}

type UpdateMCPServerBodyInput struct {
	ID   string `path:"id"`
	Body devstudio.UpdateMCPServerInput
}

type MCPProbeOutput struct {
	Body devstudio.MCPProbeResult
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
		AppID         string                 `json:"app_id"`
		ActiveVersion string                 `json:"active_version"`
		Items         []devstudio.AppRelease `json:"items"`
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
	Body devstudio.L3HealthProbeResult
}

type UpdateERPConnectorBodyInput struct {
	ID   string `path:"id"`
	Body devstudio.UpdateERPConnectorInput
}

type TestERPConnectorOutput struct {
	Body devstudio.ERPTestResult
}

type ERPSchemaOutput struct {
	Body devstudio.ERPSchemaResult
}

type ListWebhookEndpointsOutput struct {
	Body struct {
		Items []devstudio.WebhookEndpoint `json:"items"`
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
	Body devstudio.CreatedWebhookEndpoint
}

type UpdateWebhookEndpointBodyInput struct {
	ID   string `path:"id"`
	Body devstudio.UpdateWebhookEndpointInput
}

type WebhookEndpointOutput struct {
	Body devstudio.WebhookEndpoint
}

type TestWebhookEndpointBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Payload map[string]any `json:"payload,omitempty"`
	}
}

type WebhookDeliveryOutput struct {
	Body devstudio.WebhookDelivery
}

type ListWebhookDeliveriesInput struct {
	EndpointID string `query:"endpoint_id"`
	Direction  string `query:"direction"`
	Status     string `query:"status"`
	Limit      int    `query:"limit" default:"50"`
}

type ListWebhookDeliveriesOutput struct {
	Body struct {
		Items []devstudio.WebhookDelivery `json:"items"`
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
		Valid          bool                         `json:"valid"`
		Manifest       devstudio.SQPKGManifest      `json:"manifest"`
		Audit          *devstudio.SQPKGAuditSummary `json:"audit,omitempty"`
		Tables         []string                     `json:"tables"`
		ExistingTables []string                     `json:"existing_tables"`
		Skills         []string                     `json:"skills"`
		ExistingSkills []string                     `json:"existing_skills"`
		Apps           []string                     `json:"apps"`
		ExistingApps   []string                     `json:"existing_apps"`
		Workflows      []string                     `json:"workflows"`
		ExtraFiles     []string                     `json:"extra_files"`
	}
}

type ListERPConnectorsOutput struct {
	Body struct {
		Items []devstudio.ERPConnector `json:"items"`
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
	Body devstudio.ERPConnector
}

type QueryERPConnectorBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		SQL string `json:"sql" minLength:"1"`
	}
}

type ERPQueryOutput struct {
	Body devstudio.ERPQueryResult
}

type ListComputeNodesOutput struct {
	Body struct {
		Items []devstudio.ComputeNode `json:"items"`
	}
}

type HeartbeatComputeNodeBodyInput struct {
	Body struct {
		Slug            string                           `json:"slug" minLength:"1"`
		Name            string                           `json:"name,omitempty"`
		Kind            string                           `json:"kind,omitempty"`
		RuntimeDriver   string                           `json:"runtime_driver,omitempty"`
		Transport       string                           `json:"transport,omitempty"`
		Labels          map[string]any                   `json:"labels,omitempty"`
		Capabilities    map[string]any                   `json:"capabilities,omitempty"`
		InstalledAgents []devstudio.InstalledAgentInfo   `json:"installed_agents,omitempty"`
		LocalModels     []devstudio.LocalModelServerInfo `json:"local_models,omitempty"`
		MaxSlots        int                              `json:"max_slots,omitempty"`
		ActiveSlots     int                              `json:"active_slots,omitempty"`
		EndpointURL     string                           `json:"endpoint_url,omitempty"`
		Status          string                           `json:"status,omitempty"`
		LeaseTTLSec     int                              `json:"lease_ttl_sec,omitempty"`
	}
}

type ComputeNodeOutput struct {
	Body devstudio.ComputeNode
}

func registerDevStudioRoutes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "list-apps",
		Method:      http.MethodGet,
		Path:        "/api/v1/apps",
		Summary:     "List L1/L2/L3 hosted applications (mod-dev-studio)",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, _ *struct{}) (*ListAppsOutput, error) {
		out := &ListAppsOutput{}
		out.Body.Items = []DevAppView{}
		if deps.DevStudio == nil {
			return out, nil
		}
		apps, err := deps.DevStudio.ListApps(ctx, devstudio.ListAppsFilter{OrgID: currentOrgID(ctx)})
		if err != nil {
			return nil, mapErr(err)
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
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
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
		app, err := deps.DevStudio.RegisterApp(ctx, devstudio.RegisterAppInput{
			OrgID:         currentOrgID(ctx),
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
			return nil, mapErr(err)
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
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		owned, err := requireOrgApp(ctx, deps, in.ID)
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
		app, err := deps.DevStudio.PublishRelease(ctx, owned.ID, in.Body.Version, payload)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		owned, err := requireOrgApp(ctx, deps, in.ID)
		if err != nil {
			return nil, err
		}
		app, err := deps.DevStudio.RollbackRelease(ctx, owned.ID, strings.TrimSpace(in.Body.TargetVersion))
		if err != nil {
			return nil, mapErr(err)
		}
		return &AppOutput{Body: toDevAppView(*app)}, nil
	})

	registerDevStudioP2Routes(api, deps)
	registerMCPCatalogRoute(api, deps)

	huma.Register(api, huma.Operation{
		OperationID: "delete-app",
		Method:      http.MethodDelete,
		Path:        "/api/v1/apps/{id}",
		Summary:     "Delete a hosted application and clean up its local artifact directory",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := deps.DevStudio.DeleteApp(ctx, p.Org.ID, in.ID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-app-releases",
		Method:      http.MethodGet,
		Path:        "/api/v1/apps/{id}/releases",
		Summary:     "List immutable release history for an application ordered newest first",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *IDPathInput) (*ListAppReleasesOutput, error) {
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		owned, err := requireOrgApp(ctx, deps, in.ID)
		if err != nil {
			return nil, err
		}
		activeVer, items, err := deps.DevStudio.ListAppReleases(ctx, owned.OrgID, owned.ID)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := deps.DevStudio.ProbeL3Health(ctx, p.Org.ID, in.ID, in.Body.StagingURL, in.Body.HealthcheckPath)
		if err != nil {
			return nil, mapErr(err)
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
		out.Body.Items = []devstudio.Skill{}
		if deps.DevStudio == nil {
			return out, nil
		}
		spaceID := strings.TrimSpace(in.SpaceID)
		if spaceID != "" {
			resolved, rErr := resolveSpaceID(ctx, deps, spaceID, spaceID)
			if rErr == nil && resolved != "" {
				spaceID = resolved
			}
		}
		items, err := deps.DevStudio.ListSkills(ctx, devstudio.ListSkillsFilter{
			OrgID:       currentOrgID(ctx),
			SpaceID:     spaceID,
			EnabledOnly: in.EnabledOnly,
			Limit:       200,
		})
		if err != nil {
			return nil, mapErr(err)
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
			return nil, huma.Error400BadRequest("skill content is required")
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
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		content := in.Body.Content
		if strings.TrimSpace(content) == "" {
			content = in.Body.ContentMD
		}
		skill, err := deps.DevStudio.InstallSkill(ctx, devstudio.InstallSkillInput{
			OrgID:       currentOrgID(ctx),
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
			return nil, mapErr(err)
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
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		updated, err := deps.DevStudio.UpdateSkill(ctx, p.Org.ID, in.ID, in.Body)
		if err != nil {
			return nil, mapErr(err)
		}
		return &SkillOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-skill",
		Method:      http.MethodDelete,
		Path:        "/api/v1/skills/{id}",
		Summary:     "Delete an installed skill",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := deps.DevStudio.DeleteSkill(ctx, p.Org.ID, in.ID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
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
		out.Body.Items = []devstudio.MCPServer{}
		if deps.DevStudio == nil {
			return out, nil
		}
		items, err := deps.DevStudio.ListMCPServers(ctx, devstudio.ListMCPServersFilter{OrgID: currentOrgID(ctx)})
		if err != nil {
			return nil, mapErr(err)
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
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		authCfg := in.Body.AuthConfig
		if authCfg == nil && strings.TrimSpace(in.Body.AuthToken) != "" {
			authCfg = map[string]any{"token": strings.TrimSpace(in.Body.AuthToken)}
		}
		srv, err := deps.DevStudio.RegisterMCPServer(ctx, devstudio.RegisterMCPServerInput{
			OrgID:       currentOrgID(ctx),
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
			return nil, mapErr(err)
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
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		updated, err := deps.DevStudio.UpdateMCPServer(ctx, p.Org.ID, in.ID, in.Body)
		if err != nil {
			return nil, mapErr(err)
		}
		return &MCPServerOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-mcp-server",
		Method:      http.MethodDelete,
		Path:        "/api/v1/mcp-servers/{id}",
		Summary:     "Delete a registered external MCP server",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := deps.DevStudio.DeleteMCPServer(ctx, p.Org.ID, in.ID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "probe-mcp-server",
		Method:      http.MethodPost,
		Path:        "/api/v1/mcp-servers/{id}/probe",
		Summary:     "Probe an MCP server via JSON-RPC initialize + tools/list",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *IDPathInput) (*MCPProbeOutput, error) {
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := deps.DevStudio.ProbeMCPServer(ctx, p.Org.ID, in.ID)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireMemberOrWriteAccess(ctx, deps)
		if err != nil {
			return nil, err
		}
		start := time.Now()
		res, err := deps.DevStudio.CallMCPTool(ctx, p.Org.ID, in.ID, in.Body.ToolName, in.Body.Arguments)
		if err != nil {
			return nil, mapErr(err)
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
		out.Body.Items = []devstudio.ERPConnector{}
		if deps.DevStudio == nil {
			return out, nil
		}
		items, err := deps.DevStudio.ListERPConnectors(ctx, currentOrgID(ctx))
		if err != nil {
			return nil, mapErr(err)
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
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		conn, err := deps.DevStudio.RegisterERPConnector(ctx, devstudio.RegisterERPConnectorInput{
			OrgID:         currentOrgID(ctx),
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
			return nil, mapErr(err)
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
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireMemberOrWriteAccess(ctx, deps)
		if err != nil {
			return nil, err
		}
		conns, err := deps.DevStudio.ListERPConnectors(ctx, p.Org.ID)
		if err != nil {
			return nil, mapErr(err)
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
			return nil, huma.Error404NotFound("erp connector not found")
		}
		res, err := deps.DevStudio.ExecuteReadOnlyQueryForOrg(ctx, p.Org.ID, matchedID, in.Body.SQL)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		updated, err := deps.DevStudio.UpdateERPConnector(ctx, p.Org.ID, in.ID, in.Body)
		if err != nil {
			return nil, mapErr(err)
		}
		return &ERPConnectorOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-erp-connector",
		Method:      http.MethodDelete,
		Path:        "/api/v1/erp-connectors/{id}",
		Summary:     "Delete a read-only external ERP connector",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := deps.DevStudio.DeleteERPConnector(ctx, p.Org.ID, in.ID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "test-erp-connector",
		Method:      http.MethodPost,
		Path:        "/api/v1/erp-connectors/{id}/test",
		Summary:     "Run a live read-only connectivity check against an external ERP connector",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *IDPathInput) (*TestERPConnectorOutput, error) {
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := deps.DevStudio.TestERPConnector(ctx, p.Org.ID, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		return &TestERPConnectorOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "inspect-erp-connector-schema",
		Method:      http.MethodGet,
		Path:        "/api/v1/erp-connectors/{id}/schema",
		Summary:     "Introspect columns strictly for whitelisted allowed_tables on an external ERP connector",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *IDPathInput) (*ERPSchemaOutput, error) {
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireMemberOrWriteAccess(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := deps.DevStudio.InspectERPSchema(ctx, p.Org.ID, in.ID)
		if err != nil {
			return nil, mapErr(err)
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
		out.Body.Items = []devstudio.WebhookEndpoint{}
		if deps.DevStudio == nil {
			return out, nil
		}
		items, err := deps.DevStudio.ListWebhookEndpoints(ctx, currentOrgID(ctx))
		if err != nil {
			return nil, mapErr(err)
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
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		created, err := deps.DevStudio.CreateWebhookEndpoint(ctx, devstudio.CreateWebhookEndpointInput{
			OrgID:       p.Org.ID,
			SpaceID:     in.Body.SpaceID,
			Name:        in.Body.Name,
			URL:         in.Body.URL,
			Events:      in.Body.Events,
			Description: in.Body.Description,
			Enabled:     in.Body.Enabled,
		})
		if err != nil {
			return nil, mapErr(err)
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
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		updated, err := deps.DevStudio.UpdateWebhookEndpoint(ctx, p.Org.ID, in.ID, in.Body)
		if err != nil {
			return nil, mapErr(err)
		}
		return &WebhookEndpointOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-devstudio-webhook",
		Method:      http.MethodDelete,
		Path:        "/api/v1/devstudio/webhooks/{id}",
		Summary:     "Delete an outbound Developer Portal webhook endpoint",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := deps.DevStudio.DeleteWebhookEndpoint(ctx, p.Org.ID, in.ID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "rotate-devstudio-webhook-secret",
		Method:      http.MethodPost,
		Path:        "/api/v1/devstudio/webhooks/{id}/rotate-secret",
		Summary:     "Rotate HMAC signing secret for an outbound webhook endpoint",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *IDPathInput) (*CreatedWebhookEndpointOutput, error) {
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := deps.DevStudio.RotateWebhookEndpointSecret(ctx, p.Org.ID, in.ID)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		del, err := deps.DevStudio.TestWebhookEndpoint(ctx, p.Org.ID, in.ID, in.Body.Payload)
		if err != nil {
			return nil, mapErr(err)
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
		out.Body.Items = []devstudio.WebhookDelivery{}
		if deps.DevStudio == nil {
			return out, nil
		}
		items, err := deps.DevStudio.ListWebhookDeliveries(ctx, devstudio.ListWebhookDeliveriesFilter{
			OrgID:      currentOrgID(ctx),
			EndpointID: in.EndpointID,
			Direction:  in.Direction,
			Status:     in.Status,
			Limit:      in.Limit,
		})
		if err != nil {
			return nil, mapErr(err)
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
	}, func(ctx context.Context, in *IDPathInput) (*WebhookDeliveryOutput, error) {
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		p, err := requireAdminOrOwner(ctx, deps)
		if err != nil {
			return nil, err
		}
		del, err := deps.DevStudio.ReplayWebhookDelivery(ctx, p.Org.ID, in.ID)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		zipBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(in.Body.ArchiveBase64))
		if err != nil {
			return nil, huma.Error400BadRequest("archive_base64 must be valid base64")
		}
		pkg, err := deps.DevStudio.ValidateAndImportSQPKG(ctx, zipBytes)
		if err != nil {
			return nil, mapErr(err)
		}
		orgID := currentOrgID(ctx)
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
			if deps.Tables != nil {
				if _, gErr := deps.Tables.GetTableBySlug(ctx, sp.ID, tbl.Slug); gErr == nil {
					out.Body.ExistingTables = append(out.Body.ExistingTables, tbl.Slug)
				}
			}
		}
		existingSkillSet := map[string]bool{}
		if skList, sErr := deps.DevStudio.ListSkills(ctx, devstudio.ListSkillsFilter{OrgID: orgID, SpaceID: sp.ID, Limit: 200}); sErr == nil {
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
			if _, gErr := deps.DevStudio.GetApp(ctx, orgID, appSlug); gErr == nil {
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
		out.Body.Items = []devstudio.ComputeNode{}
		if deps.DevStudio == nil {
			return out, nil
		}
		filter := devstudio.ListNodesFilter{OrgID: currentOrgID(ctx)}
		if deps.Auth != nil {
			if p, ok := auth.PrincipalFromContext(ctx); ok && p.User.Role != auth.RoleOwner && p.User.Role != auth.RoleAdmin {
				filter.OwnerUserID = p.User.ID
				filter.IncludeOrgWide = true
			}
		}
		items, err := deps.DevStudio.ListNodes(ctx, filter)
		if err != nil {
			return nil, mapErr(err)
		}
		if items != nil {
			out.Body.Items = items
		}
		return out, nil
	})

	heartbeatHandler := func(ctx context.Context, in *HeartbeatComputeNodeBodyInput) (*ComputeNodeOutput, error) {
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}

		orgID := currentOrgID(ctx)
		ownerUserID := ""
		kind := strings.TrimSpace(in.Body.Kind)
		name := strings.TrimSpace(in.Body.Name)
		runtimeDriver := strings.TrimSpace(in.Body.RuntimeDriver)
		maxSlots := in.Body.MaxSlots
		meta := metaFromContext(ctx)
		if strings.HasPrefix(meta.bearerToken, devstudio.NodeTokenPrefix) {
			verified, err := deps.DevStudio.VerifyNodeToken(ctx, in.Body.Slug, meta.bearerToken)
			if err != nil {
				return nil, mapErr(err)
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
			p, err := requireAdminOrOwner(ctx, deps)
			if err != nil {
				return nil, err
			}
			orgID = p.Org.ID
		}

		lease := time.Duration(in.Body.LeaseTTLSec) * time.Second
		node, err := deps.DevStudio.HeartbeatNode(ctx, devstudio.HeartbeatNodeInput{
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
			return nil, mapErr(err)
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

func handleSQPKGExport(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.DevStudio == nil {
			http.Error(w, "dev-studio module unavailable", http.StatusServiceUnavailable)
			return
		}
		slug := strings.TrimSpace(chi.URLParam(r, "slug"))
		sp, err := deps.Store.GetSpaceBySlug(r.Context(), slug)
		if err != nil {
			writeRawErr(w, err)
			return
		}
		if permErr := checkSpacePermission(r.Context(), deps, sp.ID, auth.PermRead); permErr != nil {
			writeHumaOrPlainErr(w, permErr)
			return
		}

		pkg := devstudio.SQPKGPackage{
			Manifest: devstudio.SQPKGManifest{
				SchemaVersion: devstudio.SQPKGSchemaVersionV1,
				Slug:          sp.Slug,
				Name:          sp.Name,
				Version:       "1.0.0",
				Description:   sp.Description,
				License:       "Apache-2.0",
				ExportedAt:    time.Now().UTC(),
			},
			SpaceSkeleton: []string{"docs", "inbox", "templates"},
			MemoryMD:      fmt.Sprintf("# %s\n\nDeclarative SQPKG export for space `%s`.\n", sp.Name, sp.Slug),
			Tables:        []devstudio.SQPKGTableSchema{},
			ToneBlocks:    []devstudio.ToneBlocksDocument{},
			Skills:        []devstudio.SQPKGSkillFile{},
		}

		if deps.Tables != nil {
			if tbls, tErr := deps.Tables.ListTables(r.Context(), tables.ListTablesFilter{OrgID: currentOrgID(r.Context()), SpaceID: sp.ID}); tErr == nil {
				for _, t := range tbls {
					tws, gErr := deps.Tables.GetTableWithSchema(r.Context(), t.ID)
					if gErr != nil {
						continue
					}
					fields := make([]devstudio.SQPKGTableFieldSchema, 0, len(tws.Fields))
					for _, f := range tws.Fields {
						fields = append(fields, devstudio.SQPKGTableFieldSchema{
							FieldKey:      f.FieldKey,
							Name:          f.Name,
							Type:          f.Type,
							AIBlockPreset: f.AIBlockPreset,
							Sensitive:     f.Sensitive,
							Options:       f.Options,
						})
					}
					pkg.Tables = append(pkg.Tables, devstudio.SQPKGTableSchema{
						Slug:        t.Slug,
						Name:        t.Name,
						Description: t.Description,
						Fields:      fields,
					})
				}
			}
		}

		if deps.KBVFS != nil {
			if rawMem, _, mErr := deps.KBVFS.ReadFile(r.Context(), sp.Slug, "MEMORY.md"); mErr == nil && strings.TrimSpace(string(rawMem)) != "" {
				pkg.MemoryMD = string(rawMem)
			}
		} else if deps.VFS != nil {
			if fc, mErr := deps.VFS.ReadFile(sp.Slug, "MEMORY.md"); mErr == nil && strings.TrimSpace(fc.Content) != "" {
				pkg.MemoryMD = fc.Content
			}
		}

		if skills, sErr := deps.DevStudio.ListSkills(r.Context(), devstudio.ListSkillsFilter{OrgID: currentOrgID(r.Context()), SpaceID: sp.ID}); sErr == nil {
			for _, sk := range skills {
				pkg.Skills = append(pkg.Skills, devstudio.SQPKGSkillFile{
					Slug:    sk.Slug,
					Content: sk.ContentMD,
				})
			}
		}

		if apps, aErr := deps.DevStudio.ListApps(r.Context(), devstudio.ListAppsFilter{OrgID: currentOrgID(r.Context()), SpaceID: sp.ID, Kind: devstudio.AppKindViewApp}); aErr == nil {
			for _, app := range apps {
				if app.Manifest == nil {
					continue
				}
				var tbMap map[string]any
				if tbRaw, ok := app.Manifest["tone_blocks"]; ok && tbRaw != nil {
					if m, ok := tbRaw.(map[string]any); ok {
						tbMap = m
					}
				} else if rawBlocks, hasBlocks := app.Manifest["blocks"]; hasBlocks {
					// Normalize L1BlockComposer top-level { schemaVersion, title, blocks } into canonical tone.blocks/v1 IR.
					tbMap = normalizeL1ComposerManifestToToneBlocks(app.Slug, app.Name, app.Manifest, rawBlocks)
				}
				if tbMap == nil {
					continue
				}
				if doc, vErr := devstudio.ValidateToneBlocksMap(tbMap); vErr == nil && doc != nil {
					pkg.ToneBlocks = append(pkg.ToneBlocks, *doc)
				}
			}
		}

		// Also include space automation workflows as declarative JSON files inside workflows/*.json.
		if deps.Workflows != nil {
			if wfs, wErr := deps.Workflows.ListWorkflows(r.Context(), workflows.ListWorkflowsFilter{
				OrgID:   currentOrgID(r.Context()),
				SpaceID: sp.ID,
			}); wErr == nil && len(wfs) > 0 {
				if pkg.ExtraFiles == nil {
					pkg.ExtraFiles = map[string]string{}
				}
				for i, wf := range wfs {
					wfExport := map[string]any{
						"name":                     wf.Name,
						"description":              wf.Description,
						"run_as_service_principal": wf.RunAsServicePrincipal,
						"trigger_type":             wf.TriggerType,
						"trigger_config":           wf.TriggerConfig,
						"steps":                    wf.Steps,
						"enabled":                  wf.Enabled,
						"schedule":                 wf.Schedule,
					}
					if rawWF, mErr := json.MarshalIndent(wfExport, "", "  "); mErr == nil {
						pkg.ExtraFiles[fmt.Sprintf("workflows/workflow_%d.json", i+1)] = string(rawWF)
					}
				}
			}
		}

		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.sqpkg.zip"`, sp.Slug))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		if err := deps.DevStudio.ExportSQPKG(r.Context(), pkg, w); err != nil {
			writeRawErr(w, err)
		}
	}
}

func handleSQPKGImport(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.DevStudio == nil {
			http.Error(w, "dev-studio module unavailable", http.StatusServiceUnavailable)
			return
		}
		slug := strings.TrimSpace(chi.URLParam(r, "slug"))
		sp, err := deps.Store.GetSpaceBySlug(r.Context(), slug)
		if err != nil {
			writeRawErr(w, err)
			return
		}
		if permErr := checkSpacePermission(r.Context(), deps, sp.ID, auth.PermWrite); permErr != nil {
			writeHumaOrPlainErr(w, permErr)
			return
		}

		var zipBytes []byte
		ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
		if strings.HasPrefix(ct, "multipart/form-data") {
			if parseErr := r.ParseMultipartForm(devstudio.MaxSQPKGArchiveBytes + 1<<20); parseErr != nil {
				http.Error(w, "invalid multipart upload: "+parseErr.Error(), http.StatusBadRequest)
				return
			}
			f, _, formErr := r.FormFile("file")
			if formErr != nil {
				http.Error(w, "missing multipart field 'file'", http.StatusBadRequest)
				return
			}
			defer f.Close()
			zipBytes, err = io.ReadAll(io.LimitReader(f, devstudio.MaxSQPKGArchiveBytes+1))
		} else {
			zipBytes, err = io.ReadAll(io.LimitReader(r.Body, devstudio.MaxSQPKGArchiveBytes+1))
		}
		if err != nil {
			http.Error(w, "failed to read SQPKG archive: "+err.Error(), http.StatusBadRequest)
			return
		}
		if int64(len(zipBytes)) > devstudio.MaxSQPKGArchiveBytes {
			http.Error(w, "SQPKG archive exceeds 20 MiB limit", http.StatusRequestEntityTooLarge)
			return
		}

		pkg, err := deps.DevStudio.ValidateAndImportSQPKG(r.Context(), zipBytes)
		if err != nil {
			writeRawErr(w, err)
			return
		}

		orgID := currentOrgID(r.Context())
		actorID := currentUserID(r.Context())
		warnings := make([]string, 0)

		// 1. Materialize space skeleton directories.
		dirsCreated := 0
		if len(pkg.SpaceSkeleton) > 0 {
			if deps.VFS == nil {
				warnings = append(warnings, fmt.Sprintf("vfs unavailable: skipped %d skeleton directories", len(pkg.SpaceSkeleton)))
			} else {
				_, _ = deps.VFS.EnsureSpaceRoot(sp.Slug, sp.Name, sp.Description)
				for _, dir := range pkg.SpaceSkeleton {
					if _, dErr := deps.VFS.CreateFolder(sp.Slug, dir); dErr != nil {
						warnings = append(warnings, fmt.Sprintf("skeleton dir %q: %v", dir, dErr))
						continue
					}
					dirsCreated++
				}
			}
		}

		// 2. Materialize MEMORY.md and declarative extra files into the space VFS/KB.
		filesImported := 0
		writeDeclarativeFile := func(relPath, content string) error {
			mimeType := "text/plain; charset=utf-8"
			switch strings.ToLower(path.Ext(relPath)) {
			case ".md", ".markdown":
				mimeType = "text/markdown; charset=utf-8"
			case ".json":
				mimeType = "application/json; charset=utf-8"
			case ".yaml", ".yml":
				mimeType = "text/yaml; charset=utf-8"
			}
			if deps.KBVFS != nil {
				_, err := deps.KBVFS.WriteFile(r.Context(), sp.Slug, relPath, []byte(content), mimeType, actorID)
				return err
			}
			if deps.VFS != nil {
				_, _ = deps.VFS.EnsureSpaceRoot(sp.Slug, sp.Name, sp.Description)
				_, err := deps.VFS.WriteFile(sp.Slug, relPath, content)
				return err
			}
			return errors.New("vfs service unavailable")
		}
		if strings.TrimSpace(pkg.MemoryMD) != "" {
			if wErr := writeDeclarativeFile("MEMORY.md", pkg.MemoryMD); wErr != nil {
				warnings = append(warnings, fmt.Sprintf("MEMORY.md: %v", wErr))
			} else {
				filesImported++
			}
		}
		if len(pkg.ExtraFiles) > 0 {
			extraPaths := make([]string, 0, len(pkg.ExtraFiles))
			for rel := range pkg.ExtraFiles {
				extraPaths = append(extraPaths, rel)
			}
			sort.Strings(extraPaths)
			for _, rel := range extraPaths {
				if wErr := writeDeclarativeFile(rel, pkg.ExtraFiles[rel]); wErr != nil {
					warnings = append(warnings, fmt.Sprintf("file %q: %v", rel, wErr))
					continue
				}
				filesImported++
			}
		}

		// 3. Materialize multi-dimensional tables into the space.
		tablesImported := 0
		if len(pkg.Tables) > 0 {
			if deps.Tables == nil {
				warnings = append(warnings, fmt.Sprintf("tables service unavailable: skipped %d table(s)", len(pkg.Tables)))
			} else {
				for _, tbl := range pkg.Tables {
					tblSlug := strings.TrimSpace(tbl.Slug)
					if tblSlug == "" {
						warnings = append(warnings, "table missing slug (skipped)")
						continue
					}
					if _, gErr := deps.Tables.GetTableBySlug(r.Context(), sp.ID, tblSlug); gErr == nil {
						warnings = append(warnings, fmt.Sprintf("table %q already exists in space %q (skipped)", tblSlug, sp.Slug))
						continue
					} else if !errors.Is(gErr, tables.ErrNotFound) {
						warnings = append(warnings, fmt.Sprintf("table %q lookup failed: %v", tblSlug, gErr))
						continue
					}
					fields := make([]tables.AddFieldInput, 0, len(tbl.Fields))
					for i, f := range tbl.Fields {
						pos := i
						fields = append(fields, tables.AddFieldInput{
							FieldKey:      f.FieldKey,
							Name:          f.Name,
							Type:          f.Type,
							AIBlockPreset: f.AIBlockPreset,
							Options:       f.Options,
							Position:      &pos,
							Sensitive:     f.Sensitive,
						})
					}
					tblName := strings.TrimSpace(tbl.Name)
					if tblName == "" {
						tblName = tblSlug
					}
					if _, cErr := deps.Tables.CreateTable(r.Context(), tables.CreateTableInput{
						OrgID:       orgID,
						SpaceID:     sp.ID,
						SpaceSlug:   sp.Slug,
						Slug:        tblSlug,
						Name:        tblName,
						Description: tbl.Description,
						CreatedBy:   actorID,
						Fields:      fields,
					}); cErr != nil {
						warnings = append(warnings, fmt.Sprintf("table %q: %v", tblSlug, cErr))
						continue
					}
					tablesImported++
				}
			}
		}

		// 4. Materialize L1 Tone Blocks apps into Dev Studio.
		appsImported := 0
		for i, tb := range pkg.ToneBlocks {
			appSlug := sanitizeSQPKGAppSlug(tb.ID, pkg.Manifest.Slug, i+1)
			appName := strings.TrimSpace(tb.Title)
			if appName == "" {
				appName = appSlug
			}
			tbRaw, mErr := json.Marshal(tb)
			if mErr != nil {
				warnings = append(warnings, fmt.Sprintf("tone_block %q marshal failed: %v", tb.ID, mErr))
				continue
			}
			var tbMap map[string]any
			if uErr := json.Unmarshal(tbRaw, &tbMap); uErr != nil {
				warnings = append(warnings, fmt.Sprintf("tone_block %q decode failed: %v", tb.ID, uErr))
				continue
			}
			if _, gErr := deps.DevStudio.GetApp(r.Context(), orgID, appSlug); gErr == nil {
				warnings = append(warnings, fmt.Sprintf("app %q already exists in org (skipped)", appSlug))
				continue
			}
			ver := strings.TrimSpace(pkg.Manifest.Version)
			if ver == "" {
				ver = "1.0.0"
			}
			regApp, rErr := deps.DevStudio.RegisterApp(r.Context(), devstudio.RegisterAppInput{
				OrgID:         orgID,
				SpaceID:       sp.ID,
				Slug:          appSlug,
				Name:          appName,
				Kind:          devstudio.AppKindViewApp,
				IsolationMode: devstudio.IsolationModeNone,
				Manifest: map[string]any{
					"initial_version": ver,
					"sqpkg_slug":      pkg.Manifest.Slug,
					"tone_blocks":     tbMap,
				},
			})
			if rErr != nil {
				warnings = append(warnings, fmt.Sprintf("app %q: %v", appSlug, rErr))
				continue
			}
			if _, pErr := deps.DevStudio.PublishRelease(r.Context(), regApp.ID, ver, map[string]any{
				"source":      "sqpkg",
				"sqpkg_slug":  pkg.Manifest.Slug,
				"tone_blocks": tbMap,
			}); pErr != nil {
				warnings = append(warnings, fmt.Sprintf("app %q publish %s: %v", appSlug, ver, pErr))
			}
			appsImported++
		}

		// 5. Materialize vetted AI SKILL.md entries (never swallow errors silently).
		skillsImported := 0
		for _, sk := range pkg.Skills {
			if _, sErr := deps.DevStudio.InstallSkill(r.Context(), devstudio.InstallSkillInput{
				OrgID:   orgID,
				SpaceID: sp.ID,
				Slug:    sk.Slug,
				Name:    sk.Slug,
				Version: pkg.Manifest.Version,
				Content: sk.Content,
			}); sErr != nil {
				warnings = append(warnings, fmt.Sprintf("skill %q: %v", sk.Slug, sErr))
				continue
			}
			skillsImported++
		}

		filesChecked := 0
		if pkg.Audit != nil {
			filesChecked = pkg.Audit.FilesInspected
		}

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"imported":              true,
			"safe":                  true,
			"package_name":          pkg.Manifest.Name,
			"slug":                  pkg.Manifest.Slug,
			"version":               pkg.Manifest.Version,
			"files_checked":         filesChecked,
			"files_imported":        filesImported,
			"skeleton_dirs_created": dirsCreated,
			"tables_imported":       tablesImported,
			"skills_imported":       skillsImported,
			"apps_imported":         appsImported,
			"warnings":              warnings,
			"binary_files_blocked":  0,
			"audit":                 pkg.Audit,
			"summary": fmt.Sprintf(
				"Imported pure-declarative SQPKG %s@%s (%d files inspected, %d files/%d dirs/%d tables/%d skills/%d apps materialized, 0 binaries)",
				pkg.Manifest.Slug, pkg.Manifest.Version, filesChecked, filesImported, dirsCreated, tablesImported, skillsImported, appsImported,
			),
		})
	}
}

// --- P2: Dev Studio L2 Build, L3 Blue-Green Deploy, Logs & Sandbox Hosting ---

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
	Body devstudio.L2BuildResult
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

func toL3DeployView(res devstudio.L3DeployResult) L3DeployView {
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

func registerDevStudioP2Routes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "build-l2-app",
		Method:      http.MethodPost,
		Path:        "/api/v1/apps/{id}/build-l2",
		Summary:     "Build and publish an immutable L2 static microapp bundle with strict CSP sandbox hosting",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, in *BuildL2AppBodyInput) (*BuildL2AppOutput, error) {
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		owned, err := requireOrgApp(ctx, deps, in.ID)
		if err != nil {
			return nil, err
		}
		version := strings.TrimSpace(in.Body.Version)
		if version == "" {
			version = fmt.Sprintf("v0.1.%d", time.Now().UTC().Unix())
		}
		res, err := deps.DevStudio.BuildAndPublishL2(ctx, devstudio.L2BuildInput{
			AppID:     owned.ID,
			Version:   version,
			EntryHTML: in.Body.EntryHTML,
			ScriptJS:  in.Body.ScriptJS,
			StylesCSS: in.Body.StylesCSS,
			Assets:    in.Body.Assets,
			Notes:     in.Body.Notes,
		})
		if err != nil {
			return nil, mapErr(err)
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
		if deps.DevStudio == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "dev-studio module unavailable")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		owned, err := requireOrgApp(ctx, deps, in.ID)
		if err != nil {
			return nil, err
		}
		image := strings.TrimSpace(in.Body.Image)
		if image == "" && strings.TrimSpace(owned.UpstreamURL) != "" {
			image = fmt.Sprintf("fdbase-local/%s:%s", owned.Slug, strings.TrimSpace(in.Body.Version))
		}
		res, err := deps.DevStudio.DeployL3BlueGreen(ctx, devstudio.L3DeployInput{
			AppID:           owned.ID,
			Version:         strings.TrimSpace(in.Body.Version),
			Image:           image,
			HealthcheckPath: strings.TrimSpace(in.Body.HealthcheckPath),
			StagingURL:      strings.TrimSpace(in.Body.StagingURL),
		})
		if err != nil {
			return nil, mapErr(err)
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

const appAssetTokenQueryParam = "__fdbase_asset"
const appAssetTokenTTL = 10 * time.Minute

var reLocalHTMLAssetAttr = regexp.MustCompile(`(?i)(\b(?:src|href)\s*=\s*["'])\./([^"'?#]+)(\?[^"']*)?(["'])`)
var reNonSlugChars = regexp.MustCompile(`[^a-z0-9_-]+`)

type appAssetTokenPayload struct {
	OrgID   string `json:"o"`
	Slug    string `json:"s"`
	Version string `json:"v"`
	Exp     int64  `json:"e"`
}

type appAssetTokenSigner struct {
	key []byte
}

func newAppAssetTokenSigner() *appAssetTokenSigner {
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	return &appAssetTokenSigner{key: key}
}

func (s *appAssetTokenSigner) issue(orgID, slug, version string) string {
	if s == nil || len(s.key) == 0 {
		return ""
	}
	payloadBytes, err := json.Marshal(appAssetTokenPayload{
		OrgID:   orgID,
		Slug:    slug,
		Version: version,
		Exp:     time.Now().UTC().Add(appAssetTokenTTL).Unix(),
	})
	if err != nil {
		return ""
	}
	mac := hmac.New(sha256.New, s.key)
	_, _ = mac.Write(payloadBytes)
	sig := mac.Sum(nil)
	return base64.RawURLEncoding.EncodeToString(payloadBytes) + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func (s *appAssetTokenSigner) verify(token, expectedSlug string) (orgID, version string, ok bool) {
	if s == nil || len(s.key) == 0 {
		return "", "", false
	}
	parts := strings.Split(strings.TrimSpace(token), ".")
	if len(parts) != 2 {
		return "", "", false
	}
	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return "", "", false
	}
	gotSig, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return "", "", false
	}
	mac := hmac.New(sha256.New, s.key)
	_, _ = mac.Write(payloadBytes)
	expectedSig := mac.Sum(nil)
	if !hmac.Equal(gotSig, expectedSig) {
		return "", "", false
	}
	var p appAssetTokenPayload
	if err := json.Unmarshal(payloadBytes, &p); err != nil {
		return "", "", false
	}
	if p.Slug != expectedSlug || p.Exp <= time.Now().UTC().Unix() {
		return "", "", false
	}
	return p.OrgID, p.Version, true
}

func isAppHTMLAssetPath(relPath string) bool {
	trimmed := strings.Trim(strings.TrimSpace(relPath), "/")
	if trimmed == "" {
		return true
	}
	ext := strings.ToLower(path.Ext(trimmed))
	return ext == ".html" || ext == ".htm"
}

func injectAssetTokenIntoHTML(content []byte, token string) []byte {
	if token == "" || len(content) == 0 {
		return content
	}
	rewritten := reLocalHTMLAssetAttr.ReplaceAllStringFunc(string(content), func(match string) string {
		if strings.Contains(match, appAssetTokenQueryParam+"=") {
			return match
		}
		sub := reLocalHTMLAssetAttr.FindStringSubmatch(match)
		if len(sub) != 5 {
			return match
		}
		prefix, rel, query, quote := sub[1], sub[2], sub[3], sub[4]
		if query == "" {
			return prefix + "./" + rel + "?" + appAssetTokenQueryParam + "=" + token + quote
		}
		return prefix + "./" + rel + query + "&" + appAssetTokenQueryParam + "=" + token + quote
	})
	return []byte(rewritten)
}

func normalizeL1ComposerManifestToToneBlocks(slug, name string, manifest map[string]any, rawBlocks any) map[string]any {
	blocksSlice, ok := rawBlocks.([]any)
	if !ok || len(blocksSlice) == 0 {
		return nil
	}
	title := name
	if t, ok := manifest["title"].(string); ok && strings.TrimSpace(t) != "" {
		title = strings.TrimSpace(t)
	}
	if title == "" {
		title = slug
	}
	normBlocks := make([]map[string]any, 0, len(blocksSlice))
	for i, item := range blocksSlice {
		bm, ok := item.(map[string]any)
		if !ok {
			continue
		}
		bType, _ := bm["type"].(string)
		if strings.TrimSpace(bType) == "" {
			continue
		}
		bID, _ := bm["id"].(string)
		if strings.TrimSpace(bID) == "" {
			bID = fmt.Sprintf("blk_%d", i+1)
		}
		node := map[string]any{
			"id":   bID,
			"type": bType,
		}
		if bt, ok := bm["title"].(string); ok && strings.TrimSpace(bt) != "" {
			node["title"] = strings.TrimSpace(bt)
		}
		props := map[string]any{}
		for k, v := range bm {
			switch k {
			case "id", "type", "title", "binding", "chart", "action", "children", "props":
				if k != "id" && k != "type" && k != "title" {
					node[k] = v
				}
			default:
				props[k] = v
			}
		}
		if len(props) > 0 {
			if existingProps, ok := node["props"].(map[string]any); ok {
				for pk, pv := range props {
					existingProps[pk] = pv
				}
			} else {
				node["props"] = props
			}
		}
		// L1BlockComposer static blocks (MetricStrip, DataGridBlock, etc.) may omit a live table binding;
		// synthesize a valid placeholder fld_* binding so canonical tone.blocks/v1 validation succeeds.
		if _, hasBinding := node["binding"]; !hasBinding {
			switch devstudio.ToneBlockType(bType) {
			case devstudio.BlockMetricStrip,
				devstudio.BlockChartBlock,
				devstudio.BlockDataGridBlock,
				devstudio.BlockFilterBarBlock,
				devstudio.BlockFormBlock:
				node["binding"] = map[string]any{
					"table_id":   slug,
					"field_keys": []string{fmt.Sprintf("fld_static_%d", i+1)},
				}
			case devstudio.BlockKanbanBlock:
				node["binding"] = map[string]any{
					"table_id":          slug,
					"group_by_field_key": fmt.Sprintf("fld_stage_%d", i+1),
				}
			}
		}
		normBlocks = append(normBlocks, node)
	}
	if len(normBlocks) == 0 {
		return nil
	}
	return map[string]any{
		"schema_version": devstudio.ToneBlocksSchemaVersionV1,
		"id":             slug,
		"title":          title,
		"blocks":         normBlocks,
	}
}

func sanitizeSQPKGAppSlug(blockID, pkgSlug string, idx int) string {
	raw := strings.ToLower(strings.TrimSpace(blockID))
	if raw == "" {
		raw = fmt.Sprintf("%s-app-%d", strings.ToLower(strings.TrimSpace(pkgSlug)), idx)
	}
	clean := strings.Trim(reNonSlugChars.ReplaceAllString(raw, "-"), "-_")
	if clean == "" || (clean[0] < 'a' || clean[0] > 'z') {
		clean = fmt.Sprintf("app-%d-%s", idx, clean)
		clean = strings.TrimRight(clean, "-_")
	}
	if len(clean) > 48 {
		clean = strings.TrimRight(clean[:48], "-_")
	}
	return clean
}

func requireOrgApp(ctx context.Context, deps Dependencies, idOrSlug string) (*devstudio.App, error) {
	orgID := ""
	if deps.Auth != nil {
		orgID = currentOrgID(ctx)
	}
	app, err := deps.DevStudio.GetApp(ctx, orgID, idOrSlug)
	if err != nil {
		return nil, mapErr(err)
	}
	return app, nil
}

func handleAppSandboxAsset(deps Dependencies, tokens *appAssetTokenSigner) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.DevStudio == nil {
			writeJSONStatusError(w, http.StatusServiceUnavailable, "dev-studio module unavailable")
			return
		}
		slug := strings.TrimSpace(chi.URLParam(r, "slug"))
		relPath := chi.URLParam(r, "*")

		var (
			orgID           string
			userAuthed      bool
			expectedVersion string
		)
		if deps.Auth != nil {
			if p, ok := auth.PrincipalFromContext(r.Context()); ok {
				orgID = p.Org.ID
				userAuthed = true
			} else if tok := strings.TrimSpace(r.URL.Query().Get(appAssetTokenQueryParam)); tok != "" && !isAppHTMLAssetPath(relPath) {
				tokOrg, tokVer, valid := tokens.verify(tok, slug)
				if !valid {
					writeJSONStatusError(w, http.StatusUnauthorized, "authentication required")
					return
				}
				orgID = tokOrg
				expectedVersion = tokVer
			} else {
				writeJSONStatusError(w, http.StatusUnauthorized, "authentication required")
				return
			}
		}

		// Detect raw path traversal segments (including encoded %2e%2e) before chi normalizes.
		escaped := strings.ToLower(r.URL.EscapedPath())
		if strings.Contains(escaped, "%2e%2e") || strings.Contains(escaped, "..") || strings.Contains(escaped, "%5c") {
			writeRawErr(w, fmt.Errorf("%w: path traversal forbidden", devstudio.ErrInvalidInput))
			return
		}

		content, contentType, headers, err := deps.DevStudio.ResolveAppAssetForOrg(r.Context(), orgID, slug, relPath)
		if err != nil {
			writeRawErr(w, err)
			return
		}
		activeVersion := headers["X-FDBase-App-Version"]
		if expectedVersion != "" && activeVersion != expectedVersion {
			writeJSONStatusError(w, http.StatusUnauthorized, "asset token version mismatch")
			return
		}

		isHTML := strings.HasPrefix(strings.ToLower(contentType), "text/html")
		if deps.Auth != nil && userAuthed && isHTML && tokens != nil {
			if tok := tokens.issue(orgID, slug, activeVersion); tok != "" {
				content = injectAssetTokenIntoHTML(content, tok)
			}
		}

		for k, v := range headers {
			w.Header().Set(k, v)
		}
		if !isHTML {
			// Required for <script type="module"> subresources loaded from opaque-origin sandboxed iframes (Origin: null).
			// Never sets Access-Control-Allow-Credentials so host cookies are never exposed cross-origin.
			w.Header().Set("Access-Control-Allow-Origin", "*")
			w.Header().Add("Vary", "Origin")
		}
		if contentType != "" {
			w.Header().Set("Content-Type", contentType)
		}
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(content)
	}
}

func handleAppLogs(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.DevStudio == nil {
			writeJSONStatusError(w, http.StatusServiceUnavailable, "dev-studio module unavailable")
			return
		}
		appID := strings.TrimSpace(chi.URLParam(r, "id"))
		if deps.Auth != nil {
			owned, err := deps.DevStudio.GetApp(r.Context(), currentOrgID(r.Context()), appID)
			if err != nil {
				writeRawErr(w, err)
				return
			}
			appID = owned.ID
		}
		limit := 0
		if rawLimit := strings.TrimSpace(r.URL.Query().Get("limit")); rawLimit != "" {
			if n, err := strconv.Atoi(rawLimit); err == nil && n > 0 {
				limit = n
			}
		}

		streamFlag := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("stream")))
		wantStream := streamFlag == "1" || streamFlag == "true" ||
			strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/event-stream")

		if !wantStream {
			entries, err := deps.DevStudio.GetAppLogs(r.Context(), appID, limit)
			if err != nil {
				writeRawErr(w, err)
				return
			}
			if entries == nil {
				entries = []devstudio.DeployLogEntry{}
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{"items": entries})
			return
		}

		// Subscribe first so no live entries are missed while reading history.
		ch, cancel, err := deps.DevStudio.SubscribeAppLogs(r.Context(), appID)
		if err != nil {
			writeRawErr(w, err)
			return
		}
		defer cancel()

		history, err := deps.DevStudio.GetAppLogs(r.Context(), appID, limit)
		if err != nil {
			writeRawErr(w, err)
			return
		}

		var afterSeq int64
		if rawLast := strings.TrimSpace(r.Header.Get("Last-Event-ID")); rawLast != "" {
			afterSeq, _ = strconv.ParseInt(rawLast, 10, 64)
		} else if rawAfter := strings.TrimSpace(r.URL.Query().Get("after_seq")); rawAfter != "" {
			afterSeq, _ = strconv.ParseInt(rawAfter, 10, 64)
		}

		flusher, ok := w.(http.Flusher)
		if !ok {
			writeJSONStatusError(w, http.StatusInternalServerError, "streaming unsupported")
			return
		}

		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Connection", "keep-alive")
		w.Header().Set("X-Accel-Buffering", "no")
		_, _ = fmt.Fprint(w, ": connected\n\n")
		flusher.Flush()

		var lastSent int64 = afterSeq
		writeEntry := func(entry devstudio.DeployLogEntry) error {
			if entry.Seq <= lastSent {
				return nil
			}
			payload, _ := json.Marshal(entry)
			if _, wErr := fmt.Fprintf(w, "id: %d\nevent: log\ndata: %s\n\n", entry.Seq, payload); wErr != nil {
				return wErr
			}
			lastSent = entry.Seq
			flusher.Flush()
			return nil
		}

		for _, entry := range history {
			if wErr := writeEntry(entry); wErr != nil {
				return
			}
		}

		heartbeat := time.NewTicker(15 * time.Second)
		defer heartbeat.Stop()

		for {
			select {
			case <-r.Context().Done():
				return
			case <-heartbeat.C:
				if _, wErr := fmt.Fprint(w, ": ping\n\n"); wErr != nil {
					return
				}
				flusher.Flush()
			case entry, open := <-ch:
				if !open {
					return
				}
				if wErr := writeEntry(entry); wErr != nil {
					return
				}
			}
		}
	}
}
