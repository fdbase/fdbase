package calendar

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
)

// ListEvents returns expanded EventOccurrences overlapping [filter.Start, filter.End) (max 366 days).
// Automatically falls back to on-demand Go RRULE expansion for any recurring series whose
// recurrence_horizon_until does not cover filter.End.
func (s *Service) ListEvents(ctx context.Context, filter ListEventsFilter) ([]EventOccurrence, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if !filter.End.After(filter.Start) {
		return nil, fmt.Errorf("%w: end must be after start", ErrInvalidInput)
	}
	if filter.End.Sub(filter.Start) > MaxWindowDays*24*time.Hour {
		return nil, fmt.Errorf("%w: query window exceeds maximum %d days", ErrInvalidInput, MaxWindowDays)
	}
	if (filter.SpaceIDs != nil && len(filter.SpaceIDs) == 0) || (len(filter.SpaceIDs) == 0 && len(filter.CalendarIDs) == 0) {
		return []EventOccurrence{}, nil
	}
	displayLoc, _ := LoadLocationSafe(filter.Timezone)

	queryText := strings.TrimSpace(filter.Query)
	likePattern := ""
	if queryText != "" {
		likePattern = "%" + escapeCalendarLike(queryText) + "%"
	}

	var viewerPtr *string
	if filter.FilterPrivate && !filter.ViewerIsAdmin {
		if _, uErr := uuid.Parse(strings.TrimSpace(filter.ViewerUserID)); uErr == nil {
			v := strings.TrimSpace(filter.ViewerUserID)
			viewerPtr = &v
		}
	}
	enforcePrivate := filter.FilterPrivate && !filter.ViewerIsAdmin

	queryOccurrences := func(useFTS bool) ([]EventOccurrence, map[string]bool, error) {
		var searchClause string
		var searchArg string
		if queryText == "" {
			searchClause = "TRUE"
			searchArg = ""
		} else if useFTS {
			searchClause = `to_tsvector('simple', coalesce(e.title, '') || ' ' || coalesce(e.description, '') || ' ' || coalesce(e.location, '')) @@ websearch_to_tsquery('simple', $7)`
			searchArg = queryText
		} else {
			searchClause = `(e.title ILIKE $7 ESCAPE '\' OR e.description ILIKE $7 ESCAPE '\' OR e.location ILIKE $7 ESCAPE '\')`
			searchArg = likePattern
		}

		q := fmt.Sprintf(`
		SELECT
			o.id::text, o.event_id::text, o.master_event_id::text,
			o.calendar_id::text, c.name, c.color_token,
			o.space_id::text, COALESCE(sp.slug, ''),
			e.title, e.description, e.location, e.conference_url,
			o.is_all_day, (m.rrule <> '' OR e.master_event_id IS NOT NULL),
			COALESCE(to_char(o.recurrence_id, 'YYYY-MM-DD"T"HH24:MI:SS'), ''),
			o.start_utc, o.end_utc,
			COALESCE(to_char(lower(o.date_span), 'YYYY-MM-DD'), ''),
			COALESCE(to_char(upper(o.date_span), 'YYYY-MM-DD'), ''),
			e.start_tz, e.end_tz, o.status, o.transparency, m.rrule,
			e.attendees, e.linked_uris, e.reminder_minutes, e.trust_level
		FROM event_occurrences o
		JOIN calendar_events e ON e.id = o.event_id AND e.deleted_at IS NULL
		JOIN calendar_events m ON m.id = o.master_event_id AND m.deleted_at IS NULL
		JOIN calendars c ON c.id = o.calendar_id AND c.deleted_at IS NULL
		LEFT JOIN spaces sp ON sp.id = o.space_id
		WHERE o.org_id = $1::uuid
		  AND o.start_utc < $2
		  AND o.end_utc > $3
		  AND ($4::uuid[] IS NULL OR o.space_id = ANY($4::uuid[]))
		  AND ($5::uuid[] IS NULL OR o.calendar_id = ANY($5::uuid[]))
		  AND ($6::boolean OR o.status <> 'cancelled')
		  AND (%s OR $7 = '')
		  AND (NOT $8::boolean OR c.visibility <> 'private' OR c.owner_id IS NULL OR ($9::uuid IS NOT NULL AND c.owner_id = $9::uuid))
		ORDER BY o.start_utc ASC, o.id ASC
		LIMIT 2000
	`, searchClause)

		rows, err := s.pool.Query(ctx, q,
			filter.OrgID, filter.End.UTC(), filter.Start.UTC(),
			nullableUUIDSlice(filter.SpaceIDs), nullableUUIDSlice(filter.CalendarIDs),
			filter.IncludeCancelled, searchArg,
			enforcePrivate, viewerPtr,
		)
		if err != nil {
			return nil, nil, err
		}
		defer rows.Close()

		items := make([]EventOccurrence, 0)
		seen := make(map[string]bool)

		for rows.Next() {
			var occ EventOccurrence
			var attRaw []byte
			if err := rows.Scan(
				&occ.OccurrenceID, &occ.EventID, &occ.MasterEventID,
				&occ.CalendarID, &occ.CalendarName, &occ.ColorToken,
				&occ.SpaceID, &occ.SpaceSlug,
				&occ.Title, &occ.Description, &occ.Location, &occ.ConferenceURL,
				&occ.IsAllDay, &occ.IsRecurring, &occ.RecurrenceID,
				&occ.StartUTC, &occ.EndUTC, &occ.StartDate, &occ.EndDate,
				&occ.StartTZ, &occ.EndTZ, &occ.Status, &occ.Transparency, &occ.RRule,
				&attRaw, &occ.LinkedURIs, &occ.ReminderMinutes, &occ.TrustLevel,
			); err != nil {
				return nil, nil, err
			}
			_ = json.Unmarshal(attRaw, &occ.Attendees)
			if occ.Attendees == nil {
				occ.Attendees = []Attendee{}
			}
			if occ.LinkedURIs == nil {
				occ.LinkedURIs = []string{}
			}
			if occ.ReminderMinutes == nil {
				occ.ReminderMinutes = []int{}
			}
			evLoc, _ := LoadLocationSafe(occ.StartTZ)
			if filter.Timezone != "" {
				evLoc = displayLoc
			}
			occ.StartLocal = occ.StartUTC.In(evLoc).Format(time.RFC3339)
			occ.EndLocal = occ.EndUTC.In(evLoc).Format(time.RFC3339)
			occ.URI = BuildEventURI(occ.SpaceSlug, occ.EventID)
			if occ.MasterEventID == occ.EventID && !occ.IsRecurring {
				occ.MasterEventID = ""
			}

			dedupeKey := occ.EventID + "|" + occ.RecurrenceID + "|" + occ.StartUTC.UTC().Format(time.RFC3339)
			seen[dedupeKey] = true
			items = append(items, occ)
		}
		if err := rows.Err(); err != nil {
			return nil, nil, err
		}
		return items, seen, nil
	}

	out, seenKey, err := queryOccurrences(queryText != "")
	if err != nil {
		return nil, err
	}
	// Fallback to escaped ILIKE substring match if GIN FTS returns 0 hits (e.g. partial token / CJK substring).
	if queryText != "" && len(out) == 0 {
		out, seenKey, err = queryOccurrences(false)
		if err != nil {
			return nil, err
		}
	}

	// On-demand fallback for recurring masters whose materialized horizon does not cover filter.End.
	if err := s.appendBeyondHorizonOccurrences(ctx, filter, displayLoc, queryText, likePattern, seenKey, &out); err != nil {
		return nil, err
	}

	sort.Slice(out, func(i, j int) bool {
		if !out[i].StartUTC.Equal(out[j].StartUTC) {
			return out[i].StartUTC.Before(out[j].StartUTC)
		}
		return out[i].OccurrenceID < out[j].OccurrenceID
	})
	return out, nil
}

