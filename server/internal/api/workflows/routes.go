package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	modworkflows "github.com/fdbase/fdbase/server/internal/modules/workflows"
	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	platformwebhooks "github.com/fdbase/fdbase/server/internal/platform/webhooks"
	"github.com/fdbase/fdbase/server/internal/storage"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, modworkflows.ErrNotFound), errors.Is(err, modworkflows.ErrNodeNotFound):
			return http.StatusNotFound, "NOT_FOUND"
		case errors.Is(err, modworkflows.ErrRunNotWaiting):
			return http.StatusConflict, "WORKFLOW_RUN_NOT_WAITING"
		case errors.Is(err, modworkflows.ErrWorkflowDisabled):
			return http.StatusConflict, "WORKFLOW_DISABLED"
		case errors.Is(err, modworkflows.ErrMaxDepthExceeded):
			return http.StatusBadRequest, "WORKFLOW_MAX_DEPTH_EXCEEDED"
		case errors.Is(err, modworkflows.ErrInvalidCron):
			return http.StatusBadRequest, "WORKFLOW_INVALID_CRON"
		case errors.Is(err, modworkflows.ErrGraphCycle):
			return http.StatusBadRequest, "WORKFLOW_GRAPH_CYCLE"
		case errors.Is(err, modworkflows.ErrInvalidGraph):
			return http.StatusBadRequest, "WORKFLOW_INVALID_GRAPH"
		case errors.Is(err, modworkflows.ErrCredentialDomainDenied):
			return http.StatusForbidden, "CREDENTIAL_DOMAIN_DENIED"
		case errors.Is(err, modworkflows.ErrSandboxTimeout):
			return http.StatusRequestTimeout, "WORKFLOW_SANDBOX_TIMEOUT"
		case errors.Is(err, modworkflows.ErrSandboxOOM):
			return http.StatusBadRequest, "WORKFLOW_SANDBOX_OOM"
		case errors.Is(err, modworkflows.ErrVaultRequired):
			return http.StatusServiceUnavailable, "VAULT_REQUIRED"
		case errors.Is(err, modworkflows.ErrInvalidInput):
			return http.StatusBadRequest, "INVALID_INPUT"
		default:
			return 0, ""
		}
	})
}

// WebhookDeliveryRecorder decouples the workflows HTTP adapter from concrete devstudio.Service
// while preserving compatibility with DevStudio's Vault() and platform Webhooks() accessors.
type WebhookDeliveryRecorder interface {
	Vault() *platformcrypto.Vault
	Webhooks() *platformwebhooks.Service
}

// Handler exposes Workflows & Multi-Country Holidays HTTP endpoints.
type Handler struct {
	Auth         *auth.Service
	Store        storage.Store
	Workflows    *modworkflows.Service
	DevStudio    WebhookDeliveryRecorder
	NodeCatalog  NodeCatalogProvider
	MCPPublisher WorkflowMCPPublisherSync

	mu sync.RWMutex
}

// SetDevStudio safely attaches or detaches the optional webhook delivery recorder across Cordis lifecycles.
func (h *Handler) SetDevStudio(ds WebhookDeliveryRecorder) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.DevStudio = ds
	h.mu.Unlock()
}

func (h *Handler) devStudio() WebhookDeliveryRecorder {
	if h == nil {
		return nil
	}
	h.mu.RLock()
	ds := h.DevStudio
	h.mu.RUnlock()
	return ds
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(chi.Router, httpx.StreamingMounter) {}

type SpaceSlugPathInput struct {
	Slug string `path:"slug"`
}

type ListWorkflowsOutput struct {
	Body struct {
		Items []modworkflows.Workflow `json:"items"`
	}
}

type CreateWorkflowBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		Name                  string                            `json:"name" minLength:"1"`
		Description           string                            `json:"description,omitempty"`
		RunAsServicePrincipal *bool                             `json:"run_as_service_principal,omitempty"`
		TriggerType           string                            `json:"trigger_type,omitempty" default:"manual"`
		TriggerConfig         json.RawMessage                   `json:"trigger_config,omitempty"`
		Steps                 []modworkflows.WorkflowStep       `json:"steps,omitempty"`
		SchemaVersion         int                               `json:"schema_version,omitempty"`
		Graph                 *modworkflows.WorkflowGraph       `json:"graph,omitempty"`
		PublishedAsTool       *bool                             `json:"published_as_tool,omitempty"`
		ToolSchema            json.RawMessage                   `json:"tool_schema,omitempty"`
		Enabled               *bool                             `json:"enabled,omitempty"`
		Schedule              *modworkflows.UpsertScheduleInput `json:"schedule,omitempty"`
	}
}

