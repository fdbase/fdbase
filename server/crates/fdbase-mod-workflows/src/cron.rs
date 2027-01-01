//! Pure-Rust deterministic 5-field Cron parser and IANA timezone-aware schedule calculator
//! for `core.workflows` scheduled triggers (zero external cron dependencies).

use chrono::{DateTime, Datelike, Duration, LocalResult, NaiveDate, TimeZone, Timelike, Utc};
use chrono_tz::Tz;
use fdbase_proto::AppError;
use serde_json::Value;

/// Default IANA timezone when `trigger_config_json` omits `timezone` / `time_zone`.
pub const DEFAULT_WORKFLOW_TIME_ZONE: &str = "UTC";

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

/// Validates an optional IANA timezone name, defaulting to `"UTC"`.
pub fn validate_time_zone(raw: Option<&str>) -> Result<String, AppError> {
    let candidate = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_WORKFLOW_TIME_ZONE);
    let tz: Tz = candidate.parse().map_err(|_| {
        AppError::BadRequest(format!(
            "invalid IANA timezone '{candidate}'; expected e.g. 'Asia/Shanghai' or 'UTC'"
        ))
    })?;
    Ok(tz.name().to_string())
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
            "cron expression must have exactly 5 whitespace-separated fields (minute hour dom month dow), got {}",
            parts.len()
        )));
    }
    let _ = parse_cron_schedule(&parts)?;
    Ok(parts.join(" "))
}

