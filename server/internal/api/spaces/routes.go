package spaces

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, kb.ErrSpaceNotFound),
			errors.Is(err, kb.ErrFileNotFound),
			errors.Is(err, kb.ErrUploadNotFound),
			errors.Is(err, kb.ErrSheetNotFound):
			return http.StatusNotFound, "NOT_FOUND"
		case errors.Is(err, kb.ErrPathConflict):
			return http.StatusConflict, "CONFLICT"
		case errors.Is(err, kb.ErrDiskFull),
			errors.Is(err, kb.ErrQuotaExceeded):
			return http.StatusInsufficientStorage, "STORAGE_FULL"
		case errors.Is(err, kb.ErrTooLarge),
			errors.Is(err, kb.ErrPartTooLarge):
			return http.StatusBadRequest, "PAYLOAD_TOO_LARGE"
		case errors.Is(err, kb.ErrUnsupportedFormat):
			return http.StatusBadRequest, "UNSUPPORTED_FORMAT"
		case errors.Is(err, kb.ErrPathEscape),
			errors.Is(err, kb.ErrIsDir),
			errors.Is(err, kb.ErrInvalidPath),
			errors.Is(err, kb.ErrInvalidSpaceSlug),
			errors.Is(err, kb.ErrInvalidPartIndex),
			errors.Is(err, kb.ErrInvalidInput),
			errors.Is(err, kb.ErrUploadIncomplete),
			errors.Is(err, kb.ErrUploadSizeMismatch),
			errors.Is(err, kb.ErrUnsafeRefineryURL):
			return http.StatusBadRequest, "INVALID_INPUT"
		case errors.Is(err, kb.ErrExternalRefineryFailed):
			return http.StatusBadGateway, "UPSTREAM_UNAVAILABLE"
		default:
			return 0, ""
		}
	})
}

