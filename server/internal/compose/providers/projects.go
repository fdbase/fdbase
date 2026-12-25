package providers

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/modules/projects"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// ProjectsSearchProvider adapts modules/projects.Service into a Cordis SearchProvider.
type ProjectsSearchProvider struct {
	Auth     *auth.Service
	Projects *projects.Service
}

func (p *ProjectsSearchProvider) SearchProviderName() string { return "projects" }

func (p *ProjectsSearchProvider) Search(ctx context.Context, _ extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	if p == nil || p.Projects == nil {
		return &extsdk.SearchResponse{}, nil
	}
	sc, ok := SearchScopeFromContext(ctx)
	if !ok || len(sc.AllowedSpaceIDs) == 0 {
		return &extsdk.SearchResponse{}, nil
	}
	limit := sc.PerTypeLimit
	if q.Limit > 0 && q.Limit < limit {
		limit = q.Limit
	}
	if limit <= 0 {
		limit = 12
	}
	projFilter := projects.ListProjectsFilter{OrgID: sc.OrgID}
	if p.Auth != nil {
		if pr, ok := auth.PrincipalFromContext(ctx); ok {
			projFilter.UserID = pr.User.ID
			projFilter.UserRole = pr.User.Role
			projFilter.SpacePerm = auth.PermRead
		}
	}
	projs, err := p.Projects.ListProjects(ctx, projFilter)
	if err != nil {
		return &extsdk.SearchResponse{}, err
	}
	qLower := strings.ToLower(strings.TrimSpace(q.Query))
	hits := make([]extsdk.SearchHit, 0, min(len(projs), limit))
	for _, proj := range projs {
		sp, allowed := sc.SpaceByID[proj.SpaceID]
		if !allowed {
			continue
		}
		if qLower != "" && !MatchesAny(qLower, proj.Name, proj.Slug, proj.BriefMD) {
			continue
		}
		uri := CanonicalURI(sp.Slug, "projects", "project", proj.ID)
		meta := SetHitHints(map[string]any{
			"slug":       proj.Slug,
			"status":     proj.Status,
			"visibility": proj.Visibility,
		}, "projects", proj.ID, proj.SpaceID, fmt.Sprintf("/projects/%s", proj.ID))
		hits = append(hits, extsdk.SearchHit{
			URI:       uri,
			Title:     proj.Name,
			Snippet:   TruncateSnippet(proj.BriefMD, 180),
			Kind:      "project",
			Provider:  "projects",
			SpaceSlug: sp.Slug,
			UpdatedAt: proj.UpdatedAt,
			Metadata:  meta,
		})
		if len(hits) >= limit {
			break
		}
	}
	return &extsdk.SearchResponse{Hits: hits}, nil
}

// ProjectsResolver resolves `fdb://<space>/(projects|ext:projects)/(project|memory)/<id>`.
type ProjectsResolver struct {
	Store    storage.Store
	Auth     *auth.Service
	Projects *projects.Service
}

func (r *ProjectsResolver) CanResolve(uri extsdk.ResourceURI) bool {
	return (uri.Provider == "projects" || uri.Provider == "ext:projects") && (uri.Kind == "project" || uri.Kind == "memory")
}

func (r *ProjectsResolver) ResolveResource(ctx context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	if r == nil || r.Projects == nil {
		return nil, nil
	}
	sp, ok := LookupSpaceForResolve(ctx, r.Store, uri.Space)
	if !ok {
		return nil, nil
	}

	switch uri.Kind {
	case "project":
		proj, err := r.Projects.GetProject(ctx, uri.ResourceID)
		if err != nil || proj.SpaceID != sp.ID {
			return nil, nil
		}
		if err := CheckProjectAccess(ctx, r.Auth, r.Projects, proj, false); err != nil {
			return nil, err
		}
		meta := SetResolveRouteHint(map[string]any{
			"project_id": proj.ID,
			"slug":       proj.Slug,
			"status":     proj.Status,
			"visibility": proj.Visibility,
		}, fmt.Sprintf("/projects/%s", proj.ID))
		return &extsdk.ResolvedResource{
			URI:       uri.Format(),
			Title:     proj.Name,
			Kind:      "project",
			Provider:  uri.Provider,
			SpaceSlug: sp.Slug,
			Summary:   TruncateSnippet(proj.BriefMD, 220),
			Metadata:  meta,
		}, nil

	case "memory":
		mem, err := r.Projects.GetMemoryByID(ctx, uri.ResourceID)
		if err != nil {
			return nil, nil
		}
		proj, err := r.Projects.GetProject(ctx, mem.ProjectID)
		if err != nil || proj.SpaceID != sp.ID {
			return nil, nil
		}
		if err := CheckProjectAccess(ctx, r.Auth, r.Projects, proj, false); err != nil {
			return nil, err
		}
		meta := SetResolveRouteHint(map[string]any{
			"project_id": proj.ID,
			"memory_id":  mem.ID,
			"kind":       mem.Kind,
			"status":     mem.Status,
			"stale":      mem.Stale,
			"version":    mem.Version,
		}, fmt.Sprintf("/projects/%s?tab=memories&memory=%s", proj.ID, mem.ID))
		return &extsdk.ResolvedResource{
			URI:       uri.Format(),
			Title:     mem.Title,
			Kind:      "memory",
			Provider:  uri.Provider,
			SpaceSlug: sp.Slug,
			Summary:   TruncateSnippet(mem.ContentMD, 220),
			Metadata:  meta,
		}, nil
	}
	return nil, nil
}

