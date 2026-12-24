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
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// ServiceOption customizes a Calendar Service instance.
type ServiceOption func(*Service)

// WithVault wires the Layer 1 secret vault for Phase 2 external provider credentials.
func WithVault(v *platformcrypto.Vault) ServiceOption {
	return func(s *Service) { s.vault = v }
}

// WithNetsecPolicy configures the SSRF policy for external read-only ICS feed fetches.
func WithNetsecPolicy(p netsec.Policy) ServiceOption {
	return func(s *Service) { s.netsecPolicy = p }
}

// WithNowFunc overrides the wall clock for deterministic unit/integration tests.
func WithNowFunc(fn func() time.Time) ServiceOption {
	return func(s *Service) {
		if fn != nil {
			s.nowFn = fn
		}
	}
}

// Service implements all mod-calendar domain logic on standard PostgreSQL 17.
type Service struct {
	pool         *pgxpool.Pool
	bus          drivers.EventBus
	vault        *platformcrypto.Vault
	netsecPolicy netsec.Policy
	nowFn        func() time.Time
	providers    map[string]ProviderAdapter
}

// NewService constructs a Calendar Service.
func NewService(pool *pgxpool.Pool, bus drivers.EventBus, opts ...ServiceOption) *Service {
	s := &Service{
		pool:  pool,
		bus:   bus,
		nowFn: func() time.Time { return time.Now().UTC() },
		providers: map[string]ProviderAdapter{
			ProviderLocal: LocalProvider{},
		},
	}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}
	s.providers[ProviderICS] = ICSFeedProvider{Policy: s.netsecPolicy}
	return s
}

// Provider returns the registered ProviderAdapter for providerID, if any.
func (s *Service) Provider(providerID string) (ProviderAdapter, bool) {
	if s == nil {
		return nil, false
	}
	p, ok := s.providers[strings.ToLower(strings.TrimSpace(providerID))]
	return p, ok
}

// SetVault updates the optional secret vault reference.
func (s *Service) SetVault(v *platformcrypto.Vault) {
	if s != nil {
		s.vault = v
	}
}

func (s *Service) now() time.Time {
	if s != nil && s.nowFn != nil {
		return s.nowFn().UTC()
	}
	return time.Now().UTC()
}

func (s *Service) requirePool() error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	return nil
}

// --- Calendars CRUD ---

// CreateCalendar creates a space-scoped calendar container.
func (s *Service) CreateCalendar(ctx context.Context, in CreateCalendarInput) (*Calendar, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	name := strings.TrimSpace(in.Name)
	if name == "" || len([]rune(name)) > 200 {
		return nil, fmt.Errorf("%w: calendar name must be 1..200 characters", ErrInvalidInput)
	}
	if strings.TrimSpace(in.OrgID) == "" || strings.TrimSpace(in.SpaceID) == "" {
		return nil, fmt.Errorf("%w: org_id and space_id are required", ErrInvalidInput)
	}
	colorToken, err := ValidateColorToken(in.ColorToken)
	if err != nil {
		return nil, err
	}
	_, tzName, err := ValidateTimezone(in.Timezone)
	if err != nil {
		return nil, err
	}
	vis := strings.ToLower(strings.TrimSpace(in.Visibility))
	if vis == "" {
		vis = VisibilityShared
	}
	switch vis {
	case VisibilityPrivate, VisibilityShared, VisibilityPublic:
	default:
		return nil, fmt.Errorf("%w: invalid visibility %q", ErrInvalidInput, in.Visibility)
	}

	prov := strings.ToLower(strings.TrimSpace(in.Provider))
	if prov == "" {
		prov = ProviderLocal
	}
	switch prov {
	case ProviderLocal, ProviderICS, ProviderCalDAV, ProviderGoogle, ProviderMicrosoft, ProviderFeishu:
	default:
		return nil, fmt.Errorf("%w: invalid provider %q", ErrInvalidInput, in.Provider)
	}

	feedURL := strings.TrimSpace(in.FeedURL)
	isReadOnly := prov == ProviderICS
	if feedURL != "" {
		if _, err := ValidateICSFeedURL(feedURL, s.netsecPolicy); err != nil {
			return nil, err
		}
	}

	var ownerPtr *string
	if _, err := uuid.Parse(strings.TrimSpace(in.OwnerID)); err == nil {
		o := strings.TrimSpace(in.OwnerID)
		ownerPtr = &o
	}

	var id string
	err = s.pool.QueryRow(ctx, `
		INSERT INTO calendars (
			org_id, space_id, owner_id, name, description, color_token,
			timezone, visibility, provider, feed_url, secret_ref, is_read_only
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6,
			$7, $8, $9, $10, $11, $12
		) RETURNING id::text
	`, in.OrgID, in.SpaceID, ownerPtr, name, strings.TrimSpace(in.Description), colorToken,
		tzName, vis, prov, feedURL, strings.TrimSpace(in.SecretRef), isReadOnly,
	).Scan(&id)
	if err != nil {
		return nil, fmt.Errorf("create calendar: %w", err)
	}
	return s.GetCalendar(ctx, id)
}

