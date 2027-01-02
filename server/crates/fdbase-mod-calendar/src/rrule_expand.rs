//! DST-aware RFC 5545 recurrence expansion powered by `rrule 0.14`, supporting `HOURLY`,
//! `DAILY`, `WEEKLY`, `MONTHLY`, `YEARLY`, `BYWEEKNO`, `BYYEARDAY`, `RDATE`, `EXDATE`,
//! and outer DoS-bounded truncation.

use std::collections::{BTreeSet, HashSet};

use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, Utc};
use fdbase_proto::AppError;
use fdbase_proto::dto::calendar::{CalendarEventOccurrence, CalendarEventSummary};

use crate::domain::{CalendarTimezone, MAX_OCCURRENCES_PER_EVENT, resolve_timezone};
use crate::rrule::{ParsedRrule, RruleFreq, parse_rrule};

const SAFETY_STEP_LIMIT: usize = 200_000;

/// Expands a single or recurring calendar event into concrete occurrences overlapping
/// `[range_start, range_end)`, preserving local wall-clock time across DST, honoring `exdates`,
/// and bounding expansion.
pub fn expand_event_occurrences(
    event: &CalendarEventSummary,
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    max_occurrences: usize,
) -> Result<Vec<CalendarEventOccurrence>, AppError> {
    expand_event_occurrences_bounded(event, range_start, range_end, max_occurrences)
        .map(|(occs, _)| occs)
}

/// Like [`expand_event_occurrences`], also returning whether results were truncated by `max_occurrences`.
pub fn expand_event_occurrences_bounded(
    event: &CalendarEventSummary,
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    max_occurrences: usize,
) -> Result<(Vec<CalendarEventOccurrence>, bool), AppError> {
    expand_event_occurrences_with_rdates_bounded(
        event,
        &[],
        range_start,
        range_end,
        max_occurrences,
    )
}

/// Expands an event with optional RFC 5545 `RDATE` additions (`YYYY-MM-DD` or RFC 3339 timestamps)
/// merged and deduplicated alongside its `RRULE`, returning `(occurrences, truncated)`.
pub fn expand_event_occurrences_with_rdates_bounded(
    event: &CalendarEventSummary,
    rdates: &[String],
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    max_occurrences: usize,
) -> Result<(Vec<CalendarEventOccurrence>, bool), AppError> {
    if range_end <= range_start {
        return Err(AppError::BadRequest(
            "range_end must be strictly after range_start".into(),
        ));
    }

    let duration = event.ends_at - event.starts_at;
    if duration <= Duration::zero() || max_occurrences == 0 {
        return Ok((Vec::new(), false));
    }

    let cap = max_occurrences.min(MAX_OCCURRENCES_PER_EVENT);
    let tz = resolve_timezone(&event.timezone);
    let exdates = ExdateMatcher::from_strings(&event.exdates);
    let parsed_rdates = parse_rdate_instants(rdates, tz, event.starts_at);

    let Some(rrule_raw) = event.rrule.as_deref().filter(|s| !s.trim().is_empty()) else {
        if parsed_rdates.is_empty() {
            if event.starts_at < range_end
                && event.ends_at > range_start
                && !exdates.is_excluded(event.starts_at, tz.local_date(event.starts_at))
            {
                return Ok((
                    vec![make_occurrence(
                        event,
                        event.starts_at,
                        event.ends_at,
                        false,
                    )],
                    false,
                ));
            }
            return Ok((Vec::new(), false));
        }

        let mut instants = BTreeSet::new();
        instants.insert(event.starts_at);
        instants.extend(parsed_rdates);
        return Ok(collect_occurrences_from_iter(
            event,
            tz,
            &exdates,
            duration,
            range_start,
            range_end,
            cap,
            true,
            instants.into_iter(),
        ));
    };

    let rule = parse_rrule(rrule_raw)?;

    // Preserve legacy end-of-month clamping semantics for bare `FREQ=MONTHLY` starting on day 29..31
    // (when no explicit BYMONTHDAY/BYDAY/BYSETPOS/BYMONTH filter is set).
    let local_start = tz.local_datetime(event.starts_at);
    if is_bare_monthly_clamp_candidate(&rule, local_start.day()) {
        return Ok(expand_monthly_clamped_with_rdates(
            event,
            &rule,
            &parsed_rdates,
            tz,
            &exdates,
            duration,
            range_start,
            range_end,
            cap,
        ));
    }

    expand_via_rust_rrule(
        event,
        &rule,
        &parsed_rdates,
        tz,
        &exdates,
        duration,
        range_start,
        range_end,
        cap,
    )
}

