package projects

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
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	modprojects "github.com/fdbase/fdbase/server/internal/modules/projects"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, modprojects.ErrForbidden):
			return http.StatusForbidden, "FORBIDDEN"
		case errors.Is(err, modprojects.ErrNotFound):
			return http.StatusNotFound, "NOT_FOUND"
		case errors.Is(err, modprojects.ErrInvalidState):
			return http.StatusConflict, "PROJECTS_INVALID_STATE"
		case errors.Is(err, modprojects.ErrConflict):
			return http.StatusConflict, "CONFLICT"
		case errors.Is(err, modprojects.ErrInvalidInput):
			return http.StatusBadRequest, "INVALID_INPUT"
		default:
			return 0, ""
		}
	})
}

// Handler exposes Projects, Members, Links, Memories, and Context Pack IR HTTP endpoints.
type Handler struct {
	Auth       *auth.Service
	Store      storage.Store
	Projects   *modprojects.Service
	KBSearch   contracts.KBSearchBridge
	KBEmbedder contracts.QueryEmbedder
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(chi.Router, httpx.StreamingMounter) {}

type ListSpaceProjectsInput struct {
	Slug       string `path:"slug"`
	Status     string `query:"status"`
	Visibility string `query:"visibility"`
	Query      string `query:"q"`
}

type ListProjectsOutput struct {
	Body struct {
		Items []modprojects.Project `json:"items"`
	}
}

type CreateProjectBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		Slug          string                     `json:"slug,omitempty"`
		Name          string                     `json:"name" minLength:"1"`
		BriefMD       string                     `json:"brief_md,omitempty"`
		Visibility    string                     `json:"visibility,omitempty" default:"space"`
		ContextPolicy *modprojects.ContextPolicy `json:"context_policy,omitempty"`
	}
}

type ProjectOutput struct {
	Body modprojects.Project
}

type UpdateProjectBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Name          *string                    `json:"name,omitempty"`
		BriefMD       *string                    `json:"brief_md,omitempty"`
		Status        *string                    `json:"status,omitempty"`
		Visibility    *string                    `json:"visibility,omitempty"`
		ContextPolicy *modprojects.ContextPolicy `json:"context_policy,omitempty"`
	}
}

type ListProjectMembersOutput struct {
	Body struct {
		Items []modprojects.ProjectMember `json:"items"`
	}
}

type UpsertProjectMemberBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		UserID string `json:"user_id" minLength:"1"`
		Role   string `json:"role" enum:"owner,editor,viewer"`
	}
}

type ProjectMemberOutput struct {
	Body modprojects.ProjectMember
}

type ProjectMemberUserPathInput struct {
	ID     string `path:"id"`
	UserID string `path:"user_id"`
}

type ListProjectLinksOutput struct {
	Body struct {
		Items []modprojects.ProjectLink `json:"items"`
	}
}

type AddProjectLinkBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		TargetURI string   `json:"target_uri" minLength:"1"`
		Relation  string   `json:"relation,omitempty"`
		Pinned    bool     `json:"pinned,omitempty"`
		Weight    *float32 `json:"weight,omitempty"`
		Note      string   `json:"note,omitempty"`
	}
}

type ProjectLinkOutput struct {
	Body modprojects.ProjectLink
}

type DeleteProjectLinkInput struct {
	ID     string `path:"id"`
	LinkID string `path:"link_id"`
}

type UpdateProjectLinkBodyInput struct {
	ID     string `path:"id"`
	LinkID string `path:"link_id"`
	Body   struct {
		Relation *string  `json:"relation,omitempty"`
		Pinned   *bool    `json:"pinned,omitempty"`
		Weight   *float32 `json:"weight,omitempty"`
		Note     *string  `json:"note,omitempty"`
	}
}

type PackProjectContextBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Query        string   `json:"query,omitempty"`
		BudgetTokens int      `json:"budget_tokens,omitempty"`
		L1Invariants []string `json:"l1_invariants,omitempty"`
	}
}

