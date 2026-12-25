package cloudassets

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	corecloudassets "github.com/fdbase/fdbase/server/internal/modules/cloudassets"
	"github.com/fdbase/fdbase/server/internal/storage"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, corecloudassets.ErrAuthFailed):
			return http.StatusUnauthorized, "AUTH_UNAUTHORIZED"
		case errors.Is(err, corecloudassets.ErrPublicCloudForbidden):
			return http.StatusForbidden, "CLOUDASSETS_PUBLIC_CLOUD_FORBIDDEN"
		case errors.Is(err, corecloudassets.ErrSSRFBlocked):
			return http.StatusForbidden, "CLOUDASSETS_SSRF_BLOCKED"
		case errors.Is(err, corecloudassets.ErrNotFound):
			return http.StatusNotFound, "NOT_FOUND"
		case errors.Is(err, corecloudassets.ErrConflict):
			return http.StatusConflict, "CONFLICT"
		case errors.Is(err, corecloudassets.ErrUnsupportedExport):
			return http.StatusBadRequest, "UNSUPPORTED_FORMAT"
		case errors.Is(err, corecloudassets.ErrInvalidInput):
			return http.StatusBadRequest, "INVALID_INPUT"
		case errors.Is(err, corecloudassets.ErrDatabaseRequired):
			return http.StatusServiceUnavailable, "DATABASE_REQUIRED"
		case errors.Is(err, corecloudassets.ErrVaultRequired):
			return http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"
		default:
			return 0, ""
		}
	})
}

// Handler exposes mod-cloud-assets (Multi-Backend Cloud Drives & Conflict Center) endpoints.
type Handler struct {
	Auth        *auth.Service
	Store       storage.Store
	CloudAssets *corecloudassets.Service
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(chi.Router, httpx.StreamingMounter) {}

// --- CloudAssets Schemas ---

type SpaceSlugPathInput struct {
	Slug string `path:"slug"`
}

type ListAssetStoresOutput struct {
	Body struct {
		Items []corecloudassets.AssetStore `json:"items"`
	}
}

type CreateAssetStoreBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		Slug          string                        `json:"slug,omitempty"`
		Name          string                        `json:"name" minLength:"1"`
		Provider      string                        `json:"provider" minLength:"1"`
		Role          string                        `json:"role,omitempty"`
		RootRef       string                        `json:"root_ref" minLength:"1"`
		AuthMode      string                        `json:"auth_mode,omitempty"`
		Credentials   json.RawMessage               `json:"credentials,omitempty"`
		WebhookSecret string                        `json:"webhook_secret,omitempty"`
		SyncMode      string                        `json:"sync_mode,omitempty"`
		MirrorPolicy  *corecloudassets.MirrorPolicy `json:"mirror_policy,omitempty"`
		QuotaBytes    int64                         `json:"quota_bytes,omitempty"`
	}
}

type AssetStoreOutput struct {
	Body corecloudassets.AssetStore
}

type SyncAssetStoreBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Trigger     string                       `json:"trigger,omitempty"`
		RemoteItems []corecloudassets.RemoteItem `json:"remote_items,omitempty"`
		NextCursor  map[string]any               `json:"next_cursor,omitempty"`
	}
}

type TestAssetStoreInput struct {
	Slug string `path:"slug"`
	ID   string `path:"id"`
}

type TestAssetStoreOutput struct {
	Body struct {
		StoreID   string    `json:"store_id,omitempty"`
		Provider  string    `json:"provider"`
		OK        bool      `json:"ok"`
		Connected bool      `json:"connected"`
		LatencyMS int64     `json:"latency_ms"`
		Endpoint  string    `json:"endpoint,omitempty"`
		Message   string    `json:"message,omitempty"`
		Error     string    `json:"error,omitempty"`
		CheckedAt time.Time `json:"checked_at"`
	}
}

