//! Pure RFC 5545 RRULE parser, recurrence expander, and overlap conflict detector.

use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, TimeZone, Utc, Weekday};
use fdbase_proto::dto::calendar::{
    CalendarConflict, CalendarEventOccurrence, CalendarEventSummary,
};
use fdbase_proto::{AppError, CalendarEventStatus};

use crate::domain::{MAX_OCCURRENCES_PER_EVENT, resolve_timezone_offset};

const MAX_INTERVAL: u32 = 366;
const MAX_COUNT: u32 = 500;
const SAFETY_STEP_LIMIT: usize = 20_000;

/// Supported RFC 5545 recurrence frequencies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RruleFreq {
    Daily,
    Weekly,
    Monthly,
}

impl RruleFreq {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Daily => "DAILY",
            Self::Weekly => "WEEKLY",
            Self::Monthly => "MONTHLY",
        }
    }
}

/// Parsed and validated RFC 5545 recurrence rule.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedRrule {
    pub freq: RruleFreq,
    pub interval: u32,
    pub count: Option<u32>,
    pub until: Option<DateTime<Utc>>,
    pub byday: Vec<Weekday>,
}

impl ParsedRrule {
    /// Formats the validated rule into canonical RFC 5545 RRULE syntax (without `RRULE:` prefix).
    #[must_use]
    pub fn to_canonical_string(&self) -> String {
        let mut parts = vec![format!("FREQ={}", self.freq.as_str())];
        if self.interval > 1 {
            parts.push(format!("INTERVAL={}", self.interval));
        }
        if let Some(count) = self.count {
            parts.push(format!("COUNT={count}"));
        }
        if let Some(until) = self.until {
            parts.push(format!("UNTIL={}", until.format("%Y%m%dT%H%M%SZ")));
        }
        if !self.byday.is_empty() {
            let days = self
                .byday
                .iter()
                .map(|day| weekday_to_ics(*day))
                .collect::<Vec<_>>()
                .join(",");
            parts.push(format!("BYDAY={days}"));
        }
        parts.join(";")
    }
}

