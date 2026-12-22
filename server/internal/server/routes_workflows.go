package server

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/channels"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"io"
	"net/http"
	"strings"
	"time"
)

// --- M4: Workflows & Multi-Country Holidays Schemas & Routes ---

type ListWorkflowsOutput struct {
	Body struct {
		Items []workflows.Workflow `json:"items"`
	}
}

type CreateWorkflowBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		Name                  string                         `json:"name" minLength:"1"`
		Description           string                         `json:"description,omitempty"`
		RunAsServicePrincipal *bool                          `json:"run_as_service_principal,omitempty"`
		TriggerType           string                         `json:"trigger_type,omitempty" default:"manual"`
		TriggerConfig         json.RawMessage                `json:"trigger_config,omitempty"`
		Steps                 []workflows.WorkflowStep       `json:"steps"`
		Enabled               *bool                          `json:"enabled,omitempty"`
		Schedule              *workflows.UpsertScheduleInput `json:"schedule,omitempty"`
	}
}

type WorkflowOutput struct {
	Body workflows.Workflow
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
		Items []workflows.WorkflowTemplate `json:"items"`
	}
}

type ListWorkflowEventCatalogOutput struct {
	Body struct {
		Items []workflows.WorkflowEventCatalogItem `json:"items"`
	}
}

type DryRunWorkflowBodyInput struct {
	ID   string `path:"id"`
	Body workflows.DryRunInput
}

type DryRunSpaceDraftBodyInput struct {
	Slug string `path:"slug"`
	Body workflows.DryRunDraftInput
}

type RetryWorkflowRunBodyInput struct {
	RunID string `path:"run_id"`
	Body  workflows.RetryRunInput
}

type RotateWorkflowWebhookOutput struct {
	Body workflows.RotateWebhookResult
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
		Accepted   bool                           `json:"accepted"`
		WorkflowID string                         `json:"workflow_id"`
		RunID      string                         `json:"run_id"`
		Status     string                         `json:"status"`
		Run        workflows.WorkflowRunWithNodes `json:"run"`
	}
}

type WorkflowRunOutput struct {
	Body workflows.WorkflowRunWithNodes
}

type ListWorkflowRunsInput struct {
	ID    string `path:"id"`
	Limit int    `query:"limit" default:"50"`
}

type ListWorkflowRunsOutput struct {
	Body struct {
		Items []workflows.WorkflowRun `json:"items"`
	}
}

type UpdateWorkflowBodyInput struct {
	ID   string `path:"id"`
	Body workflows.UpdateWorkflowInput
}

type WorkflowRunIDPathInput struct {
	RunID string `path:"run_id"`
}

type WorkflowRunWithNodesOutput struct {
	Body workflows.WorkflowRunWithNodes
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
		CountryCode string                   `json:"country_code,omitempty"`
		Country     string                   `json:"country,omitempty"`
		Entries     []workflows.HolidayEntry `json:"entries,omitempty"`
		ICS         string                   `json:"ics,omitempty"`
	}
}

type ImportHolidaysOutput struct {
	Body struct {
		CountryCode string `json:"country_code"`
		Imported    int    `json:"imported"`
	}
}

type PreviewScheduleBodyInput struct {
	Body workflows.SchedulePreviewInput
}

type PreviewScheduleOutput struct {
	Body workflows.SchedulePreviewResult
}

func normalizeWorkflowTriggerType(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case workflows.TriggerManual, workflows.TriggerSchedule, workflows.TriggerEvent, workflows.TriggerWebhook:
		return strings.ToLower(strings.TrimSpace(raw))
	case "table_change", "file_ingested":
		return workflows.TriggerEvent
	default:
		return workflows.TriggerManual
	}
}

