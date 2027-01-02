//! RFC 5545 RRULE parser (backed by `rrule 0.14`), conflict detector,
//! and working-hours free-slot finder.

use std::collections::{HashMap, HashSet};
use std::str::FromStr;

use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, Utc, Weekday};
use fdbase_proto::dto::calendar::{
    CalendarConflict, CalendarEventOccurrence, CalendarEventTransparency, CalendarFreeSlot,
};
use fdbase_proto::{AppError, CalendarEventStatus};

use crate::domain::CalendarTimezone;
pub use crate::rrule_expand::{
    expand_event_occurrences, expand_event_occurrences_bounded,
    expand_event_occurrences_with_rdates_bounded,
};

const MAX_INTERVAL: u32 = 3_660;
const MAX_FREE_SLOT_DAYS: usize = 366;

/// Supported RFC 5545 recurrence frequencies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RruleFreq {
    Hourly,
    Daily,
    Weekly,
    Monthly,
    Yearly,
}

impl RruleFreq {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Hourly => "HOURLY",
            Self::Daily => "DAILY",
            Self::Weekly => "WEEKLY",
            Self::Monthly => "MONTHLY",
            Self::Yearly => "YEARLY",
        }
    }

    pub(crate) const fn to_crate_freq(self) -> rrule::Frequency {
        match self {
            Self::Hourly => rrule::Frequency::Hourly,
            Self::Daily => rrule::Frequency::Daily,
            Self::Weekly => rrule::Frequency::Weekly,
            Self::Monthly => rrule::Frequency::Monthly,
            Self::Yearly => rrule::Frequency::Yearly,
        }
    }
}

/// RFC 5545 `BYDAY` entry supporting optional positive/negative ordinals (e.g. `MO`, `2MO`, `-1FR`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ByDaySpec {
    pub nth: Option<i8>,
    pub weekday: Weekday,
}

impl ByDaySpec {
    /// Formats this `BYDAY` token into canonical RFC 5545 syntax (e.g. `MO`, `2MO`, `-1FR`).
    #[must_use]
    pub fn to_ics_string(self) -> String {
        match self.nth {
            Some(n) => format!("{n}{}", weekday_to_ics(self.weekday)),
            None => weekday_to_ics(self.weekday).to_string(),
        }
    }

    pub(crate) fn to_nweekday(self) -> rrule::NWeekday {
        match self.nth {
            Some(n) => rrule::NWeekday::Nth(i16::from(n), self.weekday),
            None => rrule::NWeekday::Every(self.weekday),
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
    pub wkst: Option<Weekday>,
    pub bymonth: Vec<u8>,
    pub byweekno: Vec<i8>,
    pub byyearday: Vec<i16>,
    pub bymonthday: Vec<i8>,
    pub byday: Vec<ByDaySpec>,
    pub byhour: Vec<u8>,
    pub byminute: Vec<u8>,
    pub bysecond: Vec<u8>,
    pub bysetpos: Vec<i16>,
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
        if let Some(wkst) = self.wkst {
            parts.push(format!("WKST={}", weekday_to_ics(wkst)));
        }
        if !self.bymonth.is_empty() {
            parts.push(format!("BYMONTH={}", join_display(&self.bymonth)));
        }
        if !self.byweekno.is_empty() {
            parts.push(format!("BYWEEKNO={}", join_display(&self.byweekno)));
        }
        if !self.byyearday.is_empty() {
            parts.push(format!("BYYEARDAY={}", join_display(&self.byyearday)));
        }
        if !self.bymonthday.is_empty() {
            parts.push(format!("BYMONTHDAY={}", join_display(&self.bymonthday)));
        }
        if !self.byday.is_empty() {
            let days = self
                .byday
                .iter()
                .map(|spec| spec.to_ics_string())
                .collect::<Vec<_>>()
                .join(",");
            parts.push(format!("BYDAY={days}"));
        }
        if !self.byhour.is_empty() {
            parts.push(format!("BYHOUR={}", join_display(&self.byhour)));
        }
        if !self.byminute.is_empty() {
            parts.push(format!("BYMINUTE={}", join_display(&self.byminute)));
        }
        if !self.bysecond.is_empty() {
            parts.push(format!("BYSECOND={}", join_display(&self.bysecond)));
        }
        if !self.bysetpos.is_empty() {
            parts.push(format!("BYSETPOS={}", join_display(&self.bysetpos)));
        }
        parts.join(";")
    }

    /// Converts this parsed rule into a `rrule::RRule<Unvalidated>` for expansion.
    /// `until_override` allows shifting `UNTIL` for fixed-offset expansion.
    pub(crate) fn to_crate_rrule(
        &self,
        until_override: Option<DateTime<Utc>>,
    ) -> Result<rrule::RRule<rrule::Unvalidated>, AppError> {
        let interval_u16 = u16::try_from(self.interval).map_err(|_| {
            AppError::BadRequest(format!("invalid RRULE INTERVAL {}", self.interval))
        })?;

        let mut rule = rrule::RRule::new(self.freq.to_crate_freq()).interval(interval_u16);
        if let Some(count) = self.count {
            rule = rule.count(count);
        }
        if let Some(until) = until_override.or(self.until) {
            rule = rule.until(until.with_timezone(&rrule::Tz::UTC));
        }
        if let Some(wkst) = self.wkst {
            rule = rule.week_start(wkst);
        }
        if !self.bymonth.is_empty() {
            let months: Vec<chrono::Month> = self
                .bymonth
                .iter()
                .filter_map(|&m| chrono::Month::try_from(m).ok())
                .collect();
            rule = rule.by_month(&months);
        }
        if !self.byweekno.is_empty() {
            rule = rule.by_week_no(self.byweekno.clone());
        }
        if !self.byyearday.is_empty() {
            rule = rule.by_year_day(self.byyearday.clone());
        }
        if !self.bymonthday.is_empty() {
            rule = rule.by_month_day(self.bymonthday.clone());
        }
        if !self.byday.is_empty() {
            let days = self.byday.iter().map(|d| d.to_nweekday()).collect();
            rule = rule.by_weekday(days);
        }
        if !self.byhour.is_empty() {
            rule = rule.by_hour(self.byhour.clone());
        }
        if !self.byminute.is_empty() {
            rule = rule.by_minute(self.byminute.clone());
        }
        if !self.bysecond.is_empty() {
            rule = rule.by_second(self.bysecond.clone());
        }
        if !self.bysetpos.is_empty() {
            let pos = self.bysetpos.iter().map(|&p| i32::from(p)).collect();
            rule = rule.by_set_pos(pos);
        }
        Ok(rule)
    }
}

/// Parses and validates an RFC 5545 RRULE string via `rrule 0.14`, supporting `HOURLY`/`DAILY`/
/// `WEEKLY`/`MONTHLY`/`YEARLY`, `BYWEEKNO`, `BYYEARDAY`, `BYHOUR`/`BYMINUTE`/`BYSECOND`,
/// `COUNT > 500`, and warning-degrading unknown extension parameters (e.g. `RSCALE`, `SKIP`).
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

    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut sanitized_parts: Vec<String> = Vec::new();
    let mut has_wkst = false;
    let mut saw_count = false;
    let mut saw_until = false;
    let mut parsed_until: Option<DateTime<Utc>> = None;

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
        if key.is_empty() || val.is_empty() {
            return Err(AppError::BadRequest(format!(
                "RRULE parameter '{key}' cannot be empty"
            )));
        }

