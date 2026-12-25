package connectors

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	modconnectors "github.com/fdbase/fdbase/server/internal/modules/connectors"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, modconnectors.ErrSSRFBlocked):
			return http.StatusForbidden, "CONNECTOR_SSRF_BLOCKED"
		case errors.Is(err, modconnectors.ErrEgressDenied):
			return http.StatusForbidden, "CONNECTOR_EGRESS_DENIED"
		case errors.Is(err, modconnectors.ErrApprovalNotApproved):
			return http.StatusForbidden, "CONNECTOR_APPROVAL_NOT_APPROVED"
		case errors.Is(err, modconnectors.ErrAutoApproveDenied):
			return http.StatusForbidden, "CONNECTOR_AUTO_APPROVE_DENIED"
		case errors.Is(err, modconnectors.ErrAutoApproveRateLimited):
			return http.StatusTooManyRequests, "CONNECTOR_RATE_LIMITED"
		case errors.Is(err, modconnectors.ErrAutoApprovePayloadTooLarge):
			return http.StatusRequestEntityTooLarge, "CONNECTOR_PAYLOAD_TOO_LARGE"
		case errors.Is(err, modconnectors.ErrWebhookUnauthorized):
			return http.StatusUnauthorized, "WEBHOOK_UNAUTHORIZED"
		case errors.Is(err, modconnectors.ErrWebhookReplay):
			return http.StatusUnauthorized, "WEBHOOK_REPLAY"
		case errors.Is(err, modconnectors.ErrWebhookPayloadTooLarge):
			return http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE"
		case errors.Is(err, modconnectors.ErrStaleETag):
			return http.StatusConflict, "CONFLICT_STALE_ETAG"
		case errors.Is(err, modconnectors.ErrSyncPaused):
			return http.StatusConflict, "CONNECTOR_SYNC_PAUSED"
		case errors.Is(err, modconnectors.ErrNotFound):
			return http.StatusNotFound, "NOT_FOUND"
		case errors.Is(err, modconnectors.ErrConflict):
			return http.StatusConflict, "CONFLICT"
		case errors.Is(err, modconnectors.ErrApprovalRequired):
			return http.StatusBadRequest, "CONNECTOR_APPROVAL_REQUIRED"
		case errors.Is(err, modconnectors.ErrWritebackUnsupported):
			return http.StatusBadRequest, "CONNECTOR_WRITEBACK_UNSUPPORTED"
		case errors.Is(err, modconnectors.ErrUnsupportedDriver):
			return http.StatusBadRequest, "CONNECTOR_UNSUPPORTED_DRIVER"
		case errors.Is(err, modconnectors.ErrInvalidInput):
			return http.StatusBadRequest, "INVALID_INPUT"
		case errors.Is(err, modconnectors.ErrDatabaseRequired):
			return http.StatusServiceUnavailable, "DATABASE_REQUIRED"
		case errors.Is(err, modconnectors.ErrVaultRequired),
			errors.Is(err, modconnectors.ErrSidecarUnavailable):
			return http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"
		default:
			return 0, ""
		}
	})
}

