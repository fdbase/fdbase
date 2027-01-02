//! Pure domain validation, normalization, and timezone helpers for `fdbase-mod-calendar`.

use std::collections::HashSet;

use chrono::{
    DateTime, Duration, FixedOffset, LocalResult, NaiveDate, NaiveDateTime, NaiveTime, Offset,
    SecondsFormat, TimeZone, Utc,
};
use chrono_tz::Tz;
use fdbase_proto::AppError;
use fdbase_proto::dto::calendar::CalendarEventTransparency;

pub const DEFAULT_CALENDAR_COLOR: &str = "accent";
pub const DEFAULT_TIMEZONE: &str = "UTC";
pub const MAX_CALENDAR_NAME_LEN: usize = 120;
pub const MAX_CALENDAR_DESC_LEN: usize = 2_000;
pub const MAX_COLOR_LEN: usize = 32;
pub const MAX_TIMEZONE_LEN: usize = 64;

pub const MAX_EVENT_TITLE_LEN: usize = 240;
pub const MAX_EVENT_DESC_LEN: usize = 20_000;
pub const MAX_EVENT_LOCATION_LEN: usize = 500;
pub const MAX_ATTENDEES: usize = 200;
pub const MAX_ATTENDEE_LEN: usize = 256;
pub const MAX_LINKED_URIS: usize = 50;
pub const MAX_URI_LEN: usize = 1_024;
pub const MAX_EXDATES: usize = 500;
pub const MAX_ICS_BYTES: usize = 2 * 1024 * 1024;

pub const DEFAULT_LIST_LIMIT: i64 = 500;
pub const MAX_EXPANSION_CANDIDATES: i64 = 2_000;
pub const MAX_EXPORT_LIMIT: i64 = 5_000;
pub const MAX_SEARCH_LIMIT: i64 = 100;
pub const DEFAULT_SEARCH_LIMIT: i64 = 20;
pub const MAX_OCCURRENCES_PER_EVENT: usize = 500;
pub const MAX_TOTAL_OCCURRENCES: usize = 2_000;

/// Resolved calendar timezone supporting both full IANA DST rules (`chrono_tz::Tz`)
/// and explicit fixed UTC offsets (`+08:00`, `UTC-5`, etc.).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CalendarTimezone {
    Iana(Tz),
    Fixed(FixedOffset),
}

impl CalendarTimezone {
    /// Returns the UTC timezone.
    #[must_use]
    pub const fn utc() -> Self {
        Self::Iana(chrono_tz::UTC)
    }

    /// Converts a UTC instant to its local wall-clock [`NaiveDateTime`] in this timezone.
    #[must_use]
    pub fn local_datetime(self, dt: DateTime<Utc>) -> NaiveDateTime {
        match self {
            Self::Iana(tz) => dt.with_timezone(&tz).naive_local(),
            Self::Fixed(offset) => dt.with_timezone(&offset).naive_local(),
        }
    }

    /// Converts a UTC instant to its local [`NaiveDate`] in this timezone.
    #[must_use]
    pub fn local_date(self, dt: DateTime<Utc>) -> NaiveDate {
        self.local_datetime(dt).date()
    }

    /// Converts a UTC instant to its local [`NaiveTime`] in this timezone.
    #[must_use]
    pub fn local_time(self, dt: DateTime<Utc>) -> NaiveTime {
        self.local_datetime(dt).time()
    }

    /// Returns the effective [`FixedOffset`] of this timezone at a given UTC instant.
    #[must_use]
    pub fn offset_at(self, dt: DateTime<Utc>) -> FixedOffset {
        match self {
            Self::Iana(tz) => dt.with_timezone(&tz).offset().fix(),
            Self::Fixed(offset) => offset,
        }
    }

    /// Converts a local wall-clock [`NaiveDateTime`] into UTC with RFC 5545 §3.3.5 DST semantics:
    /// - Unique local times map directly.
    /// - Ambiguous fall-back times pick the earliest occurrence.
    /// - Non-existent spring-forward gap times shift forward by the pre-transition offset delta.
    #[must_use]
    pub fn local_to_utc(self, naive: NaiveDateTime) -> Option<DateTime<Utc>> {
        match self {
            Self::Fixed(offset) => offset
                .from_local_datetime(&naive)
                .earliest()
                .map(|dt| dt.with_timezone(&Utc)),
            Self::Iana(tz) => match tz.from_local_datetime(&naive) {
                LocalResult::Single(dt) => Some(dt.with_timezone(&Utc)),
                LocalResult::Ambiguous(early, _) => Some(early.with_timezone(&Utc)),
                LocalResult::None => {
                    let before = naive - Duration::hours(2);
                    let pre_offset = tz
                        .from_local_datetime(&before)
                        .earliest()
                        .map(|dt| dt.offset().fix())?;
                    pre_offset
                        .from_local_datetime(&naive)
                        .single()
                        .map(|dt| dt.with_timezone(&Utc))
                }
            },
        }
    }
}

