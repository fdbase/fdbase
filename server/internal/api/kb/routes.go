package kb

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
	"sync"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	modkb "github.com/fdbase/fdbase/server/internal/modules/kb"
	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	"github.com/fdbase/fdbase/server/internal/storage"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, modkb.ErrPortalNotFound):
			return http.StatusNotFound, "PORTAL_NOT_FOUND"
		case errors.Is(err, modkb.ErrPortalDocNotFound):
			return http.StatusNotFound, "PORTAL_DOC_NOT_FOUND"
		case errors.Is(err, modkb.ErrPortalLocked):
			return http.StatusUnauthorized, "PORTAL_LOCKED"
		case errors.Is(err, modkb.ErrPortalInvalidPassword):
			return http.StatusUnauthorized, "PORTAL_INVALID_PASSWORD"
		case errors.Is(err, modkb.ErrPortalRateLimited):
			return http.StatusTooManyRequests, "PORTAL_RATE_LIMITED"
		case errors.Is(err, modkb.ErrSpaceNotFound),
			errors.Is(err, modkb.ErrFileNotFound),
			errors.Is(err, modkb.ErrFolderNotFound),
			errors.Is(err, modkb.ErrGapNotFound),
			errors.Is(err, modkb.ErrProposalNotFound),
			errors.Is(err, modkb.ErrUploadNotFound),
			errors.Is(err, modkb.ErrSheetNotFound),
			errors.Is(err, modkb.ErrTermNotFound),
			errors.Is(err, modkb.ErrPolicyNotFound):
			return http.StatusNotFound, "NOT_FOUND"
		case errors.Is(err, modkb.ErrACLForbidden),
			errors.Is(err, modkb.ErrSelfApprovalBlocked):
			return http.StatusForbidden, "FORBIDDEN"
		case errors.Is(err, modkb.ErrPathConflict),
			errors.Is(err, modkb.ErrVersionConflict),
			errors.Is(err, modkb.ErrProposalConflict),
			errors.Is(err, modkb.ErrGovernanceConflict):
			return http.StatusConflict, "CONFLICT"
		case errors.Is(err, modkb.ErrApprovalsUnavailable),
			errors.Is(err, modkb.ErrTableWashUnavailable):
			return http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"
		case errors.Is(err, modkb.ErrDiskFull),
			errors.Is(err, modkb.ErrQuotaExceeded):
			return http.StatusInsufficientStorage, "STORAGE_FULL"
		case errors.Is(err, modkb.ErrTooLarge),
			errors.Is(err, modkb.ErrPartTooLarge):
			return http.StatusBadRequest, "PAYLOAD_TOO_LARGE"
		case errors.Is(err, modkb.ErrUnsupportedFormat):
			return http.StatusBadRequest, "UNSUPPORTED_FORMAT"
		case errors.Is(err, modkb.ErrPathEscape),
			errors.Is(err, modkb.ErrIsDir),
			errors.Is(err, modkb.ErrInvalidPath),
			errors.Is(err, modkb.ErrInvalidSpaceSlug),
			errors.Is(err, modkb.ErrInvalidPartIndex),
			errors.Is(err, modkb.ErrInvalidInput),
			errors.Is(err, modkb.ErrUploadIncomplete),
			errors.Is(err, modkb.ErrUploadSizeMismatch):
			return http.StatusBadRequest, "INVALID_INPUT"
		default:
			return 0, ""
		}
	})
}

