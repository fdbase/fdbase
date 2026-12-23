package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/cloudassets"
	"github.com/realchendahuang/fdbase/server/internal/modules/gitkb"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/spaces"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"log/slog"
	"net/http"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

type uploadIndexTracker struct {
	mu        sync.Mutex
	zeroBased map[string]bool
}

func newUploadIndexTracker() *uploadIndexTracker {
	return &uploadIndexTracker{zeroBased: make(map[string]bool)}
}

func (u *uploadIndexTracker) resolve(uploadID string, rawPart, totalParts int) int {
	u.mu.Lock()
	defer u.mu.Unlock()
	if rawPart == 0 {
		u.zeroBased[uploadID] = true
		return 0
	}
	if u.zeroBased[uploadID] {
		return rawPart
	}
	if rawPart >= 1 && rawPart <= totalParts {
		return rawPart - 1
	}
	return rawPart
}

func (u *uploadIndexTracker) clear(uploadID string) {
	u.mu.Lock()
	defer u.mu.Unlock()
	delete(u.zeroBased, uploadID)
}

// --- M3: KB / Space VFS Chunked Uploads, Preview & Search Schemas ---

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

// --- Existing Spaces & Legacy Sessions Schemas ---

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
		Space string             `json:"space"`
		Path  string             `json:"path"`
		Items []spaces.FileEntry `json:"items"`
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
	Body spaces.FileContent
}

type WriteSpaceFileInput struct {
	Slug string `path:"slug"`
	Body struct {
		Path    string `json:"path" minLength:"1"`
		Content string `json:"content"`
	}
}

type WriteSpaceFileOutput struct {
	Body spaces.FileEntry
}

type DeleteSpaceFileOutput struct {
	Body struct {
		Deleted      string `json:"deleted"`
		TrashBatchID string `json:"trash_batch_id,omitempty"`
		Kind         string `json:"kind,omitempty"`
		DeletedCount int    `json:"deleted_count,omitempty"`
	}
}