/// Parses a timezone string into a [`CalendarTimezone`], accepting `UTC`/`GMT`/`Z`,
/// fixed UTC offsets (`+08:00`, `-05:00`, `UTC-5`, `GMT+0530`), common Windows TZIDs
/// (e.g. `China Standard Time`, `Pacific Standard Time`, `(UTC+08:00) Beijing`), and any valid
/// IANA zone.
pub fn parse_timezone(raw: &str) -> Result<CalendarTimezone, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("UTC")
        || trimmed.eq_ignore_ascii_case("GMT")
        || trimmed.eq_ignore_ascii_case("Z")
    {
        return Ok(CalendarTimezone::utc());
    }

    if let Some(parsed) = parse_fixed_offset(trimmed) {
        return Ok(CalendarTimezone::Fixed(parsed));
    }

    if let Ok(tz) = trimmed.parse::<Tz>() {
        return Ok(CalendarTimezone::Iana(tz));
    }

    if let Some(canonical) = normalize_windows_or_display_timezone(trimmed) {
        if canonical.eq_ignore_ascii_case("UTC") {
            return Ok(CalendarTimezone::utc());
        }
        if let Ok(tz) = canonical.parse::<Tz>() {
            return Ok(CalendarTimezone::Iana(tz));
        }
        if let Some(offset) = parse_fixed_offset(&canonical) {
            return Ok(CalendarTimezone::Fixed(offset));
        }
    }

    Err(AppError::BadRequest(format!(
        "unknown or invalid timezone '{trimmed}'"
    )))
}

/// Maps common Outlook/Exchange Windows TZIDs or parenthesized display strings
/// (e.g. `China Standard Time`, `(UTC+08:00) Beijing`) to a canonical IANA zone or fixed offset.
#[must_use]
pub fn normalize_windows_or_display_timezone(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        return None;
    }

    if let Some(iana) = map_windows_tzid(trimmed) {
        return Some(iana.to_string());
    }

    // Handle parenthesized Outlook display names such as "(UTC+08:00) Beijing" or
    // "(GMT-08:00) Pacific Time (US & Canada)".
    if let Some(rest) = trimmed.strip_prefix('(')
        && let Some((offset_part, name_part)) = rest.split_once(')')
    {
        let label = name_part.trim();
        if !label.is_empty() {
            if let Some(iana) = map_windows_tzid(label) {
                return Some(iana.to_string());
            }
            if let Ok(tz) = label.parse::<Tz>() {
                return Some(tz.name().to_string());
            }
        }
        if let Some(offset) = parse_fixed_offset(offset_part.trim()) {
            return Some(format_fixed_offset(offset));
        }
    }

    // Handle slash-prefixed global registry TZIDs such as "/freeassociation.sourceforge.net/Asia/Shanghai".
    if let Some(stripped) = trimmed.strip_prefix('/') {
        if let Ok(tz) = stripped.parse::<Tz>() {
            return Some(tz.name().to_string());
        }
        let segments: Vec<&str> = stripped.split('/').collect();
        if segments.len() >= 2 {
            let tail2 = format!(
                "{}/{}",
                segments[segments.len() - 2],
                segments[segments.len() - 1]
            );
            if let Ok(tz) = tail2.parse::<Tz>() {
                return Some(tz.name().to_string());
            }
        }
        if segments.len() >= 3 {
            let tail3 = format!(
                "{}/{}/{}",
                segments[segments.len() - 3],
                segments[segments.len() - 2],
                segments[segments.len() - 1]
            );
            if let Ok(tz) = tail3.parse::<Tz>() {
                return Some(tz.name().to_string());
            }
        }
    }

    None
}

