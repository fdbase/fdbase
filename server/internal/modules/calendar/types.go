package calendar

import (
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"
	_ "time/tzdata" // Embed IANA timezone database so static CGO_ENABLED=0 binaries resolve all TZIDs.
	"unicode"
)

// Sentinel errors mapped by internal/api/calendar to HTTP status codes.
var (
	ErrNotFound         = errors.New("calendar: not found")
	ErrInvalidInput     = errors.New("calendar: invalid input")
	ErrConflict         = errors.New("calendar: conflict")
	ErrReadOnly         = errors.New("calendar: read-only calendar")
	ErrForbidden        = errors.New("calendar: forbidden")
	ErrDatabaseRequired = errors.New("calendar: database pool required")
	ErrSyncTokenExpired = errors.New("calendar: sync token expired")
	ErrUnsafeFeedURL    = errors.New("calendar: unsafe feed url")
	ErrPayloadTooLarge  = errors.New("calendar: payload too large")
)

// CloudEvents emitted by mod-calendar.
const (
	EventCreated  = "fdb.calendar.event.created"
	EventUpdated  = "fdb.calendar.event.updated"
	EventDeleted  = "fdb.calendar.event.deleted"
	EventUpcoming = "fdb.calendar.event.upcoming"
)

// Limits and rolling materialization horizon constants.
const (
	MaxWindowDays              = 366
	MaxToolWindowDays          = 90
	MaxMaterializedOccurrences = 1000
	MaterializePastWindow      = 180 * 24 * time.Hour // ~6 months
	MaterializeFutureWindow    = 548 * 24 * time.Hour // ~18 months
	MaxICSPayloadBytes         = 4 << 20              // 4 MiB
	MaxICSEventsPerImport      = 2000
	MaxTitleLength             = 500
	MaxDescriptionLength       = 32768
	MaxLocationLength          = 1000
	LocalTimeLayout            = "2006-01-02T15:04:05"
	DateOnlyLayout             = "2006-01-02"
)

// Visibility levels for calendars.
const (
	VisibilityPrivate = "private"
	VisibilityShared  = "shared"
	VisibilityPublic  = "public"
)

// Supported calendar provider identifiers.
const (
	ProviderLocal     = "local"
	ProviderICS       = "ics"
	ProviderCalDAV    = "caldav"
	ProviderGoogle    = "google"
	ProviderMicrosoft = "microsoft"
	ProviderFeishu    = "feishu"
)

// Event statuses & FreeBusy transparency values.
const (
	StatusConfirmed = "confirmed"
	StatusTentative = "tentative"
	StatusCancelled = "cancelled"

	TransparencyOpaque      = "opaque"
	TransparencyTransparent = "transparent"

	TrustInternal          = "internal"
	TrustUntrustedExternal = "untrusted_external"

	ScopeSingle           = "single"
	ScopeSeries           = "series"
	ScopeThisAndFollowing = "this_and_following"
)

// ValidColorTokens defines the Tone UI v1.3 semantic palette tokens (zero raw #hex allowed).
var ValidColorTokens = map[string]bool{
	"accent":  true,
	"info":    true,
	"success": true,
	"warning": true,
	"danger":  true,
	"neutral": true,
}

// Calendar represents a space-scoped calendar container (local or external-provider backed).
type Calendar struct {
	ID            string    `json:"id"`
	OrgID         string    `json:"org_id"`
	SpaceID       string    `json:"space_id"`
	SpaceSlug     string    `json:"space_slug"`
	OwnerID       string    `json:"owner_id,omitempty"`
	Name          string    `json:"name"`
	Description   string    `json:"description"`
	ColorToken    string    `json:"color_token"`
	ExternalColor string    `json:"external_color,omitempty"`
	Timezone      string    `json:"timezone"`
	Visibility    string    `json:"visibility"`
	Provider      string    `json:"provider"`
	ExternalID    string    `json:"external_id,omitempty"`
	FeedURL       string    `json:"feed_url,omitempty"`
	IsReadOnly    bool      `json:"is_read_only"`
	URI           string    `json:"uri"`
	CreatedAt     time.Time `json:"created_at"`
	UpdatedAt     time.Time `json:"updated_at"`
}

// Attendee models a calendar event participant with external-domain provenance.
type Attendee struct {
	Email      string `json:"email"`
	Name       string `json:"name,omitempty"`
	Status     string `json:"status,omitempty"` // needs-action | accepted | declined | tentative
	Role       string `json:"role,omitempty"`   // chair | req-participant | opt-participant
	IsExternal bool   `json:"is_external,omitempty"`
}

