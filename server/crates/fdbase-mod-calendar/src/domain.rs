//! Pure domain validation, normalization, and timezone offset helpers for `fdbase-mod-calendar`.

use std::collections::HashSet;

use chrono::{DateTime, FixedOffset, Utc};
use fdbase_proto::AppError;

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
pub const MAX_ICS_BYTES: usize = 2 * 1024 * 1024;

pub const DEFAULT_LIST_LIMIT: i64 = 500;
pub const MAX_SEARCH_LIMIT: i64 = 100;
pub const DEFAULT_SEARCH_LIMIT: i64 = 20;
pub const MAX_OCCURRENCES_PER_EVENT: usize = 500;
pub const MAX_TOTAL_OCCURRENCES: usize = 2_000;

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

/// Validates a timezone identifier (IANA or UTC offset), defaulting to `UTC` when blank.
pub fn validate_timezone(raw: Option<&str>) -> Result<String, AppError> {
    let Some(raw) = raw else {
        return Ok(DEFAULT_TIMEZONE.to_string());
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(DEFAULT_TIMEZONE.to_string());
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
    Ok(trimmed.to_string())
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

/// Clamps search limits to `[1, MAX_SEARCH_LIMIT]`.
#[must_use]
pub fn normalize_search_limit(limit: i64) -> i64 {
    if limit <= 0 {
        DEFAULT_SEARCH_LIMIT
    } else {
        limit.min(MAX_SEARCH_LIMIT)
    }
}

/// Resolves a timezone string (UTC, fixed offset like `+08:00`/`UTC-5`, or common IANA names)
/// into a `FixedOffset`, falling back to UTC (`+00:00`) for unrecognized names.
#[must_use]
pub fn resolve_timezone_offset(tz: &str) -> FixedOffset {
    let utc = FixedOffset::east_opt(0).unwrap_or_else(|| unreachable!());
    let trimmed = tz.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("UTC")
        || trimmed.eq_ignore_ascii_case("GMT")
        || trimmed.eq_ignore_ascii_case("Z")
    {
        return utc;
    }

    if let Some(parsed) = parse_fixed_offset(trimmed) {
        return parsed;
    }

    let offset_seconds = match trimmed {
        "Asia/Shanghai" | "Asia/Chongqing" | "Asia/Hong_Kong" | "Asia/Taipei"
        | "Asia/Singapore" | "Australia/Perth" => 8 * 3600,
        "Asia/Tokyo" | "Asia/Seoul" => 9 * 3600,
        "Asia/Bangkok" | "Asia/Jakarta" | "Asia/Ho_Chi_Minh" => 7 * 3600,
        "Asia/Kolkata" | "Asia/Calcutta" => 5 * 3600 + 1800,
        "Asia/Dubai" => 4 * 3600,
        "Europe/London" => 0,
        "Europe/Paris" | "Europe/Berlin" | "Europe/Amsterdam" | "Europe/Zurich"
        | "Europe/Madrid" | "Europe/Rome" => 3600,
        "Europe/Athens" | "Europe/Helsinki" => 2 * 3600,
        "America/New_York" | "America/Toronto" => -5 * 3600,
        "America/Chicago" => -6 * 3600,
        "America/Denver" => -7 * 3600,
        "America/Los_Angeles" | "America/Vancouver" => -8 * 3600,
        "America/Sao_Paulo" => -3 * 3600,
        "Australia/Sydney" | "Australia/Melbourne" => 10 * 3600,
        "Pacific/Auckland" => 12 * 3600,
        _ => 0,
    };

    FixedOffset::east_opt(offset_seconds).unwrap_or(utc)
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
