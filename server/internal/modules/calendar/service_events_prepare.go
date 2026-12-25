package calendar

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type preparedEvent struct {
	Title           string
	Description     string
	Location        string
	ConferenceURL   string
	DTStartLocal    string
	DTEndLocal      string
	StartDate       string
	EndDate         string
	DateSpanSQL     *string
	StartTZ         string
	EndTZ           string
	IsFloating      bool
	IsAllDay        bool
	StartUTC        time.Time
	EndUTC          time.Time
	RRule           string
	ExDatesSQL      []string
	RDatesSQL       []string
	HorizonUntil    *time.Time
	ICalUID         string
	Status          string
	Transparency    string
	Attendees       []Attendee
	LinkedURIs      []string
	ReminderMinutes []int
	TrustLevel      string
	ICalExtra       map[string]any
}

func prepareEventFields(in CreateEventInput, cal *Calendar) (*preparedEvent, error) {
	trust := strings.ToLower(strings.TrimSpace(in.TrustLevel))
	if trust == "" {
		trust = TrustInternal
	}
	if trust != TrustInternal && trust != TrustUntrustedExternal {
		return nil, fmt.Errorf("%w: invalid trust_level %q", ErrInvalidInput, in.TrustLevel)
	}

	title := strings.TrimSpace(in.Title)
	desc := strings.TrimSpace(in.Description)
	locStr := strings.TrimSpace(in.Location)
	if trust == TrustUntrustedExternal {
		title = SanitizeUntrustedText(title)
		desc = SanitizeUntrustedText(desc)
		locStr = SanitizeUntrustedText(locStr)
	}
	if title == "" || len([]rune(title)) > MaxTitleLength {
		return nil, fmt.Errorf("%w: title must be 1..%d characters", ErrInvalidInput, MaxTitleLength)
	}
	if len(desc) > MaxDescriptionLength {
		return nil, fmt.Errorf("%w: description exceeds %d bytes", ErrInvalidInput, MaxDescriptionLength)
	}
	if len(locStr) > MaxLocationLength {
		return nil, fmt.Errorf("%w: location exceeds %d bytes", ErrInvalidInput, MaxLocationLength)
	}

	startTZ := strings.TrimSpace(in.StartTZ)
	if startTZ == "" {
		startTZ = cal.Timezone
	}
	startLoc, resolvedStartTZ, err := ValidateTimezone(startTZ)
	if err != nil {
		return nil, err
	}
	endTZ := strings.TrimSpace(in.EndTZ)
	if endTZ == "" {
		endTZ = resolvedStartTZ
	}
	endLoc, resolvedEndTZ, err := ValidateTimezone(endTZ)
	if err != nil {
		return nil, err
	}

	var dtStartLocal, dtEndLocal, startDate, endDate string
	var dateSpanSQL *string
	var startUTC, endUTC time.Time

	if in.IsAllDay {
		sd, err := parseDateOnly(in.Start)
		if err != nil {
			return nil, fmt.Errorf("%w: all-day start must be YYYY-MM-DD: %v", ErrInvalidInput, err)
		}
		var ed time.Time
		if strings.TrimSpace(in.End) == "" {
			ed = sd.AddDate(0, 0, 1)
		} else {
			ed, err = parseDateOnly(in.End)
			if err != nil {
				return nil, fmt.Errorf("%w: all-day end must be YYYY-MM-DD: %v", ErrInvalidInput, err)
			}
			if !ed.After(sd) {
				// Gracefully normalize inclusive single-day end==start into exclusive [start, start+1d)
				if ed.Equal(sd) {
					ed = sd.AddDate(0, 0, 1)
				} else {
					return nil, fmt.Errorf("%w: end date must not be before start date", ErrInvalidInput)
				}
			}
		}
		startDate = sd.Format(DateOnlyLayout)
		endDate = ed.Format(DateOnlyLayout)
		dtStartLocal = sd.Format(LocalTimeLayout)
		dtEndLocal = ed.Format(LocalTimeLayout)
		ds := fmt.Sprintf("[%s,%s)", startDate, endDate)
		dateSpanSQL = &ds
		startUTC = time.Date(sd.Year(), sd.Month(), sd.Day(), 0, 0, 0, 0, startLoc).UTC()
		endUTC = time.Date(ed.Year(), ed.Month(), ed.Day(), 0, 0, 0, 0, startLoc).UTC()
	} else {
		stWall, stUTC, err := ParseWallOrRFC3339(in.Start, startLoc)
		if err != nil {
			return nil, fmt.Errorf("%w: start: %v", ErrInvalidInput, err)
		}
		etWall, etUTC, err := ParseWallOrRFC3339(in.End, endLoc)
		if err != nil {
			return nil, fmt.Errorf("%w: end: %v", ErrInvalidInput, err)
		}
		if !etUTC.After(stUTC) {
			return nil, fmt.Errorf("%w: end must be after start", ErrInvalidInput)
		}
		dtStartLocal = stWall.Format(LocalTimeLayout)
		dtEndLocal = etWall.Format(LocalTimeLayout)
		startUTC = stUTC
		endUTC = etUTC
	}

	rrule := strings.TrimSpace(in.RRule)
	if rrule != "" {
		if strings.HasPrefix(strings.ToUpper(rrule), "RRULE:") {
			rrule = strings.TrimSpace(rrule[len("RRULE:"):])
		}
		if _, err := ParseRRule(rrule); err != nil {
			return nil, err
		}
	}

	exDatesSQL := make([]string, 0, len(in.ExDates))
	for _, ex := range in.ExDates {
		t, ok := parseLocalWall(ex)
		if !ok {
			return nil, fmt.Errorf("%w: invalid exdate %q", ErrInvalidInput, ex)
		}
		exDatesSQL = append(exDatesSQL, t.Format("2006-01-02 15:04:05"))
	}
	rDatesSQL := make([]string, 0, len(in.RDates))
	for _, rd := range in.RDates {
		t, ok := parseLocalWall(rd)
		if !ok {
			return nil, fmt.Errorf("%w: invalid rdate %q", ErrInvalidInput, rd)
		}
		rDatesSQL = append(rDatesSQL, t.Format("2006-01-02 15:04:05"))
	}

	status := strings.ToLower(strings.TrimSpace(in.Status))
	if status == "" {
		status = StatusConfirmed
	}
	switch status {
	case StatusConfirmed, StatusTentative, StatusCancelled:
	default:
		return nil, fmt.Errorf("%w: invalid status %q", ErrInvalidInput, in.Status)
	}

	transp := strings.ToLower(strings.TrimSpace(in.Transparency))
	if transp == "" {
		transp = TransparencyOpaque
	}
	switch transp {
	case TransparencyOpaque, TransparencyTransparent:
	default:
		return nil, fmt.Errorf("%w: invalid transparency %q", ErrInvalidInput, in.Transparency)
	}

	confURL, err := ValidateConferenceURL(in.ConferenceURL)
	if err != nil {
		return nil, err
	}

	attendees := normalizeAttendees(in.Attendees)
	linkedURIs := normalizeLinkedURIs(in.LinkedURIs)
	reminders := normalizeReminders(in.ReminderMinutes)

	icalUID := sanitizeICSSingleLine(in.ICalUID)
	if icalUID == "" {
		icalUID = uuid.NewString() + "@fdbase.local"
	}
	extra := in.ICalExtra
	if extra == nil {
		extra = map[string]any{}
	}

	return &preparedEvent{
		Title:           title,
		Description:     desc,
		Location:        locStr,
		ConferenceURL:   confURL,
		DTStartLocal:    dtStartLocal,
		DTEndLocal:      dtEndLocal,
		StartDate:       startDate,
		EndDate:         endDate,
		DateSpanSQL:     dateSpanSQL,
		StartTZ:         resolvedStartTZ,
		EndTZ:           resolvedEndTZ,
		IsFloating:      in.IsFloating,
		IsAllDay:        in.IsAllDay,
		StartUTC:        startUTC,
		EndUTC:          endUTC,
		RRule:           rrule,
		ExDatesSQL:      exDatesSQL,
		RDatesSQL:       rDatesSQL,
		ICalUID:         icalUID,
		Status:          status,
		Transparency:    transp,
		Attendees:       attendees,
		LinkedURIs:      linkedURIs,
		ReminderMinutes: reminders,
		TrustLevel:      trust,
		ICalExtra:       extra,
	}, nil
}