func registerWorkflowRoutes(api huma.API, deps Dependencies) {
	if deps.Workflows != nil && deps.DevStudio != nil && deps.DevStudio.Vault() != nil {
		deps.Workflows.SetVault(deps.DevStudio.Vault())
	}

	huma.Register(api, huma.Operation{
		OperationID: "list-workflow-templates",
		Method:      http.MethodGet,
		Path:        "/api/v1/workflows/templates",
		Summary:     "List curated enterprise workflow templates with sample trigger payloads",
		Tags:        []string{"Workflows"},
	}, func(_ context.Context, _ *struct{}) (*ListWorkflowTemplatesOutput, error) {
		out := &ListWorkflowTemplatesOutput{}
		out.Body.Items = workflows.ListBuiltinTemplates()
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
		out.Body.Items = workflows.ListEventCatalog()
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-space-workflows",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/workflows",
		Summary:     "List space-scoped automation workflows (mod-workflows)",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*ListWorkflowsOutput, error) {
		if deps.Workflows == nil {
			out := &ListWorkflowsOutput{}
			out.Body.Items = []workflows.Workflow{}
			return out, nil
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := deps.Workflows.ListWorkflows(ctx, workflows.ListWorkflowsFilter{
			OrgID:   currentOrgID(ctx),
			SpaceID: sp.ID,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []workflows.Workflow{}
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
		if deps.Workflows == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "workflows module unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		wf, err := deps.Workflows.CreateWorkflow(ctx, workflows.CreateWorkflowInput{
			OrgID:                 currentOrgID(ctx),
			SpaceID:               sp.ID,
			SpaceSlug:             sp.Slug,
			Name:                  in.Body.Name,
			Description:           in.Body.Description,
			RunAsServicePrincipal: in.Body.RunAsServicePrincipal,
			TriggerType:           normalizeWorkflowTriggerType(in.Body.TriggerType),
			TriggerConfig:         in.Body.TriggerConfig,
			Steps:                 in.Body.Steps,
			Enabled:               in.Body.Enabled,
			Schedule:              in.Body.Schedule,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		if wf.TriggerType == workflows.TriggerWebhook && wf.WebhookToken == "" {
			if rot, rErr := deps.Workflows.RotateWebhook(ctx, wf.ID); rErr == nil {
				wf.WebhookToken = rot.WebhookToken
				wf.HasWebhookSecret = true
			}
		}
		return &WorkflowOutput{Body: wf}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "toggle-workflow",
		Method:      http.MethodPatch,
		Path:        "/api/v1/workflows/{id}/toggle",
		Summary:     "Enable or disable a workflow",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *ToggleWorkflowInput) (*WorkflowOutput, error) {
		if deps.Workflows == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "workflows module unavailable")
		}
		existing, err := deps.Workflows.GetWorkflow(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		wf, err := deps.Workflows.ToggleWorkflow(ctx, in.ID, in.Body.Enabled)
		if err != nil {
			return nil, mapErr(err)
		}
		if wf.TriggerType == workflows.TriggerWebhook && wf.WebhookToken == "" {
			if rot, rErr := deps.Workflows.RotateWebhook(ctx, wf.ID); rErr == nil {
				wf.WebhookToken = rot.WebhookToken
				wf.HasWebhookSecret = true
			}
		}
		return &WorkflowOutput{Body: wf}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "trigger-workflow",
		Method:      http.MethodPost,
		Path:        "/api/v1/workflows/{id}/trigger",
		Summary:     "Trigger a workflow run with anti-storm guardrails and 0-RAM approval_gate support",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *TriggerWorkflowInput) (*WorkflowRunOutput, error) {
		if deps.Workflows == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "workflows module unavailable")
		}
		existing, err := deps.Workflows.GetWorkflow(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		run, err := deps.Workflows.TriggerRun(ctx, in.ID, workflows.TriggerRunInput{
			Depth:        in.Body.Depth,
			DedupeKey:    in.Body.DedupeKey,
			DedupeWindow: time.Duration(in.Body.DedupeWindowSeconds) * time.Second,
			TriggerEvent: in.Body.TriggerEvent,
			Force:        in.Body.Force,
			DryRun:       in.Body.DryRun,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		if run.Nodes == nil {
			run.Nodes = []workflows.WorkflowNodeRun{}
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
		if deps.Workflows == nil {
			out := &ListWorkflowRunsOutput{}
			out.Body.Items = []workflows.WorkflowRun{}
			return out, nil
		}
		existing, err := deps.Workflows.GetWorkflow(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, existing.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := deps.Workflows.ListRuns(ctx, in.ID, in.Limit)
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []workflows.WorkflowRun{}
		}
		out := &ListWorkflowRunsOutput{}
		out.Body.Items = items
		return out, nil
	})

	updateWorkflowHandler := func(ctx context.Context, in *UpdateWorkflowBodyInput) (*WorkflowOutput, error) {
		if deps.Workflows == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "workflows module unavailable")
		}
		existing, err := deps.Workflows.GetWorkflow(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.Auth != nil && existing.OrgID != "" && existing.OrgID != currentOrgID(ctx) {
			return nil, huma.Error404NotFound("workflow not found")
		}
		if err := checkSpacePermission(ctx, deps, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		if in.Body.TriggerType != nil {
			norm := normalizeWorkflowTriggerType(*in.Body.TriggerType)
			in.Body.TriggerType = &norm
		}
		updated, err := deps.Workflows.UpdateWorkflow(ctx, in.ID, in.Body)
		if err != nil {
			return nil, mapErr(err)
		}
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
	}, func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.Workflows == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "workflows module unavailable")
		}
		existing, err := deps.Workflows.GetWorkflow(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.Auth != nil && existing.OrgID != "" && existing.OrgID != currentOrgID(ctx) {
			return nil, huma.Error404NotFound("workflow not found")
		}
		if err := checkSpacePermission(ctx, deps, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := deps.Workflows.DeleteWorkflow(ctx, in.ID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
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
		if deps.Workflows == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "workflows module unavailable")
		}
		run, err := deps.Workflows.GetRunWithNodesForOrg(ctx, currentOrgID(ctx), in.RunID)
		if err != nil {
			return nil, mapErr(err)
		}
		if run.SpaceID != "" {
			if err := checkSpacePermission(ctx, deps, run.SpaceID, auth.PermRead); err != nil {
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
		if deps.Workflows == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "workflows module unavailable")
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
			return nil, huma.Error400BadRequest("date must be formatted as YYYY-MM-DD")
		}
		res, err := deps.Workflows.CheckHoliday(ctx, currentOrgID(ctx), cc, parsedDate)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.Workflows == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "workflows module unavailable")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		cc := strings.TrimSpace(in.Body.CountryCode)
		if cc == "" {
			cc = strings.TrimSpace(in.Body.Country)
		}
		if cc == "" {
			return nil, huma.Error400BadRequest("country_code is required")
		}
		var imported int
		var err error
		if strings.TrimSpace(in.Body.ICS) != "" {
			imported, err = deps.Workflows.ImportICS(ctx, currentOrgID(ctx), cc, in.Body.ICS)
		} else {
			imported, err = deps.Workflows.ImportHolidays(ctx, currentOrgID(ctx), cc, in.Body.Entries)
		}
		if err != nil {
			return nil, mapErr(err)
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
		if deps.Workflows == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "workflows module unavailable")
		}
		res, err := deps.Workflows.PreviewSchedule(ctx, currentOrgID(ctx), in.Body)
		if err != nil {
			return &PreviewScheduleOutput{
				Body: workflows.SchedulePreviewResult{
					Valid:           false,
					CronExpr:        strings.TrimSpace(in.Body.CronExpr),
					Timezone:        strings.TrimSpace(in.Body.Timezone),
					HolidayCountry:  strings.TrimSpace(in.Body.HolidayCountry),
					WorkdaysOnly:    in.Body.WorkdaysOnly,
					NextRuns:        []string{},
					Occurrences:     []workflows.SchedulePreviewSlot{},
					SkippedHolidays: []workflows.HolidayCheckResult{},
					Error:           err.Error(),
				},
			}, nil
		}
		if res.NextRuns == nil {
			res.NextRuns = []string{}
		}
		if res.Occurrences == nil {
			res.Occurrences = []workflows.SchedulePreviewSlot{}
		}
		if res.SkippedHolidays == nil {
			res.SkippedHolidays = []workflows.HolidayCheckResult{}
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
		if deps.Workflows == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "workflows module unavailable")
		}
		existing, err := deps.Workflows.GetWorkflow(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		run, err := deps.Workflows.DryRunWorkflow(ctx, in.ID, in.Body)
		if err != nil {
			return nil, mapErr(err)
		}
		if run.Nodes == nil {
			run.Nodes = []workflows.WorkflowNodeRun{}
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
		if deps.Workflows == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "workflows module unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		draft := in.Body
		draft.OrgID = currentOrgID(ctx)
		draft.SpaceID = sp.ID
		draft.SpaceSlug = sp.Slug
		run, err := deps.Workflows.DryRunDraft(ctx, draft)
		if err != nil {
			return nil, mapErr(err)
		}
		if run.Nodes == nil {
			run.Nodes = []workflows.WorkflowNodeRun{}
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
		if deps.Workflows == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "workflows module unavailable")
		}
		existingRun, err := deps.Workflows.GetRunWithNodesForOrg(ctx, currentOrgID(ctx), in.RunID)
		if err != nil {
			return nil, mapErr(err)
		}
		if existingRun.SpaceID != "" {
			if err := checkSpacePermission(ctx, deps, existingRun.SpaceID, auth.PermWrite); err != nil {
				return nil, err
			}
		}
		retried, err := deps.Workflows.RetryRun(ctx, currentOrgID(ctx), in.RunID, in.Body)
		if err != nil {
			if errors.Is(err, workflows.ErrRunNotRetryable) {
				return nil, huma.Error409Conflict(err.Error())
			}
			return nil, mapErr(err)
		}
		if retried.Nodes == nil {
			retried.Nodes = []workflows.WorkflowNodeRun{}
		}
		return &WorkflowRunOutput{Body: retried}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "rotate-workflow-webhook",
		Method:      http.MethodPost,
		Path:        "/api/v1/workflows/{id}/webhook/rotate",
		Summary:     "Generate or rotate a workflow inbound webhook URL token and HMAC-SHA256 signing secret",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *IDPathInput) (*RotateWorkflowWebhookOutput, error) {
		if deps.Workflows == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "workflows module unavailable")
		}
		existing, err := deps.Workflows.GetWorkflow(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.Auth != nil && existing.OrgID != "" && existing.OrgID != currentOrgID(ctx) {
			return nil, huma.Error404NotFound("workflow not found")
		}
		if err := checkSpacePermission(ctx, deps, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		res, err := deps.Workflows.RotateWebhook(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.Workflows == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "workflows module unavailable")
		}
		if len(in.RawBody) > 1<<20 {
			return nil, huma.NewError(http.StatusRequestEntityTooLarge, "webhook payload exceeds 1 MiB limit")
		}
		start := time.Now()
		wf, run, err := deps.Workflows.TriggerByWebhook(ctx, workflows.WebhookTriggerInput{
			Token:           in.Token,
			TimestampHeader: in.TimestampHeader,
			SignatureHeader: in.SignatureHeader,
			DeliveryID:      in.DeliveryID,
			RawBody:         in.RawBody,
		})
		durMS := int(time.Since(start).Milliseconds())

		if deps.DevStudio != nil && wf.OrgID != "" {
			status := "succeeded"
			respCode := http.StatusAccepted
			errText := ""
			if err != nil {
				status = "failed"
				errText = err.Error()
				switch {
				case errors.Is(err, workflows.ErrWebhookUnauthorized), errors.Is(err, workflows.ErrWebhookReplay):
					respCode = http.StatusUnauthorized
				case errors.Is(err, workflows.ErrWorkflowDisabled):
					respCode = http.StatusConflict
				default:
					respCode = http.StatusBadRequest
				}
			}
			_, _ = deps.DevStudio.RecordWebhookDelivery(ctx, devstudio.RecordWebhookDeliveryInput{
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
			case errors.Is(err, workflows.ErrWebhookUnauthorized), errors.Is(err, workflows.ErrWebhookReplay):
				return nil, huma.Error401Unauthorized(err.Error())
			case errors.Is(err, workflows.ErrWorkflowDisabled):
				return nil, huma.Error409Conflict(err.Error())
			default:
				return nil, mapErr(err)
			}
		}
		if run.Nodes == nil {
			run.Nodes = []workflows.WorkflowNodeRun{}
		}
		out := &IngestWorkflowWebhookOutput{}
		out.Body.Accepted = true
		out.Body.WorkflowID = wf.ID
		out.Body.RunID = run.ID
		out.Body.Status = run.Status
		out.Body.Run = run
		return out, nil
	})
}

