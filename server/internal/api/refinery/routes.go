package refinery

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	modrefinery "github.com/realchendahuang/fdbase/server/internal/modules/refinery"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, modrefinery.ErrInvalidInput),
			errors.Is(err, modrefinery.ErrUnsafeRefineryURL),
			errors.Is(err, modrefinery.ErrZipBomb):
			return http.StatusBadRequest, "INVALID_INPUT"
		case errors.Is(err, modrefinery.ErrExternalRefineryFailed):
			return http.StatusBadGateway, "UPSTREAM_UNAVAILABLE"
		case errors.Is(err, modrefinery.ErrVFSUnavailable):
			return http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"
		default:
			return 0, ""
		}
	})
}

// Handler exposes Layer 3 optional ext-refinery HTTP endpoints:
//   - GET  /api/v1/spaces/{slug}/files/refined
//   - GET  /api/v1/spaces/{slug}/refinery/status
//   - POST /api/v1/spaces/{slug}/files/reindex
//
// When ext-refinery is disabled at boot, this registrar is never mounted (HTTP 404).
// When ext-refinery is dynamically unmounted via Cordis LIFO disposal (SetRefinery(nil)),
// these endpoints immediately return clean HTTP 404 Not Found with zero 500s.
type Handler struct {
	Auth     *auth.Service
	Store    storage.Store
	Refinery *modrefinery.RefineryService
	Jobs     *platformjobs.WorkerPool

	mu sync.RWMutex
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

// SetRefinery safely attaches or detaches the backing RefineryService (thread-safe under -race).
func (h *Handler) SetRefinery(svc *modrefinery.RefineryService) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.Refinery = svc
	h.mu.Unlock()
}

func (h *Handler) refinery() *modrefinery.RefineryService {
	if h == nil {
		return nil
	}
	h.mu.RLock()
	svc := h.Refinery
	h.mu.RUnlock()
	return svc
}

func (h *Handler) RegisterRaw(chi.Router, httpx.StreamingMounter) {}

type SpaceSlugPathInput struct {
	Slug string `path:"slug"`
}

type GetRefinedFileInput struct {
	Slug   string `path:"slug"`
	Path   string `query:"path" minLength:"1"`
	Format string `query:"format" default:"markdown" enum:"markdown,ir,chunks"`
}

type GetRefinedFileOutput struct {
	Body modrefinery.RefinedFileView
}

type SpaceRefineryStatusOutput struct {
	Body modrefinery.RefinerySpaceStatus
}

type ReindexSpaceFileInput struct {
	Slug string `path:"slug"`
	Body struct {
		Path  string `json:"path" minLength:"1"`
		Tier  string `json:"tier,omitempty"`
		Force bool   `json:"force,omitempty"`
		OCR   bool   `json:"ocr,omitempty"`
	}
}

type ReindexSpaceFileOutput struct {
	Status int
	Body   struct {
		Accepted       bool                      `json:"accepted"`
		RelPath        string                    `json:"rel_path"`
		RefineryStatus string                    `json:"refinery_status"`
		JobID          string                    `json:"job_id,omitempty"`
		Result         *modrefinery.RefineResult `json:"result,omitempty"`
	}
}

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "get-space-file-refined",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/files/refined",
		Summary:     "Read refined Markdown, Canonical IR v1, or indexed chunks for a space file",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *GetRefinedFileInput) (*GetRefinedFileOutput, error) {
		svc := h.refinery()
		if svc == nil {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "ext-refinery plugin is not active")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		view, err := svc.GetRefinedFile(ctx, sp.Slug, strings.TrimSpace(in.Path), strings.TrimSpace(in.Format))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &GetRefinedFileOutput{Body: *view}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-space-refinery-status",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/refinery/status",
		Summary:     "Get Refinery sidecar health and per-status file indexing counts for a space",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*SpaceRefineryStatusOutput, error) {
		svc := h.refinery()
		if svc == nil {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "ext-refinery plugin is not active")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		st, err := svc.GetRefineryStatus(ctx, sp.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &SpaceRefineryStatusOutput{Body: *st}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "reindex-space-file",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/files/reindex",
		Summary:       "Trigger KB refinery re-indexing for a space file (supports tier, force, and ocr options)",
		Tags:          []string{"Spaces"},
		DefaultStatus: http.StatusAccepted,
	}, func(ctx context.Context, in *ReindexSpaceFileInput) (*ReindexSpaceFileOutput, error) {
		svc := h.refinery()
		if svc == nil {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "ext-refinery plugin is not active")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		relPath := strings.TrimSpace(in.Body.Path)
		if relPath == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "path is required")
		}

		// When async PG job pool is available, enqueue onto refinery_fast / refinery_heavy and return 202 Accepted.
		if h.Jobs != nil {
			tierNorm := strings.ToLower(strings.TrimSpace(in.Body.Tier))
			queue := "refinery_fast"
			ext := strings.ToLower(filepath.Ext(relPath))
			if tierNorm == modrefinery.RefineryTier1Sidecar || tierNorm == modrefinery.RefineryTier2VLM || tierNorm == "tier1" || tierNorm == "tier2" || in.Body.OCR || ext == ".pdf" || ext == ".pptx" {
				queue = "refinery_heavy"
			}
			payload, _ := json.Marshal(map[string]any{
				"space_slug": sp.Slug,
				"space_id":   sp.ID,
				"rel_path":   relPath,
				"tier":       strings.TrimSpace(in.Body.Tier),
				"force":      in.Body.Force,
				"ocr":        in.Body.OCR,
			})
			enqCtx, cancelEnq := context.WithTimeout(ctx, 2*time.Second)
			job, enqErr := h.Jobs.Enqueue(enqCtx, platformjobs.JobInput{
				Queue:   queue,
				Kind:    "kb.refine_file",
				Payload: payload,
			})
			cancelEnq()
			if enqErr == nil || errors.Is(enqErr, platformjobs.ErrDuplicateJob) {
				jobID := ""
				if job != nil {
					jobID = job.ID
				}
				_ = svc.MarkFileQueued(ctx, sp.Slug, relPath, jobID)
				out := &ReindexSpaceFileOutput{Status: http.StatusAccepted}
				out.Body.Accepted = true
				out.Body.RelPath = relPath
				out.Body.RefineryStatus = modrefinery.RefineryStatusQueued
				out.Body.JobID = jobID
				return out, nil
			}
		}

		detailed, err := svc.RefineFileWithOptions(ctx, sp.Slug, relPath, modrefinery.RefineOptions{
			Tier:  strings.TrimSpace(in.Body.Tier),
			Force: in.Body.Force,
			OCR:   in.Body.OCR,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ReindexSpaceFileOutput{Status: http.StatusOK}
		out.Body.Accepted = true
		out.Body.RelPath = relPath
		if detailed != nil {
			out.Body.RefineryStatus = detailed.RefineryStatus
			if out.Body.RefineryStatus == "" {
				out.Body.RefineryStatus = modrefinery.RefineryStatusIndexed
			}
			if detailed.RefineResult != nil {
				out.Body.RelPath = detailed.RefineResult.RelPath
				out.Body.Result = detailed.RefineResult
			}
		}
		return out, nil
	})
}
