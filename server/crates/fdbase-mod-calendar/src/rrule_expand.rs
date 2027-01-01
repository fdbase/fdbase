//! DST-aware RFC 5545 recurrence expansion (`DAILY`, `WEEKLY`, `MONTHLY`, `YEARLY`) with
//! `WKST`, `BYMONTH`, `BYMONTHDAY`, ordinal `BYDAY`, `BYSETPOS`, and `EXDATE` exclusion.

use std::collections::HashSet;

use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, Utc, Weekday};
use fdbase_proto::AppError;
use fdbase_proto::dto::calendar::{CalendarEventOccurrence, CalendarEventSummary};

use crate::domain::{CalendarTimezone, MAX_OCCURRENCES_PER_EVENT, resolve_timezone};
use crate::rrule::{ByDaySpec, ParsedRrule, RruleFreq, parse_rrule};

const SAFETY_STEP_LIMIT: usize = 20_000;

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

    let Some(rrule_raw) = event.rrule.as_deref() else {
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
    };

    let rule = parse_rrule(rrule_raw)?;
    if event.starts_at >= range_end {
        return Ok((Vec::new(), false));
    }

    match rule.freq {
        RruleFreq::Daily => expand_daily(
            event,
            &rule,
            tz,
            &exdates,
            duration,
            range_start,
            range_end,
            cap,
        ),
        RruleFreq::Weekly => expand_weekly(
            event,
            &rule,
            tz,
            &exdates,
            duration,
            range_start,
            range_end,
            cap,
        ),
        RruleFreq::Monthly => expand_monthly(
            event,
            &rule,
            tz,
            &exdates,
            duration,
            range_start,
            range_end,
            cap,
        ),
        RruleFreq::Yearly => expand_yearly(
            event,
            &rule,
            tz,
            &exdates,
            duration,
            range_start,
            range_end,
            cap,
        ),
    }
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
}

#[allow(clippy::too_many_arguments)]
// reason: internal recurrence expansion helper carrying event, rule, tz, exdates, duration, window, and cap
fn expand_daily(
    event: &CalendarEventSummary,
    rule: &ParsedRrule,
    tz: CalendarTimezone,
    exdates: &ExdateMatcher,
    duration: Duration,
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    cap: usize,
) -> Result<(Vec<CalendarEventOccurrence>, bool), AppError> {
    let local_start = tz.local_datetime(event.starts_at);
    let start_date = local_start.date();
    let local_time = local_start.time();
    let interval_days = i64::from(rule.interval);

    let mut step_index: i64 = 0;
    if rule.count.is_none() && event.starts_at + duration <= range_start {
        let local_range_date = tz.local_date(range_start - duration);
        let diff_days = (local_range_date - start_date).num_days();
        if diff_days > 0 {
            step_index = (diff_days / interval_days).saturating_sub(2).max(0);
        }
    }

    let mut results = Vec::new();
    let mut truncated = false;
    let mut generated_total: u32 = 0;
    let mut iterations: usize = 0;

    loop {
        if iterations >= SAFETY_STEP_LIMIT {
            break;
        }
        iterations += 1;

        let target_date = start_date + Duration::days(step_index.saturating_mul(interval_days));
        step_index += 1;

        if !date_matches_daily_filters(target_date, rule) {
            if let Some(check_dt) = tz.local_to_utc(NaiveDateTime::new(target_date, local_time)) {
                if check_dt >= range_end {
                    break;
                }
                if let Some(until) = rule.until
                    && check_dt > until
                {
                    break;
                }
            }
            continue;
        }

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

        if exdates.is_excluded(occ_start, target_date) {
            continue;
        }

        let occ_end = occ_start + duration;
        if occ_end > range_start {
            if results.len() >= cap {
                truncated = true;
                break;
            }
            results.push(make_occurrence(event, occ_start, occ_end, true));
        }
    }

    Ok((results, truncated))
}

