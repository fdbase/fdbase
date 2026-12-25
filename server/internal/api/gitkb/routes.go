package gitkb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coregitkb "github.com/fdbase/fdbase/server/internal/modules/gitkb"
	"github.com/fdbase/fdbase/server/internal/storage"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, coregitkb.ErrInvalidWebhookSignature):
			return http.StatusUnauthorized, "AUTH_UNAUTHORIZED"
		case errors.Is(err, coregitkb.ErrSSRFBlocked):
			return http.StatusForbidden, "GITKB_SSRF_BLOCKED"
		case errors.Is(err, coregitkb.ErrNotFound):
			return http.StatusNotFound, "NOT_FOUND"
		case errors.Is(err, coregitkb.ErrConflict):
			return http.StatusConflict, "CONFLICT"
		case errors.Is(err, coregitkb.ErrQuotaExceeded):
			return http.StatusInsufficientStorage, "STORAGE_FULL"
		case errors.Is(err, coregitkb.ErrCommitUnreachable):
			return http.StatusBadRequest, "GITKB_COMMIT_UNREACHABLE"
		case errors.Is(err, coregitkb.ErrInvalidInput):
			return http.StatusBadRequest, "INVALID_INPUT"
		case errors.Is(err, coregitkb.ErrDatabaseRequired):
			return http.StatusServiceUnavailable, "DATABASE_REQUIRED"
		case errors.Is(err, coregitkb.ErrVaultRequired):
			return http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"
		default:
			return 0, ""
		}
	})
}

// Handler exposes mod-git-kb (Git Read-Only Bare Mirror & Code/Issue Knowledge Source) endpoints.
type Handler struct {
	Auth  *auth.Service
	Store storage.Store
	GitKB *coregitkb.Service
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(chi.Router, httpx.StreamingMounter) {}

// --- GitKB Schemas ---

type SpaceSlugPathInput struct {
	Slug string `path:"slug"`
}

type GitRepositoryView struct {
	ID               string                `json:"id"`
	OrgID            string                `json:"org_id"`
	SpaceID          string                `json:"space_id"`
	SpaceSlug        string                `json:"space_slug,omitempty"`
	Slug             string                `json:"slug"`
	Name             string                `json:"name"`
	Provider         string                `json:"provider"`
	RemoteURL        string                `json:"remote_url"`
	AuthMode         string                `json:"auth_mode"`
	HasAuth          bool                  `json:"has_auth"`
	HasWebhookSecret bool                  `json:"has_webhook_secret"`
	DefaultRef       string                `json:"default_ref,omitempty"`
	TrackedRefs      []string              `json:"tracked_refs"`
	PathFilters      coregitkb.PathFilters `json:"path_filters"`
	IndexPolicy      coregitkb.IndexPolicy `json:"index_policy"`
	SyncMode         string                `json:"sync_mode"`
	Status           string                `json:"status"`
	LastSyncedCommit string                `json:"last_synced_commit,omitempty"`
	LastCommitSHA    string                `json:"last_commit_sha,omitempty"`
	LastSyncedAt     *time.Time            `json:"last_synced_at,omitempty"`
	LastError        string                `json:"last_error,omitempty"`
	StorageBytes     int64                 `json:"storage_bytes"`
	RepoBytes        int64                 `json:"repo_bytes"`
	QuotaBytes       int64                 `json:"quota_bytes"`
	CreatedBy        string                `json:"created_by,omitempty"`
	CreatedAt        time.Time             `json:"created_at"`
	UpdatedAt        time.Time             `json:"updated_at"`
}

func toGitRepositoryView(r coregitkb.Repository) GitRepositoryView {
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
		Slug          string                 `json:"slug,omitempty"`
		Name          string                 `json:"name" minLength:"1"`
		Provider      string                 `json:"provider,omitempty" default:"github"`
		RemoteURL     string                 `json:"remote_url" minLength:"1"`
		AuthMode      string                 `json:"auth_mode,omitempty"`
		AuthSecret    string                 `json:"auth_secret,omitempty"`
		AuthToken     string                 `json:"auth_token,omitempty"`
		WebhookSecret string                 `json:"webhook_secret,omitempty"`
		DefaultRef    string                 `json:"default_ref,omitempty"`
		TrackedRefs   []string               `json:"tracked_refs,omitempty"`
		PathFilters   json.RawMessage        `json:"path_filters,omitempty"`
		IndexPolicy   *coregitkb.IndexPolicy `json:"index_policy,omitempty"`
		SyncMode      string                 `json:"sync_mode,omitempty"`
		QuotaBytes    int64                  `json:"quota_bytes,omitempty"`
		AllowLAN      bool                   `json:"allow_lan,omitempty"`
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
	ID            string              `json:"id"`
	OrgID         string              `json:"org_id"`
	RepoID        string              `json:"repo_id"`
	RepositoryID  string              `json:"repository_id"`
	Trigger       string              `json:"trigger"`
	Ref           string              `json:"ref"`
	BeforeSHA     string              `json:"before_sha,omitempty"`
	AfterSHA      string              `json:"after_sha,omitempty"`
	CommitSHA     string              `json:"commit_sha,omitempty"`
	Status        string              `json:"status"`
	FilesIndexed  int                 `json:"files_indexed"`
	ChunksWritten int                 `json:"chunks_written"`
	FilesSkipped  int                 `json:"files_skipped"`
	Stats         coregitkb.SyncStats `json:"stats"`
	Error         string              `json:"error,omitempty"`
	StartedAt     time.Time           `json:"started_at"`
	FinishedAt    *time.Time          `json:"finished_at,omitempty"`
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

type ListGitSyncRunsInput struct {
	ID    string `path:"id"`
	Limit int    `query:"limit" default:"20"`
}

type GitRepoSyncRunItem coregitkb.SyncRun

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
	Body coregitkb.FileBlob
}

type ListGitTreeInput struct {
	ID   string `path:"id"`
	Ref  string `query:"ref"`
	Path string `query:"path"`
}

type ListGitTreeOutput struct {
	Body coregitkb.RepoTreeResult
}

func normalizeGitProvider(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case coregitkb.ProviderGitHub, coregitkb.ProviderGitLab, coregitkb.ProviderGitee, coregitkb.ProviderGeneric:
		return strings.ToLower(strings.TrimSpace(raw))
	case "custom", "":
		return coregitkb.ProviderGeneric
	default:
		return strings.ToLower(strings.TrimSpace(raw))
	}
}

