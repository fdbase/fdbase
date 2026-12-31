//! Pure domain logic for `core.bots` autonomous duty triggers:
//! - Trigger kind (`cron`, `event`, `manual`) and event type validation,
//! - Standard 5-field Cron expression validation (`min hour dom month dow`) with zero external
//!   dependencies,
//! - Deterministic `compute_next_cron_run(expr, now)` schedule calculator,
//! - Prompt template rendering for duty-thread execution.

use chrono::{DateTime, Datelike, Duration, NaiveDate, TimeZone, Timelike, Utc};
use fdbase_proto::AppError;

pub const MAX_TRIGGER_PROMPT_CHARS: usize = 16_000;
pub const MAX_TRIGGER_CONTEXT_CHARS: usize = 16_000;

/// Allowed trigger kinds.
pub const ALLOWED_TRIGGER_KINDS: &[&str] = &["cron", "event", "manual"];

/// Allowed domain event types for event-driven bot triggers.
pub const ALLOWED_TRIGGER_EVENT_TYPES: &[&str] = &[
    "file.ingested",
    "table.row_created",
    "webhook.received",
    "page.updated",
];

/// Canonical trigger status constants.
pub const TRIGGER_STATUS_IDLE: &str = "idle";
pub const TRIGGER_STATUS_RUNNING: &str = "running";
pub const TRIGGER_STATUS_SUCCEEDED: &str = "succeeded";
pub const TRIGGER_STATUS_FAILED: &str = "failed";

/// Allowed trigger run source labels.
pub const ALLOWED_TRIGGER_SOURCES: &[&str] = &["manual", "cron", "event"];

/// Validates and normalizes a trigger kind (`cron`, `event`, or `manual`).
pub fn validate_trigger_kind(raw: &str) -> Result<String, AppError> {
    let norm = raw.trim().to_ascii_lowercase();
    if !ALLOWED_TRIGGER_KINDS.contains(&norm.as_str()) {
        return Err(AppError::BadRequest(format!(
            "unsupported trigger kind '{norm}'; allowed: {}",
            ALLOWED_TRIGGER_KINDS.join(", ")
        )));
    }
    Ok(norm)
}

/// Validates and normalizes an event type for `kind = 'event'` triggers.
pub fn validate_event_type(raw: &str) -> Result<String, AppError> {
    let norm = raw.trim().to_ascii_lowercase();
    if !ALLOWED_TRIGGER_EVENT_TYPES.contains(&norm.as_str()) {
        return Err(AppError::BadRequest(format!(
            "unsupported trigger event_type '{norm}'; allowed: {}",
            ALLOWED_TRIGGER_EVENT_TYPES.join(", ")
        )));
    }
    Ok(norm)
}

/// Validates and normalizes a trigger execution source (`manual`, `cron`, `event`).
pub fn validate_trigger_source(
    raw: Option<&str>,
    default_source: &str,
) -> Result<String, AppError> {
    let candidate = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_source)
        .to_ascii_lowercase();
    if !ALLOWED_TRIGGER_SOURCES.contains(&candidate.as_str()) {
        return Err(AppError::BadRequest(format!(
            "unsupported trigger source '{candidate}'; allowed: {}",
            ALLOWED_TRIGGER_SOURCES.join(", ")
        )));
    }
    Ok(candidate)
}

#[derive(Debug, Clone)]
struct ParsedCronField {
    allowed: Vec<bool>,
    is_wildcard: bool,
}

impl ParsedCronField {
    fn matches(&self, val: usize) -> bool {
        self.allowed.get(val).copied().unwrap_or(false)
    }
}

#[derive(Debug, Clone)]
struct ParsedCronSchedule {
    minutes: ParsedCronField,
    hours: ParsedCronField,
    days_of_month: ParsedCronField,
    months: ParsedCronField,
    days_of_week: ParsedCronField,
}

/// Validates a standard 5-field Cron expression (`minute hour day_of_month month day_of_week`)
/// and returns its whitespace-normalized form.
///
/// Supported syntax per field: `*`, `*/step`, `N`, `N-M`, `N-M/step`, `N/step`, and comma lists.
/// Day of week accepts `0..=7` where both `0` and `7` represent Sunday.
pub fn validate_cron_expr(raw: &str) -> Result<String, AppError> {
    let parts: Vec<&str> = raw.split_whitespace().collect();
    if parts.len() != 5 {
        return Err(AppError::BadRequest(format!(
            "cron_expr must have exactly 5 whitespace-separated fields (minute hour dom month dow), got {}",
            parts.len()
        )));
    }
    let _ = parse_cron_schedule(&parts)?;
    Ok(parts.join(" "))
}