// Handler exposes Layer 3 KB VFS and Search HTTP endpoints (zero dependency on ext-refinery).
type Handler struct {
	Auth            *auth.Service
	Store           storage.Store
	Audit           *coreops.AuditService
	Vault           *platformcrypto.Vault
	ExtRegistry             *registry.Registry
	Container               *extruntime.Container
	WireHub                 *extwire.Hub
	KBVFS                   *modkb.VFSService
	RefineryTrigger         contracts.RefineryTrigger
	KBSearch                *modkb.SearchService
	KBEmbedder              contracts.QueryEmbedder
	Jobs                    *platformjobs.WorkerPool
	TicketNow               func() time.Time
	CollabRevalidateInterval time.Duration
	CollabUpstreamResolver  func(ctx context.Context, claims CollabTicketClaims) (string, error)

	mu                sync.RWMutex
	ticketMu          sync.Mutex
	fallbackTicketKey []byte
	previewCache      *previewStreamCache
	collabHub         *collabRoomHub
	portalLimiter     *portalUnlockLimiter
}

// SetRefineryTrigger safely attaches or detaches the optional ext-refinery trigger callback.
func (h *Handler) SetRefineryTrigger(t contracts.RefineryTrigger) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.RefineryTrigger = t
	h.mu.Unlock()
}

func (h *Handler) refineryTrigger() contracts.RefineryTrigger {
	if h == nil {
		return nil
	}
	h.mu.RLock()
	t := h.RefineryTrigger
	h.mu.RUnlock()
	return t
}

// SetQueryEmbedder safely attaches or detaches the optional query embedder.
func (h *Handler) SetQueryEmbedder(e contracts.QueryEmbedder) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.KBEmbedder = e
	h.mu.Unlock()
}

func (h *Handler) queryEmbedder() contracts.QueryEmbedder {
	if h == nil {
		return nil
	}
	h.mu.RLock()
	e := h.KBEmbedder
	h.mu.RUnlock()
	return e
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(r chi.Router, mountStreaming httpx.StreamingMounter) {
	mountStreaming(http.MethodPut, "/api/v1/spaces/{slug}/uploads/{upload_id}/parts/{part}", h.handleUploadPart)
	mountStreaming(http.MethodGet, "/api/v1/spaces/{slug}/download", h.handleSpaceDownload)
	mountStreaming(http.MethodGet, "/api/v1/spaces/{slug}/files/preview-stream/{ticket}", h.handleSpacePreviewStreamGet)
	r.Get("/api/v1/ext/vfs-stream/{ticket}", h.handleExtVFSStreamGet)
	r.Put("/api/v1/ext/vfs-stream/{ticket}", h.handleExtVFSStreamPut)
	r.Put("/api/v1/ext/preview-stream/{ticket}", h.handleExtPreviewStreamPut)
	r.Get("/api/v1/ext/collab-channel/{ticket}", h.handleExtCollabChannelWS)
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
		File            *modkb.SpaceFile `json:"file"`
		RelPath         string           `json:"rel_path"`
		Name            string           `json:"name"`
		SizeBytes       int64            `json:"size_bytes"`
		SHA256          string           `json:"sha256"`
		RefineryStatus  string           `json:"refinery_status,omitempty"`
		RefineryWarning string           `json:"refinery_warning,omitempty"`
		ChunksIndexed   int              `json:"chunks_indexed,omitempty"`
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
		ContextScope    string   `json:"context_scope,omitempty" enum:",public,private,dm"`
	}
}

type GlobalKBSearchInput struct {
	Q     string `query:"q"`
	Space string `query:"space"`
	Limit int    `query:"limit" default:"10"`
}