// --- M4: Channels & Plugin Protocol v1.0 Schemas & Routes ---

type ListChannelsOutput struct {
	Body struct {
		Items []channels.Channel `json:"items"`
	}
}

type CreateChannelBodyInput struct {
	Body struct {
		Kind              string          `json:"kind" minLength:"1"`
		Driver            string          `json:"driver" minLength:"1"`
		Transport         string          `json:"transport" minLength:"1"`
		Slug              string          `json:"slug" minLength:"1"`
		Name              string          `json:"name" minLength:"1"`
		PluginEndpointURL string          `json:"plugin_endpoint_url,omitempty"`
		ManifestJSON      json.RawMessage `json:"manifest_json,omitempty"`
		Credentials       map[string]any  `json:"credentials,omitempty"`
		WebhookSecret     string          `json:"webhook_secret,omitempty"`
		RiskLevel         string          `json:"risk_level,omitempty"`
		RiskAck           bool            `json:"risk_ack,omitempty"`
		Enabled           bool            `json:"enabled,omitempty"`
	}
}

type UpdateChannelBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Name              *string          `json:"name,omitempty"`
		PluginEndpointURL *string          `json:"plugin_endpoint_url,omitempty"`
		ManifestJSON      *json.RawMessage `json:"manifest_json,omitempty"`
		Credentials       map[string]any   `json:"credentials,omitempty"`
		ClearCredentials  bool             `json:"clear_credentials,omitempty"`
		WebhookSecret     *string          `json:"webhook_secret,omitempty"`
		RiskLevel         *string          `json:"risk_level,omitempty"`
		RiskAck           *bool            `json:"risk_ack,omitempty"`
		Enabled           *bool            `json:"enabled,omitempty"`
	}
}