// GetCalendar retrieves an active calendar by UUID.
func (s *Service) GetCalendar(ctx context.Context, calendarID string) (*Calendar, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(calendarID)); err != nil {
		return nil, ErrNotFound
	}
	var c Calendar
	err := s.pool.QueryRow(ctx, `
		SELECT
			c.id::text, c.org_id::text, c.space_id::text, COALESCE(sp.slug, ''),
			COALESCE(c.owner_id::text, ''), c.name, c.description, c.color_token,
			c.external_color, c.timezone, c.visibility, c.provider,
			c.external_id, c.feed_url, c.is_read_only, c.created_at, c.updated_at
		FROM calendars c
		LEFT JOIN spaces sp ON sp.id = c.space_id
		WHERE c.id = $1::uuid AND c.deleted_at IS NULL
	`, calendarID).Scan(
		&c.ID, &c.OrgID, &c.SpaceID, &c.SpaceSlug,
		&c.OwnerID, &c.Name, &c.Description, &c.ColorToken,
		&c.ExternalColor, &c.Timezone, &c.Visibility, &c.Provider,
		&c.ExternalID, &c.FeedURL, &c.IsReadOnly, &c.CreatedAt, &c.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	c.URI = BuildCalendarURI(c.SpaceSlug, c.ID)
	return &c, nil
}

// ListCalendars returns all active calendars belonging to orgID and any of spaceIDs.
func (s *Service) ListCalendars(ctx context.Context, orgID string, spaceIDs []string) ([]Calendar, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if len(spaceIDs) == 0 {
		return []Calendar{}, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT
			c.id::text, c.org_id::text, c.space_id::text, COALESCE(sp.slug, ''),
			COALESCE(c.owner_id::text, ''), c.name, c.description, c.color_token,
			c.external_color, c.timezone, c.visibility, c.provider,
			c.external_id, c.feed_url, c.is_read_only, c.created_at, c.updated_at
		FROM calendars c
		LEFT JOIN spaces sp ON sp.id = c.space_id
		WHERE c.org_id = $1::uuid
		  AND c.space_id = ANY($2::uuid[])
		  AND c.deleted_at IS NULL
		ORDER BY c.created_at ASC, c.id ASC
	`, orgID, spaceIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]Calendar, 0)
	for rows.Next() {
		var c Calendar
		if err := rows.Scan(
			&c.ID, &c.OrgID, &c.SpaceID, &c.SpaceSlug,
			&c.OwnerID, &c.Name, &c.Description, &c.ColorToken,
			&c.ExternalColor, &c.Timezone, &c.Visibility, &c.Provider,
			&c.ExternalID, &c.FeedURL, &c.IsReadOnly, &c.CreatedAt, &c.UpdatedAt,
		); err != nil {
			return nil, err
		}
		c.URI = BuildCalendarURI(c.SpaceSlug, c.ID)
		out = append(out, c)
	}
	return out, rows.Err()
}

// UpdateCalendar mutates editable metadata on an active calendar.
func (s *Service) UpdateCalendar(ctx context.Context, calendarID string, in UpdateCalendarInput) (*Calendar, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	cur, err := s.GetCalendar(ctx, calendarID)
	if err != nil {
		return nil, err
	}
	name := cur.Name
	if in.Name != nil {
		trimmed := strings.TrimSpace(*in.Name)
		if trimmed == "" || len([]rune(trimmed)) > 200 {
			return nil, fmt.Errorf("%w: calendar name must be 1..200 characters", ErrInvalidInput)
		}
		name = trimmed
	}
	desc := cur.Description
	if in.Description != nil {
		desc = strings.TrimSpace(*in.Description)
	}
	color := cur.ColorToken
	if in.ColorToken != nil {
		c, err := ValidateColorToken(*in.ColorToken)
		if err != nil {
			return nil, err
		}
		color = c
	}
	tz := cur.Timezone
	if in.Timezone != nil {
		_, resolved, err := ValidateTimezone(*in.Timezone)
		if err != nil {
			return nil, err
		}
		tz = resolved
	}
	vis := cur.Visibility
	if in.Visibility != nil {
		v := strings.ToLower(strings.TrimSpace(*in.Visibility))
		switch v {
		case VisibilityPrivate, VisibilityShared, VisibilityPublic:
			vis = v
		default:
			return nil, fmt.Errorf("%w: invalid visibility %q", ErrInvalidInput, *in.Visibility)
		}
	}

	_, err = s.pool.Exec(ctx, `
		UPDATE calendars
		SET name = $2, description = $3, color_token = $4, timezone = $5, visibility = $6, updated_at = now()
		WHERE id = $1::uuid AND deleted_at IS NULL
	`, cur.ID, name, desc, color, tz, vis)
	if err != nil {
		return nil, err
	}
	return s.GetCalendar(ctx, cur.ID)
}

// DeleteCalendar soft-deletes a calendar and clears its materialized occurrences.
func (s *Service) DeleteCalendar(ctx context.Context, calendarID string) error {
	if err := s.requirePool(); err != nil {
		return err
	}
	cur, err := s.GetCalendar(ctx, calendarID)
	if err != nil {
		return err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `DELETE FROM event_occurrences WHERE calendar_id = $1::uuid`, cur.ID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE calendar_events SET deleted_at = now(), updated_at = now() WHERE calendar_id = $1::uuid AND deleted_at IS NULL`, cur.ID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE calendars SET deleted_at = now(), updated_at = now() WHERE id = $1::uuid AND deleted_at IS NULL`, cur.ID); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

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