// Handler exposes mod-connectors (Enterprise Data Connectors) REST endpoints under /api/v1/connectors/*.
type Handler struct {
	Auth       *auth.Service
	Store      storage.Store
	Connectors *modconnectors.Service
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(r chi.Router, _ httpx.StreamingMounter) {
	if r == nil {
		return
	}
	r.Get("/api/v1/webhooks/connectors/{token}", h.handleIngestConnectorWebhook)
	r.Post("/api/v1/webhooks/connectors/{token}", h.handleIngestConnectorWebhook)
}

// --- Request & Response Schemas ---

type ListSourcesInput struct {
	SpaceID   string `query:"space_id" doc:"Optional space ID filter; omit to list across all accessible spaces"`
	SpaceSlug string `query:"space_slug" doc:"Optional space slug filter; omit to list across all accessible spaces"`
}

type ListSourcesOutput struct {
	Body struct {
		Items []modconnectors.ConnectorSource `json:"items"`
	}
}

type CreateSourceInput struct {
	Body struct {
		SpaceID             string                     `json:"space_id,omitempty"`
		SpaceSlug           string                     `json:"space_slug,omitempty"`
		Slug                string                     `json:"slug" minLength:"1"`
		Name                string                     `json:"name" minLength:"1"`
		Driver              extsdk.ConnectorDriverKind `json:"driver" minLength:"1"`
		PluginSlug          string                     `json:"plugin_slug,omitempty"`
		SourceTable         string                     `json:"source_table" minLength:"1"`
		SyncMode            extsdk.SyncMode            `json:"sync_mode,omitempty"`
		CursorColumn        string                     `json:"cursor_column,omitempty"`
		SyncIntervalSec     int                        `json:"sync_interval_sec,omitempty"`
		SupportsWriteback     bool                       `json:"supports_writeback,omitempty"`
		WritebackOperations   []string                   `json:"writeback_operations,omitempty"`
		AutoApproveOperations []string                   `json:"auto_approve_operations,omitempty"`
		EgressDomains         []string                   `json:"egress_domains,omitempty"`
		Config              map[string]any             `json:"config,omitempty"`
		Secrets             map[string]string          `json:"secrets,omitempty"`
	}
}

type SourceOutput struct {
	Body modconnectors.ConnectorSource
}

type SourceIDInput struct {
	ID string `path:"id"`
}

type UpdateSourceInput struct {
	ID   string `path:"id"`
	Body struct {
		Name                *string           `json:"name,omitempty"`
		SourceTable         *string           `json:"source_table,omitempty"`
		SyncMode            *extsdk.SyncMode  `json:"sync_mode,omitempty"`
		CursorColumn        *string           `json:"cursor_column,omitempty"`
		SyncIntervalSec     *int              `json:"sync_interval_sec,omitempty"`
		SupportsWriteback     *bool             `json:"supports_writeback,omitempty"`
		WritebackOperations   []string          `json:"writeback_operations,omitempty"`
		AutoApproveOperations []string          `json:"auto_approve_operations,omitempty"`
		EgressDomains         []string          `json:"egress_domains,omitempty"`
		Config                map[string]any    `json:"config,omitempty"`
		Secrets               map[string]string `json:"secrets,omitempty"`
		ClearSecrets          bool              `json:"clear_secrets,omitempty"`
		Status                *string           `json:"status,omitempty"`
		SyncPaused            *bool             `json:"sync_paused,omitempty"`
	}
}

type DeleteSourceOutput struct {
	Body struct {
		Deleted bool   `json:"deleted"`
		ID      string `json:"id"`
	}
}

type TriggerSyncInput struct {
	ID   string `path:"id"`
	Body struct {
		SourceTable string          `json:"source_table,omitempty"`
		SyncMode    extsdk.SyncMode `json:"sync_mode,omitempty"`
		BatchSize   int             `json:"batch_size,omitempty"`
		ResetCursor bool            `json:"reset_cursor,omitempty"`
	}
}

type SyncRunOutput struct {
	Body modconnectors.SyncRun
}

type ListSyncRunsInput struct {
	ID    string `path:"id"`
	Limit int    `query:"limit" default:"20"`
}

type ListSyncRunsOutput struct {
	Body struct {
		Items []modconnectors.SyncRun `json:"items"`
	}
}

type ListSourceProjectionsInput struct {
	ID             string `path:"id"`
	SourceTable    string `query:"source_table"`
	SourcePK       string `query:"source_pk"`
	IncludeDeleted bool   `query:"include_deleted"`
	Limit          int    `query:"limit" default:"50"`
	Offset         int    `query:"offset" default:"0"`
}

type QueryProjectionsInput struct {
	SpaceID        string `query:"space_id" doc:"Optional space ID filter; omit to query across all accessible spaces"`
	SpaceSlug      string `query:"space_slug" doc:"Optional space slug filter; omit to query across all accessible spaces"`
	ConnectorID    string `query:"connector_id"`
	ConnectorSlug  string `query:"connector_slug"`
	SourceTable    string `query:"source_table"`
	SourcePK       string `query:"source_pk"`
	IncludeDeleted bool   `query:"include_deleted"`
	Limit          int    `query:"limit" default:"50"`
	Offset         int    `query:"offset" default:"0"`
}

type ProjectionsOutput struct {
	Body struct {
		Items []extsdk.ProjectionRow `json:"items"`
		Total int64                  `json:"total"`
	}
}

type ListWritebacksInput struct {
	SpaceID     string `query:"space_id" doc:"Optional space ID filter; omit to list across all accessible spaces"`
	SpaceSlug   string `query:"space_slug" doc:"Optional space slug filter; omit to list across all accessible spaces"`
	ConnectorID string `query:"connector_id"`
	Status      string `query:"status"`
	Limit       int    `query:"limit" default:"50"`
	Offset      int    `query:"offset" default:"0"`
}

type ListWritebacksOutput struct {
	Body struct {
		Items []extsdk.WritebackOutboxItem `json:"items"`
	}
}

type EnqueueWritebackInput struct {
	Body struct {
		SpaceID        string         `json:"space_id,omitempty"`
		SpaceSlug      string         `json:"space_slug,omitempty"`
		ConnectorID    string         `json:"connector_id,omitempty"`
		ConnectorSlug  string         `json:"connector_slug,omitempty"`
		IdempotencyKey    string         `json:"idempotency_key" minLength:"1"`
		Operation         string         `json:"operation" minLength:"1"`
		ApprovalID        string         `json:"approval_id,omitempty"`
		ApprovalPolicy    string         `json:"approval_policy,omitempty"`
		TriggerSource     string         `json:"trigger_source,omitempty"`
		ChannelVisibility string         `json:"channel_visibility,omitempty"`
		ActionID          string         `json:"action_id,omitempty"`
		Payload           map[string]any `json:"payload,omitempty"`
		MaxAttempts       int            `json:"max_attempts,omitempty"`
		DispatchNow       bool           `json:"dispatch_now,omitempty"`
	}
}

type WritebackOutput struct {
	Body extsdk.WritebackOutboxItem
}

type RetryWritebackInput struct {
	ID   string `path:"id"`
	Body struct {
		DispatchNow bool `json:"dispatch_now,omitempty"`
	}
}

func (h *Handler) resolveSpaceFilterForRead(ctx context.Context, rawSpaceID, rawSpaceSlug string) (spaceID string, spaceIDs []string, empty bool, err error) {
	rawSpaceID = strings.TrimSpace(rawSpaceID)
	rawSpaceSlug = strings.TrimSpace(rawSpaceSlug)
	if rawSpaceID != "" || rawSpaceSlug != "" {
		if rawSpaceID != "" {
			if _, parseErr := uuid.Parse(rawSpaceID); parseErr != nil {
				return "", nil, false, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "invalid space_id")
			}
		}
		resolved, rErr := httpx.ResolveSpaceID(ctx, h.Store, rawSpaceID, rawSpaceSlug)
		if rErr != nil {
			return "", nil, false, httpx.MapErr(rErr)
		}
		if resolved == "" {
			return "", nil, false, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "space_id or space_slug is required")
		}
		if pErr := httpx.CheckSpacePermission(ctx, h.Auth, resolved, auth.PermRead); pErr != nil {
			return "", nil, false, pErr
		}
		return resolved, nil, false, nil
	}

	spaces, lErr := httpx.ListAccessibleSpaces(ctx, h.Auth, h.Store, auth.PermRead)
	if lErr != nil {
		return "", nil, false, lErr
	}
	allowed := make([]string, 0, len(spaces))
	for _, sp := range spaces {
		if id := strings.TrimSpace(sp.ID); id != "" {
			allowed = append(allowed, id)
		}
	}
	if len(allowed) == 0 {
		return "", nil, true, nil
	}
	return "", allowed, false, nil
}