        if !is_known_rrule_param(&key) {
            tracing::warn!(
                rrule_param = %key,
                raw_rrule = %body,
                "ignoring unsupported RRULE extension parameter"
            );
            continue;
        }

        if !seen_keys.insert(key.clone()) {
            return Err(AppError::BadRequest(format!("duplicate {key} in RRULE")));
        }

        match key.as_str() {
            "UNTIL" => {
                saw_until = true;
                let until_dt = parse_rrule_until(val)?;
                parsed_until = Some(until_dt);
                sanitized_parts.push(format!("UNTIL={}", until_dt.format("%Y%m%dT%H%M%SZ")));
            }
            "COUNT" => {
                saw_count = true;
                sanitized_parts.push(format!("COUNT={val}"));
            }
            "WKST" => {
                has_wkst = true;
                sanitized_parts.push(format!("WKST={}", val.to_ascii_uppercase()));
            }
            "BYDAY" => {
                // Validate each BYDAY token strictly (rejects e.g. invalid ordinal 0MO or >53)
                for token in val.split(',') {
                    let _ = parse_byday_token(token.trim())?;
                }
                sanitized_parts.push(format!("BYDAY={}", val.to_ascii_uppercase()));
            }
            _ => {
                sanitized_parts.push(format!("{key}={}", val.to_ascii_uppercase()));
            }
        }
    }

    if saw_count && saw_until {
        return Err(AppError::BadRequest(
            "RRULE cannot specify both COUNT and UNTIL".into(),
        ));
    }

    let sanitized = sanitized_parts.join(";");
    let crate_rule = rrule::RRule::<rrule::Unvalidated>::from_str(&sanitized)
        .map_err(|err| AppError::BadRequest(format!("invalid RRULE '{raw}': {err}")))?;

    let freq = match crate_rule.get_freq() {
        rrule::Frequency::Hourly => RruleFreq::Hourly,
        rrule::Frequency::Daily => RruleFreq::Daily,
        rrule::Frequency::Weekly => RruleFreq::Weekly,
        rrule::Frequency::Monthly => RruleFreq::Monthly,
        rrule::Frequency::Yearly => RruleFreq::Yearly,
        other => {
            return Err(AppError::BadRequest(format!(
                "unsupported RRULE FREQ '{other}'"
            )));
        }
    };

    let interval = u32::from(crate_rule.get_interval());
    if !(1..=MAX_INTERVAL).contains(&interval) {
        return Err(AppError::BadRequest(format!(
            "RRULE INTERVAL must be between 1 and {MAX_INTERVAL}"
        )));
    }

    let count = crate_rule.get_count();
    if count == Some(0) {
        return Err(AppError::BadRequest(
            "RRULE COUNT must be at least 1".into(),
        ));
    }

    let mut bymonth: Vec<u8> = crate_rule.get_by_month().to_vec();
    bymonth.sort_unstable();
    bymonth.dedup();

    let mut byweekno: Vec<i8> = crate_rule.get_by_week_no().to_vec();
    if byweekno.contains(&0) {
        return Err(AppError::BadRequest(
            "RRULE BYWEEKNO cannot contain 0".into(),
        ));
    }
    if !byweekno.is_empty() && freq != RruleFreq::Yearly {
        return Err(AppError::BadRequest(format!(
            "RRULE BYWEEKNO is only valid with FREQ=YEARLY (got FREQ={})",
            freq.as_str()
        )));
    }
    byweekno.sort_unstable();
    byweekno.dedup();

    let mut byyearday: Vec<i16> = crate_rule.get_by_year_day().to_vec();
    if byyearday.contains(&0) {
        return Err(AppError::BadRequest(
            "RRULE BYYEARDAY cannot contain 0".into(),
        ));
    }
    if !byyearday.is_empty()
        && matches!(
            freq,
            RruleFreq::Daily | RruleFreq::Weekly | RruleFreq::Monthly
        )
    {
        return Err(AppError::BadRequest(format!(
            "RRULE BYYEARDAY is not valid with FREQ={}",
            freq.as_str()
        )));
    }
    byyearday.sort_unstable();
    byyearday.dedup();

    let mut bymonthday: Vec<i8> = crate_rule.get_by_month_day().to_vec();
    if bymonthday.contains(&0) {
        return Err(AppError::BadRequest(
            "RRULE BYMONTHDAY cannot contain 0".into(),
        ));
    }
    if !bymonthday.is_empty() && freq == RruleFreq::Weekly {
        return Err(AppError::BadRequest(
            "RRULE BYMONTHDAY is not valid with FREQ=WEEKLY".into(),
        ));
    }
    bymonthday.sort_unstable();
    bymonthday.dedup();

    let mut byday: Vec<ByDaySpec> = Vec::with_capacity(crate_rule.get_by_weekday().len());
    for item in crate_rule.get_by_weekday() {
        let spec = match *item {
            rrule::NWeekday::Every(weekday) => ByDaySpec { nth: None, weekday },
            rrule::NWeekday::Nth(n, weekday) => {
                let nth = i8::try_from(n).map_err(|_| {
                    AppError::BadRequest(format!("RRULE BYDAY ordinal '{n}' out of range"))
                })?;
                ByDaySpec {
                    nth: Some(nth),
                    weekday,
                }
            }
        };
        if !byday.contains(&spec) {
            byday.push(spec);
        }
    }
    byday.sort_by_key(|d| (d.weekday.num_days_from_monday(), d.nth));

    if matches!(
        freq,
        RruleFreq::Hourly | RruleFreq::Daily | RruleFreq::Weekly
    ) && byday.iter().any(|spec| spec.nth.is_some())
    {
        return Err(AppError::BadRequest(format!(
            "ordinal BYDAY is not valid with FREQ={}",
            freq.as_str()
        )));
    }

    let mut byhour: Vec<u8> = crate_rule.get_by_hour().to_vec();
    byhour.sort_unstable();
    byhour.dedup();

    let mut byminute: Vec<u8> = crate_rule.get_by_minute().to_vec();
    byminute.sort_unstable();
    byminute.dedup();

    let mut bysecond: Vec<u8> = crate_rule.get_by_second().to_vec();
    bysecond.sort_unstable();
    bysecond.dedup();

    let mut bysetpos: Vec<i16> = Vec::with_capacity(crate_rule.get_by_set_pos().len());
    for &p in crate_rule.get_by_set_pos() {
        if p == 0 || !(-366..=366).contains(&p) {
            return Err(AppError::BadRequest(format!(
                "RRULE BYSETPOS value '{p}' must be in -366..-1 or 1..366"
            )));
        }
        let pos = i16::try_from(p)
            .map_err(|_| AppError::BadRequest(format!("invalid RRULE BYSETPOS '{p}'")))?;
        if !bysetpos.contains(&pos) {
            bysetpos.push(pos);
        }
    }
    bysetpos.sort_unstable();

    Ok(ParsedRrule {
        freq,
        interval,
        count,
        until: parsed_until,
        wkst: has_wkst.then(|| crate_rule.get_week_start()),
        bymonth,
        byweekno,
        byyearday,
        bymonthday,
        byday,
        byhour,
        byminute,
        bysecond,
        bysetpos,
    })
}

