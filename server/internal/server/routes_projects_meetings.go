package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/kb"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"io"
	"net/http"
	"strings"
	"time"
)

// --- M5: mod-projects (Project Context & Context Pack IR) Schemas & Routes ---

type ListSpaceProjectsInput struct {
	Slug       string `path:"slug"`
	Status     string `query:"status"`
	Visibility string `query:"visibility"`
	Query      string `query:"q"`
}

type ListProjectsOutput struct {
	Body struct {
		Items []projects.Project `json:"items"`
	}
}

type CreateProjectBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		Slug          string                  `json:"slug,omitempty"`
		Name          string                  `json:"name" minLength:"1"`
		BriefMD       string                  `json:"brief_md,omitempty"`
		Visibility    string                  `json:"visibility,omitempty" default:"space"`
		ContextPolicy *projects.ContextPolicy `json:"context_policy,omitempty"`
	}
}

type ProjectOutput struct {
	Body projects.Project
}

type UpdateProjectBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Name          *string                 `json:"name,omitempty"`
		BriefMD       *string                 `json:"brief_md,omitempty"`
		Status        *string                 `json:"status,omitempty"`
		Visibility    *string                 `json:"visibility,omitempty"`
		ContextPolicy *projects.ContextPolicy `json:"context_policy,omitempty"`
	}
}