type ChannelOutput struct {
	Body channels.Channel
}

type ChannelTestOutput struct {
	Body channels.ChannelTestResult
}

func registerChannelRoutes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "list-channels",
		Method:      http.MethodGet,
		Path:        "/api/v1/channels",
		Summary:     "List 3 builtin channels and v1.0 plugin channels with redacted credential masks",
		Tags:        []string{"Channels"},
	}, func(ctx context.Context, _ *struct{}) (*ListChannelsOutput, error) {
		if deps.Channels == nil {
			out := &ListChannelsOutput{}
			out.Body.Items = []channels.Channel{}
			return out, nil
		}
		items, err := deps.Channels.Store().List(ctx, currentOrgID(ctx))
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []channels.Channel{}
		}
		if hub := deps.Channels.Hub(); hub != nil {
			for i := range items {
				items[i].Connected = hub.IsConnected(items[i].Slug)
			}
		}
		out := &ListChannelsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-channel",
		Method:        http.MethodPost,
		Path:          "/api/v1/channels",
		Summary:       "Register a builtin or external Channel Plugin Protocol v1.0 channel",
		Tags:          []string{"Channels"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateChannelBodyInput) (*ChannelOutput, error) {
		if deps.Channels == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "channels service requires PostgreSQL backend")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		ch, err := deps.Channels.Store().Create(ctx, channels.CreateChannelInput{
			OrgID:             currentOrgID(ctx),
			Kind:              in.Body.Kind,
			Driver:            in.Body.Driver,
			Transport:         in.Body.Transport,
			Slug:              in.Body.Slug,
			Name:              in.Body.Name,
			PluginEndpointURL: in.Body.PluginEndpointURL,
			ManifestJSON:      in.Body.ManifestJSON,
			Credentials:       in.Body.Credentials,
			WebhookSecret:     in.Body.WebhookSecret,
			RiskLevel:         in.Body.RiskLevel,
			RiskAck:           in.Body.RiskAck,
			Enabled:           in.Body.Enabled,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &ChannelOutput{Body: ch}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-channel",
		Method:      http.MethodPatch,
		Path:        "/api/v1/channels/{id}",
		Summary:     "Update an existing messaging channel (enable/disable, rename, rotate credentials or webhook secret)",
		Tags:        []string{"Channels"},
	}, func(ctx context.Context, in *UpdateChannelBodyInput) (*ChannelOutput, error) {
		if deps.Channels == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "channels service requires PostgreSQL backend")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		ch, err := deps.Channels.Store().Update(ctx, channels.UpdateChannelInput{
			OrgID:             currentOrgID(ctx),
			ID:                in.ID,
			Name:              in.Body.Name,
			PluginEndpointURL: in.Body.PluginEndpointURL,
			ManifestJSON:      in.Body.ManifestJSON,
			Credentials:       in.Body.Credentials,
			ClearCredentials:  in.Body.ClearCredentials,
			WebhookSecret:     in.Body.WebhookSecret,
			RiskLevel:         in.Body.RiskLevel,
			RiskAck:           in.Body.RiskAck,
			Enabled:           in.Body.Enabled,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		if hub := deps.Channels.Hub(); hub != nil {
			ch.Connected = hub.IsConnected(ch.Slug)
		}
		return &ChannelOutput{Body: ch}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "test-channel",
		Method:      http.MethodPost,
		Path:        "/api/v1/channels/{id}/test",
		Summary:     "Run a non-destructive connectivity and configuration self-check for a configured channel",
		Tags:        []string{"Channels"},
	}, func(ctx context.Context, in *IDPathInput) (*ChannelTestOutput, error) {
		if deps.Channels == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "channels service requires PostgreSQL backend")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		res, err := deps.Channels.TestChannel(ctx, currentOrgID(ctx), in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		return &ChannelTestOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-channel",
		Method:      http.MethodDelete,
		Path:        "/api/v1/channels/{id}",
		Summary:     "Delete a configured messaging channel",
		Tags:        []string{"Channels"},
	}, func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.Channels == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "channels service requires PostgreSQL backend")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		if err := deps.Channels.Store().Delete(ctx, currentOrgID(ctx), in.ID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})
}

func handleChannelPluginWS(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.Channels == nil {
			http.Error(w, "channels service unavailable", http.StatusServiceUnavailable)
			return
		}
		slug := strings.TrimSpace(chi.URLParam(r, "slug"))
		if err := deps.Channels.AcceptPluginWS(w, r, slug); err != nil {
			// AcceptPluginWS writes its own error if handshake failed prior to upgrade.
			return
		}
	}
}

func handleChannelPluginWebhook(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.Channels == nil {
			http.Error(w, "channels service unavailable", http.StatusServiceUnavailable)
			return
		}
		slug := strings.TrimSpace(chi.URLParam(r, "slug"))
		body, err := io.ReadAll(io.LimitReader(r.Body, 2<<20))
		if err != nil {
			http.Error(w, "failed to read webhook body", http.StatusBadRequest)
			return
		}
		tsHeader := r.Header.Get(bridge.HeaderTimestamp)
		sigHeader := r.Header.Get(bridge.HeaderSignature)
		deliveryID := r.Header.Get(bridge.HeaderDeliveryID)

		ack, err := deps.Channels.VerifyAndHandleWebhook(r.Context(), slug, tsHeader, sigHeader, deliveryID, body)
		if err != nil {
			writeRawErr(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(ack)
	}
}
