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
	"github.com/jackc/pgx/v5/pgconn"
)

// --- Events CRUD & Materialization ---

// CreateEvent validates, persists, and materializes a standalone or recurring master event.
func (s *Service) CreateEvent(ctx context.Context, in CreateEventInput) (*CalendarEvent, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	cal, err := s.GetCalendar(ctx, in.CalendarID)
	if err != nil {
		return nil, err
	}
	if cal.IsReadOnly {
		return nil, fmt.Errorf("%w: calendar %q is read-only", ErrReadOnly, cal.Name)
	}
	if in.OrgID != "" && in.OrgID != cal.OrgID {
		return nil, ErrNotFound
	}

	// Idempotency key dedupe before creating a duplicate row.
	idemKey := strings.TrimSpace(in.IdempotencyKey)
	if idemKey != "" {
		var existingID string
		err := s.pool.QueryRow(ctx, `
			SELECT id::text FROM calendar_events
			WHERE calendar_id = $1::uuid AND idempotency_key = $2 AND deleted_at IS NULL
		`, cal.ID, idemKey).Scan(&existingID)
		if err == nil && existingID != "" {
			return s.GetEvent(ctx, existingID)
		}
	}

	prepared, err := prepareEventFields(in, cal)
	if err != nil {
		return nil, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var createdByPtr *string
	if _, err := uuid.Parse(strings.TrimSpace(in.CreatedBy)); err == nil {
		cb := strings.TrimSpace(in.CreatedBy)
		createdByPtr = &cb
	}
	var idemPtr *string
	if idemKey != "" {
		idemPtr = &idemKey
	}

	attJSON, _ := json.Marshal(prepared.Attendees)
	extraJSON, _ := json.Marshal(prepared.ICalExtra)
	etag := computeEventETag(prepared.ICalUID, 0, prepared.Title, prepared.DTStartLocal, prepared.DTEndLocal, prepared.RRule)

	var eventID string
	err = tx.QueryRow(ctx, `
		INSERT INTO calendar_events (
			org_id, space_id, calendar_id, title, description, location, conference_url,
			dtstart_local, dtend_local, start_tz, end_tz, is_floating, is_all_day, date_span,
			start_utc, end_utc, rrule, exdates, rdates, recurrence_horizon_until,
			ical_uid, sequence, etag, status, transparency,
			attendees, linked_uris, reminder_minutes, trust_level, ical_extra,
			idempotency_key, created_by
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7,
			$8::timestamp, $9::timestamp, $10, $11, $12, $13, $14::daterange,
			$15, $16, $17, $18::timestamp[], $19::timestamp[], $20,
			$21, 0, $22, $23, $24,
			$25::jsonb, $26::text[], $27::int[], $28, $29::jsonb,
			$30, $31::uuid
		) RETURNING id::text
	`,
		cal.OrgID, cal.SpaceID, cal.ID, prepared.Title, prepared.Description, prepared.Location, prepared.ConferenceURL,
		prepared.DTStartLocal, prepared.DTEndLocal, prepared.StartTZ, prepared.EndTZ, prepared.IsFloating, prepared.IsAllDay, prepared.DateSpanSQL,
		prepared.StartUTC, prepared.EndUTC, prepared.RRule, prepared.ExDatesSQL, prepared.RDatesSQL, prepared.HorizonUntil,
		prepared.ICalUID, etag, prepared.Status, prepared.Transparency,
		string(attJSON), prepared.LinkedURIs, prepared.ReminderMinutes, prepared.TrustLevel, string(extraJSON),
		idemPtr, createdByPtr,
	).Scan(&eventID)
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			return nil, fmt.Errorf("%w: event already exists", ErrConflict)
		}
		return nil, fmt.Errorf("insert calendar_event: %w", err)
	}

	ev, err := s.getEventTx(ctx, tx, eventID)
	if err != nil {
		return nil, err
	}
	if err := s.rematerializeMasterTx(ctx, tx, *ev); err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	// Re-fetch so RecurrenceHorizonUntil reflects materialization.
	ev, err = s.GetEvent(ctx, eventID)
	if err != nil {
		return nil, err
	}
	s.emitEvent(ctx, EventCreated, ev.OrgID, ev.SpaceID, ev.URI, map[string]any{
		"event_id":    ev.ID,
		"calendar_id": ev.CalendarID,
		"title":       ev.Title,
		"start_utc":   ev.StartUTC.UTC().Format(time.RFC3339),
		"end_utc":     ev.EndUTC.UTC().Format(time.RFC3339),
		"start_tz":    ev.StartTZ,
		"trust_level": ev.TrustLevel,
		"linked_uris": ev.LinkedURIs,
	})
	return ev, nil
}

