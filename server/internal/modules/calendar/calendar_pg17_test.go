package calendar

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

func TestTestKernel_CalendarLifecycleCRUDRecurrenceFreeBusyRemindersAndICS(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()

	k.AssertZeroL3Tables(t)

	fixedNow := time.Date(2026, 5, 4, 8, 50, 0, 0, time.UTC)
	mod := NewModule(k.Pool, k.EventBus, WithNowFunc(func() time.Time { return fixedNow }))
	mod.SetMigrationPool(k.Pool)

	if err := mod.Init(ctx, map[string]any{"skip_migrate": true}); err != nil {
		t.Fatalf("Init skip_migrate failed: %v", err)
	}
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("Init migrate failed: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	t.Cleanup(func() { _ = mod.Stop(ctx) })

	if hs := mod.Health(ctx); !hs.Healthy || hs.State != "ready" {
		t.Fatalf("unexpected health status: %+v", hs)
	}

	// Capture emitted CloudEvents.
	var evMu sync.Mutex
	var emitted []drivers.Event
	sub, err := k.EventBus.Subscribe("fdb.calendar.*", func(_ context.Context, evt drivers.Event) {
		evMu.Lock()
		emitted = append(emitted, evt)
		evMu.Unlock()
	})
	if err != nil {
		t.Fatalf("subscribe fdb.calendar.*: %v", err)
	}
	defer sub.Unsubscribe()

	sp := k.CreateSpace(t, "cal-space", "Calendar Space")

	svc := mod.Service()
	inUse, err := svc.HasSpaceCalendars(ctx, sp.ID)
	if err != nil || inUse {
		t.Fatalf("expected HasSpaceCalendars=false initially, got %v err=%v", inUse, err)
	}

	// 1. Create Calendar
	cal, err := svc.CreateCalendar(ctx, CreateCalendarInput{
		OrgID:      k.Org.ID,
		SpaceID:    sp.ID,
		Name:       "Engineering Schedule",
		ColorToken: "info",
		Timezone:   "America/New_York",
		Visibility: VisibilityShared,
	})
	if err != nil {
		t.Fatalf("CreateCalendar failed: %v", err)
	}
	if cal.URI != "fdb://cal-space/ext:calendar/calendar/"+cal.ID {
		t.Fatalf("unexpected calendar URI: %s", cal.URI)
	}

	inUse, err = svc.HasSpaceCalendars(ctx, sp.ID)
	if err != nil || !inUse {
		t.Fatalf("expected HasSpaceCalendars=true after create, got %v err=%v", inUse, err)
	}

	// 2. Create Event + Idempotency key dedupe + Upcoming Reminder
	ev1, err := svc.CreateEvent(ctx, CreateEventInput{
		OrgID:           k.Org.ID,
		SpaceID:         sp.ID,
		CalendarID:      cal.ID,
		Title:           "Architecture Standup",
		Description:     "Weekly review of Tier B bricks",
		Location:        "Bridge A",
		Start:           "2026-05-04T09:00:00Z",
		End:             "2026-05-04T09:30:00Z",
		StartTZ:         "UTC",
		RRule:           "FREQ=WEEKLY;BYDAY=MO",
		ReminderMinutes: []int{15},
		LinkedURIs:      []string{"fdb://cal-space/projects/project/p1"},
		IdempotencyKey:  "standup-idem-1",
	})
	if err != nil {
		t.Fatalf("CreateEvent failed: %v", err)
	}
	ev1Dup, err := svc.CreateEvent(ctx, CreateEventInput{
		OrgID:          k.Org.ID,
		SpaceID:        sp.ID,
		CalendarID:     cal.ID,
		Title:          "Architecture Standup",
		Start:          "2026-05-04T09:00:00Z",
		End:            "2026-05-04T09:30:00Z",
		IdempotencyKey: "standup-idem-1",
	})
	if err != nil || ev1Dup.ID != ev1.ID {
		t.Fatalf("idempotency key failed: got %v err=%v", ev1Dup, err)
	}

	// 3. ListEvents within materialized horizon AND far beyond horizon (year 2029 on-demand fallback!)
	occsNow, err := svc.ListEvents(ctx, ListEventsFilter{
		OrgID:    k.Org.ID,
		SpaceIDs: []string{sp.ID},
		Start:    time.Date(2026, 5, 1, 0, 0, 0, 0, time.UTC),
		End:      time.Date(2026, 5, 25, 0, 0, 0, 0, time.UTC),
		Timezone: "UTC",
	})
	if err != nil || len(occsNow) != 3 { // May 4, 11, 18
		t.Fatalf("expected 3 May occurrences, got %d err=%v", len(occsNow), err)
	}

	occsFarFuture, err := svc.ListEvents(ctx, ListEventsFilter{
		OrgID:    k.Org.ID,
		SpaceIDs: []string{sp.ID},
		Start:    time.Date(2029, 5, 1, 0, 0, 0, 0, time.UTC),
		End:      time.Date(2029, 5, 22, 0, 0, 0, 0, time.UTC),
		Timezone: "UTC",
	})
	if err != nil || len(occsFarFuture) != 3 {
		t.Fatalf("expected 3 on-demand 2029 occurrences beyond horizon, got %d err=%v", len(occsFarFuture), err)
	}

	// 4. Single occurrence override + Single occurrence delete (EXDATE)
	newTitle := "Special Release Standup"
	ov, err := svc.UpdateEvent(ctx, ev1.ID, UpdateEventInput{
		Scope:        ScopeSingle,
		RecurrenceID: "2026-05-11T09:00:00",
		Title:        &newTitle,
	})
	if err != nil || ov.MasterEventID != ev1.ID || ov.Title != newTitle {
		t.Fatalf("single override failed: %+v err=%v", ov, err)
	}
	if err := svc.DeleteEvent(ctx, ev1.ID, ScopeSingle, "2026-05-18T09:00:00"); err != nil {
		t.Fatalf("single occurrence delete failed: %v", err)
	}
	occsAfter, err := svc.ListEvents(ctx, ListEventsFilter{
		OrgID:    k.Org.ID,
		SpaceIDs: []string{sp.ID},
		Start:    time.Date(2026, 5, 1, 0, 0, 0, 0, time.UTC),
		End:      time.Date(2026, 5, 25, 0, 0, 0, 0, time.UTC),
	})
	if err != nil || len(occsAfter) != 2 {
		t.Fatalf("expected 2 occurrences after EXDATE, got %d err=%v", len(occsAfter), err)
	}
	if occsAfter[1].Title != newTitle {
		t.Fatalf("expected overridden title %q on May 11, got %q", newTitle, occsAfter[1].Title)
	}

	// 5. FreeBusy & FindSlots
	fb, err := svc.FreeBusy(ctx, FreeBusyInput{
		OrgID:       k.Org.ID,
		CalendarIDs: []string{cal.ID},
		Start:       time.Date(2026, 5, 4, 8, 0, 0, 0, time.UTC),
		End:         time.Date(2026, 5, 4, 12, 0, 0, 0, time.UTC),
		Timezone:    "UTC",
	})
	if err != nil || len(fb.MergedBusy) != 1 {
		t.Fatalf("expected 1 busy interval, got %+v err=%v", fb, err)
	}
	slots, err := svc.FindSlots(ctx, FindSlotsInput{
		OrgID:           k.Org.ID,
		CalendarIDs:     []string{cal.ID},
		Start:           time.Date(2026, 5, 4, 9, 0, 0, 0, time.UTC),
		End:             time.Date(2026, 5, 4, 11, 0, 0, 0, time.UTC),
		DurationMinutes: 60,
		Timezone:        "UTC",
		WorkdayStart:    "09:00",
		WorkdayEnd:      "18:00",
	})
	if err != nil || len(slots.Slots) != 1 || slots.Slots[0].StartUTC.Hour() != 9 || slots.Slots[0].StartUTC.Minute() != 30 {
		t.Fatalf("expected 1 slot starting 09:30Z, got %+v err=%v", slots, err)
	}

	// 6. Upcoming reminder scanner (idempotent dedupe!)
	// fixedNow is 08:50Z, event starts 09:00Z, lead_minutes=15 => due at 08:45Z!
	n1, err := svc.ScanUpcomingReminders(ctx, fixedNow, 50)
	if err != nil || n1 != 1 {
		t.Fatalf("expected 1 reminder dispatched, got %d err=%v", n1, err)
	}
	n2, err := svc.ScanUpcomingReminders(ctx, fixedNow.Add(time.Minute), 50)
	if err != nil || n2 != 0 {
		t.Fatalf("expected 0 duplicate reminders on second scan, got %d err=%v", n2, err)
	}

	// 7. ICS Import (with untrusted HTML sanitization) & Export
	icsPayload := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:ext-inv-1@remote\r\nDTSTART:20260505T140000Z\r\nDTEND:20260505T150000Z\r\nSUMMARY:Partner Call<script>evil()</script>\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	imp, err := svc.ImportICS(ctx, cal.ID, icsPayload, TrustUntrustedExternal, "")
	if err != nil || imp.Imported != 1 {
		t.Fatalf("ImportICS failed: %+v err=%v", imp, err)
	}
	if imp.Events[0].TrustLevel != TrustUntrustedExternal || strings.Contains(imp.Events[0].Title, "script") {
		t.Fatalf("unexpected imported event trust/sanitization: %+v", imp.Events[0])
	}
	exported, _, err := svc.ExportICS(ctx, cal.ID, nil, nil)
	if err != nil || !strings.Contains(exported, "UID:ext-inv-1@remote") {
		t.Fatalf("ExportICS missing imported event: err=%v\n%s", err, exported)
	}

	// 8. SearchEventsCompact
	hits, err := svc.SearchEventsCompact(ctx, []string{sp.ID}, "Partner", 10)
	if err != nil || len(hits) == 0 {
		t.Fatalf("SearchEventsCompact expected hit for 'Partner', got %+v err=%v", hits, err)
	}

	// Verify CloudEvents were emitted (created + updated + deleted + upcoming).
	evMu.Lock()
	eventTypes := map[string]int{}
	for _, e := range emitted {
		eventTypes[e.Type]++
	}
	evMu.Unlock()
	for _, wantType := range []string{EventCreated, EventUpdated, EventDeleted, EventUpcoming} {
		if eventTypes[wantType] == 0 {
			t.Errorf("expected CloudEvent %q to be emitted, got map %+v", wantType, eventTypes)
		}
	}

	// 9. Regression: Series & this_and_following mutations targeting an override's event_id redirect cleanly to master.
	splitMaster, err := svc.CreateEvent(ctx, CreateEventInput{
		OrgID:      k.Org.ID,
		SpaceID:    sp.ID,
		CalendarID: cal.ID,
		Title:      "Weekly Sync",
		Start:      "2026-06-01T10:00:00Z",
		End:        "2026-06-01T11:00:00Z",
		StartTZ:    "UTC",
		RRule:      "FREQ=WEEKLY;BYDAY=MO;COUNT=4",
	})
	if err != nil {
		t.Fatalf("CreateEvent splitMaster: %v", err)
	}
	ovTitle := "Weekly Sync (Jun 8 Override)"
	ov2, err := svc.UpdateEvent(ctx, splitMaster.ID, UpdateEventInput{
		Scope:        ScopeSingle,
		RecurrenceID: "2026-06-08T10:00:00",
		Title:        &ovTitle,
	})
	if err != nil || ov2.MasterEventID != splitMaster.ID {
		t.Fatalf("create override ov2: %+v err=%v", ov2, err)
	}
	splitTitle := "Weekly Sync v2"
	splitNew, err := svc.UpdateEvent(ctx, ov2.ID, UpdateEventInput{
		Scope: ScopeThisAndFollowing,
		Title: &splitTitle,
	})
	if err != nil || splitNew.MasterEventID != "" || splitNew.RRule == "" {
		t.Fatalf("expected clean series split from override ID, got %+v err=%v", splitNew, err)
	}
	// Delete original series via another override's event_id with scope=series -> deletes master & occurrences.
	ov3Title := "Jun 1 Override"
	ov3, err := svc.UpdateEvent(ctx, splitMaster.ID, UpdateEventInput{
		Scope:        ScopeSingle,
		RecurrenceID: "2026-06-01T10:00:00",
		Title:        &ov3Title,
	})
	if err != nil {
		t.Fatalf("create ov3: %v", err)
	}
	if err := svc.DeleteEvent(ctx, ov3.ID, ScopeSeries, ""); err != nil {
		t.Fatalf("DeleteEvent(overrideID, series): %v", err)
	}
	if _, err := svc.GetEvent(ctx, splitMaster.ID); err != ErrNotFound {
		t.Fatalf("expected master %s to be deleted when deleting series via override ID, got err=%v", splitMaster.ID, err)
	}

	// 10. SpaceDeleteHook cleanup
	if err := svc.DeleteSpaceCalendars(ctx, sp.ID, k.Org.ID); err != nil {
		t.Fatalf("DeleteSpaceCalendars failed: %v", err)
	}
	inUse, err = svc.HasSpaceCalendars(ctx, sp.ID)
	if err != nil || inUse {
		t.Fatalf("expected HasSpaceCalendars=false after space delete, got %v err=%v", inUse, err)
	}
}