// Handler exposes Spaces and KB VFS/Refinery/Search HTTP endpoints.
type Handler struct {
	Auth                *auth.Service
	Store               storage.Store
	Audit               *coreops.AuditService
	KBVFS               *kb.VFSService
	KBRefinery          *kb.RefineryService
	KBSearch            *kb.SearchService
	KBEmbedder          *kb.GatewayEmbedder
	Jobs                *platformjobs.WorkerPool
	SetSpaceModelPolicy func(ctx context.Context, spaceID, policy string) error
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(_ chi.Router, mountStreaming httpx.StreamingMounter) {
	mountStreaming(http.MethodPut, "/api/v1/spaces/{slug}/uploads/{upload_id}/parts/{part}", h.handleUploadPart)
	mountStreaming(http.MethodGet, "/api/v1/spaces/{slug}/download", h.handleSpaceDownload)
}

// --- KB / Space VFS Chunked Uploads, Preview & Search Schemas ---

type SpaceSlugPathInput struct {
	Slug string `path:"slug"`
}

type UploadInitInput struct {
	Slug string `path:"slug"`
	Body struct {
		Path      string `json:"path" minLength:"1"`
		SizeBytes int64  `json:"size_bytes,omitempty"`
		TotalSize int64  `json:"total_size,omitempty"`
		MimeType  string `json:"mime_type,omitempty"`
	}
}

type UploadInitOutput struct {
	Body struct {
		UploadID      string `json:"upload_id"`
		SpaceSlug     string `json:"space_slug"`
		RelPath       string `json:"rel_path"`
		TotalSize     int64  `json:"total_size"`
		PartSize      int64  `json:"part_size"`
		PartSizeBytes int64  `json:"part_size_bytes"`
		TotalParts    int    `json:"total_parts"`
		DiskWarning   bool   `json:"disk_warning,omitempty"`
	}
}

type UploadCompleteInput struct {
	Slug     string `path:"slug"`
	UploadID string `path:"upload_id"`
}

type UploadCompleteOutput struct {
	Body struct {
		File            *kb.SpaceFile `json:"file"`
		RelPath         string        `json:"rel_path"`
		Name            string        `json:"name"`
		SizeBytes       int64         `json:"size_bytes"`
		SHA256          string        `json:"sha256"`
		RefineryStatus  string        `json:"refinery_status,omitempty"`
		RefineryWarning string        `json:"refinery_warning,omitempty"`
		ChunksIndexed   int           `json:"chunks_indexed,omitempty"`
	}
}

type SheetPreviewInput struct {
	Slug   string `path:"slug"`
	Path   string `query:"path" minLength:"1"`
	Sheet  string `query:"sheet"`
	Offset int    `query:"offset" default:"0"`
	Limit  int    `query:"limit" default:"50"`
}

type SheetPreviewOutput struct {
	Body struct {
		SpaceSlug   string     `json:"space_slug"`
		RelPath     string     `json:"rel_path"`
		SheetName   string     `json:"sheet_name"`
		ActiveSheet string     `json:"active_sheet"`
		Sheets      []string   `json:"sheets"`
		Headers     []string   `json:"headers"`
		Rows        [][]string `json:"rows"`
		Offset      int        `json:"offset"`
		Limit       int        `json:"limit"`
		TotalRows   int        `json:"total_rows"`
		HasMore     bool       `json:"has_more"`
	}
}

type SpaceKBSearchInput struct {
	Slug string `path:"slug"`
	Body struct {
		Query           string   `json:"query,omitempty"`
		Q               string   `json:"q,omitempty"`
		TopK            int      `json:"top_k,omitempty"`
		Limit           int      `json:"limit,omitempty"`
		SourceProviders []string `json:"source_providers,omitempty"`
		SourceKinds     []string `json:"source_kinds,omitempty"`
	}
}

type GlobalKBSearchInput struct {
	Q     string `query:"q"`
	Space string `query:"space"`
	Limit int    `query:"limit" default:"10"`
}

type KBSearchOutput struct {
	Body struct {
		Query string         `json:"query"`
		Items []kb.SearchHit `json:"items"`
	}
}

// --- Spaces Schemas ---

type ListSpacesOutput struct {
	Body struct {
		Items []storage.Space `json:"items"`
	}
}

type CreateSpaceInput struct {
	Body struct {
		Slug        string `json:"slug" minLength:"2" maxLength:"49" doc:"URL and directory slug"`
		Name        string `json:"name" minLength:"1" maxLength:"100"`
		Kind        string `json:"kind,omitempty" default:"department" enum:"personal,department,enterprise,project"`
		Description string `json:"description,omitempty"`
		ModelPolicy string `json:"model_policy,omitempty" enum:",any,local_only"`
	}
}

type SpaceOutput struct {
	Body storage.Space
}

type SpaceDetailView struct {
	ID            string    `json:"id"`
	Slug          string    `json:"slug"`
	Name          string    `json:"name"`
	Kind          string    `json:"kind"`
	Description   string    `json:"description"`
	MountPath     string    `json:"mount_path"`
	ModelPolicy   string    `json:"model_policy,omitempty"`
	AllowCrossRef bool      `json:"allow_cross_ref"`
	CreatedAt     time.Time `json:"created_at"`
}

type SpaceDetailOutput struct {
	Body SpaceDetailView
}

type UpdateSpaceInput struct {
	Slug string `path:"slug"`
	Body struct {
		Name          *string `json:"name,omitempty"`
		Description   *string `json:"description,omitempty"`
		ModelPolicy   *string `json:"model_policy,omitempty" enum:",any,local_only"`
		AllowCrossRef *bool   `json:"allow_cross_ref,omitempty"`
	}
}

type ListSpaceFilesInput struct {
	Slug string `path:"slug"`
	Path string `query:"path"`
}

type ListSpaceFilesOutput struct {
	Body struct {
		Space string         `json:"space"`
		Path  string         `json:"path"`
		Items []kb.FileEntry `json:"items"`
	}
}

type CreateFolderInput struct {
	Slug string `path:"slug"`
	Body struct {
		Path string `json:"path" minLength:"1"`
	}
}

type CreateFolderOutput struct {
	Body struct {
		Path string `json:"path"`
	}
}

type SpaceFilePathInput struct {
	Slug string `path:"slug"`
	Path string `query:"path" minLength:"1"`
}

type ReadSpaceFileOutput struct {
	Body kb.FileContent
}

type WriteSpaceFileInput struct {
	Slug string `path:"slug"`
	Body struct {
		Path    string `json:"path" minLength:"1"`
		Content string `json:"content"`
	}
}

type WriteSpaceFileOutput struct {
	Body kb.FileEntry
}

type DeleteSpaceFileOutput struct {
	Body struct {
		Deleted      string `json:"deleted"`
		TrashBatchID string `json:"trash_batch_id,omitempty"`
		Kind         string `json:"kind,omitempty"`
		DeletedCount int    `json:"deleted_count,omitempty"`
	}
}

type SpaceTreeInput struct {
	Slug          string `path:"slug"`
	Path          string `query:"path"`
	IncludeCounts string `query:"include_counts" default:"true"`
}

type SpaceTreeOutput struct {
	Body kb.TreeListing
}

type SpaceTreeBatchInput struct {
	Slug string `path:"slug"`
	Body struct {
		Paths         []string `json:"paths"`
		IncludeCounts *bool    `json:"include_counts,omitempty"`
	}
}

type SpaceTreeBatchOutput struct {
	Body kb.TreeBatchResult
}

type MoveSpaceEntryInput struct {
	Slug string `path:"slug"`
	Body struct {
		FromPath string `json:"from_path" minLength:"1"`
		ToPath   string `json:"to_path" minLength:"1"`
	}
}

type MoveSpaceEntryOutput struct {
	Body kb.MoveEntryResult
}

type BatchSpaceEntriesInput struct {
	Slug string `path:"slug"`
	Body struct {
		Action    string   `json:"action" enum:"trash,move,reindex,pin,unpin"`
		Paths     []string `json:"paths" minItems:"1"`
		TargetDir string   `json:"target_dir,omitempty"`
	}
}

type BatchEntryFailure struct {
	Path  string `json:"path"`
	Error string `json:"error"`
}

type BatchSpaceEntriesOutput struct {
	Body struct {
		Action    string              `json:"action"`
		Succeeded []string            `json:"succeeded"`
		Failed    []BatchEntryFailure `json:"failed"`
	}
}

type PinSpaceEntryInput struct {
	Slug string `path:"slug"`
	Body struct {
		Path   string `json:"path" minLength:"1"`
		Kind   string `json:"kind,omitempty" enum:",file,folder"`
		Pinned bool   `json:"pinned"`
	}
}

type PinSpaceEntryOutput struct {
	Body struct {
		Path   string `json:"path"`
		Pinned bool   `json:"pinned"`
	}
}

type GetRefinedFileInput struct {
	Slug   string `path:"slug"`
	Path   string `query:"path" minLength:"1"`
	Format string `query:"format" default:"markdown" enum:"markdown,ir,chunks"`
}

type GetRefinedFileOutput struct {
	Body kb.RefinedFileView
}

type SpaceRefineryStatusOutput struct {
	Body kb.RefinerySpaceStatus
}

type ListSpaceFileVersionsOutput struct {
	Body struct {
		Items []kb.FileVersion `json:"items"`
	}
}

type ListSpaceTrashOutput struct {
	Body struct {
		Items []kb.SpaceFile `json:"items"`
	}
}

type RestoreSpaceFileInput struct {
	Slug string `path:"slug"`
	Body struct {
		FileID       string `json:"file_id,omitempty"`
		Path         string `json:"path,omitempty"`
		VersionID    string `json:"version_id,omitempty"`
		TrashBatchID string `json:"trash_batch_id,omitempty"`
	}
}

type MoveSpaceFileInput struct {
	Slug string `path:"slug"`
	Body struct {
		FromPath string `json:"from_path,omitempty"`
		Path     string `json:"path,omitempty"`
		ToPath   string `json:"to_path,omitempty"`
		NewPath  string `json:"new_path,omitempty"`
	}
}

type SpaceFileOutput struct {
	Body kb.SpaceFile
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
		Accepted       bool             `json:"accepted"`
		RelPath        string           `json:"rel_path"`
		RefineryStatus string           `json:"refinery_status"`
		JobID          string           `json:"job_id,omitempty"`
		Result         *kb.RefineResult `json:"result,omitempty"`
	}
}