pub(crate) fn make_occurrence(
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
        transparency: event.transparency,
        is_recurring,
        rrule: event.rrule.clone(),
    }
}

#[allow(clippy::too_many_arguments)]
// reason: bridges CalendarEventSummary and ParsedRrule to rrule::RRuleSet with fixed-offset and DoS guards
fn expand_via_rust_rrule(
    event: &CalendarEventSummary,
    rule: &ParsedRrule,
    parsed_rdates: &[DateTime<Utc>],
    tz: CalendarTimezone,
    exdates: &ExdateMatcher,
    duration: Duration,
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    cap: usize,
) -> Result<(Vec<CalendarEventOccurrence>, bool), AppError> {
    // Fixed offsets have no DST transitions; shift timestamps into wall-clock UTC for `rrule::Tz`,
    // then shift emitted occurrences back to true UTC.
    let (rrule_tz, shift_secs): (rrule::Tz, i64) = match tz {
        CalendarTimezone::Iana(iana) => (rrule::Tz::Tz(iana), 0),
        CalendarTimezone::Fixed(offset) => (rrule::Tz::UTC, i64::from(offset.local_minus_utc())),
    };
    let shift = Duration::seconds(shift_secs);

    let effective_start_utc =
        fast_forward_unbounded_start(event.starts_at, rule, tz, duration, range_start);
    let shifted_start = effective_start_utc + shift;
    let dt_start = shifted_start.with_timezone(&rrule_tz);

    let shifted_until = rule.until.map(|u| u + shift);
    let crate_unvalidated = rule.to_crate_rrule(shifted_until)?;

    let mut rrule_set = rrule::RRuleSet::new(dt_start).limit();
    if effective_start_utc < range_end {
        match crate_unvalidated.validate(dt_start) {
            Ok(validated) => {
                rrule_set = rrule_set.rrule(validated);
            }
            Err(rrule::RRuleError::ValidationError(rrule::ValidationError::UntilBeforeStart {
                ..
            })) => {
                // UNTIL precedes DTSTART: rule yields 0 occurrences, RDATEs may still contribute.
            }
            Err(err) => {
                return Err(AppError::BadRequest(format!(
                    "invalid RRULE for event start: {err}"
                )));
            }
        }
    }

    for &rd in parsed_rdates {
        rrule_set = rrule_set.rdate((rd + shift).with_timezone(&rrule_tz));
    }

    let iter = rrule_set
        .into_iter()
        .map(move |dt| dt.with_timezone(&Utc) - shift);

    Ok(collect_occurrences_from_iter(
        event,
        tz,
        exdates,
        duration,
        range_start,
        range_end,
        cap,
        true,
        iter,
    ))
}