#[allow(clippy::too_many_arguments)]
// reason: internal recurrence expansion helper carrying event, rule, tz, exdates, duration, window, and cap
fn expand_weekly(
    event: &CalendarEventSummary,
    rule: &ParsedRrule,
    tz: CalendarTimezone,
    exdates: &ExdateMatcher,
    duration: Duration,
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    cap: usize,
) -> Result<(Vec<CalendarEventOccurrence>, bool), AppError> {
    let local_start = tz.local_datetime(event.starts_at);
    let local_time = local_start.time();
    let start_date = local_start.date();
    let wkst = rule.wkst.unwrap_or(Weekday::Mon);
    let base_week_start = start_date - Duration::days(days_since_wkst(start_date.weekday(), wkst));

    let mut weekdays: Vec<Weekday> = if rule.byday.is_empty() {
        vec![start_date.weekday()]
    } else {
        rule.byday.iter().map(|spec| spec.weekday).collect()
    };
    weekdays.sort_by_key(|d| days_since_wkst(*d, wkst));
    weekdays.dedup();

    let interval_weeks = i64::from(rule.interval);
    let mut week_index: i64 = 0;
    if rule.count.is_none() && event.starts_at + duration <= range_start {
        let local_range_start = tz.local_date(range_start - duration);
        let diff_weeks = (local_range_start - base_week_start).num_days() / 7;
        if diff_weeks > 0 {
            week_index = (diff_weeks / interval_weeks).saturating_sub(2).max(0);
        }
    }

    let mut results = Vec::new();
    let mut truncated = false;
    let mut generated_total: u32 = 0;
    let mut iterations: usize = 0;

    'weeks: loop {
        if iterations >= SAFETY_STEP_LIMIT {
            break;
        }
        iterations += 1;

        let week_start =
            base_week_start + Duration::days(week_index.saturating_mul(interval_weeks * 7));
        week_index += 1;

        let mut week_dates: Vec<NaiveDate> = weekdays
            .iter()
            .map(|&day| week_start + Duration::days(days_since_wkst(day, wkst)))
            .filter(|&d| {
                let month_ok = rule.bymonth.is_empty()
                    || rule
                        .bymonth
                        .contains(&(u8::try_from(d.month()).unwrap_or(0)));
                let mday_ok =
                    rule.bymonthday.is_empty() || date_matches_bymonthday(d, &rule.bymonthday);
                month_ok && mday_ok
            })
            .collect();
        week_dates.sort_unstable();
        week_dates.dedup();
        let selected_dates = apply_bysetpos(&week_dates, &rule.bysetpos);

        for target_date in selected_dates {
            let Some(occ_start) = tz.local_to_utc(NaiveDateTime::new(target_date, local_time))
            else {
                continue;
            };

            if occ_start < event.starts_at {
                continue;
            }
            if occ_start >= range_end {
                break 'weeks;
            }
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

            if exdates.is_excluded(occ_start, target_date) {
                continue;
            }

            let occ_end = occ_start + duration;
            if occ_end > range_start {
                if results.len() >= cap {
                    truncated = true;
                    break 'weeks;
                }
                results.push(make_occurrence(event, occ_start, occ_end, true));
            }
        }

        if let Some(week_start_utc) = tz.local_to_utc(NaiveDateTime::new(week_start, local_time)) {
            if week_start_utc >= range_end {
                break;
            }
            if let Some(until) = rule.until
                && week_start_utc > until
            {
                break;
            }
        }
    }

    Ok((results, truncated))
}

