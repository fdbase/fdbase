package providers

import (
	"context"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// WorkflowsSearchProvider adapts modules/workflows.Service into a Cordis SearchProvider.
type WorkflowsSearchProvider struct {
	Workflows *workflows.Service
}

func (p *WorkflowsSearchProvider) SearchProviderName() string { return "workflows" }

func (p *WorkflowsSearchProvider) Search(ctx context.Context, _ extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	if p == nil || p.Workflows == nil {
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
	wfs, err := p.Workflows.ListWorkflows(ctx, workflows.ListWorkflowsFilter{OrgID: sc.OrgID})
	if err != nil {
		return &extsdk.SearchResponse{}, err
	}
	qLower := strings.ToLower(strings.TrimSpace(q.Query))
	hits := make([]extsdk.SearchHit, 0, min(len(wfs), limit))
	for _, w := range wfs {
		spSlug := sc.DefaultSpaceSlug
		if w.SpaceID != "" {
			sp, allowed := sc.SpaceByID[w.SpaceID]
			if !allowed {
				continue
			}
			spSlug = sp.Slug
		}
		if qLower != "" && !MatchesAny(qLower, w.Name, w.Description, w.TriggerType) {
			continue
		}
		uri := CanonicalURI(spSlug, "workflows", "workflow", w.ID)
		meta := SetHitHints(map[string]any{
			"enabled":      w.Enabled,
			"trigger_type": w.TriggerType,
		}, "workflows", w.ID, w.SpaceID, fmt.Sprintf("/workflows/%s", w.ID))
		hits = append(hits, extsdk.SearchHit{
			URI:       uri,
			Title:     w.Name,
			Snippet:   TruncateSnippet(w.Description, 180),
			Kind:      "workflow",
			Provider:  "workflows",
			SpaceSlug: spSlug,
			UpdatedAt: w.UpdatedAt,
			Metadata:  meta,
		})
		if len(hits) >= limit {
			break
		}
	}
	return &extsdk.SearchResponse{Hits: hits}, nil
}

// WorkflowsResolver resolves `fdb://<space>/(workflows|ext:workflows)/workflow/<id>`.
type WorkflowsResolver struct {
	Store     storage.Store
	Workflows *workflows.Service
}

func (r *WorkflowsResolver) CanResolve(uri extsdk.ResourceURI) bool {
	return (uri.Provider == "workflows" || uri.Provider == "ext:workflows") && uri.Kind == "workflow"
}

func (r *WorkflowsResolver) ResolveResource(ctx context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	if r == nil || r.Workflows == nil {
		return nil, nil
	}
	sp, ok := LookupSpaceForResolve(ctx, r.Store, uri.Space)
	if !ok {
		return nil, nil
	}
	orgID := CurrentOrgID(ctx)
	wf, err := r.Workflows.GetWorkflow(ctx, uri.ResourceID)
	if err != nil || wf.OrgID != orgID {
		return nil, nil
	}
	meta := SetResolveRouteHint(map[string]any{
		"workflow_id":  wf.ID,
		"enabled":      wf.Enabled,
		"trigger_type": wf.TriggerType,
	}, fmt.Sprintf("/workflows/%s", wf.ID))
	return &extsdk.ResolvedResource{
		URI:       uri.Format(),
		Title:     wf.Name,
		Kind:      "workflow",
		Provider:  uri.Provider,
		SpaceSlug: sp.Slug,
		Summary:   TruncateSnippet(wf.Description, 220),
		Metadata:  meta,
	}, nil
}
