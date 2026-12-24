package providers

import (
	"context"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/modules/calendar"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// CalendarSearchProvider adapts modules/calendar.Service search into a Cordis SearchProvider.
type CalendarSearchProvider struct {
	Calendar *calendar.Service
}

func (p *CalendarSearchProvider) SearchProviderName() string { return "calendar" }

func (p *CalendarSearchProvider) Search(ctx context.Context, principal extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	if p == nil || p.Calendar == nil {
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
	var visOpts []calendar.SearchVisibilityOption
	if principal.UserID != "" || principal.Role != "" {
		isAdmin := principal.HasMinRole(extsdk.RoleAdmin)
		visOpts = append(visOpts, calendar.WithSearchViewer(principal.UserID, isAdmin))
	}
	compactHits, err := p.Calendar.SearchEventsCompact(ctx, sc.AllowedSpaceIDs, q.Query, limit, visOpts...)
	if err != nil {
		return &extsdk.SearchResponse{}, err
	}
	hits := make([]extsdk.SearchHit, 0, len(compactHits))
	for _, ev := range compactHits {
		spSlug := ev.SpaceSlug
		if spSlug == "" {
			spSlug = sc.SpaceByID[ev.SpaceID].Slug
		}
		uri := calendar.BuildEventURI(spSlug, ev.ID)
		meta := SetHitHints(map[string]any{
			"calendar_id": ev.CalendarID,
			"start_utc":   ev.StartUTC.UTC().Format("2006-01-02T15:04:05Z"),
			"end_utc":     ev.EndUTC.UTC().Format("2006-01-02T15:04:05Z"),
			"start_tz":    ev.StartTZ,
			"trust_level": ev.TrustLevel,
		}, "calendar", ev.ID, ev.SpaceID, fmt.Sprintf("/calendar/%s", ev.ID))
		hits = append(hits, extsdk.SearchHit{
			URI:       uri,
			Title:     ev.Title,
			Snippet:   TruncateSnippet(ev.Snippet, 180),
			Kind:      calendar.SourceKindEvent,
			Provider:  calendar.SourceProvider,
			SpaceSlug: spSlug,
			UpdatedAt: ev.UpdatedAt,
			Metadata:  meta,
		})
	}
	return &extsdk.SearchResponse{Hits: hits}, nil
}

// CalendarResolver resolves `fdb://<space>/(calendar|ext:calendar)/(calendar|event)/<id>[#occurrence=...]`.
type CalendarResolver struct {
	Store    storage.Store
	Calendar *calendar.Service
}

func (r *CalendarResolver) CanResolve(uri extsdk.ResourceURI) bool {
	if uri.Provider != "calendar" && uri.Provider != calendar.SourceProvider {
		return false
	}
	return uri.Kind == calendar.SourceKindCalendar || uri.Kind == calendar.SourceKindEvent
}

func (r *CalendarResolver) ResolveResource(ctx context.Context, principal extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	if r == nil || r.Calendar == nil {
		return nil, nil
	}
	sp, ok := LookupSpaceForResolve(ctx, r.Store, uri.Space)
	if !ok {
		return nil, nil
	}
	enforcePrivate := principal.UserID != "" || principal.Role != ""
	isAdmin := principal.HasMinRole(extsdk.RoleAdmin)

	switch uri.Kind {
	case calendar.SourceKindCalendar:
		cal, err := r.Calendar.GetCalendar(ctx, uri.ResourceID)
		if err != nil || cal.SpaceID != sp.ID {
			return nil, nil
		}
		if enforcePrivate && !calendar.CanAccessPrivateCalendar(cal, principal.UserID, isAdmin) {
			return nil, nil
		}
		meta := SetResolveRouteHint(map[string]any{
			"calendar_id": cal.ID,
			"color_token": cal.ColorToken,
			"timezone":    cal.Timezone,
			"visibility":  cal.Visibility,
			"provider":    cal.Provider,
		}, fmt.Sprintf("/calendar?calendar=%s", cal.ID))
		return &extsdk.ResolvedResource{
			URI:       uri.Format(),
			Title:     strings.TrimSpace(cal.Name),
			Kind:      calendar.SourceKindCalendar,
			Provider:  uri.Provider,
			SpaceSlug: sp.Slug,
			Summary:   TruncateSnippet(cal.Description, 200),
			Metadata:  meta,
		}, nil

	case calendar.SourceKindEvent:
		ev, err := r.Calendar.GetEvent(ctx, uri.ResourceID)
		if err != nil || ev.SpaceID != sp.ID {
			return nil, nil
		}
		if enforcePrivate {
			cal, cErr := r.Calendar.GetCalendar(ctx, ev.CalendarID)
			if cErr != nil || !calendar.CanAccessPrivateCalendar(cal, principal.UserID, isAdmin) {
				return nil, nil
			}
		}
		routeHint := fmt.Sprintf("/calendar/%s", ev.ID)
		meta := map[string]any{
			"event_id":    ev.ID,
			"calendar_id": ev.CalendarID,
			"start":       calendar.BuildTimeFourTuple(ev.StartUTC, ev.StartTZ),
			"end":         calendar.BuildTimeFourTuple(ev.EndUTC, ev.EndTZ),
			"is_all_day":  ev.IsAllDay,
			"trust_level": ev.TrustLevel,
		}
		if uri.Anchor != "" {
			meta["anchor"] = uri.Anchor
			routeHint = fmt.Sprintf("/calendar/%s?%s", ev.ID, uri.Anchor)
		}
		meta = SetResolveRouteHint(meta, routeHint)
		summary := strings.TrimSpace(ev.Description)
		if summary == "" {
			summary = strings.TrimSpace(ev.Location)
		}
		return &extsdk.ResolvedResource{
			URI:       uri.Format(),
			Title:     strings.TrimSpace(ev.Title),
			Kind:      calendar.SourceKindEvent,
			Provider:  uri.Provider,
			SpaceSlug: sp.Slug,
			Summary:   TruncateSnippet(summary, 220),
			Metadata:  meta,
		}, nil
	default:
		return nil, nil
	}
}