// CalendarEvent is the canonical stored event (standalone, recurring master, or exception override).
type CalendarEvent struct {
	ID                     string         `json:"id"`
	OrgID                  string         `json:"org_id"`
	SpaceID                string         `json:"space_id"`
	SpaceSlug              string         `json:"space_slug"`
	CalendarID             string         `json:"calendar_id"`
	MasterEventID          string         `json:"master_event_id,omitempty"`
	RecurrenceID           string         `json:"recurrence_id,omitempty"`
	IsCancelled            bool           `json:"is_cancelled,omitempty"`
	Title                  string         `json:"title"`
	Description            string         `json:"description"`
	Location               string         `json:"location"`
	ConferenceURL          string         `json:"conference_url"`
	IsAllDay               bool           `json:"is_all_day"`
	IsFloating             bool           `json:"is_floating"`
	StartUTC               time.Time      `json:"start_utc"`
	EndUTC                 time.Time      `json:"end_utc"`
	DTStartLocal           string         `json:"dtstart_local"`
	DTEndLocal             string         `json:"dtend_local"`
	StartDate              string         `json:"start_date,omitempty"`
	EndDate                string         `json:"end_date,omitempty"`
	StartTZ                string         `json:"start_tz"`
	EndTZ                  string         `json:"end_tz"`
	RRule                  string         `json:"rrule"`
	ExDates                []string       `json:"exdates"`
	RDates                 []string       `json:"rdates,omitempty"`
	RecurrenceHorizonUntil *time.Time     `json:"recurrence_horizon_until,omitempty"`
	Status                 string         `json:"status"`
	Transparency           string         `json:"transparency"`
	Attendees              []Attendee     `json:"attendees"`
	LinkedURIs             []string       `json:"linked_uris"`
	ReminderMinutes        []int          `json:"reminder_minutes"`
	TrustLevel             string         `json:"trust_level"`
	ICalUID                string         `json:"ical_uid"`
	Sequence               int            `json:"sequence"`
	ETag                   string         `json:"etag"`
	ICalExtra              map[string]any `json:"ical_extra,omitempty"`
	URI                    string         `json:"uri"`
	CreatedBy              string         `json:"created_by,omitempty"`
	CreatedAt              time.Time      `json:"created_at"`
	UpdatedAt              time.Time      `json:"updated_at"`
}

// EventOccurrence is an expanded instance returned by occurrence window queries.
type EventOccurrence struct {
	OccurrenceID    string     `json:"occurrence_id"`
	EventID         string     `json:"event_id"`
	MasterEventID   string     `json:"master_event_id,omitempty"`
	CalendarID      string     `json:"calendar_id"`
	CalendarName    string     `json:"calendar_name"`
	ColorToken      string     `json:"color_token"`
	SpaceID         string     `json:"space_id"`
	SpaceSlug       string     `json:"space_slug"`
	Title           string     `json:"title"`
	Description     string     `json:"description"`
	Location        string     `json:"location"`
	ConferenceURL   string     `json:"conference_url"`
	IsAllDay        bool       `json:"is_all_day"`
	IsRecurring     bool       `json:"is_recurring"`
	RecurrenceID    string     `json:"recurrence_id,omitempty"`
	StartUTC        time.Time  `json:"start_utc"`
	EndUTC          time.Time  `json:"end_utc"`
	StartLocal      string     `json:"start_local"`
	EndLocal        string     `json:"end_local"`
	StartDate       string     `json:"start_date,omitempty"`
	EndDate         string     `json:"end_date,omitempty"`
	StartTZ         string     `json:"start_tz"`
	EndTZ           string     `json:"end_tz"`
	Status          string     `json:"status"`
	Transparency    string     `json:"transparency"`
	RRule           string     `json:"rrule"`
	Attendees       []Attendee `json:"attendees"`
	LinkedURIs      []string   `json:"linked_uris"`
	ReminderMinutes []int      `json:"reminder_minutes"`
	TrustLevel      string     `json:"trust_level"`
	URI             string     `json:"uri"`
}

// BusyInterval represents an opaque busy time span for FreeBusy responses (no titles/descriptions).
type BusyInterval struct {
	StartUTC time.Time `json:"start_utc"`
	EndUTC   time.Time `json:"end_utc"`
}

// FreeBusyResult returns opaque busy intervals per calendar plus merged busy spans.
type FreeBusyResult struct {
	Start      time.Time                 `json:"start"`
	End        time.Time                 `json:"end"`
	Timezone   string                    `json:"timezone"`
	Calendars  map[string][]BusyInterval `json:"calendars"`
	MergedBusy []BusyInterval            `json:"merged_busy"`
}