func (h *Handler) resolveSpaceIDForWrite(ctx context.Context, rawSpaceID, rawSpaceSlug string) (string, error) {
	rawSpaceID = strings.TrimSpace(rawSpaceID)
	rawSpaceSlug = strings.TrimSpace(rawSpaceSlug)
	if rawSpaceID == "" && rawSpaceSlug == "" {
		return "", httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "space_id or space_slug is required")
	}
	if rawSpaceID != "" {
		if _, parseErr := uuid.Parse(rawSpaceID); parseErr != nil {
			return "", httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "invalid space_id")
		}
	}
	spaceID, err := httpx.ResolveSpaceID(ctx, h.Store, rawSpaceID, rawSpaceSlug)
	if err != nil {
		return "", httpx.MapErr(err)
	}
	if spaceID == "" {
		return "", httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "space_id or space_slug is required")
	}
	if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, auth.PermWrite); err != nil {
		return "", err
	}
	return spaceID, nil
}

// RegisterHuma mounts all Enterprise Data Connectors routes onto the Huma v2 OpenAPI router.
func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-connector-sources",
		Method:      http.MethodGet,
		Path:        "/api/v1/connectors/sources",
		Summary:     "List enterprise data connector sources in a space or across all accessible spaces",
		Tags:        []string{"Connectors"},
	}, func(ctx context.Context, in *ListSourcesInput) (*ListSourcesOutput, error) {
		if h.Connectors == nil {
			out := &ListSourcesOutput{}
			out.Body.Items = []modconnectors.ConnectorSource{}
			return out, nil
		}
		spaceID, spaceIDs, empty, err := h.resolveSpaceFilterForRead(ctx, in.SpaceID, in.SpaceSlug)
		if err != nil {
			return nil, err
		}
		if empty {
			out := &ListSourcesOutput{}
			out.Body.Items = []modconnectors.ConnectorSource{}
			return out, nil
		}
		var items []modconnectors.ConnectorSource
		if spaceID != "" {
			items, err = h.Connectors.ListSources(ctx, httpx.CurrentOrgID(ctx), spaceID)
		} else {
			items, err = h.Connectors.ListSourcesBySpaces(ctx, httpx.CurrentOrgID(ctx), spaceIDs)
		}
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []modconnectors.ConnectorSource{}
		}
		out := &ListSourcesOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-connector-source",
		Method:        http.MethodPost,
		Path:          "/api/v1/connectors/sources",
		Summary:       "Create a space-scoped external data connector source (secrets encrypted via Vault)",
		Tags:          []string{"Connectors"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateSourceInput) (*SourceOutput, error) {
		if h.Connectors == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "connectors module unavailable")
		}
		spaceID, err := h.resolveSpaceIDForWrite(ctx, in.Body.SpaceID, in.Body.SpaceSlug)
		if err != nil {
			return nil, err
		}
		if len(in.Body.AutoApproveOperations) > 0 {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, spaceID, auth.PermAdmin); err != nil {
				return nil, err
			}
		}
		src, err := h.Connectors.CreateSource(ctx, modconnectors.CreateSourceInput{
			OrgID:               httpx.CurrentOrgID(ctx),
			SpaceID:             spaceID,
			Slug:                in.Body.Slug,
			Name:                in.Body.Name,
			Driver:              in.Body.Driver,
			PluginSlug:          in.Body.PluginSlug,
			SourceTable:         in.Body.SourceTable,
			SyncMode:            in.Body.SyncMode,
			CursorColumn:        in.Body.CursorColumn,
			SyncIntervalSec:     in.Body.SyncIntervalSec,
			SupportsWriteback:     in.Body.SupportsWriteback,
			WritebackOperations:   in.Body.WritebackOperations,
			AutoApproveOperations: in.Body.AutoApproveOperations,
			EgressDomains:         in.Body.EgressDomains,
			Config:                in.Body.Config,
			Secrets:               in.Body.Secrets,
			CreatedBy:             httpx.CurrentUserID(ctx),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &SourceOutput{Body: *src}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-connector-source",
		Method:      http.MethodGet,
		Path:        "/api/v1/connectors/sources/{id}",
		Summary:     "Get a single enterprise data connector source by ID",
		Tags:        []string{"Connectors"},
	}, func(ctx context.Context, in *SourceIDInput) (*SourceOutput, error) {
		if h.Connectors == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "connectors module unavailable")
		}
		src, err := h.Connectors.GetSource(ctx, httpx.CurrentOrgID(ctx), in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, src.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		return &SourceOutput{Body: *src}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-connector-source",
		Method:      http.MethodPatch,
		Path:        "/api/v1/connectors/sources/{id}",
		Summary:     "Update a connector source configuration or rotate Vault secrets",
		Tags:        []string{"Connectors"},
	}, func(ctx context.Context, in *UpdateSourceInput) (*SourceOutput, error) {
		if h.Connectors == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "connectors module unavailable")
		}
		existing, err := h.Connectors.GetSource(ctx, httpx.CurrentOrgID(ctx), in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		if in.Body.AutoApproveOperations != nil {
			if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermAdmin); err != nil {
				return nil, err
			}
		}
		updated, err := h.Connectors.UpdateSource(ctx, httpx.CurrentOrgID(ctx), existing.ID, modconnectors.UpdateSourceInput{
			Name:                in.Body.Name,
			SourceTable:         in.Body.SourceTable,
			SyncMode:            in.Body.SyncMode,
			CursorColumn:        in.Body.CursorColumn,
			SyncIntervalSec:     in.Body.SyncIntervalSec,
			SupportsWriteback:     in.Body.SupportsWriteback,
			WritebackOperations:   in.Body.WritebackOperations,
			AutoApproveOperations: in.Body.AutoApproveOperations,
			EgressDomains:         in.Body.EgressDomains,
			Config:                in.Body.Config,
			Secrets:               in.Body.Secrets,
			ClearSecrets:          in.Body.ClearSecrets,
			Status:                in.Body.Status,
			SyncPaused:            in.Body.SyncPaused,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &SourceOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-connector-source",
		Method:      http.MethodDelete,
		Path:        "/api/v1/connectors/sources/{id}",
		Summary:     "Delete a connector source and its materialized projections",
		Tags:        []string{"Connectors"},
	}, func(ctx context.Context, in *SourceIDInput) (*DeleteSourceOutput, error) {
		if h.Connectors == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "connectors module unavailable")
		}
		existing, err := h.Connectors.GetSource(ctx, httpx.CurrentOrgID(ctx), in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := h.Connectors.DeleteSource(ctx, httpx.CurrentOrgID(ctx), existing.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &DeleteSourceOutput{}
		out.Body.Deleted = true
		out.Body.ID = existing.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "trigger-connector-sync",
		Method:      http.MethodPost,
		Path:        "/api/v1/connectors/sources/{id}/sync",
		Summary:     "Trigger an immediate full or incremental cursor synchronization run",
		Tags:        []string{"Connectors"},
	}, func(ctx context.Context, in *TriggerSyncInput) (*SyncRunOutput, error) {
		if h.Connectors == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "connectors module unavailable")
		}
		existing, err := h.Connectors.GetSource(ctx, httpx.CurrentOrgID(ctx), in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		p, authed := auth.PrincipalFromContext(ctx)
		run, err := h.Connectors.TriggerSync(ctx, modconnectors.TriggerSyncInput{
			OrgID:       httpx.CurrentOrgID(ctx),
			SpaceID:     existing.SpaceID,
			ConnectorID: existing.ID,
			SourceTable: in.Body.SourceTable,
			SyncMode:    in.Body.SyncMode,
			Trigger:     "manual",
			BatchSize:   in.Body.BatchSize,
			ResetCursor: in.Body.ResetCursor,
			Principal:   httpx.ExtsdkPrincipalFromAuth(p, authed, h.Auth != nil),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &SyncRunOutput{Body: *run}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-connector-sync-runs",
		Method:      http.MethodGet,
		Path:        "/api/v1/connectors/sources/{id}/runs",
		Summary:     "List synchronization telemetry runs for a connector source",
		Tags:        []string{"Connectors"},
	}, func(ctx context.Context, in *ListSyncRunsInput) (*ListSyncRunsOutput, error) {
		if h.Connectors == nil {
			out := &ListSyncRunsOutput{}
			out.Body.Items = []modconnectors.SyncRun{}
			return out, nil
		}
		existing, err := h.Connectors.GetSource(ctx, httpx.CurrentOrgID(ctx), in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		runs, err := h.Connectors.ListSyncRuns(ctx, httpx.CurrentOrgID(ctx), existing.ID, in.Limit)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if runs == nil {
			runs = []modconnectors.SyncRun{}
		}
		out := &ListSyncRunsOutput{}
		out.Body.Items = runs
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-connector-source-projections",
		Method:      http.MethodGet,
		Path:        "/api/v1/connectors/sources/{id}/projections",
		Summary:     "List materialized projection rows with lineage for a specific connector source",
		Tags:        []string{"Connectors"},
	}, func(ctx context.Context, in *ListSourceProjectionsInput) (*ProjectionsOutput, error) {
		if h.Connectors == nil {
			out := &ProjectionsOutput{}
			out.Body.Items = []extsdk.ProjectionRow{}
			return out, nil
		}
		existing, err := h.Connectors.GetSource(ctx, httpx.CurrentOrgID(ctx), in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		items, total, err := h.Connectors.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
			OrgID:          httpx.CurrentOrgID(ctx),
			SpaceID:        existing.SpaceID,
			ConnectorID:    existing.ID,
			SourceTable:    in.SourceTable,
			SourcePK:       in.SourcePK,
			IncludeDeleted: in.IncludeDeleted,
			Limit:          in.Limit,
			Offset:         in.Offset,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ProjectionsOutput{}
		out.Body.Items = items
		out.Body.Total = total
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "query-connector-projections",
		Method:      http.MethodGet,
		Path:        "/api/v1/connectors/projections",
		Summary:     "Query materialized external projection rows across connectors in a space or across all accessible spaces",
		Tags:        []string{"Connectors"},
	}, func(ctx context.Context, in *QueryProjectionsInput) (*ProjectionsOutput, error) {
		if h.Connectors == nil {
			out := &ProjectionsOutput{}
			out.Body.Items = []extsdk.ProjectionRow{}
			return out, nil
		}
		spaceID, spaceIDs, empty, err := h.resolveSpaceFilterForRead(ctx, in.SpaceID, in.SpaceSlug)
		if err != nil {
			return nil, err
		}
		if empty {
			out := &ProjectionsOutput{}
			out.Body.Items = []extsdk.ProjectionRow{}
			return out, nil
		}
		filter := extsdk.ProjectionQueryFilter{
			OrgID:          httpx.CurrentOrgID(ctx),
			SpaceID:        spaceID,
			ConnectorID:    in.ConnectorID,
			ConnectorSlug:  in.ConnectorSlug,
			SourceTable:    in.SourceTable,
			SourcePK:       in.SourcePK,
			IncludeDeleted: in.IncludeDeleted,
			Limit:          in.Limit,
			Offset:         in.Offset,
		}
		var (
			items []extsdk.ProjectionRow
			total int64
		)
		if spaceID != "" {
			items, total, err = h.Connectors.QueryProjections(ctx, filter)
		} else {
			items, total, err = h.Connectors.QueryProjectionsInSpaces(ctx, filter, spaceIDs)
		}
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ProjectionsOutput{}
		out.Body.Items = items
		out.Body.Total = total
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-connector-writebacks",
		Method:      http.MethodGet,
		Path:        "/api/v1/connectors/writebacks",
		Summary:     "Inspect transactional HITL-approved writeback outbox items in a space or across all accessible spaces",
		Tags:        []string{"Connectors"},
	}, func(ctx context.Context, in *ListWritebacksInput) (*ListWritebacksOutput, error) {
		if h.Connectors == nil {
			out := &ListWritebacksOutput{}
			out.Body.Items = []extsdk.WritebackOutboxItem{}
			return out, nil
		}
		spaceID, spaceIDs, empty, err := h.resolveSpaceFilterForRead(ctx, in.SpaceID, in.SpaceSlug)
		if err != nil {
			return nil, err
		}
		if empty {
			out := &ListWritebacksOutput{}
			out.Body.Items = []extsdk.WritebackOutboxItem{}
			return out, nil
		}
		items, err := h.Connectors.ListWritebacks(ctx, modconnectors.WritebackListFilter{
			OrgID:       httpx.CurrentOrgID(ctx),
			SpaceID:     spaceID,
			SpaceIDs:    spaceIDs,
			ConnectorID: in.ConnectorID,
			Status:      strings.TrimSpace(in.Status),
			Limit:       in.Limit,
			Offset:      in.Offset,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []extsdk.WritebackOutboxItem{}
		}
		out := &ListWritebacksOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "enqueue-connector-writeback",
		Method:        http.MethodPost,
		Path:          "/api/v1/connectors/writebacks",
		Summary:       "Enqueue an approval-gated idempotent writeback into the transactional outbox",
		Tags:          []string{"Connectors"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *EnqueueWritebackInput) (*WritebackOutput, error) {
		if h.Connectors == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "connectors module unavailable")
		}
		spaceID, err := h.resolveSpaceIDForWrite(ctx, in.Body.SpaceID, in.Body.SpaceSlug)
		if err != nil {
			return nil, err
		}
		p, authed := auth.PrincipalFromContext(ctx)
		extP := httpx.ExtsdkPrincipalFromAuth(p, authed, h.Auth != nil)
		item, err := h.Connectors.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
			OrgID:             httpx.CurrentOrgID(ctx),
			SpaceID:           spaceID,
			SpaceSlug:         in.Body.SpaceSlug,
			ConnectorID:       in.Body.ConnectorID,
			ConnectorSlug:     in.Body.ConnectorSlug,
			IdempotencyKey:    in.Body.IdempotencyKey,
			Operation:         in.Body.Operation,
			ApprovalID:        in.Body.ApprovalID,
			ApprovalPolicy:    in.Body.ApprovalPolicy,
			TriggerSource:     in.Body.TriggerSource,
			ChannelVisibility: in.Body.ChannelVisibility,
			PrincipalRole:     extP.Role,
			ActionID:          in.Body.ActionID,
			ActorID:           httpx.CurrentUserID(ctx),
			Payload:           in.Body.Payload,
			MaxAttempts:       in.Body.MaxAttempts,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if in.Body.DispatchNow && item.Status == modconnectors.OutboxStatusPending {
			dispatched, dErr := h.Connectors.DispatchWriteback(ctx, item.OrgID, item.SpaceID, item.ID)
			if dErr != nil {
				return nil, httpx.MapErr(dErr)
			}
			item = dispatched
		}
		return &WritebackOutput{Body: *item}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "retry-connector-writeback",
		Method:      http.MethodPost,
		Path:        "/api/v1/connectors/writebacks/{id}/retry",
		Summary:     "Retry a failed or dead-lettered writeback outbox item",
		Tags:        []string{"Connectors"},
	}, func(ctx context.Context, in *RetryWritebackInput) (*WritebackOutput, error) {
		if h.Connectors == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "connectors module unavailable")
		}
		existing, err := h.Connectors.GetWriteback(ctx, httpx.CurrentOrgID(ctx), in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		updated, err := h.Connectors.RetryWriteback(ctx, httpx.CurrentOrgID(ctx), existing.SpaceID, existing.ID, in.Body.DispatchNow)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &WritebackOutput{Body: *updated}, nil
	})

	h.registerWebhookAndConflictHumaRoutes(api)
}