/// Parses and validates an RFC 5545 RRULE string (`FREQ`, `INTERVAL`, `COUNT`, `UNTIL`, `BYDAY`).
pub fn parse_rrule(raw: &str) -> Result<ParsedRrule, AppError> {
    let trimmed = raw.trim();
    let body = trimmed
        .strip_prefix("RRULE:")
        .or_else(|| trimmed.strip_prefix("rrule:"))
        .unwrap_or(trimmed)
        .trim();

    if body.is_empty() {
        return Err(AppError::BadRequest("RRULE cannot be empty".into()));
    }

    let mut freq: Option<RruleFreq> = None;
    let mut interval: Option<u32> = None;
    let mut count: Option<u32> = None;
    let mut until: Option<DateTime<Utc>> = None;
    let mut byday: Vec<Weekday> = Vec::new();
    let mut saw_byday = false;

    for part in body.split(';') {
        if part.is_empty() {
            return Err(AppError::BadRequest(format!(
                "malformed RRULE segment in '{raw}'"
            )));
        }
        let Some((key_raw, val_raw)) = part.split_once('=') else {
            return Err(AppError::BadRequest(format!(
                "malformed RRULE token '{part}' (expected KEY=VALUE)"
            )));
        };
        let key = key_raw.trim().to_ascii_uppercase();
        let val = val_raw.trim();
        if val.is_empty() {
            return Err(AppError::BadRequest(format!(
                "RRULE parameter '{key}' cannot be empty"
            )));
        }

        match key.as_str() {
            "FREQ" => {
                if freq.is_some() {
                    return Err(AppError::BadRequest("duplicate FREQ in RRULE".into()));
                }
                freq = Some(match val.to_ascii_uppercase().as_str() {
                    "DAILY" => RruleFreq::Daily,
                    "WEEKLY" => RruleFreq::Weekly,
                    "MONTHLY" => RruleFreq::Monthly,
                    other => {
                        return Err(AppError::BadRequest(format!(
                            "unsupported RRULE FREQ '{other}' (expected DAILY, WEEKLY, or MONTHLY)"
                        )));
                    }
                });
            }
            "INTERVAL" => {
                if interval.is_some() {
                    return Err(AppError::BadRequest("duplicate INTERVAL in RRULE".into()));
                }
                let parsed = val
                    .parse::<u32>()
                    .map_err(|_| AppError::BadRequest(format!("invalid RRULE INTERVAL '{val}'")))?;
                if !(1..=MAX_INTERVAL).contains(&parsed) {
                    return Err(AppError::BadRequest(format!(
                        "RRULE INTERVAL must be between 1 and {MAX_INTERVAL}"
                    )));
                }
                interval = Some(parsed);
            }
            "COUNT" => {
                if count.is_some() {
                    return Err(AppError::BadRequest("duplicate COUNT in RRULE".into()));
                }
                let parsed = val
                    .parse::<u32>()
                    .map_err(|_| AppError::BadRequest(format!("invalid RRULE COUNT '{val}'")))?;
                if !(1..=MAX_COUNT).contains(&parsed) {
                    return Err(AppError::BadRequest(format!(
                        "RRULE COUNT must be between 1 and {MAX_COUNT}"
                    )));
                }
                count = Some(parsed);
            }
            "UNTIL" => {
                if until.is_some() {
                    return Err(AppError::BadRequest("duplicate UNTIL in RRULE".into()));
                }
                until = Some(parse_rrule_until(val)?);
            }
            "BYDAY" => {
                if saw_byday {
                    return Err(AppError::BadRequest("duplicate BYDAY in RRULE".into()));
                }
                saw_byday = true;
                for token in val.split(',') {
                    let day = parse_ics_weekday(token.trim())?;
                    if !byday.contains(&day) {
                        byday.push(day);
                    }
                }
                if byday.is_empty() {
                    return Err(AppError::BadRequest("RRULE BYDAY cannot be empty".into()));
                }
                byday.sort_by_key(|d| d.num_days_from_monday());
            }
            other => {
                return Err(AppError::BadRequest(format!(
                    "unsupported RRULE parameter '{other}'"
                )));
            }
        }
    }

    let freq = freq.ok_or_else(|| AppError::BadRequest("RRULE requires FREQ".into()))?;

    Ok(ParsedRrule {
        freq,
        interval: interval.unwrap_or(1),
        count,
        until,
        byday,
    })
}

/// Validates an RRULE string and returns its canonical RFC 5545 representation.
pub fn validate_rrule(raw: &str) -> Result<String, AppError> {
    let parsed = parse_rrule(raw)?;
    Ok(parsed.to_canonical_string())
}

/// Expands a single or recurring calendar event into concrete occurrences overlapping
/// `[range_start, range_end)`, preserving exact event duration and bounding expansion.
pub fn expand_event_occurrences(
    event: &CalendarEventSummary,
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    max_occurrences: usize,
) -> Result<Vec<CalendarEventOccurrence>, AppError> {
    if range_end <= range_start {
        return Err(AppError::BadRequest(
            "range_end must be strictly after range_start".into(),
        ));
    }

    let duration = event.ends_at - event.starts_at;
    if duration <= Duration::zero() || max_occurrences == 0 {
        return Ok(Vec::new());
    }

    let cap = max_occurrences.min(MAX_OCCURRENCES_PER_EVENT);

    let Some(rrule_raw) = event.rrule.as_deref() else {
        if event.starts_at < range_end && event.ends_at > range_start {
            return Ok(vec![make_occurrence(
                event,
                event.starts_at,
                event.ends_at,
                false,
            )]);
        }
        return Ok(Vec::new());
    };

    let rule = parse_rrule(rrule_raw)?;
    if event.starts_at >= range_end {
        return Ok(Vec::new());
    }

    match rule.freq {
        RruleFreq::Daily => expand_daily(event, &rule, duration, range_start, range_end, cap),
        RruleFreq::Weekly => expand_weekly(event, &rule, duration, range_start, range_end, cap),
        RruleFreq::Monthly => expand_monthly(event, &rule, duration, range_start, range_end, cap),
    }
}

