package workflows

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type builtinHolidaySeed struct {
	Country  string
	Date     string
	IsOffDay bool
	Name     string
}

// BuiltinHolidaySeeds2026_2027 returns the preloaded 2026-2027 statutory holidays
// across CN (including statutory makeup workdays with is_off_day=false), US, GB,
// DE, JP, SG, and HK.
func BuiltinHolidaySeeds2026_2027() []builtinHolidaySeed {
	return []builtinHolidaySeed{
		// ===== CN 2026 (含法定节假日与调休补班 is_off_day=false) =====
		{"CN", "2026-01-01", true, "元旦"},
		{"CN", "2026-01-02", true, "元旦"},
		{"CN", "2026-01-03", true, "元旦"},
		{"CN", "2026-01-04", false, "元旦调休补班"},
		{"CN", "2026-02-14", false, "春节调休补班"},
		{"CN", "2026-02-15", true, "春节"},
		{"CN", "2026-02-16", true, "春节"},
		{"CN", "2026-02-17", true, "春节"},
		{"CN", "2026-02-18", true, "春节"},
		{"CN", "2026-02-19", true, "春节"},
		{"CN", "2026-02-20", true, "春节"},
		{"CN", "2026-02-21", true, "春节"},
		{"CN", "2026-02-22", true, "春节"},
		{"CN", "2026-02-23", true, "春节"},
		{"CN", "2026-02-28", false, "春节调休补班"},
		{"CN", "2026-04-04", true, "清明节"},
		{"CN", "2026-04-05", true, "清明节"},
		{"CN", "2026-04-06", true, "清明节"},
		{"CN", "2026-05-01", true, "劳动节"},
		{"CN", "2026-05-02", true, "劳动节"},
		{"CN", "2026-05-03", true, "劳动节"},
		{"CN", "2026-05-04", true, "劳动节"},
		{"CN", "2026-05-05", true, "劳动节"},
		{"CN", "2026-05-09", false, "劳动节调休补班"},
		{"CN", "2026-06-19", true, "端午节"},
		{"CN", "2026-06-20", true, "端午节"},
		{"CN", "2026-06-21", true, "端午节"},
		{"CN", "2026-09-20", false, "国庆节调休补班"},
		{"CN", "2026-09-25", true, "中秋节"},
		{"CN", "2026-09-26", true, "中秋节"},
		{"CN", "2026-09-27", true, "中秋节"},
		{"CN", "2026-10-01", true, "国庆节"},
		{"CN", "2026-10-02", true, "国庆节"},
		{"CN", "2026-10-03", true, "国庆节"},
		{"CN", "2026-10-04", true, "国庆节"},
		{"CN", "2026-10-05", true, "国庆节"},
		{"CN", "2026-10-06", true, "国庆节"},
		{"CN", "2026-10-07", true, "国庆节"},
		{"CN", "2026-10-10", false, "国庆节调休补班"},

		// ===== CN 2027 (含法定节假日与调休补班) =====
		{"CN", "2027-01-01", true, "元旦"},
		{"CN", "2027-01-02", true, "元旦"},
		{"CN", "2027-01-03", true, "元旦"},
		{"CN", "2027-02-05", true, "春节"},
		{"CN", "2027-02-06", true, "春节"},
		{"CN", "2027-02-07", true, "春节"},
		{"CN", "2027-02-08", true, "春节"},
		{"CN", "2027-02-09", true, "春节"},
		{"CN", "2027-02-10", true, "春节"},
		{"CN", "2027-02-11", true, "春节"},
		{"CN", "2027-02-14", false, "春节调休补班"},
		{"CN", "2027-04-03", true, "清明节"},
		{"CN", "2027-04-04", true, "清明节"},
		{"CN", "2027-04-05", true, "清明节"},
		{"CN", "2027-04-25", false, "劳动节调休补班"},
		{"CN", "2027-05-01", true, "劳动节"},
		{"CN", "2027-05-02", true, "劳动节"},
		{"CN", "2027-05-03", true, "劳动节"},
		{"CN", "2027-05-04", true, "劳动节"},
		{"CN", "2027-05-05", true, "劳动节"},
		{"CN", "2027-06-09", true, "端午节"},
		{"CN", "2027-06-10", true, "端午节"},
		{"CN", "2027-06-11", true, "端午节"},
		{"CN", "2027-09-15", true, "中秋节"},
		{"CN", "2027-09-26", false, "国庆节调休补班"},
		{"CN", "2027-10-01", true, "国庆节"},
		{"CN", "2027-10-02", true, "国庆节"},
		{"CN", "2027-10-03", true, "国庆节"},
		{"CN", "2027-10-04", true, "国庆节"},
		{"CN", "2027-10-05", true, "国庆节"},
		{"CN", "2027-10-06", true, "国庆节"},
		{"CN", "2027-10-07", true, "国庆节"},
		{"CN", "2027-10-09", false, "国庆节调休补班"},

		// ===== US 2026 & 2027 =====
		{"US", "2026-01-01", true, "New Year's Day"},
		{"US", "2026-01-19", true, "Martin Luther King Jr. Day"},
		{"US", "2026-02-16", true, "Presidents' Day"},
		{"US", "2026-05-25", true, "Memorial Day"},
		{"US", "2026-06-19", true, "Juneteenth National Independence Day"},
		{"US", "2026-07-03", true, "Independence Day (Observed)"},
		{"US", "2026-07-04", true, "Independence Day"},
		{"US", "2026-09-07", true, "Labor Day"},
		{"US", "2026-10-12", true, "Columbus Day"},
		{"US", "2026-11-11", true, "Veterans Day"},
		{"US", "2026-11-26", true, "Thanksgiving Day"},
		{"US", "2026-12-25", true, "Christmas Day"},
		{"US", "2027-01-01", true, "New Year's Day"},
		{"US", "2027-01-18", true, "Martin Luther King Jr. Day"},
		{"US", "2027-02-15", true, "Presidents' Day"},
		{"US", "2027-05-31", true, "Memorial Day"},
		{"US", "2027-06-18", true, "Juneteenth (Observed)"},
		{"US", "2027-07-04", true, "Independence Day"},
		{"US", "2027-07-05", true, "Independence Day (Observed)"},
		{"US", "2027-09-06", true, "Labor Day"},
		{"US", "2027-10-11", true, "Columbus Day"},
		{"US", "2027-11-11", true, "Veterans Day"},
		{"US", "2027-11-25", true, "Thanksgiving Day"},
		{"US", "2027-12-24", true, "Christmas Day (Observed)"},
		{"US", "2027-12-25", true, "Christmas Day"},

		// ===== GB 2026 & 2027 =====
		{"GB", "2026-01-01", true, "New Year's Day"},
		{"GB", "2026-04-03", true, "Good Friday"},
		{"GB", "2026-04-06", true, "Easter Monday"},
		{"GB", "2026-05-04", true, "Early May Bank Holiday"},
		{"GB", "2026-05-25", true, "Spring Bank Holiday"},
		{"GB", "2026-08-31", true, "Summer Bank Holiday"},
		{"GB", "2026-12-25", true, "Christmas Day"},
		{"GB", "2026-12-28", true, "Boxing Day (Substitute)"},
		{"GB", "2027-01-01", true, "New Year's Day"},
		{"GB", "2027-03-26", true, "Good Friday"},
		{"GB", "2027-03-29", true, "Easter Monday"},
		{"GB", "2027-05-03", true, "Early May Bank Holiday"},
		{"GB", "2027-05-31", true, "Spring Bank Holiday"},
		{"GB", "2027-08-30", true, "Summer Bank Holiday"},
		{"GB", "2027-12-27", true, "Christmas Day (Substitute)"},
		{"GB", "2027-12-28", true, "Boxing Day (Substitute)"},

		// ===== DE 2026 & 2027 =====
		{"DE", "2026-01-01", true, "Neujahr"},
		{"DE", "2026-04-03", true, "Karfreitag"},
		{"DE", "2026-04-06", true, "Ostermontag"},
		{"DE", "2026-05-01", true, "Tag der Arbeit"},
		{"DE", "2026-05-14", true, "Christi Himmelfahrt"},
		{"DE", "2026-05-25", true, "Pfingstmontag"},
		{"DE", "2026-10-03", true, "Tag der Deutschen Einheit"},
		{"DE", "2026-12-25", true, "1. Weihnachtstag"},
		{"DE", "2026-12-26", true, "2. Weihnachtstag"},
		{"DE", "2027-01-01", true, "Neujahr"},
		{"DE", "2027-03-26", true, "Karfreitag"},
		{"DE", "2027-03-29", true, "Ostermontag"},
		{"DE", "2027-05-01", true, "Tag der Arbeit"},
		{"DE", "2027-05-06", true, "Christi Himmelfahrt"},
		{"DE", "2027-05-17", true, "Pfingstmontag"},
		{"DE", "2027-10-03", true, "Tag der Deutschen Einheit"},
		{"DE", "2027-12-25", true, "1. Weihnachtstag"},
		{"DE", "2027-12-26", true, "2. Weihnachtstag"},

		// ===== JP 2026 & 2027 =====
		{"JP", "2026-01-01", true, "元日"},
		{"JP", "2026-01-12", true, "成人の日"},
		{"JP", "2026-02-11", true, "建国記念の日"},
		{"JP", "2026-02-23", true, "天皇誕生日"},
		{"JP", "2026-03-20", true, "春分の日"},
		{"JP", "2026-04-29", true, "昭和の日"},
		{"JP", "2026-05-03", true, "憲法記念日"},
		{"JP", "2026-05-04", true, "みどりの日"},
		{"JP", "2026-05-05", true, "こどもの日"},
		{"JP", "2026-05-06", true, "振替休日"},
		{"JP", "2026-07-20", true, "海の日"},
		{"JP", "2026-08-11", true, "山の日"},
		{"JP", "2026-09-21", true, "敬老の日"},
		{"JP", "2026-09-22", true, "国民の休日"},
		{"JP", "2026-09-23", true, "秋分の日"},
		{"JP", "2026-10-12", true, "スポーツの日"},
		{"JP", "2026-11-03", true, "文化の日"},
		{"JP", "2026-11-23", true, "勤労感謝の日"},
		{"JP", "2027-01-01", true, "元日"},
		{"JP", "2027-01-11", true, "成人の日"},
		{"JP", "2027-02-11", true, "建国記念の日"},
		{"JP", "2027-02-23", true, "天皇誕生日"},
		{"JP", "2027-03-21", true, "春分の日"},
		{"JP", "2027-03-22", true, "振替休日"},
		{"JP", "2027-04-29", true, "昭和の日"},
		{"JP", "2027-05-03", true, "憲法記念日"},
		{"JP", "2027-05-04", true, "みどりの日"},
		{"JP", "2027-05-05", true, "こどもの日"},
		{"JP", "2027-07-19", true, "海の日"},
		{"JP", "2027-08-11", true, "山の日"},
		{"JP", "2027-09-20", true, "敬老の日"},
		{"JP", "2027-09-23", true, "秋分の日"},
		{"JP", "2027-10-11", true, "スポーツの日"},
		{"JP", "2027-11-03", true, "文化の日"},
		{"JP", "2027-11-23", true, "勤労感謝の日"},

		// ===== SG 2026 & 2027 =====
		{"SG", "2026-01-01", true, "New Year's Day"},
		{"SG", "2026-02-17", true, "Chinese New Year"},
		{"SG", "2026-02-18", true, "Chinese New Year"},
		{"SG", "2026-03-21", true, "Hari Raya Puasa"},
		{"SG", "2026-04-03", true, "Good Friday"},
		{"SG", "2026-05-01", true, "Labour Day"},
		{"SG", "2026-05-27", true, "Hari Raya Haji"},
		{"SG", "2026-05-31", true, "Vesak Day"},
		{"SG", "2026-06-01", true, "Vesak Day (Observed)"},
		{"SG", "2026-08-09", true, "National Day"},
		{"SG", "2026-08-10", true, "National Day (Observed)"},
		{"SG", "2026-11-08", true, "Deepavali"},
		{"SG", "2026-11-09", true, "Deepavali (Observed)"},
		{"SG", "2026-12-25", true, "Christmas Day"},
		{"SG", "2027-01-01", true, "New Year's Day"},
		{"SG", "2027-02-06", true, "Chinese New Year"},
		{"SG", "2027-02-07", true, "Chinese New Year"},
		{"SG", "2027-02-08", true, "Chinese New Year (Observed)"},
		{"SG", "2027-03-10", true, "Hari Raya Puasa"},
		{"SG", "2027-03-26", true, "Good Friday"},
		{"SG", "2027-05-01", true, "Labour Day"},
		{"SG", "2027-05-17", true, "Hari Raya Haji"},
		{"SG", "2027-05-20", true, "Vesak Day"},
		{"SG", "2027-08-09", true, "National Day"},
		{"SG", "2027-10-29", true, "Deepavali"},
		{"SG", "2027-12-25", true, "Christmas Day"},

		// ===== HK 2026 & 2027 =====
		{"HK", "2026-01-01", true, "The first day of January"},
		{"HK", "2026-02-17", true, "Lunar New Year's Day"},
		{"HK", "2026-02-18", true, "The second day of Lunar New Year"},
		{"HK", "2026-02-19", true, "The third day of Lunar New Year"},
		{"HK", "2026-04-03", true, "Good Friday"},
		{"HK", "2026-04-04", true, "The day following Good Friday"},
		{"HK", "2026-04-06", true, "The day following Ching Ming Festival"},
		{"HK", "2026-04-07", true, "The day following Easter Monday"},
		{"HK", "2026-05-01", true, "Labour Day"},
		{"HK", "2026-05-25", true, "The day following Buddha's Birthday"},
		{"HK", "2026-06-19", true, "Tuen Ng Festival"},
		{"HK", "2026-07-01", true, "HKSAR Establishment Day"},
		{"HK", "2026-09-26", true, "The day following Mid-Autumn Festival"},
		{"HK", "2026-10-01", true, "National Day"},
		{"HK", "2026-10-19", true, "The day following Chung Yeung Festival"},
		{"HK", "2026-12-25", true, "Christmas Day"},
		{"HK", "2026-12-26", true, "The first weekday after Christmas Day"},
		{"HK", "2027-01-01", true, "The first day of January"},
		{"HK", "2027-02-06", true, "Lunar New Year's Day"},
		{"HK", "2027-02-08", true, "The third day of Lunar New Year"},
		{"HK", "2027-02-09", true, "The fourth day of Lunar New Year"},
		{"HK", "2027-03-26", true, "Good Friday"},
		{"HK", "2027-03-29", true, "Easter Monday"},
		{"HK", "2027-04-05", true, "Ching Ming Festival"},
		{"HK", "2027-05-01", true, "Labour Day"},
		{"HK", "2027-05-13", true, "The Birthday of the Buddha"},
		{"HK", "2027-06-09", true, "Tuen Ng Festival"},
		{"HK", "2027-07-01", true, "HKSAR Establishment Day"},
		{"HK", "2027-09-16", true, "The day following Mid-Autumn Festival"},
		{"HK", "2027-10-01", true, "National Day"},
		{"HK", "2027-10-08", true, "Chung Yeung Festival"},
		{"HK", "2027-12-25", true, "Christmas Day"},
		{"HK", "2027-12-27", true, "The first weekday after Christmas Day"},
	}
}