// AvailableSlot is a deterministic free slot carrying the explicit four-tuple for LLM grounding.
type AvailableSlot struct {
	StartUTC   time.Time `json:"start_utc"`
	EndUTC     time.Time `json:"end_utc"`
	StartLocal string    `json:"start_local"`
	EndLocal   string    `json:"end_local"`
	Timezone   string    `json:"timezone"`
	Weekday    string    `json:"weekday"`
}

// FindSlotsResult is returned by Service.FindSlots.
type FindSlotsResult struct {
	Timezone        string          `json:"timezone"`
	DurationMinutes int             `json:"duration_minutes"`
	Slots           []AvailableSlot `json:"slots"`
}

// TimeFourTuple echoes UTC, local wall time, IANA TZID, and weekday to prevent LLM calendar hallucination.
type TimeFourTuple struct {
	UTC      string `json:"utc"`
	Local    string `json:"local"`
	Timezone string `json:"timezone"`
	Weekday  string `json:"weekday"`
}

// BuildTimeFourTuple formats t into an explicit four-tuple in tzName (falling back to UTC).
func BuildTimeFourTuple(t time.Time, tzName string) TimeFourTuple {
	loc, resolvedTZ := LoadLocationSafe(tzName)
	localT := t.In(loc)
	return TimeFourTuple{
		UTC:      t.UTC().Format(time.RFC3339),
		Local:    localT.Format(time.RFC3339),
		Timezone: resolvedTZ,
		Weekday:  localT.Weekday().String(),
	}
}

// CompactEventHit is returned for unified SearchProvider indexing/querying.
type CompactEventHit struct {
	ID         string
	CalendarID string
	SpaceID    string
	SpaceSlug  string
	Title      string
	Snippet    string
	Location   string
	StartUTC   time.Time
	EndUTC     time.Time
	StartTZ    string
	TrustLevel string
	UpdatedAt  time.Time
}

// CreateCalendarInput configures a new calendar container.
type CreateCalendarInput struct {
	OrgID       string
	SpaceID     string
	OwnerID     string
	Name        string
	Description string
	ColorToken  string
	Timezone    string
	Visibility  string
	Provider    string
	FeedURL     string
	SecretRef   string
}

// UpdateCalendarInput updates mutable metadata on a calendar.
type UpdateCalendarInput struct {
	Name        *string
	Description *string
	ColorToken  *string
	Timezone    *string
	Visibility  *string
}

// CreateEventInput creates a standalone or recurring master event.
type CreateEventInput struct {
	OrgID           string
	SpaceID         string
	CalendarID      string
	Title           string
	Description     string
	Location        string
	ConferenceURL   string
	IsAllDay        bool
	Start           string
	End             string
	StartTZ         string
	EndTZ           string
	IsFloating      bool
	RRule           string
	ExDates         []string
	RDates          []string
	Status          string
	Transparency    string
	Attendees       []Attendee
	LinkedURIs      []string
	ReminderMinutes []int
	TrustLevel      string
	ICalUID         string
	ICalExtra       map[string]any
	IdempotencyKey  string
	CreatedBy       string
}

// UpdateEventInput updates a single instance, entire series, or this-and-following series split.
type UpdateEventInput struct {
	Scope           string // single | series | this_and_following
	RecurrenceID    string
	Title           *string
	Description     *string
	Location        *string
	ConferenceURL   *string
	IsAllDay        *bool
	Start           *string
	End             *string
	StartTZ         *string
	EndTZ           *string
	IsFloating      *bool
	RRule           *string
	ExDates         *[]string
	Status          *string
	Transparency    *string
	Attendees       *[]Attendee
	LinkedURIs      *[]string
	ReminderMinutes *[]int
}

// ListEventsFilter bounds an occurrence window query (window <= 366d).
type ListEventsFilter struct {
	OrgID            string
	SpaceIDs         []string
	CalendarIDs      []string
	Start            time.Time
	End              time.Time
	Timezone         string
	Query            string
	IncludeCancelled bool
	// Private-calendar visibility enforcement (when FilterPrivate is true, private calendars
	// owned by another user are excluded unless ViewerIsAdmin is true).
	FilterPrivate bool
	ViewerUserID  string
	ViewerIsAdmin bool
}