#[allow(clippy::too_many_arguments)]
// reason: bounded collector enforcing SAFETY_STEP_LIMIT, EXDATE filtering, window overlap, and cap truncation
fn collect_occurrences_from_iter<I>(
    event: &CalendarEventSummary,
    tz: CalendarTimezone,
    exdates: &ExdateMatcher,
    duration: Duration,
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    cap: usize,
    is_recurring: bool,
    iter: I,
) -> (Vec<CalendarEventOccurrence>, bool)
where
    I: Iterator<Item = DateTime<Utc>>,
{
    let mut results = Vec::new();
    let mut truncated = false;
    let mut last_emitted: Option<DateTime<Utc>> = None;

    for (steps, occ_start) in iter.enumerate() {
        if steps >= SAFETY_STEP_LIMIT {
            truncated = true;
            break;
        }
        if occ_start >= range_end {
            break;
        }
        if last_emitted == Some(occ_start) {
            continue;
        }
        last_emitted = Some(occ_start);

        if exdates.is_excluded(occ_start, tz.local_date(occ_start)) {
            continue;
        }

        let occ_end = occ_start + duration;
        if occ_end > range_start {
            if results.len() >= cap {
                truncated = true;
                break;
            }
            results.push(make_occurrence(event, occ_start, occ_end, is_recurring));
        }
    }

    (results, truncated)
}

/// Fast-forwards very old unbounded `HOURLY` / `DAILY` series without `BY*` filters so they never
/// trip `SAFETY_STEP_LIMIT` before reaching `[range_start, range_end)`.
fn fast_forward_unbounded_start(
    starts_at: DateTime<Utc>,
    rule: &ParsedRrule,
    tz: CalendarTimezone,
    duration: Duration,
    range_start: DateTime<Utc>,
) -> DateTime<Utc> {
    if rule.count.is_some()
        || !rule.bymonth.is_empty()
        || !rule.byweekno.is_empty()
        || !rule.byyearday.is_empty()
        || !rule.bymonthday.is_empty()
        || !rule.byday.is_empty()
        || !rule.byhour.is_empty()
        || !rule.byminute.is_empty()
        || !rule.bysecond.is_empty()
        || !rule.bysetpos.is_empty()
        || starts_at + duration >= range_start
    {
        return starts_at;
    }

    match rule.freq {
        RruleFreq::Hourly => {
            let step_secs = i64::from(rule.interval).saturating_mul(3_600);
            if step_secs <= 0 {
                return starts_at;
            }
            let diff_secs = ((range_start - duration) - starts_at).num_seconds();
            let steps = (diff_secs / step_secs).saturating_sub(2);
            if steps > 1_000 {
                return starts_at + Duration::seconds(steps.saturating_mul(step_secs));
            }
            starts_at
        }
        RruleFreq::Daily => {
            let local_start = tz.local_datetime(starts_at);
            let local_range_date = tz.local_date(range_start - duration);
            let interval_days = i64::from(rule.interval);
            let diff_days = (local_range_date - local_start.date()).num_days();
            let steps = (diff_days / interval_days).saturating_sub(2);
            if steps > 1_000 {
                let target_date =
                    local_start.date() + Duration::days(steps.saturating_mul(interval_days));
                if let Some(shifted) =
                    tz.local_to_utc(NaiveDateTime::new(target_date, local_start.time()))
                {
                    return shifted;
                }
            }
            starts_at
        }
        _ => starts_at,
    }
}

fn is_bare_monthly_clamp_candidate(rule: &ParsedRrule, start_day: u32) -> bool {
    rule.freq == RruleFreq::Monthly
        && start_day > 28
        && rule.bymonth.is_empty()
        && rule.byweekno.is_empty()
        && rule.byyearday.is_empty()
        && rule.bymonthday.is_empty()
        && rule.byday.is_empty()
        && rule.byhour.is_empty()
        && rule.byminute.is_empty()
        && rule.bysecond.is_empty()
        && rule.bysetpos.is_empty()
}

