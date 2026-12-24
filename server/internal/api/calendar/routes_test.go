package calendar_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	apical "github.com/realchendahuang/fdbase/server/internal/api/calendar"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	modcal "github.com/realchendahuang/fdbase/server/internal/modules/calendar"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

func setupCalendarAPITest(t *testing.T, withAuth bool) (*testkernel.TestKernel, *chi.Mux, *modcal.Service) {
	t.Helper()
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := modcal.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("calendar.Migrate: %v", err)
	}
	svc := modcal.NewService(k.Pool, k.EventBus)
	r := chi.NewRouter()
	api := humachi.New(r, huma.DefaultConfig("FDBase Calendar Test", "1.0.0"))
	var authSvc *auth.Service
	if withAuth {
		authSvc = k.Auth
	}
	h := &apical.Handler{
		Auth:     authSvc,
		Store:    k.Store,
		Calendar: svc,
	}
	h.RegisterHuma(api)
	h.RegisterRaw(r, func(method, pattern string, fn http.HandlerFunc) {
		r.MethodFunc(method, pattern, fn)
	})
	return k, r, svc
}

func doJSONReq(t *testing.T, router http.Handler, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode json: %v", err)
		}
	}
	req := httptest.NewRequest(method, path, &buf)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

func TestCalendarAPI_FullLifecycleAndICSExport(t *testing.T) {
	k, router, _ := setupCalendarAPITest(t, false)

	sp := k.CreateSpace(t, "team-cal", "Team Calendar")

	// Reject raw #hex color token
	badRec := doJSONReq(t, router, http.MethodPost, "/api/v1/calendar/calendars", map[string]any{
		"space_slug":  sp.Slug,
		"name":        "Bad Color",
		"color_token": "#ff0000",
	})
	if badRec.Code != http.StatusBadRequest && badRec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("expected 400/422 for raw hex color, got %d: %s", badRec.Code, badRec.Body.String())
	}

	// Create calendar
	createCalRec := doJSONReq(t, router, http.MethodPost, "/api/v1/calendar/calendars", map[string]any{
		"space_slug":  sp.Slug,
		"name":        "Product Roadmap",
		"color_token": "success",
		"timezone":    "Asia/Shanghai",
		"visibility":  "shared",
	})
	if createCalRec.Code != http.StatusCreated {
		t.Fatalf("POST /calendars = %d, want 201: %s", createCalRec.Code, createCalRec.Body.String())
	}
	var cal modcal.Calendar
	if err := json.Unmarshal(createCalRec.Body.Bytes(), &cal); err != nil {
		t.Fatalf("decode calendar: %v", err)
	}

	// List calendars
	listCalRec := doJSONReq(t, router, http.MethodGet, "/api/v1/calendar/calendars?space_slug="+sp.Slug, nil)
	if listCalRec.Code != http.StatusOK || !strings.Contains(listCalRec.Body.String(), cal.ID) {
		t.Fatalf("GET /calendars = %d: %s", listCalRec.Code, listCalRec.Body.String())
	}

	// Create event
	createEvRec := doJSONReq(t, router, http.MethodPost, "/api/v1/calendar/events", map[string]any{
		"calendar_id": cal.ID,
		"title":       "Sprint Planning",
		"start":       "2026-05-04T09:00:00+08:00",
		"end":         "2026-05-04T10:30:00+08:00",
		"start_tz":    "Asia/Shanghai",
		"rrule":       "FREQ=WEEKLY;BYDAY=MO;COUNT=2",
	})
	if createEvRec.Code != http.StatusCreated {
		t.Fatalf("POST /events = %d, want 201: %s", createEvRec.Code, createEvRec.Body.String())
	}
	var ev modcal.CalendarEvent
	if err := json.Unmarshal(createEvRec.Body.Bytes(), &ev); err != nil {
		t.Fatalf("decode event: %v", err)
	}

	// List events in window
	listEvRec := doJSONReq(t, router, http.MethodGet, "/api/v1/calendar/events?start=2026-05-01T00:00:00Z&end=2026-05-20T00:00:00Z&timezone=Asia/Shanghai", nil)
	if listEvRec.Code != http.StatusOK {
		t.Fatalf("GET /events = %d: %s", listEvRec.Code, listEvRec.Body.String())
	}
	var listResp struct {
		Items []modcal.EventOccurrence `json:"items"`
	}
	if err := json.Unmarshal(listEvRec.Body.Bytes(), &listResp); err != nil || len(listResp.Items) != 2 {
		t.Fatalf("expected 2 occurrences, got %d err=%v body=%s", len(listResp.Items), err, listEvRec.Body.String())
	}

	// FreeBusy (must NOT leak title)
	fbRec := doJSONReq(t, router, http.MethodPost, "/api/v1/calendar/freebusy", map[string]any{
		"calendar_ids": []string{cal.ID},
		"start":        "2026-05-04T00:00:00+08:00",
		"end":          "2026-05-05T00:00:00+08:00",
		"timezone":     "Asia/Shanghai",
	})
	if fbRec.Code != http.StatusOK || strings.Contains(fbRec.Body.String(), "Sprint Planning") {
		t.Fatalf("POST /freebusy unexpected response (%d): %s", fbRec.Code, fbRec.Body.String())
	}

	// FindSlots
	slotsRec := doJSONReq(t, router, http.MethodPost, "/api/v1/calendar/find-slots", map[string]any{
		"calendar_ids":     []string{cal.ID},
		"start":            "2026-05-04T09:00:00+08:00",
		"end":              "2026-05-04T12:00:00+08:00",
		"duration_minutes": 60,
		"timezone":         "Asia/Shanghai",
	})
	if slotsRec.Code != http.StatusOK {
		t.Fatalf("POST /find-slots = %d: %s", slotsRec.Code, slotsRec.Body.String())
	}
	var slotsResp modcal.FindSlotsResult
	if err := json.Unmarshal(slotsRec.Body.Bytes(), &slotsResp); err != nil || len(slotsResp.Slots) != 1 {
		t.Fatalf("expected 1 free 60m slot (10:30-11:30), got %+v err=%v", slotsResp, err)
	}

	// Import ICS + Export ICS
	impRec := doJSONReq(t, router, http.MethodPost, "/api/v1/calendar/calendars/"+cal.ID+"/import-ics", map[string]any{
		"ics_content": "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:api-ics-1@test\r\nDTSTART:20260506T060000Z\r\nDTEND:20260506T070000Z\r\nSUMMARY:Imported Demo\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
	})
	if impRec.Code != http.StatusOK {
		t.Fatalf("POST /import-ics = %d: %s", impRec.Code, impRec.Body.String())
	}

	expRec := doJSONReq(t, router, http.MethodGet, "/api/v1/calendar/calendars/"+cal.ID+"/export.ics", nil)
	if expRec.Code != http.StatusOK || !strings.HasPrefix(expRec.Header().Get("Content-Type"), "text/calendar") || !strings.Contains(expRec.Body.String(), "UID:api-ics-1@test") {
		t.Fatalf("GET /export.ics failed: code=%d ct=%q body=%s", expRec.Code, expRec.Header().Get("Content-Type"), expRec.Body.String())
	}

	// Patch event & Delete event
	patchRec := doJSONReq(t, router, http.MethodPatch, "/api/v1/calendar/events/"+ev.ID, map[string]any{
		"scope": "series",
		"title": "Sprint Planning v2",
	})
	if patchRec.Code != http.StatusOK || !strings.Contains(patchRec.Body.String(), "Sprint Planning v2") {
		t.Fatalf("PATCH /events/{id} = %d: %s", patchRec.Code, patchRec.Body.String())
	}

	delRec := doJSONReq(t, router, http.MethodDelete, "/api/v1/calendar/events/"+ev.ID+"?scope=series", nil)
	if delRec.Code != http.StatusOK {
		t.Fatalf("DELETE /events/{id} = %d: %s", delRec.Code, delRec.Body.String())
	}
}