/// Computes the next UTC minute strictly after `now` matching the standard 5-field Cron `expr`.
pub fn compute_next_cron_run(expr: &str, now: DateTime<Utc>) -> Result<DateTime<Utc>, AppError> {
    let parts: Vec<&str> = expr.split_whitespace().collect();
    if parts.len() != 5 {
        return Err(AppError::BadRequest(format!(
            "cron_expr must have exactly 5 whitespace-separated fields, got {}",
            parts.len()
        )));
    }
    let schedule = parse_cron_schedule(&parts)?;

    // Start at the next whole minute strictly after `now`.
    let base_secs = now.timestamp() - i64::from(now.second());
    let mut candidate = Utc
        .timestamp_opt(base_secs, 0)
        .single()
        .ok_or_else(|| AppError::Internal("failed computing base cron timestamp".into()))?
        + Duration::minutes(1);

    let max_year = candidate.year() + 5;

    while candidate.year() <= max_year {
        let month = candidate.month() as usize;
        if !schedule.months.matches(month) {
            candidate = advance_to_next_month(candidate)?;
            continue;
        }

        let dom = candidate.day() as usize;
        let dow = candidate.weekday().num_days_from_sunday() as usize;
        let day_matches =
            if !schedule.days_of_month.is_wildcard && !schedule.days_of_week.is_wildcard {
                schedule.days_of_month.matches(dom) || schedule.days_of_week.matches(dow)
            } else {
                schedule.days_of_month.matches(dom) && schedule.days_of_week.matches(dow)
            };

        if !day_matches {
            candidate = advance_to_next_day(candidate)?;
            continue;
        }

        let hour = candidate.hour() as usize;
        if !schedule.hours.matches(hour) {
            candidate = advance_to_next_hour(candidate)?;
            continue;
        }

        let minute = candidate.minute() as usize;
        if !schedule.minutes.matches(minute) {
            candidate += Duration::minutes(1);
            continue;
        }

        return Ok(candidate);
    }

    Err(AppError::BadRequest(format!(
        "cron_expr '{expr}' has no matching execution date within the next 5 years"
    )))
}

/// Renders the trigger prompt template with optional `input_context` and ensures `@<bot_slug>` is
/// included so `post_thread_message` deterministically routes execution to the owning bot.
#[must_use]
pub fn render_trigger_prompt(
    bot_slug: &str,
    trigger_name: &str,
    prompt_template: &str,
    input_context: Option<&str>,
) -> String {
    let trimmed_ctx = input_context.map(str::trim).filter(|s| !s.is_empty());
    let mut body = prompt_template.trim().to_string();

    if let Some(ctx) = trimmed_ctx {
        if body.contains("{{input_context}}") || body.contains("{{context}}") {
            body = body
                .replace("{{input_context}}", ctx)
                .replace("{{context}}", ctx);
        } else {
            body = format!("{body}\n\nContext:\n{ctx}");
        }
    }

    let mention = format!("@{bot_slug}");
    if body
        .to_ascii_lowercase()
        .contains(&mention.to_ascii_lowercase())
    {
        body
    } else {
        format!("{mention} [Trigger: {trigger_name}] {body}")
    }
}

fn parse_cron_schedule(parts: &[&str]) -> Result<ParsedCronSchedule, AppError> {
    if parts.len() != 5 {
        return Err(AppError::BadRequest(
            "cron_expr must contain exactly 5 fields".into(),
        ));
    }
    let minutes = parse_cron_field(parts[0], "minute", 0, 59, false)?;
    let hours = parse_cron_field(parts[1], "hour", 0, 23, false)?;
    let days_of_month = parse_cron_field(parts[2], "day_of_month", 1, 31, false)?;
    let months = parse_cron_field(parts[3], "month", 1, 12, false)?;
    let days_of_week = parse_cron_field(parts[4], "day_of_week", 0, 7, true)?;

    Ok(ParsedCronSchedule {
        minutes,
        hours,
        days_of_month,
        months,
        days_of_week,
    })
}