type KBSearchOutput struct {
	Body struct {
		Query string            `json:"query"`
		Items []modkb.SearchHit `json:"items"`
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
		Space string            `json:"space"`
		Path  string            `json:"path"`
		Items []modkb.FileEntry `json:"items"`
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
	View string `query:"view,omitempty" doc:"Optional view mode: published or draft"`
}

type ReadSpaceFileOutput struct {
	Body modkb.FileContent
}

type WriteSpaceFileInput struct {
	Slug    string `path:"slug"`
	IfMatch string `header:"If-Match"`
	Body    struct {
		Path           string `json:"path" minLength:"1"`
		Content        string `json:"content"`
		ExpectedSHA256 string `json:"expected_sha256,omitempty"`
	}
}

type WriteSpaceFileOutput struct {
	Body modkb.FileEntry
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
	Body modkb.TreeListing
}

type SpaceTreeBatchInput struct {
	Slug string `path:"slug"`
	Body struct {
		Paths         []string `json:"paths"`
		IncludeCounts *bool    `json:"include_counts,omitempty"`
	}
}

type SpaceTreeBatchOutput struct {
	Body modkb.TreeBatchResult
}

type MoveSpaceEntryInput struct {
	Slug string `path:"slug"`
	Body struct {
		FromPath string `json:"from_path" minLength:"1"`
		ToPath   string `json:"to_path" minLength:"1"`
	}
}

type MoveSpaceEntryOutput struct {
	Body modkb.MoveEntryResult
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

type ListSpaceFileVersionsOutput struct {
	Body struct {
		Items []modkb.FileVersion `json:"items"`
	}
}

type ListSpaceTrashOutput struct {
	Body struct {
		Items []modkb.SpaceFile `json:"items"`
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
	Body modkb.SpaceFile
}

func (h *Handler) RegisterHuma(api huma.API) {
	h.registerKBRoutes(api)
	h.registerExternalDifyRoutes(api)
	h.registerSpaceRoutes(api)
	h.registerGovernanceRoutes(api)
	h.registerStorefrontRoutes(api)
	h.registerLivingRoutes(api)
	h.registerProposalRoutes(api)
	h.registerWashRoutes(api)
	h.registerPortalRoutes(api)
	h.registerScopedTicketRoutes(api)
	h.registerCollabChannelRoutes(api)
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
		if _, err := h.enforcePathACL(ctx, sp.ID, in.Body.Path, false, auth.PermWrite); err != nil {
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
		if _, err := h.enforcePathACL(ctx, sp.ID, sess.RelPath, false, auth.PermWrite); err != nil {
			return nil, err
		}
		file, err := h.KBVFS.CompleteUpload(ctx, in.UploadID, httpx.CurrentUserID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}

		var refineryStatus, refineryWarning string
		var chunksIndexed int
		if modkb.ShouldSkipRefineryPath(file.RelPath) {
			refineryStatus = "skipped"
		} else if trigger := h.refineryTrigger(); trigger != nil {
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
					_ = trigger.MarkFileQueued(ctx, sp.Slug, file.RelPath, jobID)
				} else {
					slog.Warn("failed to enqueue async refinery job; running sync fallback", "space", sp.Slug, "path", file.RelPath, "error", enqErr)
					if refRes, refErr := trigger.TriggerRefine(ctx, sp.Slug, file.RelPath, false); refErr != nil {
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
				if refRes, refErr := trigger.TriggerRefine(ctx, sp.Slug, file.RelPath, false); refErr != nil {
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
		effPerm, err := h.enforcePathACL(ctx, sp.ID, in.Path, false, auth.PermRead)
		if err != nil {
			return nil, err
		}
		prev, err := h.KBVFS.PreviewSheetForView(ctx, sp.Slug, in.Path, effPerm, "", in.Sheet, in.Offset, in.Limit)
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
			out.Body.Items = []modkb.SearchHit{}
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
		scope := strings.ToLower(strings.TrimSpace(in.Body.ContextScope))
		isExplicitPublic := scope == "public" && !strings.EqualFold(sp.Kind, "personal")
		searchIn := modkb.SearchInput{
			AllowedSpaceIDs: []string{sp.ID},
			Query:           q,
			SourceProviders: in.Body.SourceProviders,
			SourceKinds:     in.Body.SourceKinds,
			TopK:            topK,
		}
		if isExplicitPublic {
			// Red Team S3 + DECISIONS #20: explicit public search MUST narrow retrieval strictly to
			// public channel principals so restricted documents cannot form an existence oracle.
			searchIn.AllowedPrincipals = modkb.BuildPublicChannelPrincipals(sp.ID)
		}
		if emb := h.queryEmbedder(); emb != nil && q != "" {
			if vec, model, dim, ok := emb.EmbedQuery(ctx, httpx.CurrentOrgID(ctx), sp.ID, q); ok {
				searchIn.QueryEmbedding = vec
				searchIn.EmbeddingModel = model
				searchIn.EmbeddingDim = dim
			}
		}
		hits, err := h.KBSearch.Search(ctx, searchIn)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if isExplicitPublic {
			hits = h.filterSearchHitsForPublicChannel(ctx, sp.ID, hits)
		} else {
			hits = h.filterSearchHitsForCaller(ctx, hits)
		}
		if hits == nil {
			hits = []modkb.SearchHit{}
		}
		// Red Team S3: record zero-hit search gaps ONLY when caller explicitly passes context_scope="public"
		// in a non-personal space and search executed under BuildPublicChannelPrincipals.
		if isExplicitPublic && len(hits) == 0 && q != "" && h.KBVFS != nil {
			_, _ = h.KBVFS.RecordKnowledgeGap(ctx, modkb.RecordKnowledgeGapInput{
				OrgID:           sp.OrgID,
				SpaceID:         sp.ID,
				SpaceSlug:       sp.Slug,
				UserID:          httpx.CurrentUserID(ctx),
				Query:           q,
				Reason:          modkb.GapReasonZeroHit,
				IsPublicContext: true,
			})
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
			out.Body.Items = []modkb.SearchHit{}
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
			out.Body.Items = []modkb.SearchHit{}
			return out, nil
		}
		qStr := strings.TrimSpace(in.Q)
		searchIn := modkb.SearchInput{
			AllowedSpaceIDs: allowedIDs,
			Query:           qStr,
			TopK:            in.Limit,
		}
		if emb := h.queryEmbedder(); emb != nil && qStr != "" {
			scopeSpace := ""
			if len(allowedIDs) == 1 {
				scopeSpace = allowedIDs[0]
			}
			if vec, model, dim, ok := emb.EmbedQuery(ctx, httpx.CurrentOrgID(ctx), scopeSpace, qStr); ok {
				searchIn.QueryEmbedding = vec
				searchIn.EmbeddingModel = model
				searchIn.EmbeddingDim = dim
			}
		}
		hits, err := h.KBSearch.Search(ctx, searchIn)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		hits = h.filterSearchHitsForCaller(ctx, hits)
		if hits == nil {
			hits = []modkb.SearchHit{}
		}
		out := &KBSearchOutput{}
		out.Body.Query = strings.TrimSpace(in.Q)
		out.Body.Items = hits
		return out, nil
	})
}

func (h *Handler) handleUploadPart(w http.ResponseWriter, r *http.Request) {
	if h.KBVFS == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "kb vfs service unavailable")
		return
	}
	slug := chi.URLParam(r, "slug")
	uploadID := chi.URLParam(r, "upload_id")
	partStr := chi.URLParam(r, "part")
	rawPart, err := strconv.Atoi(partStr)
	if err != nil || rawPart < 1 {
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "invalid part number (must be >= 1)")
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
		httpx.WriteJSONStatusError(w, http.StatusForbidden, "upload session does not belong to space")
		return
	}
	if rawPart > sess.TotalParts {
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "part number exceeds total parts")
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
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "kb vfs service unavailable")
		return
	}
	slug := chi.URLParam(r, "slug")
	relPath := strings.TrimSpace(r.URL.Query().Get("path"))
	if relPath == "" {
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "path query parameter is required")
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
	effPerm, aclErr := h.enforcePathACL(r.Context(), sp.ID, relPath, false, auth.PermRead)
	if aclErr != nil {
		httpx.WriteHumaOrPlainErr(w, aclErr)
		return
	}
	if err := h.KBVFS.ServeDownloadForView(w, r, sp.Slug, relPath, effPerm); err != nil {
		httpx.WriteRawErr(w, err)
	}
}