// SeedBuiltinHolidays idempotently populates the global (org_id IS NULL) 2026-2027 holiday
// calendar entries across CN/US/GB/DE/JP/SG/HK using PG17 UNIQUE NULLS NOT DISTINCT.
func SeedBuiltinHolidays(ctx context.Context, pool *pgxpool.Pool) error {
	if pool == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalidInput)
	}
	seeds := BuiltinHolidaySeeds2026_2027()

	tx, err := pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin holiday seed tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	batch := &pgx.Batch{}
	for _, s := range seeds {
		dt, err := time.Parse("2006-01-02", s.Date)
		if err != nil {
			return fmt.Errorf("invalid builtin holiday seed date %q: %w", s.Date, err)
		}
		batch.Queue(`
			INSERT INTO calendar_holidays (org_id, country_code, date, year, is_off_day, name, source)
			VALUES (NULL, $1, $2::date, $3, $4, $5, 'builtin')
			ON CONFLICT (org_id, country_code, date) DO NOTHING
		`, s.Country, s.Date, dt.Year(), s.IsOffDay, s.Name)
	}

	br := tx.SendBatch(ctx, batch)
	for i := 0; i < len(seeds); i++ {
		if _, err := br.Exec(); err != nil {
			_ = br.Close()
			return fmt.Errorf("seed builtin holiday[%d]: %w", i, err)
		}
	}
	if err := br.Close(); err != nil {
		return fmt.Errorf("close holiday seed batch: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit holiday seed tx: %w", err)
	}
	return nil
}