func (h *Handler) RegisterHuma(api huma.API) {
	h.registerKBRoutes(api)
	h.registerSpaceRoutes(api)
}

func (h *Handler) registerKBRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID:   "init-space-upload",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/uploads/init",
		Summary:       "Initialize a 5MB-chunked resumable file upload session",
		Tags:          []string{"KB"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *UploadInitInput) (*UploadInitOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		totalSize := in.Body.SizeBytes
		if totalSize <= 0 {
			totalSize = in.Body.TotalSize
		}
		sess, err := h.KBVFS.InitUpload(ctx, sp.Slug, in.Body.Path, totalSize, in.Body.MimeType)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &UploadInitOutput{}
		out.Body.UploadID = sess.UploadID
		out.Body.SpaceSlug = sess.SpaceSlug
		out.Body.RelPath = sess.RelPath
		out.Body.TotalSize = sess.TotalSize
		out.Body.PartSize = sess.PartSizeBytes
		out.Body.PartSizeBytes = sess.PartSizeBytes
		out.Body.TotalParts = sess.TotalParts
		out.Body.DiskWarning = sess.DiskWarning
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "complete-space-upload",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/uploads/{upload_id}/complete",
		Summary:     "Merge uploaded parts atomically, record version, and index into KB",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *UploadCompleteInput) (*UploadCompleteOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		sess, err := h.KBVFS.GetUploadSession(ctx, in.UploadID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if (sess.SpaceID != "" && sess.SpaceID != sp.ID) || sess.SpaceSlug != sp.Slug {
			return nil, httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "upload session does not belong to space")
		}
		file, err := h.KBVFS.CompleteUpload(ctx, in.UploadID, httpx.CurrentUserID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}

		var refineryStatus, refineryWarning string
		var chunksIndexed int
		if h.KBRefinery != nil {
			ext := strings.ToLower(filepath.Ext(file.RelPath))
			isHeavy := file.SizeBytes > 512*1024 || ext == ".pdf" || ext == ".docx" || ext == ".pptx" || ext == ".xlsx"
			if isHeavy && h.Jobs != nil {
				payload, _ := json.Marshal(map[string]any{
					"space_slug": sp.Slug,
					"space_id":   sp.ID,
					"rel_path":   file.RelPath,
					"file_id":    file.ID,
				})
				enqCtx, cancelEnq := context.WithTimeout(ctx, 2*time.Second)
				job, enqErr := h.Jobs.Enqueue(enqCtx, platformjobs.JobInput{
					Queue:     "refinery_heavy",
					Kind:      "kb.refine_file",
					Payload:   payload,
					DedupeKey: fmt.Sprintf("refine:%s:%s:%s", sp.Slug, file.RelPath, file.SHA256),
				})
				cancelEnq()
				if enqErr == nil || errors.Is(enqErr, platformjobs.ErrDuplicateJob) {
					refineryStatus = "queued"
					jobID := ""
					if job != nil {
						jobID = job.ID
					}
					_ = h.KBRefinery.MarkFileQueued(ctx, sp.Slug, file.RelPath, jobID)
				} else {
					slog.Warn("failed to enqueue async refinery job; running sync fallback", "space", sp.Slug, "path", file.RelPath, "error", enqErr)
					if refRes, refErr := h.KBRefinery.RefineFileDetailed(ctx, sp.Slug, file.RelPath); refErr != nil {
						refineryStatus = "warning"
						refineryWarning = refErr.Error()
						slog.Warn("sync refinery failed after upload", "space", sp.Slug, "path", file.RelPath, "error", refErr)
					} else if refRes != nil {
						refineryStatus = refRes.RefineryStatus
						if refineryStatus == "" {
							refineryStatus = "indexed"
						}
						chunksIndexed = refRes.ChunksIndexed
					}
				}
			} else {
				if refRes, refErr := h.KBRefinery.RefineFileDetailed(ctx, sp.Slug, file.RelPath); refErr != nil {
					refineryStatus = "warning"
					refineryWarning = refErr.Error()
					slog.Warn("kb refinery failed after upload", "space", sp.Slug, "path", file.RelPath, "error", refErr)
				} else if refRes != nil {
					refineryStatus = refRes.RefineryStatus
					if refineryStatus == "" {
						refineryStatus = "indexed"
					}
					chunksIndexed = refRes.ChunksIndexed
				}
			}
		}

		out := &UploadCompleteOutput{}
		out.Body.File = file
		out.Body.RelPath = file.RelPath
		out.Body.Name = filepath.Base(file.RelPath)
		out.Body.SizeBytes = file.SizeBytes
		out.Body.SHA256 = file.SHA256
		out.Body.RefineryStatus = refineryStatus
		out.Body.RefineryWarning = refineryWarning
		out.Body.ChunksIndexed = chunksIndexed
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "preview-space-sheet",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/preview/sheet",
		Summary:     "Streaming paginated JSON preview of an Excel (.xlsx) workbook",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *SheetPreviewInput) (*SheetPreviewOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		prev, err := h.KBVFS.PreviewSheet(ctx, sp.Slug, in.Path, in.Sheet, in.Offset, in.Limit)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &SheetPreviewOutput{}
		out.Body.SpaceSlug = prev.SpaceSlug
		out.Body.RelPath = prev.RelPath
		out.Body.SheetName = prev.SheetName
		out.Body.ActiveSheet = prev.SheetName
		out.Body.Sheets = prev.Sheets
		out.Body.Headers = prev.Headers
		out.Body.Rows = prev.Rows
		out.Body.Offset = prev.Offset
		out.Body.Limit = prev.Limit
		out.Body.TotalRows = prev.TotalRows
		out.Body.HasMore = prev.HasMore
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "search-space-kb",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/kb/search",
		Summary:     "Permission-first dual-track FTS/RRF hybrid search inside a space",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *SpaceKBSearchInput) (*KBSearchOutput, error) {
		if h.KBSearch == nil {
			out := &KBSearchOutput{}
			out.Body.Items = []kb.SearchHit{}
			return out, nil
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		q := strings.TrimSpace(in.Body.Query)
		if q == "" {
			q = strings.TrimSpace(in.Body.Q)
		}
		topK := in.Body.TopK
		if topK <= 0 {
			topK = in.Body.Limit
		}
		searchIn := kb.SearchInput{
			AllowedSpaceIDs: []string{sp.ID},
			Query:           q,
			SourceProviders: in.Body.SourceProviders,
			SourceKinds:     in.Body.SourceKinds,
			TopK:            topK,
		}
		if h.KBEmbedder != nil && q != "" {
			if vec, model, dim, ok := h.KBEmbedder.EmbedQuery(ctx, httpx.CurrentOrgID(ctx), sp.ID, q); ok {
				searchIn.QueryEmbedding = vec
				searchIn.EmbeddingModel = model
				searchIn.EmbeddingDim = dim
			}
		}
		hits, err := h.KBSearch.Search(ctx, searchIn)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if hits == nil {
			hits = []kb.SearchHit{}
		}
		out := &KBSearchOutput{}
		out.Body.Query = q
		out.Body.Items = hits
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "search-global-kb",
		Method:      http.MethodGet,
		Path:        "/api/v1/kb/search",
		Summary:     "Permission-first KB search across allowed spaces (CLI friendly)",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *GlobalKBSearchInput) (*KBSearchOutput, error) {
		if h.KBSearch == nil {
			out := &KBSearchOutput{}
			out.Body.Query = strings.TrimSpace(in.Q)
			out.Body.Items = []kb.SearchHit{}
			return out, nil
		}
		var allowedIDs []string
		if slug := strings.TrimSpace(in.Space); slug != "" {
			sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), slug)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
				return nil, err
			}
			allowedIDs = []string{sp.ID}
		} else {
			spList, err := httpx.ListAccessibleSpaces(ctx, h.Auth, h.Store, auth.PermRead)
			if err != nil {
				return nil, err
			}
			allowedIDs = make([]string, 0, len(spList))
			for _, sp := range spList {
				allowedIDs = append(allowedIDs, sp.ID)
			}
		}
		if len(allowedIDs) == 0 {
			out := &KBSearchOutput{}
			out.Body.Query = strings.TrimSpace(in.Q)
			out.Body.Items = []kb.SearchHit{}
			return out, nil
		}
		qStr := strings.TrimSpace(in.Q)
		searchIn := kb.SearchInput{
			AllowedSpaceIDs: allowedIDs,
			Query:           qStr,
			TopK:            in.Limit,
		}
		if h.KBEmbedder != nil && qStr != "" {
			scopeSpace := ""
			if len(allowedIDs) == 1 {
				scopeSpace = allowedIDs[0]
			}
			if vec, model, dim, ok := h.KBEmbedder.EmbedQuery(ctx, httpx.CurrentOrgID(ctx), scopeSpace, qStr); ok {
				searchIn.QueryEmbedding = vec
				searchIn.EmbeddingModel = model
				searchIn.EmbeddingDim = dim
			}
		}
		hits, err := h.KBSearch.Search(ctx, searchIn)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if hits == nil {
			hits = []kb.SearchHit{}
		}
		out := &KBSearchOutput{}
		out.Body.Query = strings.TrimSpace(in.Q)
		out.Body.Items = hits
		return out, nil
	})
}