/// Detects all overlapping pairs among expanded occurrences, excluding `Cancelled` events.
/// Results are sorted deterministically by `(overlap_start, overlap_end, event_a.event_id, event_b.event_id)`.
#[must_use]
pub fn detect_conflicts(occurrences: &[CalendarEventOccurrence]) -> Vec<CalendarConflict> {
    let mut active: Vec<CalendarEventOccurrence> = occurrences
        .iter()
        .filter(|occ| occ.status != CalendarEventStatus::Cancelled)
        .cloned()
        .collect();

    active.sort_by(|a, b| {
        a.starts_at
            .cmp(&b.starts_at)
            .then_with(|| a.ends_at.cmp(&b.ends_at))
            .then_with(|| a.event_id.as_uuid().cmp(&b.event_id.as_uuid()))
    });

    let mut conflicts = Vec::new();
    for i in 0..active.len() {
        let a = &active[i];
        for b in active.iter().skip(i + 1) {
            if b.starts_at >= a.ends_at {
                break;
            }
            if a.starts_at < b.ends_at && b.starts_at < a.ends_at {
                let overlap_start = a.starts_at.max(b.starts_at);
                let overlap_end = a.ends_at.min(b.ends_at);
                conflicts.push(CalendarConflict {
                    event_a: a.clone(),
                    event_b: b.clone(),
                    overlap_start,
                    overlap_end,
                });
            }
        }
    }

    conflicts.sort_by(|a, b| {
        a.overlap_start
            .cmp(&b.overlap_start)
            .then_with(|| a.overlap_end.cmp(&b.overlap_end))
            .then_with(|| {
                a.event_a
                    .event_id
                    .as_uuid()
                    .cmp(&b.event_a.event_id.as_uuid())
            })
            .then_with(|| {
                a.event_b
                    .event_id
                    .as_uuid()
                    .cmp(&b.event_b.event_id.as_uuid())
            })
    });

    conflicts
}

fn expand_daily(
    event: &CalendarEventSummary,
    rule: &ParsedRrule,
    duration: Duration,
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    cap: usize,
) -> Result<Vec<CalendarEventOccurrence>, AppError> {
    let interval_days = i64::from(rule.interval);
    let mut results = Vec::new();

    let mut step_index: i64 = 0;
    if rule.count.is_none() && event.starts_at + duration <= range_start {
        let diff_days = (range_start - duration - event.starts_at).num_days();
        if diff_days > 0 {
            step_index = (diff_days / interval_days).saturating_sub(1).max(0);
        }
    }

    let mut generated_total: u32 = 0;
    let mut iterations: usize = 0;

    loop {
        if iterations >= SAFETY_STEP_LIMIT || results.len() >= cap {
            break;
        }
        iterations += 1;

        let occ_start = event.starts_at + Duration::days(step_index.saturating_mul(interval_days));
        if occ_start >= range_end {
            break;
        }
        if let Some(until) = rule.until
            && occ_start > until
        {
            break;
        }
        if let Some(limit) = rule.count {
            if generated_total >= limit {
                break;
            }
            generated_total += 1;
        }

        let occ_end = occ_start + duration;
        if occ_end > range_start {
            results.push(make_occurrence(event, occ_start, occ_end, true));
        }
        step_index += 1;
    }

    Ok(results)
}