func TestCalendarAPI_EnforcesAuthWhenEnabled(t *testing.T) {
	_, router, _ := setupCalendarAPITest(t, true)
	rec := doJSONReq(t, router, http.MethodGet, "/api/v1/calendar/calendars", nil)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 when auth is enabled without session, got %d: %s", rec.Code, rec.Body.String())
	}
}

func TestCalendarAPI_ZeroAccessibleSpacesCannotBypassACLWithCalendarIDs(t *testing.T) {
	k, router, svc := setupCalendarAPITest(t, true)
	ctx := context.Background()

	// Create a private team space and a calendar + secret event inside it.
	sp := k.CreateSpace(t, "secret-exec", "Executive Space")
	cal, err := svc.CreateCalendar(ctx, modcal.CreateCalendarInput{
		OrgID:      k.Org.ID,
		SpaceID:    sp.ID,
		Name:       "Board Calendar",
		Timezone:   "UTC",
		Visibility: modcal.VisibilityShared,
	})
	if err != nil {
		t.Fatalf("CreateCalendar: %v", err)
	}
	if _, err := svc.CreateEvent(ctx, modcal.CreateEventInput{
		OrgID:      k.Org.ID,
		SpaceID:    sp.ID,
		CalendarID: cal.ID,
		Title:      "Confidential M&A Sync",
		Start:      "2026-06-01T10:00:00Z",
		End:        "2026-06-01T11:00:00Z",
	}); err != nil {
		t.Fatalf("CreateEvent: %v", err)
	}

	// Create an authenticated member with ZERO space grants.
	outsider := k.CreateUser(t, "outsider", "outsider@example.com", "StrongPass123!", auth.RoleMember)
	principal := auth.Principal{Org: k.Org, User: outsider.User, AuthMethod: auth.AuthMethodCookie}

	req := httptest.NewRequest(http.MethodGet, "/api/v1/calendar/events?start=2026-06-01T00:00:00Z&end=2026-06-02T00:00:00Z&calendar_ids="+cal.ID, nil)
	req = req.WithContext(auth.WithPrincipal(req.Context(), principal))
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK && rec.Code != http.StatusForbidden {
		t.Fatalf("expected 200 (empty) or 403, got %d: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "Confidential M&A Sync") {
		t.Fatalf("ACL BYPASS: outsider leaked unauthorized calendar event: %s", rec.Body.String())
	}
}

func TestCalendarAPI_PrivateCalendarOwnerOnlyIsolation(t *testing.T) {
	k, router, svc := setupCalendarAPITest(t, true)
	ctx := context.Background()

	sp := k.CreateSpace(t, "shared-team", "Shared Team")
	alice := k.CreateUser(t, "alice", "alice@example.com", "StrongPass123!", auth.RoleMember)
	bob := k.CreateUser(t, "bob", "bob@example.com", "StrongPass123!", auth.RoleMember)
	k.GrantSpaceAccess(t, sp.Slug, alice.User.ID, auth.PermWrite)
	k.GrantSpaceAccess(t, sp.Slug, bob.User.ID, auth.PermWrite)

	aliceCal, err := svc.CreateCalendar(ctx, modcal.CreateCalendarInput{
		OrgID:      k.Org.ID,
		SpaceID:    sp.ID,
		OwnerID:    alice.User.ID,
		Name:       "Alice Private Diary",
		Timezone:   "UTC",
		Visibility: modcal.VisibilityPrivate,
	})
	if err != nil {
		t.Fatalf("CreateCalendar: %v", err)
	}
	aliceEv, err := svc.CreateEvent(ctx, modcal.CreateEventInput{
		OrgID:      k.Org.ID,
		SpaceID:    sp.ID,
		CalendarID: aliceCal.ID,
		Title:      "Alice Doctor Appointment",
		Start:      "2026-06-02T09:00:00Z",
		End:        "2026-06-02T10:00:00Z",
		CreatedBy:  alice.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateEvent: %v", err)
	}

	doAs := func(actor testkernel.TestActor, method, path string, body any) *httptest.ResponseRecorder {
		t.Helper()
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, path, &buf)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		principal := auth.Principal{Org: k.Org, User: actor.User, AuthMethod: auth.AuthMethodCookie}
		req = req.WithContext(auth.WithPrincipal(req.Context(), principal))
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	// Bob (same space, PermWrite) must NOT see Alice's private calendar or events in listings.
	bobCals := doAs(bob, http.MethodGet, "/api/v1/calendar/calendars?space_slug="+sp.Slug, nil)
	if bobCals.Code != http.StatusOK || strings.Contains(bobCals.Body.String(), aliceCal.ID) {
		t.Fatalf("PRIVACY LEAK: Bob saw Alice's private calendar in GET /calendars: code=%d body=%s", bobCals.Code, bobCals.Body.String())
	}
	bobEvs := doAs(bob, http.MethodGet, "/api/v1/calendar/events?start=2026-06-01T00:00:00Z&end=2026-06-05T00:00:00Z&space_slug="+sp.Slug, nil)
	if bobEvs.Code != http.StatusOK || strings.Contains(bobEvs.Body.String(), "Alice Doctor Appointment") {
		t.Fatalf("PRIVACY LEAK: Bob saw Alice's private event in GET /events: code=%d body=%s", bobEvs.Code, bobEvs.Body.String())
	}

	// Bob gets 403 FORBIDDEN on direct calendar/event/freebusy/find-slots/import/export endpoints targeting Alice's private calendar.
	forbiddenCalls := []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, "/api/v1/calendar/calendars/" + aliceCal.ID, nil},
		{http.MethodPatch, "/api/v1/calendar/calendars/" + aliceCal.ID, map[string]any{"name": "Hijacked"}},
		{http.MethodDelete, "/api/v1/calendar/calendars/" + aliceCal.ID, nil},
		{http.MethodGet, "/api/v1/calendar/events/" + aliceEv.ID, nil},
		{http.MethodPatch, "/api/v1/calendar/events/" + aliceEv.ID, map[string]any{"title": "Hijacked"}},
		{http.MethodDelete, "/api/v1/calendar/events/" + aliceEv.ID, nil},
		{http.MethodPost, "/api/v1/calendar/freebusy", map[string]any{"calendar_ids": []string{aliceCal.ID}, "start": "2026-06-02T00:00:00Z", "end": "2026-06-03T00:00:00Z"}},
		{http.MethodPost, "/api/v1/calendar/find-slots", map[string]any{"calendar_ids": []string{aliceCal.ID}, "start": "2026-06-02T00:00:00Z", "end": "2026-06-03T00:00:00Z", "duration_minutes": 30}},
		{http.MethodPost, "/api/v1/calendar/calendars/" + aliceCal.ID + "/import-ics", map[string]any{"ics_content": "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n"}},
		{http.MethodGet, "/api/v1/calendar/calendars/" + aliceCal.ID + "/export.ics", nil},
	}
	for _, tc := range forbiddenCalls {
		rec := doAs(bob, tc.method, tc.path, tc.body)
		if rec.Code != http.StatusForbidden {
			t.Errorf("%s %s as Bob = %d, want 403 FORBIDDEN (body=%s)", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// Alice (owner) CAN read her own private calendar and event.
	aliceGet := doAs(alice, http.MethodGet, "/api/v1/calendar/events/"+aliceEv.ID, nil)
	if aliceGet.Code != http.StatusOK || !strings.Contains(aliceGet.Body.String(), "Alice Doctor Appointment") {
		t.Fatalf("expected Alice to access her own private event, got %d: %s", aliceGet.Code, aliceGet.Body.String())
	}
}