/// Extracts the cron expression and optional timezone from `trigger_config_json` and computes
/// the next UTC execution timestamp strictly after `now`.
///
/// Accepts either `"cron"` or `"cron_expr"` and either `"timezone"` or `"time_zone"`.
/// Returns `Ok(None)` if no cron expression is present in `trigger_config_json`.
pub fn compute_next_workflow_run(
    trigger_config_json: &Value,
    now: DateTime<Utc>,
) -> Result<Option<DateTime<Utc>>, AppError> {
    let raw_cron = trigger_config_json
        .get("cron")
        .or_else(|| trigger_config_json.get("cron_expr"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let Some(cron_expr) = raw_cron else {
        return Ok(None);
    };

    let raw_tz = trigger_config_json
        .get("timezone")
        .or_else(|| trigger_config_json.get("time_zone"))
        .and_then(Value::as_str);
    let tz_name = validate_time_zone(raw_tz)?;
    let next = compute_next_cron_run_in_tz(cron_expr, &tz_name, now)?;
    Ok(Some(next))
}

/// Computes the next UTC minute strictly after `now` matching the standard 5-field Cron `expr`
/// evaluated in UTC.
pub fn compute_next_cron_run(expr: &str, now: DateTime<Utc>) -> Result<DateTime<Utc>, AppError> {
    compute_next_cron_run_in_tz(expr, DEFAULT_WORKFLOW_TIME_ZONE, now)
}

/// Computes the next UTC execution timestamp strictly after `now` for a 5-field Cron expression
/// evaluated in an IANA `tz_name`, handling DST spring-forward gaps and fall-back overlaps cleanly.
pub fn compute_next_cron_run_in_tz(
    expr: &str,
    tz_name: &str,
    now: DateTime<Utc>,
) -> Result<DateTime<Utc>, AppError> {
    let normalized = validate_cron_expr(expr)?;
    let parts: Vec<&str> = normalized.split_whitespace().collect();
    let schedule = parse_cron_schedule(&parts)?;
    let tz: Tz = tz_name
        .parse()
        .map_err(|_| AppError::BadRequest(format!("invalid IANA timezone '{tz_name}'")))?;

    let is_fixed_time = !schedule.hours.is_wildcard && !schedule.minutes.is_wildcard;
    let now_local = now.with_timezone(&tz);
    let lookback_local = (now - Duration::hours(2)).with_timezone(&tz);
    let start_naive = lookback_local
        .naive_local()
        .date()
        .and_hms_opt(lookback_local.hour(), lookback_local.minute(), 0)
        .ok_or_else(|| AppError::Internal("failed computing base local cron timestamp".into()))?;
    let ambiguity_cutoff = now_local.naive_local() + Duration::hours(2);

    let mut candidate = start_naive;
    let mut best_utc: Option<DateTime<Utc>> = None;
    let max_year = now_local.year() + 5;

    while candidate.year() <= max_year {
        if let Some(best) = best_utc
            && candidate > ambiguity_cutoff
        {
            return Ok(best);
        }

        let month = candidate.month() as usize;
        if !schedule.months.matches(month) {
            candidate = advance_naive_to_next_month(candidate)?;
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
            candidate = advance_naive_to_next_day(candidate)?;
            continue;
        }

        let hour = candidate.hour() as usize;
        if !schedule.hours.matches(hour) {
            candidate = advance_naive_to_next_hour(candidate)?;
            continue;
        }

        let minute = candidate.minute() as usize;
        if !schedule.minutes.matches(minute) {
            candidate += Duration::minutes(1);
            continue;
        }

        match tz.from_local_datetime(&candidate) {
            LocalResult::Single(dt) => {
                let utc = dt.with_timezone(&Utc);
                if utc > now {
                    if candidate > ambiguity_cutoff {
                        return Ok(best_utc.map_or(utc, |b| b.min(utc)));
                    }
                    best_utc = Some(best_utc.map_or(utc, |b| b.min(utc)));
                }
            }
            LocalResult::Ambiguous(earliest, latest) => {
                let earliest_utc = earliest.with_timezone(&Utc);
                let latest_utc = latest.with_timezone(&Utc);
                if earliest_utc > now {
                    best_utc = Some(best_utc.map_or(earliest_utc, |b| b.min(earliest_utc)));
                } else if !is_fixed_time && latest_utc > now {
                    best_utc = Some(best_utc.map_or(latest_utc, |b| b.min(latest_utc)));
                }
            }
            LocalResult::None => {
                // DST spring-forward gap: advance minute-by-minute until the first valid instant.
                if is_fixed_time {
                    let mut probe = candidate + Duration::minutes(1);
                    for _ in 0..180 {
                        if let LocalResult::Single(dt) = tz.from_local_datetime(&probe) {
                            let utc = dt.with_timezone(&Utc);
                            if utc > now {
                                best_utc = Some(best_utc.map_or(utc, |b| b.min(utc)));
                            }
                            break;
                        }
                        probe += Duration::minutes(1);
                    }
                }
            }
        }

        candidate += Duration::minutes(1);
    }

    if let Some(best) = best_utc {
        return Ok(best);
    }

    Err(AppError::BadRequest(format!(
        "cron expression '{expr}' has no matching execution date within the next 5 years"
    )))
}

fn parse_cron_schedule(parts: &[&str]) -> Result<ParsedCronSchedule, AppError> {
    if parts.len() != 5 {
        return Err(AppError::BadRequest(
            "cron expression must contain exactly 5 fields".into(),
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

fn advance_naive_to_next_month(
    dt: chrono::NaiveDateTime,
) -> Result<chrono::NaiveDateTime, AppError> {
    let (year, month) = if dt.month() == 12 {
        (dt.year() + 1, 1)
    } else {
        (dt.year(), dt.month() + 1)
    };
    NaiveDate::from_ymd_opt(year, month, 1)
        .and_then(|d| d.and_hms_opt(0, 0, 0))
        .ok_or_else(|| AppError::Internal("failed advancing cron month".into()))
}

fn advance_naive_to_next_day(dt: chrono::NaiveDateTime) -> Result<chrono::NaiveDateTime, AppError> {
    let next_date = dt
        .date()
        .succ_opt()
        .ok_or_else(|| AppError::Internal("failed advancing cron day".into()))?;
    next_date
        .and_hms_opt(0, 0, 0)
        .ok_or_else(|| AppError::Internal("failed creating midnight cron timestamp".into()))
}

fn advance_naive_to_next_hour(
    dt: chrono::NaiveDateTime,
) -> Result<chrono::NaiveDateTime, AppError> {
    let truncated = dt - Duration::minutes(i64::from(dt.minute()));
    Ok(truncated + Duration::hours(1))
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;
    use serde_json::json;

    use super::*;

    #[test]
    fn cron_validation_and_next_run_computation() -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(validate_cron_expr("*/15 * * * *")?, "*/15 * * * *");
        assert_eq!(validate_cron_expr("0   9  * * 1-5")?, "0 9 * * 1-5");
        assert!(validate_cron_expr("60 * * * *").is_err());
        assert!(validate_cron_expr("* * * *").is_err());
        assert!(validate_cron_expr("*/0 * * * *").is_err());

        let base = Utc
            .with_ymd_and_hms(2026, 4, 15, 10, 15, 0)
            .single()
            .ok_or("invalid date")?;
        let next = compute_next_cron_run("*/15 * * * *", base)?;
        assert_eq!(
            next,
            Utc.with_ymd_and_hms(2026, 4, 15, 10, 30, 0)
                .single()
                .ok_or("invalid date")?
        );

        // Timezone-aware check: 09:00 Asia/Shanghai == 01:00 UTC
        let tz_next = compute_next_workflow_run(
            &json!({ "cron": "0 9 * * *", "timezone": "Asia/Shanghai" }),
            Utc.with_ymd_and_hms(2026, 4, 15, 0, 30, 0)
                .single()
                .ok_or("invalid date")?,
        )?
        .ok_or("expected next run")?;
        assert_eq!(
            tz_next,
            Utc.with_ymd_and_hms(2026, 4, 15, 1, 0, 0)
                .single()
                .ok_or("invalid date")?
        );
        Ok(())
    }
}