type ContextPackItemView struct {
	ID          string `json:"id,omitempty"`
	Kind        string `json:"kind,omitempty"`
	Title       string `json:"title"`
	Content     string `json:"content"`
	Citation    string `json:"citation"`
	Authority   string `json:"authority"`
	Freshness   string `json:"freshness"`
	StaleReason string `json:"stale_reason,omitempty"`
	SourceRev   string `json:"source_rev,omitempty"`
	Pinned      bool   `json:"pinned,omitempty"`
	Compressed  bool   `json:"compressed,omitempty"`
	Truncated   bool   `json:"truncated,omitempty"`
	Tokens      int    `json:"tokens"`
}

type ContextPackSectionView struct {
	Key             string                `json:"key"`
	Name            string                `json:"name"`
	Title           string                `json:"title"`
	Weight          float64               `json:"weight"`
	AllocatedTokens int                   `json:"allocated_tokens"`
	BudgetTokens    int                   `json:"budget_tokens"`
	Tokens          int                   `json:"tokens"`
	UsedTokens      int                   `json:"used_tokens"`
	CompressedCount int                   `json:"compressed_count,omitempty"`
	DroppedCount    int                   `json:"dropped_count,omitempty"`
	Items           []ContextPackItemView `json:"items"`
}

type ContextPackManifestView struct {
	ProjectID       string            `json:"project_id"`
	SpaceID         string            `json:"space_id,omitempty"`
	SpaceSlug       string            `json:"space_slug,omitempty"`
	MemoryVersion   int               `json:"memory_version"`
	QueryHash       string            `json:"query_hash"`
	PackHash        string            `json:"pack_hash"`
	BudgetTokens    int               `json:"budget_tokens"`
	UsedTokens      int               `json:"used_tokens"`
	L1Tokens        int               `json:"l1_tokens"`
	SourceRevisions map[string]string `json:"source_revisions"`
	GeneratedAt     string            `json:"generated_at"`
}

type ContextPackOutput struct {
	Body struct {
		Manifest     ContextPackManifestView  `json:"manifest"`
		L1Invariants []string                 `json:"l1_invariants"`
		Sections     []ContextPackSectionView `json:"sections"`
		TotalTokens  int                      `json:"total_tokens"`
	}
}

type ListProjectMemoriesInput struct {
	ID        string `path:"id"`
	Status    string `query:"status"`
	Kind      string `query:"kind"`
	StaleOnly bool   `query:"stale_only"`
	Query     string `query:"q"`
}

type ListProjectMemoriesOutput struct {
	Body struct {
		Items []modprojects.ProjectMemory `json:"items"`
	}
}

type ProposeProjectMemoryBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Kind         string     `json:"kind" minLength:"1"`
		Title        string     `json:"title" minLength:"1"`
		ContentMD    string     `json:"content_md" minLength:"1"`
		Authority    string     `json:"authority,omitempty"`
		Confidence   *float32   `json:"confidence,omitempty"`
		SourceLinks  []string   `json:"source_links,omitempty"`
		SupersedesID string     `json:"supersedes_id,omitempty"`
		ExpiresAt    *time.Time `json:"expires_at,omitempty"`
	}
}

type ProjectMemoryActionPathInput struct {
	ID       string `path:"id"`
	MemoryID string `path:"memory_id"`
}

type ProjectMemoryOutput struct {
	Body modprojects.ProjectMemory
}

// CheckProjectAccess enforces space_grants ∩ project_members visibility for a resolved project.
func CheckProjectAccess(ctx context.Context, authSvc *auth.Service, projSvc *modprojects.Service, proj *modprojects.Project, write bool) error {
	if proj == nil {
		return httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "project not found")
	}
	userID, userRole, spacePerm, err := httpx.ResolveCallerSpacePerm(ctx, authSvc, proj.SpaceID)
	if err != nil {
		return err
	}
	if authSvc == nil {
		return nil
	}
	var allowed bool
	if write {
		allowed, err = projSvc.CanWriteProject(ctx, userID, userRole, spacePerm, proj.ID)
	} else {
		allowed, err = projSvc.CanReadProject(ctx, userID, userRole, spacePerm, proj.ID)
	}
	if err != nil {
		return httpx.MapErr(err)
	}
	if !allowed {
		return httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "insufficient project permission")
	}
	return nil
}