/// Validates an RRULE string and returns its canonical RFC 5545 representation.
pub fn validate_rrule(raw: &str) -> Result<String, AppError> {
    let parsed = parse_rrule(raw)?;
    Ok(parsed.to_canonical_string())
}

/// Detects all overlapping pairs among expanded occurrences, excluding `Cancelled` and `Transparent` events.
/// Results are sorted deterministically by `(overlap_start, overlap_end, event_a.event_id, event_b.event_id)`.
#[must_use]
pub fn detect_conflicts(occurrences: &[CalendarEventOccurrence]) -> Vec<CalendarConflict> {
    let mut active: Vec<CalendarEventOccurrence> = occurrences
        .iter()
        .filter(|occ| {
            occ.status != CalendarEventStatus::Cancelled
                && occ.transparency != CalendarEventTransparency::Transparent
        })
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

/// Computes available free time slots of `duration_minutes` within daily working hours
/// `[work_start_hour, work_end_hour)` in `tz`, ignoring `Cancelled` and `Transparent` occurrences.
///
/// Delegates to [`compute_free_slots_with_overrides`] with an empty override map.
#[allow(clippy::too_many_arguments)]
// reason: pure scheduling algorithm taking occurrences, range bounds, timezone, slot duration, work hours, and result cap
#[must_use]
pub fn compute_free_slots(
    occurrences: &[CalendarEventOccurrence],
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    tz: CalendarTimezone,
    duration_minutes: u32,
    work_start_hour: u8,
    work_end_hour: u8,
    max_results: usize,
) -> Vec<CalendarFreeSlot> {
    let empty = HashMap::new();
    compute_free_slots_with_overrides(
        occurrences,
        range_start,
        range_end,
        tz,
        duration_minutes,
        work_start_hour,
        work_end_hour,
        max_results,
        &empty,
    )
}

/// Computes available free time slots of `duration_minutes` within daily working hours
/// `[work_start_hour, work_end_hour)` in `tz`, respecting statutory holiday & makeup-workday
/// overrides (`workday_overrides`):
/// - `Some(&false)`: non-working day (e.g. statutory holiday on a weekday) — skipped.
/// - `Some(&true)`: working day (e.g. weekend makeup workday / 调休补班) — included.
/// - `None`: default weekday schedule (Monday–Friday included, Saturday/Sunday skipped).
#[allow(clippy::too_many_arguments)]
// reason: pure scheduling algorithm extending compute_free_slots with statutory workday/holiday overrides
#[must_use]
pub fn compute_free_slots_with_overrides(
    occurrences: &[CalendarEventOccurrence],
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    tz: CalendarTimezone,
    duration_minutes: u32,
    work_start_hour: u8,
    work_end_hour: u8,
    max_results: usize,
    workday_overrides: &HashMap<NaiveDate, bool>,
) -> Vec<CalendarFreeSlot> {
    if range_end <= range_start
        || duration_minutes == 0
        || max_results == 0
        || work_start_hour >= work_end_hour
        || work_end_hour > 24
    {
        return Vec::new();
    }

    let slot_dur = Duration::minutes(i64::from(duration_minutes));

    let mut busy: Vec<(DateTime<Utc>, DateTime<Utc>)> = occurrences
        .iter()
        .filter(|occ| {
            occ.status != CalendarEventStatus::Cancelled
                && occ.transparency != CalendarEventTransparency::Transparent
                && occ.ends_at > range_start
                && occ.starts_at < range_end
        })
        .map(|occ| (occ.starts_at.max(range_start), occ.ends_at.min(range_end)))
        .collect();
    busy.sort_by_key(|(s, e)| (*s, *e));

    let mut merged_busy: Vec<(DateTime<Utc>, DateTime<Utc>)> = Vec::with_capacity(busy.len());
    for (start, end) in busy {
        if let Some(last) = merged_busy.last_mut()
            && start <= last.1
        {
            if end > last.1 {
                last.1 = end;
            }
            continue;
        }
        merged_busy.push((start, end));
    }

    let start_day = tz.local_date(range_start);
    let end_day = tz.local_date(range_end - Duration::nanoseconds(1));

    let mut slots = Vec::with_capacity(max_results.min(32));
    let mut day = start_day;
    let mut days_checked = 0usize;

    while day <= end_day && slots.len() < max_results && days_checked < MAX_FREE_SLOT_DAYS {
        days_checked += 1;

        if !is_workday(day, workday_overrides) {
            day += Duration::days(1);
            continue;
        }

        let Some(win_start_naive) = day.and_hms_opt(u32::from(work_start_hour), 0, 0) else {
            day += Duration::days(1);
            continue;
        };
        let win_end_naive = if work_end_hour == 24 {
            (day + Duration::days(1)).and_hms_opt(0, 0, 0)
        } else {
            day.and_hms_opt(u32::from(work_end_hour), 0, 0)
        };
        let Some(win_end_naive) = win_end_naive else {
            day += Duration::days(1);
            continue;
        };

        if let (Some(raw_start), Some(raw_end)) = (
            tz.local_to_utc(win_start_naive),
            tz.local_to_utc(win_end_naive),
        ) {
            let win_start = raw_start.max(range_start);
            let win_end = raw_end.min(range_end);

            if win_end > win_start {
                let mut cursor = win_start;
                for &(b_start, b_end) in &merged_busy {
                    if b_end <= cursor {
                        continue;
                    }
                    if b_start >= win_end {
                        break;
                    }
                    if b_start > cursor {
                        emit_slots_in_gap(cursor, b_start, slot_dur, max_results, &mut slots);
                        if slots.len() >= max_results {
                            break;
                        }
                    }
                    if b_end > cursor {
                        cursor = b_end;
                    }
                    if cursor >= win_end {
                        break;
                    }
                }
                if cursor < win_end && slots.len() < max_results {
                    emit_slots_in_gap(cursor, win_end, slot_dur, max_results, &mut slots);
                }
            }
        }

        day += Duration::days(1);
    }

    slots
}

fn is_workday(day: NaiveDate, workday_overrides: &HashMap<NaiveDate, bool>) -> bool {
    if let Some(&override_workday) = workday_overrides.get(&day) {
        return override_workday;
    }
    !matches!(day.weekday(), Weekday::Sat | Weekday::Sun)
}

fn emit_slots_in_gap(
    gap_start: DateTime<Utc>,
    gap_end: DateTime<Utc>,
    slot_dur: Duration,
    max_results: usize,
    out: &mut Vec<CalendarFreeSlot>,
) {
    let mut cursor = gap_start;
    while cursor + slot_dur <= gap_end && out.len() < max_results {
        let next = cursor + slot_dur;
        out.push(CalendarFreeSlot {
            starts_at: cursor,
            ends_at: next,
        });
        cursor = next;
    }
}

fn is_known_rrule_param(key: &str) -> bool {
    matches!(
        key,
        "FREQ"
            | "INTERVAL"
            | "COUNT"
            | "UNTIL"
            | "WKST"
            | "BYMONTH"
            | "BYWEEKNO"
            | "BYYEARDAY"
            | "BYMONTHDAY"
            | "BYDAY"
            | "BYHOUR"
            | "BYMINUTE"
            | "BYSECOND"
            | "BYSETPOS"
    )
}

fn join_display<T: ToString>(items: &[T]) -> String {
    items
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join(",")
}

fn parse_rrule_until(raw: &str) -> Result<DateTime<Utc>, AppError> {
    let upper = raw.trim().to_ascii_uppercase();
    if upper.len() == 16 && upper.ends_with('Z') {
        let naive = NaiveDateTime::parse_from_str(&upper, "%Y%m%dT%H%M%SZ")
            .map_err(|_| AppError::BadRequest(format!("invalid RRULE UNTIL '{raw}'")))?;
        return Ok(DateTime::<Utc>::from_naive_utc_and_offset(naive, Utc));
    }
    if upper.len() == 15 && upper.as_bytes().get(8) == Some(&b'T') {
        let naive = NaiveDateTime::parse_from_str(&upper, "%Y%m%dT%H%M%S")
            .map_err(|_| AppError::BadRequest(format!("invalid RRULE UNTIL '{raw}'")))?;
        return Ok(DateTime::<Utc>::from_naive_utc_and_offset(naive, Utc));
    }
    if upper.len() == 8 && upper.chars().all(|c| c.is_ascii_digit()) {
        let date = NaiveDate::parse_from_str(&upper, "%Y%m%d")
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

fn parse_byday_token(raw: &str) -> Result<ByDaySpec, AppError> {
    let upper = raw.trim().to_ascii_uppercase();
    if upper.len() < 2 {
        return Err(AppError::BadRequest(format!(
            "invalid RRULE BYDAY token '{raw}'"
        )));
    }
    let split_idx = upper.len() - 2;
    let (prefix, day_part) = upper.split_at(split_idx);
    let weekday = parse_ics_weekday(day_part)?;
    let nth = if prefix.is_empty() {
        None
    } else {
        let parsed = prefix
            .parse::<i8>()
            .map_err(|_| AppError::BadRequest(format!("invalid RRULE BYDAY ordinal '{raw}'")))?;
        if parsed == 0 || !(-53..=53).contains(&parsed) {
            return Err(AppError::BadRequest(format!(
                "RRULE BYDAY ordinal '{parsed}' must be in -53..-1 or 1..53"
            )));
        }
        Some(parsed)
    };
    Ok(ByDaySpec { nth, weekday })
}

fn parse_ics_weekday(raw: &str) -> Result<Weekday, AppError> {
    match raw.trim().to_ascii_uppercase().as_str() {
        "MO" => Ok(Weekday::Mon),
        "TU" => Ok(Weekday::Tue),
        "WE" => Ok(Weekday::Wed),
        "TH" => Ok(Weekday::Thu),
        "FR" => Ok(Weekday::Fri),
        "SA" => Ok(Weekday::Sat),
        "SU" => Ok(Weekday::Sun),
        other => Err(AppError::BadRequest(format!(
            "invalid RRULE weekday token '{other}'"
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

#[cfg(test)]
mod tests {
    use chrono::TimeZone;
    use fdbase_proto::dto::calendar::CalendarEventSummary;
    use fdbase_proto::{CalendarEventId, CalendarId, OrgId, SpaceId};

    use super::*;
    use crate::domain::MAX_OCCURRENCES_PER_EVENT;
    use crate::rrule_expand::make_occurrence;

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
            transparency: CalendarEventTransparency::Opaque,
            exdates: Vec::new(),
            attendees: Vec::new(),
            linked_uris: Vec::new(),
            external_uid: None,
            recurrence_id: None,
            remote_etag: None,
            sync_origin: None,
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
    fn parse_rrule_validates_extended_syntax_and_rejects_malformed_rules()
    -> Result<(), Box<dyn std::error::Error>> {
        let parsed = parse_rrule("RRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=10;BYDAY=FR,MO,WE")?;
        assert_eq!(parsed.freq, RruleFreq::Weekly);
        assert_eq!(parsed.interval, 2);
        assert_eq!(parsed.count, Some(10));
        assert_eq!(
            parsed.byday,
            vec![
                ByDaySpec {
                    nth: None,
                    weekday: Weekday::Mon
                },
                ByDaySpec {
                    nth: None,
                    weekday: Weekday::Wed
                },
                ByDaySpec {
                    nth: None,
                    weekday: Weekday::Fri
                },
            ]
        );
        assert_eq!(
            parsed.to_canonical_string(),
            "FREQ=WEEKLY;INTERVAL=2;COUNT=10;BYDAY=MO,WE,FR"
        );

        let yearly = parse_rrule("FREQ=YEARLY;BYMONTH=11;BYDAY=4TH;WKST=SU;BYSETPOS=1;COUNT=3")?;
        assert_eq!(yearly.freq, RruleFreq::Yearly);
        assert_eq!(yearly.wkst, Some(Weekday::Sun));
        assert_eq!(yearly.bymonth, vec![11]);
        assert_eq!(yearly.bysetpos, vec![1]);
        assert_eq!(
            yearly.to_canonical_string(),
            "FREQ=YEARLY;COUNT=3;WKST=SU;BYMONTH=11;BYDAY=4TH;BYSETPOS=1"
        );

        // HOURLY, BYWEEKNO, BYYEARDAY, COUNT > 500, and unknown extension RSCALE are now supported.
        let hourly = parse_rrule("FREQ=HOURLY;INTERVAL=2;COUNT=6")?;
        assert_eq!(hourly.freq, RruleFreq::Hourly);
        assert_eq!(hourly.interval, 2);
        assert_eq!(hourly.count, Some(6));

        let with_rscale = parse_rrule("FREQ=YEARLY;RSCALE=CHINESE;SKIP=FORWARD;COUNT=1000")?;
        assert_eq!(with_rscale.freq, RruleFreq::Yearly);
        assert_eq!(with_rscale.count, Some(1000));
        assert_eq!(with_rscale.to_canonical_string(), "FREQ=YEARLY;COUNT=1000");

        assert!(matches!(
            parse_rrule("FREQ=DAILY;COUNT=5;UNTIL=20261231T235959Z"),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            parse_rrule("FREQ=WEEKLY;BYDAY=2MO"),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            parse_rrule("FREQ=INVALID"),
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
    fn expand_yearly_wkst_bymonthday_bysetpos_and_ordinal_byday()
    -> Result<(), Box<dyn std::error::Error>> {
        let ordinal_monthly = sample_event(
            utc(2026, 1, 1, 9, 0)?,
            utc(2026, 1, 1, 10, 0)?,
            Some("FREQ=MONTHLY;BYDAY=2MO,-1FR;COUNT=4"),
            CalendarEventStatus::Confirmed,
        );
        let occs = expand_event_occurrences(
            &ordinal_monthly,
            utc(2026, 1, 1, 0, 0)?,
            utc(2026, 4, 1, 0, 0)?,
            20,
        )?;
        assert_eq!(occs.len(), 4);
        assert_eq!(occs[0].starts_at, utc(2026, 1, 12, 9, 0)?);
        assert_eq!(occs[1].starts_at, utc(2026, 1, 30, 9, 0)?);
        assert_eq!(occs[2].starts_at, utc(2026, 2, 9, 9, 0)?);
        assert_eq!(occs[3].starts_at, utc(2026, 2, 27, 9, 0)?);

        let last_day = sample_event(
            utc(2026, 1, 31, 16, 0)?,
            utc(2026, 1, 31, 17, 0)?,
            Some("FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=3"),
            CalendarEventStatus::Confirmed,
        );
        let last_day_occs = expand_event_occurrences(
            &last_day,
            utc(2026, 1, 1, 0, 0)?,
            utc(2026, 5, 1, 0, 0)?,
            10,
        )?;
        assert_eq!(last_day_occs.len(), 3);
        assert_eq!(last_day_occs[0].starts_at, utc(2026, 1, 31, 16, 0)?);
        assert_eq!(last_day_occs[1].starts_at, utc(2026, 2, 28, 16, 0)?);
        assert_eq!(last_day_occs[2].starts_at, utc(2026, 3, 31, 16, 0)?);

        let last_weekday = sample_event(
            utc(2026, 1, 1, 17, 0)?,
            utc(2026, 1, 1, 17, 30)?,
            Some("FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=2"),
            CalendarEventStatus::Confirmed,
        );
        let lw_occs = expand_event_occurrences(
            &last_weekday,
            utc(2026, 1, 1, 0, 0)?,
            utc(2026, 4, 1, 0, 0)?,
            10,
        )?;
        assert_eq!(lw_occs.len(), 2);
        assert_eq!(lw_occs[0].starts_at, utc(2026, 1, 30, 17, 0)?);
        assert_eq!(lw_occs[1].starts_at, utc(2026, 2, 27, 17, 0)?);

        let thanksgiving = sample_event(
            utc(2026, 11, 26, 15, 0)?,
            utc(2026, 11, 26, 16, 0)?,
            Some("FREQ=YEARLY;BYMONTH=11;BYDAY=4TH;COUNT=2"),
            CalendarEventStatus::Confirmed,
        );
        let ty_occs = expand_event_occurrences(
            &thanksgiving,
            utc(2026, 1, 1, 0, 0)?,
            utc(2028, 12, 31, 0, 0)?,
            10,
        )?;
        assert_eq!(ty_occs.len(), 2);
        assert_eq!(ty_occs[0].starts_at, utc(2026, 11, 26, 15, 0)?);
        assert_eq!(ty_occs[1].starts_at, utc(2027, 11, 25, 15, 0)?);

        let wkst_su = sample_event(
            utc(2026, 6, 3, 9, 0)?,
            utc(2026, 6, 3, 9, 30)?,
            Some("FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,WE;WKST=SU;COUNT=3"),
            CalendarEventStatus::Confirmed,
        );
        let su_occs =
            expand_event_occurrences(&wkst_su, utc(2026, 6, 1, 0, 0)?, utc(2026, 7, 1, 0, 0)?, 10)?;
        assert_eq!(su_occs.len(), 3);
        assert_eq!(su_occs[0].starts_at, utc(2026, 6, 3, 9, 0)?);
        assert_eq!(su_occs[1].starts_at, utc(2026, 6, 14, 9, 0)?);
        assert_eq!(su_occs[2].starts_at, utc(2026, 6, 17, 9, 0)?);
        Ok(())
    }

    #[test]
    fn expand_preserves_local_wall_clock_across_america_new_york_dst_transition()
    -> Result<(), Box<dyn std::error::Error>> {
        let mut ev = sample_event(
            utc(2026, 3, 7, 14, 0)?,
            utc(2026, 3, 7, 14, 30)?,
            Some("FREQ=DAILY;COUNT=3"),
            CalendarEventStatus::Confirmed,
        );
        ev.timezone = "America/New_York".to_string();

        let occs =
            expand_event_occurrences(&ev, utc(2026, 3, 7, 0, 0)?, utc(2026, 3, 12, 0, 0)?, 10)?;
        assert_eq!(occs.len(), 3);
        assert_eq!(occs[0].starts_at, utc(2026, 3, 7, 14, 0)?);
        assert_eq!(occs[1].starts_at, utc(2026, 3, 8, 13, 0)?);
        assert_eq!(occs[2].starts_at, utc(2026, 3, 9, 13, 0)?);
        assert_eq!(occs[2].ends_at, utc(2026, 3, 9, 13, 30)?);
        Ok(())
    }

    #[test]
    fn expand_skips_exdates_by_date_and_timestamp() -> Result<(), Box<dyn std::error::Error>> {
        let mut ev = sample_event(
            utc(2026, 6, 1, 9, 0)?,
            utc(2026, 6, 1, 9, 30)?,
            Some("FREQ=DAILY;COUNT=5"),
            CalendarEventStatus::Confirmed,
        );
        ev.exdates = vec!["2026-06-02".to_string(), "2026-06-04T09:00:00Z".to_string()];

        let occs =
            expand_event_occurrences(&ev, utc(2026, 6, 1, 0, 0)?, utc(2026, 6, 10, 0, 0)?, 10)?;
        assert_eq!(occs.len(), 3);
        assert_eq!(occs[0].starts_at, utc(2026, 6, 1, 9, 0)?);
        assert_eq!(occs[1].starts_at, utc(2026, 6, 3, 9, 0)?);
        assert_eq!(occs[2].starts_at, utc(2026, 6, 5, 9, 0)?);
        Ok(())
    }

    #[test]
    fn expand_supports_count_1000_bounded_truncation_hourly_byweekno_byyearday_and_rdate()
    -> Result<(), Box<dyn std::error::Error>> {
        // COUNT=1000 must parse and safely truncate at MAX_OCCURRENCES_PER_EVENT (500).
        let big = sample_event(
            utc(2026, 1, 1, 9, 0)?,
            utc(2026, 1, 1, 9, 30)?,
            Some("FREQ=DAILY;COUNT=1000"),
            CalendarEventStatus::Confirmed,
        );
        let (big_occs, truncated) = expand_event_occurrences_bounded(
            &big,
            utc(2026, 1, 1, 0, 0)?,
            utc(2030, 1, 1, 0, 0)?,
            MAX_OCCURRENCES_PER_EVENT,
        )?;
        assert_eq!(big_occs.len(), MAX_OCCURRENCES_PER_EVENT);
        assert!(truncated);

        // HOURLY frequency
        let hourly = sample_event(
            utc(2026, 6, 1, 8, 0)?,
            utc(2026, 6, 1, 8, 30)?,
            Some("FREQ=HOURLY;INTERVAL=2;COUNT=4"),
            CalendarEventStatus::Confirmed,
        );
        let h_occs =
            expand_event_occurrences(&hourly, utc(2026, 6, 1, 0, 0)?, utc(2026, 6, 2, 0, 0)?, 10)?;
        assert_eq!(h_occs.len(), 4);
        assert_eq!(h_occs[0].starts_at, utc(2026, 6, 1, 8, 0)?);
        assert_eq!(h_occs[1].starts_at, utc(2026, 6, 1, 10, 0)?);
        assert_eq!(h_occs[2].starts_at, utc(2026, 6, 1, 12, 0)?);
        assert_eq!(h_occs[3].starts_at, utc(2026, 6, 1, 14, 0)?);

        // BYWEEKNO (ISO week 20 Monday in 2026 is 2026-05-11; in 2027 is 2027-05-17)
        let byweekno = sample_event(
            utc(2026, 5, 11, 9, 0)?,
            utc(2026, 5, 11, 10, 0)?,
            Some("FREQ=YEARLY;BYWEEKNO=20;BYDAY=MO;COUNT=2"),
            CalendarEventStatus::Confirmed,
        );
        let wk_occs = expand_event_occurrences(
            &byweekno,
            utc(2026, 1, 1, 0, 0)?,
            utc(2028, 1, 1, 0, 0)?,
            10,
        )?;
        assert_eq!(wk_occs.len(), 2);
        assert_eq!(wk_occs[0].starts_at, utc(2026, 5, 11, 9, 0)?);
        assert_eq!(wk_occs[1].starts_at, utc(2027, 5, 17, 9, 0)?);

        // BYYEARDAY (day 1 and last day of year)
        let byyearday = sample_event(
            utc(2026, 1, 1, 12, 0)?,
            utc(2026, 1, 1, 13, 0)?,
            Some("FREQ=YEARLY;BYYEARDAY=1,-1;COUNT=3"),
            CalendarEventStatus::Confirmed,
        );
        let yd_occs = expand_event_occurrences(
            &byyearday,
            utc(2026, 1, 1, 0, 0)?,
            utc(2028, 1, 1, 0, 0)?,
            10,
        )?;
        assert_eq!(yd_occs.len(), 3);
        assert_eq!(yd_occs[0].starts_at, utc(2026, 1, 1, 12, 0)?);
        assert_eq!(yd_occs[1].starts_at, utc(2026, 12, 31, 12, 0)?);
        assert_eq!(yd_occs[2].starts_at, utc(2027, 1, 1, 12, 0)?);

        // RDATE merged with RRULE (deduplicated & sorted)
        let rdates = vec!["2026-06-02T14:00:00Z".to_string(), "2026-06-05".to_string()];
        let rdate_ev = sample_event(
            utc(2026, 6, 1, 9, 0)?,
            utc(2026, 6, 1, 9, 30)?,
            Some("FREQ=DAILY;INTERVAL=2;COUNT=2"),
            CalendarEventStatus::Confirmed,
        );
        let (rd_occs, rd_trunc) = expand_event_occurrences_with_rdates_bounded(
            &rdate_ev,
            &rdates,
            utc(2026, 6, 1, 0, 0)?,
            utc(2026, 6, 10, 0, 0)?,
            10,
        )?;
        assert!(!rd_trunc);
        assert_eq!(rd_occs.len(), 4);
        assert_eq!(rd_occs[0].starts_at, utc(2026, 6, 1, 9, 0)?);
        assert_eq!(rd_occs[1].starts_at, utc(2026, 6, 2, 14, 0)?);
        assert_eq!(rd_occs[2].starts_at, utc(2026, 6, 3, 9, 0)?);
        assert_eq!(rd_occs[3].starts_at, utc(2026, 6, 5, 9, 0)?);

        // FixedOffset timezone (+05:30) expansion preserves wall-clock time
        let mut fixed_ev = sample_event(
            utc(2026, 6, 1, 3, 30)?, // 09:00 +05:30
            utc(2026, 6, 1, 4, 30)?,
            Some("FREQ=DAILY;UNTIL=20260603T235959Z"),
            CalendarEventStatus::Confirmed,
        );
        fixed_ev.timezone = "+05:30".to_string();
        let fixed_occs = expand_event_occurrences(
            &fixed_ev,
            utc(2026, 6, 1, 0, 0)?,
            utc(2026, 6, 10, 0, 0)?,
            10,
        )?;
        assert_eq!(fixed_occs.len(), 3);
        assert_eq!(fixed_occs[0].starts_at, utc(2026, 6, 1, 3, 30)?);
        assert_eq!(fixed_occs[1].starts_at, utc(2026, 6, 2, 3, 30)?);
        assert_eq!(fixed_occs[2].starts_at, utc(2026, 6, 3, 3, 30)?);
        Ok(())
    }

    #[test]
    fn detect_conflicts_finds_overlaps_and_ignores_cancelled_and_transparent()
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
        let mut ev_transparent = sample_event(
            utc(2026, 4, 1, 10, 15)?,
            utc(2026, 4, 1, 10, 45)?,
            None,
            CalendarEventStatus::Confirmed,
        );
        ev_transparent.transparency = CalendarEventTransparency::Transparent;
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
                &ev_transparent,
                ev_transparent.starts_at,
                ev_transparent.ends_at,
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
        assert_eq!(conflicts.len(), 2);
        assert_eq!(conflicts[0].overlap_start, utc(2026, 4, 1, 10, 30)?);
        assert_eq!(conflicts[0].overlap_end, utc(2026, 4, 1, 11, 0)?);
        assert_eq!(conflicts[1].overlap_start, utc(2026, 4, 1, 11, 0)?);
        assert_eq!(conflicts[1].overlap_end, utc(2026, 4, 1, 11, 30)?);
        Ok(())
    }

    #[test]
    fn compute_free_slots_respects_work_hours_and_ignores_cancelled_and_transparent()
    -> Result<(), Box<dyn std::error::Error>> {
        let busy = sample_event(
            utc(2026, 5, 1, 9, 30)?,
            utc(2026, 5, 1, 10, 30)?,
            None,
            CalendarEventStatus::Confirmed,
        );
        let cancelled = sample_event(
            utc(2026, 5, 1, 9, 0)?,
            utc(2026, 5, 1, 9, 30)?,
            None,
            CalendarEventStatus::Cancelled,
        );
        let mut transparent = sample_event(
            utc(2026, 5, 1, 10, 30)?,
            utc(2026, 5, 1, 11, 0)?,
            None,
            CalendarEventStatus::Confirmed,
        );
        transparent.transparency = CalendarEventTransparency::Transparent;

        let occs = vec![
            make_occurrence(&busy, busy.starts_at, busy.ends_at, false),
            make_occurrence(&cancelled, cancelled.starts_at, cancelled.ends_at, false),
            make_occurrence(
                &transparent,
                transparent.starts_at,
                transparent.ends_at,
                false,
            ),
        ];

        let slots = compute_free_slots(
            &occs,
            utc(2026, 5, 1, 0, 0)?,
            utc(2026, 5, 2, 0, 0)?,
            CalendarTimezone::utc(),
            30,
            9,
            12,
            10,
        );
        assert_eq!(slots.len(), 4);
        assert_eq!(slots[0].starts_at, utc(2026, 5, 1, 9, 0)?);
        assert_eq!(slots[0].ends_at, utc(2026, 5, 1, 9, 30)?);
        assert_eq!(slots[1].starts_at, utc(2026, 5, 1, 10, 30)?);
        assert_eq!(slots[1].ends_at, utc(2026, 5, 1, 11, 0)?);
        assert_eq!(slots[2].starts_at, utc(2026, 5, 1, 11, 0)?);
        assert_eq!(slots[2].ends_at, utc(2026, 5, 1, 11, 30)?);
        assert_eq!(slots[3].starts_at, utc(2026, 5, 1, 11, 30)?);
        assert_eq!(slots[3].ends_at, utc(2026, 5, 1, 12, 0)?);
        Ok(())
    }

    #[test]
    fn compute_free_slots_with_overrides_skips_statutory_holidays_and_includes_makeup_weekends()
    -> Result<(), Box<dyn std::error::Error>> {
        // 2026-05-01 (Fri): statutory Labor Day holiday -> skipped
        // 2026-05-02 (Sat): regular weekend -> skipped
        // 2026-05-03 (Sun): makeup workday (调休补班) -> included
        // 2026-05-04 (Mon): regular weekday -> included
        let mut overrides = HashMap::new();
        let fri_holiday = NaiveDate::from_ymd_opt(2026, 5, 1).ok_or("invalid date")?;
        let sun_makeup = NaiveDate::from_ymd_opt(2026, 5, 3).ok_or("invalid date")?;
        overrides.insert(fri_holiday, false);
        overrides.insert(sun_makeup, true);

        let slots = compute_free_slots_with_overrides(
            &[],
            utc(2026, 5, 1, 0, 0)?,
            utc(2026, 5, 5, 0, 0)?,
            CalendarTimezone::utc(),
            60,
            9,
            11,
            20,
            &overrides,
        );

        assert_eq!(slots.len(), 4);
        assert_eq!(slots[0].starts_at, utc(2026, 5, 3, 9, 0)?);
        assert_eq!(slots[0].ends_at, utc(2026, 5, 3, 10, 0)?);
        assert_eq!(slots[1].starts_at, utc(2026, 5, 3, 10, 0)?);
        assert_eq!(slots[1].ends_at, utc(2026, 5, 3, 11, 0)?);
        assert_eq!(slots[2].starts_at, utc(2026, 5, 4, 9, 0)?);
        assert_eq!(slots[2].ends_at, utc(2026, 5, 4, 10, 0)?);
        assert_eq!(slots[3].starts_at, utc(2026, 5, 4, 10, 0)?);
        assert_eq!(slots[3].ends_at, utc(2026, 5, 4, 11, 0)?);

        // Default compute_free_slots (empty overrides) includes Friday and Monday, skips Sat/Sun.
        let default_slots = compute_free_slots(
            &[],
            utc(2026, 5, 1, 0, 0)?,
            utc(2026, 5, 5, 0, 0)?,
            CalendarTimezone::utc(),
            120,
            9,
            11,
            10,
        );
        assert_eq!(default_slots.len(), 2);
        assert_eq!(default_slots[0].starts_at, utc(2026, 5, 1, 9, 0)?);
        assert_eq!(default_slots[1].starts_at, utc(2026, 5, 4, 9, 0)?);
        Ok(())
    }
}