fn parse_cron_field(
    field: &str,
    name: &str,
    min: usize,
    max: usize,
    is_dow: bool,
) -> Result<ParsedCronField, AppError> {
    if field.is_empty() {
        return Err(AppError::BadRequest(format!(
            "cron {name} field cannot be empty"
        )));
    }
    if !field
        .bytes()
        .all(|b| b.is_ascii_digit() || matches!(b, b'*' | b',' | b'-' | b'/'))
    {
        return Err(AppError::BadRequest(format!(
            "cron {name} field '{field}' contains illegal characters"
        )));
    }

    let size = if is_dow { 7 } else { max + 1 };
    let mut allowed = vec![false; size];
    let is_wildcard = field == "*";

    for segment in field.split(',') {
        if segment.is_empty() {
            return Err(AppError::BadRequest(format!(
                "cron {name} field '{field}' has an empty list entry"
            )));
        }

        let (range_part, step) = match segment.split_once('/') {
            Some((lhs, rhs)) => {
                if rhs.contains('/') || rhs.is_empty() {
                    return Err(AppError::BadRequest(format!(
                        "invalid step syntax '{segment}' in cron {name} field"
                    )));
                }
                let parsed_step = rhs.parse::<usize>().map_err(|_| {
                    AppError::BadRequest(format!("invalid step value '{rhs}' in cron {name} field"))
                })?;
                if parsed_step == 0 {
                    return Err(AppError::BadRequest(format!(
                        "step value cannot be 0 in cron {name} field"
                    )));
                }
                (lhs, parsed_step)
            }
            None => (segment, 1),
        };

        let (start, end) = if range_part == "*" {
            (min, max)
        } else if let Some((s_raw, e_raw)) = range_part.split_once('-') {
            if e_raw.contains('-') || s_raw.is_empty() || e_raw.is_empty() {
                return Err(AppError::BadRequest(format!(
                    "invalid range '{range_part}' in cron {name} field"
                )));
            }
            let s = parse_cron_num(s_raw, name, min, max)?;
            let e = parse_cron_num(e_raw, name, min, max)?;
            if s > e {
                return Err(AppError::BadRequest(format!(
                    "cron {name} range start {s} exceeds end {e}"
                )));
            }
            (s, e)
        } else {
            let single = parse_cron_num(range_part, name, min, max)?;
            let range_end = if segment.contains('/') { max } else { single };
            (single, range_end)
        };

        let mut v = start;
        while v <= end {
            let idx = if is_dow && v == 7 { 0 } else { v };
            if let Some(slot) = allowed.get_mut(idx) {
                *slot = true;
            }
            v = v.saturating_add(step);
        }
    }

    if !allowed.iter().any(|&b| b) {
        return Err(AppError::BadRequest(format!(
            "cron {name} field '{field}' matches no values"
        )));
    }

    Ok(ParsedCronField {
        allowed,
        is_wildcard,
    })
}

fn parse_cron_num(raw: &str, name: &str, min: usize, max: usize) -> Result<usize, AppError> {
    let val = raw.parse::<usize>().map_err(|_| {
        AppError::BadRequest(format!("invalid number '{raw}' in cron {name} field"))
    })?;
    if val < min || val > max {
        return Err(AppError::BadRequest(format!(
            "cron {name} value {val} out of range {min}..={max}"
        )));
    }
    Ok(val)
}

fn advance_to_next_month(dt: DateTime<Utc>) -> Result<DateTime<Utc>, AppError> {
    let (year, month) = if dt.month() == 12 {
        (dt.year() + 1, 1)
    } else {
        (dt.year(), dt.month() + 1)
    };
    let naive = NaiveDate::from_ymd_opt(year, month, 1)
        .and_then(|d| d.and_hms_opt(0, 0, 0))
        .ok_or_else(|| AppError::Internal("failed advancing cron month".into()))?;
    Ok(Utc.from_utc_datetime(&naive))
}

fn advance_to_next_day(dt: DateTime<Utc>) -> Result<DateTime<Utc>, AppError> {
    let next_date = dt
        .date_naive()
        .succ_opt()
        .ok_or_else(|| AppError::Internal("failed advancing cron day".into()))?;
    let naive = next_date
        .and_hms_opt(0, 0, 0)
        .ok_or_else(|| AppError::Internal("failed creating midnight timestamp".into()))?;
    Ok(Utc.from_utc_datetime(&naive))
}