func (h *Handler) registerSpaceRoutes(api huma.API) {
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
		caller, l1Perm := h.callerAndSpacePerm(ctx, sp.ID)
		listing, err := h.KBVFS.ListTreeChildrenForCaller(ctx, sp.Slug, in.Path, false, caller, l1Perm)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		items := make([]modkb.FileEntry, 0, len(listing.Entries))
		for _, e := range listing.Entries {
			items = append(items, modkb.FileEntry{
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
		caller, l1Perm := h.callerAndSpacePerm(ctx, sp.ID)
		listing, err := h.KBVFS.ListTreeChildrenForCaller(ctx, sp.Slug, in.Path, includeCounts, caller, l1Perm)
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
		caller, l1Perm := h.callerAndSpacePerm(ctx, sp.ID)
		res, err := h.KBVFS.ListTreeBatchForCaller(ctx, sp.Slug, in.Body.Paths, includeCounts, caller, l1Perm)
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
		fromPath := strings.TrimSpace(in.Body.FromPath)
		toPath := strings.TrimSpace(in.Body.ToPath)
		if err := h.enforceMoveACL(ctx, sp.ID, fromPath, toPath); err != nil {
			return nil, err
		}
		res, err := h.KBVFS.MoveEntry(ctx, sp.Slug, fromPath, toPath, httpx.CurrentUserID(ctx))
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
			if _, aclErr := h.enforcePathACL(ctx, sp.ID, p, false, auth.PermWrite); aclErr != nil {
				failed = append(failed, BatchEntryFailure{Path: p, Error: aclErr.Error()})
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
				if mvACLErr := h.enforceMoveACL(ctx, sp.ID, p, dst); mvACLErr != nil {
					opErr = mvACLErr
				} else {
					_, opErr = h.KBVFS.MoveEntry(ctx, sp.Slug, p, dst, actorID)
				}
			case "pin":
				_, _, opErr = h.KBVFS.SetEntryPinned(ctx, sp.Slug, p, "", true)
			case "unpin":
				_, _, opErr = h.KBVFS.SetEntryPinned(ctx, sp.Slug, p, "", false)
			case "reindex":
				trigger := h.refineryTrigger()
				if trigger == nil {
					opErr = errors.New("ext-refinery plugin is not active")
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
						_ = trigger.MarkFileQueued(ctx, sp.Slug, p, jobID)
					}
				} else {
					_, opErr = trigger.TriggerRefine(ctx, sp.Slug, p, true)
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
		pinPath := strings.TrimSpace(in.Body.Path)
		pinKind := strings.TrimSpace(in.Body.Kind)
		if _, err := h.enforcePathACL(ctx, sp.ID, pinPath, strings.EqualFold(pinKind, "folder"), auth.PermWrite); err != nil {
			return nil, err
		}
		normPath, pinned, err := h.KBVFS.SetEntryPinned(ctx, sp.Slug, pinPath, pinKind, in.Body.Pinned)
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
		if _, err := h.enforcePathACL(ctx, sp.ID, in.Body.Path, true, auth.PermWrite); err != nil {
			return nil, err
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
		targetPath := reqPath
		if resolvedPath, found := h.KBVFS.ResolveSpaceFilePathByID(ctx, sp.ID, reqPath); found {
			targetPath = resolvedPath
		}
		effPerm, aclErr := h.enforcePathACL(ctx, sp.ID, targetPath, false, auth.PermRead)
		if aclErr != nil {
			return nil, aclErr
		}
		fc, err := h.KBVFS.ReadTextFileForView(ctx, sp.Slug, targetPath, effPerm, in.View)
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
		if _, err := h.enforcePathACL(ctx, sp.ID, in.Body.Path, false, auth.PermWrite); err != nil {
			return nil, err
		}
		expectedSHA := strings.TrimSpace(in.Body.ExpectedSHA256)
		if expectedSHA == "" {
			expectedSHA = strings.TrimSpace(in.IfMatch)
		}
		sf, err := h.KBVFS.WriteFileWithExpectedSHA256(ctx, sp.Slug, in.Body.Path, []byte(in.Body.Content), "", httpx.CurrentUserID(ctx), expectedSHA)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if !modkb.ShouldSkipRefineryPath(sf.RelPath) {
			if trigger := h.refineryTrigger(); trigger != nil {
				_, _ = trigger.TriggerRefine(ctx, sp.Slug, sf.RelPath, false)
			}
		}
		return &WriteSpaceFileOutput{Body: modkb.FileEntry{
			Name:      filepath.Base(sf.RelPath),
			RelPath:   sf.RelPath,
			IsDir:     false,
			SizeBytes: sf.SizeBytes,
			MimeType:  sf.MimeType,
			SHA256:    sf.SHA256,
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
		if _, err := h.enforcePathACL(ctx, sp.ID, in.Path, false, auth.PermWrite); err != nil {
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
		if _, err := h.enforcePathACL(ctx, sp.ID, in.Path, false, auth.PermRead); err != nil {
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
		visible := make([]modkb.SpaceFile, 0, len(items))
		for _, item := range items {
			if _, aclErr := h.enforcePathACL(ctx, sp.ID, item.RelPath, false, auth.PermRead); aclErr == nil {
				visible = append(visible, item)
			}
		}
		out := &ListSpaceTrashOutput{}
		out.Body.Items = visible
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
		restoreTargets, rErr := h.KBVFS.ResolveRestoreTargetPaths(ctx, sp.ID, in.Body.FileID, in.Body.Path, in.Body.VersionID, in.Body.TrashBatchID)
		if rErr != nil {
			return nil, httpx.MapErr(rErr)
		}
		for _, targetPath := range restoreTargets {
			if _, aclErr := h.enforcePathACL(ctx, sp.ID, targetPath, false, auth.PermWrite); aclErr != nil {
				return nil, aclErr
			}
		}
		var sf *modkb.SpaceFile
		if batchID := strings.TrimSpace(in.Body.TrashBatchID); batchID != "" {
			batchRes, bErr := h.KBVFS.RestoreTrashBatch(ctx, sp.Slug, batchID, httpx.CurrentUserID(ctx))
			if bErr != nil {
				return nil, httpx.MapErr(bErr)
			}
			if trigger := h.refineryTrigger(); trigger != nil {
				for _, rf := range batchRes.Files {
					if modkb.ShouldSkipRefineryPath(rf.RelPath) {
						continue
					}
					if _, refErr := trigger.TriggerRefine(ctx, sp.Slug, rf.RelPath, false); refErr != nil {
						slog.Warn("failed to re-index batch-restored file", "space", sp.Slug, "path", rf.RelPath, "error", refErr)
					}
				}
			}
			if len(batchRes.Files) > 0 {
				sf = &batchRes.Files[0]
			} else {
				sf = &modkb.SpaceFile{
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
		if !modkb.ShouldSkipRefineryPath(sf.RelPath) {
			if trigger := h.refineryTrigger(); trigger != nil {
				if _, refErr := trigger.TriggerRefine(ctx, sp.Slug, sf.RelPath, false); refErr != nil {
					slog.Warn("failed to re-index restored file", "space", sp.Slug, "path", sf.RelPath, "error", refErr)
				}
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
		if err := h.enforceMoveACL(ctx, sp.ID, fromPath, toPath); err != nil {
			return nil, err
		}
		sf, err := h.KBVFS.MoveFile(ctx, sp.Slug, fromPath, toPath, httpx.CurrentUserID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &SpaceFileOutput{Body: *sf}, nil
	})
}
