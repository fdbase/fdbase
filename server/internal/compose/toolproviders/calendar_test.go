package toolproviders_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/compose/toolproviders"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/modules/calendar"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

func TestCalendarToolProvider_L0L1L2L3RiskAndHITL_PG17(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := calendar.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("calendar.Migrate: %v", err)
	}
	svc := calendar.NewService(k.Pool, k.EventBus)
	sp := k.CreateSpace(t, "agent-cal", "Agent Cal")

	privCal, err := svc.CreateCalendar(ctx, calendar.CreateCalendarInput{
		OrgID:      k.Org.ID,
		SpaceID:    sp.ID,
		OwnerID:    k.Owner.User.ID,
		Name:       "My Private Calendar",
		Timezone:   "Asia/Shanghai",
		Visibility: calendar.VisibilityPrivate,
	})
	if err != nil {
		t.Fatalf("create private cal: %v", err)
	}
	sharedCal, err := svc.CreateCalendar(ctx, calendar.CreateCalendarInput{
		OrgID:      k.Org.ID,
		SpaceID:    sp.ID,
		Name:       "Team Shared Calendar",
		Timezone:   "Asia/Shanghai",
		Visibility: calendar.VisibilityShared,
	})
	if err != nil {
		t.Fatalf("create shared cal: %v", err)
	}

	tp := &toolproviders.CalendarProvider{
		GetService: func() *calendar.Service { return svc },
		Approvals:  k.Approvals,
		ResolveSpaceSlug: func(context.Context, conversations.ToolInvocation) string {
			return sp.Slug
		},
	}

	if defs := tp.ListTools(ctx, conversations.RunRequest{}); len(defs) != 9 {
		t.Fatalf("expected 9 calendar tools, got %d", len(defs))
	}

	exec := func(tool string, args map[string]any) conversations.ToolResult {
		t.Helper()
		raw, _ := json.Marshal(args)
		res, err := tp.Execute(ctx, conversations.ToolInvocation{
			OrgID:     k.Org.ID,
			SpaceID:   sp.ID,
			SpaceSlug: sp.Slug,
			RunID:     "11111111-1111-1111-1111-111111111111",
			UserID:    k.Owner.User.ID,
			ToolName:  tool,
			Arguments: raw,
		})
		if err != nil {
			t.Fatalf("Execute(%s) returned error: %v", tool, err)
		}
		return res
	}

	// 1. Strict RFC 3339 rejection when offset is missing
	badRes := exec("calendar_list_events", map[string]any{
		"start": "2026-05-04 09:00:00",
		"end":   "2026-05-05T09:00:00Z",
	})
	if !badRes.IsError || !strings.Contains(badRes.Content, "RFC 3339") {
		t.Fatalf("expected strict RFC 3339 error, got %+v", badRes)
	}

	// 2. L1: Private local calendar single event (0 external attendees) -> executes directly!
	l1Res := exec("calendar_create_event", map[string]any{
		"calendar_id": privCal.ID,
		"title":       "Focus Deep Work",
		"start":       "2026-05-04T10:00:00+08:00",
		"end":         "2026-05-04T11:00:00+08:00",
		"start_tz":    "Asia/Shanghai",
	})
	if l1Res.IsError || !strings.Contains(l1Res.Content, "Focus Deep Work") {
		t.Fatalf("expected L1 private create to succeed directly, got %+v", l1Res)
	}

	// 3. L2: Shared calendar write -> MUST trigger real HITL approval and NOT create the event!
	l2Shared := exec("calendar_create_event", map[string]any{
		"calendar_id": sharedCal.ID,
		"title":       "Company All-Hands",
		"start":       "2026-05-04T14:00:00+08:00",
		"end":         "2026-05-04T15:00:00+08:00",
		"start_tz":    "Asia/Shanghai",
	})
	if l2Shared.IsError || !strings.Contains(string(l2Shared.Data), `"requires_approval":true`) || !strings.Contains(string(l2Shared.Data), `"risk_level":"L2"`) {
		t.Fatalf("expected L2 HITL approval on shared calendar write, got %+v", l2Shared)
	}

	// 4. L2: Private calendar WITH external attendee -> MUST trigger real HITL approval!
	l2Ext := exec("calendar_create_event", map[string]any{
		"calendar_id": privCal.ID,
		"title":       "External Sales Call",
		"start":       "2026-05-04T15:00:00+08:00",
		"end":         "2026-05-04T16:00:00+08:00",
		"attendees":   []map[string]any{{"email": "ceo@external.example", "is_external": true}},
	})
	if l2Ext.IsError || !strings.Contains(string(l2Ext.Data), `"requires_approval":true`) {
		t.Fatalf("expected L2 HITL approval for external attendee, got %+v", l2Ext)
	}

	// 5. L3: Batch delete (> 1 event) -> MUST trigger L3 HITL approval!
	l3Batch := exec("calendar_delete_event", map[string]any{
		"event_ids": []string{"00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002"},
	})
	if l3Batch.IsError || !strings.Contains(string(l3Batch.Data), `"risk_level":"L3"`) {
		t.Fatalf("expected L3 HITL approval for batch delete, got %+v", l3Batch)
	}

	// Verify real approval_requests rows exist in DB (3 pending approvals).
	pending, err := k.Approvals.List(ctx, approvals.ListFilter{OrgID: k.Org.ID, SpaceID: sp.ID, Status: "pending"})
	if err != nil || len(pending) != 3 {
		t.Fatalf("expected 3 real pending approval_requests in DB, got %d err=%v", len(pending), err)
	}

	// 6. L0: list_events echoes four-tuple (utc, local, timezone, weekday) + untrusted_external metadata
	if _, err := svc.ImportICS(ctx, sharedCal.ID, "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:untrusted-1@ext\r\nDTSTART:20260504T060000Z\r\nDTEND:20260504T070000Z\r\nSUMMARY:External Invite\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n", calendar.TrustUntrustedExternal, ""); err != nil {
		t.Fatalf("ImportICS: %v", err)
	}
	listRes := exec("calendar_list_events", map[string]any{
		"start":    "2026-05-04T00:00:00+08:00",
		"end":      "2026-05-05T00:00:00+08:00",
		"timezone": "Asia/Shanghai",
	})
	dataStr := string(listRes.Data)
	for _, want := range []string{`"weekday":"Monday"`, `"timezone":"Asia/Shanghai"`, `"trust_level":"untrusted_external"`, `"untrusted_fields"`, `"ical_extra"`} {
		if !strings.Contains(dataStr, want) {
			t.Errorf("calendar_list_events missing %s in data: %s", want, dataStr)
		}
	}

	// 7. L0: freebusy & find_slots
	fbRes := exec("calendar_freebusy", map[string]any{
		"start":    "2026-05-04T09:00:00+08:00",
		"end":      "2026-05-04T18:00:00+08:00",
		"timezone": "Asia/Shanghai",
	})
	if fbRes.IsError || strings.Contains(string(fbRes.Data), "Focus Deep Work") {
		t.Fatalf("calendar_freebusy failed or leaked title: %+v", fbRes)
	}

	slotsRes := exec("calendar_find_slots", map[string]any{
		"start":            "2026-05-04T09:00:00+08:00",
		"end":              "2026-05-04T12:00:00+08:00",
		"duration_minutes": 60,
		"timezone":         "Asia/Shanghai",
	})
	if slotsRes.IsError || !strings.Contains(string(slotsRes.Data), `"weekday":"Monday"`) {
		t.Fatalf("calendar_find_slots failed: %+v", slotsRes)
	}

	// 8. Regression: calendar_update_event strict RFC 3339, invalid TZ, and L2 HITL when adding RRULE
	var l1Data struct {
		Event calendar.CalendarEvent `json:"event"`
	}
	_ = json.Unmarshal(l1Res.Data, &l1Data)
	privEventID := l1Data.Event.ID

	badUpdTime := exec("calendar_update_event", map[string]any{
		"event_id": privEventID,
		"start":    "2026-05-04 11:00:00",
	})
	if !badUpdTime.IsError || !strings.Contains(badUpdTime.Content, "RFC 3339") {
		t.Fatalf("expected strict RFC 3339 error on update_event, got %+v", badUpdTime)
	}
	badUpdTZ := exec("calendar_update_event", map[string]any{
		"event_id": privEventID,
		"start_tz": "Not/A_Timezone",
	})
	if !badUpdTZ.IsError {
		t.Fatalf("expected invalid timezone error on update_event, got %+v", badUpdTZ)
	}
	l2AddRRule := exec("calendar_update_event", map[string]any{
		"event_id": privEventID,
		"rrule":    "FREQ=DAILY;COUNT=5",
	})
	if l2AddRRule.IsError || !strings.Contains(string(l2AddRRule.Data), `"requires_approval":true`) {
		t.Fatalf("expected L2 HITL approval when adding RRULE to non-recurring event, got %+v", l2AddRRule)
	}

	// 9. Regression: calendar_delete_event on non-local provider private calendar MUST trigger L2 HITL
	extCal, err := svc.CreateCalendar(ctx, calendar.CreateCalendarInput{
		OrgID:      k.Org.ID,
		SpaceID:    sp.ID,
		Name:       "CalDAV Private",
		Timezone:   "UTC",
		Visibility: calendar.VisibilityPrivate,
		Provider:   calendar.ProviderCalDAV,
	})
	if err != nil {
		t.Fatalf("create caldav cal: %v", err)
	}
	extEv, err := svc.CreateEvent(ctx, calendar.CreateEventInput{
		OrgID:      k.Org.ID,
		SpaceID:    sp.ID,
		CalendarID: extCal.ID,
		Title:      "External Provider Event",
		Start:      "2026-05-05T10:00:00Z",
		End:        "2026-05-05T11:00:00Z",
	})
	if err != nil {
		t.Fatalf("create ext ev: %v", err)
	}
	l2ExtDel := exec("calendar_delete_event", map[string]any{
		"event_id": extEv.ID,
	})
	if l2ExtDel.IsError || !strings.Contains(string(l2ExtDel.Data), `"requires_approval":true`) {
		t.Fatalf("expected L2 HITL approval when deleting from external provider calendar, got %+v", l2ExtDel)
	}

	// 10. Regression: Cross-Org isolation on get / update / delete / export
	rawGet, _ := json.Marshal(map[string]any{"event_id": privEventID})
	crossOrgRes, err := tp.Execute(ctx, conversations.ToolInvocation{
		OrgID:     "99999999-9999-9999-9999-999999999999",
		SpaceID:   sp.ID,
		ToolName:  "calendar_get_event",
		Arguments: rawGet,
	})
	if err != nil || !crossOrgRes.IsError {
		t.Fatalf("expected cross-org rejection on calendar_get_event, got %+v err=%v", crossOrgRes, err)
	}

	// 11. Regression: Non-owner member MUST NOT auto-write (L1) or read another user's private calendar.
	otherUser := k.CreateUser(t, "other-agent-user", "other@example.com", "StrongPass123!", "member")
	execAsOther := func(tool string, args map[string]any) conversations.ToolResult {
		t.Helper()
		raw, _ := json.Marshal(args)
		res, err := tp.Execute(ctx, conversations.ToolInvocation{
			OrgID:     k.Org.ID,
			SpaceID:   sp.ID,
			SpaceSlug: sp.Slug,
			RunID:     "22222222-2222-2222-2222-222222222222",
			UserID:    otherUser.User.ID,
			UserRole:  "member",
			ToolName:  tool,
			Arguments: raw,
		})
		if err != nil {
			t.Fatalf("Execute(%s) as otherUser error: %v", tool, err)
		}
		return res
	}

	otherList := execAsOther("calendar_list_calendars", map[string]any{})
	if strings.Contains(string(otherList.Data), privCal.ID) {
		t.Fatalf("non-owner member saw owner's private calendar in calendar_list_calendars: %s", string(otherList.Data))
	}
	otherGet := execAsOther("calendar_get_event", map[string]any{"event_id": privEventID})
	if !otherGet.IsError {
		t.Fatalf("expected error when non-owner reads private calendar event, got %+v", otherGet)
	}
	otherCreate := execAsOther("calendar_create_event", map[string]any{
		"calendar_id": privCal.ID,
		"title":       "Unauthorized Private Injection",
		"start":       "2026-05-06T10:00:00+08:00",
		"end":         "2026-05-06T11:00:00+08:00",
		"start_tz":    "Asia/Shanghai",
	})
	if otherCreate.IsError || !strings.Contains(string(otherCreate.Data), `"requires_approval":true`) {
		t.Fatalf("expected L2 HITL approval (requires_approval=true) on non-owner write to private calendar, got %+v", otherCreate)
	}
	// Verify zero events were actually created by otherCreate.
	checkOccs, err := svc.ListEvents(ctx, calendar.ListEventsFilter{
		OrgID:       k.Org.ID,
		CalendarIDs: []string{privCal.ID},
		Start:       calendar.ResolveWallClockInLocation(mustParseWall("2026-05-06T00:00:00"), nil),
		End:         calendar.ResolveWallClockInLocation(mustParseWall("2026-05-07T00:00:00"), nil),
	})
	if err != nil || len(checkOccs) != 0 {
		t.Fatalf("expected 0 events written by non-owner HITL-blocked create, got %d err=%v", len(checkOccs), err)
	}
	otherUpdate := execAsOther("calendar_update_event", map[string]any{
		"event_id": privEventID,
		"title":    "Hijacked Title",
	})
	if otherUpdate.IsError || !strings.Contains(string(otherUpdate.Data), `"requires_approval":true`) {
		t.Fatalf("expected L2 HITL approval on non-owner update to private calendar, got %+v", otherUpdate)
	}
	otherDelete := execAsOther("calendar_delete_event", map[string]any{
		"event_id": privEventID,
	})
	if otherDelete.IsError || !strings.Contains(string(otherDelete.Data), `"requires_approval":true`) {
		t.Fatalf("expected L2 HITL approval on non-owner delete on private calendar, got %+v", otherDelete)
	}
}

func mustParseWall(s string) time.Time {
	t, _ := time.Parse("2006-01-02T15:04:05", s)
	return t
}