type WorkflowOutput struct {
	Body modworkflows.Workflow
}

type ToggleWorkflowInput struct {
	ID   string `path:"id"`
	Body struct {
		Enabled bool `json:"enabled"`
	}
}

type TriggerWorkflowInput struct {
	ID   string `path:"id"`
	Body struct {
		Depth               int             `json:"depth,omitempty"`
		DedupeKey           string          `json:"dedupe_key,omitempty"`
		DedupeWindowSeconds int             `json:"dedupe_window_seconds,omitempty"`
		TriggerEvent        json.RawMessage `json:"trigger_event,omitempty"`
		Force               bool            `json:"force,omitempty"`
		DryRun              bool            `json:"dry_run,omitempty"`
	}
}

type ListWorkflowTemplatesOutput struct {
	Body struct {
		Items []modworkflows.WorkflowTemplate `json:"items"`
	}
}

type ListWorkflowEventCatalogOutput struct {
	Body struct {
		Items []modworkflows.WorkflowEventCatalogItem `json:"items"`
	}
}

type DryRunWorkflowBodyInput struct {
	ID   string `path:"id"`
	Body modworkflows.DryRunInput
}

type DryRunSpaceDraftBodyInput struct {
	Slug string `path:"slug"`
	Body modworkflows.DryRunDraftInput
}

type RetryWorkflowRunBodyInput struct {
	RunID string `path:"run_id"`
	Body  modworkflows.RetryRunInput
}

type RotateWorkflowWebhookOutput struct {
	Body modworkflows.RotateWebhookResult
}

type IngestWorkflowWebhookInput struct {
	Token           string `path:"token"`
	TimestampHeader string `header:"X-FDBase-Timestamp"`
	SignatureHeader string `header:"X-FDBase-Signature"`
	DeliveryID      string `header:"X-FDBase-Delivery-Id"`
	RawBody         []byte
}

type IngestWorkflowWebhookOutput struct {
	Body struct {
		Accepted   bool                              `json:"accepted"`
		WorkflowID string                            `json:"workflow_id"`
		RunID      string                            `json:"run_id"`
		Status     string                            `json:"status"`
		Run        modworkflows.WorkflowRunWithNodes `json:"run"`
	}
}

type WorkflowRunOutput struct {
	Body modworkflows.WorkflowRunWithNodes
}

type ListWorkflowRunsInput struct {
	ID    string `path:"id"`
	Limit int    `query:"limit" default:"50"`
}

type ListWorkflowRunsOutput struct {
	Body struct {
		Items []modworkflows.WorkflowRun `json:"items"`
	}
}

type UpdateWorkflowBodyInput struct {
	ID   string `path:"id"`
	Body modworkflows.UpdateWorkflowInput
}

type WorkflowRunIDPathInput struct {
	RunID string `path:"run_id"`
}

type WorkflowRunWithNodesOutput struct {
	Body modworkflows.WorkflowRunWithNodes
}

type CheckHolidayInput struct {
	Country     string `query:"country"`
	CountryCode string `query:"country_code"`
	Date        string `query:"date"`
}

type CheckHolidayOutput struct {
	Body struct {
		Country     string `json:"country"`
		CountryCode string `json:"country_code"`
		Date        string `json:"date"`
		OrgID       string `json:"org_id,omitempty"`
		IsWorkday   bool   `json:"is_workday"`
		IsOffDay    bool   `json:"is_off_day"`
		Name        string `json:"name"`
		HolidayName string `json:"holiday_name,omitempty"`
		Source      string `json:"source"`
		OrgOverride bool   `json:"org_override"`
	}
}

