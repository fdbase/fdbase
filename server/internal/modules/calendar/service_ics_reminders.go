package calendar

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// --- ICS Import & Export ---

// ImportICS parses an RFC 5545 .ics payload and upserts events into calendarID.
func (s *Service) ImportICS(ctx context.Context, calendarID, icsContent, trustLevel, createdBy string) (*ImportICSResult, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	cal, err := s.GetCalendar(ctx, calendarID)
	if err != nil {
		return nil, err
	}
	if cal.IsReadOnly {
		return nil, fmt.Errorf("%w: calendar %q is read-only", ErrReadOnly, cal.Name)
	}
	trust := strings.ToLower(strings.TrimSpace(trustLevel))
	if trust == "" {
		trust = TrustUntrustedExternal
	}
	if trust != TrustInternal && trust != TrustUntrustedExternal {
		return nil, fmt.Errorf("%w: invalid trust_level %q", ErrInvalidInput, trustLevel)
	}

	parsed, warnings, err := ParseICS(icsContent, cal.Timezone, trust)
	if err != nil {
		return nil, err
	}
	res := &ImportICSResult{
		Events:   make([]CalendarEvent, 0, len(parsed)),
		Warnings: warnings,
	}
	if res.Warnings == nil {
		res.Warnings = []string{}
	}

	// Process masters before recurrence overrides so overrides can resolve master_event_id.
	var masters, overrides []ParsedICSEvent
	for _, ev := range parsed {
		if ev.RecurrenceID != "" {
			overrides = append(overrides, ev)
		} else {
			masters = append(masters, ev)
		}
	}

	uidToMasterID := map[string]string{}
	for _, pe := range masters {
		uid := pe.UID
		if uid == "" {
			uid = uuid.NewString() + "@fdbase.local"
		}
		var existingID string
		qErr := s.pool.QueryRow(ctx, `
			SELECT id::text FROM calendar_events
			WHERE calendar_id = $1::uuid AND ical_uid = $2 AND recurrence_id IS NULL AND deleted_at IS NULL
		`, cal.ID, uid).Scan(&existingID)

		if qErr == nil && existingID != "" {
			title, desc, loc, conf := pe.Title, pe.Description, pe.Location, pe.ConferenceURL
			allDay, floating := pe.IsAllDay, pe.IsFloating
			st, en, stz, etz, rr := pe.Start, pe.End, pe.StartTZ, pe.EndTZ, pe.RRule
			status, transp := pe.Status, pe.Transparency
			exd, atts, rems := pe.ExDates, pe.Attendees, pe.ReminderMinutes
			updated, uErr := s.UpdateEvent(ctx, existingID, UpdateEventInput{
				Scope:           ScopeSeries,
				Title:           &title,
				Description:     &desc,
				Location:        &loc,
				ConferenceURL:   &conf,
				IsAllDay:        &allDay,
				IsFloating:      &floating,
				Start:           &st,
				End:             &en,
				StartTZ:         &stz,
				EndTZ:           &etz,
				RRule:           &rr,
				ExDates:         &exd,
				Status:          &status,
				Transparency:    &transp,
				Attendees:       &atts,
				ReminderMinutes: &rems,
			})
			if uErr != nil {
				res.Skipped++
				res.Warnings = append(res.Warnings, fmt.Sprintf("update UID %s failed: %v", uid, uErr))
				continue
			}
			res.Updated++
			res.Events = append(res.Events, *updated)
			uidToMasterID[uid] = updated.ID
			continue
		}

		created, cErr := s.CreateEvent(ctx, CreateEventInput{
			OrgID:           cal.OrgID,
			SpaceID:         cal.SpaceID,
			CalendarID:      cal.ID,
			Title:           pe.Title,
			Description:     pe.Description,
			Location:        pe.Location,
			ConferenceURL:   pe.ConferenceURL,
			IsAllDay:        pe.IsAllDay,
			IsFloating:      pe.IsFloating,
			Start:           pe.Start,
			End:             pe.End,
			StartTZ:         pe.StartTZ,
			EndTZ:           pe.EndTZ,
			RRule:           pe.RRule,
			ExDates:         pe.ExDates,
			RDates:          pe.RDates,
			Status:          pe.Status,
			Transparency:    pe.Transparency,
			Attendees:       pe.Attendees,
			ReminderMinutes: pe.ReminderMinutes,
			TrustLevel:      trust,
			ICalUID:         uid,
			ICalExtra:       pe.ICalExtra,
			CreatedBy:       createdBy,
		})
		if cErr != nil {
			res.Skipped++
			res.Warnings = append(res.Warnings, fmt.Sprintf("import UID %s failed: %v", uid, cErr))
			continue
		}
		res.Imported++
		res.Events = append(res.Events, *created)
		uidToMasterID[uid] = created.ID
	}

	for _, pe := range overrides {
		masterID := uidToMasterID[pe.UID]
		if masterID == "" && pe.UID != "" {
			_ = s.pool.QueryRow(ctx, `
				SELECT id::text FROM calendar_events
				WHERE calendar_id = $1::uuid AND ical_uid = $2 AND recurrence_id IS NULL AND deleted_at IS NULL
			`, cal.ID, pe.UID).Scan(&masterID)
		}
		if masterID == "" {
			res.Skipped++
			res.Warnings = append(res.Warnings, fmt.Sprintf("skipped override for UID %s: master event not found", pe.UID))
			continue
		}
		title, desc, loc, conf := pe.Title, pe.Description, pe.Location, pe.ConferenceURL
		allDay, floating := pe.IsAllDay, pe.IsFloating
		st, en, stz, etz := pe.Start, pe.End, pe.StartTZ, pe.EndTZ
		status, transp := pe.Status, pe.Transparency
		atts, rems := pe.Attendees, pe.ReminderMinutes
		ov, oErr := s.UpdateEvent(ctx, masterID, UpdateEventInput{
			Scope:           ScopeSingle,
			RecurrenceID:    pe.RecurrenceID,
			Title:           &title,
			Description:     &desc,
			Location:        &loc,
			ConferenceURL:   &conf,
			IsAllDay:        &allDay,
			IsFloating:      &floating,
			Start:           &st,
			End:             &en,
			StartTZ:         &stz,
			EndTZ:           &etz,
			Status:          &status,
			Transparency:    &transp,
			Attendees:       &atts,
			ReminderMinutes: &rems,
		})
		if oErr != nil {
			res.Skipped++
			res.Warnings = append(res.Warnings, fmt.Sprintf("override UID %s (%s) failed: %v", pe.UID, pe.RecurrenceID, oErr))
			continue
		}
		res.Imported++
		res.Events = append(res.Events, *ov)
	}

	return res, nil
}