func escapeCalendarLike(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}

func (s *Service) getEventsBatch(ctx context.Context, whereSQL string, ids []string) ([]CalendarEvent, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	q := `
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
		WHERE ` + whereSQL + ` AND e.deleted_at IS NULL
	`
	rows, err := s.pool.Query(ctx, q, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]CalendarEvent, 0, len(ids))
	for rows.Next() {
		var ev CalendarEvent
		var attRaw, extraRaw []byte
		if err := rows.Scan(
			&ev.ID, &ev.OrgID, &ev.SpaceID, &ev.SpaceSlug,
			&ev.CalendarID, &ev.MasterEventID, &ev.RecurrenceID,
			&ev.IsCancelled, &ev.Title, &ev.Description, &ev.Location, &ev.ConferenceURL,
			&ev.IsAllDay, &ev.IsFloating, &ev.StartUTC, &ev.EndUTC,
			&ev.DTStartLocal, &ev.DTEndLocal, &ev.StartDate, &ev.EndDate,
			&ev.StartTZ, &ev.EndTZ, &ev.RRule, &ev.ExDates, &ev.RDates, &ev.RecurrenceHorizonUntil,
			&ev.Status, &ev.Transparency, &attRaw, &ev.LinkedURIs, &ev.ReminderMinutes,
			&ev.TrustLevel, &ev.ICalUID, &ev.Sequence, &ev.ETag, &extraRaw,
			&ev.CreatedBy, &ev.CreatedAt, &ev.UpdatedAt,
		); err != nil {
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
		out = append(out, ev)
	}
	return out, rows.Err()
}

