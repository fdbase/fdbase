package kbconnectors

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	modkbconn "github.com/fdbase/fdbase/server/internal/modules/kbconnectors"
	"github.com/fdbase/fdbase/server/internal/storage"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, modkbconn.ErrNotFound):
			return http.StatusNotFound, "NOT_FOUND"
		case errors.Is(err, modkbconn.ErrConflict):
			return http.StatusConflict, "CONFLICT"
		case errors.Is(err, modkbconn.ErrInvalidInput):
			return http.StatusBadRequest, "INVALID_INPUT"
		case errors.Is(err, modkbconn.ErrLocalOnlyBlocked):
			return http.StatusForbidden, "KBCONNECTORS_LOCAL_ONLY_BLOCKED"
		case errors.Is(err, modkbconn.ErrEgressBlocked),
			errors.Is(err, modkbconn.ErrSSRFBlocked),
			errors.Is(err, modkbconn.ErrAccessDenied):
			return http.StatusForbidden, "FORBIDDEN"
		case errors.Is(err, modkbconn.ErrReauthRequired):
			return http.StatusUnauthorized, "KBCONNECTORS_REAUTH_REQUIRED"
		case errors.Is(err, modkbconn.ErrDatabaseRequired):
			return http.StatusServiceUnavailable, "DATABASE_REQUIRED"
		case errors.Is(err, modkbconn.ErrConnectorOffline),
			errors.Is(err, modkbconn.ErrNotConnectorPeer),
			errors.Is(err, modkbconn.ErrVaultRequired):
			return http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"
		default:
			return 0, ""
		}
	})
}