func registerKBRoutes(api huma.API, deps Dependencies, uploadIndexes *uploadIndexTracker) {
	huma.Register(api, huma.Operation{
		OperationID:   "init-space-upload",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/uploads/init",
		Summary:       "Initialize a 5MB-chunked resumable file upload session",
		Tags:          []string{"KB"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *UploadInitInput) (*UploadInitOutput, error) {
		if deps.KBVFS == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "kb vfs service unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		totalSize := in.Body.SizeBytes
		if totalSize <= 0 {
			totalSize = in.Body.TotalSize
		}
		sess, err := deps.KBVFS.InitUpload(ctx, sp.Slug, in.Body.Path, totalSize, in.Body.MimeType)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.KBVFS == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "kb vfs service unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		file, err := deps.KBVFS.CompleteUpload(ctx, in.UploadID, currentUserID(ctx))
		if err != nil {
			return nil, mapErr(err)
		}
		uploadIndexes.clear(in.UploadID)

		var refineryStatus, refineryWarning string
		var chunksIndexed int
		if deps.KBRefinery != nil {
			ext := strings.ToLower(filepath.Ext(file.RelPath))
			isHeavy := file.SizeBytes > 512*1024 || ext == ".pdf" || ext == ".docx" || ext == ".pptx" || ext == ".xlsx"
			if isHeavy && deps.Jobs != nil {
				payload, _ := json.Marshal(map[string]any{
					"space_slug": sp.Slug,
					"space_id":   sp.ID,
					"rel_path":   file.RelPath,
					"file_id":    file.ID,
				})
				enqCtx, cancelEnq := context.WithTimeout(ctx, 2*time.Second)
				job, enqErr := deps.Jobs.Enqueue(enqCtx, platformjobs.JobInput{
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
					_ = deps.KBRefinery.MarkFileQueued(ctx, sp.Slug, file.RelPath, jobID)
				} else {
					slog.Warn("failed to enqueue async refinery job; running sync fallback", "space", sp.Slug, "path", file.RelPath, "error", enqErr)
					if refRes, refErr := deps.KBRefinery.RefineFileDetailed(ctx, sp.Slug, file.RelPath); refErr != nil {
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
				if refRes, refErr := deps.KBRefinery.RefineFileDetailed(ctx, sp.Slug, file.RelPath); refErr != nil {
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
		if deps.KBVFS == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "kb vfs service unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		prev, err := deps.KBVFS.PreviewSheet(ctx, sp.Slug, in.Path, in.Sheet, in.Offset, in.Limit)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.KBSearch == nil {
			out := &KBSearchOutput{}
			out.Body.Items = []kb.SearchHit{}
			return out, nil
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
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
		if deps.KBEmbedder != nil && q != "" {
			if vec, model, dim, ok := deps.KBEmbedder.EmbedQuery(ctx, currentOrgID(ctx), sp.ID, q); ok {
				searchIn.QueryEmbedding = vec
				searchIn.EmbeddingModel = model
				searchIn.EmbeddingDim = dim
			}
		}
		hits, err := deps.KBSearch.Search(ctx, searchIn)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.KBSearch == nil {
			out := &KBSearchOutput{}
			out.Body.Query = strings.TrimSpace(in.Q)
			out.Body.Items = []kb.SearchHit{}
			return out, nil
		}
		var allowedIDs []string
		if slug := strings.TrimSpace(in.Space); slug != "" {
			sp, err := deps.Store.GetSpaceBySlug(ctx, slug)
			if err != nil {
				return nil, mapErr(err)
			}
			if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
				return nil, err
			}
			allowedIDs = []string{sp.ID}
		} else {
			spList, err := listAccessibleSpaces(ctx, deps, auth.PermRead)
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
		if deps.KBEmbedder != nil && qStr != "" {
			scopeSpace := ""
			if len(allowedIDs) == 1 {
				scopeSpace = allowedIDs[0]
			}
			if vec, model, dim, ok := deps.KBEmbedder.EmbedQuery(ctx, currentOrgID(ctx), scopeSpace, qStr); ok {
				searchIn.QueryEmbedding = vec
				searchIn.EmbeddingModel = model
				searchIn.EmbeddingDim = dim
			}
		}
		hits, err := deps.KBSearch.Search(ctx, searchIn)
		if err != nil {
			return nil, mapErr(err)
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

func handleUploadPart(deps Dependencies, uploadIndexes *uploadIndexTracker) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.KBVFS == nil {
			http.Error(w, "kb vfs service unavailable", http.StatusServiceUnavailable)
			return
		}
		slug := chi.URLParam(r, "slug")
		uploadID := chi.URLParam(r, "upload_id")
		partStr := chi.URLParam(r, "part")
		rawPart, err := strconv.Atoi(partStr)
		if err != nil || rawPart < 0 {
			http.Error(w, "invalid part number", http.StatusBadRequest)
			return
		}

		sp, err := deps.Store.GetSpaceBySlug(r.Context(), slug)
		if err != nil {
			writeRawErr(w, err)
			return
		}
		if permErr := checkSpacePermission(r.Context(), deps, sp.ID, auth.PermWrite); permErr != nil {
			writeHumaOrPlainErr(w, permErr)
			return
		}

		sess, err := deps.KBVFS.GetUploadSession(r.Context(), uploadID)
		if err != nil {
			writeRawErr(w, err)
			return
		}
		if sess.SpaceSlug != sp.Slug {
			http.Error(w, "upload session does not belong to space", http.StatusForbidden)
			return
		}

		partIndex := uploadIndexes.resolve(uploadID, rawPart, sess.TotalParts)
		uploaded, err := deps.KBVFS.UploadPart(r.Context(), uploadID, partIndex, r.Body)
		if err != nil {
			writeRawErr(w, err)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(uploaded)
	}
}

func handleSpaceDownload(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.KBVFS == nil {
			http.Error(w, "kb vfs service unavailable", http.StatusServiceUnavailable)
			return
		}
		slug := chi.URLParam(r, "slug")
		relPath := strings.TrimSpace(r.URL.Query().Get("path"))
		if relPath == "" {
			http.Error(w, "path query parameter is required", http.StatusBadRequest)
			return
		}
		sp, err := deps.Store.GetSpaceBySlug(r.Context(), slug)
		if err != nil {
			writeRawErr(w, err)
			return
		}
		if permErr := checkSpacePermission(r.Context(), deps, sp.ID, auth.PermRead); permErr != nil {
			writeHumaOrPlainErr(w, permErr)
			return
		}
		if err := deps.KBVFS.ServeDownload(w, r, sp.Slug, relPath); err != nil {
			writeRawErr(w, err)
		}
	}
}

func isInternalVFSPath(p string) bool {
	trimmed := strings.Trim(strings.TrimSpace(p), "/")
	if trimmed == "" {
		return false
	}
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == ".trash" || seg == ".versions" || strings.HasPrefix(seg, ".fdbase-tmp-") {
			return true
		}
	}
	return false
}

func resolveSpaceFilePathByID(ctx context.Context, deps Dependencies, spaceID, candidate string) (string, bool) {
	if _, err := uuid.Parse(strings.TrimSpace(candidate)); err != nil {
		return "", false
	}
	pool := pgPoolFromDeps(deps)
	if pool == nil {
		return "", false
	}
	var relPath string
	if err := pool.QueryRow(ctx, `
		SELECT rel_path
		FROM space_files
		WHERE space_id = $1::uuid AND id = $2::uuid AND deleted_at IS NULL
		LIMIT 1
	`, spaceID, strings.TrimSpace(candidate)).Scan(&relPath); err != nil || strings.TrimSpace(relPath) == "" {
		return "", false
	}
	return relPath, true
}

func registerSpaceRoutes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "list-spaces",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces",
		Summary:     "List workspace spaces",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, _ *struct{}) (*ListSpacesOutput, error) {
		items, err := deps.Store.ListSpaces(ctx)
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []storage.Space{}
		}
		if deps.Auth != nil {
			if p, ok := auth.PrincipalFromContext(ctx); ok && p.User.Role != auth.RoleOwner && p.User.Role != auth.RoleAdmin {
				filtered := make([]storage.Space, 0, len(items))
				for _, sp := range items {
					if allowed, err := deps.Auth.CanAccessSpace(ctx, p.User, sp.ID, auth.PermRead); err == nil && allowed {
						filtered = append(filtered, sp)
					}
				}
				items = filtered
			}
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
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		kind := strings.TrimSpace(in.Body.Kind)
		if kind == "" {
			kind = "department"
		}
		sp, err := deps.Store.CreateSpace(ctx, storage.CreateSpaceInput{
			Slug:        in.Body.Slug,
			Name:        in.Body.Name,
			Kind:        kind,
			Description: in.Body.Description,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		if mp := strings.TrimSpace(in.Body.ModelPolicy); mp == "local_only" && deps.SetSpaceModelPolicy != nil {
			if err := deps.SetSpaceModelPolicy(ctx, sp.ID, mp); err != nil {
				return nil, mapErr(err)
			}
		}
		if deps.VFS != nil {
			if _, err := deps.VFS.EnsureSpaceRoot(sp.Slug, sp.Name, sp.Description); err != nil {
				return nil, huma.Error500InternalServerError("failed to initialize space directory", err)
			}
		}
		return &SpaceOutput{Body: sp}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-space",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}",
		Summary:     "Get workspace space metadata including model_policy and allow_cross_ref",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*SpaceDetailOutput, error) {
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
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
		if pool := pgPoolFromDeps(deps); pool != nil {
			var mp string
			var crossRef bool
			if err := pool.QueryRow(ctx, `
				SELECT COALESCE(model_policy, 'any'), COALESCE(allow_cross_ref, false)
				FROM spaces WHERE id = $1::uuid
			`, sp.ID).Scan(&mp, &crossRef); err == nil {
				view.ModelPolicy = mp
				view.AllowCrossRef = crossRef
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
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermAdmin); err != nil {
			return nil, err
		}
		pool := pgPoolFromDeps(deps)
		if pool == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "space updates require PostgreSQL backend")
		}

		var curName, curDesc, curModelPolicy string
		var curAllowCrossRef bool
		if err := pool.QueryRow(ctx, `
			SELECT name, COALESCE(description, ''), COALESCE(model_policy, 'any'), COALESCE(allow_cross_ref, false)
			FROM spaces WHERE id = $1::uuid
		`, sp.ID).Scan(&curName, &curDesc, &curModelPolicy, &curAllowCrossRef); err != nil {
			return nil, mapErr(err)
		}

		newName := curName
		if in.Body.Name != nil {
			trimmed := strings.TrimSpace(*in.Body.Name)
			if trimmed == "" || len(trimmed) > 100 {
				return nil, huma.Error400BadRequest("space name must be 1-100 characters")
			}
			newName = trimmed
		}
		newDesc := curDesc
		if in.Body.Description != nil {
			newDesc = strings.TrimSpace(*in.Body.Description)
		}
		newModelPolicy := curModelPolicy
		if in.Body.ModelPolicy != nil && strings.TrimSpace(*in.Body.ModelPolicy) != "" {
			mp := strings.ToLower(strings.TrimSpace(*in.Body.ModelPolicy))
			if mp != "any" && mp != "local_only" {
				return nil, huma.Error400BadRequest("model_policy must be 'any' or 'local_only'")
			}
			newModelPolicy = mp
		}
		newAllowCrossRef := curAllowCrossRef
		if in.Body.AllowCrossRef != nil {
			newAllowCrossRef = *in.Body.AllowCrossRef
		}

		var view SpaceDetailView
		if err := pool.QueryRow(ctx, `
			UPDATE spaces
			SET name = $2,
			    description = $3,
			    model_policy = $4,
			    allow_cross_ref = $5,
			    updated_at = now()
			WHERE id = $1::uuid
			RETURNING id::text, slug, name, kind, COALESCE(description, ''), COALESCE(mount_path, ''),
			          COALESCE(model_policy, 'any'), COALESCE(allow_cross_ref, false), created_at
		`, sp.ID, newName, newDesc, newModelPolicy, newAllowCrossRef).Scan(
			&view.ID, &view.Slug, &view.Name, &view.Kind, &view.Description, &view.MountPath,
			&view.ModelPolicy, &view.AllowCrossRef, &view.CreatedAt,
		); err != nil {
			return nil, mapErr(err)
		}
		return &SpaceDetailOutput{Body: view}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-space",
		Method:      http.MethodDelete,
		Path:        "/api/v1/spaces/{slug}",
		Summary:     "Delete a non-default workspace space (owner or admin only)",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*DeletedOutput, error) {
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		slug := strings.TrimSpace(in.Slug)
		if slug == "org-all" {
			return nil, huma.Error400BadRequest("cannot delete the default org-all space")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, slug)
		if err != nil {
			return nil, mapErr(err)
		}
		pool := pgPoolFromDeps(deps)
		if pool == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "space deletion requires PostgreSQL backend")
		}
		tag, err := pool.Exec(ctx, `DELETE FROM spaces WHERE id = $1::uuid AND org_id = $2::uuid`, sp.ID, currentOrgID(ctx))
		if err != nil {
			return nil, mapErr(err)
		}
		if tag.RowsAffected() == 0 {
			return nil, huma.Error404NotFound("space not found")
		}
		out := &DeletedOutput{}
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
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		if deps.KBVFS != nil {
			listing, err := deps.KBVFS.ListTreeChildren(ctx, sp.Slug, in.Path, false)
			if err != nil {
				return nil, mapErr(err)
			}
			items := make([]spaces.FileEntry, 0, len(listing.Entries))
			for _, e := range listing.Entries {
				items = append(items, spaces.FileEntry{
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
		}
		if _, err := deps.VFS.EnsureSpaceRoot(sp.Slug, sp.Name, sp.Description); err != nil {
			return nil, mapErr(err)
		}
		entries, err := deps.VFS.ListEntries(sp.Slug, in.Path)
		if err != nil {
			return nil, mapErr(err)
		}
		filtered := make([]spaces.FileEntry, 0, len(entries))
		for _, e := range entries {
			if isInternalVFSPath(e.Name) || isInternalVFSPath(e.RelPath) {
				continue
			}
			filtered = append(filtered, e)
		}
		out := &ListSpaceFilesOutput{}
		out.Body.Space = sp.Slug
		out.Body.Path = strings.Trim(strings.TrimSpace(in.Path), "/")
		out.Body.Items = filtered
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-space-tree",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/tree",
		Summary:     "List unified directory tree children merging space_folders, space_files (including uncached cloud files), and os.Root",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceTreeInput) (*SpaceTreeOutput, error) {
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		includeCounts := true
		if strings.EqualFold(strings.TrimSpace(in.IncludeCounts), "false") || strings.TrimSpace(in.IncludeCounts) == "0" {
			includeCounts = false
		}
		if deps.KBVFS != nil {
			listing, err := deps.KBVFS.ListTreeChildren(ctx, sp.Slug, in.Path, includeCounts)
			if err != nil {
				return nil, mapErr(err)
			}
			return &SpaceTreeOutput{Body: *listing}, nil
		}
		if _, err := deps.VFS.EnsureSpaceRoot(sp.Slug, sp.Name, sp.Description); err != nil {
			return nil, mapErr(err)
		}
		rawEntries, err := deps.VFS.ListEntries(sp.Slug, in.Path)
		if err != nil {
			return nil, mapErr(err)
		}
		normPath := strings.Trim(strings.TrimSpace(in.Path), "/")
		entries := make([]kb.TreeEntry, 0, len(rawEntries))
		for _, e := range rawEntries {
			if isInternalVFSPath(e.Name) || isInternalVFSPath(e.RelPath) {
				continue
			}
			kind := "file"
			if e.IsDir {
				kind = "folder"
			}
			entries = append(entries, kb.TreeEntry{
				Name:       e.Name,
				RelPath:    e.RelPath,
				ParentPath: normPath,
				Kind:       kind,
				IsDir:      e.IsDir,
				SizeBytes:  e.SizeBytes,
				MimeType:   e.MimeType,
				Source:     "local",
				UpdatedAt:  e.UpdatedAt,
			})
		}
		return &SpaceTreeOutput{Body: kb.TreeListing{
			SpaceSlug: sp.Slug,
			Path:      normPath,
			Entries:   entries,
			Pinned:    []kb.TreeEntry{},
			Quota:     kb.SpaceQuota{},
		}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "batch-space-tree",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/tree/batch",
		Summary:     "Batch-load children for multiple expanded directories in a single request",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceTreeBatchInput) (*SpaceTreeBatchOutput, error) {
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		includeCounts := true
		if in.Body.IncludeCounts != nil {
			includeCounts = *in.Body.IncludeCounts
		}
		if deps.KBVFS != nil {
			res, err := deps.KBVFS.ListTreeBatch(ctx, sp.Slug, in.Body.Paths, includeCounts)
			if err != nil {
				return nil, mapErr(err)
			}
			return &SpaceTreeBatchOutput{Body: *res}, nil
		}
		paths := in.Body.Paths
		if len(paths) == 0 {
			paths = []string{""}
		}
		byPath := make(map[string][]kb.TreeEntry, len(paths))
		for _, p := range paths {
			norm := strings.Trim(strings.TrimSpace(p), "/")
			rawEntries, listErr := deps.VFS.ListEntries(sp.Slug, norm)
			if listErr != nil {
				byPath[norm] = []kb.TreeEntry{}
				continue
			}
			entries := make([]kb.TreeEntry, 0, len(rawEntries))
			for _, e := range rawEntries {
				if isInternalVFSPath(e.Name) || isInternalVFSPath(e.RelPath) {
					continue
				}
				kind := "file"
				if e.IsDir {
					kind = "folder"
				}
				entries = append(entries, kb.TreeEntry{
					Name:       e.Name,
					RelPath:    e.RelPath,
					ParentPath: norm,
					Kind:       kind,
					IsDir:      e.IsDir,
					SizeBytes:  e.SizeBytes,
					MimeType:   e.MimeType,
					Source:     "local",
					UpdatedAt:  e.UpdatedAt,
				})
			}
			byPath[norm] = entries
		}
		return &SpaceTreeBatchOutput{Body: kb.TreeBatchResult{
			SpaceSlug:      sp.Slug,
			ChildrenByPath: byPath,
			Pinned:         []kb.TreeEntry{},
			Quota:          kb.SpaceQuota{},
		}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "move-space-entry",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/entries/move",
		Summary:     "Atomically move or rename a file or folder (with cycle detection, subtree rewrite, and backlink event)",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *MoveSpaceEntryInput) (*MoveSpaceEntryOutput, error) {
		if deps.KBVFS == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "kb vfs service unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		res, err := deps.KBVFS.MoveEntry(ctx, sp.Slug, strings.TrimSpace(in.Body.FromPath), strings.TrimSpace(in.Body.ToPath), currentUserID(ctx))
		if err != nil {
			return nil, mapErr(err)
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
		if deps.KBVFS == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "kb vfs service unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		action := strings.ToLower(strings.TrimSpace(in.Body.Action))
		switch action {
		case "trash", "move", "reindex", "pin", "unpin":
		default:
			return nil, huma.Error400BadRequest("action must be one of: trash, move, reindex, pin, unpin")
		}
		if len(in.Body.Paths) == 0 {
			return nil, huma.Error400BadRequest("paths must not be empty")
		}

		actorID := currentUserID(ctx)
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
				_, opErr = deps.KBVFS.SoftDeleteEntry(ctx, sp.Slug, p, actorID)
			case "move":
				base := path.Base(strings.Trim(strings.ReplaceAll(p, "\\", "/"), "/"))
				dst := base
				if targetDir != "" {
					dst = targetDir + "/" + base
				}
				_, opErr = deps.KBVFS.MoveEntry(ctx, sp.Slug, p, dst, actorID)
			case "pin":
				_, _, opErr = deps.KBVFS.SetEntryPinned(ctx, sp.Slug, p, "", true)
			case "unpin":
				_, _, opErr = deps.KBVFS.SetEntryPinned(ctx, sp.Slug, p, "", false)
			case "reindex":
				if deps.KBRefinery == nil {
					opErr = errors.New("kb refinery service unavailable")
				} else if deps.Jobs != nil {
					payload, _ := json.Marshal(map[string]any{
						"space_slug": sp.Slug,
						"space_id":   sp.ID,
						"rel_path":   p,
						"force":      true,
					})
					job, enqErr := deps.Jobs.Enqueue(ctx, platformjobs.JobInput{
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
						_ = deps.KBRefinery.MarkFileQueued(ctx, sp.Slug, p, jobID)
					}
				} else {
					_, opErr = deps.KBRefinery.RefineFileWithOptions(ctx, sp.Slug, p, kb.RefineOptions{Force: true})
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
		if deps.KBVFS == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "kb vfs service unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		normPath, pinned, err := deps.KBVFS.SetEntryPinned(ctx, sp.Slug, strings.TrimSpace(in.Body.Path), strings.TrimSpace(in.Body.Kind), in.Body.Pinned)
		if err != nil {
			return nil, mapErr(err)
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
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		if deps.KBVFS != nil {
			folder, err := deps.KBVFS.CreateFolder(ctx, sp.Slug, in.Body.Path)
			if err != nil {
				return nil, mapErr(err)
			}
			out := &CreateFolderOutput{}
			out.Body.Path = folder.RelPath
			return out, nil
		}
		norm, err := deps.VFS.CreateFolder(sp.Slug, in.Body.Path)
		if err != nil {
			return nil, mapErr(err)
		}
		out := &CreateFolderOutput{}
		out.Body.Path = norm
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "read-space-file",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/file",
		Summary:     "Read text file content inside a space",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceFilePathInput) (*ReadSpaceFileOutput, error) {
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		reqPath := strings.TrimSpace(in.Path)
		fc, err := deps.VFS.ReadFile(sp.Slug, reqPath)
		if err != nil {
			// Belt-and-suspenders: if caller passed a space_files UUID (e.g. from fdb://<space>/vfs/file/<uuid>),
			// resolve its active rel_path in this space so both path-based and UUID-based links return 200 OK.
			if resolvedPath, ok := resolveSpaceFilePathByID(ctx, deps, sp.ID, reqPath); ok {
				fc, err = deps.VFS.ReadFile(sp.Slug, resolvedPath)
			}
		}
		if err != nil {
			return nil, mapErr(err)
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
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		if deps.KBVFS != nil {
			sf, err := deps.KBVFS.WriteFile(ctx, sp.Slug, in.Body.Path, []byte(in.Body.Content), "", currentUserID(ctx))
			if err != nil {
				return nil, mapErr(err)
			}
			if deps.KBRefinery != nil {
				_, _ = deps.KBRefinery.RefineFile(ctx, sp.Slug, sf.RelPath)
			}
			return &WriteSpaceFileOutput{Body: spaces.FileEntry{
				Name:      filepath.Base(sf.RelPath),
				RelPath:   sf.RelPath,
				IsDir:     false,
				SizeBytes: sf.SizeBytes,
				MimeType:  sf.MimeType,
				UpdatedAt: sf.UpdatedAt,
			}}, nil
		}
		if _, err := deps.VFS.EnsureSpaceRoot(sp.Slug, sp.Name, sp.Description); err != nil {
			return nil, mapErr(err)
		}
		entry, err := deps.VFS.WriteFile(sp.Slug, in.Body.Path, in.Body.Content)
		if err != nil {
			return nil, mapErr(err)
		}
		return &WriteSpaceFileOutput{Body: entry}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-space-file",
		Method:      http.MethodDelete,
		Path:        "/api/v1/spaces/{slug}/file",
		Summary:     "Delete a file or folder inside a space",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceFilePathInput) (*DeleteSpaceFileOutput, error) {
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		if deps.KBVFS != nil {
			res, err := deps.KBVFS.SoftDeleteEntry(ctx, sp.Slug, in.Path, currentUserID(ctx))
			if err != nil {
				return nil, mapErr(err)
			}
			out := &DeleteSpaceFileOutput{}
			out.Body.Deleted = res.RelPath
			out.Body.TrashBatchID = res.TrashBatchID
			out.Body.Kind = res.Kind
			out.Body.DeletedCount = res.DeletedCount
			return out, nil
		}
		if err := deps.VFS.DeleteEntry(sp.Slug, in.Path); err != nil {
			return nil, mapErr(err)
		}
		out := &DeleteSpaceFileOutput{}
		out.Body.Deleted = in.Path
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-space-file-versions",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/files/versions",
		Summary:     "List version history for a file inside a space",
		Tags:        []string{"Spaces"},
	}, func(ctx context.Context, in *SpaceFilePathInput) (*ListSpaceFileVersionsOutput, error) {
		if deps.KBVFS == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "kb vfs service requires PostgreSQL backend")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := deps.KBVFS.ListFileVersions(ctx, sp.Slug, in.Path)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.KBVFS == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "kb vfs service requires PostgreSQL backend")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := deps.KBVFS.ListTrashedFiles(ctx, sp.Slug)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.KBVFS == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "kb vfs service requires PostgreSQL backend")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		var sf *kb.SpaceFile
		if batchID := strings.TrimSpace(in.Body.TrashBatchID); batchID != "" {
			batchRes, bErr := deps.KBVFS.RestoreTrashBatch(ctx, sp.Slug, batchID, currentUserID(ctx))
			if bErr != nil {
				return nil, mapErr(bErr)
			}
			if deps.KBRefinery != nil {
				for _, rf := range batchRes.Files {
					if _, refErr := deps.KBRefinery.RefineFile(ctx, sp.Slug, rf.RelPath); refErr != nil {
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
			sf, err = deps.KBVFS.RestoreFileVersion(ctx, sp.Slug, vid, strings.TrimSpace(in.Body.Path), currentUserID(ctx))
		} else {
			target := strings.TrimSpace(in.Body.FileID)
			if target == "" {
				target = strings.TrimSpace(in.Body.Path)
			}
			if target == "" {
				return nil, huma.Error400BadRequest("trash_batch_id, version_id, file_id, or path is required")
			}
			sf, err = deps.KBVFS.RestoreFile(ctx, sp.Slug, target, currentUserID(ctx))
		}
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.KBRefinery != nil {
			if _, refErr := deps.KBRefinery.RefineFile(ctx, sp.Slug, sf.RelPath); refErr != nil {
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
		if deps.KBVFS == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "kb vfs service requires PostgreSQL backend")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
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
			return nil, huma.Error400BadRequest("from_path and to_path are required")
		}
		sf, err := deps.KBVFS.MoveFile(ctx, sp.Slug, fromPath, toPath, currentUserID(ctx))
		if err != nil {
			return nil, mapErr(err)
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
		if deps.KBRefinery == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "kb refinery service unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		view, err := deps.KBRefinery.GetRefinedFile(ctx, sp.Slug, strings.TrimSpace(in.Path), strings.TrimSpace(in.Format))
		if err != nil {
			return nil, mapErr(err)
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
		if deps.KBRefinery == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "kb refinery service unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		st, err := deps.KBRefinery.GetRefineryStatus(ctx, sp.Slug)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.KBRefinery == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "kb refinery service unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		relPath := strings.TrimSpace(in.Body.Path)
		if relPath == "" {
			return nil, huma.Error400BadRequest("path is required")
		}

		// When async PG job pool is available, enqueue onto refinery_fast / refinery_heavy and return 202 Accepted.
		if deps.Jobs != nil {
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
			job, enqErr := deps.Jobs.Enqueue(enqCtx, platformjobs.JobInput{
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
				_ = deps.KBRefinery.MarkFileQueued(ctx, sp.Slug, relPath, jobID)
				out := &ReindexSpaceFileOutput{Status: http.StatusAccepted}
				out.Body.Accepted = true
				out.Body.RelPath = relPath
				out.Body.RefineryStatus = kb.RefineryStatusQueued
				out.Body.JobID = jobID
				return out, nil
			}
		}

		detailed, err := deps.KBRefinery.RefineFileWithOptions(ctx, sp.Slug, relPath, kb.RefineOptions{
			Tier:  strings.TrimSpace(in.Body.Tier),
			Force: in.Body.Force,
			OCR:   in.Body.OCR,
		})
		if err != nil {
			return nil, mapErr(err)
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

// --- M5: mod-git-kb (Git Read-Only Bare Mirror & Code/Issue Knowledge Source) Schemas & Routes ---

type GitRepositoryView struct {
	ID               string            `json:"id"`
	OrgID            string            `json:"org_id"`
	SpaceID          string            `json:"space_id"`
	SpaceSlug        string            `json:"space_slug,omitempty"`
	Slug             string            `json:"slug"`
	Name             string            `json:"name"`
	Provider         string            `json:"provider"`
	RemoteURL        string            `json:"remote_url"`
	AuthMode         string            `json:"auth_mode"`
	HasAuth          bool              `json:"has_auth"`
	HasWebhookSecret bool              `json:"has_webhook_secret"`
	DefaultRef       string            `json:"default_ref,omitempty"`
	TrackedRefs      []string          `json:"tracked_refs"`
	PathFilters      gitkb.PathFilters `json:"path_filters"`
	IndexPolicy      gitkb.IndexPolicy `json:"index_policy"`
	SyncMode         string            `json:"sync_mode"`
	Status           string            `json:"status"`
	LastSyncedCommit string            `json:"last_synced_commit,omitempty"`
	LastCommitSHA    string            `json:"last_commit_sha,omitempty"`
	LastSyncedAt     *time.Time        `json:"last_synced_at,omitempty"`
	LastError        string            `json:"last_error,omitempty"`
	StorageBytes     int64             `json:"storage_bytes"`
	RepoBytes        int64             `json:"repo_bytes"`
	QuotaBytes       int64             `json:"quota_bytes"`
	CreatedBy        string            `json:"created_by,omitempty"`
	CreatedAt        time.Time         `json:"created_at"`
	UpdatedAt        time.Time         `json:"updated_at"`
}

func toGitRepositoryView(r gitkb.Repository) GitRepositoryView {
	refs := r.TrackedRefs
	if refs == nil {
		refs = []string{}
	}
	defaultRef := ""
	if len(refs) > 0 {
		defaultRef = refs[0]
	}
	return GitRepositoryView{
		ID:               r.ID,
		OrgID:            r.OrgID,
		SpaceID:          r.SpaceID,
		SpaceSlug:        r.SpaceSlug,
		Slug:             r.Slug,
		Name:             r.Name,
		Provider:         r.Provider,
		RemoteURL:        r.RemoteURL,
		AuthMode:         r.AuthMode,
		HasAuth:          r.HasAuth,
		HasWebhookSecret: r.HasWebhookSecret,
		DefaultRef:       defaultRef,
		TrackedRefs:      refs,
		PathFilters:      r.PathFilters,
		IndexPolicy:      r.IndexPolicy,
		SyncMode:         r.SyncMode,
		Status:           r.Status,
		LastSyncedCommit: r.LastSyncedCommit,
		LastCommitSHA:    r.LastSyncedCommit,
		LastSyncedAt:     r.LastSyncedAt,
		LastError:        r.LastError,
		StorageBytes:     r.StorageBytes,
		RepoBytes:        r.StorageBytes,
		QuotaBytes:       r.QuotaBytes,
		CreatedBy:        r.CreatedBy,
		CreatedAt:        r.CreatedAt,
		UpdatedAt:        r.UpdatedAt,
	}
}

type ListGitRepositoriesOutput struct {
	Body struct {
		Items []GitRepositoryView `json:"items"`
	}
}

type BindGitRepositoryBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		Slug          string             `json:"slug,omitempty"`
		Name          string             `json:"name" minLength:"1"`
		Provider      string             `json:"provider,omitempty" default:"github"`
		RemoteURL     string             `json:"remote_url" minLength:"1"`
		AuthMode      string             `json:"auth_mode,omitempty"`
		AuthSecret    string             `json:"auth_secret,omitempty"`
		AuthToken     string             `json:"auth_token,omitempty"`
		WebhookSecret string             `json:"webhook_secret,omitempty"`
		DefaultRef    string             `json:"default_ref,omitempty"`
		TrackedRefs   []string           `json:"tracked_refs,omitempty"`
		PathFilters   json.RawMessage    `json:"path_filters,omitempty"`
		IndexPolicy   *gitkb.IndexPolicy `json:"index_policy,omitempty"`
		SyncMode      string             `json:"sync_mode,omitempty"`
		QuotaBytes    int64              `json:"quota_bytes,omitempty"`
		AllowLAN      bool               `json:"allow_lan,omitempty"`
	}
}

type GitRepositoryOutput struct {
	Body GitRepositoryView
}

type SyncGitRepositoryBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Trigger   string `json:"trigger,omitempty"`
		Ref       string `json:"ref,omitempty"`
		ForceFull bool   `json:"force_full,omitempty"`
	}
}

type GitSyncRunView struct {
	ID            string          `json:"id"`
	OrgID         string          `json:"org_id"`
	RepoID        string          `json:"repo_id"`
	RepositoryID  string          `json:"repository_id"`
	Trigger       string          `json:"trigger"`
	Ref           string          `json:"ref"`
	BeforeSHA     string          `json:"before_sha,omitempty"`
	AfterSHA      string          `json:"after_sha,omitempty"`
	CommitSHA     string          `json:"commit_sha,omitempty"`
	Status        string          `json:"status"`
	FilesIndexed  int             `json:"files_indexed"`
	ChunksWritten int             `json:"chunks_written"`
	FilesSkipped  int             `json:"files_skipped"`
	Stats         gitkb.SyncStats `json:"stats"`
	Error         string          `json:"error,omitempty"`
	StartedAt     time.Time       `json:"started_at"`
	FinishedAt    *time.Time      `json:"finished_at,omitempty"`
}

type GitSyncRunOutput struct {
	Body GitSyncRunView
}

type ListGitIssuesInput struct {
	ID     string `path:"id"`
	State  string `query:"state"`
	Query  string `query:"q"`
	Limit  int    `query:"limit" default:"50"`
	Offset int    `query:"offset" default:"0"`
}

type GitIssueView struct {
	ID               string          `json:"id"`
	OrgID            string          `json:"org_id"`
	RepoID           string          `json:"repo_id"`
	RepositoryID     string          `json:"repository_id"`
	Number           int             `json:"number"`
	ExternalID       string          `json:"external_id,omitempty"`
	Title            string          `json:"title"`
	BodyMD           string          `json:"body_md"`
	Body             string          `json:"body"`
	State            string          `json:"state"`
	Labels           []string        `json:"labels"`
	Assignees        []string        `json:"assignees"`
	AssigneeExternal string          `json:"assignee_external,omitempty"`
	AuthorExternal   string          `json:"author_external,omitempty"`
	Author           string          `json:"author,omitempty"`
	URL              string          `json:"url,omitempty"`
	HTMLURL          string          `json:"html_url,omitempty"`
	SourceURI        string          `json:"source_uri,omitempty"`
	Meta             json.RawMessage `json:"meta,omitempty"`
	OpenedAt         *time.Time      `json:"opened_at,omitempty"`
	UpdatedAt        time.Time       `json:"updated_at"`
	SyncedAt         time.Time       `json:"synced_at"`
}

type ListGitIssuesOutput struct {
	Body struct {
		Items []GitIssueView `json:"items"`
	}
}

func normalizeGitProvider(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case gitkb.ProviderGitHub, gitkb.ProviderGitLab, gitkb.ProviderGitee, gitkb.ProviderGeneric:
		return strings.ToLower(strings.TrimSpace(raw))
	case "custom", "":
		return gitkb.ProviderGeneric
	default:
		return strings.ToLower(strings.TrimSpace(raw))
	}
}

func parseGitPathFilters(raw json.RawMessage) *gitkb.PathFilters {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	if strings.HasPrefix(trimmed, "[") {
		var inc []string
		if json.Unmarshal(raw, &inc) == nil && len(inc) > 0 {
			pf := gitkb.PathFilters{Include: inc, Exclude: []string{}}
			return &pf
		}
		return nil
	}
	var pf gitkb.PathFilters
	if json.Unmarshal(raw, &pf) == nil {
		return &pf
	}
	return nil
}

func registerGitKBRoutes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "list-space-git-repositories",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/git/repositories",
		Summary:     "List read-only Git bare mirror repositories bound to a space (mod-git-kb)",
		Tags:        []string{"GitKB"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*ListGitRepositoriesOutput, error) {
		if deps.GitKB == nil {
			out := &ListGitRepositoriesOutput{}
			out.Body.Items = []GitRepositoryView{}
			return out, nil
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		repos, err := deps.GitKB.ListRepositories(ctx, sp.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		items := make([]GitRepositoryView, 0, len(repos))
		for _, r := range repos {
			items = append(items, toGitRepositoryView(r))
		}
		out := &ListGitRepositoriesOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "bind-space-git-repository",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/git/repositories",
		Summary:       "Bind a Git repository with SSRF protection and encrypted auth/webhook secrets",
		Tags:          []string{"GitKB"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *BindGitRepositoryBodyInput) (*GitRepositoryOutput, error) {
		if deps.GitKB == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "git-kb module unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		authSecret := strings.TrimSpace(in.Body.AuthSecret)
		if authSecret == "" {
			authSecret = strings.TrimSpace(in.Body.AuthToken)
		}
		authMode := strings.TrimSpace(in.Body.AuthMode)
		if authMode == "" && authSecret != "" {
			authMode = gitkb.AuthModePAT
		}
		trackedRefs := in.Body.TrackedRefs
		if len(trackedRefs) == 0 && strings.TrimSpace(in.Body.DefaultRef) != "" {
			trackedRefs = []string{strings.TrimSpace(in.Body.DefaultRef)}
		}
		repo, err := deps.GitKB.BindRepository(ctx, gitkb.BindRepositoryInput{
			OrgID:         currentOrgID(ctx),
			SpaceID:       sp.ID,
			SpaceSlug:     sp.Slug,
			Slug:          in.Body.Slug,
			Name:          in.Body.Name,
			Provider:      normalizeGitProvider(in.Body.Provider),
			RemoteURL:     in.Body.RemoteURL,
			AuthMode:      authMode,
			AuthSecret:    authSecret,
			WebhookSecret: in.Body.WebhookSecret,
			TrackedRefs:   trackedRefs,
			PathFilters:   parseGitPathFilters(in.Body.PathFilters),
			IndexPolicy:   in.Body.IndexPolicy,
			SyncMode:      in.Body.SyncMode,
			QuotaBytes:    in.Body.QuotaBytes,
			CreatedBy:     currentUserID(ctx),
			AllowLAN:      in.Body.AllowLAN,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &GitRepositoryOutput{Body: toGitRepositoryView(*repo)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "sync-git-repository",
		Method:      http.MethodPost,
		Path:        "/api/v1/git/repositories/{id}/sync",
		Summary:     "Sync read-only bare mirror and index symbol-aware code chunks into polymorphic document_chunks",
		Tags:        []string{"GitKB"},
	}, func(ctx context.Context, in *SyncGitRepositoryBodyInput) (*GitSyncRunOutput, error) {
		if deps.GitKB == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "git-kb module unavailable")
		}
		repo, err := deps.GitKB.GetRepository(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, repo.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		trigger := strings.TrimSpace(in.Body.Trigger)
		if trigger == "" {
			trigger = gitkb.TriggerManual
		}
		run, err := deps.GitKB.SyncRepository(ctx, in.ID, gitkb.SyncRepositoryInput{
			Trigger:   trigger,
			Ref:       strings.TrimSpace(in.Body.Ref),
			ForceFull: in.Body.ForceFull,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &GitSyncRunOutput{Body: GitSyncRunView{
			ID:            run.ID,
			OrgID:         run.OrgID,
			RepoID:        run.RepoID,
			RepositoryID:  run.RepoID,
			Trigger:       run.Trigger,
			Ref:           run.Ref,
			BeforeSHA:     run.BeforeSHA,
			AfterSHA:      run.AfterSHA,
			CommitSHA:     run.AfterSHA,
			Status:        run.Status,
			FilesIndexed:  run.Stats.FilesIndexed,
			ChunksWritten: run.Stats.ChunksWritten,
			FilesSkipped:  run.Stats.FilesSkipped,
			Stats:         run.Stats,
			Error:         run.Error,
			StartedAt:     run.StartedAt,
			FinishedAt:    run.FinishedAt,
		}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-git-repository",
		Method:      http.MethodDelete,
		Path:        "/api/v1/git/repositories/{id}",
		Summary:     "Unbind a Git repository and cascade-delete all document_chunks and bare mirror files",
		Tags:        []string{"GitKB"},
	}, func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.GitKB == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "git-kb module unavailable")
		}
		repo, err := deps.GitKB.GetRepository(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, repo.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := deps.GitKB.UnbindRepository(ctx, in.ID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-git-repository-issues",
		Method:      http.MethodGet,
		Path:        "/api/v1/git/repositories/{id}/issues",
		Summary:     "List mirrored issues of a bound Git repository",
		Tags:        []string{"GitKB"},
	}, func(ctx context.Context, in *ListGitIssuesInput) (*ListGitIssuesOutput, error) {
		if deps.GitKB == nil {
			out := &ListGitIssuesOutput{}
			out.Body.Items = []GitIssueView{}
			return out, nil
		}
		repo, err := deps.GitKB.GetRepository(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, repo.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		issues, err := deps.GitKB.ListIssues(ctx, in.ID, gitkb.ListIssuesFilter{
			State:  strings.TrimSpace(in.State),
			Query:  strings.TrimSpace(in.Query),
			Limit:  in.Limit,
			Offset: in.Offset,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		items := make([]GitIssueView, 0, len(issues))
		for _, iss := range issues {
			labels := iss.Labels
			if labels == nil {
				labels = []string{}
			}
			assignees := []string{}
			if strings.TrimSpace(iss.AssigneeExternal) != "" {
				assignees = []string{iss.AssigneeExternal}
			}
			sourceURI := ""
			if repo.SpaceSlug != "" {
				sourceURI = fmt.Sprintf("fdb://%s/ext:git-kb/issue/%s#%d", repo.SpaceSlug, repo.ID, iss.Number)
			}
			items = append(items, GitIssueView{
				ID:               iss.ID,
				OrgID:            iss.OrgID,
				RepoID:           iss.RepoID,
				RepositoryID:     iss.RepoID,
				Number:           iss.Number,
				ExternalID:       iss.ExternalID,
				Title:            iss.Title,
				BodyMD:           iss.BodyMD,
				Body:             iss.BodyMD,
				State:            iss.State,
				Labels:           labels,
				Assignees:        assignees,
				AssigneeExternal: iss.AssigneeExternal,
				AuthorExternal:   iss.AuthorExternal,
				Author:           iss.AuthorExternal,
				URL:              iss.URL,
				HTMLURL:          iss.URL,
				SourceURI:        sourceURI,
				Meta:             iss.Meta,
				OpenedAt:         iss.OpenedAt,
				UpdatedAt:        iss.UpdatedAt,
				SyncedAt:         iss.SyncedAt,
			})
		}
		out := &ListGitIssuesOutput{}
		out.Body.Items = items
		return out, nil
	})

	listGitSyncRunsHandler := func(ctx context.Context, in *ListGitSyncRunsInput) (*ListGitSyncRunsOutput, error) {
		if deps.GitKB == nil {
			out := &ListGitSyncRunsOutput{}
			out.Body.Items = []GitRepoSyncRunItem{}
			return out, nil
		}
		repo, err := deps.GitKB.GetRepository(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, repo.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		runs, err := deps.GitKB.ListSyncRuns(ctx, in.ID, in.Limit)
		if err != nil {
			return nil, mapErr(err)
		}
		items := make([]GitRepoSyncRunItem, 0, len(runs))
		for _, r := range runs {
			items = append(items, GitRepoSyncRunItem(r))
		}
		out := &ListGitSyncRunsOutput{}
		out.Body.Items = items
		return out, nil
	}

	huma.Register(api, huma.Operation{
		OperationID: "list-git-repo-sync-runs",
		Method:      http.MethodGet,
		Path:        "/api/v1/git-repos/{id}/sync-runs",
		Summary:     "List sync history runs for a Git bare mirror repository",
		Tags:        []string{"GitKB"},
	}, listGitSyncRunsHandler)

	huma.Register(api, huma.Operation{
		OperationID: "list-git-repository-sync-runs",
		Method:      http.MethodGet,
		Path:        "/api/v1/git/repositories/{id}/sync-runs",
		Summary:     "List sync history runs for a Git bare mirror repository (canonical alias)",
		Tags:        []string{"GitKB"},
	}, listGitSyncRunsHandler)

	readGitBlobHandler := func(ctx context.Context, in *ReadGitBlobInput) (*ReadGitBlobOutput, error) {
		if deps.GitKB == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "git-kb module unavailable")
		}
		repo, err := deps.GitKB.GetRepository(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, repo.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		blob, err := deps.GitKB.ReadFileBlob(ctx, in.ID, strings.TrimSpace(in.Ref), strings.TrimSpace(in.Path))
		if err != nil {
			return nil, mapErr(err)
		}
		return &ReadGitBlobOutput{Body: *blob}, nil
	}

	huma.Register(api, huma.Operation{
		OperationID: "read-git-repo-blob",
		Method:      http.MethodGet,
		Path:        "/api/v1/git-repos/{id}/blob",
		Summary:     "Read a file blob from a synced Git bare mirror repository for the code viewer",
		Tags:        []string{"GitKB"},
	}, readGitBlobHandler)

	huma.Register(api, huma.Operation{
		OperationID: "read-git-repository-blob",
		Method:      http.MethodGet,
		Path:        "/api/v1/git/repositories/{id}/blob",
		Summary:     "Read a file blob from a synced Git bare mirror repository (canonical alias)",
		Tags:        []string{"GitKB"},
	}, readGitBlobHandler)

	listGitTreeHandler := func(ctx context.Context, in *ListGitTreeInput) (*ListGitTreeOutput, error) {
		if deps.GitKB == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "git-kb module unavailable")
		}
		repo, err := deps.GitKB.GetRepository(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, repo.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		res, err := deps.GitKB.ListRepoTree(ctx, in.ID, strings.TrimSpace(in.Ref), strings.TrimSpace(in.Path))
		if err != nil {
			return nil, mapErr(err)
		}
		return &ListGitTreeOutput{Body: *res}, nil
	}

	huma.Register(api, huma.Operation{
		OperationID: "list-git-repository-tree",
		Method:      http.MethodGet,
		Path:        "/api/v1/git/repositories/{id}/tree",
		Summary:     "List immediate directory and file entries in a synced Git bare mirror repository via non-recursive ls-tree",
		Tags:        []string{"GitKB"},
	}, listGitTreeHandler)

	huma.Register(api, huma.Operation{
		OperationID: "list-git-repo-tree",
		Method:      http.MethodGet,
		Path:        "/api/v1/git-repos/{id}/tree",
		Summary:     "List immediate directory and file entries in a synced Git bare mirror repository (legacy alias)",
		Tags:        []string{"GitKB"},
	}, listGitTreeHandler)
}

type ListGitSyncRunsInput struct {
	ID    string `path:"id"`
	Limit int    `query:"limit" default:"20"`
}

type GitRepoSyncRunItem gitkb.SyncRun

type ListGitSyncRunsOutput struct {
	Body struct {
		Items []GitRepoSyncRunItem `json:"items"`
	}
}

type ReadGitBlobInput struct {
	ID   string `path:"id"`
	Ref  string `query:"ref"`
	Path string `query:"path" minLength:"1"`
}

type ReadGitBlobOutput struct {
	Body gitkb.FileBlob
}

type ListGitTreeInput struct {
	ID   string `path:"id"`
	Ref  string `query:"ref"`
	Path string `query:"path"`
}

type ListGitTreeOutput struct {
	Body gitkb.RepoTreeResult
}

// --- M6: mod-cloud-assets (Multi-Backend Cloud Drives & Conflict Center) ---

type ListAssetStoresOutput struct {
	Body struct {
		Items []cloudassets.AssetStore `json:"items"`
	}
}

type CreateAssetStoreBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		Slug          string                    `json:"slug,omitempty"`
		Name          string                    `json:"name" minLength:"1"`
		Provider      string                    `json:"provider" minLength:"1"`
		Role          string                    `json:"role,omitempty"`
		RootRef       string                    `json:"root_ref" minLength:"1"`
		AuthMode      string                    `json:"auth_mode,omitempty"`
		Credentials   json.RawMessage           `json:"credentials,omitempty"`
		WebhookSecret string                    `json:"webhook_secret,omitempty"`
		SyncMode      string                    `json:"sync_mode,omitempty"`
		MirrorPolicy  *cloudassets.MirrorPolicy `json:"mirror_policy,omitempty"`
		QuotaBytes    int64                     `json:"quota_bytes,omitempty"`
	}
}

type AssetStoreOutput struct {
	Body cloudassets.AssetStore
}

type SyncAssetStoreBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Trigger     string                   `json:"trigger,omitempty"`
		RemoteItems []cloudassets.RemoteItem `json:"remote_items,omitempty"`
		NextCursor  map[string]any           `json:"next_cursor,omitempty"`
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
		Items []cloudassets.ConflictRecord `json:"items"`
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
	Body cloudassets.ConflictRecord
}

func registerCloudAssetsRoutes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "list-space-asset-stores",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/asset-stores",
		Summary:     "List mounted cloud or self-hosted asset stores for a space (mod-cloud-assets)",
		Tags:        []string{"CloudAssets"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*ListAssetStoresOutput, error) {
		if deps.CloudAssets == nil {
			out := &ListAssetStoresOutput{}
			out.Body.Items = []cloudassets.AssetStore{}
			return out, nil
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := deps.CloudAssets.ListStores(ctx, sp.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []cloudassets.AssetStore{}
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
		if deps.CloudAssets == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "cloud-assets module unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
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
		store, err := deps.CloudAssets.BindStore(ctx, cloudassets.BindStoreInput{
			OrgID:         currentOrgID(ctx),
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
			CreatedBy:     currentUserID(ctx),
		})
		if err != nil {
			return nil, mapErr(err)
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
		if deps.CloudAssets == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "cloud-assets module unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		st, err := deps.CloudAssets.GetStore(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if st.SpaceID != sp.ID {
			return nil, huma.NewError(http.StatusNotFound, "asset store not found in space")
		}
		res, testErr := deps.CloudAssets.TestConnection(ctx, st.ID)
		if res == nil && testErr != nil {
			return nil, mapErr(testErr)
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
		if deps.CloudAssets == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "cloud-assets module unavailable")
		}
		st, err := deps.CloudAssets.GetStore(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, st.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		trigger := strings.TrimSpace(in.Body.Trigger)
		if trigger == "" {
			trigger = cloudassets.TriggerManual
		}
		var run cloudassets.SyncRun
		if len(in.Body.RemoteItems) > 0 {
			run, err = deps.CloudAssets.SyncDeltaWithOptions(ctx, cloudassets.SyncDeltaInput{
				StoreID:     in.ID,
				Trigger:     trigger,
				RemoteItems: in.Body.RemoteItems,
				NextCursor:  in.Body.NextCursor,
			})
		} else {
			run, err = deps.CloudAssets.SyncStore(ctx, in.ID, trigger)
		}
		if err != nil {
			return nil, mapErr(err)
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
		if deps.CloudAssets == nil {
			out := &ListAssetConflictsOutput{}
			out.Body.Items = []cloudassets.ConflictRecord{}
			return out, nil
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := deps.CloudAssets.ListConflicts(ctx, sp.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []cloudassets.ConflictRecord{}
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
		if deps.CloudAssets == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "cloud-assets module unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		rec, err := deps.CloudAssets.ResolveConflict(ctx, in.FileID, in.Body.Resolution)
		if err != nil {
			return nil, mapErr(err)
		}
		return &AssetConflictOutput{Body: rec}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-asset-store",
		Method:      http.MethodDelete,
		Path:        "/api/v1/asset-stores/{id}",
		Summary:     "Delete a bound cloud asset store",
		Tags:        []string{"CloudAssets"},
	}, func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.CloudAssets == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "cloud-assets module unavailable")
		}
		st, err := deps.CloudAssets.GetStore(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, st.SpaceID, auth.PermAdmin); err != nil {
			return nil, err
		}
		if err := deps.CloudAssets.DeleteStore(ctx, in.ID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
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
		if deps.CloudAssets == nil {
			out := &ListAssetSyncRunsOutput{}
			out.Body.Items = []AssetSyncRunView{}
			return out, nil
		}
		st, err := deps.CloudAssets.GetStore(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, st.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		runs, err := deps.CloudAssets.ListSyncRuns(ctx, in.ID, in.Limit)
		if err != nil {
			return nil, mapErr(err)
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