// CanAccessPrivateCalendar enforces owner-only visibility for `private` calendars.
// Returns true for non-private calendars, admins/owners, unowned local calendars, or the calendar owner.
func CanAccessPrivateCalendar(cal *Calendar, viewerUserID string, viewerIsAdmin bool) bool {
	if cal == nil {
		return false
	}
	if cal.Visibility != VisibilityPrivate || viewerIsAdmin {
		return true
	}
	if strings.TrimSpace(cal.OwnerID) == "" {
		return true
	}
	return strings.EqualFold(strings.TrimSpace(cal.OwnerID), strings.TrimSpace(viewerUserID))
}

// FreeBusyInput queries opaque busy intervals across calendars.
type FreeBusyInput struct {
	OrgID       string
	CalendarIDs []string
	Start       time.Time
	End         time.Time
	Timezone    string
}

// FindSlotsInput deterministically finds available time slots across calendars.
type FindSlotsInput struct {
	OrgID           string
	CalendarIDs     []string
	Start           time.Time
	End             time.Time
	DurationMinutes int
	Timezone        string
	WorkdayStart    string // HH:MM, default 09:00
	WorkdayEnd      string // HH:MM, default 18:00
	WeekdaysOnly    *bool  // default true
	MaxResults      int    // default 10, max 50
}

// ImportICSResult summarizes an RFC 5545 import operation.
type ImportICSResult struct {
	Imported int             `json:"imported"`
	Updated  int             `json:"updated"`
	Skipped  int             `json:"skipped"`
	Events   []CalendarEvent `json:"events"`
	Warnings []string        `json:"warnings"`
}

// ValidateColorToken validates Tone UI v1.3 semantic tokens and rejects raw #hex colors.
func ValidateColorToken(token string) (string, error) {
	t := strings.ToLower(strings.TrimSpace(token))
	if t == "" {
		return "accent", nil
	}
	if strings.HasPrefix(t, "#") {
		return "", fmt.Errorf("%w: raw hex color %q is forbidden; use a Tone UI semantic color_token (accent|info|success|warning|danger|neutral)", ErrInvalidInput, token)
	}
	if !ValidColorTokens[t] {
		return "", fmt.Errorf("%w: invalid color_token %q", ErrInvalidInput, token)
	}
	return t, nil
}

// ValidateTimezone verifies an IANA timezone name against the embedded tzdata database.
func ValidateTimezone(tz string) (*time.Location, string, error) {
	tz = strings.TrimSpace(tz)
	if tz == "" {
		return time.UTC, "UTC", nil
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return nil, "", fmt.Errorf("%w: unknown IANA timezone %q", ErrInvalidInput, tz)
	}
	return loc, loc.String(), nil
}

// LoadLocationSafe loads tz or falls back to time.UTC.
func LoadLocationSafe(tz string) (*time.Location, string) {
	loc, resolved, err := ValidateTimezone(tz)
	if err != nil {
		return time.UTC, "UTC"
	}
	return loc, resolved
}

// BuildCalendarURI formats the canonical fdb:// URI for a calendar.
func BuildCalendarURI(spaceSlug, calendarID string) string {
	sp := strings.TrimSpace(spaceSlug)
	if sp == "" {
		sp = "org-all"
	}
	return fmt.Sprintf("fdb://%s/%s/%s/%s", sp, SourceProvider, SourceKindCalendar, calendarID)
}

// BuildEventURI formats the canonical fdb:// URI for a calendar event.
func BuildEventURI(spaceSlug, eventID string) string {
	sp := strings.TrimSpace(spaceSlug)
	if sp == "" {
		sp = "org-all"
	}
	return fmt.Sprintf("fdb://%s/%s/%s/%s", sp, SourceProvider, SourceKindEvent, eventID)
}

var (
	reScriptOrStyleBlock = regexp.MustCompile(`(?is)<(script|style)[^>]*>.*?</(script|style)>`)
	reHTMLComment        = regexp.MustCompile(`(?s)<!--.*?-->`)
	reHTMLTag            = regexp.MustCompile(`(?s)<[^>]+>`)
)

// ValidateConferenceURL ensures conference_url uses http(s) and contains no CR/LF characters.
func ValidateConferenceURL(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", nil
	}
	if strings.ContainsAny(s, "\r\n\x00") {
		return "", fmt.Errorf("%w: conference_url must not contain CR/LF control characters", ErrInvalidInput)
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" {
		return "", fmt.Errorf("%w: invalid conference_url %q", ErrInvalidInput, raw)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return "", fmt.Errorf("%w: conference_url scheme %q not allowed (http/https only)", ErrInvalidInput, u.Scheme)
	}
	return s, nil
}