func (h *Handler) handleUploadPart(w http.ResponseWriter, r *http.Request) {
	if h.KBVFS == nil {
		http.Error(w, "kb vfs service unavailable", http.StatusServiceUnavailable)
		return
	}
	slug := chi.URLParam(r, "slug")
	uploadID := chi.URLParam(r, "upload_id")
	partStr := chi.URLParam(r, "part")
	rawPart, err := strconv.Atoi(partStr)
	if err != nil || rawPart < 1 {
		http.Error(w, "invalid part number (must be >= 1)", http.StatusBadRequest)
		return
	}

	sp, err := h.Store.GetSpaceBySlug(r.Context(), httpx.CurrentOrgID(r.Context()), slug)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	if permErr := httpx.CheckSpacePermission(r.Context(), h.Auth, sp.ID, auth.PermWrite); permErr != nil {
		httpx.WriteHumaOrPlainErr(w, permErr)
		return
	}

	sess, err := h.KBVFS.GetUploadSession(r.Context(), uploadID)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	if (sess.SpaceID != "" && sess.SpaceID != sp.ID) || sess.SpaceSlug != sp.Slug {
		http.Error(w, "upload session does not belong to space", http.StatusForbidden)
		return
	}
	if rawPart > sess.TotalParts {
		http.Error(w, "part number exceeds total parts", http.StatusBadRequest)
		return
	}

	uploaded, err := h.KBVFS.UploadPart(r.Context(), uploadID, rawPart-1, r.Body)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(uploaded)
}