// ExportICS serializes a calendar's events (optionally filtered by start/end) to RFC 5545 .ics.
func (s *Service) ExportICS(ctx context.Context, calendarID string, start, end *time.Time) (string, *Calendar, error) {
	if err := s.requirePool(); err != nil {
		return "", nil, err
	}
	cal, err := s.GetCalendar(ctx, calendarID)
	if err != nil {
		return "", nil, err
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id::text FROM calendar_events
		WHERE calendar_id = $1::uuid AND deleted_at IS NULL
		  AND ($2::timestamptz IS NULL OR end_utc > $2 OR rrule <> '')
		  AND ($3::timestamptz IS NULL OR start_utc < $3)
		ORDER BY start_utc ASC, created_at ASC
		LIMIT 2000
	`, cal.ID, start, end)
	if err != nil {
		return "", nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return "", nil, err
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return "", nil, err
	}

	events := make([]CalendarEvent, 0, len(ids))
	for _, id := range ids {
		ev, err := s.GetEvent(ctx, id)
		if err == nil && ev != nil {
			events = append(events, *ev)
		}
	}
	return SerializeICSAt(*cal, events, s.now()), cal, nil
}

// --- Upcoming Reminder Scanner ---

// ScanUpcomingReminders scans upcoming non-cancelled occurrences due within their configured
// reminder_minutes, atomically deduplicates via calendar_reminder_dispatches(event_id, recurrence_id, lead_minutes),
// and emits `fdb.calendar.event.upcoming` CloudEvents. Returns the count of newly dispatched reminders.
func (s *Service) ScanUpcomingReminders(ctx context.Context, now time.Time, limit int) (int, error) {
	if err := s.requirePool(); err != nil {
		return 0, err
	}
	if now.IsZero() {
		now = s.now()
	}
	now = now.UTC()
	if limit <= 0 || limit > 200 {
		limit = 50
	}

	rows, err := s.pool.Query(ctx, `
		SELECT
			o.org_id::text, o.space_id::text, COALESCE(sp.slug, ''),
			o.calendar_id::text, o.event_id::text,
			COALESCE(to_char(o.recurrence_id, 'YYYY-MM-DD"T"HH24:MI:SS'), ''),
			o.start_utc, o.end_utc,
			e.title, e.location, e.conference_url, e.start_tz, e.linked_uris, e.reminder_minutes, e.trust_level
		FROM event_occurrences o
		JOIN calendar_events e ON e.id = o.event_id AND e.deleted_at IS NULL
		LEFT JOIN spaces sp ON sp.id = o.space_id
		WHERE o.status <> 'cancelled'
		  AND o.start_utc >= $1
		  AND o.start_utc <= $2
		  AND array_length(e.reminder_minutes, 1) > 0
		ORDER BY o.start_utc ASC
		LIMIT $3
	`, now.Add(-time.Minute), now.Add(31*24*time.Hour), limit)
	if err != nil {
		return 0, err
	}
	type remCandidate struct {
		orgID, spaceID, spaceSlug, calID, eventID, recID string
		startUTC, endUTC                                 time.Time
		title, location, confURL, startTZ, trustLevel    string
		linkedURIs                                       []string
		leads                                            []int
	}
	var cands []remCandidate
	for rows.Next() {
		var c remCandidate
		if err := rows.Scan(
			&c.orgID, &c.spaceID, &c.spaceSlug,
			&c.calID, &c.eventID, &c.recID,
			&c.startUTC, &c.endUTC,
			&c.title, &c.location, &c.confURL, &c.startTZ, &c.linkedURIs, &c.leads, &c.trustLevel,
		); err != nil {
			rows.Close()
			return 0, err
		}
		cands = append(cands, c)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	dispatched := 0
	for _, c := range cands {
		for _, lead := range c.leads {
			triggerAt := c.startUTC.Add(-time.Duration(lead) * time.Minute)
			if now.Before(triggerAt) {
				continue
			}
			var recPtr *string
			if c.recID != "" {
				if t, ok := parseLocalWall(c.recID); ok {
					sRec := t.Format("2006-01-02 15:04:05")
					recPtr = &sRec
				}
			}
			var insertedID string
			err := s.pool.QueryRow(ctx, `
				INSERT INTO calendar_reminder_dispatches (
					org_id, event_id, recurrence_id, lead_minutes, occurrence_start_utc
				) VALUES ($1::uuid, $2::uuid, $3::timestamp, $4, $5)
				ON CONFLICT (event_id, recurrence_id, lead_minutes) DO NOTHING
				RETURNING id::text
			`, c.orgID, c.eventID, recPtr, lead, c.startUTC).Scan(&insertedID)
			if errors.Is(err, pgx.ErrNoRows) {
				continue // Already dispatched idempotently
			}
			if err != nil {
				return dispatched, err
			}
			dispatched++
			uri := BuildEventURI(c.spaceSlug, c.eventID)
			s.emitEvent(ctx, EventUpcoming, c.orgID, c.spaceID, uri, map[string]any{
				"event_id":       c.eventID,
				"calendar_id":    c.calID,
				"recurrence_id":  c.recID,
				"lead_minutes":   lead,
				"title":          c.title,
				"location":       c.location,
				"conference_url": c.confURL,
				"start":          BuildTimeFourTuple(c.startUTC, c.startTZ),
				"end":            BuildTimeFourTuple(c.endUTC, c.startTZ),
				"linked_uris":    c.linkedURIs,
				"trust_level":    c.trustLevel,
			})
		}
	}
	return dispatched, nil
}

// --- Search & Domain Events ---

// SearchEventsCompact performs FTS + ILIKE search across active events in authorized spaces.
// Private calendars are excluded unless viewerUserID matches the owner or viewerIsAdmin is true.
func (s *Service) SearchEventsCompact(ctx context.Context, spaceIDs []string, query string, limit int, opts ...SearchVisibilityOption) ([]CompactEventHit, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	q := strings.TrimSpace(query)
	if len(spaceIDs) == 0 || q == "" {
		return []CompactEventHit{}, nil
	}
	if limit <= 0 || limit > 50 {
		limit = 12
	}
	var visCfg searchVisConfig
	for _, opt := range opts {
		if opt != nil {
			opt(&visCfg)
		}
	}
	enforcePrivate := visCfg.filterPrivate && !visCfg.isAdmin
	var viewerPtr *string
	if enforcePrivate {
		if _, uErr := uuid.Parse(strings.TrimSpace(visCfg.viewerUserID)); uErr == nil {
			v := strings.TrimSpace(visCfg.viewerUserID)
			viewerPtr = &v
		}
	}
	likePattern := "%" + q + "%"
	rows, err := s.pool.Query(ctx, `
		SELECT
			e.id::text, e.calendar_id::text, e.space_id::text, COALESCE(sp.slug, ''),
			e.title, e.description, e.location, e.start_utc, e.end_utc, e.start_tz,
			e.trust_level, e.updated_at
		FROM calendar_events e
		JOIN calendars c ON c.id = e.calendar_id AND c.deleted_at IS NULL
		LEFT JOIN spaces sp ON sp.id = e.space_id
		WHERE e.space_id = ANY($1::uuid[])
		  AND e.deleted_at IS NULL
		  AND e.status <> 'cancelled'
		  AND (NOT $5::boolean OR c.visibility <> 'private' OR c.owner_id IS NULL OR ($6::uuid IS NOT NULL AND c.owner_id = $6::uuid))
		  AND (
			to_tsvector('simple', coalesce(e.title,'') || ' ' || coalesce(e.description,'') || ' ' || coalesce(e.location,'')) @@ plainto_tsquery('simple', $2)
			OR e.title ILIKE $3
			OR e.description ILIKE $3
			OR e.location ILIKE $3
		  )
		ORDER BY e.start_utc DESC
		LIMIT $4
	`, spaceIDs, q, likePattern, limit, enforcePrivate, viewerPtr)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var hits []CompactEventHit
	for rows.Next() {
		var h CompactEventHit
		var desc string
		if err := rows.Scan(
			&h.ID, &h.CalendarID, &h.SpaceID, &h.SpaceSlug,
			&h.Title, &desc, &h.Location, &h.StartUTC, &h.EndUTC, &h.StartTZ,
			&h.TrustLevel, &h.UpdatedAt,
		); err != nil {
			return nil, err
		}
		snip := strings.TrimSpace(desc)
		if snip == "" && h.Location != "" {
			snip = h.Location
		}
		h.Snippet = snip
		hits = append(hits, h)
	}
	return hits, rows.Err()
}

// HandleDomainEvent reacts to subscribed CloudEvents (e.g., space.deleted).
func (s *Service) HandleDomainEvent(ctx context.Context, evt *extsdk.DomainEvent) error {
	if s == nil || evt == nil {
		return nil
	}
	if evt.Type == extsdk.EventSpaceDeleted && strings.TrimSpace(evt.SpaceID) != "" {
		return s.DeleteSpaceCalendars(ctx, evt.SpaceID, evt.OrgID)
	}
	return nil
}

func (s *Service) emitEvent(ctx context.Context, eventType, orgID, spaceID, subjectURI string, data map[string]any) {
	if s == nil || s.bus == nil {
		return
	}
	raw, _ := json.Marshal(data)
	_ = s.bus.Publish(ctx, drivers.Event{
		SpecVersion: "1.0",
		ID:          uuid.NewString(),
		Type:        eventType,
		Source:      "fdbase/" + ModuleSlug,
		Time:        s.now(),
		OrgID:       orgID,
		SpaceID:     spaceID,
		SubjectURI:  subjectURI,
		Data:        raw,
	})
}

type searchVisConfig struct {
	filterPrivate bool
	viewerUserID  string
	isAdmin       bool
}

// SearchVisibilityOption configures private-calendar filtering on SearchEventsCompact.
type SearchVisibilityOption func(*searchVisConfig)

// WithSearchViewer enforces owner-only visibility for private calendars during search.
func WithSearchViewer(userID string, isAdmin bool) SearchVisibilityOption {
	return func(c *searchVisConfig) {
		c.filterPrivate = true
		c.viewerUserID = userID
		c.isAdmin = isAdmin
	}
}

func nullableUUIDSlice(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	out := make([]string, 0, len(in))
	for _, s := range in {
		if _, err := uuid.Parse(strings.TrimSpace(s)); err == nil {
			out = append(out, strings.TrimSpace(s))
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}