type ImportHolidaysInput struct {
	Body struct {
		CountryCode string                      `json:"country_code,omitempty"`
		Country     string                      `json:"country,omitempty"`
		Entries     []modworkflows.HolidayEntry `json:"entries,omitempty"`
		ICS         string                      `json:"ics,omitempty"`
	}
}

type ImportHolidaysOutput struct {
	Body struct {
		CountryCode string `json:"country_code"`
		Imported    int    `json:"imported"`
	}
}

type PreviewScheduleBodyInput struct {
	Body modworkflows.SchedulePreviewInput
}

type PreviewScheduleOutput struct {
	Body modworkflows.SchedulePreviewResult
}

func normalizeWorkflowTriggerType(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case modworkflows.TriggerManual, modworkflows.TriggerSchedule, modworkflows.TriggerEvent, modworkflows.TriggerWebhook:
		return strings.ToLower(strings.TrimSpace(raw))
	case "table_change", "file_ingested":
		return modworkflows.TriggerEvent
	default:
		return modworkflows.TriggerManual
	}
}

func (h *Handler) RegisterHuma(api huma.API) {
	if ds := h.devStudio(); h.Workflows != nil && ds != nil && ds.Vault() != nil {
		h.Workflows.SetVault(ds.Vault())
	}

	huma.Register(api, huma.Operation{
		OperationID: "list-workflow-templates",
		Method:      http.MethodGet,
		Path:        "/api/v1/workflows/templates",
		Summary:     "List curated enterprise workflow templates with sample trigger payloads",
		Tags:        []string{"Workflows"},
	}, func(_ context.Context, _ *struct{}) (*ListWorkflowTemplatesOutput, error) {
		out := &ListWorkflowTemplatesOutput{}
		out.Body.Items = modworkflows.ListBuiltinTemplates()
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-workflow-event-catalog",
		Method:      http.MethodGet,
		Path:        "/api/v1/workflows/events/catalog",
		Summary:     "List subscribable domain events, filter keys, and payload field schemas for workflow triggers",
		Tags:        []string{"Workflows"},
	}, func(_ context.Context, _ *struct{}) (*ListWorkflowEventCatalogOutput, error) {
		out := &ListWorkflowEventCatalogOutput{}
		out.Body.Items = modworkflows.ListEventCatalog()
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-space-workflows",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/workflows",
		Summary:     "List space-scoped automation workflows (mod-workflows)",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*ListWorkflowsOutput, error) {
		if h.Workflows == nil {
			out := &ListWorkflowsOutput{}
			out.Body.Items = []modworkflows.Workflow{}
			return out, nil
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := h.Workflows.ListWorkflows(ctx, modworkflows.ListWorkflowsFilter{
			OrgID:   httpx.CurrentOrgID(ctx),
			SpaceID: sp.ID,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []modworkflows.Workflow{}
		}
		out := &ListWorkflowsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space-workflow",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/workflows",
		Summary:       "Create a space service principal workflow with optional multi-country schedule",
		Tags:          []string{"Workflows"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateWorkflowBodyInput) (*WorkflowOutput, error) {
		if h.Workflows == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		wf, err := h.Workflows.CreateWorkflow(ctx, modworkflows.CreateWorkflowInput{
			OrgID:                 httpx.CurrentOrgID(ctx),
			SpaceID:               sp.ID,
			SpaceSlug:             sp.Slug,
			Name:                  in.Body.Name,
			Description:           in.Body.Description,
			RunAsServicePrincipal: in.Body.RunAsServicePrincipal,
			TriggerType:           normalizeWorkflowTriggerType(in.Body.TriggerType),
			TriggerConfig:         in.Body.TriggerConfig,
			Steps:                 in.Body.Steps,
			SchemaVersion:         in.Body.SchemaVersion,
			Graph:                 in.Body.Graph,
			PublishedAsTool:       in.Body.PublishedAsTool,
			ToolSchema:            in.Body.ToolSchema,
			Enabled:               in.Body.Enabled,
			Schedule:              in.Body.Schedule,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if wf.TriggerType == modworkflows.TriggerWebhook && wf.WebhookToken == "" {
			if rot, rErr := h.Workflows.RotateWebhook(ctx, wf.ID); rErr == nil {
				wf.WebhookToken = rot.WebhookToken
				wf.HasWebhookSecret = true
			}
		}
		h.syncWorkflowMCP(ctx, wf)
		return &WorkflowOutput{Body: wf}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "toggle-workflow",
		Method:      http.MethodPatch,
		Path:        "/api/v1/workflows/{id}/toggle",
		Summary:     "Enable or disable a workflow",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *ToggleWorkflowInput) (*WorkflowOutput, error) {
		if h.Workflows == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		existing, err := h.Workflows.GetWorkflow(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Auth != nil && existing.OrgID != "" && existing.OrgID != httpx.CurrentOrgID(ctx) {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "workflow not found")
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		wf, err := h.Workflows.ToggleWorkflow(ctx, in.ID, in.Body.Enabled)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if wf.TriggerType == modworkflows.TriggerWebhook && wf.WebhookToken == "" {
			if rot, rErr := h.Workflows.RotateWebhook(ctx, wf.ID); rErr == nil {
				wf.WebhookToken = rot.WebhookToken
				wf.HasWebhookSecret = true
			}
		}
		h.syncWorkflowMCP(ctx, wf)
		return &WorkflowOutput{Body: wf}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "trigger-workflow",
		Method:      http.MethodPost,
		Path:        "/api/v1/workflows/{id}/trigger",
		Summary:     "Trigger a workflow run with anti-storm guardrails and 0-RAM approval_gate support",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *TriggerWorkflowInput) (*WorkflowRunOutput, error) {
		if h.Workflows == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		existing, err := h.Workflows.GetWorkflow(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Auth != nil && existing.OrgID != "" && existing.OrgID != httpx.CurrentOrgID(ctx) {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "workflow not found")
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		run, err := h.Workflows.TriggerRun(ctx, in.ID, modworkflows.TriggerRunInput{
			Depth:        in.Body.Depth,
			DedupeKey:    in.Body.DedupeKey,
			DedupeWindow: time.Duration(in.Body.DedupeWindowSeconds) * time.Second,
			TriggerEvent: in.Body.TriggerEvent,
			Force:        in.Body.Force,
			DryRun:       in.Body.DryRun,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if run.Nodes == nil {
			run.Nodes = []modworkflows.WorkflowNodeRun{}
		}
		return &WorkflowRunOutput{Body: run}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-workflow-runs",
		Method:      http.MethodGet,
		Path:        "/api/v1/workflows/{id}/runs",
		Summary:     "List execution runs of a workflow",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *ListWorkflowRunsInput) (*ListWorkflowRunsOutput, error) {
		if h.Workflows == nil {
			out := &ListWorkflowRunsOutput{}
			out.Body.Items = []modworkflows.WorkflowRun{}
			return out, nil
		}
		existing, err := h.Workflows.GetWorkflow(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Auth != nil && existing.OrgID != "" && existing.OrgID != httpx.CurrentOrgID(ctx) {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "workflow not found")
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := h.Workflows.ListRuns(ctx, in.ID, in.Limit)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []modworkflows.WorkflowRun{}
		}
		out := &ListWorkflowRunsOutput{}
		out.Body.Items = items
		return out, nil
	})

	updateWorkflowHandler := func(ctx context.Context, in *UpdateWorkflowBodyInput) (*WorkflowOutput, error) {
		if h.Workflows == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		existing, err := h.Workflows.GetWorkflow(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Auth != nil && existing.OrgID != "" && existing.OrgID != httpx.CurrentOrgID(ctx) {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "workflow not found")
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		if in.Body.TriggerType != nil {
			norm := normalizeWorkflowTriggerType(*in.Body.TriggerType)
			in.Body.TriggerType = &norm
		}
		updated, err := h.Workflows.UpdateWorkflow(ctx, in.ID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		h.syncWorkflowMCP(ctx, updated)
		return &WorkflowOutput{Body: updated}, nil
	}

	huma.Register(api, huma.Operation{
		OperationID: "put-workflow",
		Method:      http.MethodPut,
		Path:        "/api/v1/workflows/{id}",
		Summary:     "Update a workflow definition, steps, trigger, or schedule",
		Tags:        []string{"Workflows"},
	}, updateWorkflowHandler)

	huma.Register(api, huma.Operation{
		OperationID: "patch-workflow",
		Method:      http.MethodPatch,
		Path:        "/api/v1/workflows/{id}",
		Summary:     "Partially update a workflow definition, steps, trigger, or schedule",
		Tags:        []string{"Workflows"},
	}, updateWorkflowHandler)

	huma.Register(api, huma.Operation{
		OperationID: "delete-workflow",
		Method:      http.MethodDelete,
		Path:        "/api/v1/workflows/{id}",
		Summary:     "Delete a workflow and its schedules",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.Workflows == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		existing, err := h.Workflows.GetWorkflow(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Auth != nil && existing.OrgID != "" && existing.OrgID != httpx.CurrentOrgID(ctx) {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "workflow not found")
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := h.Workflows.DeleteWorkflow(ctx, in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		h.unregisterWorkflowMCP(in.ID)
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-workflow-run",
		Method:      http.MethodGet,
		Path:        "/api/v1/workflow-runs/{run_id}",
		Summary:     "Get a workflow run with full node-level execution trace",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *WorkflowRunIDPathInput) (*WorkflowRunWithNodesOutput, error) {
		if h.Workflows == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		run, err := h.Workflows.GetRunWithNodesForOrg(ctx, httpx.CurrentOrgID(ctx), in.RunID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if run.SpaceID != "" {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, run.SpaceID, auth.PermRead); err != nil {
				return nil, err
			}
		}
		return &WorkflowRunWithNodesOutput{Body: run}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "check-holiday",
		Method:      http.MethodGet,
		Path:        "/api/v1/holidays/check",
		Summary:     "Check whether a date is a workday or holiday under org-overridable multi-country calendars",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *CheckHolidayInput) (*CheckHolidayOutput, error) {
		if h.Workflows == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		cc := strings.TrimSpace(in.Country)
		if cc == "" {
			cc = strings.TrimSpace(in.CountryCode)
		}
		if cc == "" {
			cc = "CN"
		}
		dateStr := strings.TrimSpace(in.Date)
		if dateStr == "" {
			dateStr = time.Now().UTC().Format("2006-01-02")
		}
		parsedDate, err := time.Parse("2006-01-02", dateStr)
		if err != nil {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "date must be formatted as YYYY-MM-DD")
		}
		res, err := h.Workflows.CheckHoliday(ctx, httpx.CurrentOrgID(ctx), cc, parsedDate)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &CheckHolidayOutput{}
		out.Body.Country = res.CountryCode
		out.Body.CountryCode = res.CountryCode
		out.Body.Date = res.Date
		out.Body.OrgID = res.OrgID
		out.Body.IsWorkday = res.IsWorkday
		out.Body.IsOffDay = res.IsOffDay
		out.Body.Name = res.HolidayName
		out.Body.HolidayName = res.HolidayName
		out.Body.Source = res.Source
		out.Body.OrgOverride = res.OrgOverride
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "import-holidays",
		Method:      http.MethodPost,
		Path:        "/api/v1/holidays/import",
		Summary:     "Import organization-level holiday entries or ICS calendar overrides",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *ImportHolidaysInput) (*ImportHolidaysOutput, error) {
		if h.Workflows == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		cc := strings.TrimSpace(in.Body.CountryCode)
		if cc == "" {
			cc = strings.TrimSpace(in.Body.Country)
		}
		if cc == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "country_code is required")
		}
		var imported int
		var err error
		if strings.TrimSpace(in.Body.ICS) != "" {
			imported, err = h.Workflows.ImportICS(ctx, httpx.CurrentOrgID(ctx), cc, in.Body.ICS)
		} else {
			imported, err = h.Workflows.ImportHolidays(ctx, httpx.CurrentOrgID(ctx), cc, in.Body.Entries)
		}
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ImportHolidaysOutput{}
		out.Body.CountryCode = strings.ToUpper(cc)
		out.Body.Imported = imported
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "preview-workflow-schedule",
		Method:      http.MethodPost,
		Path:        "/api/v1/workflows/schedule/preview",
		Summary:     "Preview upcoming cron schedule execution timestamps with timezone and multi-country holiday awareness",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *PreviewScheduleBodyInput) (*PreviewScheduleOutput, error) {
		if h.Workflows == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		res, err := h.Workflows.PreviewSchedule(ctx, httpx.CurrentOrgID(ctx), in.Body)
		if err != nil {
			return &PreviewScheduleOutput{
				Body: modworkflows.SchedulePreviewResult{
					Valid:           false,
					CronExpr:        strings.TrimSpace(in.Body.CronExpr),
					Timezone:        strings.TrimSpace(in.Body.Timezone),
					HolidayCountry:  strings.TrimSpace(in.Body.HolidayCountry),
					WorkdaysOnly:    in.Body.WorkdaysOnly,
					NextRuns:        []string{},
					Occurrences:     []modworkflows.SchedulePreviewSlot{},
					SkippedHolidays: []modworkflows.HolidayCheckResult{},
					Error:           err.Error(),
				},
			}, nil
		}
		if res.NextRuns == nil {
			res.NextRuns = []string{}
		}
		if res.Occurrences == nil {
			res.Occurrences = []modworkflows.SchedulePreviewSlot{}
		}
		if res.SkippedHolidays == nil {
			res.SkippedHolidays = []modworkflows.HolidayCheckResult{}
		}
		return &PreviewScheduleOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "dry-run-workflow",
		Method:      http.MethodPost,
		Path:        "/api/v1/workflows/{id}/dry-run",
		Summary:     "Simulate a saved workflow without executing side effects and record an auditable dry-run trace",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *DryRunWorkflowBodyInput) (*WorkflowRunOutput, error) {
		if h.Workflows == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		existing, err := h.Workflows.GetWorkflow(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Auth != nil && existing.OrgID != "" && existing.OrgID != httpx.CurrentOrgID(ctx) {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "workflow not found")
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		run, err := h.Workflows.DryRunWorkflow(ctx, in.ID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if run.Nodes == nil {
			run.Nodes = []modworkflows.WorkflowNodeRun{}
		}
		return &WorkflowRunOutput{Body: run}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "dry-run-space-workflow-draft",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/workflows/dry-run",
		Summary:     "Simulate an unsaved workflow draft with mock trigger_event without mutating state or triggering side effects",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *DryRunSpaceDraftBodyInput) (*WorkflowRunOutput, error) {
		if h.Workflows == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		draft := in.Body
		draft.OrgID = httpx.CurrentOrgID(ctx)
		draft.SpaceID = sp.ID
		draft.SpaceSlug = sp.Slug
		run, err := h.Workflows.DryRunDraft(ctx, draft)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if run.Nodes == nil {
			run.Nodes = []modworkflows.WorkflowNodeRun{}
		}
		return &WorkflowRunOutput{Body: run}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "retry-workflow-run",
		Method:      http.MethodPost,
		Path:        "/api/v1/workflow-runs/{run_id}/retry",
		Summary:     "Resume a failed workflow run from its failed step reusing upstream context outputs",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *RetryWorkflowRunBodyInput) (*WorkflowRunOutput, error) {
		if h.Workflows == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		existingRun, err := h.Workflows.GetRunWithNodesForOrg(ctx, httpx.CurrentOrgID(ctx), in.RunID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if existingRun.SpaceID != "" {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, existingRun.SpaceID, auth.PermWrite); err != nil {
				return nil, err
			}
		}
		retried, err := h.Workflows.RetryRun(ctx, httpx.CurrentOrgID(ctx), in.RunID, in.Body)
		if err != nil {
			if errors.Is(err, modworkflows.ErrRunNotRetryable) {
				return nil, httpx.NewCodedError(http.StatusConflict, "CONFLICT", err.Error())
			}
			return nil, httpx.MapErr(err)
		}
		if retried.Nodes == nil {
			retried.Nodes = []modworkflows.WorkflowNodeRun{}
		}
		return &WorkflowRunOutput{Body: retried}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "rotate-workflow-webhook",
		Method:      http.MethodPost,
		Path:        "/api/v1/workflows/{id}/webhook/rotate",
		Summary:     "Generate or rotate a workflow inbound webhook URL token and HMAC-SHA256 signing secret",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*RotateWorkflowWebhookOutput, error) {
		if h.Workflows == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		existing, err := h.Workflows.GetWorkflow(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Auth != nil && existing.OrgID != "" && existing.OrgID != httpx.CurrentOrgID(ctx) {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "workflow not found")
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		res, err := h.Workflows.RotateWebhook(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &RotateWorkflowWebhookOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "ingest-workflow-webhook",
		Method:        http.MethodPost,
		Path:          "/api/v1/webhooks/workflows/{token}",
		Summary:       "Trigger a webhook-enabled workflow with HMAC-SHA256 signature and timestamp replay verification",
		Tags:          []string{"Workflows"},
		DefaultStatus: http.StatusAccepted,
	}, func(ctx context.Context, in *IngestWorkflowWebhookInput) (*IngestWorkflowWebhookOutput, error) {
		if h.Workflows == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		if len(in.RawBody) > 1<<20 {
			return nil, httpx.NewCodedError(http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "webhook payload exceeds 1 MiB limit")
		}
		start := time.Now()
		wf, run, err := h.Workflows.TriggerByWebhook(ctx, modworkflows.WebhookTriggerInput{
			Token:           in.Token,
			TimestampHeader: in.TimestampHeader,
			SignatureHeader: in.SignatureHeader,
			DeliveryID:      in.DeliveryID,
			RawBody:         in.RawBody,
		})
		durMS := int(time.Since(start).Milliseconds())

		if ds := h.devStudio(); ds != nil && ds.Webhooks() != nil && wf.OrgID != "" {
			status := "succeeded"
			respCode := http.StatusAccepted
			errText := ""
			if err != nil {
				status = "failed"
				errText = err.Error()
				switch {
				case errors.Is(err, modworkflows.ErrWebhookUnauthorized), errors.Is(err, modworkflows.ErrWebhookReplay):
					respCode = http.StatusUnauthorized
				case errors.Is(err, modworkflows.ErrWorkflowDisabled):
					respCode = http.StatusConflict
				default:
					respCode = http.StatusBadRequest
				}
			}
			_, _ = ds.Webhooks().RecordDelivery(ctx, platformwebhooks.RecordDeliveryInput{
				OrgID:      wf.OrgID,
				Direction:  "inbound",
				SourceKind: "workflow_trigger",
				SourceID:   wf.ID,
				EventType:  "workflow.webhook.triggered",
				TargetURL:  "/api/v1/webhooks/workflows/" + in.Token,
				RequestHeaders: map[string]string{
					"X-FDBase-Timestamp":   in.TimestampHeader,
					"X-FDBase-Delivery-Id": in.DeliveryID,
				},
				RequestBodyPreview: string(in.RawBody),
				ResponseStatus:     respCode,
				DurationMS:         durMS,
				Attempt:            1,
				Status:             status,
				Error:              errText,
			})
		}

		if err != nil {
			switch {
			case errors.Is(err, modworkflows.ErrWebhookUnauthorized), errors.Is(err, modworkflows.ErrWebhookReplay):
				return nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", err.Error())
			case errors.Is(err, modworkflows.ErrWorkflowDisabled):
				return nil, httpx.NewCodedError(http.StatusConflict, "CONFLICT", err.Error())
			default:
				return nil, httpx.MapErr(err)
			}
		}
		if run.Nodes == nil {
			run.Nodes = []modworkflows.WorkflowNodeRun{}
		}
		out := &IngestWorkflowWebhookOutput{}
		out.Body.Accepted = true
		out.Body.WorkflowID = wf.ID
		out.Body.RunID = run.ID
		out.Body.Status = run.Status
		out.Body.Run = run
		return out, nil
	})

	h.registerV2Routes(api)
}