// CheckProjectAccess enforces space + private project visibility ACL for the current caller.
func CheckProjectAccess(ctx context.Context, authSvc *auth.Service, projSvc *projects.Service, proj *projects.Project, write bool) error {
	if proj == nil {
		return projects.ErrNotFound
	}
	userID, userRole, spacePerm, err := ResolveCallerSpacePerm(ctx, authSvc, proj.SpaceID)
	if err != nil {
		return err
	}
	if authSvc == nil || projSvc == nil {
		return nil
	}
	var allowed bool
	if write {
		allowed, err = projSvc.CanWriteProject(ctx, userID, userRole, spacePerm, proj.ID)
	} else {
		allowed, err = projSvc.CanReadProject(ctx, userID, userRole, spacePerm, proj.ID)
	}
	if err != nil {
		return err
	}
	if !allowed {
		return auth.ErrForbidden
	}
	return nil
}

// CheckProjectIDAccess checks caller access against a project ID when projects service is enabled.
func CheckProjectIDAccess(ctx context.Context, authSvc *auth.Service, projSvc *projects.Service, projectID string, write bool) error {
	if projSvc == nil || strings.TrimSpace(projectID) == "" {
		return nil
	}
	proj, err := projSvc.GetProject(ctx, projectID)
	if err != nil {
		if errors.Is(err, projects.ErrNotFound) {
			return nil
		}
		return err
	}
	return CheckProjectAccess(ctx, authSvc, projSvc, proj, write)
}

// CheckProjectIDAccessInSpace loads a project by ID, optionally verifies its space ownership,
// and enforces read access without requiring bootstrap to import internal/api/projects.
func CheckProjectIDAccessInSpace(ctx context.Context, authSvc *auth.Service, projSvc *projects.Service, projectID, spaceID string) error {
	pid := strings.TrimSpace(projectID)
	if pid == "" || projSvc == nil {
		return nil
	}
	proj, err := projSvc.GetProject(ctx, pid)
	if err != nil {
		return err
	}
	if spaceID != "" && proj.SpaceID != spaceID {
		return fmt.Errorf("%w: project does not belong to target space", auth.ErrForbidden)
	}
	return CheckProjectAccess(ctx, authSvc, projSvc, proj, false)
}

// CheckCollabURIProjectAccess enforces project ACL when a comment target URI points to a project/memory.
func CheckCollabURIProjectAccess(ctx context.Context, authSvc *auth.Service, projSvc *projects.Service, rawURI string, write bool) error {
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
			if errors.Is(pErr, projects.ErrNotFound) {
				return nil
			}
			return pErr
		}
		return CheckProjectAccess(ctx, authSvc, projSvc, proj, write)
	case "memory":
		mem, mErr := projSvc.GetMemoryByID(ctx, parsed.ResourceID)
		if mErr != nil {
			if errors.Is(mErr, projects.ErrNotFound) {
				return nil
			}
			return mErr
		}
		proj, pErr := projSvc.GetProject(ctx, mem.ProjectID)
		if pErr != nil {
			if errors.Is(pErr, projects.ErrNotFound) {
				return nil
			}
			return pErr
		}
		return CheckProjectAccess(ctx, authSvc, projSvc, proj, write)
	default:
		return nil
	}
}