/// Formats a [`FixedOffset`] as canonical `±HH:MM` (or `"UTC"` when zero).
#[must_use]
pub fn format_fixed_offset(offset: FixedOffset) -> String {
    let total_secs = offset.local_minus_utc();
    if total_secs == 0 {
        return DEFAULT_TIMEZONE.to_string();
    }
    let sign = if total_secs < 0 { '-' } else { '+' };
    let abs_secs = total_secs.unsigned_abs();
    let hours = abs_secs / 3600;
    let mins = (abs_secs % 3600) / 60;
    format!("{sign}{hours:02}:{mins:02}")
}

fn map_windows_tzid(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "utc"
        | "coordinated universal time"
        | "universal coordinated time"
        | "etc/utc"
        | "etc/gmt" => Some("UTC"),
        "china standard time"
        | "china"
        | "beijing"
        | "beijing, chongqing, hong kong sar, urumqi"
        | "beijing, chongqing, hong kong, urumqi" => Some("Asia/Shanghai"),
        "taipei standard time" | "taipei" => Some("Asia/Taipei"),
        "singapore standard time" | "malay peninsula standard time" | "kuala lumpur, singapore" => {
            Some("Asia/Singapore")
        }
        "tokyo standard time" | "tokyo" | "osaka, sapporo, tokyo" | "japan" => Some("Asia/Tokyo"),
        "korea standard time" | "korea" | "seoul" => Some("Asia/Seoul"),
        "india standard time" | "india" => Some("Asia/Kolkata"),
        "se asia standard time" | "bangkok, hanoi, jakarta" => Some("Asia/Bangkok"),
        "arabian standard time" | "abu dhabi, muscat" => Some("Asia/Dubai"),
        "arab standard time" | "kuwait, riyadh" => Some("Asia/Riyadh"),
        "israel standard time" | "jerusalem" => Some("Asia/Jerusalem"),
        "pacific standard time" | "pacific time (us & canada)" | "pacific time (us and canada)" => {
            Some("America/Los_Angeles")
        }
        "pacific standard time (mexico)" => Some("America/Tijuana"),
        "mountain standard time"
        | "mountain time (us & canada)"
        | "mountain time (us and canada)" => Some("America/Denver"),
        "us mountain standard time" | "arizona" => Some("America/Phoenix"),
        "central standard time" | "central time (us & canada)" | "central time (us and canada)" => {
            Some("America/Chicago")
        }
        "central standard time (mexico)" => Some("America/Mexico_City"),
        "eastern standard time" | "eastern time (us & canada)" | "eastern time (us and canada)" => {
            Some("America/New_York")
        }
        "us eastern standard time" | "indiana (east)" => Some("America/Indiana/Indianapolis"),
        "atlantic standard time" | "atlantic time (canada)" => Some("America/Halifax"),
        "newfoundland standard time" => Some("America/St_Johns"),
        "alaskan standard time" | "alaska" => Some("America/Anchorage"),
        "hawaiian standard time" | "hawaii" => Some("Pacific/Honolulu"),
        "gmt standard time" | "dublin, edinburgh, lisbon, london" => Some("Europe/London"),
        "greenwich standard time" => Some("Atlantic/Reykjavik"),
        "w. europe standard time" | "amsterdam, berlin, bern, rome, stockholm, vienna" => {
            Some("Europe/Berlin")
        }
        "romance standard time" | "brussels, copenhagen, madrid, paris" => Some("Europe/Paris"),
        "central europe standard time" => Some("Europe/Budapest"),
        "central european standard time" => Some("Europe/Warsaw"),
        "e. europe standard time" => Some("Europe/Chisinau"),
        "fle standard time" => Some("Europe/Kyiv"),
        "gtb standard time" => Some("Europe/Bucharest"),
        "russian standard time" | "moscow, st. petersburg, volgograd" => Some("Europe/Moscow"),
        "turkey standard time" => Some("Europe/Istanbul"),
        "aus eastern standard time" | "canberra, melbourne, sydney" => Some("Australia/Sydney"),
        "e. australia standard time" | "brisbane" => Some("Australia/Brisbane"),
        "cen. australia standard time" | "adelaide" => Some("Australia/Adelaide"),
        "aus central standard time" | "darwin" => Some("Australia/Darwin"),
        "w. australia standard time" | "perth" => Some("Australia/Perth"),
        "tasmania standard time" | "hobart" => Some("Australia/Hobart"),
        "new zealand standard time" | "auckland, wellington" => Some("Pacific/Auckland"),
        "e. south america standard time" | "brasilia" => Some("America/Sao_Paulo"),
        "argentina standard time" | "buenos aires" => Some("America/Argentina/Buenos_Aires"),
        "sa pacific standard time" => Some("America/Bogota"),
        "south africa standard time" => Some("Africa/Johannesburg"),
        "egypt standard time" => Some("Africa/Cairo"),
        "e. africa standard time" => Some("Africa/Nairobi"),
        _ => None,
    }
}

