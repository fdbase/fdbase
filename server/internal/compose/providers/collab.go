package providers

import (
	"context"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// CollabCommentsSearchProvider adapts modules/collab.Service comment search into a Cordis SearchProvider.
type CollabCommentsSearchProvider struct {
	Collab                *collab.Service
	CheckURIProjectAccess func(ctx context.Context, rawURI string, write bool) error
}

func (p *CollabCommentsSearchProvider) SearchProviderName() string { return "comments" }

func (p *CollabCommentsSearchProvider) Search(ctx context.Context, _ extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	if p == nil || p.Collab == nil || strings.TrimSpace(q.Query) == "" {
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
	cms, err := p.Collab.SearchComments(ctx, sc.AllowedSpaceIDs, q.Query, limit*2)
	if err != nil {
		return &extsdk.SearchResponse{}, err
	}
	hits := make([]extsdk.SearchHit, 0, min(len(cms), limit))
	for _, cm := range cms {
		sp, allowed := sc.SpaceByID[cm.SpaceID]
		if !allowed {
			continue
		}
		if p.CheckURIProjectAccess != nil && p.CheckURIProjectAccess(ctx, cm.TargetURI, false) != nil {
			continue
		}
		authorLabel := cm.AuthorName
		if authorLabel == "" {
			authorLabel = "Member"
		}
		meta := SetHitHints(map[string]any{
			"author_name": authorLabel,
			"resolved":    cm.ResolvedAt != nil,
		}, "comments", cm.ID, cm.SpaceID, "")
		hits = append(hits, extsdk.SearchHit{
			URI:       cm.TargetURI,
			Title:     fmt.Sprintf("%s: %s", authorLabel, TruncateSnippet(cm.Body, 64)),
			Snippet:   TruncateSnippet(cm.Body, 180),
			Kind:      "comment",
			Provider:  "comments",
			SpaceSlug: sp.Slug,
			UpdatedAt: cm.CreatedAt,
			Metadata:  meta,
		})
		if len(hits) >= limit {
			break
		}
	}
	return &extsdk.SearchResponse{Hits: hits}, nil
}