fn advance_to_next_hour(dt: DateTime<Utc>) -> Result<DateTime<Utc>, AppError> {
    let truncated = dt - Duration::minutes(i64::from(dt.minute()));
    Ok(truncated + Duration::hours(1))
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    #[test]
    fn trigger_kind_and_event_type_validation() {
        assert_eq!(validate_trigger_kind("cron").ok().as_deref(), Some("cron"));
        assert_eq!(
            validate_trigger_kind(" EVENT ").ok().as_deref(),
            Some("event")
        );
        assert_eq!(
            validate_trigger_kind("manual").ok().as_deref(),
            Some("manual")
        );
        assert!(validate_trigger_kind("webhook").is_err());
        assert!(validate_trigger_kind("").is_err());

        for ev in ALLOWED_TRIGGER_EVENT_TYPES {
            assert_eq!(validate_event_type(ev).ok().as_deref(), Some(*ev));
        }
        assert_eq!(
            validate_event_type(" FILE.INGESTED ").ok().as_deref(),
            Some("file.ingested")
        );
        assert!(validate_event_type("unknown.event").is_err());
        assert!(validate_event_type("").is_err());
    }

    #[test]
    fn cron_expr_validation_accepts_valid_and_rejects_invalid() {
        assert_eq!(
            validate_cron_expr("*/15 * * * *").ok().as_deref(),
            Some("*/15 * * * *")
        );
        assert_eq!(
            validate_cron_expr("0  9   * * 1-5").ok().as_deref(),
            Some("0 9 * * 1-5")
        );
        assert!(validate_cron_expr("30 2 1,15 1-12/2 0,7").is_ok());

        // Invalid expressions
        assert!(validate_cron_expr("").is_err());
        assert!(validate_cron_expr("* * * *").is_err());
        assert!(validate_cron_expr("* * * * * *").is_err());
        assert!(validate_cron_expr("60 * * * *").is_err());
        assert!(validate_cron_expr("* 24 * * *").is_err());
        assert!(validate_cron_expr("* * 0 * *").is_err());
        assert!(validate_cron_expr("* * 32 * *").is_err());
        assert!(validate_cron_expr("* * * 13 *").is_err());
        assert!(validate_cron_expr("* * * * 8").is_err());
        assert!(validate_cron_expr("*/0 * * * *").is_err());
        assert!(validate_cron_expr("10-5 * * * *").is_err());
        assert!(validate_cron_expr("abc * * * *").is_err());
        assert!(validate_cron_expr("1,,2 * * * *").is_err());
    }

    #[test]
    fn compute_next_cron_run_calculates_exact_future_timestamps()
    -> Result<(), Box<dyn std::error::Error>> {
        // Every 15 minutes from 2026-06-15 10:07:45 UTC -> 10:15:00 UTC
        let now = Utc.with_ymd_and_hms(2026, 6, 15, 10, 7, 45).single();
        assert!(now.is_some());
        let now = now.unwrap_or_else(Utc::now);

        let next15 = compute_next_cron_run("*/15 * * * *", now)?;
        assert_eq!(
            next15,
            Utc.with_ymd_and_hms(2026, 6, 15, 10, 15, 0)
                .single()
                .unwrap_or(next15)
        );

        // Exact boundary 10:15:00 -> must advance strictly after `now` to 10:30:00
        let at_boundary = Utc
            .with_ymd_and_hms(2026, 6, 15, 10, 15, 0)
            .single()
            .unwrap_or(now);
        let next_after = compute_next_cron_run("*/15 * * * *", at_boundary)?;
        assert_eq!(
            next_after,
            Utc.with_ymd_and_hms(2026, 6, 15, 10, 30, 0)
                .single()
                .unwrap_or(next_after)
        );

        // Daily 09:00 on weekdays (Mon-Fri): 2026-06-12 is Friday at 10:00 -> next is Monday 2026-06-15 09:00
        let fri = Utc
            .with_ymd_and_hms(2026, 6, 12, 10, 0, 0)
            .single()
            .unwrap_or(now);
        let next_weekday = compute_next_cron_run("0 9 * * 1-5", fri)?;
        assert_eq!(
            next_weekday,
            Utc.with_ymd_and_hms(2026, 6, 15, 9, 0, 0)
                .single()
                .unwrap_or(next_weekday)
        );

        // Leap day: Feb 29 at 00:00 from 2026-03-01 -> 2028-02-29 00:00
        let mar2026 = Utc
            .with_ymd_and_hms(2026, 3, 1, 0, 0, 0)
            .single()
            .unwrap_or(now);
        let leap = compute_next_cron_run("0 0 29 2 *", mar2026)?;
        assert_eq!(
            leap,
            Utc.with_ymd_and_hms(2028, 2, 29, 0, 0, 0)
                .single()
                .unwrap_or(leap)
        );

        // Impossible date: Feb 31
        assert!(compute_next_cron_run("0 0 31 2 *", mar2026).is_err());

        Ok(())
    }

    #[test]
    fn render_trigger_prompt_injects_mention_and_context() {
        let p1 = render_trigger_prompt("ops", "Morning Check", "Summarize incidents", None);
        assert!(p1.starts_with("@ops "));
        assert!(p1.contains("Summarize incidents"));

        let p2 = render_trigger_prompt(
            "ops",
            "Ingest Alert",
            "@ops check {{input_context}}",
            Some("doc-42.pdf"),
        );
        assert_eq!(p2, "@ops check doc-42.pdf");

        let p3 = render_trigger_prompt("ops", "Ingest Alert", "Check file", Some("doc-42.pdf"));
        assert!(p3.starts_with("@ops "));
        assert!(p3.contains("doc-42.pdf"));
    }
}