type ListProjectMembersOutput struct {
	Body struct {
		Items []projects.ProjectMember `json:"items"`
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
	Body projects.ProjectMember
}

type ListProjectLinksOutput struct {
	Body struct {
		Items []projects.ProjectLink `json:"items"`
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
	Body projects.ProjectLink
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
		Items []projects.ProjectMemory `json:"items"`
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
	Body projects.ProjectMemory
}

func checkProjectAccess(ctx context.Context, deps Dependencies, proj *projects.Project, write bool) error {
	if proj == nil {
		return huma.Error404NotFound("project not found")
	}
	userID, userRole, spacePerm, err := resolveCallerSpacePerm(ctx, deps, proj.SpaceID)
	if err != nil {
		return err
	}
	if deps.Auth == nil {
		return nil
	}
	var allowed bool
	if write {
		allowed, err = deps.Projects.CanWriteProject(ctx, userID, userRole, spacePerm, proj.ID)
	} else {
		allowed, err = deps.Projects.CanReadProject(ctx, userID, userRole, spacePerm, proj.ID)
	}
	if err != nil {
		return mapErr(err)
	}
	if !allowed {
		return huma.Error403Forbidden("insufficient project permission")
	}
	return nil
}

func checkProjectManageAccess(ctx context.Context, deps Dependencies, proj *projects.Project) error {
	if proj == nil {
		return huma.Error404NotFound("project not found")
	}
	userID, userRole, spacePerm, err := resolveCallerSpacePerm(ctx, deps, proj.SpaceID)
	if err != nil {
		return err
	}
	if deps.Auth == nil {
		return nil
	}
	allowed, err := deps.Projects.CanManageProject(ctx, userID, userRole, spacePerm, proj.ID)
	if err != nil {
		return mapErr(err)
	}
	if !allowed {
		return huma.Error403Forbidden("project owner or admin permission required")
	}
	return nil
}

// requireHumanProjectReviewer enforces that approving/rejecting project memories is performed
// by a human interactive session (cookie) rather than an autonomous agent RunToken or Bearer PAT.
func requireHumanProjectReviewer(ctx context.Context, deps Dependencies) error {
	if deps.Auth == nil {
		return nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return huma.Error401Unauthorized("authentication required")
	}
	if p.AuthMethod != auth.AuthMethodCookie {
		return huma.Error403Forbidden("human interactive review required to approve or reject project memories")
	}
	return nil
}

// checkCollabURIProjectAccess enforces private project ACL intersection whenever a collab
// backlink or comment targets a project or project-memory fdb:// URI.
func checkCollabURIProjectAccess(ctx context.Context, deps Dependencies, rawURI string, write bool) error {
	if deps.Projects == nil || strings.TrimSpace(rawURI) == "" {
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
		proj, pErr := deps.Projects.GetProject(ctx, parsed.ResourceID)
		if pErr != nil {
			if errors.Is(pErr, projects.ErrNotFound) {
				return nil
			}
			return mapErr(pErr)
		}
		return checkProjectAccess(ctx, deps, proj, write)
	case "memory":
		mem, mErr := deps.Projects.GetMemoryByID(ctx, parsed.ResourceID)
		if mErr != nil {
			if errors.Is(mErr, projects.ErrNotFound) {
				return nil
			}
			return mapErr(mErr)
		}
		proj, pErr := deps.Projects.GetProject(ctx, mem.ProjectID)
		if pErr != nil {
			if errors.Is(pErr, projects.ErrNotFound) {
				return nil
			}
			return mapErr(pErr)
		}
		return checkProjectAccess(ctx, deps, proj, write)
	default:
		return nil
	}
}

func registerProjectRoutes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "list-space-projects",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/projects",
		Summary:     "List projects inside a space enforcing space_grants ∩ project_members visibility",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *ListSpaceProjectsInput) (*ListProjectsOutput, error) {
		if deps.Projects == nil {
			out := &ListProjectsOutput{}
			out.Body.Items = []projects.Project{}
			return out, nil
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		userID, userRole, spacePerm, err := resolveCallerSpacePerm(ctx, deps, sp.ID)
		if err != nil {
			return nil, err
		}
		items, err := deps.Projects.ListProjects(ctx, projects.ListProjectsFilter{
			OrgID:      currentOrgID(ctx),
			SpaceID:    sp.ID,
			Status:     strings.TrimSpace(in.Status),
			Visibility: strings.TrimSpace(in.Visibility),
			Query:      strings.TrimSpace(in.Query),
			UserID:     userID,
			UserRole:   userRole,
			SpacePerm:  spacePerm,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []projects.Project{}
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
		if deps.Projects == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "projects module unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		proj, err := deps.Projects.CreateProject(ctx, projects.CreateProjectInput{
			OrgID:         currentOrgID(ctx),
			SpaceID:       sp.ID,
			SpaceSlug:     sp.Slug,
			Slug:          in.Body.Slug,
			Name:          in.Body.Name,
			BriefMD:       in.Body.BriefMD,
			Visibility:    in.Body.Visibility,
			OwnerID:       currentUserID(ctx),
			ContextPolicy: in.Body.ContextPolicy,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &ProjectOutput{Body: *proj}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-project",
		Method:      http.MethodGet,
		Path:        "/api/v1/projects/{id}",
		Summary:     "Get project metadata and context policy",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *IDPathInput) (*ProjectOutput, error) {
		if deps.Projects == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "projects module unavailable")
		}
		proj, err := deps.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkProjectAccess(ctx, deps, proj, false); err != nil {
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
		if deps.Projects == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "projects module unavailable")
		}
		proj, err := deps.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if in.Body.Visibility != nil && !strings.EqualFold(strings.TrimSpace(*in.Body.Visibility), proj.Visibility) {
			if err := checkProjectManageAccess(ctx, deps, proj); err != nil {
				return nil, err
			}
		} else {
			if err := checkProjectAccess(ctx, deps, proj, true); err != nil {
				return nil, err
			}
		}
		status := in.Body.Status
		if status != nil && strings.EqualFold(strings.TrimSpace(*status), "completed") {
			normalized := projects.StatusArchived
			status = &normalized
		}
		updated, err := deps.Projects.UpdateProject(ctx, in.ID, projects.UpdateProjectInput{
			Name:          in.Body.Name,
			BriefMD:       in.Body.BriefMD,
			Status:        status,
			Visibility:    in.Body.Visibility,
			ContextPolicy: in.Body.ContextPolicy,
			ActorID:       currentUserID(ctx),
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &ProjectOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-project",
		Method:      http.MethodDelete,
		Path:        "/api/v1/projects/{id}",
		Summary:     "Delete a project scoped to the organization",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.Projects == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "projects module unavailable")
		}
		proj, err := deps.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkProjectAccess(ctx, deps, proj, true); err != nil {
			return nil, err
		}
		if err := deps.Projects.DeleteProject(ctx, currentOrgID(ctx), in.ID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-project-members",
		Method:      http.MethodGet,
		Path:        "/api/v1/projects/{id}/members",
		Summary:     "List project members for private project ACL intersection",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *IDPathInput) (*ListProjectMembersOutput, error) {
		if deps.Projects == nil {
			out := &ListProjectMembersOutput{}
			out.Body.Items = []projects.ProjectMember{}
			return out, nil
		}
		proj, err := deps.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkProjectAccess(ctx, deps, proj, false); err != nil {
			return nil, err
		}
		items, err := deps.Projects.ListMembers(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []projects.ProjectMember{}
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
		if deps.Projects == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "projects module unavailable")
		}
		proj, err := deps.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkProjectManageAccess(ctx, deps, proj); err != nil {
			return nil, err
		}
		member, err := deps.Projects.UpsertMember(ctx, projects.UpsertMemberInput{
			ProjectID: in.ID,
			UserID:    in.Body.UserID,
			Role:      in.Body.Role,
			AddedBy:   currentUserID(ctx),
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &ProjectMemberOutput{Body: *member}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "remove-project-member",
		Method:      http.MethodDelete,
		Path:        "/api/v1/projects/{id}/members/{user_id}",
		Summary:     "Remove a member from a project",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *ProjectMemberUserPathInput) (*DeletedOutput, error) {
		if deps.Projects == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "projects module unavailable")
		}
		proj, err := deps.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkProjectManageAccess(ctx, deps, proj); err != nil {
			return nil, err
		}
		if err := deps.Projects.RemoveMemberInOrg(ctx, currentOrgID(ctx), in.ID, in.UserID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
		out.Body.Deleted = in.UserID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-project-links",
		Method:      http.MethodGet,
		Path:        "/api/v1/projects/{id}/links",
		Summary:     "List loosely-coupled fdb:// and https:// links mounted on a project",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *IDPathInput) (*ListProjectLinksOutput, error) {
		if deps.Projects == nil {
			out := &ListProjectLinksOutput{}
			out.Body.Items = []projects.ProjectLink{}
			return out, nil
		}
		proj, err := deps.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkProjectAccess(ctx, deps, proj, false); err != nil {
			return nil, err
		}
		items, err := deps.Projects.ListLinks(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []projects.ProjectLink{}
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
		if deps.Projects == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "projects module unavailable")
		}
		proj, err := deps.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkProjectAccess(ctx, deps, proj, true); err != nil {
			return nil, err
		}
		link, err := deps.Projects.AddLink(ctx, projects.AddLinkInput{
			ProjectID: in.ID,
			TargetURI: in.Body.TargetURI,
			Relation:  in.Body.Relation,
			Pinned:    in.Body.Pinned,
			Weight:    in.Body.Weight,
			Note:      in.Body.Note,
			AddedBy:   currentUserID(ctx),
		})
		if err != nil {
			return nil, mapErr(err)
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
		if deps.Projects == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "projects module unavailable")
		}
		proj, err := deps.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkProjectAccess(ctx, deps, proj, true); err != nil {
			return nil, err
		}
		updated, err := deps.Projects.UpdateLink(ctx, projects.UpdateLinkInput{
			ProjectID: in.ID,
			LinkID:    in.LinkID,
			Relation:  in.Body.Relation,
			Pinned:    in.Body.Pinned,
			Weight:    in.Body.Weight,
			Note:      in.Body.Note,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &ProjectLinkOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-project-link",
		Method:      http.MethodDelete,
		Path:        "/api/v1/projects/{id}/links/{link_id}",
		Summary:     "Unmount a link from a project",
		Tags:        []string{"Projects"},
	}, func(ctx context.Context, in *DeleteProjectLinkInput) (*DeletedOutput, error) {
		if deps.Projects == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "projects module unavailable")
		}
		proj, err := deps.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkProjectAccess(ctx, deps, proj, true); err != nil {
			return nil, err
		}
		if err := deps.Projects.RemoveLink(ctx, in.ID, in.LinkID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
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
		if deps.Projects == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "projects module unavailable")
		}
		proj, err := deps.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkProjectAccess(ctx, deps, proj, false); err != nil {
			return nil, err
		}
		var fetcher projects.EvidenceFetcher
		if deps.KBSearch != nil && strings.TrimSpace(in.Body.Query) != "" {
			fetcher = func(fCtx context.Context, p *projects.Project, _ []projects.ProjectLink, query string) ([]projects.ContextItem, error) {
				searchIn := kb.SearchInput{
					AllowedSpaceIDs: []string{p.SpaceID},
					Query:           query,
					TopK:            6,
				}
				if deps.KBEmbedder != nil {
					if vec, model, dim, ok := deps.KBEmbedder.EmbedQuery(fCtx, p.OrgID, p.SpaceID, query); ok {
						searchIn.QueryEmbedding = vec
						searchIn.EmbeddingModel = model
						searchIn.EmbeddingDim = dim
					}
				}
				hits, sErr := deps.KBSearch.Search(fCtx, searchIn)
				if sErr != nil || len(hits) == 0 {
					return nil, nil
				}
				items := make([]projects.ContextItem, 0, len(hits))
				for _, h := range hits {
					title := h.HeadingPath
					if title == "" {
						title = h.SourceURI
					}
					items = append(items, projects.ContextItem{
						ID:        h.ChunkID,
						Kind:      h.SourceKind,
						Title:     title,
						Content:   h.Snippet,
						Citation:  h.SourceURI,
						Authority: projects.AuthorityInferred,
						Freshness: projects.FreshnessFresh,
						SourceRev: h.SourceRev,
					})
				}
				return items, nil
			}
		}

		pack, err := deps.Projects.AssembleContextPack(ctx, projects.AssembleInput{
			ProjectID:       in.ID,
			Query:           in.Body.Query,
			BudgetTokens:    in.Body.BudgetTokens,
			L1Invariants:    in.Body.L1Invariants,
			EvidenceFetcher: fetcher,
		})
		if err != nil {
			return nil, mapErr(err)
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
		if deps.Projects == nil {
			out := &ListProjectMemoriesOutput{}
			out.Body.Items = []projects.ProjectMemory{}
			return out, nil
		}
		proj, err := deps.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkProjectAccess(ctx, deps, proj, false); err != nil {
			return nil, err
		}
		items, err := deps.Projects.ListMemories(ctx, projects.ListMemoriesFilter{
			ProjectID: in.ID,
			Status:    strings.TrimSpace(in.Status),
			Kind:      strings.TrimSpace(in.Kind),
			StaleOnly: in.StaleOnly,
			Query:     strings.TrimSpace(in.Query),
		})
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []projects.ProjectMemory{}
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
		if deps.Projects == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "projects module unavailable")
		}
		proj, err := deps.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkProjectAccess(ctx, deps, proj, true); err != nil {
			return nil, err
		}
		mem, err := deps.Projects.ProposeMemory(ctx, projects.ProposeMemoryInput{
			ProjectID:    in.ID,
			Kind:         in.Body.Kind,
			Title:        in.Body.Title,
			ContentMD:    in.Body.ContentMD,
			Authority:    in.Body.Authority,
			Confidence:   in.Body.Confidence,
			SourceLinks:  in.Body.SourceLinks,
			SupersedesID: in.Body.SupersedesID,
			ProposedBy:   currentUserID(ctx),
			ExpiresAt:    in.Body.ExpiresAt,
		})
		if err != nil {
			return nil, mapErr(err)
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
		if deps.Projects == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "projects module unavailable")
		}
		if err := requireHumanProjectReviewer(ctx, deps); err != nil {
			return nil, err
		}
		proj, err := deps.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkProjectAccess(ctx, deps, proj, true); err != nil {
			return nil, err
		}
		mem, err := deps.Projects.ApproveMemory(ctx, in.ID, in.MemoryID, currentUserID(ctx))
		if err != nil {
			return nil, mapErr(err)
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
		if deps.Projects == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "projects module unavailable")
		}
		if err := requireHumanProjectReviewer(ctx, deps); err != nil {
			return nil, err
		}
		proj, err := deps.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkProjectAccess(ctx, deps, proj, true); err != nil {
			return nil, err
		}
		mem, err := deps.Projects.RejectMemory(ctx, in.ID, in.MemoryID, currentUserID(ctx))
		if err != nil {
			return nil, mapErr(err)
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
		if deps.Projects == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "projects module unavailable")
		}
		proj, err := deps.Projects.GetProject(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkProjectAccess(ctx, deps, proj, true); err != nil {
			return nil, err
		}
		mem, err := deps.Projects.ArchiveMemory(ctx, in.ID, in.MemoryID, currentUserID(ctx))
		if err != nil {
			return nil, mapErr(err)
		}
		return &ProjectMemoryOutput{Body: *mem}, nil
	})
}