func (h *Handler) handleSpaceDownload(w http.ResponseWriter, r *http.Request) {
	if h.KBVFS == nil {
		http.Error(w, "kb vfs service unavailable", http.StatusServiceUnavailable)
		return
	}
	slug := chi.URLParam(r, "slug")
	relPath := strings.TrimSpace(r.URL.Query().Get("path"))
	if relPath == "" {
		http.Error(w, "path query parameter is required", http.StatusBadRequest)
		return
	}
	sp, err := h.Store.GetSpaceBySlug(r.Context(), httpx.CurrentOrgID(r.Context()), slug)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	if permErr := httpx.CheckSpacePermission(r.Context(), h.Auth, sp.ID, auth.PermRead); permErr != nil {
		httpx.WriteHumaOrPlainErr(w, permErr)
		return
	}
	if err := h.KBVFS.ServeDownload(w, r, sp.Slug, relPath); err != nil {
		httpx.WriteRawErr(w, err)
	}
}

func (h *Handler) registerSpaceRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-spaces",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces",
		Summary:     "List workspace spaces",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, _ *struct{}) (*ListSpacesOutput, error) {
		items, err := httpx.ListAccessibleSpaces(ctx, h.Auth, h.Store, auth.PermRead)
		if err != nil {
			return nil, err
		}
		if items == nil {
			items = []storage.Space{}
		}
		out := &ListSpacesOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces",
		Summary:       "Create a workspace space",
		Tags:          []string{"Spaces"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateSpaceInput) (*SpaceOutput, error) {
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		kind := strings.TrimSpace(in.Body.Kind)
		if kind == "" {
			kind = "department"
		}
		sp, err := h.Store.CreateSpace(ctx, storage.CreateSpaceInput{
			OrgID:       p.Org.ID,
			OwnerID:     p.User.ID,
			Slug:        in.Body.Slug,
			Name:        in.Body.Name,
			Kind:        kind,
			Description: in.Body.Description,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		modelPolicy := "any"
		if mp := strings.TrimSpace(in.Body.ModelPolicy); mp == "local_only" && h.SetSpaceModelPolicy != nil {
			if err := h.SetSpaceModelPolicy(ctx, sp.ID, mp); err != nil {
				return nil, httpx.MapErr(err)
			}
			modelPolicy = mp
		}
		if h.KBVFS != nil {
			if _, err := h.KBVFS.EnsureSpaceRootForMount(sp.MountPath, sp.OrgID, sp.ID, sp.Slug, sp.Name, sp.Description); err != nil {
				return nil, httpx.NewCodedError(http.StatusInternalServerError, "INTERNAL_ERROR", "failed to initialize space directory: "+err.Error())
			}
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      sp.OrgID,
			SpaceID:    sp.ID,
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "space.created",
			TargetType: "space",
			TargetID:   sp.ID,
			Detail: map[string]any{
				"slug":         sp.Slug,
				"name":         sp.Name,
				"kind":         sp.Kind,
				"model_policy": modelPolicy,
			},
			IPAddr: httpx.MetaFromContext(ctx).ClientIP,
		})
		return &SpaceOutput{Body: sp}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-space",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}",
		Summary:     "Get workspace space metadata including model_policy and allow_cross_ref",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*SpaceDetailOutput, error) {
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		view := SpaceDetailView{
			ID:          sp.ID,
			Slug:        sp.Slug,
			Name:        sp.Name,
			Kind:        sp.Kind,
			Description: sp.Description,
			MountPath:   sp.MountPath,
			ModelPolicy: "any",
			CreatedAt:   sp.CreatedAt,
		}
		if ext, ok := h.Store.(storage.ExtendedStore); ok {
			if detail, dErr := ext.GetSpaceDetail(ctx, sp.ID); dErr == nil {
				view.ModelPolicy = detail.ModelPolicy
				view.AllowCrossRef = detail.AllowCrossRef
			}
		}
		return &SpaceDetailOutput{Body: view}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-space",
		Method:      http.MethodPatch,
		Path:        "/api/v1/spaces/{slug}",
		Summary:     "Update workspace space name, description, model_policy, or allow_cross_ref",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *UpdateSpaceInput) (*SpaceDetailOutput, error) {
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermAdmin); err != nil {
			return nil, err
		}
		ext, ok := h.Store.(storage.ExtendedStore)
		if !ok {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "space update requires PostgreSQL backend")
		}
		prevPolicy := ""
		if prevDetail, pErr := ext.GetSpaceDetail(ctx, sp.ID); pErr == nil {
			prevPolicy = prevDetail.ModelPolicy
		}
		detail, err := ext.UpdateSpace(ctx, sp.ID, storage.UpdateSpaceInput{
			Name:          in.Body.Name,
			Description:   in.Body.Description,
			ModelPolicy:   in.Body.ModelPolicy,
			AllowCrossRef: in.Body.AllowCrossRef,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		auditAction := "space.updated"
		if in.Body.ModelPolicy != nil && strings.TrimSpace(*in.Body.ModelPolicy) != "" {
			auditAction = "space.model_policy_updated"
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      httpx.CurrentOrgID(ctx),
			SpaceID:    detail.ID,
			ActorType:  "user",
			ActorID:    httpx.CurrentUserID(ctx),
			Action:     auditAction,
			TargetType: "space",
			TargetID:   detail.ID,
			Detail: map[string]any{
				"slug":                  detail.Slug,
				"name":                  detail.Name,
				"previous_model_policy": prevPolicy,
				"model_policy":          detail.ModelPolicy,
				"allow_cross_ref":       detail.AllowCrossRef,
			},
			IPAddr: httpx.MetaFromContext(ctx).ClientIP,
		})
		view := SpaceDetailView{
			ID:            detail.ID,
			Slug:          detail.Slug,
			Name:          detail.Name,
			Kind:          detail.Kind,
			Description:   detail.Description,
			MountPath:     detail.MountPath,
			ModelPolicy:   detail.ModelPolicy,
			AllowCrossRef: detail.AllowCrossRef,
			CreatedAt:     detail.CreatedAt,
		}
		return &SpaceDetailOutput{Body: view}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-space",
		Method:      http.MethodDelete,
		Path:        "/api/v1/spaces/{slug}",
		Summary:     "Delete a non-default workspace space (owner or admin only)",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*httpx.DeletedOutput, error) {
		if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
			return nil, err
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		slug := strings.TrimSpace(in.Slug)
		if slug == "org-all" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "cannot delete the default org-all space")
		}
		orgID := httpx.CurrentOrgID(ctx)
		sp, err := h.Store.GetSpaceBySlug(ctx, orgID, slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		ext, ok := h.Store.(storage.ExtendedStore)
		if !ok {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "space deletion requires PostgreSQL backend")
		}
		if err := ext.DeleteSpace(ctx, sp.ID, orgID); err != nil {
			if errors.Is(err, storage.ErrNotFound) {
				return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "space not found")
			}
			return nil, httpx.MapErr(err)
		}
		if h.Auth != nil {
			h.Auth.InvalidateSpace(sp.ID)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      orgID,
			SpaceID:    sp.ID,
			ActorType:  "user",
			ActorID:    httpx.CurrentUserID(ctx),
			Action:     "space.deleted",
			TargetType: "space",
			TargetID:   sp.ID,
			Detail: map[string]any{
				"slug": sp.Slug,
				"name": sp.Name,
			},
			IPAddr: httpx.MetaFromContext(ctx).ClientIP,
		})
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = sp.Slug
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-space-files",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/files",
		Summary:     "List files inside a space directory",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *ListSpaceFilesInput) (*ListSpaceFilesOutput, error) {
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		listing, err := h.KBVFS.ListTreeChildren(ctx, sp.Slug, in.Path, false)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		items := make([]kb.FileEntry, 0, len(listing.Entries))
		for _, e := range listing.Entries {
			items = append(items, kb.FileEntry{
				Name:      e.Name,
				RelPath:   e.RelPath,
				IsDir:     e.IsDir,
				SizeBytes: e.SizeBytes,
				MimeType:  e.MimeType,
				UpdatedAt: e.UpdatedAt,
			})
		}
		out := &ListSpaceFilesOutput{}
		out.Body.Space = sp.Slug
		out.Body.Path = listing.Path
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-space-tree",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/tree",
		Summary:     "List unified directory tree children merging space_folders, space_files (including uncached cloud files), and os.Root",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceTreeInput) (*SpaceTreeOutput, error) {
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		includeCounts := true
		if strings.EqualFold(strings.TrimSpace(in.IncludeCounts), "false") || strings.TrimSpace(in.IncludeCounts) == "0" {
			includeCounts = false
		}
		listing, err := h.KBVFS.ListTreeChildren(ctx, sp.Slug, in.Path, includeCounts)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &SpaceTreeOutput{Body: *listing}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "batch-space-tree",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/tree/batch",
		Summary:     "Batch-load children for multiple expanded directories in a single request",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceTreeBatchInput) (*SpaceTreeBatchOutput, error) {
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		includeCounts := true
		if in.Body.IncludeCounts != nil {
			includeCounts = *in.Body.IncludeCounts
		}
		res, err := h.KBVFS.ListTreeBatch(ctx, sp.Slug, in.Body.Paths, includeCounts)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &SpaceTreeBatchOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "move-space-entry",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/entries/move",
		Summary:     "Atomically move or rename a file or folder (with cycle detection, subtree rewrite, and backlink event)",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *MoveSpaceEntryInput) (*MoveSpaceEntryOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		res, err := h.KBVFS.MoveEntry(ctx, sp.Slug, strings.TrimSpace(in.Body.FromPath), strings.TrimSpace(in.Body.ToPath), httpx.CurrentUserID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &MoveSpaceEntryOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "batch-space-entries",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/entries/batch",
		Summary:     "Run batch operations (trash, move, reindex, pin, unpin) across multiple space entries",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *BatchSpaceEntriesInput) (*BatchSpaceEntriesOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		action := strings.ToLower(strings.TrimSpace(in.Body.Action))
		switch action {
		case "trash", "move", "reindex", "pin", "unpin":
		default:
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "action must be one of: trash, move, reindex, pin, unpin")
		}
		if len(in.Body.Paths) == 0 {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "paths must not be empty")
		}

		actorID := httpx.CurrentUserID(ctx)
		targetDir := strings.Trim(strings.TrimSpace(in.Body.TargetDir), "/")
		succeeded := make([]string, 0, len(in.Body.Paths))
		failed := make([]BatchEntryFailure, 0)

		for _, rawPath := range in.Body.Paths {
			p := strings.TrimSpace(rawPath)
			if p == "" {
				continue
			}
			var opErr error
			switch action {
			case "trash":
				_, opErr = h.KBVFS.SoftDeleteEntry(ctx, sp.Slug, p, actorID)
			case "move":
				base := path.Base(strings.Trim(strings.ReplaceAll(p, "\\", "/"), "/"))
				dst := base
				if targetDir != "" {
					dst = targetDir + "/" + base
				}
				_, opErr = h.KBVFS.MoveEntry(ctx, sp.Slug, p, dst, actorID)
			case "pin":
				_, _, opErr = h.KBVFS.SetEntryPinned(ctx, sp.Slug, p, "", true)
			case "unpin":
				_, _, opErr = h.KBVFS.SetEntryPinned(ctx, sp.Slug, p, "", false)
			case "reindex":
				if h.KBRefinery == nil {
					opErr = errors.New("kb refinery service unavailable")
				} else if h.Jobs != nil {
					payload, _ := json.Marshal(map[string]any{
						"space_slug": sp.Slug,
						"space_id":   sp.ID,
						"rel_path":   p,
						"force":      true,
					})
					job, enqErr := h.Jobs.Enqueue(ctx, platformjobs.JobInput{
						Queue:   "refinery_fast",
						Kind:    "kb.refine_file",
						Payload: payload,
					})
					if enqErr != nil && !errors.Is(enqErr, platformjobs.ErrDuplicateJob) {
						opErr = enqErr
					} else {
						jobID := ""
						if job != nil {
							jobID = job.ID
						}
						_ = h.KBRefinery.MarkFileQueued(ctx, sp.Slug, p, jobID)
					}
				} else {
					_, opErr = h.KBRefinery.RefineFileWithOptions(ctx, sp.Slug, p, kb.RefineOptions{Force: true})
				}
			}
			if opErr != nil {
				failed = append(failed, BatchEntryFailure{Path: p, Error: opErr.Error()})
			} else {
				succeeded = append(succeeded, p)
			}
		}

		out := &BatchSpaceEntriesOutput{}
		out.Body.Action = action
		out.Body.Succeeded = succeeded
		out.Body.Failed = failed
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "pin-space-entry",
		Method:      http.MethodPatch,
		Path:        "/api/v1/spaces/{slug}/entries/pin",
		Summary:     "Pin or unpin a file or folder in the space quick-access sidebar",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *PinSpaceEntryInput) (*PinSpaceEntryOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		normPath, pinned, err := h.KBVFS.SetEntryPinned(ctx, sp.Slug, strings.TrimSpace(in.Body.Path), strings.TrimSpace(in.Body.Kind), in.Body.Pinned)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &PinSpaceEntryOutput{}
		out.Body.Path = normPath
		out.Body.Pinned = pinned
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space-folder",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/folders",
		Summary:       "Create folder inside a space",
		Tags:          []string{"Spaces"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateFolderInput) (*CreateFolderOutput, error) {
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		folder, err := h.KBVFS.CreateFolder(ctx, sp.Slug, in.Body.Path)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &CreateFolderOutput{}
		out.Body.Path = folder.RelPath
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "read-space-file",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/file",
		Summary:     "Read text file content inside a space",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceFilePathInput) (*ReadSpaceFileOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		reqPath := strings.TrimSpace(in.Path)
		fc, err := h.KBVFS.ReadTextFile(ctx, sp.Slug, reqPath)
		if err != nil {
			if ext, ok := h.Store.(storage.ExtendedStore); ok {
				if resolvedPath, found := ext.ResolveSpaceFilePathByID(ctx, sp.ID, reqPath); found {
					fc, err = h.KBVFS.ReadTextFile(ctx, sp.Slug, resolvedPath)
				}
			}
		}
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ReadSpaceFileOutput{Body: fc}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "write-space-file",
		Method:      http.MethodPut,
		Path:        "/api/v1/spaces/{slug}/file",
		Summary:     "Create or update a text file inside a space",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *WriteSpaceFileInput) (*WriteSpaceFileOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		sf, err := h.KBVFS.WriteFile(ctx, sp.Slug, in.Body.Path, []byte(in.Body.Content), "", httpx.CurrentUserID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.KBRefinery != nil {
			_, _ = h.KBRefinery.RefineFile(ctx, sp.Slug, sf.RelPath)
		}
		return &WriteSpaceFileOutput{Body: kb.FileEntry{
			Name:      filepath.Base(sf.RelPath),
			RelPath:   sf.RelPath,
			IsDir:     false,
			SizeBytes: sf.SizeBytes,
			MimeType:  sf.MimeType,
			UpdatedAt: sf.UpdatedAt,
		}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-space-file",
		Method:      http.MethodDelete,
		Path:        "/api/v1/spaces/{slug}/file",
		Summary:     "Delete a file or folder inside a space",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceFilePathInput) (*DeleteSpaceFileOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		res, err := h.KBVFS.SoftDeleteEntry(ctx, sp.Slug, in.Path, httpx.CurrentUserID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &DeleteSpaceFileOutput{}
		out.Body.Deleted = res.RelPath
		out.Body.TrashBatchID = res.TrashBatchID
		out.Body.Kind = res.Kind
		out.Body.DeletedCount = res.DeletedCount
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-space-file-versions",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/files/versions",
		Summary:     "List version history for a file inside a space",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceFilePathInput) (*ListSpaceFileVersionsOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "kb vfs service requires PostgreSQL backend")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := h.KBVFS.ListFileVersions(ctx, sp.Slug, in.Path)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ListSpaceFileVersionsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-space-trashed-files",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/files/trash",
		Summary:     "List soft-deleted files in a space's trash",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*ListSpaceTrashOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "kb vfs service requires PostgreSQL backend")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := h.KBVFS.ListTrashedFiles(ctx, sp.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ListSpaceTrashOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "restore-space-file",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/files/restore",
		Summary:     "Restore a soft-deleted file from space trash (by file_id/path) or roll back to a historical version_id",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *RestoreSpaceFileInput) (*SpaceFileOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "kb vfs service requires PostgreSQL backend")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		var sf *kb.SpaceFile
		if batchID := strings.TrimSpace(in.Body.TrashBatchID); batchID != "" {
			batchRes, bErr := h.KBVFS.RestoreTrashBatch(ctx, sp.Slug, batchID, httpx.CurrentUserID(ctx))
			if bErr != nil {
				return nil, httpx.MapErr(bErr)
			}
			if h.KBRefinery != nil {
				for _, rf := range batchRes.Files {
					if _, refErr := h.KBRefinery.RefineFile(ctx, sp.Slug, rf.RelPath); refErr != nil {
						slog.Warn("failed to re-index batch-restored file", "space", sp.Slug, "path", rf.RelPath, "error", refErr)
					}
				}
			}
			if len(batchRes.Files) > 0 {
				sf = &batchRes.Files[0]
			} else {
				sf = &kb.SpaceFile{
					SpaceID:      sp.ID,
					SpaceSlug:    sp.Slug,
					TrashBatchID: batchRes.TrashBatchID,
				}
			}
			return &SpaceFileOutput{Body: *sf}, nil
		} else if vid := strings.TrimSpace(in.Body.VersionID); vid != "" {
			sf, err = h.KBVFS.RestoreFileVersion(ctx, sp.Slug, vid, strings.TrimSpace(in.Body.Path), httpx.CurrentUserID(ctx))
		} else {
			target := strings.TrimSpace(in.Body.FileID)
			if target == "" {
				target = strings.TrimSpace(in.Body.Path)
			}
			if target == "" {
				return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "trash_batch_id, version_id, file_id, or path is required")
			}
			sf, err = h.KBVFS.RestoreFile(ctx, sp.Slug, target, httpx.CurrentUserID(ctx))
		}
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.KBRefinery != nil {
			if _, refErr := h.KBRefinery.RefineFile(ctx, sp.Slug, sf.RelPath); refErr != nil {
				slog.Warn("failed to re-index restored file", "space", sp.Slug, "path", sf.RelPath, "error", refErr)
			}
		}
		return &SpaceFileOutput{Body: *sf}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "move-space-file",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/files/move",
		Summary:     "Rename or move an active file within a space",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *MoveSpaceFileInput) (*SpaceFileOutput, error) {
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "kb vfs service requires PostgreSQL backend")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		fromPath := strings.TrimSpace(in.Body.FromPath)
		if fromPath == "" {
			fromPath = strings.TrimSpace(in.Body.Path)
		}
		toPath := strings.TrimSpace(in.Body.ToPath)
		if toPath == "" {
			toPath = strings.TrimSpace(in.Body.NewPath)
		}
		if fromPath == "" || toPath == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "from_path and to_path are required")
		}
		sf, err := h.KBVFS.MoveFile(ctx, sp.Slug, fromPath, toPath, httpx.CurrentUserID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &SpaceFileOutput{Body: *sf}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-space-file-refined",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/files/refined",
		Summary:     "Read refined Markdown, Canonical IR v1, or indexed chunks for a space file",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *GetRefinedFileInput) (*GetRefinedFileOutput, error) {
		if h.KBRefinery == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb refinery service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		view, err := h.KBRefinery.GetRefinedFile(ctx, sp.Slug, strings.TrimSpace(in.Path), strings.TrimSpace(in.Format))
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
		if h.KBRefinery == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb refinery service unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		st, err := h.KBRefinery.GetRefineryStatus(ctx, sp.Slug)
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
		if h.KBRefinery == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb refinery service unavailable")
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
			if tierNorm == kb.RefineryTier1Sidecar || tierNorm == kb.RefineryTier2VLM || tierNorm == "tier1" || tierNorm == "tier2" || in.Body.OCR || ext == ".pdf" || ext == ".pptx" {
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
				_ = h.KBRefinery.MarkFileQueued(ctx, sp.Slug, relPath, jobID)
				out := &ReindexSpaceFileOutput{Status: http.StatusAccepted}
				out.Body.Accepted = true
				out.Body.RelPath = relPath
				out.Body.RefineryStatus = kb.RefineryStatusQueued
				out.Body.JobID = jobID
				return out, nil
			}
		}

		detailed, err := h.KBRefinery.RefineFileWithOptions(ctx, sp.Slug, relPath, kb.RefineOptions{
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
				out.Body.RefineryStatus = kb.RefineryStatusIndexed
			}
			if detailed.RefineResult != nil {
				out.Body.RelPath = detailed.RefineResult.RelPath
				out.Body.Result = detailed.RefineResult
			}
		}
		return out, nil
	})
}