#[allow(clippy::too_many_arguments)]
// reason: internal recurrence expansion helper carrying event, rule, tz, exdates, duration, window, and cap
fn expand_monthly(
    event: &CalendarEventSummary,
    rule: &ParsedRrule,
    tz: CalendarTimezone,
    exdates: &ExdateMatcher,
    duration: Duration,
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    cap: usize,
) -> Result<(Vec<CalendarEventOccurrence>, bool), AppError> {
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

    let mut results = Vec::new();
    let mut truncated = false;
    let mut generated_total: u32 = 0;
    let mut iterations: usize = 0;

    'months: loop {
        if iterations >= SAFETY_STEP_LIMIT {
            break;
        }
        iterations += 1;

        let total_months =
            start_month_zero.saturating_add(step_index.saturating_mul(interval_months));
        step_index += 1;
        let year = start_year.saturating_add(total_months.div_euclid(12));
        let month = u32::try_from(total_months.rem_euclid(12) + 1).unwrap_or(1);

        if let Some(first_of_month) = NaiveDate::from_ymd_opt(year, month, 1)
            && let Some(first_utc) = tz.local_to_utc(NaiveDateTime::new(first_of_month, local_time))
        {
            if first_utc >= range_end {
                break;
            }
            if let Some(until) = rule.until
                && first_utc > until
            {
                break;
            }
        }

        if !rule.bymonth.is_empty() && !rule.bymonth.contains(&(u8::try_from(month).unwrap_or(0))) {
            continue;
        }

        let month_dates = generate_month_candidate_dates(year, month, target_day, rule);
        let selected_dates = apply_bysetpos(&month_dates, &rule.bysetpos);

        for target_date in selected_dates {
            let Some(occ_start) = tz.local_to_utc(NaiveDateTime::new(target_date, local_time))
            else {
                continue;
            };
            if occ_start < event.starts_at {
                continue;
            }
            if occ_start >= range_end {
                break 'months;
            }
            if let Some(until) = rule.until
                && occ_start > until
            {
                break 'months;
            }
            if let Some(limit) = rule.count {
                if generated_total >= limit {
                    break 'months;
                }
                generated_total += 1;
            }

            if exdates.is_excluded(occ_start, target_date) {
                continue;
            }

            let occ_end = occ_start + duration;
            if occ_end > range_start {
                if results.len() >= cap {
                    truncated = true;
                    break 'months;
                }
                results.push(make_occurrence(event, occ_start, occ_end, true));
            }
        }
    }

    Ok((results, truncated))
}

#[allow(clippy::too_many_arguments)]
// reason: internal recurrence expansion helper carrying event, rule, tz, exdates, duration, window, and cap
fn expand_yearly(
    event: &CalendarEventSummary,
    rule: &ParsedRrule,
    tz: CalendarTimezone,
    exdates: &ExdateMatcher,
    duration: Duration,
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    cap: usize,
) -> Result<(Vec<CalendarEventOccurrence>, bool), AppError> {
    let local_start = tz.local_datetime(event.starts_at);
    let local_time = local_start.time();
    let start_year = local_start.year();
    let start_month = local_start.month();
    let start_day = local_start.day();

    let interval_years = i32::try_from(rule.interval).unwrap_or(1);
    let mut step_index: i32 = 0;

    if rule.count.is_none() && event.starts_at + duration <= range_start {
        let local_range = tz.local_datetime(range_start - duration);
        let diff_years = local_range.year() - start_year;
        if diff_years > 0 {
            step_index = (diff_years / interval_years).saturating_sub(2).max(0);
        }
    }

    let mut results = Vec::new();
    let mut truncated = false;
    let mut generated_total: u32 = 0;
    let mut iterations: usize = 0;

    'years: loop {
        if iterations >= SAFETY_STEP_LIMIT {
            break;
        }
        iterations += 1;

        let year = start_year.saturating_add(step_index.saturating_mul(interval_years));
        step_index += 1;

        if let Some(jan1) = NaiveDate::from_ymd_opt(year, 1, 1)
            && let Some(jan1_utc) = tz.local_to_utc(NaiveDateTime::new(jan1, local_time))
        {
            if jan1_utc >= range_end {
                break;
            }
            if let Some(until) = rule.until
                && jan1_utc > until
            {
                break;
            }
        }

        let year_dates = generate_year_candidate_dates(year, start_month, start_day, rule);
        let selected_dates = apply_bysetpos(&year_dates, &rule.bysetpos);

        for target_date in selected_dates {
            let Some(occ_start) = tz.local_to_utc(NaiveDateTime::new(target_date, local_time))
            else {
                continue;
            };
            if occ_start < event.starts_at {
                continue;
            }
            if occ_start >= range_end {
                break 'years;
            }
            if let Some(until) = rule.until
                && occ_start > until
            {
                break 'years;
            }
            if let Some(limit) = rule.count {
                if generated_total >= limit {
                    break 'years;
                }
                generated_total += 1;
            }

            if exdates.is_excluded(occ_start, target_date) {
                continue;
            }

            let occ_end = occ_start + duration;
            if occ_end > range_start {
                if results.len() >= cap {
                    truncated = true;
                    break 'years;
                }
                results.push(make_occurrence(event, occ_start, occ_end, true));
            }
        }
    }

    Ok((results, truncated))
}