// --- M5: mod-meetings (AI Meetings Center, Audio Ingest & Compliance) Schemas & Routes ---

type ListMeetingsInput struct {
	Slug    string `path:"slug"`
	Query   string `query:"q"`
	Status  string `query:"status"`
	Speaker string `query:"speaker"`
	Limit   int    `query:"limit" default:"50"`
	Offset  int    `query:"offset" default:"0"`
}

type ListMeetingsOutput struct {
	Body struct {
		Items []meetings.Meeting `json:"items"`
	}
}

type CreateMeetingBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		Title                        string `json:"title" minLength:"1"`
		Source                       string `json:"source,omitempty"`
		AudioFileID                  string `json:"audio_file_id,omitempty"`
		TranscriptMDPath             string `json:"transcript_md_path,omitempty"`
		TranscriptRaw                string `json:"transcript_raw,omitempty"`
		Format                       string `json:"format,omitempty"`
		UserNotesMD                  string `json:"user_notes_md,omitempty"`
		TemplateKey                  string `json:"template_key,omitempty"`
		ProjectID                    string `json:"project_id,omitempty"`
		ConsentMode                  string `json:"consent_mode,omitempty"`
		ConsentAck                   bool   `json:"consent_ack,omitempty"`
		RetentionPolicy              string `json:"retention_policy,omitempty"`
		DurationSec                  int    `json:"duration_sec,omitempty"`
		IsPersonalDevice             bool   `json:"is_personal_device,omitempty"`
		AllowSharedSpace             bool   `json:"allow_shared_space,omitempty"`
		EnableCrossMeetingVoiceprint bool   `json:"enable_cross_meeting_voiceprint,omitempty"`
	}
}

type MeetingOutput struct {
	Body meetings.Meeting
}

type UpdateMeetingNotesBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		UserNotesMD string `json:"user_notes_md"`
	}
}

type EnhanceMeetingBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		TemplateKey        string `json:"template_key,omitempty"`
		TemplateID         string `json:"template_id,omitempty"`
		RuleID             string `json:"rule_id,omitempty"`
		IncludeAttachments *bool  `json:"include_attachments,omitempty"`
	}
}

type ListMeetingRulesInput struct {
	Slug string `path:"slug"`
	Kind string `query:"kind"`
}

type ListMeetingRulesOutput struct {
	Body struct {
		Items []meetings.MeetingRule `json:"items"`
	}
}

type CreateMeetingRuleBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		Kind           string `json:"kind" enum:"template,recipe"`
		Name           string `json:"name" minLength:"1"`
		PromptTemplate string `json:"prompt_template" minLength:"1"`
		TargetTableID  string `json:"target_table_id,omitempty"`
		AutoExtract    bool   `json:"auto_extract,omitempty"`
		Enabled        *bool  `json:"enabled,omitempty"`
	}
}

type MeetingRuleOutput struct {
	Body meetings.MeetingRule
}

func normalizeMeetingFormat(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "text":
		return meetings.FormatPlain
	default:
		return strings.TrimSpace(raw)
	}
}