type AssetSyncStatsView struct {
	Added      int   `json:"added"`
	Updated    int   `json:"updated"`
	Deleted    int   `json:"deleted"`
	Unchanged  int   `json:"unchanged"`
	Conflicts  int   `json:"conflicts"`
	Skipped    int   `json:"skipped"`
	TotalBytes int64 `json:"total_bytes"`
}

type AssetSyncRunOutput struct {
	Body struct {
		ID               string             `json:"id"`
		OrgID            string             `json:"org_id"`
		StoreID          string             `json:"store_id"`
		Trigger          string             `json:"trigger"`
		Status           string             `json:"status"`
		FilesSynced      int                `json:"files_synced"`
		ConflictsCreated int                `json:"conflicts_created"`
		Stats            AssetSyncStatsView `json:"stats"`
		CursorBefore     map[string]any     `json:"cursor_before"`
		CursorAfter      map[string]any     `json:"cursor_after"`
		Error            string             `json:"error,omitempty"`
		StartedAt        time.Time          `json:"started_at"`
		FinishedAt       *time.Time         `json:"finished_at,omitempty"`
	}
}

type ListAssetConflictsOutput struct {
	Body struct {
		Items []corecloudassets.ConflictRecord `json:"items"`
	}
}

type ResolveAssetConflictBodyInput struct {
	Slug   string `path:"slug"`
	FileID string `path:"file_id"`
	Body   struct {
		Resolution string `json:"resolution" enum:"keep_local,keep_remote,keep_both"`
	}
}

type AssetConflictOutput struct {
	Body corecloudassets.ConflictRecord
}

type ListAssetSyncRunsInput struct {
	ID    string `path:"id"`
	Limit int    `query:"limit" default:"20"`
}

type AssetSyncRunView struct {
	ID               string             `json:"id"`
	OrgID            string             `json:"org_id"`
	StoreID          string             `json:"store_id"`
	Trigger          string             `json:"trigger"`
	Status           string             `json:"status"`
	FilesSynced      int                `json:"files_synced"`
	ConflictsCreated int                `json:"conflicts_created"`
	Stats            AssetSyncStatsView `json:"stats"`
	CursorBefore     map[string]any     `json:"cursor_before,omitempty"`
	CursorAfter      map[string]any     `json:"cursor_after,omitempty"`
	Error            string             `json:"error,omitempty"`
	StartedAt        time.Time          `json:"started_at"`
	FinishedAt       *time.Time         `json:"finished_at,omitempty"`
}