// Handler exposes ext-kb-connectors HTTP endpoints for managing space KB connector bindings.
type Handler struct {
	Auth       *auth.Service
	Store      storage.Store
	Connectors *modkbconn.Service
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(chi.Router, httpx.StreamingMounter) {}

// --- Schemas ---

type SpaceSlugInput struct {
	Slug string `path:"slug"`
}

type ConnectorBindingPathInput struct {
	Slug string `path:"slug"`
	ID   string `path:"id"`
}

type ListConnectorsOutput struct {
	Body struct {
		Items     []modkbconn.Binding            `json:"items"`
		Available []modkbconn.AvailableConnector `json:"available"`
	}
}

type CreateConnectorInput struct {
	Slug string `path:"slug"`
	Body struct {
		PluginSlug    string            `json:"plugin_slug" minLength:"1"`
		Name          string            `json:"name" minLength:"1"`
		RootRef       string            `json:"root_ref" minLength:"1"`
		SyncMode      string            `json:"sync_mode,omitempty" enum:"mirror_index,federated_live"`
		ScheduleCron  string            `json:"schedule_cron,omitempty"`
		ACLMirrorMode string            `json:"acl_mirror_mode,omitempty" enum:"intersection,space_only,strict_external"`
		EgressDomains []string          `json:"egress_domains,omitempty"`
		Config        map[string]any    `json:"config,omitempty"`
		Secrets       map[string]string `json:"secrets,omitempty"`
	}
}

type UpdateConnectorInput struct {
	Slug string `path:"slug"`
	ID   string `path:"id"`
	Body struct {
		Name          *string           `json:"name,omitempty"`
		RootRef       *string           `json:"root_ref,omitempty"`
		SyncMode      *string           `json:"sync_mode,omitempty" enum:"mirror_index,federated_live"`
		ScheduleCron  *string           `json:"schedule_cron,omitempty"`
		ACLMirrorMode *string           `json:"acl_mirror_mode,omitempty" enum:"intersection,space_only,strict_external"`
		EgressDomains *[]string         `json:"egress_domains,omitempty"`
		Config        map[string]any    `json:"config,omitempty"`
		Secrets       map[string]string `json:"secrets,omitempty"`
		Status        *string           `json:"status,omitempty" enum:"pending,ready,paused,reauth_required"`
	}
}

type ConnectorBindingOutput struct {
	Body modkbconn.Binding
}

type SyncConnectorInput struct {
	Slug string `path:"slug"`
	ID   string `path:"id"`
	Body struct {
		Trigger string `json:"trigger,omitempty" enum:"initial,manual,schedule,webhook"`
	}
}

type ConnectorSyncStatsView struct {
	Upserted          int   `json:"upserted"`
	Deleted           int   `json:"deleted"`
	AttachmentsStored int   `json:"attachments_stored"`
	PagesFetched      int   `json:"pages_fetched"`
	TotalBytes        int64 `json:"total_bytes"`
}

type ConnectorSyncRunView struct {
	ID         string                 `json:"id"`
	OrgID      string                 `json:"org_id"`
	BindingID  string                 `json:"binding_id"`
	Trigger    string                 `json:"trigger"`
	Status     string                 `json:"status"`
	Stats      ConnectorSyncStatsView `json:"stats"`
	Error      string                 `json:"error,omitempty"`
	StartedAt  time.Time              `json:"started_at"`
	FinishedAt *time.Time             `json:"finished_at,omitempty"`
}

func toSyncRunView(r modkbconn.SyncRun) ConnectorSyncRunView {
	return ConnectorSyncRunView{
		ID:        r.ID,
		OrgID:     r.OrgID,
		BindingID: r.BindingID,
		Trigger:   r.Trigger,
		Status:    r.Status,
		Stats: ConnectorSyncStatsView{
			Upserted:          r.Stats.Upserted,
			Deleted:           r.Stats.Deleted,
			AttachmentsStored: r.Stats.AttachmentsStored,
			PagesFetched:      r.Stats.PagesFetched,
			TotalBytes:        r.Stats.TotalBytes,
		},
		Error:      r.Error,
		StartedAt:  r.StartedAt,
		FinishedAt: r.FinishedAt,
	}
}

type ConnectorSyncRunOutput struct {
	Body ConnectorSyncRunView
}

type ListConnectorSyncRunsInput struct {
	Slug  string `path:"slug"`
	ID    string `path:"id"`
	Limit int    `query:"limit" default:"20"`
}

type ListConnectorSyncRunsOutput struct {
	Body struct {
		Items []ConnectorSyncRunView `json:"items"`
	}
}

type ProbeConnectorOutput struct {
	Body struct {
		OK                 bool       `json:"ok"`
		Status             string     `json:"status"`
		ReauthRequired     bool       `json:"reauth_required,omitempty"`
		RateLimitRemaining int        `json:"rate_limit_remaining,omitempty"`
		RateLimitResetAt   *time.Time `json:"rate_limit_reset_at,omitempty"`
		WebhookActive      bool       `json:"webhook_active,omitempty"`
		Message            string     `json:"message,omitempty"`
		CheckedAt          time.Time  `json:"checked_at"`
	}
}

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-space-kb-connectors",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/kb/connectors",
		Summary:     "List external enterprise KB connector bindings and connected cap.kb.connector/v1 sidecars for a space",
		Tags:        []string{"KBConnectors"},
	}, func(ctx context.Context, in *SpaceSlugInput) (*ListConnectorsOutput, error) {
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermAdmin); err != nil {
			return nil, err
		}
		out := &ListConnectorsOutput{}
		if h.Connectors == nil {
			out.Body.Items = []modkbconn.Binding{}
			out.Body.Available = []modkbconn.AvailableConnector{}
			return out, nil
		}
		items, err := h.Connectors.ListBindings(ctx, sp.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out.Body.Items = items
		out.Body.Available = h.Connectors.ListAvailableConnectors()
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space-kb-connector",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/kb/connectors",
		Summary:       "Bind an external enterprise KB connector (Feishu Docs, Notion, Confluence, or custom cap.kb.connector/v1 plugin) to a space",
		Tags:          []string{"KBConnectors"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateConnectorInput) (*ConnectorBindingOutput, error) {
		if h.Connectors == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb-connectors module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermAdmin); err != nil {
			return nil, err
		}
		b, err := h.Connectors.CreateBinding(ctx, modkbconn.CreateBindingInput{
			OrgID:         httpx.CurrentOrgID(ctx),
			SpaceID:       sp.ID,
			SpaceSlug:     sp.Slug,
			PluginSlug:    in.Body.PluginSlug,
			Name:          in.Body.Name,
			RootRef:       in.Body.RootRef,
			SyncMode:      in.Body.SyncMode,
			ScheduleCron:  in.Body.ScheduleCron,
			ACLMirrorMode: in.Body.ACLMirrorMode,
			EgressDomains: in.Body.EgressDomains,
			Config:        in.Body.Config,
			Secrets:       in.Body.Secrets,
			CreatedBy:     httpx.CurrentUserID(ctx),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ConnectorBindingOutput{Body: b}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-space-kb-connector",
		Method:      http.MethodPatch,
		Path:        "/api/v1/spaces/{slug}/kb/connectors/{id}",
		Summary:     "Update a space KB connector binding configuration, sync schedule, ACL mirror mode, or Vault secrets",
		Tags:        []string{"KBConnectors"},
	}, func(ctx context.Context, in *UpdateConnectorInput) (*ConnectorBindingOutput, error) {
		if h.Connectors == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb-connectors module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermAdmin); err != nil {
			return nil, err
		}
		existing, err := h.Connectors.GetBinding(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if existing.SpaceID != sp.ID {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "connector binding not found in space")
		}
		updIn := modkbconn.UpdateBindingInput{
			ID:            existing.ID,
			Name:          in.Body.Name,
			RootRef:       in.Body.RootRef,
			SyncMode:      in.Body.SyncMode,
			ScheduleCron:  in.Body.ScheduleCron,
			ACLMirrorMode: in.Body.ACLMirrorMode,
			Config:        in.Body.Config,
			Secrets:       in.Body.Secrets,
			Status:        in.Body.Status,
		}
		if in.Body.EgressDomains != nil {
			updIn.EgressDomains = *in.Body.EgressDomains
			updIn.HasEgress = true
		}
		updated, err := h.Connectors.UpdateBinding(ctx, updIn)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ConnectorBindingOutput{Body: updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-space-kb-connector",
		Method:      http.MethodDelete,
		Path:        "/api/v1/spaces/{slug}/kb/connectors/{id}",
		Summary:     "Remove an external KB connector binding from a space",
		Tags:        []string{"KBConnectors"},
	}, func(ctx context.Context, in *ConnectorBindingPathInput) (*httpx.DeletedOutput, error) {
		if h.Connectors == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb-connectors module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermAdmin); err != nil {
			return nil, err
		}
		existing, err := h.Connectors.GetBinding(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if existing.SpaceID != sp.ID {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "connector binding not found in space")
		}
		if err := h.Connectors.DeleteBinding(ctx, existing.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = existing.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "sync-space-kb-connector",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/kb/connectors/{id}/sync",
		Summary:     "Trigger an incremental delta sync and ACL mirror projection for an external KB connector binding",
		Tags:        []string{"KBConnectors"},
	}, func(ctx context.Context, in *SyncConnectorInput) (*ConnectorSyncRunOutput, error) {
		if h.Connectors == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb-connectors module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		existing, err := h.Connectors.GetBinding(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if existing.SpaceID != sp.ID {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "connector binding not found in space")
		}
		trigger := strings.TrimSpace(in.Body.Trigger)
		if trigger == "" {
			trigger = "manual"
		}
		run, err := h.Connectors.SyncBinding(ctx, existing.ID, trigger)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ConnectorSyncRunOutput{Body: toSyncRunView(run)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "probe-space-kb-connector",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/kb/connectors/{id}/probe",
		Summary:     "Probe external KB connector token validity, rate-limit budget, and webhook health",
		Tags:        []string{"KBConnectors"},
	}, func(ctx context.Context, in *ConnectorBindingPathInput) (*ProbeConnectorOutput, error) {
		if h.Connectors == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb-connectors module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		existing, err := h.Connectors.GetBinding(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if existing.SpaceID != sp.ID {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "connector binding not found in space")
		}
		res, err := h.Connectors.ProbeBinding(ctx, existing.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ProbeConnectorOutput{}
		if res != nil {
			out.Body.OK = res.OK
			out.Body.Status = res.Status
			out.Body.ReauthRequired = res.ReauthRequired
			out.Body.RateLimitRemaining = res.RateLimitRemaining
			out.Body.RateLimitResetAt = res.RateLimitResetAt
			out.Body.WebhookActive = res.WebhookActive
			out.Body.Message = res.Message
			out.Body.CheckedAt = res.CheckedAt
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-space-kb-connector-runs",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/kb/connectors/{id}/runs",
		Summary:     "List sync execution audit runs for a space KB connector binding",
		Tags:        []string{"KBConnectors"},
	}, func(ctx context.Context, in *ListConnectorSyncRunsInput) (*ListConnectorSyncRunsOutput, error) {
		if h.Connectors == nil {
			out := &ListConnectorSyncRunsOutput{}
			out.Body.Items = []ConnectorSyncRunView{}
			return out, nil
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		existing, err := h.Connectors.GetBinding(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if existing.SpaceID != sp.ID {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "connector binding not found in space")
		}
		runs, err := h.Connectors.ListSyncRuns(ctx, existing.ID, in.Limit)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		items := make([]ConnectorSyncRunView, 0, len(runs))
		for _, r := range runs {
			items = append(items, toSyncRunView(r))
		}
		out := &ListConnectorSyncRunsOutput{}
		out.Body.Items = items
		return out, nil
	})
}
