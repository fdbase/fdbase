package providers

import (
	"context"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// ConversationsSearchProvider adapts core/conversations.Service into a Cordis SearchProvider.
type ConversationsSearchProvider struct {
	Conversations *conversations.Service
}

func (p *ConversationsSearchProvider) SearchProviderName() string { return "conversations" }

func (p *ConversationsSearchProvider) Search(ctx context.Context, _ extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	if p == nil || p.Conversations == nil {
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
	convLimit := limit * 4
	if convLimit > 60 {
		convLimit = 60
	}
	filter := conversations.ListConversationsFilter{
		OrgID: sc.OrgID,
		Limit: convLimit,
	}
	if len(sc.AllowedSpaceIDs) == 1 {
		filter.SpaceID = sc.AllowedSpaceIDs[0]
	}
	convs, err := p.Conversations.ListConversations(ctx, filter)
	if err != nil {
		return &extsdk.SearchResponse{}, err
	}
	qLower := strings.ToLower(strings.TrimSpace(q.Query))
	hits := make([]extsdk.SearchHit, 0, min(len(convs), limit))
	for _, c := range convs {
		sp, allowed := sc.SpaceByID[c.SpaceID]
		if !allowed {
			continue
		}
		if qLower != "" && !MatchesAny(qLower, c.Title, c.SummaryText) {
			continue
		}
		uri := CanonicalURI(sp.Slug, "conversations", "conversation", c.ID)
		meta := SetHitHints(map[string]any{"kind": c.Kind, "mode": c.Mode}, "conversations", c.ID, c.SpaceID, fmt.Sprintf("/chat/%s", c.ID))
		hits = append(hits, extsdk.SearchHit{
			URI:       uri,
			Title:     c.Title,
			Snippet:   TruncateSnippet(c.SummaryText, 180),
			Kind:      "conversation",
			Provider:  "conversations",
			SpaceSlug: sp.Slug,
			UpdatedAt: c.UpdatedAt,
			Metadata:  meta,
		})
		if len(hits) >= limit {
			break
		}
	}
	return &extsdk.SearchResponse{Hits: hits}, nil
}

// ConversationsResolver resolves `fdb://<space>/(conversations|chat|conv)/conversation/<id>`.
type ConversationsResolver struct {
	Store              storage.Store
	Conversations      *conversations.Service
	CheckProjectAccess func(ctx context.Context, projectID string) error
}

func (r *ConversationsResolver) CanResolve(uri extsdk.ResourceURI) bool {
	return (uri.Provider == "conversations" || uri.Provider == "chat" || uri.Provider == "conv") && uri.Kind == "conversation"
}

func (r *ConversationsResolver) ResolveResource(ctx context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	if r == nil || r.Conversations == nil {
		return nil, nil
	}
	sp, ok := LookupSpaceForResolve(ctx, r.Store, uri.Space)
	if !ok {
		return nil, nil
	}
	c, err := r.Conversations.GetConversation(ctx, uri.ResourceID)
	if err != nil || c.SpaceID != sp.ID {
		return nil, nil
	}
	if c.ProjectID != "" && r.CheckProjectAccess != nil {
		if err := r.CheckProjectAccess(ctx, c.ProjectID); err != nil {
			return nil, err
		}
	}
	meta := SetResolveRouteHint(map[string]any{
		"conversation_id": c.ID,
		"project_id":      c.ProjectID,
		"kind":            c.Kind,
		"mode":            c.Mode,
	}, fmt.Sprintf("/chat/%s", c.ID))
	return &extsdk.ResolvedResource{
		URI:       uri.Format(),
		Title:     c.Title,
		Kind:      "conversation",
		Provider:  uri.Provider,
		SpaceSlug: sp.Slug,
		Summary:   TruncateSnippet(c.SummaryText, 220),
		Metadata:  meta,
	}, nil
}