// UpdateEvent updates a standalone event, recurring series, single recurrence override, or splits a series.
func (s *Service) UpdateEvent(ctx context.Context, eventID string, in UpdateEventInput) (*CalendarEvent, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	cur, err := s.GetEvent(ctx, eventID)
	if err != nil {
		return nil, err
	}
	cal, err := s.GetCalendar(ctx, cur.CalendarID)
	if err != nil {
		return nil, err
	}
	if cal.IsReadOnly {
		return nil, fmt.Errorf("%w: calendar %q is read-only", ErrReadOnly, cal.Name)
	}

	scope := strings.ToLower(strings.TrimSpace(in.Scope))
	if scope == "" {
		if strings.TrimSpace(in.RecurrenceID) != "" && cur.RRule != "" {
			scope = ScopeSingle
		} else {
			scope = ScopeSeries
		}
	}
	switch scope {
	case ScopeSingle, ScopeSeries, ScopeThisAndFollowing:
	default:
		return nil, fmt.Errorf("%w: invalid update scope %q", ErrInvalidInput, in.Scope)
	}

	// If caller targets an exception override row with series or this_and_following scope,
	// transparently redirect to the master event so we never corrupt the override row.
	if cur.MasterEventID != "" && (scope == ScopeSeries || scope == ScopeThisAndFollowing) {
		if scope == ScopeThisAndFollowing && strings.TrimSpace(in.RecurrenceID) == "" {
			in.RecurrenceID = cur.RecurrenceID
		}
		masterEv, mErr := s.GetEvent(ctx, cur.MasterEventID)
		if mErr != nil {
			return nil, mErr
		}
		cur = masterEv
	}

	// Single occurrence override on a recurring master.
	if scope == ScopeSingle && cur.RRule != "" && cur.MasterEventID == "" {
		recRaw := strings.TrimSpace(in.RecurrenceID)
		if recRaw == "" {
			return nil, fmt.Errorf("%w: recurrence_id is required when scope=single on a recurring event", ErrInvalidInput)
		}
		recWall, ok := parseLocalWall(recRaw)
		if !ok {
			return nil, fmt.Errorf("%w: invalid recurrence_id %q", ErrInvalidInput, recRaw)
		}
		return s.upsertOccurrenceOverride(ctx, cal, cur, recWall, in)
	}

	// Split series from recurrence_id onward.
	if scope == ScopeThisAndFollowing && cur.RRule != "" && cur.MasterEventID == "" {
		recRaw := strings.TrimSpace(in.RecurrenceID)
		if recRaw == "" {
			return nil, fmt.Errorf("%w: recurrence_id is required when scope=this_and_following", ErrInvalidInput)
		}
		recWall, ok := parseLocalWall(recRaw)
		if !ok {
			return nil, fmt.Errorf("%w: invalid recurrence_id %q", ErrInvalidInput, recRaw)
		}
		return s.splitRecurringSeries(ctx, cal, cur, recWall, in)
	}

	// Standard full-event or series-master update.
	merged := mergeUpdateInput(*cur, in)
	prepared, err := prepareEventFields(merged, cal)
	if err != nil {
		return nil, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	attJSON, _ := json.Marshal(prepared.Attendees)
	nextSeq := cur.Sequence + 1
	etag := computeEventETag(cur.ICalUID, nextSeq, prepared.Title, prepared.DTStartLocal, prepared.DTEndLocal, prepared.RRule)

	_, err = tx.Exec(ctx, `
		UPDATE calendar_events SET
			title = $2, description = $3, location = $4, conference_url = $5,
			dtstart_local = $6::timestamp, dtend_local = $7::timestamp,
			start_tz = $8, end_tz = $9, is_floating = $10, is_all_day = $11,
			date_span = $12::daterange, start_utc = $13, end_utc = $14,
			rrule = $15, exdates = $16::timestamp[], status = $17, transparency = $18,
			attendees = $19::jsonb, linked_uris = $20::text[], reminder_minutes = $21::int[],
			sequence = $22, etag = $23, updated_at = now()
		WHERE id = $1::uuid AND deleted_at IS NULL
	`,
		cur.ID, prepared.Title, prepared.Description, prepared.Location, prepared.ConferenceURL,
		prepared.DTStartLocal, prepared.DTEndLocal,
		prepared.StartTZ, prepared.EndTZ, prepared.IsFloating, prepared.IsAllDay,
		prepared.DateSpanSQL, prepared.StartUTC, prepared.EndUTC,
		prepared.RRule, prepared.ExDatesSQL, prepared.Status, prepared.Transparency,
		string(attJSON), prepared.LinkedURIs, prepared.ReminderMinutes,
		nextSeq, etag,
	)
	if err != nil {
		return nil, err
	}

	// Rematerialize this event or its master if it's an override row.
	masterID := cur.ID
	if cur.MasterEventID != "" {
		masterID = cur.MasterEventID
	}
	masterEv, err := s.getEventTx(ctx, tx, masterID)
	if err != nil {
		return nil, err
	}
	if err := s.rematerializeMasterTx(ctx, tx, *masterEv); err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	updated, err := s.GetEvent(ctx, cur.ID)
	if err != nil {
		return nil, err
	}
	s.emitEvent(ctx, EventUpdated, updated.OrgID, updated.SpaceID, updated.URI, map[string]any{
		"event_id":    updated.ID,
		"calendar_id": updated.CalendarID,
		"title":       updated.Title,
		"scope":       scope,
		"start_utc":   updated.StartUTC.UTC().Format(time.RFC3339),
		"end_utc":     updated.EndUTC.UTC().Format(time.RFC3339),
	})
	return updated, nil
}

func (s *Service) upsertOccurrenceOverride(ctx context.Context, cal *Calendar, master *CalendarEvent, recWall time.Time, in UpdateEventInput) (*CalendarEvent, error) {
	// Default override start/end to the occurrence's own slot if not overridden.
	baseCopy := *master
	baseCopy.RRule = ""
	origStart, _ := parseLocalWall(master.DTStartLocal)
	origEnd, _ := parseLocalWall(master.DTEndLocal)
	dur := origEnd.Sub(origStart)
	if dur <= 0 {
		dur = time.Hour
	}
	baseCopy.DTStartLocal = recWall.Format(LocalTimeLayout)
	baseCopy.DTEndLocal = recWall.Add(dur).Format(LocalTimeLayout)
	if baseCopy.IsAllDay {
		days := int(origEnd.Truncate(24*time.Hour).Sub(origStart.Truncate(24*time.Hour)).Hours() / 24)
		if days <= 0 {
			days = 1
		}
		baseCopy.StartDate = recWall.Format(DateOnlyLayout)
		baseCopy.EndDate = recWall.AddDate(0, 0, days).Format(DateOnlyLayout)
	}

	merged := mergeUpdateInput(baseCopy, in)
	merged.RRule = "" // Overrides never carry their own RRULE
	prepared, err := prepareEventFields(merged, cal)
	if err != nil {
		return nil, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	recSQL := recWall.Format("2006-01-02 15:04:05")
	attJSON, _ := json.Marshal(prepared.Attendees)
	extraJSON, _ := json.Marshal(prepared.ICalExtra)
	etag := computeEventETag(master.ICalUID, master.Sequence+1, prepared.Title, prepared.DTStartLocal, prepared.DTEndLocal, "")

	var overrideID string
	err = tx.QueryRow(ctx, `
		SELECT id::text FROM calendar_events
		WHERE master_event_id = $1::uuid AND recurrence_id = $2::timestamp AND deleted_at IS NULL
	`, master.ID, recSQL).Scan(&overrideID)

	if errors.Is(err, pgx.ErrNoRows) {
		err = tx.QueryRow(ctx, `
			INSERT INTO calendar_events (
				org_id, space_id, calendar_id, master_event_id, recurrence_id,
				title, description, location, conference_url,
				dtstart_local, dtend_local, start_tz, end_tz, is_floating, is_all_day, date_span,
				start_utc, end_utc, rrule, ical_uid, sequence, etag, status, transparency,
				attendees, linked_uris, reminder_minutes, trust_level, ical_extra
			) VALUES (
				$1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::timestamp,
				$6, $7, $8, $9,
				$10::timestamp, $11::timestamp, $12, $13, $14, $15, $16::daterange,
				$17, $18, '', $19, $20, $21, $22, $23,
				$24::jsonb, $25::text[], $26::int[], $27, $28::jsonb
			) RETURNING id::text
		`,
			cal.OrgID, cal.SpaceID, cal.ID, master.ID, recSQL,
			prepared.Title, prepared.Description, prepared.Location, prepared.ConferenceURL,
			prepared.DTStartLocal, prepared.DTEndLocal, prepared.StartTZ, prepared.EndTZ, prepared.IsFloating, prepared.IsAllDay, prepared.DateSpanSQL,
			prepared.StartUTC, prepared.EndUTC, master.ICalUID, master.Sequence+1, etag, prepared.Status, prepared.Transparency,
			string(attJSON), prepared.LinkedURIs, prepared.ReminderMinutes, prepared.TrustLevel, string(extraJSON),
		).Scan(&overrideID)
		if err != nil {
			return nil, err
		}
	} else if err == nil {
		_, err = tx.Exec(ctx, `
			UPDATE calendar_events SET
				title = $2, description = $3, location = $4, conference_url = $5,
				dtstart_local = $6::timestamp, dtend_local = $7::timestamp,
				start_tz = $8, end_tz = $9, is_floating = $10, is_all_day = $11,
				date_span = $12::daterange, start_utc = $13, end_utc = $14,
				status = $15, transparency = $16, attendees = $17::jsonb,
				linked_uris = $18::text[], reminder_minutes = $19::int[],
				sequence = sequence + 1, etag = $20, updated_at = now()
			WHERE id = $1::uuid
		`,
			overrideID, prepared.Title, prepared.Description, prepared.Location, prepared.ConferenceURL,
			prepared.DTStartLocal, prepared.DTEndLocal,
			prepared.StartTZ, prepared.EndTZ, prepared.IsFloating, prepared.IsAllDay,
			prepared.DateSpanSQL, prepared.StartUTC, prepared.EndUTC,
			prepared.Status, prepared.Transparency, string(attJSON),
			prepared.LinkedURIs, prepared.ReminderMinutes, etag,
		)
		if err != nil {
			return nil, err
		}
	} else {
		return nil, err
	}

	if err := s.rematerializeMasterTx(ctx, tx, *master); err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	ov, err := s.GetEvent(ctx, overrideID)
	if err != nil {
		return nil, err
	}
	s.emitEvent(ctx, EventUpdated, ov.OrgID, ov.SpaceID, ov.URI, map[string]any{
		"event_id":        ov.ID,
		"master_event_id": master.ID,
		"recurrence_id":   ov.RecurrenceID,
		"calendar_id":     ov.CalendarID,
		"scope":           ScopeSingle,
	})
	return ov, nil
}

func (s *Service) splitRecurringSeries(ctx context.Context, cal *Calendar, master *CalendarEvent, recWall time.Time, in UpdateEventInput) (*CalendarEvent, error) {
	startLoc, _ := LoadLocationSafe(master.StartTZ)
	cutoffUTC := ResolveWallClockInLocation(recWall, startLoc).UTC().Add(-time.Second)
	truncatedRRule := AddUntilToRRule(master.RRule, cutoffUTC)

	// Build new master starting from recWall with updated fields.
	baseNew := *master
	origStart, _ := parseLocalWall(master.DTStartLocal)
	origEnd, _ := parseLocalWall(master.DTEndLocal)
	dur := origEnd.Sub(origStart)
	if dur <= 0 {
		dur = time.Hour
	}
	baseNew.DTStartLocal = recWall.Format(LocalTimeLayout)
	baseNew.DTEndLocal = recWall.Add(dur).Format(LocalTimeLayout)
	if baseNew.IsAllDay {
		days := int(origEnd.Truncate(24*time.Hour).Sub(origStart.Truncate(24*time.Hour)).Hours() / 24)
		if days <= 0 {
			days = 1
		}
		baseNew.StartDate = recWall.Format(DateOnlyLayout)
		baseNew.EndDate = recWall.AddDate(0, 0, days).Format(DateOnlyLayout)
	}
	merged := mergeUpdateInput(baseNew, in)
	merged.ICalUID = uuid.NewString() + "@fdbase.local"
	prepared, err := prepareEventFields(merged, cal)
	if err != nil {
		return nil, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Truncate old master and remove future overrides from it.
	if _, err := tx.Exec(ctx, `
		UPDATE calendar_events SET rrule = $2, sequence = sequence + 1, updated_at = now()
		WHERE id = $1::uuid
	`, master.ID, truncatedRRule); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, `
		UPDATE calendar_events SET deleted_at = now(), updated_at = now()
		WHERE master_event_id = $1::uuid AND recurrence_id >= $2::timestamp AND deleted_at IS NULL
	`, master.ID, recWall.Format("2006-01-02 15:04:05")); err != nil {
		return nil, err
	}
	oldMaster, err := s.getEventTx(ctx, tx, master.ID)
	if err != nil {
		return nil, err
	}
	if err := s.rematerializeMasterTx(ctx, tx, *oldMaster); err != nil {
		return nil, err
	}

	attJSON, _ := json.Marshal(prepared.Attendees)
	extraJSON, _ := json.Marshal(prepared.ICalExtra)
	etag := computeEventETag(prepared.ICalUID, 0, prepared.Title, prepared.DTStartLocal, prepared.DTEndLocal, prepared.RRule)

	var newID string
	err = tx.QueryRow(ctx, `
		INSERT INTO calendar_events (
			org_id, space_id, calendar_id, title, description, location, conference_url,
			dtstart_local, dtend_local, start_tz, end_tz, is_floating, is_all_day, date_span,
			start_utc, end_utc, rrule, exdates, rdates, ical_uid, sequence, etag, status, transparency,
			attendees, linked_uris, reminder_minutes, trust_level, ical_extra
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7,
			$8::timestamp, $9::timestamp, $10, $11, $12, $13, $14::daterange,
			$15, $16, $17, $18::timestamp[], $19::timestamp[], $20, 0, $21, $22, $23,
			$24::jsonb, $25::text[], $26::int[], $27, $28::jsonb
		) RETURNING id::text
	`,
		cal.OrgID, cal.SpaceID, cal.ID, prepared.Title, prepared.Description, prepared.Location, prepared.ConferenceURL,
		prepared.DTStartLocal, prepared.DTEndLocal, prepared.StartTZ, prepared.EndTZ, prepared.IsFloating, prepared.IsAllDay, prepared.DateSpanSQL,
		prepared.StartUTC, prepared.EndUTC, prepared.RRule, prepared.ExDatesSQL, prepared.RDatesSQL, prepared.ICalUID, etag, prepared.Status, prepared.Transparency,
		string(attJSON), prepared.LinkedURIs, prepared.ReminderMinutes, prepared.TrustLevel, string(extraJSON),
	).Scan(&newID)
	if err != nil {
		return nil, err
	}
	newMaster, err := s.getEventTx(ctx, tx, newID)
	if err != nil {
		return nil, err
	}
	if err := s.rematerializeMasterTx(ctx, tx, *newMaster); err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	res, err := s.GetEvent(ctx, newID)
	if err != nil {
		return nil, err
	}
	s.emitEvent(ctx, EventUpdated, res.OrgID, res.SpaceID, res.URI, map[string]any{
		"event_id":      res.ID,
		"split_from_id": master.ID,
		"calendar_id":   res.CalendarID,
		"scope":         ScopeThisAndFollowing,
	})
	return res, nil
}

// DeleteEvent deletes either a single occurrence (adding EXDATE / cancelling override) or the entire series.
func (s *Service) DeleteEvent(ctx context.Context, eventID, scope, recurrenceID string) error {
	if err := s.requirePool(); err != nil {
		return err
	}
	cur, err := s.GetEvent(ctx, eventID)
	if err != nil {
		return err
	}
	cal, err := s.GetCalendar(ctx, cur.CalendarID)
	if err != nil {
		return err
	}
	if cal.IsReadOnly {
		return fmt.Errorf("%w: calendar %q is read-only", ErrReadOnly, cal.Name)
	}

	sc := strings.ToLower(strings.TrimSpace(scope))
	if sc == "" {
		if strings.TrimSpace(recurrenceID) != "" && cur.RRule != "" {
			sc = ScopeSingle
		} else {
			sc = ScopeSeries
		}
	}

	// If caller deletes an entire series via an exception override's event_id, redirect to the master.
	if cur.MasterEventID != "" && sc == ScopeSeries {
		masterEv, mErr := s.GetEvent(ctx, cur.MasterEventID)
		if mErr != nil {
			return mErr
		}
		cur = masterEv
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if sc == ScopeSingle && cur.RRule != "" && cur.MasterEventID == "" {
		recWall, ok := parseLocalWall(recurrenceID)
		if !ok {
			return fmt.Errorf("%w: valid recurrence_id is required to delete a single recurring occurrence", ErrInvalidInput)
		}
		recSQL := recWall.Format("2006-01-02 15:04:05")
		// Append EXDATE onto master and cancel any override at that recurrence_id.
		if _, err := tx.Exec(ctx, `
			UPDATE calendar_events
			SET exdates = array_append(exdates, $2::timestamp), sequence = sequence + 1, updated_at = now()
			WHERE id = $1::uuid
		`, cur.ID, recSQL); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			UPDATE calendar_events
			SET is_cancelled = true, status = 'cancelled', deleted_at = now(), updated_at = now()
			WHERE master_event_id = $1::uuid AND recurrence_id = $2::timestamp AND deleted_at IS NULL
		`, cur.ID, recSQL); err != nil {
			return err
		}
		updatedMaster, err := s.getEventTx(ctx, tx, cur.ID)
		if err != nil {
			return err
		}
		if err := s.rematerializeMasterTx(ctx, tx, *updatedMaster); err != nil {
			return err
		}
	} else {
		// Delete entire event / series (or override row).
		if cur.MasterEventID != "" {
			// Soft-delete override & record EXDATE on master so the slot stays deleted.
			if _, err := tx.Exec(ctx, `UPDATE calendar_events SET is_cancelled = true, deleted_at = now(), updated_at = now() WHERE id = $1::uuid`, cur.ID); err != nil {
				return err
			}
			if cur.RecurrenceID != "" {
				if recWall, ok := parseLocalWall(cur.RecurrenceID); ok {
					_, _ = tx.Exec(ctx, `
						UPDATE calendar_events
						SET exdates = array_append(exdates, $2::timestamp), updated_at = now()
						WHERE id = $1::uuid
					`, cur.MasterEventID, recWall.Format("2006-01-02 15:04:05"))
				}
			}
			if master, mErr := s.getEventTx(ctx, tx, cur.MasterEventID); mErr == nil {
				if err := s.rematerializeMasterTx(ctx, tx, *master); err != nil {
					return err
				}
			}
		} else {
			if _, err := tx.Exec(ctx, `DELETE FROM event_occurrences WHERE master_event_id = $1::uuid`, cur.ID); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `
				UPDATE calendar_events SET deleted_at = now(), updated_at = now()
				WHERE (id = $1::uuid OR master_event_id = $1::uuid) AND deleted_at IS NULL
			`, cur.ID); err != nil {
				return err
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return err
	}
	s.emitEvent(ctx, EventDeleted, cur.OrgID, cur.SpaceID, cur.URI, map[string]any{
		"event_id":      cur.ID,
		"calendar_id":   cur.CalendarID,
		"scope":         sc,
		"recurrence_id": recurrenceID,
	})
	return nil
}