func registerMeetingRoutes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "list-space-meetings",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/meetings",
		Summary:     "List meetings inside a space (mod-meetings)",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *ListMeetingsInput) (*ListMeetingsOutput, error) {
		if deps.Meetings == nil {
			out := &ListMeetingsOutput{}
			out.Body.Items = []meetings.Meeting{}
			return out, nil
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := deps.Meetings.ListMeetingsFiltered(ctx, sp.ID, meetings.ListMeetingsFilter{
			Query:   in.Query,
			Status:  in.Status,
			Speaker: in.Speaker,
			Limit:   in.Limit,
			Offset:  in.Offset,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []meetings.Meeting{}
		}
		out := &ListMeetingsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space-meeting",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/meetings",
		Summary:       "Ingest meeting transcript/SRT/VTT/JSON via FDBase Audio & Context Ingest with compliance guardrails",
		Tags:          []string{"Meetings"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateMeetingBodyInput) (*MeetingOutput, error) {
		if deps.Meetings == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "meetings module unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		m, err := deps.Meetings.IngestTranscript(ctx, meetings.IngestInput{
			OrgID:                        currentOrgID(ctx),
			SpaceID:                      sp.ID,
			SpaceSlug:                    sp.Slug,
			Title:                        in.Body.Title,
			Source:                       in.Body.Source,
			AudioFileID:                  in.Body.AudioFileID,
			TranscriptMDPath:             in.Body.TranscriptMDPath,
			TranscriptRaw:                in.Body.TranscriptRaw,
			Format:                       normalizeMeetingFormat(in.Body.Format),
			UserNotesMD:                  in.Body.UserNotesMD,
			TemplateKey:                  in.Body.TemplateKey,
			ProjectID:                    in.Body.ProjectID,
			ConsentMode:                  in.Body.ConsentMode,
			ConsentAck:                   in.Body.ConsentAck,
			RetentionPolicy:              in.Body.RetentionPolicy,
			DurationSec:                  in.Body.DurationSec,
			CreatedBy:                    currentUserID(ctx),
			IsPersonalDevice:             in.Body.IsPersonalDevice,
			AllowSharedSpace:             in.Body.AllowSharedSpace,
			EnableCrossMeetingVoiceprint: in.Body.EnableCrossMeetingVoiceprint,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &MeetingOutput{Body: *m}, nil
	})

	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "transcribe-space-meeting",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/meetings/transcribe",
		Summary:     "Transcribe audio/video (JSON base64 or multipart/form-data) via OpenAI-compatible ASR and ingest as a compliant meeting",
		Tags:        []string{"Meetings"},
		Parameters: []*huma.Param{
			{
				Name:     "slug",
				In:       "path",
				Required: true,
				Schema:   &huma.Schema{Type: huma.TypeString},
			},
		},
		RequestBody: &huma.RequestBody{
			Required: true,
			Content: map[string]*huma.MediaType{
				"application/json": {
					Schema: &huma.Schema{
						Type: huma.TypeObject,
						Properties: map[string]*huma.Schema{
							"title":                           {Type: huma.TypeString},
							"filename":                        {Type: huma.TypeString},
							"mime_type":                       {Type: huma.TypeString},
							"audio_base64":                    {Type: huma.TypeString, Format: "byte"},
							"language":                        {Type: huma.TypeString},
							"prompt":                          {Type: huma.TypeString},
							"user_notes_md":                   {Type: huma.TypeString},
							"source":                          {Type: huma.TypeString},
							"audio_file_id":                   {Type: huma.TypeString},
							"transcript_md_path":              {Type: huma.TypeString},
							"consent_mode":                    {Type: huma.TypeString},
							"consent_ack":                     {Type: huma.TypeBoolean},
							"consent_ack_at":                  {Type: huma.TypeString, Format: "date-time"},
							"retention_policy":                {Type: huma.TypeString},
							"is_personal_device":              {Type: huma.TypeBoolean},
							"allow_shared_space":              {Type: huma.TypeBoolean},
							"enable_cross_meeting_voiceprint": {Type: huma.TypeBoolean},
						},
						Required: []string{"title", "audio_base64"},
					},
				},
				"multipart/form-data": {
					Schema: &huma.Schema{
						Type: huma.TypeObject,
						Properties: map[string]*huma.Schema{
							"file":                            {Type: huma.TypeString, Format: "binary"},
							"title":                           {Type: huma.TypeString},
							"filename":                        {Type: huma.TypeString},
							"mime_type":                       {Type: huma.TypeString},
							"language":                        {Type: huma.TypeString},
							"prompt":                          {Type: huma.TypeString},
							"user_notes_md":                   {Type: huma.TypeString},
							"source":                          {Type: huma.TypeString},
							"consent_mode":                    {Type: huma.TypeString},
							"consent_ack":                     {Type: huma.TypeBoolean},
							"consent_ack_at":                  {Type: huma.TypeString, Format: "date-time"},
							"retention_policy":                {Type: huma.TypeString},
							"is_personal_device":              {Type: huma.TypeBoolean},
							"allow_shared_space":              {Type: huma.TypeBoolean},
							"enable_cross_meeting_voiceprint": {Type: huma.TypeBoolean},
						},
						Required: []string{"file", "title"},
					},
				},
			},
		},
		Responses: map[string]*huma.Response{
			"201": {
				Description: "Created",
				Content: map[string]*huma.MediaType{
					"application/json": {
						Schema: &huma.Schema{Ref: "#/components/schemas/Meeting"},
					},
				},
			},
		},
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-meeting",
		Method:      http.MethodGet,
		Path:        "/api/v1/meetings/{id}",
		Summary:     "Get a meeting record with transcript, black-ink user notes, and gray-ink AI enhancement",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *IDPathInput) (*MeetingOutput, error) {
		if deps.Meetings == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "meetings module unavailable")
		}
		m, err := deps.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkMeetingAccess(ctx, deps, m, auth.PermRead); err != nil {
			return nil, err
		}
		return &MeetingOutput{Body: *m}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-meeting-notes",
		Method:      http.MethodPatch,
		Path:        "/api/v1/meetings/{id}/notes",
		Summary:     "Update user hand-written anchor notes (black ink) without overwriting AI enhancement",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *UpdateMeetingNotesBodyInput) (*MeetingOutput, error) {
		if deps.Meetings == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "meetings module unavailable")
		}
		existing, err := deps.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkMeetingAccess(ctx, deps, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		updated, err := deps.Meetings.UpdateUserNotes(ctx, in.ID, in.Body.UserNotesMD)
		if err != nil {
			return nil, mapErr(err)
		}
		return &MeetingOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "enhance-meeting",
		Method:      http.MethodPost,
		Path:        "/api/v1/meetings/{id}/enhance",
		Summary:     "Run structured dual-ink enhancement with scene templates, chapters, keywords, and attachment fusion",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *EnhanceMeetingBodyInput) (*MeetingOutput, error) {
		if deps.Meetings == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "meetings module unavailable")
		}
		existing, err := deps.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkMeetingAccess(ctx, deps, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		enhanced, err := deps.Meetings.EnhanceMeetingWithOptions(ctx, in.ID, meetings.EnhanceOptions{
			TemplateKey:        strings.TrimSpace(in.Body.TemplateKey),
			TemplateID:         strings.TrimSpace(in.Body.TemplateID),
			RuleID:             strings.TrimSpace(in.Body.RuleID),
			IncludeAttachments: in.Body.IncludeAttachments,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &MeetingOutput{Body: *enhanced}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-space-meeting-rules",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/meeting-rules",
		Summary:     "List meeting templates and cross-meeting action recipes in a space",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *ListMeetingRulesInput) (*ListMeetingRulesOutput, error) {
		if deps.Meetings == nil {
			out := &ListMeetingRulesOutput{}
			out.Body.Items = []meetings.MeetingRule{}
			return out, nil
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := deps.Meetings.ListRules(ctx, sp.ID, strings.TrimSpace(in.Kind))
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []meetings.MeetingRule{}
		}
		out := &ListMeetingRulesOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space-meeting-rule",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/meeting-rules",
		Summary:       "Create a meeting enhancement template or cross-meeting recipe",
		Tags:          []string{"Meetings"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateMeetingRuleBodyInput) (*MeetingRuleOutput, error) {
		if deps.Meetings == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "meetings module unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		rule, err := deps.Meetings.CreateRule(ctx, meetings.CreateRuleInput{
			OrgID:          currentOrgID(ctx),
			SpaceID:        sp.ID,
			Kind:           in.Body.Kind,
			Name:           in.Body.Name,
			PromptTemplate: in.Body.PromptTemplate,
			TargetTableID:  in.Body.TargetTableID,
			AutoExtract:    in.Body.AutoExtract,
			Enabled:        in.Body.Enabled,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &MeetingRuleOutput{Body: *rule}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "run-meeting-recipe",
		Method:      http.MethodPost,
		Path:        "/api/v1/meetings/recipes/run",
		Summary:     "Run a cross-meeting extraction recipe to synthesize action items and table rows",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *RunMeetingRecipeInput) (*RunMeetingRecipeOutput, error) {
		if deps.Meetings == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "meetings module unavailable")
		}
		if len(in.Body.MeetingIDs) == 0 {
			return nil, huma.Error400BadRequest("meeting_ids must not be empty")
		}
		for _, mid := range in.Body.MeetingIDs {
			m, err := deps.Meetings.GetMeeting(ctx, mid)
			if err != nil {
				return nil, mapErr(err)
			}
			if deps.Auth != nil && m.OrgID != "" && m.OrgID != currentOrgID(ctx) {
				return nil, huma.Error404NotFound("meeting not found")
			}
			if err := checkSpacePermission(ctx, deps, m.SpaceID, auth.PermRead); err != nil {
				return nil, err
			}
		}
		res, err := deps.Meetings.RunRecipe(ctx, in.Body.RecipeID, in.Body.MeetingIDs)
		if err != nil {
			return nil, mapErr(err)
		}
		return &RunMeetingRecipeOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-meeting-action-item",
		Method:      http.MethodPatch,
		Path:        "/api/v1/meetings/{id}/action-items/{item_id}",
		Summary:     "Update or toggle completion status of a meeting action item",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *UpdateMeetingActionItemInput) (*MeetingOutput, error) {
		if deps.Meetings == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "meetings module unavailable")
		}
		existing, err := deps.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.Auth != nil && existing.OrgID != "" && existing.OrgID != currentOrgID(ctx) {
			return nil, huma.Error404NotFound("meeting not found")
		}
		if err := checkSpacePermission(ctx, deps, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		updated, err := deps.Meetings.UpdateActionItem(ctx, in.ID, in.ItemID, in.Body)
		if err != nil {
			return nil, mapErr(err)
		}
		return &MeetingOutput{Body: *updated}, nil
	})

	registerMeetingV2Routes(api, deps)
}

type ProjectMemberUserPathInput struct {
	ID     string `path:"id"`
	UserID string `path:"user_id"`
}

type RunMeetingRecipeInput struct {
	Body struct {
		RecipeID   string   `json:"recipe_id" minLength:"1"`
		MeetingIDs []string `json:"meeting_ids" minItems:"1"`
	}
}

type RunMeetingRecipeOutput struct {
	Body meetings.RecipeRunResult
}

type UpdateMeetingActionItemInput struct {
	ID     string `path:"id"`
	ItemID string `path:"item_id"`
	Body   meetings.UpdateActionItemInput
}

// --- M6: Open Extension Registry (/api/v1/extensions) ---

type ListExtensionsOutput struct {
	Body struct {
		Items []registry.EntrySnapshot `json:"items"`
	}
}

func registerExtensionRoutes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "list-extensions",
		Method:      http.MethodGet,
		Path:        "/api/v1/extensions",
		Summary:     "List all registered FDBase Extension Architecture v1.0 modules with manifests and live health",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, _ *struct{}) (*ListExtensionsOutput, error) {
		out := &ListExtensionsOutput{}
		if deps.ExtRegistry == nil {
			out.Body.Items = []registry.EntrySnapshot{}
			return out, nil
		}
		_ = deps.ExtRegistry.CheckAllHealth(ctx)
		items := deps.ExtRegistry.List()
		if items == nil {
			items = []registry.EntrySnapshot{}
		}
		out.Body.Items = items
		return out, nil
	})
}

// --- M6: mod-collab (Universal fdb:// Backlinks, Anchor Comments & Dashboard Widgets) ---

type ListBacklinksInput struct {
	Slug string `path:"slug"`
	URI  string `query:"uri"`
}

type ListBacklinksOutput struct {
	Body struct {
		URI       string             `json:"uri"`
		TargetURI string             `json:"target_uri"`
		Inbound   []collab.Backlink  `json:"inbound"`
		Outbound  []collab.Backlink  `json:"outbound"`
		Nodes     []collab.GraphNode `json:"nodes"`
		Edges     []collab.GraphEdge `json:"edges"`
	}
}

type CreateBacklinkBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		FromURI  string   `json:"from_uri" minLength:"1"`
		ToURI    string   `json:"to_uri" minLength:"1"`
		Relation string   `json:"relation,omitempty"`
		Weight   *float32 `json:"weight,omitempty"`
	}
}

type BacklinkOutput struct {
	Body collab.Backlink
}

type DeleteBacklinkInput struct {
	Slug string `path:"slug"`
	ID   string `path:"id"`
}