func parseGitPathFilters(raw json.RawMessage) *coregitkb.PathFilters {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	if strings.HasPrefix(trimmed, "[") {
		var inc []string
		if json.Unmarshal(raw, &inc) == nil && len(inc) > 0 {
			pf := coregitkb.PathFilters{Include: inc, Exclude: []string{}}
			return &pf
		}
		return nil
	}
	var pf coregitkb.PathFilters
	if json.Unmarshal(raw, &pf) == nil {
		return &pf
	}
	return nil
}

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-space-git-repositories",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/git/repositories",
		Summary:     "List read-only Git bare mirror repositories bound to a space (mod-git-kb)",
		Tags:        []string{"GitKB"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*ListGitRepositoriesOutput, error) {
		if h.GitKB == nil {
			out := &ListGitRepositoriesOutput{}
			out.Body.Items = []GitRepositoryView{}
			return out, nil
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		repos, err := h.GitKB.ListRepositories(ctx, sp.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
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
		if h.GitKB == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "git-kb module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		authSecret := strings.TrimSpace(in.Body.AuthSecret)
		if authSecret == "" {
			authSecret = strings.TrimSpace(in.Body.AuthToken)
		}
		authMode := strings.TrimSpace(in.Body.AuthMode)
		if authMode == "" && authSecret != "" {
			authMode = coregitkb.AuthModePAT
		}
		trackedRefs := in.Body.TrackedRefs
		if len(trackedRefs) == 0 && strings.TrimSpace(in.Body.DefaultRef) != "" {
			trackedRefs = []string{strings.TrimSpace(in.Body.DefaultRef)}
		}
		repo, err := h.GitKB.BindRepository(ctx, coregitkb.BindRepositoryInput{
			OrgID:         httpx.CurrentOrgID(ctx),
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
			CreatedBy:     httpx.CurrentUserID(ctx),
			AllowLAN:      in.Body.AllowLAN,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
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
		if h.GitKB == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "git-kb module unavailable")
		}
		repo, err := h.GitKB.GetRepository(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, repo.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		trigger := strings.TrimSpace(in.Body.Trigger)
		if trigger == "" {
			trigger = coregitkb.TriggerManual
		}
		run, err := h.GitKB.SyncRepository(ctx, in.ID, coregitkb.SyncRepositoryInput{
			Trigger:   trigger,
			Ref:       strings.TrimSpace(in.Body.Ref),
			ForceFull: in.Body.ForceFull,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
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
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.GitKB == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "git-kb module unavailable")
		}
		repo, err := h.GitKB.GetRepository(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, repo.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := h.GitKB.UnbindRepository(ctx, in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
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
		if h.GitKB == nil {
			out := &ListGitIssuesOutput{}
			out.Body.Items = []GitIssueView{}
			return out, nil
		}
		repo, err := h.GitKB.GetRepository(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, repo.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		issues, err := h.GitKB.ListIssues(ctx, in.ID, coregitkb.ListIssuesFilter{
			State:  strings.TrimSpace(in.State),
			Query:  strings.TrimSpace(in.Query),
			Limit:  in.Limit,
			Offset: in.Offset,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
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
		if h.GitKB == nil {
			out := &ListGitSyncRunsOutput{}
			out.Body.Items = []GitRepoSyncRunItem{}
			return out, nil
		}
		repo, err := h.GitKB.GetRepository(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, repo.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		runs, err := h.GitKB.ListSyncRuns(ctx, in.ID, in.Limit)
		if err != nil {
			return nil, httpx.MapErr(err)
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
		if h.GitKB == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "git-kb module unavailable")
		}
		repo, err := h.GitKB.GetRepository(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, repo.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		blob, err := h.GitKB.ReadFileBlob(ctx, in.ID, strings.TrimSpace(in.Ref), strings.TrimSpace(in.Path))
		if err != nil {
			return nil, httpx.MapErr(err)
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
		if h.GitKB == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "git-kb module unavailable")
		}
		repo, err := h.GitKB.GetRepository(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, repo.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		res, err := h.GitKB.ListRepoTree(ctx, in.ID, strings.TrimSpace(in.Ref), strings.TrimSpace(in.Path))
		if err != nil {
			return nil, httpx.MapErr(err)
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