func parseDateOnly(raw string) (time.Time, error) {
	s := strings.TrimSpace(raw)
	if len(s) >= 10 {
		if d, err := time.Parse(DateOnlyLayout, s[:10]); err == nil {
			return d, nil
		}
	}
	return time.Parse(DateOnlyLayout, s)
}

func normalizeAttendees(in []Attendee) []Attendee {
	if len(in) == 0 {
		return []Attendee{}
	}
	out := make([]Attendee, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, a := range in {
		email := strings.ToLower(sanitizeICSSingleLine(a.Email))
		if email == "" || seen[email] {
			continue
		}
		seen[email] = true
		st := strings.ToLower(strings.TrimSpace(a.Status))
		switch st {
		case "needs-action", "accepted", "declined", "tentative":
		default:
			st = "needs-action"
		}
		role := strings.ToLower(strings.TrimSpace(a.Role))
		switch role {
		case "chair", "req-participant", "opt-participant":
		default:
			role = "req-participant"
		}
		out = append(out, Attendee{
			Email:      email,
			Name:       sanitizeICSSingleLine(a.Name),
			Status:     st,
			Role:       role,
			IsExternal: a.IsExternal,
		})
	}
	return out
}

func normalizeLinkedURIs(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	out := make([]string, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, u := range in {
		u = strings.TrimSpace(u)
		if u == "" || seen[u] {
			continue
		}
		seen[u] = true
		out = append(out, u)
	}
	return out
}

func normalizeReminders(in []int) []int {
	if len(in) == 0 {
		return []int{15}
	}
	out := make([]int, 0, len(in))
	seen := make(map[int]bool, len(in))
	for _, m := range in {
		if m < 0 || m > 43200 || seen[m] {
			continue
		}
		seen[m] = true
		out = append(out, m)
	}
	sort.Ints(out)
	return out
}

func computeEventETag(uid string, seq int, title, start, end, rrule string) string {
	h := sha256.Sum256([]byte(fmt.Sprintf("%s|%d|%s|%s|%s|%s", uid, seq, title, start, end, rrule)))
	return hex.EncodeToString(h[:12])
}

// GetEvent fetches a single active event by UUID.
func (s *Service) GetEvent(ctx context.Context, eventID string) (*CalendarEvent, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(eventID)); err != nil {
		return nil, ErrNotFound
	}
	return s.getEventQuery(ctx, s.pool, eventID)
}

type queryRower interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func (s *Service) getEventTx(ctx context.Context, tx pgx.Tx, eventID string) (*CalendarEvent, error) {
	return s.getEventQuery(ctx, tx, eventID)
}

func (s *Service) getEventQuery(ctx context.Context, q queryRower, eventID string) (*CalendarEvent, error) {
	var ev CalendarEvent
	var attRaw, extraRaw []byte
	err := q.QueryRow(ctx, `
		SELECT
			e.id::text, e.org_id::text, e.space_id::text, COALESCE(sp.slug, ''),
			e.calendar_id::text, COALESCE(e.master_event_id::text, ''),
			COALESCE(to_char(e.recurrence_id, 'YYYY-MM-DD"T"HH24:MI:SS'), ''),
			e.is_cancelled, e.title, e.description, e.location, e.conference_url,
			e.is_all_day, e.is_floating, e.start_utc, e.end_utc,
			to_char(e.dtstart_local, 'YYYY-MM-DD"T"HH24:MI:SS'),
			to_char(e.dtend_local, 'YYYY-MM-DD"T"HH24:MI:SS'),
			COALESCE(to_char(lower(e.date_span), 'YYYY-MM-DD'), ''),
			COALESCE(to_char(upper(e.date_span), 'YYYY-MM-DD'), ''),
			e.start_tz, e.end_tz, e.rrule,
			COALESCE(ARRAY(SELECT to_char(x, 'YYYY-MM-DD"T"HH24:MI:SS') FROM unnest(e.exdates) AS x), '{}'),
			COALESCE(ARRAY(SELECT to_char(x, 'YYYY-MM-DD"T"HH24:MI:SS') FROM unnest(e.rdates) AS x), '{}'),
			e.recurrence_horizon_until,
			e.status, e.transparency, e.attendees, e.linked_uris, e.reminder_minutes,
			e.trust_level, e.ical_uid, e.sequence, e.etag, e.ical_extra,
			COALESCE(e.created_by::text, ''), e.created_at, e.updated_at
		FROM calendar_events e
		LEFT JOIN spaces sp ON sp.id = e.space_id
		WHERE e.id = $1::uuid AND e.deleted_at IS NULL
	`, eventID).Scan(
		&ev.ID, &ev.OrgID, &ev.SpaceID, &ev.SpaceSlug,
		&ev.CalendarID, &ev.MasterEventID, &ev.RecurrenceID,
		&ev.IsCancelled, &ev.Title, &ev.Description, &ev.Location, &ev.ConferenceURL,
		&ev.IsAllDay, &ev.IsFloating, &ev.StartUTC, &ev.EndUTC,
		&ev.DTStartLocal, &ev.DTEndLocal, &ev.StartDate, &ev.EndDate,
		&ev.StartTZ, &ev.EndTZ, &ev.RRule, &ev.ExDates, &ev.RDates, &ev.RecurrenceHorizonUntil,
		&ev.Status, &ev.Transparency, &attRaw, &ev.LinkedURIs, &ev.ReminderMinutes,
		&ev.TrustLevel, &ev.ICalUID, &ev.Sequence, &ev.ETag, &extraRaw,
		&ev.CreatedBy, &ev.CreatedAt, &ev.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	_ = json.Unmarshal(attRaw, &ev.Attendees)
	if ev.Attendees == nil {
		ev.Attendees = []Attendee{}
	}
	_ = json.Unmarshal(extraRaw, &ev.ICalExtra)
	if ev.ExDates == nil {
		ev.ExDates = []string{}
	}
	if ev.LinkedURIs == nil {
		ev.LinkedURIs = []string{}
	}
	if ev.ReminderMinutes == nil {
		ev.ReminderMinutes = []int{}
	}
	ev.URI = BuildEventURI(ev.SpaceSlug, ev.ID)
	return &ev, nil
}

// rematerializeMasterTx rebuilds event_occurrences for master (including all active overrides)
// across the rolling window [now-6m, now+18m] (or covering the event's own start..end).
func (s *Service) rematerializeMasterTx(ctx context.Context, tx pgx.Tx, master CalendarEvent) error {
	now := s.now()
	winStart := now.Add(-MaterializePastWindow)
	winEnd := now.Add(MaterializeFutureWindow)
	if master.StartUTC.Before(winStart) {
		winStart = master.StartUTC.Add(-24 * time.Hour)
	}
	if master.EndUTC.After(winEnd) && master.RRule == "" {
		winEnd = master.EndUTC.Add(24 * time.Hour)
	}

	overrides, err := s.loadOverridesTx(ctx, tx, master.ID)
	if err != nil {
		return err
	}
	occs, err := ExpandEventOccurrences(master, overrides, winStart, winEnd, MaxMaterializedOccurrences)
	if err != nil {
		return err
	}

	if _, err := tx.Exec(ctx, `DELETE FROM event_occurrences WHERE master_event_id = $1::uuid`, master.ID); err != nil {
		return err
	}

	for _, o := range occs {
		var recPtr *string
		if o.RecurrenceID != nil {
			sRec := o.RecurrenceID.Format("2006-01-02 15:04:05")
			recPtr = &sRec
		}
		var dsPtr *string
		if o.IsAllDay && o.StartDate != "" && o.EndDate != "" {
			ds := fmt.Sprintf("[%s,%s)", o.StartDate, o.EndDate)
			dsPtr = &ds
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO event_occurrences (
				org_id, space_id, calendar_id, event_id, master_event_id,
				recurrence_id, start_utc, end_utc, is_all_day, date_span, status, transparency
			) VALUES (
				$1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid,
				$6::timestamp, $7, $8, $9, $10::daterange, $11, $12
			)
		`, master.OrgID, master.SpaceID, master.CalendarID, o.EventID, master.ID,
			recPtr, o.StartUTC, o.EndUTC, o.IsAllDay, dsPtr, o.Status, o.Transparency,
		); err != nil {
			return err
		}
	}

	if master.RRule != "" {
		if _, err := tx.Exec(ctx, `
			UPDATE calendar_events SET recurrence_horizon_until = $2 WHERE id = $1::uuid
		`, master.ID, winEnd); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) loadOverridesTx(ctx context.Context, tx pgx.Tx, masterID string) (map[string]CalendarEvent, error) {
	rows, err := tx.Query(ctx, `
		SELECT id::text FROM calendar_events
		WHERE master_event_id = $1::uuid AND deleted_at IS NULL
	`, masterID)
	if err != nil {
		return nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make(map[string]CalendarEvent, len(ids))
	for _, id := range ids {
		ev, err := s.getEventTx(ctx, tx, id)
		if err != nil {
			return nil, err
		}
		if ev.RecurrenceID != "" {
			out[ev.RecurrenceID] = *ev
		}
	}
	return out, nil
}

func mergeUpdateInput(cur CalendarEvent, in UpdateEventInput) CreateEventInput {
	out := CreateEventInput{
		OrgID:           cur.OrgID,
		SpaceID:         cur.SpaceID,
		CalendarID:      cur.CalendarID,
		Title:           cur.Title,
		Description:     cur.Description,
		Location:        cur.Location,
		ConferenceURL:   cur.ConferenceURL,
		IsAllDay:        cur.IsAllDay,
		Start:           cur.DTStartLocal,
		End:             cur.DTEndLocal,
		StartTZ:         cur.StartTZ,
		EndTZ:           cur.EndTZ,
		IsFloating:      cur.IsFloating,
		RRule:           cur.RRule,
		ExDates:         cur.ExDates,
		RDates:          cur.RDates,
		Status:          cur.Status,
		Transparency:    cur.Transparency,
		Attendees:       cur.Attendees,
		LinkedURIs:      cur.LinkedURIs,
		ReminderMinutes: cur.ReminderMinutes,
		TrustLevel:      cur.TrustLevel,
		ICalUID:         cur.ICalUID,
		ICalExtra:       cur.ICalExtra,
	}
	if cur.IsAllDay && cur.StartDate != "" {
		out.Start = cur.StartDate
		out.End = cur.EndDate
	}
	if in.Title != nil {
		out.Title = *in.Title
	}
	if in.Description != nil {
		out.Description = *in.Description
	}
	if in.Location != nil {
		out.Location = *in.Location
	}
	if in.ConferenceURL != nil {
		out.ConferenceURL = *in.ConferenceURL
	}
	if in.IsAllDay != nil {
		out.IsAllDay = *in.IsAllDay
	}
	if in.Start != nil {
		out.Start = *in.Start
	}
	if in.End != nil {
		out.End = *in.End
	}
	if in.StartTZ != nil {
		out.StartTZ = *in.StartTZ
	}
	if in.EndTZ != nil {
		out.EndTZ = *in.EndTZ
	}
	if in.IsFloating != nil {
		out.IsFloating = *in.IsFloating
	}
	if in.RRule != nil {
		out.RRule = *in.RRule
	}
	if in.ExDates != nil {
		out.ExDates = *in.ExDates
	}
	if in.Status != nil {
		out.Status = *in.Status
	}
	if in.Transparency != nil {
		out.Transparency = *in.Transparency
	}
	if in.Attendees != nil {
		out.Attendees = *in.Attendees
	}
	if in.LinkedURIs != nil {
		out.LinkedURIs = *in.LinkedURIs
	}
	if in.ReminderMinutes != nil {
		out.ReminderMinutes = *in.ReminderMinutes
	}
	return out
}
