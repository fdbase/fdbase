package providers

import (
	"context"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// DevStudioSearchProvider adapts modules/devstudio.Service (apps, skills, mcp_servers)
// into a Cordis SearchProvider.
type DevStudioSearchProvider struct {
	DevStudio *devstudio.Service
}

func (p *DevStudioSearchProvider) SearchProviderName() string { return "devstudio" }

func (p *DevStudioSearchProvider) Search(ctx context.Context, _ extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	if p == nil || p.DevStudio == nil {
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
	qLower := strings.ToLower(strings.TrimSpace(q.Query))
	var hits []extsdk.SearchHit

	if len(sc.EnabledTypes) == 0 || sc.EnabledTypes["apps"] {
		if apps, err := p.DevStudio.ListApps(ctx, devstudio.ListAppsFilter{OrgID: sc.OrgID}); err == nil {
			n := 0
			for _, a := range apps {
				spSlug := sc.DefaultSpaceSlug
				if a.SpaceID != "" {
					sp, allowed := sc.SpaceByID[a.SpaceID]
					if !allowed {
						continue
					}
					spSlug = sp.Slug
				}
				appDesc := ""
				if a.Manifest != nil {
					if d, ok := a.Manifest["description"].(string); ok {
						appDesc = d
					}
				}
				if qLower != "" && !MatchesAny(qLower, a.Name, a.Slug, appDesc, a.Kind) {
					continue
				}
				uri := CanonicalURI(spSlug, "devstudio", "app", a.ID)
				meta := SetHitHints(map[string]any{
					"slug":    a.Slug,
					"kind":    a.Kind,
					"enabled": a.Enabled,
				}, "apps", a.ID, a.SpaceID, fmt.Sprintf("/dev-studio?app=%s", a.ID))
				hits = append(hits, extsdk.SearchHit{
					URI:       uri,
					Title:     a.Name,
					Snippet:   TruncateSnippet(appDesc, 180),
					Kind:      "app",
					Provider:  "devstudio",
					SpaceSlug: spSlug,
					UpdatedAt: a.UpdatedAt,
					Metadata:  meta,
				})
				n++
				if n >= limit {
					break
				}
			}
		}
	}

	if len(sc.EnabledTypes) == 0 || sc.EnabledTypes["skills"] {
		if skills, err := p.DevStudio.ListSkills(ctx, devstudio.ListSkillsFilter{OrgID: sc.OrgID, Limit: 100}); err == nil {
			n := 0
			for _, sk := range skills {
				if qLower != "" && !MatchesAny(qLower, sk.Name, sk.Slug, sk.Description) {
					continue
				}
				uri := CanonicalURI(sc.DefaultSpaceSlug, "devstudio", "skill", sk.ID)
				meta := SetHitHints(map[string]any{
					"slug":    sk.Slug,
					"version": sk.Version,
					"enabled": sk.Enabled,
				}, "skills", sk.ID, "", fmt.Sprintf("/dev-studio?tab=skills&skill=%s", sk.ID))
				hits = append(hits, extsdk.SearchHit{
					URI:       uri,
					Title:     sk.Name,
					Snippet:   TruncateSnippet(sk.Description, 180),
					Kind:      "skill",
					Provider:  "devstudio",
					SpaceSlug: sc.DefaultSpaceSlug,
					UpdatedAt: sk.UpdatedAt,
					Metadata:  meta,
				})
				n++
				if n >= limit {
					break
				}
			}
		}
	}

	if len(sc.EnabledTypes) == 0 || sc.EnabledTypes["mcp_servers"] {
		if srvs, err := p.DevStudio.ListMCPServers(ctx, devstudio.ListMCPServersFilter{OrgID: sc.OrgID, Limit: 100}); err == nil {
			n := 0
			for _, srv := range srvs {
				if qLower != "" && !MatchesAny(qLower, srv.Name, srv.Slug, srv.EndpointURL, srv.Transport) {
					continue
				}
				uri := CanonicalURI(sc.DefaultSpaceSlug, "devstudio", "mcp", srv.ID)
				meta := SetHitHints(map[string]any{
					"slug":      srv.Slug,
					"transport": srv.Transport,
					"enabled":   srv.Enabled,
				}, "mcp_servers", srv.ID, "", fmt.Sprintf("/dev-studio?tab=skills&mcp=%s", srv.ID))
				hits = append(hits, extsdk.SearchHit{
					URI:       uri,
					Title:     srv.Name,
					Snippet:   TruncateSnippet(srv.EndpointURL, 180),
					Kind:      "mcp_server",
					Provider:  "devstudio",
					SpaceSlug: sc.DefaultSpaceSlug,
					UpdatedAt: srv.UpdatedAt,
					Metadata:  meta,
				})
				n++
				if n >= limit {
					break
				}
			}
		}
	}

	return &extsdk.SearchResponse{Hits: hits}, nil
}

// DevStudioResolver resolves `fdb://<space>/(devstudio|apps)/app/<id>`.
type DevStudioResolver struct {
	Store     storage.Store
	DevStudio *devstudio.Service
}

func (r *DevStudioResolver) CanResolve(uri extsdk.ResourceURI) bool {
	return (uri.Provider == "devstudio" || uri.Provider == "apps") && uri.Kind == "app"
}

func (r *DevStudioResolver) ResolveResource(ctx context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	if r == nil || r.DevStudio == nil {
		return nil, nil
	}
	sp, ok := LookupSpaceForResolve(ctx, r.Store, uri.Space)
	if !ok {
		return nil, nil
	}
	orgID := CurrentOrgID(ctx)
	app, err := r.DevStudio.GetApp(ctx, orgID, uri.ResourceID)
	if err != nil {
		return nil, nil
	}
	appDesc := ""
	if app.Manifest != nil {
		if d, ok := app.Manifest["description"].(string); ok {
			appDesc = d
		}
	}
	meta := SetResolveRouteHint(map[string]any{
		"app_id":  app.ID,
		"slug":    app.Slug,
		"kind":    app.Kind,
		"enabled": app.Enabled,
	}, fmt.Sprintf("/dev-studio?app=%s", app.ID))
	return &extsdk.ResolvedResource{
		URI:       uri.Format(),
		Title:     app.Name,
		Kind:      "app",
		Provider:  uri.Provider,
		SpaceSlug: sp.Slug,
		Summary:   TruncateSnippet(appDesc, 220),
		Metadata:  meta,
	}, nil
}