fn date_matches_daily_filters(date: NaiveDate, rule: &ParsedRrule) -> bool {
    if !rule.bymonth.is_empty()
        && !rule
            .bymonth
            .contains(&(u8::try_from(date.month()).unwrap_or(0)))
    {
        return false;
    }
    if !rule.bymonthday.is_empty() && !date_matches_bymonthday(date, &rule.bymonthday) {
        return false;
    }
    if !rule.byday.is_empty() && !rule.byday.iter().any(|spec| spec.weekday == date.weekday()) {
        return false;
    }
    true
}

fn date_matches_bymonthday(date: NaiveDate, bymonthday: &[i8]) -> bool {
    let dim = i32::try_from(days_in_month(date.year(), date.month())).unwrap_or(30);
    let day = i32::try_from(date.day()).unwrap_or(1);
    bymonthday.iter().any(|&spec| {
        let target = if spec > 0 {
            i32::from(spec)
        } else {
            dim + 1 + i32::from(spec)
        };
        target == day
    })
}

fn generate_month_candidate_dates(
    year: i32,
    month: u32,
    default_day: u32,
    rule: &ParsedRrule,
) -> Vec<NaiveDate> {
    let md_dates = if rule.bymonthday.is_empty() {
        None
    } else {
        Some(resolve_bymonthday_in_month(year, month, &rule.bymonthday))
    };
    let bd_dates = if rule.byday.is_empty() {
        None
    } else {
        Some(resolve_byday_in_month(year, month, &rule.byday))
    };

    let mut out = match (md_dates, bd_dates) {
        (Some(md), Some(bd)) => {
            let bd_set: HashSet<NaiveDate> = bd.into_iter().collect();
            md.into_iter().filter(|d| bd_set.contains(d)).collect()
        }
        (Some(md), None) => md,
        (None, Some(bd)) => bd,
        (None, None) => {
            let clamped = default_day.min(days_in_month(year, month));
            NaiveDate::from_ymd_opt(year, month, clamped)
                .into_iter()
                .collect()
        }
    };
    out.sort_unstable();
    out.dedup();
    out
}

fn generate_year_candidate_dates(
    year: i32,
    start_month: u32,
    start_day: u32,
    rule: &ParsedRrule,
) -> Vec<NaiveDate> {
    let mut out = Vec::new();
    if !rule.bymonth.is_empty() {
        for &m in &rule.bymonth {
            out.extend(generate_month_candidate_dates(
                year,
                u32::from(m),
                start_day,
                rule,
            ));
        }
    } else if !rule.byday.is_empty() {
        out = resolve_byday_in_year(year, &rule.byday);
        if !rule.bymonthday.is_empty() {
            out.retain(|&d| date_matches_bymonthday(d, &rule.bymonthday));
        }
    } else if !rule.bymonthday.is_empty() {
        out = resolve_bymonthday_in_month(year, start_month, &rule.bymonthday);
    } else {
        let clamped = start_day.min(days_in_month(year, start_month));
        if let Some(d) = NaiveDate::from_ymd_opt(year, start_month, clamped) {
            out.push(d);
        }
    }

    out.sort_unstable();
    out.dedup();
    out
}