// CheckProjectIDAccess loads a project by ID, optionally verifies its space ownership, and checks read access.
func CheckProjectIDAccess(ctx context.Context, authSvc *auth.Service, projSvc *modprojects.Service, projectID, spaceID string) error {
	pid := strings.TrimSpace(projectID)
	if pid == "" || projSvc == nil {
		return nil
	}
	proj, err := projSvc.GetProject(ctx, pid)
	if err != nil {
		return httpx.MapErr(err)
	}
	if spaceID != "" && proj.SpaceID != spaceID {
		return httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "project does not belong to target space")
	}
	return CheckProjectAccess(ctx, authSvc, projSvc, proj, false)
}

func checkProjectManageAccess(ctx context.Context, authSvc *auth.Service, projSvc *modprojects.Service, proj *modprojects.Project) error {
	if proj == nil {
		return httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "project not found")
	}
	userID, userRole, spacePerm, err := httpx.ResolveCallerSpacePerm(ctx, authSvc, proj.SpaceID)
	if err != nil {
		return err
	}
	if authSvc == nil {
		return nil
	}
	allowed, err := projSvc.CanManageProject(ctx, userID, userRole, spacePerm, proj.ID)
	if err != nil {
		return httpx.MapErr(err)
	}
	if !allowed {
		return httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "project owner or admin permission required")
	}
	return nil
}

// requireHumanProjectReviewer enforces that approving/rejecting project memories is performed
// by a human interactive session (cookie) rather than an autonomous agent RunToken or Bearer PAT.
func requireHumanProjectReviewer(ctx context.Context, authSvc *auth.Service) error {
	if authSvc == nil {
		return nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
	}
	if p.AuthMethod != auth.AuthMethodCookie {
		return httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "human interactive review required to approve or reject project memories")
	}
	return nil
}