func (s *Service) appendBeyondHorizonOccurrences(
	ctx context.Context,
	filter ListEventsFilter,
	displayLoc *time.Location,
	queryText string,
	likePattern string,
	seenKey map[string]bool,
	out *[]EventOccurrence,
) error {
	var viewerPtr *string
	if filter.FilterPrivate && !filter.ViewerIsAdmin {
		if _, uErr := uuid.Parse(strings.TrimSpace(filter.ViewerUserID)); uErr == nil {
			v := strings.TrimSpace(filter.ViewerUserID)
			viewerPtr = &v
		}
	}
	enforcePrivate := filter.FilterPrivate && !filter.ViewerIsAdmin

	type candidateMaster struct {
		id, calName, color string
	}
	fetchMasters := func(useFTS bool) ([]candidateMaster, error) {
		var searchClause, searchArg string
		if queryText == "" {
			searchClause = "TRUE"
		} else if useFTS {
			searchClause = `to_tsvector('simple', coalesce(e.title, '') || ' ' || coalesce(e.description, '') || ' ' || coalesce(e.location, '')) @@ websearch_to_tsquery('simple', $5)`
			searchArg = queryText
		} else {
			searchClause = `(e.title ILIKE $5 ESCAPE '\' OR e.description ILIKE $5 ESCAPE '\' OR e.location ILIKE $5 ESCAPE '\')`
			searchArg = likePattern
		}
		q := fmt.Sprintf(`
			SELECT e.id::text, c.name, c.color_token
			FROM calendar_events e
			JOIN calendars c ON c.id = e.calendar_id AND c.deleted_at IS NULL
			WHERE e.org_id = $1::uuid
			  AND e.deleted_at IS NULL
			  AND e.master_event_id IS NULL
			  AND e.rrule <> ''
			  AND (e.recurrence_horizon_until IS NULL OR e.recurrence_horizon_until < $2)
			  AND ($3::uuid[] IS NULL OR e.space_id = ANY($3::uuid[]))
			  AND ($4::uuid[] IS NULL OR e.calendar_id = ANY($4::uuid[]))
			  AND (%s OR $5 = '')
			  AND (NOT $6::boolean OR c.visibility <> 'private' OR c.owner_id IS NULL OR ($7::uuid IS NOT NULL AND c.owner_id = $7::uuid))
		`, searchClause)
		rows, err := s.pool.Query(ctx, q,
			filter.OrgID, filter.End.UTC(), nullableUUIDSlice(filter.SpaceIDs), nullableUUIDSlice(filter.CalendarIDs),
			searchArg, enforcePrivate, viewerPtr,
		)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		var list []candidateMaster
		for rows.Next() {
			var cm candidateMaster
			if err := rows.Scan(&cm.id, &cm.calName, &cm.color); err != nil {
				return nil, err
			}
			list = append(list, cm)
		}
		return list, rows.Err()
	}

	masters, err := fetchMasters(queryText != "")
	if err != nil {
		return err
	}
	if queryText != "" && len(masters) == 0 {
		masters, err = fetchMasters(false)
		if err != nil {
			return err
		}
	}
	if len(masters) == 0 {
		return nil
	}

	// Batch-load all candidate master events and their recurrence overrides in 2 SQL queries (zero N+1).
	masterIDs := make([]string, 0, len(masters))
	for _, cm := range masters {
		masterIDs = append(masterIDs, cm.id)
	}
	loadedMasters, err := s.getEventsBatch(ctx, "e.id = ANY($1::uuid[])", masterIDs)
	if err != nil {
		return err
	}
	masterByID := make(map[string]CalendarEvent, len(loadedMasters))
	for _, m := range loadedMasters {
		masterByID[m.ID] = m
	}

	loadedOverrides, err := s.getEventsBatch(ctx, "e.master_event_id = ANY($1::uuid[])", masterIDs)
	overridesByMaster := make(map[string]map[string]CalendarEvent, len(masters))
	if err == nil {
		for _, ov := range loadedOverrides {
			if ov.MasterEventID == "" || ov.RecurrenceID == "" {
				continue
			}
			if overridesByMaster[ov.MasterEventID] == nil {
				overridesByMaster[ov.MasterEventID] = make(map[string]CalendarEvent)
			}
			overridesByMaster[ov.MasterEventID][ov.RecurrenceID] = ov
		}
	}

	for _, cm := range masters {
		master, ok := masterByID[cm.id]
		if !ok {
			continue
		}
		overrides := overridesByMaster[master.ID]
		if overrides == nil {
			overrides = map[string]CalendarEvent{}
		}

		expanded, err := ExpandEventOccurrences(master, overrides, filter.Start.UTC(), filter.End.UTC(), MaxMaterializedOccurrences)
		if err != nil {
			continue
		}
		for _, ex := range expanded {
			if !filter.IncludeCancelled && ex.Status == StatusCancelled {
				continue
			}
			recStr := ""
			if ex.RecurrenceID != nil {
				recStr = ex.RecurrenceID.Format(LocalTimeLayout)
			}
			dedupeKey := ex.EventID + "|" + recStr + "|" + ex.StartUTC.UTC().Format(time.RFC3339)
			if seenKey[dedupeKey] {
				continue
			}
			seenKey[dedupeKey] = true

			src := master
			if ov, ok := overrides[recStr]; ok && ex.EventID == ov.ID {
				src = ov
			}
			evLoc, _ := LoadLocationSafe(src.StartTZ)
			if filter.Timezone != "" {
				evLoc = displayLoc
			}
			*out = append(*out, EventOccurrence{
				OccurrenceID:    fmt.Sprintf("ondemand:%s:%s", ex.EventID, recStr),
				EventID:         src.ID,
				MasterEventID:   master.ID,
				CalendarID:      src.CalendarID,
				CalendarName:    cm.calName,
				ColorToken:      cm.color,
				SpaceID:         src.SpaceID,
				SpaceSlug:       src.SpaceSlug,
				Title:           src.Title,
				Description:     src.Description,
				Location:        src.Location,
				ConferenceURL:   src.ConferenceURL,
				IsAllDay:        ex.IsAllDay,
				IsRecurring:     true,
				RecurrenceID:    recStr,
				StartUTC:        ex.StartUTC,
				EndUTC:          ex.EndUTC,
				StartLocal:      ex.StartUTC.In(evLoc).Format(time.RFC3339),
				EndLocal:        ex.EndUTC.In(evLoc).Format(time.RFC3339),
				StartDate:       ex.StartDate,
				EndDate:         ex.EndDate,
				StartTZ:         src.StartTZ,
				EndTZ:           src.EndTZ,
				Status:          ex.Status,
				Transparency:    ex.Transparency,
				RRule:           master.RRule,
				Attendees:       src.Attendees,
				LinkedURIs:      src.LinkedURIs,
				ReminderMinutes: src.ReminderMinutes,
				TrustLevel:      src.TrustLevel,
				URI:             src.URI,
			})
		}
	}
	return nil
}