type ListAssetSyncRunsOutput struct {
	Body struct {
		Items []AssetSyncRunView `json:"items"`
	}
}

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-space-asset-stores",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/asset-stores",
		Summary:     "List mounted cloud or self-hosted asset stores for a space (mod-cloud-assets)",
		Tags:        []string{"CloudAssets"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*ListAssetStoresOutput, error) {
		if h.CloudAssets == nil {
			out := &ListAssetStoresOutput{}
			out.Body.Items = []corecloudassets.AssetStore{}
			return out, nil
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := h.CloudAssets.ListStores(ctx, sp.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []corecloudassets.AssetStore{}
		}
		out := &ListAssetStoresOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space-asset-store",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/asset-stores",
		Summary:       "Bind a cloud or self-hosted asset store (strictly forbids public clouds in local_only spaces)",
		Tags:          []string{"CloudAssets"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateAssetStoreBodyInput) (*AssetStoreOutput, error) {
		if h.CloudAssets == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "cloud-assets module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		var credStr string
		if trimmed := strings.TrimSpace(string(in.Body.Credentials)); trimmed != "" && trimmed != "null" && trimmed != "{}" {
			if strings.HasPrefix(trimmed, `"`) {
				_ = json.Unmarshal(in.Body.Credentials, &credStr)
			} else {
				credStr = trimmed
			}
		}
		store, err := h.CloudAssets.BindStore(ctx, corecloudassets.BindStoreInput{
			OrgID:         httpx.CurrentOrgID(ctx),
			SpaceID:       sp.ID,
			SpaceSlug:     sp.Slug,
			Slug:          in.Body.Slug,
			Name:          in.Body.Name,
			Provider:      in.Body.Provider,
			Role:          in.Body.Role,
			RootRef:       in.Body.RootRef,
			AuthMode:      in.Body.AuthMode,
			Credentials:   credStr,
			WebhookSecret: in.Body.WebhookSecret,
			SyncMode:      in.Body.SyncMode,
			MirrorPolicy:  in.Body.MirrorPolicy,
			QuotaBytes:    in.Body.QuotaBytes,
			CreatedBy:     httpx.CurrentUserID(ctx),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &AssetStoreOutput{Body: store}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "test-space-asset-store",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/asset-stores/{id}/test",
		Summary:     "Probe connectivity and decrypted credentials for a mounted cloud or self-hosted asset store",
		Tags:        []string{"CloudAssets"},
	}, func(ctx context.Context, in *TestAssetStoreInput) (*TestAssetStoreOutput, error) {
		if h.CloudAssets == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "cloud-assets module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		st, err := h.CloudAssets.GetStore(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if st.SpaceID != sp.ID {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "asset store not found in space")
		}
		res, testErr := h.CloudAssets.TestConnection(ctx, st.ID)
		if res == nil && testErr != nil {
			return nil, httpx.MapErr(testErr)
		}
		out := &TestAssetStoreOutput{}
		if res != nil {
			out.Body.StoreID = res.StoreID
			out.Body.Provider = res.Provider
			out.Body.OK = res.OK
			out.Body.Connected = res.OK
			out.Body.LatencyMS = res.LatencyMS
			out.Body.Endpoint = res.Endpoint
			out.Body.Message = res.Message
			out.Body.CheckedAt = res.CheckedAt
			if !res.OK {
				if strings.TrimSpace(res.Message) != "" {
					out.Body.Error = res.Message
				} else if testErr != nil {
					out.Body.Error = testErr.Error()
				}
			}
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "sync-asset-store",
		Method:      http.MethodPost,
		Path:        "/api/v1/asset-stores/{id}/sync",
		Summary:     "Run incremental Delta sync with zero-silent-overwrite conflict copy governance",
		Tags:        []string{"CloudAssets"},
	}, func(ctx context.Context, in *SyncAssetStoreBodyInput) (*AssetSyncRunOutput, error) {
		if h.CloudAssets == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "cloud-assets module unavailable")
		}
		st, err := h.CloudAssets.GetStore(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, st.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		trigger := strings.TrimSpace(in.Body.Trigger)
		if trigger == "" {
			trigger = corecloudassets.TriggerManual
		}
		var run corecloudassets.SyncRun
		if len(in.Body.RemoteItems) > 0 {
			run, err = h.CloudAssets.SyncDeltaWithOptions(ctx, corecloudassets.SyncDeltaInput{
				StoreID:     in.ID,
				Trigger:     trigger,
				RemoteItems: in.Body.RemoteItems,
				NextCursor:  in.Body.NextCursor,
			})
		} else {
			run, err = h.CloudAssets.SyncStore(ctx, in.ID, trigger)
		}
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &AssetSyncRunOutput{}
		out.Body.ID = run.ID
		out.Body.OrgID = run.OrgID
		out.Body.StoreID = run.StoreID
		out.Body.Trigger = run.Trigger
		out.Body.Status = run.Status
		out.Body.FilesSynced = run.Stats.Added + run.Stats.Updated
		out.Body.ConflictsCreated = run.Stats.Conflicts
		out.Body.Stats = AssetSyncStatsView{
			Added:      run.Stats.Added,
			Updated:    run.Stats.Updated,
			Deleted:    run.Stats.Deleted,
			Unchanged:  run.Stats.Unchanged,
			Conflicts:  run.Stats.Conflicts,
			Skipped:    run.Stats.Skipped,
			TotalBytes: run.Stats.TotalBytes,
		}
		out.Body.CursorBefore = run.CursorBefore
		out.Body.CursorAfter = run.CursorAfter
		out.Body.Error = run.Error
		out.Body.StartedAt = run.StartedAt
		out.Body.FinishedAt = run.FinishedAt
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-space-asset-conflicts",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/asset-conflicts",
		Summary:     "List conflicted files and generated conflict copies in the space Conflict Center",
		Tags:        []string{"CloudAssets"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*ListAssetConflictsOutput, error) {
		if h.CloudAssets == nil {
			out := &ListAssetConflictsOutput{}
			out.Body.Items = []corecloudassets.ConflictRecord{}
			return out, nil
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := h.CloudAssets.ListConflicts(ctx, sp.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []corecloudassets.ConflictRecord{}
		}
		out := &ListAssetConflictsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "resolve-space-asset-conflict",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/asset-conflicts/{file_id}/resolve",
		Summary:     "Resolve a conflicted cloud asset file (keep_local, keep_remote, or keep_both)",
		Tags:        []string{"CloudAssets"},
	}, func(ctx context.Context, in *ResolveAssetConflictBodyInput) (*AssetConflictOutput, error) {
		if h.CloudAssets == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "cloud-assets module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		rec, err := h.CloudAssets.ResolveConflict(ctx, in.FileID, in.Body.Resolution)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &AssetConflictOutput{Body: rec}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-asset-store",
		Method:      http.MethodDelete,
		Path:        "/api/v1/asset-stores/{id}",
		Summary:     "Delete a bound cloud asset store",
		Tags:        []string{"CloudAssets"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.CloudAssets == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "cloud-assets module unavailable")
		}
		st, err := h.CloudAssets.GetStore(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, st.SpaceID, auth.PermAdmin); err != nil {
			return nil, err
		}
		if err := h.CloudAssets.DeleteStore(ctx, in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-asset-store-sync-runs",
		Method:      http.MethodGet,
		Path:        "/api/v1/asset-stores/{id}/sync-runs",
		Summary:     "List delta sync history runs for a cloud asset store",
		Tags:        []string{"CloudAssets"},
	}, func(ctx context.Context, in *ListAssetSyncRunsInput) (*ListAssetSyncRunsOutput, error) {
		if h.CloudAssets == nil {
			out := &ListAssetSyncRunsOutput{}
			out.Body.Items = []AssetSyncRunView{}
			return out, nil
		}
		st, err := h.CloudAssets.GetStore(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, st.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		runs, err := h.CloudAssets.ListSyncRuns(ctx, in.ID, in.Limit)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		items := make([]AssetSyncRunView, 0, len(runs))
		for _, r := range runs {
			items = append(items, AssetSyncRunView{
				ID:               r.ID,
				OrgID:            r.OrgID,
				StoreID:          r.StoreID,
				Trigger:          r.Trigger,
				Status:           r.Status,
				FilesSynced:      r.Stats.Added + r.Stats.Updated,
				ConflictsCreated: r.Stats.Conflicts,
				Stats: AssetSyncStatsView{
					Added:      r.Stats.Added,
					Updated:    r.Stats.Updated,
					Deleted:    r.Stats.Deleted,
					Unchanged:  r.Stats.Unchanged,
					Conflicts:  r.Stats.Conflicts,
					Skipped:    r.Stats.Skipped,
					TotalBytes: r.Stats.TotalBytes,
				},
				CursorBefore: r.CursorBefore,
				CursorAfter:  r.CursorAfter,
				Error:        r.Error,
				StartedAt:    r.StartedAt,
				FinishedAt:   r.FinishedAt,
			})
		}
		out := &ListAssetSyncRunsOutput{}
		out.Body.Items = items
		return out, nil
	})
}