type ListCommentsInput struct {
	Slug string `path:"slug"`
	URI  string `query:"uri"`
}

type ListCommentsOutput struct {
	Body struct {
		Items []collab.Comment `json:"items"`
	}
}

type CreateCommentBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		TargetURI  string         `json:"target_uri" minLength:"1"`
		ParentID   string         `json:"parent_id,omitempty"`
		AnchorJSON map[string]any `json:"anchor_json,omitempty"`
		Body       string         `json:"body" minLength:"1"`
		Mentions   []string       `json:"mentions,omitempty"`
	}
}

type ListMentionsInboxInput struct {
	OnlyOpen bool `query:"only_open" default:"false"`
	Limit    int  `query:"limit" default:"30"`
}

type ListMentionableUsersInput struct {
	Slug  string `path:"slug"`
	Q     string `query:"q"`
	Limit int    `query:"limit" default:"50"`
}

type ListMentionableUsersOutput struct {
	Body struct {
		Items []collab.MentionUser `json:"items"`
	}
}

type CommentOutput struct {
	Body collab.Comment
}

type UpdateCommentBodyInput struct {
	ID   string `path:"id"`
	Body collab.UpdateCommentInput
}

type ListWidgetsOutput struct {
	Body struct {
		Items []collab.DashboardWidget `json:"items"`
	}
}

type UpsertWidgetBodyInput struct {
	Body struct {
		ID         string         `json:"id,omitempty"`
		Kind       string         `json:"kind" minLength:"1"`
		LayoutJSON map[string]any `json:"layout_json,omitempty"`
		ConfigJSON map[string]any `json:"config_json,omitempty"`
		Position   int            `json:"position,omitempty"`
	}
}

type WidgetOutput struct {
	Body collab.DashboardWidget
}

