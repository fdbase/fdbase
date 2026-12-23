package providers

import (
	"context"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// MeetingsSearchProvider adapts modules/meetings.Service compact search into a Cordis SearchProvider.
type MeetingsSearchProvider struct {
	Meetings *meetings.Service
}

func (p *MeetingsSearchProvider) SearchProviderName() string { return "meetings" }

func (p *MeetingsSearchProvider) Search(ctx context.Context, _ extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	if p == nil || p.Meetings == nil {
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
	compactHits, err := p.Meetings.SearchMeetingsCompact(ctx, sc.AllowedSpaceIDs, q.Query, limit)
	if err != nil {
		return &extsdk.SearchResponse{}, err
	}
	hits := make([]extsdk.SearchHit, 0, len(compactHits))
	for _, m := range compactHits {
		spSlug := m.SpaceSlug
		if spSlug == "" {
			spSlug = sc.SpaceByID[m.SpaceID].Slug
		}
		uri := CanonicalURI(spSlug, "meetings", "meeting", m.ID)
		meta := SetHitHints(map[string]any{
			"source":       m.Source,
			"duration_sec": m.DurationSec,
		}, "meetings", m.ID, m.SpaceID, fmt.Sprintf("/meetings/%s", m.ID))
		hits = append(hits, extsdk.SearchHit{
			URI:       uri,
			Title:     m.Title,
			Snippet:   TruncateSnippet(m.Snippet, 180),
			Kind:      "meeting",
			Provider:  "meetings",
			SpaceSlug: spSlug,
			UpdatedAt: m.UpdatedAt,
			Metadata:  meta,
		})
	}
	return &extsdk.SearchResponse{Hits: hits}, nil
}

// MeetingsResolver resolves `fdb://<space>/(meetings|ext:meetings)/meeting/<id>[#t=...]`.
type MeetingsResolver struct {
	Store    storage.Store
	Meetings *meetings.Service
}

func (r *MeetingsResolver) CanResolve(uri extsdk.ResourceURI) bool {
	return (uri.Provider == "meetings" || uri.Provider == "ext:meetings") && uri.Kind == "meeting"
}

func (r *MeetingsResolver) ResolveResource(ctx context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	if r == nil || r.Meetings == nil {
		return nil, nil
	}
	sp, ok := LookupSpaceForResolve(ctx, r.Store, uri.Space)
	if !ok {
		return nil, nil
	}
	m, err := r.Meetings.GetMeeting(ctx, uri.ResourceID)
	if err != nil || m.SpaceID != sp.ID {
		return nil, nil
	}
	snip := m.EnhancedMD
	if snip == "" {
		snip = m.UserNotesMD
	}
	if snip == "" {
		snip = m.TranscriptMD
	}
	routeHint := fmt.Sprintf("/meetings/%s", m.ID)
	meta := map[string]any{
		"meeting_id":   m.ID,
		"source":       m.Source,
		"status":       m.Status,
		"duration_sec": m.DurationSec,
	}
	if uri.Anchor != "" {
		meta["anchor"] = uri.Anchor
		if ms, ok := meetings.ParseAnchorTimeMS(uri.Anchor); ok {
			meta["t_ms"] = ms
			routeHint = fmt.Sprintf("/meetings/%s?t=%d", m.ID, ms)
		}
	}
	meta = SetResolveRouteHint(meta, routeHint)
	return &extsdk.ResolvedResource{
		URI:       uri.Format(),
		Title:     strings.TrimSpace(m.Title),
		Kind:      "meeting",
		Provider:  uri.Provider,
		SpaceSlug: sp.Slug,
		Summary:   TruncateSnippet(snip, 220),
		Metadata:  meta,
	}, nil
}