// ImportHolidays upserts holiday/makeup-workday entries for a country.
// When orgID is empty, entries apply to the global calendar (org_id IS NULL);
// when orgID is a valid UUID, entries act as organization-level overrides taking
// precedence over the global calendar without colliding on primary key.
func (s *Service) ImportHolidays(ctx context.Context, orgID, countryCode string, entries []HolidayEntry) (int, error) {
	if s == nil || s.pool == nil {
		return 0, fmt.Errorf("%w: database pool is not configured", ErrInvalidInput)
	}
	cc := normalizeCountryCode(countryCode)
	if cc == "" {
		return 0, fmt.Errorf("%w: country_code is required", ErrInvalidInput)
	}
	orgID = strings.TrimSpace(orgID)
	if orgID != "" {
		if _, err := uuid.Parse(orgID); err != nil {
			return 0, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
		}
	}
	if len(entries) == 0 {
		return 0, nil
	}

	type normalizedEntry struct {
		dateStr  string
		year     int
		isOffDay bool
		name     string
		source   string
	}
	parsed := make([]normalizedEntry, 0, len(entries))
	for i, e := range entries {
		dt, err := parseISODate(e.Date)
		if err != nil {
			return 0, fmt.Errorf("%w: entries[%d].date %q: %v", ErrInvalidInput, i, e.Date, err)
		}
		src := strings.TrimSpace(e.Source)
		if src == "" {
			src = "manual"
		}
		parsed = append(parsed, normalizedEntry{
			dateStr:  dt.Format("2006-01-02"),
			year:     dt.Year(),
			isOffDay: e.IsOffDay,
			name:     strings.TrimSpace(e.Name),
			source:   src,
		})
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, fmt.Errorf("workflows: begin import holidays tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	for _, e := range parsed {
		var orgArg any
		if orgID != "" {
			orgArg = orgID
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO calendar_holidays (org_id, country_code, date, year, is_off_day, name, source)
			VALUES ($1::uuid, $2, $3::date, $4, $5, $6, $7)
			ON CONFLICT (org_id, country_code, date) DO UPDATE SET
				year       = EXCLUDED.year,
				is_off_day = EXCLUDED.is_off_day,
				name       = EXCLUDED.name,
				source     = EXCLUDED.source
		`, orgArg, cc, e.dateStr, e.year, e.isOffDay, e.name, e.source); err != nil {
			return 0, fmt.Errorf("workflows: upsert holiday %s/%s: %w", cc, e.dateStr, err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return 0, fmt.Errorf("workflows: commit import holidays tx: %w", err)
	}
	return len(parsed), nil
}

// ImportICS parses an RFC 5545 iCalendar (.ics) document and imports all VEVENT
// date spans into calendar_holidays for the given orgID (optional) and countryCode.
// Multi-day all-day events (DTSTART..DTEND exclusive) are expanded day-by-day.
// Makeup workdays can be annotated via `X-FDBASE-IS-OFF-DAY:FALSE` or summary keywords
// such as "补班" / "调休上班" / "makeup workday".
func (s *Service) ImportICS(ctx context.Context, orgID, countryCode, icsText string) (int, error) {
	entries, err := ParseICSHolidays(icsText)
	if err != nil {
		return 0, err
	}
	return s.ImportHolidays(ctx, orgID, countryCode, entries)
}

// ParseICSHolidays extracts HolidayEntry items from raw RFC 5545 ICS content.
func ParseICSHolidays(icsText string) ([]HolidayEntry, error) {
	if strings.TrimSpace(icsText) == "" {
		return nil, fmt.Errorf("%w: empty ICS content", ErrInvalidInput)
	}

	// RFC 5545 line unfolding: CRLF or LF followed by single space/tab continues previous line.
	normalized := strings.ReplaceAll(icsText, "\r\n", "\n")
	rawLines := strings.Split(normalized, "\n")
	lines := make([]string, 0, len(rawLines))
	for _, line := range rawLines {
		if len(line) > 0 && (line[0] == ' ' || line[0] == '\t') && len(lines) > 0 {
			lines[len(lines)-1] += line[1:]
		} else {
			lines = append(lines, line)
		}
	}

	var (
		inEvent    bool
		dtStart    time.Time
		hasStart   bool
		dtEnd      time.Time
		hasEnd     bool
		summary    string
		explicit   *bool
		entries    []HolidayEntry
	)

	resetEvent := func() {
		dtStart = time.Time{}
		hasStart = false
		dtEnd = time.Time{}
		hasEnd = false
		summary = ""
		explicit = nil
	}

	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		upper := strings.ToUpper(trimmed)
		if upper == "BEGIN:VEVENT" {
			inEvent = true
			resetEvent()
			continue
		}
		if upper == "END:VEVENT" {
			if inEvent && hasStart {
				isOffDay := true
				if explicit != nil {
					isOffDay = *explicit
				} else if isMakeupWorkdaySummary(summary) {
					isOffDay = false
				}

				endDay := dtStart.AddDate(0, 0, 1)
				if hasEnd && dtEnd.After(dtStart) {
					endDay = dtEnd
				}
				// Guard against malformed huge multi-year ranges.
				maxDays := 60
				for cur, count := dtStart, 0; cur.Before(endDay) && count < maxDays; cur, count = cur.AddDate(0, 0, 1), count+1 {
					entries = append(entries, HolidayEntry{
						Date:     cur.Format("2006-01-02"),
						IsOffDay: isOffDay,
						Name:     summary,
						Source:   "ics",
					})
				}
			}
			inEvent = false
			resetEvent()
			continue
		}
		if !inEvent {
			continue
		}

		colonIdx := strings.IndexByte(trimmed, ':')
		if colonIdx <= 0 {
			continue
		}
		propPart := strings.ToUpper(trimmed[:colonIdx])
		valPart := strings.TrimSpace(trimmed[colonIdx+1:])
		propName := propPart
		if semi := strings.IndexByte(propPart, ';'); semi >= 0 {
			propName = propPart[:semi]
		}

		switch propName {
		case "DTSTART":
			if d, err := parseICSDate(valPart); err == nil {
				dtStart = d
				hasStart = true
			}
		case "DTEND":
			if d, err := parseICSDate(valPart); err == nil {
				dtEnd = d
				hasEnd = true
			}
		case "SUMMARY":
			summary = unescapeICSText(valPart)
		case "X-FDBASE-IS-OFF-DAY", "X-IS-OFF-DAY":
			v := strings.EqualFold(valPart, "true") || valPart == "1"
			explicit = &v
		}
	}

	if len(entries) == 0 {
		return nil, fmt.Errorf("%w: no valid VEVENT entries found in ICS", ErrInvalidInput)
	}
	return entries, nil
}

func parseICSDate(raw string) (time.Time, error) {
	raw = strings.TrimSpace(raw)
	if len(raw) >= 8 {
		// Handles YYYYMMDD, YYYYMMDDTHHMMSS, YYYYMMDDTHHMMSSZ
		if d, err := time.Parse("20060102", raw[:8]); err == nil {
			return d.UTC(), nil
		}
	}
	if len(raw) >= 10 {
		if d, err := time.Parse("2006-01-02", raw[:10]); err == nil {
			return d.UTC(), nil
		}
	}
	return time.Time{}, fmt.Errorf("unsupported ICS date %q", raw)
}

func unescapeICSText(s string) string {
	r := strings.NewReplacer(`\,`, ",", `\;`, ";", `\n`, " ", `\N`, " ", `\\`, `\`)
	return strings.TrimSpace(r.Replace(s))
}

func isMakeupWorkdaySummary(summary string) bool {
	lower := strings.ToLower(summary)
	return strings.Contains(summary, "补班") ||
		strings.Contains(summary, "调休上班") ||
		strings.Contains(lower, "makeup workday") ||
		strings.Contains(lower, "working weekend") ||
		strings.Contains(lower, "workday")
}

// IsWorkday reports whether `date` is a working day for the specified organization and country.
// Precedence:
//  1. Organization override row (`org_id = $1 AND country_code = $2 AND date = $3`)
//  2. Global calendar row (`org_id IS NULL AND country_code = $2 AND date = $3`)
//  3. Default Monday–Friday weekday check when no calendar entry exists.
func (s *Service) IsWorkday(ctx context.Context, orgID, countryCode string, date time.Time) (bool, error) {
	res, err := s.CheckHoliday(ctx, orgID, countryCode, date)
	if err != nil {
		return false, err
	}
	return res.IsWorkday, nil
}

// CheckHoliday resolves the detailed workday/holiday status for a given date, country, and optional orgID.
func (s *Service) CheckHoliday(ctx context.Context, orgID, countryCode string, date time.Time) (HolidayCheckResult, error) {
	if s == nil || s.pool == nil {
		return HolidayCheckResult{}, fmt.Errorf("%w: database pool is not configured", ErrInvalidInput)
	}
	cc := normalizeCountryCode(countryCode)
	orgID = strings.TrimSpace(orgID)
	if orgID != "" {
		if _, err := uuid.Parse(orgID); err != nil {
			return HolidayCheckResult{}, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
		}
	}

	dateStr := date.Format("2006-01-02")
	res := HolidayCheckResult{
		Date:        dateStr,
		CountryCode: cc,
		OrgID:       orgID,
	}

	if cc != "" {
		var (
			isOffDay    bool
			name        string
			source      string
			orgOverride bool
		)
		var err error
		if orgID != "" {
			err = s.pool.QueryRow(ctx, `
				SELECT is_off_day, name, source, (org_id IS NOT NULL) AS org_override
				FROM calendar_holidays
				WHERE country_code = $1
				  AND date = $2::date
				  AND (org_id = $3::uuid OR org_id IS NULL)
				ORDER BY (org_id IS NOT NULL) DESC
				LIMIT 1
			`, cc, dateStr, orgID).Scan(&isOffDay, &name, &source, &orgOverride)
		} else {
			err = s.pool.QueryRow(ctx, `
				SELECT is_off_day, name, source, false AS org_override
				FROM calendar_holidays
				WHERE country_code = $1
				  AND date = $2::date
				  AND org_id IS NULL
				LIMIT 1
			`, cc, dateStr).Scan(&isOffDay, &name, &source, &orgOverride)
		}

		if err == nil {
			res.IsOffDay = isOffDay
			res.IsWorkday = !isOffDay
			res.HolidayName = name
			res.Source = source
			res.OrgOverride = orgOverride
			return res, nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return HolidayCheckResult{}, fmt.Errorf("workflows: query calendar_holidays: %w", err)
		}
	}

	// Fallback: Monday through Friday are workdays; Saturday and Sunday are off-days.
	wd := date.Weekday()
	isWeekday := wd != time.Saturday && wd != time.Sunday
	res.IsWorkday = isWeekday
	res.IsOffDay = !isWeekday
	res.Source = "weekday_default"
	return res, nil
}

// NextScheduledRun computes the next valid execution timestamp (returned in UTC) strictly after `from`
// according to `sched.CronExpr`, `sched.Timezone`, `sched.WorkdaysOnly`, and `sched.HolidayCountry`.
func (s *Service) NextScheduledRun(ctx context.Context, orgID string, sched WorkflowSchedule, from time.Time) (time.Time, error) {
	spec, err := parseCronExpr(sched.CronExpr)
	if err != nil {
		return time.Time{}, err
	}

	tzName := strings.TrimSpace(sched.Timezone)
	if tzName == "" {
		tzName = "UTC"
	}
	loc, err := time.LoadLocation(tzName)
	if err != nil {
		return time.Time{}, fmt.Errorf("%w: invalid timezone %q: %v", ErrInvalidInput, tzName, err)
	}

	// Start searching from the next whole minute in the schedule's timezone.
	cur := from.In(loc).Truncate(time.Minute).Add(time.Minute)
	limit := cur.AddDate(2, 0, 0) // up to 2 years lookahead (handles leap days / long holiday spans)

	workdayCache := make(map[string]bool)
	country := normalizeCountryCode(sched.HolidayCountry)

	for cur.Before(limit) {
		if !spec.months[int(cur.Month())] {
			// Advance to the 1st of next month at 00:00.
			cur = time.Date(cur.Year(), cur.Month()+1, 1, 0, 0, 0, 0, loc)
			continue
		}

		if !spec.matchesDay(cur) {
			cur = time.Date(cur.Year(), cur.Month(), cur.Day()+1, 0, 0, 0, 0, loc)
			continue
		}

		if sched.WorkdaysOnly {
			dayKey := cur.Format("2006-01-02")
			isWD, ok := workdayCache[dayKey]
			if !ok {
				if s == nil || s.pool == nil {
					wd := cur.Weekday()
					isWD = wd != time.Saturday && wd != time.Sunday
				} else {
					isWD, err = s.IsWorkday(ctx, orgID, country, cur)
					if err != nil {
						return time.Time{}, err
					}
				}
				workdayCache[dayKey] = isWD
			}
			if !isWD {
				cur = time.Date(cur.Year(), cur.Month(), cur.Day()+1, 0, 0, 0, 0, loc)
				continue
			}
		}

		if !spec.hours[cur.Hour()] {
			cur = time.Date(cur.Year(), cur.Month(), cur.Day(), cur.Hour()+1, 0, 0, 0, loc)
			continue
		}

		if !spec.minutes[cur.Minute()] {
			cur = cur.Add(time.Minute)
			continue
		}

		return cur.UTC(), nil
	}

	return time.Time{}, fmt.Errorf("%w: no matching schedule slot found within 2 years for %q", ErrInvalidCron, sched.CronExpr)
}

// PreviewSchedule computes the next N upcoming trigger slots (default 3, max 10) for a cron/timezone/holiday
// schedule without mutating database state, plus any statutory or org-override off-days skipped in the next 14 days.
func (s *Service) PreviewSchedule(ctx context.Context, orgID string, in SchedulePreviewInput) (SchedulePreviewResult, error) {
	cronExpr := strings.TrimSpace(in.CronExpr)
	if cronExpr == "" {
		return SchedulePreviewResult{}, fmt.Errorf("%w: cron_expr is required", ErrInvalidInput)
	}
	if _, err := parseCronExpr(cronExpr); err != nil {
		return SchedulePreviewResult{}, err
	}

	tzName := strings.TrimSpace(in.Timezone)
	if tzName == "" {
		tzName = "UTC"
	}
	loc, err := time.LoadLocation(tzName)
	if err != nil {
		return SchedulePreviewResult{}, fmt.Errorf("%w: invalid timezone %q: %v", ErrInvalidInput, tzName, err)
	}

	count := in.Count
	if count <= 0 {
		count = 3
	}
	if count > 10 {
		count = 10
	}

	country := normalizeCountryCode(in.HolidayCountry)
	sched := WorkflowSchedule{
		CronExpr:       cronExpr,
		Timezone:       tzName,
		HolidayCountry: country,
		WorkdaysOnly:   in.WorkdaysOnly,
		Enabled:        true,
	}

	now := s.now()
	cursor := now
	occurrences := make([]SchedulePreviewSlot, 0, count)
	nextRuns := make([]string, 0, count)

	for i := 0; i < count; i++ {
		nextAt, err := s.NextScheduledRun(ctx, orgID, sched, cursor)
		if err != nil {
			return SchedulePreviewResult{}, err
		}
		localAt := nextAt.In(loc)
		slot := SchedulePreviewSlot{
			RunAt:     nextAt,
			LocalTime: localAt.Format("2006-01-02 15:04"),
			Date:      localAt.Format("2006-01-02"),
			Weekday:   localAt.Weekday().String(),
			IsWorkday: true,
		}
		if s != nil && s.pool != nil {
			if hc, hcErr := s.CheckHoliday(ctx, orgID, country, localAt); hcErr == nil {
				slot.IsWorkday = hc.IsWorkday
				slot.HolidayName = hc.HolidayName
				slot.OrgOverride = hc.OrgOverride
				slot.Source = hc.Source
				if hc.HolidayName != "" && hc.IsWorkday {
					slot.Adjusted = true
					slot.Note = hc.HolidayName
				}
			}
		} else {
			wd := localAt.Weekday()
			slot.IsWorkday = wd != time.Saturday && wd != time.Sunday
			slot.Source = "weekday_default"
		}
		// Record any named holidays skipped between previous cursor day and this occurrence day.
		if in.WorkdaysOnly && country != "" && s != nil && s.pool != nil {
			startDay := cursor.In(loc)
			endDay := localAt
			for d := time.Date(startDay.Year(), startDay.Month(), startDay.Day(), 0, 0, 0, 0, loc); d.Before(time.Date(endDay.Year(), endDay.Month(), endDay.Day(), 0, 0, 0, 0, loc)); d = d.AddDate(0, 0, 1) {
				if hc, hcErr := s.CheckHoliday(ctx, orgID, country, d); hcErr == nil && hc.IsOffDay && (hc.HolidayName != "" || hc.OrgOverride) {
					slot.SkippedHolidays = append(slot.SkippedHolidays, SchedulePreviewSkippedHoliday{
						Date:   hc.Date,
						Name:   hc.HolidayName,
						Reason: hc.Source,
					})
					slot.Adjusted = true
				}
			}
		}
		occurrences = append(occurrences, slot)
		nextRuns = append(nextRuns, nextAt.UTC().Format(time.RFC3339))
		cursor = nextAt
	}

	skipped := make([]HolidayCheckResult, 0)
	if in.WorkdaysOnly && country != "" && s != nil && s.pool != nil {
		dayStart := now.In(loc)
		for offset := 0; offset < 14; offset++ {
			cand := dayStart.AddDate(0, 0, offset)
			hc, hcErr := s.CheckHoliday(ctx, orgID, country, cand)
			if hcErr != nil {
				continue
			}
			// Report named holidays (or org overrides) that will be skipped.
			if hc.IsOffDay && (hc.HolidayName != "" || hc.OrgOverride) {
				skipped = append(skipped, hc)
			}
		}
	}

	return SchedulePreviewResult{
		Valid:           true,
		CronExpr:        cronExpr,
		Timezone:        tzName,
		HolidayCountry:  country,
		WorkdaysOnly:    in.WorkdaysOnly,
		NextRuns:        nextRuns,
		Occurrences:     occurrences,
		SkippedHolidays: skipped,
	}, nil
}

func normalizeCountryCode(cc string) string {
	return strings.ToUpper(strings.TrimSpace(cc))
}

func parseISODate(raw string) (time.Time, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return time.Time{}, errors.New("date is empty")
	}
	dt, err := time.Parse("2006-01-02", raw)
	if err != nil {
		return time.Time{}, fmt.Errorf("expected YYYY-MM-DD: %w", err)
	}
	return dt.UTC(), nil
}

// --- Zero-dependency standard 5-field Cron parser ---

type cronSpec struct {
	minutes [60]bool
	hours   [24]bool
	doms    [32]bool // 1..31
	months  [13]bool // 1..12
	dows    [7]bool  // 0=Sun..6=Sat
	domAny  bool
	dowAny  bool
}

func (c *cronSpec) matchesDay(t time.Time) bool {
	domMatch := c.doms[t.Day()]
	dowMatch := c.dows[int(t.Weekday())]
	// Standard Vixie cron semantics: when both DOM and DOW are restricted, either matches;
	// when one is wildcard, the other restricts.
	if !c.domAny && !c.dowAny {
		return domMatch || dowMatch
	}
	return domMatch && dowMatch
}

func parseCronExpr(expr string) (*cronSpec, error) {
	expr = strings.TrimSpace(expr)
	switch strings.ToLower(expr) {
	case "@hourly":
		expr = "0 * * * *"
	case "@daily", "@midnight":
		expr = "0 0 * * *"
	case "@weekly":
		expr = "0 0 * * 0"
	case "@monthly":
		expr = "0 0 1 * *"
	}

	fields := strings.Fields(expr)
	if len(fields) != 5 {
		return nil, fmt.Errorf("%w: expected 5 fields (min hour dom month dow), got %d in %q", ErrInvalidCron, len(fields), expr)
	}

	spec := &cronSpec{
		domAny: fields[2] == "*",
		dowAny: fields[4] == "*",
	}

	if err := parseCronField(fields[0], 0, 59, spec.minutes[:], false); err != nil {
		return nil, fmt.Errorf("%w: minute field %q: %v", ErrInvalidCron, fields[0], err)
	}
	if err := parseCronField(fields[1], 0, 23, spec.hours[:], false); err != nil {
		return nil, fmt.Errorf("%w: hour field %q: %v", ErrInvalidCron, fields[1], err)
	}
	if err := parseCronField(fields[2], 1, 31, spec.doms[:], false); err != nil {
		return nil, fmt.Errorf("%w: day-of-month field %q: %v", ErrInvalidCron, fields[2], err)
	}
	if err := parseCronField(fields[3], 1, 12, spec.months[:], false); err != nil {
		return nil, fmt.Errorf("%w: month field %q: %v", ErrInvalidCron, fields[3], err)
	}
	if err := parseCronField(fields[4], 0, 7, spec.dows[:], true); err != nil {
		return nil, fmt.Errorf("%w: day-of-week field %q: %v", ErrInvalidCron, fields[4], err)
	}
	return spec, nil
}

func parseCronField(field string, minVal, maxVal int, target []bool, isDOW bool) error {
	parts := strings.Split(field, ",")
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" {
			return errors.New("empty list element")
		}
		step := 1
		rangePart := part
		if slashIdx := strings.IndexByte(part, '/'); slashIdx >= 0 {
			rangePart = part[:slashIdx]
			stepStr := part[slashIdx+1:]
			n, err := strconv.Atoi(stepStr)
			if err != nil || n <= 0 {
				return fmt.Errorf("invalid step %q", stepStr)
			}
			step = n
		}

		var start, end int
		switch {
		case rangePart == "*" || rangePart == "?":
			start = minVal
			end = maxVal
			if isDOW {
				end = 6
			}
		case strings.Contains(rangePart, "-"):
			bounds := strings.Split(rangePart, "-")
			if len(bounds) != 2 {
				return fmt.Errorf("invalid range %q", rangePart)
			}
			a, err := strconv.Atoi(bounds[0])
			if err != nil {
				return fmt.Errorf("invalid range start %q", bounds[0])
			}
			b, err := strconv.Atoi(bounds[1])
			if err != nil {
				return fmt.Errorf("invalid range end %q", bounds[1])
			}
			if a < minVal || b > maxVal || a > b {
				return fmt.Errorf("range %d-%d out of bounds [%d,%d]", a, b, minVal, maxVal)
			}
			start, end = a, b
		default:
			v, err := strconv.Atoi(rangePart)
			if err != nil {
				return fmt.Errorf("invalid value %q", rangePart)
			}
			if v < minVal || v > maxVal {
				return fmt.Errorf("value %d out of bounds [%d,%d]", v, minVal, maxVal)
			}
			start = v
			if strings.Contains(part, "/") {
				end = maxVal
				if isDOW {
					end = 6
				}
			} else {
				end = v
			}
		}

		for v := start; v <= end; v += step {
			idx := v
			if isDOW && idx == 7 {
				idx = 0
			}
			if idx >= 0 && idx < len(target) {
				target[idx] = true
			}
		}
	}
	return nil
}