fn expand_weekly(
    event: &CalendarEventSummary,
    rule: &ParsedRrule,
    duration: Duration,
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    cap: usize,
) -> Result<Vec<CalendarEventOccurrence>, AppError> {
    let offset = resolve_timezone_offset(&event.timezone);
    let local_start = event.starts_at.with_timezone(&offset);
    let local_time = local_start.time();
    let start_date = local_start.date_naive();
    let monday_offset = i64::from(start_date.weekday().num_days_from_monday());
    let base_monday = start_date - Duration::days(monday_offset);

    let weekdays: Vec<Weekday> = if rule.byday.is_empty() {
        vec![start_date.weekday()]
    } else {
        rule.byday.clone()
    };

    let interval_weeks = i64::from(rule.interval);
    let mut week_index: i64 = 0;
    if rule.count.is_none() && event.starts_at + duration <= range_start {
        let local_range_start = (range_start - duration).with_timezone(&offset).date_naive();
        let diff_weeks = (local_range_start - base_monday).num_days() / 7;
        if diff_weeks > 0 {
            week_index = (diff_weeks / interval_weeks).saturating_sub(1).max(0);
        }
    }

    let mut results = Vec::new();
    let mut generated_total: u32 = 0;
    let mut iterations: usize = 0;

    'weeks: loop {
        if iterations >= SAFETY_STEP_LIMIT || results.len() >= cap {
            break;
        }
        iterations += 1;

        let week_monday =
            base_monday + Duration::days(week_index.saturating_mul(interval_weeks * 7));
        let mut any_before_range_end = false;

        for &day in &weekdays {
            let target_date = week_monday + Duration::days(i64::from(day.num_days_from_monday()));
            let naive_dt = NaiveDateTime::new(target_date, local_time);
            let Some(local_dt) = offset.from_local_datetime(&naive_dt).earliest() else {
                continue;
            };
            let occ_start = local_dt.with_timezone(&Utc);

            if occ_start < event.starts_at {
                continue;
            }
            if occ_start >= range_end {
                continue;
            }
            any_before_range_end = true;

            if let Some(until) = rule.until
                && occ_start > until
            {
                break 'weeks;
            }
            if let Some(limit) = rule.count {
                if generated_total >= limit {
                    break 'weeks;
                }
                generated_total += 1;
            }

            let occ_end = occ_start + duration;
            if occ_end > range_start {
                results.push(make_occurrence(event, occ_start, occ_end, true));
                if results.len() >= cap {
                    break 'weeks;
                }
            }
        }

        // If the entire week's Monday is already past range_end, stop.
        let week_monday_dt = NaiveDateTime::new(week_monday, local_time);
        if let Some(local_mon) = offset.from_local_datetime(&week_monday_dt).earliest()
            && local_mon.with_timezone(&Utc) >= range_end
            && !any_before_range_end
        {
            break;
        }

        week_index += 1;
    }

    Ok(results)
}

fn expand_monthly(
    event: &CalendarEventSummary,
    rule: &ParsedRrule,
    duration: Duration,
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    cap: usize,
) -> Result<Vec<CalendarEventOccurrence>, AppError> {
    let offset = resolve_timezone_offset(&event.timezone);
    let local_start = event.starts_at.with_timezone(&offset);
    let local_time = local_start.time();
    let start_year = local_start.year();
    let start_month_zero = i32::try_from(local_start.month0()).unwrap_or(0);
    let target_day = local_start.day();

    let interval_months = i32::try_from(rule.interval).unwrap_or(1);
    let mut step_index: i32 = 0;

    if rule.count.is_none() && event.starts_at + duration <= range_start {
        let local_range = (range_start - duration).with_timezone(&offset);
        let diff_months = (local_range.year() - start_year) * 12
            + (i32::try_from(local_range.month0()).unwrap_or(0) - start_month_zero);
        if diff_months > 0 {
            step_index = (diff_months / interval_months).saturating_sub(1).max(0);
        }
    }

    let mut results = Vec::new();
    let mut generated_total: u32 = 0;
    let mut iterations: usize = 0;

    loop {
        if iterations >= SAFETY_STEP_LIMIT || results.len() >= cap {
            break;
        }
        iterations += 1;

        let total_months =
            start_month_zero.saturating_add(step_index.saturating_mul(interval_months));
        let year = start_year.saturating_add(total_months.div_euclid(12));
        let month = u32::try_from(total_months.rem_euclid(12) + 1).unwrap_or(1);
        let clamped_day = target_day.min(days_in_month(year, month));

        let Some(date) = NaiveDate::from_ymd_opt(year, month, clamped_day) else {
            break;
        };
        let naive_dt = NaiveDateTime::new(date, local_time);
        let Some(local_dt) = offset.from_local_datetime(&naive_dt).earliest() else {
            step_index += 1;
            continue;
        };
        let occ_start = local_dt.with_timezone(&Utc);

        if occ_start >= range_end {
            break;
        }
        if let Some(until) = rule.until
            && occ_start > until
        {
            break;
        }
        if let Some(limit) = rule.count {
            if generated_total >= limit {
                break;
            }
            generated_total += 1;
        }

        let occ_end = occ_start + duration;
        if occ_end > range_start {
            results.push(make_occurrence(event, occ_start, occ_end, true));
        }
        step_index += 1;
    }

    Ok(results)
}