// SanitizeUntrustedText strips hidden HTML, script/style blocks, HTML comments, zero-width
// characters, and Unicode bidi override characters to mitigate indirect prompt injection
// from external calendar invitations ("Invitation Is All You Need").
func SanitizeUntrustedText(raw string) string {
	if raw == "" {
		return ""
	}
	s := reScriptOrStyleBlock.ReplaceAllString(raw, "")
	s = reHTMLComment.ReplaceAllString(s, "")
	s = reHTMLTag.ReplaceAllString(s, "")

	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if isHiddenOrBidiRune(r) {
			continue
		}
		if r != '\n' && r != '\t' && r != '\r' && unicode.IsControl(r) {
			continue
		}
		b.WriteRune(r)
	}
	return strings.TrimSpace(b.String())
}

func isHiddenOrBidiRune(r rune) bool {
	switch {
	case r >= 0x200B && r <= 0x200F: // zero-width space/joiner/marks
		return true
	case r >= 0x202A && r <= 0x202E: // bidi embedding/override
		return true
	case r >= 0x2060 && r <= 0x206F: // word joiner / invisible operators / bidi isolates
		return true
	case r == 0xFEFF: // BOM / ZWNBSP
		return true
	case r == 0x00AD: // soft hyphen
		return true
	case r >= 0xE0000 && r <= 0xE007F: // Unicode tag characters (invisible prompt smuggling)
		return true
	default:
		return false
	}
}

// ParseWallOrRFC3339 parses either an RFC 3339 timestamp or a wall-clock local time
// ("2006-01-02T15:04:05" or "2006-01-02 15:04:05") in loc.
// Returns the local wall-clock time (Location=time.UTC for storing as TIMESTAMP WITHOUT TIME ZONE)
// and the resolved instant in UTC.
func ParseWallOrRFC3339(raw string, loc *time.Location) (wall time.Time, utc time.Time, err error) {
	if loc == nil {
		loc = time.UTC
	}
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, time.Time{}, fmt.Errorf("%w: timestamp is required", ErrInvalidInput)
	}
	// RFC 3339 with explicit offset or Z
	if t, e := time.Parse(time.RFC3339Nano, s); e == nil {
		inLoc := t.In(loc)
		wall = time.Date(inLoc.Year(), inLoc.Month(), inLoc.Day(), inLoc.Hour(), inLoc.Minute(), inLoc.Second(), 0, time.UTC)
		return wall, t.UTC(), nil
	}
	// Local wall-clock formats
	for _, layout := range []string{
		"2006-01-02T15:04:05",
		"2006-01-02 15:04:05",
		"2006-01-02T15:04",
		"2006-01-02 15:04",
	} {
		if parsed, e := time.Parse(layout, s); e == nil {
			zoned := ResolveWallClockInLocation(parsed, loc)
			wall = time.Date(parsed.Year(), parsed.Month(), parsed.Day(), parsed.Hour(), parsed.Minute(), parsed.Second(), 0, time.UTC)
			return wall, zoned.UTC(), nil
		}
	}
	return time.Time{}, time.Time{}, fmt.Errorf("%w: invalid timestamp %q (expected RFC 3339 or YYYY-MM-DDTHH:MM:SS)", ErrInvalidInput, raw)
}

// ParseWindowBound parses a query window bound (RFC 3339 or YYYY-MM-DD in loc).
func ParseWindowBound(raw string, loc *time.Location, isEnd bool) (time.Time, error) {
	if loc == nil {
		loc = time.UTC
	}
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, fmt.Errorf("%w: window bound is required", ErrInvalidInput)
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t.UTC(), nil
	}
	if d, err := time.Parse(DateOnlyLayout, s); err == nil {
		zoned := time.Date(d.Year(), d.Month(), d.Day(), 0, 0, 0, 0, loc)
		if isEnd {
			// If a caller passes end=YYYY-MM-DD, treat it as exclusive end-of-day (next midnight)
			// only if caller expects date range, or midnight of that date. Keeping midnight
			// aligns with standard [start, end) exclusive bounds.
			return zoned.UTC(), nil
		}
		return zoned.UTC(), nil
	}
	return time.Time{}, fmt.Errorf("%w: invalid window timestamp %q", ErrInvalidInput, raw)
}

// ResolveWallClockInLocation converts a naive wall-clock time (stored in UTC fields) into a
// concrete zoned time.Time in loc. If the wall time falls in a DST spring-forward gap
// (non-existent wall time), Go's time.Date shifts forward consistently across the gap.
func ResolveWallClockInLocation(wall time.Time, loc *time.Location) time.Time {
	if loc == nil {
		loc = time.UTC
	}
	return time.Date(
		wall.Year(), wall.Month(), wall.Day(),
		wall.Hour(), wall.Minute(), wall.Second(), 0,
		loc,
	)
}