func registerCollabRoutes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "list-space-backlinks",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/backlinks",
		Summary:     "List inbound and outbound fdb:// backlinks and lightweight graph (mod-collab)",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *ListBacklinksInput) (*ListBacklinksOutput, error) {
		out := &ListBacklinksOutput{}
		out.Body.URI = strings.TrimSpace(in.URI)
		out.Body.TargetURI = strings.TrimSpace(in.URI)
		out.Body.Inbound = []collab.Backlink{}
		out.Body.Outbound = []collab.Backlink{}
		out.Body.Nodes = []collab.GraphNode{}
		out.Body.Edges = []collab.GraphEdge{}
		if deps.Collab == nil {
			return out, nil
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		if err := checkCollabURIProjectAccess(ctx, deps, in.URI, false); err != nil {
			return nil, err
		}
		graph, err := deps.Collab.ListBacklinks(ctx, sp.ID, strings.TrimSpace(in.URI))
		if err != nil {
			return nil, mapErr(err)
		}
		// Filter out edges pointing to private projects the caller cannot read.
		if deps.Projects != nil && deps.Auth != nil {
			filterBacklinks := func(list []collab.Backlink) []collab.Backlink {
				res := make([]collab.Backlink, 0, len(list))
				for _, bl := range list {
					if checkCollabURIProjectAccess(ctx, deps, bl.FromURI, false) != nil {
						continue
					}
					if checkCollabURIProjectAccess(ctx, deps, bl.ToURI, false) != nil {
						continue
					}
					res = append(res, bl)
				}
				return res
			}
			graph.Inbound = filterBacklinks(graph.Inbound)
			graph.Outbound = filterBacklinks(graph.Outbound)
			filteredEdges := make([]collab.GraphEdge, 0, len(graph.Edges))
			for _, e := range graph.Edges {
				if checkCollabURIProjectAccess(ctx, deps, e.FromURI, false) != nil ||
					checkCollabURIProjectAccess(ctx, deps, e.ToURI, false) != nil {
					continue
				}
				filteredEdges = append(filteredEdges, e)
			}
			graph.Edges = filteredEdges
			filteredNodes := make([]collab.GraphNode, 0, len(graph.Nodes))
			for _, n := range graph.Nodes {
				if checkCollabURIProjectAccess(ctx, deps, n.URI, false) != nil {
					continue
				}
				filteredNodes = append(filteredNodes, n)
			}
			graph.Nodes = filteredNodes
		}
		// Enrich backlink titles & kinds across spaces/modules so UI never shows raw UUID URIs.
		hydrateBacklinkGraphTitles(ctx, deps, &graph)

		out.Body.URI = graph.TargetURI
		out.Body.TargetURI = graph.TargetURI
		out.Body.Inbound = graph.Inbound
		out.Body.Outbound = graph.Outbound
		out.Body.Nodes = graph.Nodes
		out.Body.Edges = graph.Edges
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space-backlink",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/backlinks",
		Summary:       "Create a bidirectional fdb:// resource backlink in a space",
		Tags:          []string{"Collab"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateBacklinkBodyInput) (*BacklinkOutput, error) {
		if deps.Collab == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "collab module unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := checkCollabURIProjectAccess(ctx, deps, in.Body.FromURI, true); err != nil {
			return nil, err
		}
		if err := checkCollabURIProjectAccess(ctx, deps, in.Body.ToURI, false); err != nil {
			return nil, err
		}
		bl, err := deps.Collab.AddBacklink(ctx, collab.AddBacklinkInput{
			SpaceID:  sp.ID,
			FromURI:  in.Body.FromURI,
			ToURI:    in.Body.ToURI,
			Relation: in.Body.Relation,
			Weight:   in.Body.Weight,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &BacklinkOutput{Body: bl}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-space-backlink",
		Method:      http.MethodDelete,
		Path:        "/api/v1/spaces/{slug}/backlinks/{id}",
		Summary:     "Delete an fdb:// backlink from a space",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *DeleteBacklinkInput) (*DeletedOutput, error) {
		if deps.Collab == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "collab module unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := deps.Collab.DeleteBacklink(ctx, sp.ID, in.ID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-space-comments",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/comments",
		Summary:     "List anchored @mention comments bound to an fdb:// URI",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *ListCommentsInput) (*ListCommentsOutput, error) {
		if deps.Collab == nil {
			out := &ListCommentsOutput{}
			out.Body.Items = []collab.Comment{}
			return out, nil
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		if err := checkCollabURIProjectAccess(ctx, deps, in.URI, false); err != nil {
			return nil, err
		}
		items, err := deps.Collab.ListComments(ctx, sp.ID, strings.TrimSpace(in.URI))
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.Projects != nil && deps.Auth != nil && strings.TrimSpace(in.URI) == "" {
			filtered := make([]collab.Comment, 0, len(items))
			for _, cm := range items {
				if checkCollabURIProjectAccess(ctx, deps, cm.TargetURI, false) == nil {
					filtered = append(filtered, cm)
				}
			}
			items = filtered
		}
		if items == nil {
			items = []collab.Comment{}
		}
		out := &ListCommentsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space-comment",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/comments",
		Summary:       "Create an anchored @mention comment on an fdb:// URI",
		Tags:          []string{"Collab"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateCommentBodyInput) (*CommentOutput, error) {
		if deps.Collab == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "collab module unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := checkCollabURIProjectAccess(ctx, deps, in.Body.TargetURI, true); err != nil {
			return nil, err
		}
		comment, err := deps.Collab.CreateComment(ctx, collab.CreateCommentInput{
			OrgID:      currentOrgID(ctx),
			SpaceID:    sp.ID,
			TargetURI:  in.Body.TargetURI,
			ParentID:   in.Body.ParentID,
			AnchorJSON: in.Body.AnchorJSON,
			AuthorID:   currentUserID(ctx),
			Body:       in.Body.Body,
			Mentions:   in.Body.Mentions,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &CommentOutput{Body: comment}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "resolve-comment",
		Method:      http.MethodPost,
		Path:        "/api/v1/comments/{id}/resolve",
		Summary:     "Mark an anchored comment thread as resolved",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *IDPathInput) (*CommentOutput, error) {
		if deps.Collab == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "collab module unavailable")
		}
		existing, err := deps.Collab.GetComment(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := checkCollabURIProjectAccess(ctx, deps, existing.TargetURI, true); err != nil {
			return nil, err
		}
		resolved, err := deps.Collab.ResolveComment(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		return &CommentOutput{Body: resolved}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-comment",
		Method:      http.MethodPatch,
		Path:        "/api/v1/comments/{id}",
		Summary:     "Edit or toggle resolution of an anchored comment (author or admin/owner)",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *UpdateCommentBodyInput) (*CommentOutput, error) {
		if deps.Collab == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "collab module unavailable")
		}
		existing, err := deps.Collab.GetComment(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := checkCollabURIProjectAccess(ctx, deps, existing.TargetURI, true); err != nil {
			return nil, err
		}
		isAdmin := false
		if p, ok := auth.PrincipalFromContext(ctx); ok {
			isAdmin = p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin
		} else if deps.Auth == nil {
			isAdmin = true
		}
		updated, err := deps.Collab.UpdateComment(ctx, in.ID, currentUserID(ctx), isAdmin, in.Body)
		if err != nil {
			return nil, mapErr(err)
		}
		return &CommentOutput{Body: updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-comment",
		Method:      http.MethodDelete,
		Path:        "/api/v1/comments/{id}",
		Summary:     "Delete an anchored comment (author or admin/owner)",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.Collab == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "collab module unavailable")
		}
		existing, err := deps.Collab.GetComment(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := checkCollabURIProjectAccess(ctx, deps, existing.TargetURI, true); err != nil {
			return nil, err
		}
		isAdmin := false
		if p, ok := auth.PrincipalFromContext(ctx); ok {
			isAdmin = p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin
		} else if deps.Auth == nil {
			isAdmin = true
		}
		if err := deps.Collab.DeleteComment(ctx, in.ID, currentUserID(ctx), isAdmin); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-dashboard-widget",
		Method:      http.MethodDelete,
		Path:        "/api/v1/dashboard/widgets/{id}",
		Summary:     "Delete a user's home dashboard widget",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.Collab == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "collab module unavailable")
		}
		if err := deps.Collab.DeleteWidget(ctx, currentOrgID(ctx), currentUserID(ctx), in.ID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-dashboard-widgets",
		Method:      http.MethodGet,
		Path:        "/api/v1/dashboard/widgets",
		Summary:     "List user-customizable home dashboard widgets",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, _ *struct{}) (*ListWidgetsOutput, error) {
		out := &ListWidgetsOutput{}
		out.Body.Items = []collab.DashboardWidget{}
		if deps.Collab == nil || currentUserID(ctx) == "" {
			return out, nil
		}
		items, err := deps.Collab.ListWidgets(ctx, currentOrgID(ctx), currentUserID(ctx))
		if err != nil {
			return nil, mapErr(err)
		}
		if items != nil {
			out.Body.Items = items
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "upsert-dashboard-widget",
		Method:      http.MethodPost,
		Path:        "/api/v1/dashboard/widgets",
		Summary:     "Create or update a user home dashboard widget",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *UpsertWidgetBodyInput) (*WidgetOutput, error) {
		if deps.Collab == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "collab module unavailable")
		}
		w, err := deps.Collab.UpsertWidget(ctx, collab.UpsertWidgetInput{
			ID:         in.Body.ID,
			OrgID:      currentOrgID(ctx),
			UserID:     currentUserID(ctx),
			Kind:       in.Body.Kind,
			LayoutJSON: in.Body.LayoutJSON,
			ConfigJSON: in.Body.ConfigJSON,
			Position:   in.Body.Position,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &WidgetOutput{Body: w}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-collab-mentions-inbox",
		Method:      http.MethodGet,
		Path:        "/api/v1/collab/mentions",
		Summary:     "List anchored comments @mentioning the authenticated user across accessible spaces",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *ListMentionsInboxInput) (*ListCommentsOutput, error) {
		out := &ListCommentsOutput{}
		out.Body.Items = []collab.Comment{}
		uid := currentUserID(ctx)
		if deps.Collab == nil || uid == "" {
			return out, nil
		}
		items, err := deps.Collab.ListMentionsInbox(ctx, currentOrgID(ctx), uid, in.OnlyOpen, in.Limit)
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.Auth != nil && len(items) > 0 {
			accessible, err := listAccessibleSpaces(ctx, deps, auth.PermRead)
			if err != nil {
				return nil, err
			}
			allowed := make(map[string]struct{}, len(accessible))
			for _, sp := range accessible {
				allowed[sp.ID] = struct{}{}
			}
			filtered := make([]collab.Comment, 0, len(items))
			for _, cm := range items {
				if _, ok := allowed[cm.SpaceID]; !ok {
					continue
				}
				if deps.Projects != nil && checkCollabURIProjectAccess(ctx, deps, cm.TargetURI, false) != nil {
					continue
				}
				filtered = append(filtered, cm)
			}
			items = filtered
		}
		if items != nil {
			out.Body.Items = items
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-space-mentionable-users",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/mentionable-users",
		Summary:     "List safe active user directory entries (id, username, display_name) for @mention autocomplete",
		Tags:        []string{"Collab"},
	}, func(ctx context.Context, in *ListMentionableUsersInput) (*ListMentionableUsersOutput, error) {
		out := &ListMentionableUsersOutput{}
		out.Body.Items = []collab.MentionUser{}
		if deps.Collab == nil {
			return out, nil
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		users, err := deps.Collab.ListMentionableUsers(ctx, currentOrgID(ctx), in.Q, in.Limit)
		if err != nil {
			return nil, mapErr(err)
		}
		if users != nil {
			out.Body.Items = users
		}
		return out, nil
	})
}

func hydrateBacklinkGraphTitles(ctx context.Context, deps Dependencies, graph *collab.BacklinkGraph) {
	if graph == nil || (len(graph.Inbound) == 0 && len(graph.Outbound) == 0 && len(graph.Nodes) == 0) {
		return
	}
	titleCache := make(map[string]struct{ title, kind string })
	resolveOne := func(rawURI string) (string, string) {
		if cached, ok := titleCache[rawURI]; ok {
			return cached.title, cached.kind
		}
		parsed, err := extsdk.ParseURI(rawURI)
		if err != nil {
			titleCache[rawURI] = struct{ title, kind string }{}
			return "", ""
		}
		title := ""
		kind := parsed.Kind
		switch {
		case parsed.Kind == "file":
			title = parsed.ResourceID
			if idx := strings.LastIndex(title, "/"); idx >= 0 && idx+1 < len(title) {
				title = title[idx+1:]
			}
		case parsed.Kind == "table" && deps.Tables != nil:
			if tws, tErr := deps.Tables.GetTableWithSchema(ctx, parsed.ResourceID); tErr == nil {
				title = tws.Table.Name
			}
		case parsed.Kind == "project" && deps.Projects != nil:
			if prj, pErr := deps.Projects.GetProject(ctx, parsed.ResourceID); pErr == nil {
				title = prj.Name
			}
		case parsed.Kind == "meeting" && deps.Meetings != nil:
			if mt, mErr := deps.Meetings.GetMeeting(ctx, parsed.ResourceID); mErr == nil {
				title = mt.Title
			}
		case parsed.Kind == "conversation" && deps.Conversations != nil:
			if cv, cErr := deps.Conversations.GetConversation(ctx, parsed.ResourceID); cErr == nil {
				title = cv.Title
			}
		case (parsed.Kind == "approval" || parsed.Kind == "request") && deps.Approvals != nil:
			if apv, aErr := deps.Approvals.Get(ctx, parsed.ResourceID); aErr == nil && apv.Title != "" {
				title = apv.Title
			}
		}
		titleCache[rawURI] = struct{ title, kind string }{title: title, kind: kind}
		return title, kind
	}

	for i := range graph.Inbound {
		graph.Inbound[i].FromTitle, graph.Inbound[i].FromKind = resolveOne(graph.Inbound[i].FromURI)
		graph.Inbound[i].ToTitle, graph.Inbound[i].ToKind = resolveOne(graph.Inbound[i].ToURI)
	}
	for i := range graph.Outbound {
		graph.Outbound[i].FromTitle, graph.Outbound[i].FromKind = resolveOne(graph.Outbound[i].FromURI)
		graph.Outbound[i].ToTitle, graph.Outbound[i].ToKind = resolveOne(graph.Outbound[i].ToURI)
	}
	for i := range graph.Nodes {
		t, _ := resolveOne(graph.Nodes[i].URI)
		if t != "" {
			graph.Nodes[i].Title = t
		}
	}
}

type transcribeMeetingJSONPayload struct {
	Title                        string     `json:"title"`
	Source                       string     `json:"source,omitempty"`
	AudioFileID                  string     `json:"audio_file_id,omitempty"`
	TranscriptMDPath             string     `json:"transcript_md_path,omitempty"`
	Filename                     string     `json:"filename,omitempty"`
	MimeType                     string     `json:"mime_type,omitempty"`
	AudioBase64                  string     `json:"audio_base64"`
	Language                     string     `json:"language,omitempty"`
	Prompt                       string     `json:"prompt,omitempty"`
	Hotwords                     []string   `json:"hotwords,omitempty"`
	UserNotesMD                  string     `json:"user_notes_md,omitempty"`
	TemplateKey                  string     `json:"template_key,omitempty"`
	AutoEnhance                  bool       `json:"auto_enhance,omitempty"`
	Async                        bool       `json:"async,omitempty"`
	ConsentMode                  string     `json:"consent_mode,omitempty"`
	ConsentAck                   bool       `json:"consent_ack,omitempty"`
	ConsentAckAt                 *time.Time `json:"consent_ack_at,omitempty"`
	RetentionPolicy              string     `json:"retention_policy,omitempty"`
	IsPersonalDevice             bool       `json:"is_personal_device,omitempty"`
	AllowSharedSpace             bool       `json:"allow_shared_space,omitempty"`
	EnableCrossMeetingVoiceprint bool       `json:"enable_cross_meeting_voiceprint,omitempty"`
}

func handleTranscribeMeeting(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.Meetings == nil {
			writeJSONStatusError(w, http.StatusServiceUnavailable, "meetings module unavailable")
			return
		}
		slug := strings.TrimSpace(chi.URLParam(r, "slug"))
		sp, err := deps.Store.GetSpaceBySlug(r.Context(), slug)
		if err != nil {
			writeRawErr(w, err)
			return
		}
		if permErr := checkSpacePermission(r.Context(), deps, sp.ID, auth.PermWrite); permErr != nil {
			writeHumaOrPlainErr(w, permErr)
			return
		}

		input := meetings.TranscribeInput{
			OrgID:     currentOrgID(r.Context()),
			SpaceID:   sp.ID,
			SpaceSlug: sp.Slug,
			CreatedBy: currentUserID(r.Context()),
		}

		ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
		if strings.HasPrefix(ct, "multipart/form-data") {
			r.Body = http.MaxBytesReader(w, r.Body, maxMeetingAudioUploadBytes+(2<<20))
			if parseErr := r.ParseMultipartForm(16 << 20); parseErr != nil {
				var maxErr *http.MaxBytesError
				if errors.As(parseErr, &maxErr) {
					writeJSONStatusError(w, http.StatusRequestEntityTooLarge, "audio upload exceeds 64 MiB limit")
					return
				}
				writeJSONStatusError(w, http.StatusBadRequest, "invalid multipart audio upload: "+parseErr.Error())
				return
			}
			f, hdr, formErr := r.FormFile("file")
			if formErr != nil {
				f, hdr, formErr = r.FormFile("audio")
			}
			if formErr != nil {
				writeJSONStatusError(w, http.StatusBadRequest, "missing multipart audio field 'file'")
				return
			}
			defer f.Close()

			audioBytes, readErr := io.ReadAll(io.LimitReader(f, maxMeetingAudioUploadBytes+1))
			if readErr != nil {
				writeJSONStatusError(w, http.StatusBadRequest, "failed to read uploaded audio file: "+readErr.Error())
				return
			}
			if int64(len(audioBytes)) > maxMeetingAudioUploadBytes {
				writeJSONStatusError(w, http.StatusRequestEntityTooLarge, "audio upload exceeds 64 MiB limit")
				return
			}

			filename := strings.TrimSpace(r.FormValue("filename"))
			if filename == "" && hdr != nil {
				filename = strings.TrimSpace(hdr.Filename)
			}
			if filename == "" {
				filename = "recording.webm"
			}
			mimeType := strings.TrimSpace(r.FormValue("mime_type"))
			if mimeType == "" && hdr != nil {
				mimeType = strings.TrimSpace(hdr.Header.Get("Content-Type"))
			}
			if mimeType == "" || mimeType == "application/octet-stream" {
				mimeType = inferAudioMimeType(filename)
			}

			consentAckAt, tErr := parseOptionalFormTime(r.FormValue("consent_ack_at"))
			if tErr != nil {
				writeJSONStatusError(w, http.StatusBadRequest, "invalid consent_ack_at timestamp: "+tErr.Error())
				return
			}

			var hotwords []string
			if rawHW := strings.TrimSpace(r.FormValue("hotwords")); rawHW != "" {
				for _, part := range strings.Split(rawHW, ",") {
					if p := strings.TrimSpace(part); p != "" {
						hotwords = append(hotwords, p)
					}
				}
			}

			input.Title = strings.TrimSpace(r.FormValue("title"))
			input.Source = strings.TrimSpace(r.FormValue("source"))
			input.AudioFileID = strings.TrimSpace(r.FormValue("audio_file_id"))
			input.TranscriptMDPath = strings.TrimSpace(r.FormValue("transcript_md_path"))
			input.Filename = filename
			input.MimeType = mimeType
			input.Audio = audioBytes
			input.Language = strings.TrimSpace(r.FormValue("language"))
			input.Prompt = strings.TrimSpace(r.FormValue("prompt"))
			input.Hotwords = hotwords
			input.UserNotesMD = r.FormValue("user_notes_md")
			input.TemplateKey = strings.TrimSpace(r.FormValue("template_key"))
			input.AutoEnhance = parseOptionalFormBool(r.FormValue("auto_enhance"))
			input.Async = parseOptionalFormBool(r.FormValue("async"))
			input.ConsentMode = strings.TrimSpace(r.FormValue("consent_mode"))
			input.ConsentAck = parseOptionalFormBool(r.FormValue("consent_ack"))
			input.ConsentAckAt = consentAckAt
			input.RetentionPolicy = strings.TrimSpace(r.FormValue("retention_policy"))
			input.IsPersonalDevice = parseOptionalFormBool(r.FormValue("is_personal_device"))
			input.AllowSharedSpace = parseOptionalFormBool(r.FormValue("allow_shared_space"))
			input.EnableCrossMeetingVoiceprint = parseOptionalFormBool(r.FormValue("enable_cross_meeting_voiceprint"))
		} else {
			r.Body = http.MaxBytesReader(w, r.Body, maxMeetingAudioJSONBytes)
			var payload transcribeMeetingJSONPayload
			dec := json.NewDecoder(r.Body)
			if decErr := dec.Decode(&payload); decErr != nil {
				var maxErr *http.MaxBytesError
				if errors.As(decErr, &maxErr) {
					writeJSONStatusError(w, http.StatusRequestEntityTooLarge, "audio payload exceeds limit")
					return
				}
				writeJSONStatusError(w, http.StatusBadRequest, "invalid JSON transcribe payload: "+decErr.Error())
				return
			}
			audioBytes, decErr := decodeMeetingAudioBase64(payload.AudioBase64)
			if decErr != nil {
				writeJSONStatusError(w, http.StatusBadRequest, decErr.Error())
				return
			}
			if int64(len(audioBytes)) > maxMeetingAudioUploadBytes {
				writeJSONStatusError(w, http.StatusRequestEntityTooLarge, "decoded audio exceeds 64 MiB limit")
				return
			}

			filename := strings.TrimSpace(payload.Filename)
			if filename == "" {
				filename = "recording.wav"
			}
			mimeType := strings.TrimSpace(payload.MimeType)
			if mimeType == "" || mimeType == "application/octet-stream" {
				mimeType = inferAudioMimeType(filename)
			}

			input.Title = strings.TrimSpace(payload.Title)
			input.Source = strings.TrimSpace(payload.Source)
			input.AudioFileID = strings.TrimSpace(payload.AudioFileID)
			input.TranscriptMDPath = strings.TrimSpace(payload.TranscriptMDPath)
			input.Filename = filename
			input.MimeType = mimeType
			input.Audio = audioBytes
			input.Language = strings.TrimSpace(payload.Language)
			input.Prompt = strings.TrimSpace(payload.Prompt)
			input.Hotwords = payload.Hotwords
			input.UserNotesMD = payload.UserNotesMD
			input.TemplateKey = strings.TrimSpace(payload.TemplateKey)
			input.AutoEnhance = payload.AutoEnhance
			input.Async = payload.Async
			input.ConsentMode = strings.TrimSpace(payload.ConsentMode)
			input.ConsentAck = payload.ConsentAck
			input.ConsentAckAt = payload.ConsentAckAt
			input.RetentionPolicy = strings.TrimSpace(payload.RetentionPolicy)
			input.IsPersonalDevice = payload.IsPersonalDevice
			input.AllowSharedSpace = payload.AllowSharedSpace
			input.EnableCrossMeetingVoiceprint = payload.EnableCrossMeetingVoiceprint
		}

		// Enforce compliance gates BEFORE persisting audio or calling upstream ASR.
		if input.EnableCrossMeetingVoiceprint {
			writeRawErr(w, meetings.ErrVoiceprintForbidden)
			return
		}
		if !input.ConsentAck && (input.ConsentAckAt == nil || input.ConsentAckAt.IsZero()) {
			writeRawErr(w, meetings.ErrConsentRequired)
			return
		}
		src := input.Source
		if src == "" {
			src = meetings.SourceUpload
		}
		if err := meetings.ValidatePersonalIsolation(src, sp.Slug, input.IsPersonalDevice, input.AllowSharedSpace); err != nil {
			writeRawErr(w, err)
			return
		}
		if strings.TrimSpace(input.Title) == "" {
			writeJSONStatusError(w, http.StatusBadRequest, "title is required")
			return
		}
		if len(input.Audio) == 0 {
			writeJSONStatusError(w, http.StatusBadRequest, "audio bytes are required")
			return
		}

		// Persist uploaded raw audio into Space VFS under `.meetings/<batch>/audio/<filename>`
		// so the browser can stream with HTTP Range (206 Partial Content) immediately.
		input.AudioFilename = input.Filename
		input.AudioMimeType = input.MimeType
		input.AudioSizeBytes = int64(len(input.Audio))
		if input.AudioFileID == "" && deps.KBVFS != nil {
			safeName := sanitizeMeetingFilename(input.Filename, "recording.wav")
			relPath := fmt.Sprintf(".meetings/%s/audio/%s", uuid.NewString(), safeName)
			sf, wErr := deps.KBVFS.WriteFile(r.Context(), sp.Slug, relPath, input.Audio, input.MimeType, currentUserID(r.Context()))
			if wErr != nil {
				writeRawErr(w, wErr)
				return
			}
			input.AudioFileID = sf.ID
		}

		probedDurSec := int(meetings.ProbeWAVDurationMS(input.Audio) / 1000)
		asrClient, asrStatus := deps.Meetings.ResolveASR(r.Context(), input.OrgID)

		// Graceful degradation when no ASR is configured: persist audio_only meeting instead of discarding audio with 503.
		if !asrStatus.Configured || asrClient == nil {
			progress := 100
			m, err := deps.Meetings.IngestTranscript(r.Context(), meetings.IngestInput{
				OrgID:                        input.OrgID,
				SpaceID:                      input.SpaceID,
				SpaceSlug:                    input.SpaceSlug,
				Title:                        input.Title,
				Source:                       src,
				Status:                       meetings.StatusAudioOnly,
				ProgressPct:                  &progress,
				StageMessage:                 asrStatus.Hint,
				AudioFileID:                  input.AudioFileID,
				AudioFilename:                input.AudioFilename,
				AudioMimeType:                input.AudioMimeType,
				AudioSizeBytes:               input.AudioSizeBytes,
				TranscriptMDPath:             input.TranscriptMDPath,
				TranscriptRaw:                "",
				UserNotesMD:                  input.UserNotesMD,
				TemplateKey:                  input.TemplateKey,
				ConsentMode:                  input.ConsentMode,
				ConsentAck:                   input.ConsentAck,
				ConsentAckAt:                 input.ConsentAckAt,
				RetentionPolicy:              input.RetentionPolicy,
				DurationSec:                  probedDurSec,
				CreatedBy:                    input.CreatedBy,
				IsPersonalDevice:             input.IsPersonalDevice,
				AllowSharedSpace:             input.AllowSharedSpace,
				EnableCrossMeetingVoiceprint: input.EnableCrossMeetingVoiceprint,
			})
			if err != nil {
				writeRawErr(w, err)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(m)
			return
		}

		// Async mode: immediately return created meeting in status=transcribing and run ASR in background.
		if input.Async {
			progress := 25
			m, err := deps.Meetings.IngestTranscript(r.Context(), meetings.IngestInput{
				OrgID:                        input.OrgID,
				SpaceID:                      input.SpaceID,
				SpaceSlug:                    input.SpaceSlug,
				Title:                        input.Title,
				Source:                       src,
				Status:                       meetings.StatusTranscribing,
				ProgressPct:                  &progress,
				StageMessage:                 "正在语音转写中...",
				AudioFileID:                  input.AudioFileID,
				AudioFilename:                input.AudioFilename,
				AudioMimeType:                input.AudioMimeType,
				AudioSizeBytes:               input.AudioSizeBytes,
				TranscriptMDPath:             input.TranscriptMDPath,
				TranscriptRaw:                "",
				UserNotesMD:                  input.UserNotesMD,
				TemplateKey:                  input.TemplateKey,
				ConsentMode:                  input.ConsentMode,
				ConsentAck:                   input.ConsentAck,
				ConsentAckAt:                 input.ConsentAckAt,
				RetentionPolicy:              input.RetentionPolicy,
				DurationSec:                  probedDurSec,
				CreatedBy:                    input.CreatedBy,
				IsPersonalDevice:             input.IsPersonalDevice,
				AllowSharedSpace:             input.AllowSharedSpace,
				EnableCrossMeetingVoiceprint: input.EnableCrossMeetingVoiceprint,
			})
			if err != nil {
				writeRawErr(w, err)
				return
			}
			bgCtx := context.WithoutCancel(r.Context())
			meetingID := m.ID
			asrReq := meetings.TranscribeRequest{
				Filename: input.Filename,
				MimeType: input.MimeType,
				Audio:    input.Audio,
				Language: input.Language,
				Prompt:   input.Prompt,
				Hotwords: input.Hotwords,
			}
			tplKey := input.TemplateKey
			autoEnhance := input.AutoEnhance
			go func() {
				runCtx, cancel := context.WithTimeout(bgCtx, 5*time.Minute)
				defer cancel()
				res, tErr := asrClient.Transcribe(runCtx, asrReq)
				if tErr != nil {
					_ = deps.Meetings.UpdateTranscriptionState(runCtx, meetingID, meetings.StatusFailed, 0, "语音转写失败，可点击重试", tErr.Error())
					return
				}
				if autoEnhance {
					_ = deps.Meetings.UpdateTranscriptionState(runCtx, meetingID, meetings.StatusAnalyzing, 80, "正在生成 AI 智能纪要...", "")
				}
				if _, aErr := deps.Meetings.ApplyTranscriptionResult(runCtx, meetingID, res, tplKey, autoEnhance); aErr != nil {
					_ = deps.Meetings.UpdateTranscriptionState(runCtx, meetingID, meetings.StatusFailed, 0, "写入转写结果失败", aErr.Error())
				}
			}()
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(m)
			return
		}

		// Sync mode: transcribe and persist full meeting immediately.
		m, err := deps.Meetings.TranscribeAndIngest(r.Context(), input)
		if err != nil {
			writeRawErr(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(m)
	}
}

func parseOptionalFormBool(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func parseOptionalFormTime(raw string) (*time.Time, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, nil
	}
	if t, err := time.Parse(time.RFC3339Nano, trimmed); err == nil {
		u := t.UTC()
		return &u, nil
	}
	t, err := time.Parse(time.RFC3339, trimmed)
	if err != nil {
		return nil, err
	}
	u := t.UTC()
	return &u, nil
}

func decodeMeetingAudioBase64(raw string) ([]byte, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, fmt.Errorf("audio_base64 is required")
	}
	if strings.HasPrefix(strings.ToLower(trimmed), "data:") {
		if idx := strings.Index(trimmed, ","); idx >= 0 {
			trimmed = trimmed[idx+1:]
		}
	}
	trimmed = strings.ReplaceAll(trimmed, "\r", "")
	trimmed = strings.ReplaceAll(trimmed, "\n", "")
	if b, err := base64.StdEncoding.DecodeString(trimmed); err == nil {
		return b, nil
	}
	if b, err := base64.RawStdEncoding.DecodeString(trimmed); err == nil {
		return b, nil
	}
	return nil, fmt.Errorf("invalid base64 audio payload")
}