fn make_occurrence(
    event: &CalendarEventSummary,
    starts_at: DateTime<Utc>,
    ends_at: DateTime<Utc>,
    is_recurring: bool,
) -> CalendarEventOccurrence {
    CalendarEventOccurrence {
        event_id: event.id,
        calendar_id: event.calendar_id,
        space_id: event.space_id,
        title: event.title.clone(),
        location: event.location.clone(),
        starts_at,
        ends_at,
        all_day: event.all_day,
        status: event.status,
        is_recurring,
        rrule: event.rrule.clone(),
    }
}

fn parse_rrule_until(raw: &str) -> Result<DateTime<Utc>, AppError> {
    if raw.len() == 16 && raw.ends_with('Z') {
        let naive = NaiveDateTime::parse_from_str(raw, "%Y%m%dT%H%M%SZ")
            .map_err(|_| AppError::BadRequest(format!("invalid RRULE UNTIL '{raw}'")))?;
        return Ok(DateTime::<Utc>::from_naive_utc_and_offset(naive, Utc));
    }
    if raw.len() == 8 && raw.chars().all(|c| c.is_ascii_digit()) {
        let date = NaiveDate::parse_from_str(raw, "%Y%m%d")
            .map_err(|_| AppError::BadRequest(format!("invalid RRULE UNTIL date '{raw}'")))?;
        let Some(naive) = date.and_hms_opt(23, 59, 59) else {
            return Err(AppError::BadRequest(format!("invalid RRULE UNTIL '{raw}'")));
        };
        return Ok(DateTime::<Utc>::from_naive_utc_and_offset(naive, Utc));
    }
    Err(AppError::BadRequest(format!(
        "invalid RRULE UNTIL '{raw}' (expected YYYYMMDDTHHMMSSZ or YYYYMMDD)"
    )))
}

fn parse_ics_weekday(raw: &str) -> Result<Weekday, AppError> {
    match raw.to_ascii_uppercase().as_str() {
        "MO" => Ok(Weekday::Mon),
        "TU" => Ok(Weekday::Tue),
        "WE" => Ok(Weekday::Wed),
        "TH" => Ok(Weekday::Thu),
        "FR" => Ok(Weekday::Fri),
        "SA" => Ok(Weekday::Sat),
        "SU" => Ok(Weekday::Sun),
        other => Err(AppError::BadRequest(format!(
            "invalid RRULE BYDAY token '{other}'"
        ))),
    }
}

const fn weekday_to_ics(day: Weekday) -> &'static str {
    match day {
        Weekday::Mon => "MO",
        Weekday::Tue => "TU",
        Weekday::Wed => "WE",
        Weekday::Thu => "TH",
        Weekday::Fri => "FR",
        Weekday::Sat => "SA",
        Weekday::Sun => "SU",
    }
}