/// Resolves a timezone string into a [`CalendarTimezone`], falling back to UTC if unrecognized.
#[must_use]
pub fn resolve_timezone(tz: &str) -> CalendarTimezone {
    parse_timezone(tz).unwrap_or_else(|_| CalendarTimezone::utc())
}

/// Resolves a timezone string into its current [`FixedOffset`], falling back to UTC (`+00:00`).
#[must_use]
pub fn resolve_timezone_offset(tz: &str) -> FixedOffset {
    resolve_timezone(tz).offset_at(Utc::now())
}

/// Validates and trims a calendar name.
pub fn validate_calendar_name(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("calendar name cannot be empty".into()));
    }
    if trimmed.chars().count() > MAX_CALENDAR_NAME_LEN {
        return Err(AppError::BadRequest(format!(
            "calendar name exceeds {MAX_CALENDAR_NAME_LEN} characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates and trims a calendar description.
pub fn validate_calendar_description(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.chars().count() > MAX_CALENDAR_DESC_LEN {
        return Err(AppError::BadRequest(format!(
            "calendar description exceeds {MAX_CALENDAR_DESC_LEN} characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates a calendar color token or hex string, defaulting to `accent` when blank.
pub fn validate_color(raw: Option<&str>) -> Result<String, AppError> {
    let Some(raw) = raw else {
        return Ok(DEFAULT_CALENDAR_COLOR.to_string());
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(DEFAULT_CALENDAR_COLOR.to_string());
    }
    if trimmed.chars().count() > MAX_COLOR_LEN {
        return Err(AppError::BadRequest(format!(
            "calendar color exceeds {MAX_COLOR_LEN} characters"
        )));
    }
    if trimmed.chars().any(|ch| ch.is_control()) {
        return Err(AppError::BadRequest(
            "calendar color contains invalid control characters".into(),
        ));
    }
    Ok(trimmed.to_string())
}

/// Validates a timezone identifier (valid IANA zone, `UTC`/`GMT`/`Z`, fixed UTC offset,
/// or recognized Windows/display TZID normalized to IANA/offset), defaulting to `UTC` when blank.
/// Rejects unrecognized timezone strings.
pub fn validate_timezone(raw: Option<&str>) -> Result<String, AppError> {
    let Some(raw) = raw else {
        return Ok(DEFAULT_TIMEZONE.to_string());
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(DEFAULT_TIMEZONE.to_string());
    }

    if let Some(normalized) = normalize_windows_or_display_timezone(trimmed) {
        let _ = parse_timezone(&normalized)?;
        return Ok(normalized);
    }

    if trimmed.chars().count() > MAX_TIMEZONE_LEN {
        return Err(AppError::BadRequest(format!(
            "timezone exceeds {MAX_TIMEZONE_LEN} characters"
        )));
    }
    if !trimmed
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '/' | '_' | '-' | '+' | ':'))
    {
        return Err(AppError::BadRequest(format!(
            "invalid timezone identifier '{trimmed}'"
        )));
    }
    let _ = parse_timezone(trimmed)?;
    Ok(trimmed.to_string())
}

/// Validates a raw transparency value string into [`CalendarEventTransparency`].
pub fn validate_transparency(raw: &str) -> Result<CalendarEventTransparency, AppError> {
    raw.parse::<CalendarEventTransparency>()
}

/// Validates, canonicalizes, and deduplicates excluded recurrence dates/timestamps (`exdates`).
/// Accepts ISO calendar dates (`YYYY-MM-DD`) and RFC 3339 timestamps (normalized to UTC `...Z`).
pub fn validate_exdates(raw: Vec<String>) -> Result<Vec<String>, AppError> {
    if raw.len() > MAX_EXDATES {
        return Err(AppError::BadRequest(format!(
            "exdates count exceeds maximum of {MAX_EXDATES}"
        )));
    }
    let mut seen = HashSet::with_capacity(raw.len());
    let mut out = Vec::with_capacity(raw.len());
    for item in raw {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        let canonical = if trimmed.len() == 10
            && let Ok(date) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d")
        {
            date.format("%Y-%m-%d").to_string()
        } else if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
            dt.with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Secs, true)
        } else {
            return Err(AppError::BadRequest(format!(
                "invalid exdate '{trimmed}' (expected YYYY-MM-DD or RFC 3339 timestamp)"
            )));
        };

        if seen.insert(canonical.clone()) {
            out.push(canonical);
        }
    }
    out.sort();
    Ok(out)
}

/// Validates and trims an event title.
pub fn validate_event_title(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("event title cannot be empty".into()));
    }
    if trimmed.chars().count() > MAX_EVENT_TITLE_LEN {
        return Err(AppError::BadRequest(format!(
            "event title exceeds {MAX_EVENT_TITLE_LEN} characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates and trims an event description.
pub fn validate_event_description(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.chars().count() > MAX_EVENT_DESC_LEN {
        return Err(AppError::BadRequest(format!(
            "event description exceeds {MAX_EVENT_DESC_LEN} characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates and trims an event location.
pub fn validate_event_location(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.chars().count() > MAX_EVENT_LOCATION_LEN {
        return Err(AppError::BadRequest(format!(
            "event location exceeds {MAX_EVENT_LOCATION_LEN} characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates that `ends_at` is strictly after `starts_at`.
pub fn validate_time_range(
    starts_at: DateTime<Utc>,
    ends_at: DateTime<Utc>,
) -> Result<(), AppError> {
    if ends_at <= starts_at {
        return Err(AppError::BadRequest(
            "ends_at must be strictly after starts_at".into(),
        ));
    }
    Ok(())
}

/// Validates and deduplicates attendee strings.
pub fn validate_attendees(raw: Vec<String>) -> Result<Vec<String>, AppError> {
    if raw.len() > MAX_ATTENDEES {
        return Err(AppError::BadRequest(format!(
            "attendees count exceeds maximum of {MAX_ATTENDEES}"
        )));
    }
    let mut seen = HashSet::with_capacity(raw.len());
    let mut out = Vec::with_capacity(raw.len());
    for item in raw {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().count() > MAX_ATTENDEE_LEN {
            return Err(AppError::BadRequest(format!(
                "attendee value exceeds {MAX_ATTENDEE_LEN} characters"
            )));
        }
        let key = trimmed.to_ascii_lowercase();
        if seen.insert(key) {
            out.push(trimmed.to_string());
        }
    }
    Ok(out)
}

/// Validates and deduplicates soft cross-module `fdb://` or `http(s)://` URIs.
pub fn validate_linked_uris(raw: Vec<String>) -> Result<Vec<String>, AppError> {
    if raw.len() > MAX_LINKED_URIS {
        return Err(AppError::BadRequest(format!(
            "linked_uris count exceeds maximum of {MAX_LINKED_URIS}"
        )));
    }
    let mut seen = HashSet::with_capacity(raw.len());
    let mut out = Vec::with_capacity(raw.len());
    for item in raw {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().count() > MAX_URI_LEN {
            return Err(AppError::BadRequest(format!(
                "linked URI exceeds {MAX_URI_LEN} characters"
            )));
        }
        let valid_scheme = trimmed.starts_with("fdb://")
            || trimmed.starts_with("https://")
            || trimmed.starts_with("http://");
        if !valid_scheme {
            return Err(AppError::BadRequest(format!(
                "linked URI '{trimmed}' must start with fdb://, https://, or http://"
            )));
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    Ok(out)
}

/// Normalizes a search query string, returning `None` for blank queries.
#[must_use]
pub fn normalize_search_query(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// Escapes SQL `ILIKE` special wildcard characters (`\`, `%`, `_`) using `\` as the escape char.
#[must_use]
pub fn escape_ilike_pattern(raw: &str) -> String {
    let mut escaped = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' | '%' | '_' => {
                escaped.push('\\');
                escaped.push(ch);
            }
            other => escaped.push(other),
        }
    }
    escaped
}

/// Clamps search limits to `[1, MAX_SEARCH_LIMIT]`.
#[must_use]
pub fn normalize_search_limit(limit: i64) -> i64 {
    if limit <= 0 {
        DEFAULT_SEARCH_LIMIT
    } else {
        limit.min(MAX_SEARCH_LIMIT)
    }
}

fn parse_fixed_offset(raw: &str) -> Option<FixedOffset> {
    let stripped = raw
        .strip_prefix("UTC")
        .or_else(|| raw.strip_prefix("utc"))
        .or_else(|| raw.strip_prefix("GMT"))
        .or_else(|| raw.strip_prefix("gmt"))
        .unwrap_or(raw)
        .trim();

    let (sign, rest) = if let Some(r) = stripped.strip_prefix('+') {
        (1_i32, r)
    } else {
        let r = stripped.strip_prefix('-')?;
        (-1_i32, r)
    };

    let (hours, mins) = if let Some((h, m)) = rest.split_once(':') {
        (h.parse::<i32>().ok()?, m.parse::<i32>().ok()?)
    } else if rest.len() == 4 && rest.chars().all(|c| c.is_ascii_digit()) {
        (
            rest[0..2].parse::<i32>().ok()?,
            rest[2..4].parse::<i32>().ok()?,
        )
    } else if (1..=2).contains(&rest.len()) && rest.chars().all(|c| c.is_ascii_digit()) {
        (rest.parse::<i32>().ok()?, 0)
    } else {
        return None;
    };

    if !(0..=14).contains(&hours) || !(0..60).contains(&mins) {
        return None;
    }
    let total_secs = sign * (hours * 3600 + mins * 60);
    FixedOffset::east_opt(total_secs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_timezone_accepts_iana_and_fixed_offsets_and_rejects_garbage()
    -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(validate_timezone(None)?, "UTC");
        assert_eq!(validate_timezone(Some("UTC"))?, "UTC");
        assert_eq!(validate_timezone(Some("GMT"))?, "GMT");
        assert_eq!(validate_timezone(Some("Z"))?, "Z");
        assert_eq!(
            validate_timezone(Some("America/New_York"))?,
            "America/New_York"
        );
        assert_eq!(validate_timezone(Some("Asia/Kolkata"))?, "Asia/Kolkata");
        assert_eq!(
            validate_timezone(Some("Pacific/Chatham"))?,
            "Pacific/Chatham"
        );
        assert_eq!(validate_timezone(Some("+08:00"))?, "+08:00");
        assert_eq!(validate_timezone(Some("UTC-5"))?, "UTC-5");
        assert_eq!(validate_timezone(Some("-05:30"))?, "-05:30");

        // Windows TZIDs and Outlook parenthesized display strings normalize to canonical IANA.
        assert_eq!(
            validate_timezone(Some("China Standard Time"))?,
            "Asia/Shanghai"
        );
        assert_eq!(
            validate_timezone(Some("Pacific Standard Time"))?,
            "America/Los_Angeles"
        );
        assert_eq!(
            validate_timezone(Some("Eastern Standard Time"))?,
            "America/New_York"
        );
        assert_eq!(
            validate_timezone(Some("Tokyo Standard Time"))?,
            "Asia/Tokyo"
        );
        assert_eq!(
            validate_timezone(Some("(UTC+08:00) Beijing"))?,
            "Asia/Shanghai"
        );

        assert!(matches!(
            validate_timezone(Some("Mars/Olympus_Mons")),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            validate_timezone(Some("Not_A_Real_Zone")),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            validate_timezone(Some("+25:00")),
            Err(AppError::BadRequest(_))
        ));
        Ok(())
    }

    #[test]
    fn validate_exdates_normalizes_dates_and_timestamps_and_rejects_invalid()
    -> Result<(), Box<dyn std::error::Error>> {
        let normalized = validate_exdates(vec![
            "2026-06-03".to_string(),
            "2026-06-01T17:00:00+08:00".to_string(),
            "2026-06-03".to_string(),
            "   ".to_string(),
        ])?;
        assert_eq!(
            normalized,
            vec!["2026-06-01T09:00:00Z".to_string(), "2026-06-03".to_string()]
        );

        assert!(matches!(
            validate_exdates(vec!["not-a-date".to_string()]),
            Err(AppError::BadRequest(_))
        ));
        Ok(())
    }

    #[test]
    fn escape_ilike_pattern_escapes_wildcards_and_backslash() {
        assert_eq!(escape_ilike_pattern("100%_done\\ok"), r"100\%\_done\\ok");
        assert_eq!(escape_ilike_pattern("每日站会"), "每日站会");
    }

    #[test]
    fn validate_transparency_accepts_opaque_and_transparent()
    -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(
            validate_transparency("opaque")?,
            CalendarEventTransparency::Opaque
        );
        assert_eq!(
            validate_transparency("TRANSPARENT")?,
            CalendarEventTransparency::Transparent
        );
        assert!(matches!(
            validate_transparency("busy"),
            Err(AppError::BadRequest(_))
        ));
        Ok(())
    }
}