#[allow(clippy::too_many_arguments)]
// reason: preserves end-of-month clamping semantics for bare FREQ=MONTHLY starting on days 29..31
fn expand_monthly_clamped_with_rdates(
    event: &CalendarEventSummary,
    rule: &ParsedRrule,
    parsed_rdates: &[DateTime<Utc>],
    tz: CalendarTimezone,
    exdates: &ExdateMatcher,
    duration: Duration,
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    cap: usize,
) -> (Vec<CalendarEventOccurrence>, bool) {
    let local_start = tz.local_datetime(event.starts_at);
    let local_time = local_start.time();
    let start_year = local_start.year();
    let start_month_zero = i32::try_from(local_start.month0()).unwrap_or(0);
    let target_day = local_start.day();
    let interval_months = i32::try_from(rule.interval).unwrap_or(1);

    let mut step_index: i32 = 0;
    if rule.count.is_none() && event.starts_at + duration <= range_start {
        let local_range = tz.local_datetime(range_start - duration);
        let diff_months = (local_range.year() - start_year) * 12
            + (i32::try_from(local_range.month0()).unwrap_or(0) - start_month_zero);
        if diff_months > 0 {
            step_index = (diff_months / interval_months).saturating_sub(2).max(0);
        }
    }

    let mut instants = BTreeSet::new();
    for &rd in parsed_rdates {
        if rd < range_end {
            instants.insert(rd);
        }
    }

    let mut generated_total: u32 = 0;
    let mut hit_step_limit = false;

    for iter_idx in 0..=SAFETY_STEP_LIMIT {
        if iter_idx == SAFETY_STEP_LIMIT {
            hit_step_limit = true;
            break;
        }
        let total_months =
            start_month_zero.saturating_add(step_index.saturating_mul(interval_months));
        step_index += 1;
        let year = start_year.saturating_add(total_months.div_euclid(12));
        let month = u32::try_from(total_months.rem_euclid(12) + 1).unwrap_or(1);
        let clamped_day = target_day.min(days_in_month(year, month));
        let Some(target_date) = NaiveDate::from_ymd_opt(year, month, clamped_day) else {
            break;
        };
        let Some(occ_start) = tz.local_to_utc(NaiveDateTime::new(target_date, local_time)) else {
            continue;
        };
        if occ_start < event.starts_at {
            continue;
        }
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
        instants.insert(occ_start);
        if instants.len() > cap.saturating_add(exdates.len()).saturating_add(16)
            && occ_start + duration > range_start
        {
            // Collect enough to reliably determine truncation without unbounded memory growth.
            let (probe, probe_trunc) = collect_occurrences_from_iter(
                event,
                tz,
                exdates,
                duration,
                range_start,
                range_end,
                cap,
                true,
                instants.iter().copied(),
            );
            if probe_trunc {
                return (probe, true);
            }
        }
    }

    let (results, truncated) = collect_occurrences_from_iter(
        event,
        tz,
        exdates,
        duration,
        range_start,
        range_end,
        cap,
        true,
        instants.into_iter(),
    );
    (results, truncated || hit_step_limit)
}

fn parse_rdate_instants(
    raw: &[String],
    tz: CalendarTimezone,
    event_start: DateTime<Utc>,
) -> Vec<DateTime<Utc>> {
    let default_time = tz.local_time(event_start);
    let mut out = Vec::with_capacity(raw.len());
    for item in raw {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.len() == 10
            && let Ok(date) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d")
        {
            if let Some(dt) = tz.local_to_utc(NaiveDateTime::new(date, default_time)) {
                out.push(dt);
            }
        } else if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
            out.push(dt.with_timezone(&Utc));
        }
    }
    out.sort_unstable();
    out.dedup();
    out
}

struct ExdateMatcher {
    dates: HashSet<NaiveDate>,
    instants: HashSet<DateTime<Utc>>,
}

impl ExdateMatcher {
    fn from_strings(raw: &[String]) -> Self {
        let mut dates = HashSet::new();
        let mut instants = HashSet::new();
        for item in raw {
            let trimmed = item.trim();
            if trimmed.len() == 10
                && let Ok(d) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d")
            {
                dates.insert(d);
            } else if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
                instants.insert(dt.with_timezone(&Utc));
            }
        }
        Self { dates, instants }
    }

    fn is_excluded(&self, occ_start: DateTime<Utc>, local_date: NaiveDate) -> bool {
        self.dates.contains(&local_date) || self.instants.contains(&occ_start)
    }

    fn len(&self) -> usize {
        self.dates.len() + self.instants.len()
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