const fn is_leap_year(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

const fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 30,
    }
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;
    use fdbase_proto::{CalendarEventId, CalendarId, OrgId, SpaceId};

    use super::*;

    fn sample_event(
        starts_at: DateTime<Utc>,
        ends_at: DateTime<Utc>,
        rrule: Option<&str>,
        status: CalendarEventStatus,
    ) -> CalendarEventSummary {
        CalendarEventSummary {
            id: CalendarEventId::new(),
            calendar_id: CalendarId::new(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            title: "Standup".to_string(),
            description: String::new(),
            location: "Room A".to_string(),
            starts_at,
            ends_at,
            all_day: false,
            timezone: "UTC".to_string(),
            rrule: rrule.map(str::to_string),
            status,
            attendees: Vec::new(),
            linked_uris: Vec::new(),
            external_uid: None,
            created_by: None,
            created_at: starts_at,
            updated_at: starts_at,
        }
    }

    fn utc(y: i32, m: u32, d: u32, hh: u32, mm: u32) -> Result<DateTime<Utc>, String> {
        Utc.with_ymd_and_hms(y, m, d, hh, mm, 0)
            .single()
            .ok_or_else(|| format!("invalid date {y}-{m}-{d} {hh}:{mm}"))
    }

    #[test]
    fn parse_rrule_validates_and_rejects_malformed_rules() -> Result<(), Box<dyn std::error::Error>>
    {
        let parsed = parse_rrule("RRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=10;BYDAY=FR,MO,WE")?;
        assert_eq!(parsed.freq, RruleFreq::Weekly);
        assert_eq!(parsed.interval, 2);
        assert_eq!(parsed.count, Some(10));
        assert_eq!(parsed.byday, vec![Weekday::Mon, Weekday::Wed, Weekday::Fri]);
        assert_eq!(
            parsed.to_canonical_string(),
            "FREQ=WEEKLY;INTERVAL=2;COUNT=10;BYDAY=MO,WE,FR"
        );

        assert!(matches!(
            parse_rrule("FREQ=YEARLY"),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            parse_rrule("INTERVAL=2"),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            parse_rrule("FREQ=DAILY;COUNT=0"),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            parse_rrule("FREQ=WEEKLY;BYDAY=XX"),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(parse_rrule(""), Err(AppError::BadRequest(_))));
        Ok(())
    }

    #[test]
    fn expand_daily_weekly_byday_and_monthly_clamping() -> Result<(), Box<dyn std::error::Error>> {
        // DAILY with COUNT=3
        let daily = sample_event(
            utc(2026, 3, 1, 9, 0)?,
            utc(2026, 3, 1, 9, 30)?,
            Some("FREQ=DAILY;INTERVAL=2;COUNT=3"),
            CalendarEventStatus::Confirmed,
        );
        let daily_occs =
            expand_event_occurrences(&daily, utc(2026, 3, 1, 0, 0)?, utc(2026, 3, 15, 0, 0)?, 50)?;
        assert_eq!(daily_occs.len(), 3);
        assert_eq!(daily_occs[0].starts_at, utc(2026, 3, 1, 9, 0)?);
        assert_eq!(daily_occs[1].starts_at, utc(2026, 3, 3, 9, 0)?);
        assert_eq!(daily_occs[2].starts_at, utc(2026, 3, 5, 9, 0)?);
        assert_eq!(daily_occs[2].ends_at, utc(2026, 3, 5, 9, 30)?);

        // WEEKLY with BYDAY=MO,WE,FR and UNTIL
        // 2026-03-02 is Monday
        let weekly = sample_event(
            utc(2026, 3, 2, 10, 0)?,
            utc(2026, 3, 2, 11, 0)?,
            Some("FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20260309T235959Z"),
            CalendarEventStatus::Confirmed,
        );
        let weekly_occs =
            expand_event_occurrences(&weekly, utc(2026, 3, 1, 0, 0)?, utc(2026, 3, 31, 0, 0)?, 50)?;
        assert_eq!(weekly_occs.len(), 4);
        assert_eq!(weekly_occs[0].starts_at, utc(2026, 3, 2, 10, 0)?);
        assert_eq!(weekly_occs[1].starts_at, utc(2026, 3, 4, 10, 0)?);
        assert_eq!(weekly_occs[2].starts_at, utc(2026, 3, 6, 10, 0)?);
        assert_eq!(weekly_occs[3].starts_at, utc(2026, 3, 9, 10, 0)?);

        // MONTHLY day-clamping: Jan 31 -> Feb 28 (2026 non-leap) -> Mar 31 -> Apr 30
        let monthly = sample_event(
            utc(2026, 1, 31, 14, 0)?,
            utc(2026, 1, 31, 15, 0)?,
            Some("FREQ=MONTHLY;COUNT=4"),
            CalendarEventStatus::Confirmed,
        );
        let monthly_occs =
            expand_event_occurrences(&monthly, utc(2026, 1, 1, 0, 0)?, utc(2026, 6, 1, 0, 0)?, 50)?;
        assert_eq!(monthly_occs.len(), 4);
        assert_eq!(monthly_occs[0].starts_at, utc(2026, 1, 31, 14, 0)?);
        assert_eq!(monthly_occs[1].starts_at, utc(2026, 2, 28, 14, 0)?);
        assert_eq!(monthly_occs[2].starts_at, utc(2026, 3, 31, 14, 0)?);
        assert_eq!(monthly_occs[3].starts_at, utc(2026, 4, 30, 14, 0)?);
        Ok(())
    }

    #[test]
    fn detect_conflicts_finds_overlaps_and_ignores_cancelled()
    -> Result<(), Box<dyn std::error::Error>> {
        let ev_a = sample_event(
            utc(2026, 4, 1, 10, 0)?,
            utc(2026, 4, 1, 11, 0)?,
            None,
            CalendarEventStatus::Confirmed,
        );
        let ev_b = sample_event(
            utc(2026, 4, 1, 10, 30)?,
            utc(2026, 4, 1, 11, 30)?,
            None,
            CalendarEventStatus::Tentative,
        );
        let ev_cancelled = sample_event(
            utc(2026, 4, 1, 10, 15)?,
            utc(2026, 4, 1, 10, 45)?,
            None,
            CalendarEventStatus::Cancelled,
        );
        let ev_adjacent = sample_event(
            utc(2026, 4, 1, 11, 0)?,
            utc(2026, 4, 1, 12, 0)?,
            None,
            CalendarEventStatus::Confirmed,
        );

        let occurrences = vec![
            make_occurrence(&ev_a, ev_a.starts_at, ev_a.ends_at, false),
            make_occurrence(&ev_b, ev_b.starts_at, ev_b.ends_at, false),
            make_occurrence(
                &ev_cancelled,
                ev_cancelled.starts_at,
                ev_cancelled.ends_at,
                false,
            ),
            make_occurrence(
                &ev_adjacent,
                ev_adjacent.starts_at,
                ev_adjacent.ends_at,
                false,
            ),
        ];

        let conflicts = detect_conflicts(&occurrences);
        // (ev_a, ev_b) overlap [10:30, 11:00] and (ev_b, ev_adjacent) overlap [11:00, 11:30].
        // ev_cancelled is excluded; (ev_a, ev_adjacent) touch at 11:00 so no overlap.
        assert_eq!(conflicts.len(), 2);
        assert_eq!(conflicts[0].overlap_start, utc(2026, 4, 1, 10, 30)?);
        assert_eq!(conflicts[0].overlap_end, utc(2026, 4, 1, 11, 0)?);
        assert_eq!(conflicts[1].overlap_start, utc(2026, 4, 1, 11, 0)?);
        assert_eq!(conflicts[1].overlap_end, utc(2026, 4, 1, 11, 30)?);
        Ok(())
    }
}