// --- FreeBusy & Deterministic FindSlots ---

// FreeBusy returns opaque busy intervals across calendars without exposing titles or descriptions.
func (s *Service) FreeBusy(ctx context.Context, in FreeBusyInput) (*FreeBusyResult, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if !in.End.After(in.Start) {
		return nil, fmt.Errorf("%w: end must be after start", ErrInvalidInput)
	}
	if in.End.Sub(in.Start) > MaxWindowDays*24*time.Hour {
		return nil, fmt.Errorf("%w: freebusy window exceeds %d days", ErrInvalidInput, MaxWindowDays)
	}
	_, resolvedTZ, err := ValidateTimezone(in.Timezone)
	if err != nil {
		return nil, err
	}
	if len(in.CalendarIDs) == 0 {
		return &FreeBusyResult{
			Start:      in.Start.UTC(),
			End:        in.End.UTC(),
			Timezone:   resolvedTZ,
			Calendars:  map[string][]BusyInterval{},
			MergedBusy: []BusyInterval{},
		}, nil
	}

	occs, err := s.ListEvents(ctx, ListEventsFilter{
		OrgID:            in.OrgID,
		CalendarIDs:      in.CalendarIDs,
		Start:            in.Start.UTC(),
		End:              in.End.UTC(),
		Timezone:         resolvedTZ,
		IncludeCancelled: false,
	})
	if err != nil {
		return nil, err
	}

	perCal := make(map[string][]BusyInterval, len(in.CalendarIDs))
	for _, cid := range in.CalendarIDs {
		perCal[cid] = []BusyInterval{}
	}
	var allBusy []BusyInterval
	for _, occ := range occs {
		if occ.Transparency == TransparencyTransparent || occ.Status == StatusCancelled {
			continue
		}
		iv := BusyInterval{StartUTC: occ.StartUTC.UTC(), EndUTC: occ.EndUTC.UTC()}
		// Clip to requested window.
		if iv.StartUTC.Before(in.Start.UTC()) {
			iv.StartUTC = in.Start.UTC()
		}
		if iv.EndUTC.After(in.End.UTC()) {
			iv.EndUTC = in.End.UTC()
		}
		if iv.EndUTC.After(iv.StartUTC) {
			perCal[occ.CalendarID] = append(perCal[occ.CalendarID], iv)
			allBusy = append(allBusy, iv)
		}
	}
	for cid, list := range perCal {
		perCal[cid] = MergeBusyIntervals(list)
	}

	return &FreeBusyResult{
		Start:      in.Start.UTC(),
		End:        in.End.UTC(),
		Timezone:   resolvedTZ,
		Calendars:  perCal,
		MergedBusy: MergeBusyIntervals(allBusy),
	}, nil
}

// FindSlots deterministically computes available meeting slots across calendars.
func (s *Service) FindSlots(ctx context.Context, in FindSlotsInput) (*FindSlotsResult, error) {
	_, resolvedTZ, err := ValidateTimezone(in.Timezone)
	if err != nil {
		return nil, err
	}
	fb, err := s.FreeBusy(ctx, FreeBusyInput{
		OrgID:       in.OrgID,
		CalendarIDs: in.CalendarIDs,
		Start:       in.Start,
		End:         in.End,
		Timezone:    resolvedTZ,
	})
	if err != nil {
		return nil, err
	}
	weekdaysOnly := true
	if in.WeekdaysOnly != nil {
		weekdaysOnly = *in.WeekdaysOnly
	}
	slots, err := ComputeAvailableSlots(
		in.Start, in.End, in.DurationMinutes, resolvedTZ,
		in.WorkdayStart, in.WorkdayEnd, weekdaysOnly, in.MaxResults, fb.MergedBusy,
	)
	if err != nil {
		return nil, err
	}
	return &FindSlotsResult{
		Timezone:        resolvedTZ,
		DurationMinutes: in.DurationMinutes,
		Slots:           slots,
	}, nil
}