fn resolve_bymonthday_in_month(year: i32, month: u32, bymonthday: &[i8]) -> Vec<NaiveDate> {
    let dim = i32::try_from(days_in_month(year, month)).unwrap_or(30);
    let mut out = Vec::new();
    for &spec in bymonthday {
        let target = if spec > 0 {
            i32::from(spec)
        } else {
            dim + 1 + i32::from(spec)
        };
        if target >= 1
            && target <= dim
            && let Ok(day_u32) = u32::try_from(target)
            && let Some(d) = NaiveDate::from_ymd_opt(year, month, day_u32)
        {
            out.push(d);
        }
    }
    out.sort_unstable();
    out.dedup();
    out
}

fn resolve_byday_in_month(year: i32, month: u32, byday: &[ByDaySpec]) -> Vec<NaiveDate> {
    let dim = days_in_month(year, month);
    let mut out = Vec::new();
    for spec in byday {
        let matching: Vec<NaiveDate> = (1..=dim)
            .filter_map(|d| NaiveDate::from_ymd_opt(year, month, d))
            .filter(|d| d.weekday() == spec.weekday)
            .collect();
        select_by_nth(&matching, spec.nth, &mut out);
    }
    out.sort_unstable();
    out.dedup();
    out
}

fn resolve_byday_in_year(year: i32, byday: &[ByDaySpec]) -> Vec<NaiveDate> {
    let Some(first_day) = NaiveDate::from_ymd_opt(year, 1, 1) else {
        return Vec::new();
    };
    let total_days = if is_leap_year(year) { 366 } else { 365 };
    let mut out = Vec::new();
    for spec in byday {
        let matching: Vec<NaiveDate> = (0..total_days)
            .map(|offset| first_day + Duration::days(offset))
            .filter(|d| d.weekday() == spec.weekday)
            .collect();
        select_by_nth(&matching, spec.nth, &mut out);
    }
    out.sort_unstable();
    out.dedup();
    out
}

fn select_by_nth(matching: &[NaiveDate], nth: Option<i8>, out: &mut Vec<NaiveDate>) {
    match nth {
        None => out.extend_from_slice(matching),
        Some(n) if n > 0 => {
            if let Ok(idx) = usize::try_from(i32::from(n) - 1)
                && let Some(&date) = matching.get(idx)
            {
                out.push(date);
            }
        }
        Some(n) => {
            let len = i32::try_from(matching.len()).unwrap_or(0);
            let idx = len + i32::from(n);
            if idx >= 0
                && let Ok(u) = usize::try_from(idx)
                && let Some(&date) = matching.get(u)
            {
                out.push(date);
            }
        }
    }
}

fn apply_bysetpos(candidates: &[NaiveDate], bysetpos: &[i16]) -> Vec<NaiveDate> {
    if bysetpos.is_empty() || candidates.is_empty() {
        return candidates.to_vec();
    }
    let len = i32::try_from(candidates.len()).unwrap_or(0);
    let mut selected = Vec::new();
    for &pos in bysetpos {
        let idx = if pos > 0 {
            i32::from(pos) - 1
        } else {
            len + i32::from(pos)
        };
        if idx >= 0
            && let Ok(u) = usize::try_from(idx)
            && let Some(&d) = candidates.get(u)
            && !selected.contains(&d)
        {
            selected.push(d);
        }
    }
    selected.sort_unstable();
    selected
}

fn days_since_wkst(day: Weekday, wkst: Weekday) -> i64 {
    (i64::from(day.num_days_from_monday()) - i64::from(wkst.num_days_from_monday())).rem_euclid(7)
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