// CheckCollabURIProjectAccess enforces private project ACL intersection whenever a collab
// backlink or comment targets a project or project-memory fdb:// URI.
func CheckCollabURIProjectAccess(ctx context.Context, authSvc *auth.Service, projSvc *modprojects.Service, rawURI string, write bool) error {
	if projSvc == nil || strings.TrimSpace(rawURI) == "" {
		return nil
	}
	parsed, err := extsdk.ParseURI(strings.TrimSpace(rawURI))
	if err != nil {
		return nil
	}
	if parsed.Provider != "projects" && parsed.Provider != "ext:projects" {
		return nil
	}
	switch parsed.Kind {
	case "project":
		proj, pErr := projSvc.GetProject(ctx, parsed.ResourceID)
		if pErr != nil {
			if errors.Is(pErr, modprojects.ErrNotFound) {
				return nil
			}
			return httpx.MapErr(pErr)
		}
		return CheckProjectAccess(ctx, authSvc, projSvc, proj, write)
	case "memory":
		mem, mErr := projSvc.GetMemoryByID(ctx, parsed.ResourceID)
		if mErr != nil {
			if errors.Is(mErr, modprojects.ErrNotFound) {
				return nil
			}
			return httpx.MapErr(mErr)
		}
		proj, pErr := projSvc.GetProject(ctx, mem.ProjectID)
		if pErr != nil {
			if errors.Is(pErr, modprojects.ErrNotFound) {
				return nil
			}
			return httpx.MapErr(pErr)
		}
		return CheckProjectAccess(ctx, authSvc, projSvc, proj, write)
	default:
		return nil
	}
}

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-space-projects",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/projects",
		Summary:     "List projects inside a space enforcing space_grants ∩ project_members visibility",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *ListSpaceProjectsInput) (*ListProjectsOutput, error) {
		if h.Projects == nil {
			out := &ListProjectsOutput{}
			out.Body.Items = []modprojects.Project{}
			return out, nil
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		userID, userRole, spacePerm, err := httpx.ResolveCallerSpacePerm(ctx, h.Auth, sp.ID)
		if err != nil {
			return nil, err
		}
		items, err := h.Projects.ListProjects(ctx, modprojects.ListProjectsFilter{
			OrgID:      httpx.CurrentOrgID(ctx),
			SpaceID:    sp.ID,
			Status:     strings.TrimSpace(in.Status),
			Visibility: strings.TrimSpace(in.Visibility),
			Query:      strings.TrimSpace(in.Query),
			UserID:     userID,
			UserRole:   userRole,
			SpacePerm:  spacePerm,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []modprojects.Project{}
		}
		out := &ListProjectsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space-project",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/projects",
		Summary:       "Create a project context boundary inside a space (mod-projects)",
		Tags:          []string{"Projects"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateProjectBodyInput) (*ProjectOutput, error) {
		if h.Projects == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "projects module unavailable")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		proj, err := h.Projects.CreateProject(ctx, modprojects.CreateProjectInput{
			OrgID:         httpx.CurrentOrgID(ctx),
			SpaceID:       sp.ID,
			SpaceSlug:     sp.Slug,
			Slug:          in.Body.Slug,
			Name:          in.Body.Name,
			BriefMD:       in.Body.BriefMD,
			Visibility:    in.Body.Visibility,
			OwnerID:       httpx.CurrentUserID(ctx),
			ContextPolicy: in.Body.ContextPolicy,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ProjectOutput{Body: *proj}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-project",
		Method:      http.MethodGet,
		Path:        "/api/v1/projects/{id}",
		Summary:     "Get project metadata and context policy",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*ProjectOutput, error) {
		if h.Projects == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "projects module unavailable")
		}
		proj, err := h.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := CheckProjectAccess(ctx, h.Auth, h.Projects, proj, false); err != nil {
			return nil, err
		}
		return &ProjectOutput{Body: *proj}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-project",
		Method:      http.MethodPatch,
		Path:        "/api/v1/projects/{id}",
		Summary:     "Update project brief, status, visibility, or context policy",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *UpdateProjectBodyInput) (*ProjectOutput, error) {
		if h.Projects == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "projects module unavailable")
		}
		proj, err := h.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if in.Body.Visibility != nil && !strings.EqualFold(strings.TrimSpace(*in.Body.Visibility), proj.Visibility) {
			if err := checkProjectManageAccess(ctx, h.Auth, h.Projects, proj); err != nil {
				return nil, err
			}
		} else {
			if err := CheckProjectAccess(ctx, h.Auth, h.Projects, proj, true); err != nil {
				return nil, err
			}
		}
		status := in.Body.Status
		if status != nil && strings.EqualFold(strings.TrimSpace(*status), "completed") {
			normalized := modprojects.StatusArchived
			status = &normalized
		}
		updated, err := h.Projects.UpdateProject(ctx, in.ID, modprojects.UpdateProjectInput{
			Name:          in.Body.Name,
			BriefMD:       in.Body.BriefMD,
			Status:        status,
			Visibility:    in.Body.Visibility,
			ContextPolicy: in.Body.ContextPolicy,
			ActorID:       httpx.CurrentUserID(ctx),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ProjectOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-project",
		Method:      http.MethodDelete,
		Path:        "/api/v1/projects/{id}",
		Summary:     "Delete a project scoped to the organization",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.Projects == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "projects module unavailable")
		}
		proj, err := h.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := CheckProjectAccess(ctx, h.Auth, h.Projects, proj, true); err != nil {
			return nil, err
		}
		if err := h.Projects.DeleteProject(ctx, httpx.CurrentOrgID(ctx), in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-project-members",
		Method:      http.MethodGet,
		Path:        "/api/v1/projects/{id}/members",
		Summary:     "List project members for private project ACL intersection",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*ListProjectMembersOutput, error) {
		if h.Projects == nil {
			out := &ListProjectMembersOutput{}
			out.Body.Items = []modprojects.ProjectMember{}
			return out, nil
		}
		proj, err := h.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := CheckProjectAccess(ctx, h.Auth, h.Projects, proj, false); err != nil {
			return nil, err
		}
		items, err := h.Projects.ListMembers(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []modprojects.ProjectMember{}
		}
		out := &ListProjectMembersOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "upsert-project-member",
		Method:      http.MethodPost,
		Path:        "/api/v1/projects/{id}/members",
		Summary:     "Add or update a member on a project",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *UpsertProjectMemberBodyInput) (*ProjectMemberOutput, error) {
		if h.Projects == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "projects module unavailable")
		}
		proj, err := h.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := checkProjectManageAccess(ctx, h.Auth, h.Projects, proj); err != nil {
			return nil, err
		}
		member, err := h.Projects.UpsertMember(ctx, modprojects.UpsertMemberInput{
			ProjectID: in.ID,
			UserID:    in.Body.UserID,
			Role:      in.Body.Role,
			AddedBy:   httpx.CurrentUserID(ctx),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ProjectMemberOutput{Body: *member}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "remove-project-member",
		Method:      http.MethodDelete,
		Path:        "/api/v1/projects/{id}/members/{user_id}",
		Summary:     "Remove a member from a project",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *ProjectMemberUserPathInput) (*httpx.DeletedOutput, error) {
		if h.Projects == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "projects module unavailable")
		}
		proj, err := h.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := checkProjectManageAccess(ctx, h.Auth, h.Projects, proj); err != nil {
			return nil, err
		}
		if err := h.Projects.RemoveMemberInOrg(ctx, httpx.CurrentOrgID(ctx), in.ID, in.UserID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.UserID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-project-links",
		Method:      http.MethodGet,
		Path:        "/api/v1/projects/{id}/links",
		Summary:     "List loosely-coupled fdb:// and https:// links mounted on a project",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*ListProjectLinksOutput, error) {
		if h.Projects == nil {
			out := &ListProjectLinksOutput{}
			out.Body.Items = []modprojects.ProjectLink{}
			return out, nil
		}
		proj, err := h.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := CheckProjectAccess(ctx, h.Auth, h.Projects, proj, false); err != nil {
			return nil, err
		}
		items, err := h.Projects.ListLinks(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []modprojects.ProjectLink{}
		}
		out := &ListProjectLinksOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "add-project-link",
		Method:        http.MethodPost,
		Path:          "/api/v1/projects/{id}/links",
		Summary:       "Mount an fdb:// or https:// resource link onto a project",
		Tags:          []string{"Projects"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *AddProjectLinkBodyInput) (*ProjectLinkOutput, error) {
		if h.Projects == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "projects module unavailable")
		}
		proj, err := h.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := CheckProjectAccess(ctx, h.Auth, h.Projects, proj, true); err != nil {
			return nil, err
		}
		link, err := h.Projects.AddLink(ctx, modprojects.AddLinkInput{
			ProjectID: in.ID,
			TargetURI: in.Body.TargetURI,
			Relation:  in.Body.Relation,
			Pinned:    in.Body.Pinned,
			Weight:    in.Body.Weight,
			Note:      in.Body.Note,
			AddedBy:   httpx.CurrentUserID(ctx),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ProjectLinkOutput{Body: *link}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-project-link",
		Method:      http.MethodPatch,
		Path:        "/api/v1/projects/{id}/links/{link_id}",
		Summary:     "Update relation, pinned, weight, or note on a mounted project link",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *UpdateProjectLinkBodyInput) (*ProjectLinkOutput, error) {
		if h.Projects == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "projects module unavailable")
		}
		proj, err := h.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := CheckProjectAccess(ctx, h.Auth, h.Projects, proj, true); err != nil {
			return nil, err
		}
		updated, err := h.Projects.UpdateLink(ctx, modprojects.UpdateLinkInput{
			ProjectID: in.ID,
			LinkID:    in.LinkID,
			Relation:  in.Body.Relation,
			Pinned:    in.Body.Pinned,
			Weight:    in.Body.Weight,
			Note:      in.Body.Note,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ProjectLinkOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-project-link",
		Method:      http.MethodDelete,
		Path:        "/api/v1/projects/{id}/links/{link_id}",
		Summary:     "Unmount a link from a project",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *DeleteProjectLinkInput) (*httpx.DeletedOutput, error) {
		if h.Projects == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "projects module unavailable")
		}
		proj, err := h.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := CheckProjectAccess(ctx, h.Auth, h.Projects, proj, true); err != nil {
			return nil, err
		}
		if err := h.Projects.RemoveLink(ctx, in.ID, in.LinkID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.LinkID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "pack-project-context",
		Method:      http.MethodPost,
		Path:        "/api/v1/projects/{id}/context/pack",
		Summary:     "Assemble a deterministic 7-section Context Pack IR with citations, freshness, and PackHash",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *PackProjectContextBodyInput) (*ContextPackOutput, error) {
		if h.Projects == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "projects module unavailable")
		}
		proj, err := h.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := CheckProjectAccess(ctx, h.Auth, h.Projects, proj, false); err != nil {
			return nil, err
		}
		var fetcher modprojects.EvidenceFetcher
		if h.KBSearch != nil && strings.TrimSpace(in.Body.Query) != "" {
			fetcher = func(fCtx context.Context, p *modprojects.Project, _ []modprojects.ProjectLink, query string) ([]modprojects.ContextItem, error) {
				searchIn := contracts.KBSearchBridgeInput{
					AllowedSpaceIDs: []string{p.SpaceID},
					Query:           query,
					TopK:            6,
				}
				if h.KBEmbedder != nil {
					if vec, model, dim, ok := h.KBEmbedder.EmbedQuery(fCtx, p.OrgID, p.SpaceID, query); ok {
						searchIn.QueryEmbedding = vec
						searchIn.EmbeddingModel = model
						searchIn.EmbeddingDim = dim
					}
				}
				hits, sErr := h.KBSearch.Search(fCtx, searchIn)
				if sErr != nil || len(hits) == 0 {
					return nil, nil
				}
				items := make([]modprojects.ContextItem, 0, len(hits))
				for _, hit := range hits {
					title := hit.HeadingPath
					if title == "" {
						title = hit.SourceURI
					}
					items = append(items, modprojects.ContextItem{
						ID:        hit.ChunkID,
						Kind:      hit.SourceKind,
						Title:     title,
						Content:   hit.Snippet,
						Citation:  hit.SourceURI,
						Authority: modprojects.AuthorityInferred,
						Freshness: modprojects.FreshnessFresh,
						SourceRev: hit.SourceRev,
					})
				}
				return items, nil
			}
		}

		pack, err := h.Projects.AssembleContextPack(ctx, modprojects.AssembleInput{
			ProjectID:       in.ID,
			Query:           in.Body.Query,
			BudgetTokens:    in.Body.BudgetTokens,
			L1Invariants:    in.Body.L1Invariants,
			EvidenceFetcher: fetcher,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		sections := make([]ContextPackSectionView, 0, len(pack.Sections))
		for _, sec := range pack.Sections {
			items := make([]ContextPackItemView, 0, len(sec.Items))
			for _, it := range sec.Items {
				items = append(items, ContextPackItemView{
					ID:          it.ID,
					Kind:        it.Kind,
					Title:       it.Title,
					Content:     it.Content,
					Citation:    it.Citation,
					Authority:   it.Authority,
					Freshness:   it.Freshness,
					StaleReason: it.StaleReason,
					SourceRev:   it.SourceRev,
					Pinned:      it.Pinned,
					Compressed:  it.Compressed,
					Truncated:   it.Compressed,
					Tokens:      it.Tokens,
				})
			}
			sections = append(sections, ContextPackSectionView{
				Key:             sec.Key,
				Name:            sec.Key,
				Title:           sec.Title,
				Weight:          sec.Weight,
				AllocatedTokens: sec.AllocatedTokens,
				BudgetTokens:    sec.AllocatedTokens,
				Tokens:          sec.Tokens,
				UsedTokens:      sec.Tokens,
				CompressedCount: sec.CompressedCount,
				DroppedCount:    sec.DroppedCount,
				Items:           items,
			})
		}
		revs := pack.Manifest.SourceRevisions
		if revs == nil {
			revs = map[string]string{}
		}
		l1 := pack.L1Invariants
		if l1 == nil {
			l1 = []string{}
		}
		out := &ContextPackOutput{}
		out.Body.Manifest = ContextPackManifestView{
			ProjectID:       pack.Manifest.ProjectID,
			SpaceID:         pack.Manifest.SpaceID,
			SpaceSlug:       pack.Manifest.SpaceSlug,
			MemoryVersion:   pack.Manifest.MemoryVersion,
			QueryHash:       pack.Manifest.QueryHash,
			PackHash:        pack.Manifest.PackHash,
			BudgetTokens:    pack.Manifest.BudgetTokens,
			UsedTokens:      pack.Manifest.UsedTokens,
			L1Tokens:        pack.Manifest.L1Tokens,
			SourceRevisions: revs,
			GeneratedAt:     time.Now().UTC().Format(time.RFC3339),
		}
		out.Body.L1Invariants = l1
		out.Body.Sections = sections
		out.Body.TotalTokens = pack.TotalTokens
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-project-memories",
		Method:      http.MethodGet,
		Path:        "/api/v1/projects/{id}/memories",
		Summary:     "List project memories across proposed, active, stale, superseded, and rejected states",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *ListProjectMemoriesInput) (*ListProjectMemoriesOutput, error) {
		if h.Projects == nil {
			out := &ListProjectMemoriesOutput{}
			out.Body.Items = []modprojects.ProjectMemory{}
			return out, nil
		}
		proj, err := h.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := CheckProjectAccess(ctx, h.Auth, h.Projects, proj, false); err != nil {
			return nil, err
		}
		items, err := h.Projects.ListMemories(ctx, modprojects.ListMemoriesFilter{
			ProjectID: in.ID,
			Status:    strings.TrimSpace(in.Status),
			Kind:      strings.TrimSpace(in.Kind),
			StaleOnly: in.StaleOnly,
			Query:     strings.TrimSpace(in.Query),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []modprojects.ProjectMemory{}
		}
		out := &ListProjectMemoriesOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "propose-project-memory",
		Method:        http.MethodPost,
		Path:          "/api/v1/projects/{id}/memories",
		Summary:       "Propose a structured project memory (always starts as proposed until approved)",
		Tags:          []string{"Projects"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *ProposeProjectMemoryBodyInput) (*ProjectMemoryOutput, error) {
		if h.Projects == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "projects module unavailable")
		}
		proj, err := h.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := CheckProjectAccess(ctx, h.Auth, h.Projects, proj, true); err != nil {
			return nil, err
		}
		mem, err := h.Projects.ProposeMemory(ctx, modprojects.ProposeMemoryInput{
			ProjectID:    in.ID,
			Kind:         in.Body.Kind,
			Title:        in.Body.Title,
			ContentMD:    in.Body.ContentMD,
			Authority:    in.Body.Authority,
			Confidence:   in.Body.Confidence,
			SourceLinks:  in.Body.SourceLinks,
			SupersedesID: in.Body.SupersedesID,
			ProposedBy:   httpx.CurrentUserID(ctx),
			ExpiresAt:    in.Body.ExpiresAt,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ProjectMemoryOutput{Body: *mem}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "approve-project-memory",
		Method:      http.MethodPost,
		Path:        "/api/v1/projects/{id}/memories/{memory_id}/approve",
		Summary:     "Approve a proposed project memory, supersede prior entry if linked, and bump memory_version",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *ProjectMemoryActionPathInput) (*ProjectMemoryOutput, error) {
		if h.Projects == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "projects module unavailable")
		}
		if err := requireHumanProjectReviewer(ctx, h.Auth); err != nil {
			return nil, err
		}
		proj, err := h.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := CheckProjectAccess(ctx, h.Auth, h.Projects, proj, true); err != nil {
			return nil, err
		}
		mem, err := h.Projects.ApproveMemory(ctx, in.ID, in.MemoryID, httpx.CurrentUserID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ProjectMemoryOutput{Body: *mem}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "reject-project-memory",
		Method:      http.MethodPost,
		Path:        "/api/v1/projects/{id}/memories/{memory_id}/reject",
		Summary:     "Reject a proposed project memory",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *ProjectMemoryActionPathInput) (*ProjectMemoryOutput, error) {
		if h.Projects == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "projects module unavailable")
		}
		if err := requireHumanProjectReviewer(ctx, h.Auth); err != nil {
			return nil, err
		}
		proj, err := h.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := CheckProjectAccess(ctx, h.Auth, h.Projects, proj, true); err != nil {
			return nil, err
		}
		mem, err := h.Projects.RejectMemory(ctx, in.ID, in.MemoryID, httpx.CurrentUserID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ProjectMemoryOutput{Body: *mem}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "archive-project-memory",
		Method:      http.MethodPost,
		Path:        "/api/v1/projects/{id}/memories/{memory_id}/archive",
		Summary:     "Archive an active or proposed project memory and invalidate Context Pack cache",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *ProjectMemoryActionPathInput) (*ProjectMemoryOutput, error) {
		if h.Projects == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "projects module unavailable")
		}
		proj, err := h.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := CheckProjectAccess(ctx, h.Auth, h.Projects, proj, true); err != nil {
			return nil, err
		}
		mem, err := h.Projects.ArchiveMemory(ctx, in.ID, in.MemoryID, httpx.CurrentUserID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ProjectMemoryOutput{Body: *mem}, nil
	})
}
