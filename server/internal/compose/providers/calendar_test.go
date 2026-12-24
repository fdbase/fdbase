package providers_test

import (
	"context"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/compose/providers"
	"github.com/realchendahuang/fdbase/server/internal/modules/calendar"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestCalendarResolverAndSearchProvider_PG17(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := calendar.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("calendar.Migrate: %v", err)
	}
	svc := calendar.NewService(k.Pool, k.EventBus)
	sp := k.CreateSpace(t, "cal-prov", "Cal Prov")
	cal, err := svc.CreateCalendar(ctx, calendar.CreateCalendarInput{
		OrgID:      k.Org.ID,
		SpaceID:    sp.ID,
		Name:       "Launch Calendar",
		ColorToken: "accent",
		Timezone:   "UTC",
	})
	if err != nil {
		t.Fatalf("CreateCalendar: %v", err)
	}
	ev, err := svc.CreateEvent(ctx, calendar.CreateEventInput{
		OrgID:       k.Org.ID,
		SpaceID:     sp.ID,
		CalendarID:  cal.ID,
		Title:       "Go-Live Readiness Review",
		Description: "Verify release checklist",
		Start:       "2026-06-10T10:00:00Z",
		End:         "2026-06-10T11:00:00Z",
	})
	if err != nil {
		t.Fatalf("CreateEvent: %v", err)
	}

	// 1. Resolver for both ext:calendar and calendar providers (calendar + event kinds)
	resolver := &providers.CalendarResolver{Store: k.Store, Calendar: svc}
	for _, rawURI := range []string{
		calendar.BuildCalendarURI(sp.Slug, cal.ID),
		"fdb://" + sp.Slug + "/calendar/calendar/" + cal.ID,
		calendar.BuildEventURI(sp.Slug, ev.ID),
		"fdb://" + sp.Slug + "/calendar/event/" + ev.ID,
	} {
		parsed, err := extsdk.ParseURI(rawURI)
		if err != nil {
			t.Fatalf("ParseURI(%q): %v", rawURI, err)
		}
		if !resolver.CanResolve(parsed) {
			t.Fatalf("expected CanResolve=true for %q", rawURI)
		}
		res, err := resolver.ResolveResource(ctx, extsdk.Principal{OrgID: k.Org.ID}, parsed)
		if err != nil || res == nil {
			t.Fatalf("ResolveResource(%q) failed: res=%+v err=%v", rawURI, res, err)
		}
	}

	// 2. SearchProvider
	spSearch := &providers.CalendarSearchProvider{Calendar: svc}
	scCtx := providers.WithSearchScope(ctx, &providers.SearchScope{
		AllowedSpaceIDs: []string{sp.ID},
		SpaceByID:       map[string]storage.Space{sp.ID: sp},
		PerTypeLimit:    10,
	})
	resp, err := spSearch.Search(scCtx, extsdk.Principal{OrgID: k.Org.ID}, extsdk.SearchQuery{Query: "Readiness", Limit: 10})
	if err != nil || len(resp.Hits) != 1 || resp.Hits[0].Title != ev.Title {
		t.Fatalf("CalendarSearchProvider unexpected result: %+v err=%v", resp, err)
	}

	// 3. Private calendar isolation in SearchProvider & Resolver for non-owner member
	privCal, err := svc.CreateCalendar(ctx, calendar.CreateCalendarInput{
		OrgID:      k.Org.ID,
		SpaceID:    sp.ID,
		OwnerID:    k.Owner.User.ID,
		Name:       "Owner Private",
		Timezone:   "UTC",
		Visibility: calendar.VisibilityPrivate,
	})
	if err != nil {
		t.Fatalf("CreateCalendar private: %v", err)
	}
	privEv, err := svc.CreateEvent(ctx, calendar.CreateEventInput{
		OrgID:      k.Org.ID,
		SpaceID:    sp.ID,
		CalendarID: privCal.ID,
		Title:      "Secret Salary Review",
		Start:      "2026-06-11T10:00:00Z",
		End:        "2026-06-11T11:00:00Z",
	})
	if err != nil {
		t.Fatalf("CreateEvent private: %v", err)
	}
	otherMember := extsdk.Principal{OrgID: k.Org.ID, UserID: "00000000-0000-0000-0000-000000000099", Role: extsdk.RoleMember}
	privSearchResp, err := spSearch.Search(scCtx, otherMember, extsdk.SearchQuery{Query: "Salary", Limit: 10})
	if err != nil || len(privSearchResp.Hits) != 0 {
		t.Fatalf("expected 0 hits for non-owner searching private event, got %+v err=%v", privSearchResp, err)
	}
	privParsed, _ := extsdk.ParseURI(calendar.BuildEventURI(sp.Slug, privEv.ID))
	privResolved, err := resolver.ResolveResource(ctx, otherMember, privParsed)
	if err != nil || privResolved != nil {
		t.Fatalf("expected nil resolve for non-owner resolving private event, got %+v err=%v", privResolved, err)
	}
}
