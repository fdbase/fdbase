//! Pure calendar density aggregation for daily/hourly heatmaps and rhythm visualizations.

use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, Duration, NaiveDate, NaiveDateTime, NaiveTime, Timelike, Utc};
use fdbase_proto::dto::calendar::{
    CalendarDensityBucket, CalendarDensityGranularity, CalendarEventOccurrence,
    CalendarEventTransparency,
};
use fdbase_proto::{AppError, CalendarEventStatus};

use crate::domain::CalendarTimezone;

/// Maximum span allowed for daily density aggregation (covers a full leap year + grid padding).
pub const MAX_DAY_DENSITY_WINDOW_DAYS: i64 = 400;
/// Maximum span allowed for hourly density aggregation (covers a full month + week padding).
pub const MAX_HOUR_DENSITY_WINDOW_DAYS: i64 = 62;

/// Validates that `[range_start, range_end)` fits within the allowed window for `granularity`.
pub fn validate_density_window(
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    granularity: CalendarDensityGranularity,
) -> Result<(), AppError> {
    if range_end <= range_start {
        return Err(AppError::BadRequest(
            "density range end must be after start".into(),
        ));
    }
    let max_days = match granularity {
        CalendarDensityGranularity::Day => MAX_DAY_DENSITY_WINDOW_DAYS,
        CalendarDensityGranularity::Hour => MAX_HOUR_DENSITY_WINDOW_DAYS,
    };
    if range_end - range_start > Duration::days(max_days) {
        return Err(AppError::BadRequest(format!(
            "density window exceeds maximum of {max_days} days for '{}' granularity",
            granularity.as_str()
        )));
    }
    Ok(())
}

/// Aggregated sparse buckets plus summary totals.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComputedDensity {
    pub total_occurrences: u32,
    pub active_days: u32,
    pub buckets: Vec<CalendarDensityBucket>,
}

/// Aggregates expanded occurrences into sorted sparse daily or hourly density buckets
/// in the resolved local `timezone`.
#[must_use]
pub fn compute_density_buckets(
    occurrences: &[CalendarEventOccurrence],
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    timezone: CalendarTimezone,
    granularity: CalendarDensityGranularity,
) -> ComputedDensity {
    let mut bucket_map: BTreeMap<(String, Option<u8>), (u32, u32)> = BTreeMap::new();
    let mut active_day_keys: BTreeSet<String> = BTreeSet::new();
    let mut total_occurrences: u32 = 0;

    let range_start_date = timezone.local_date(range_start);
    let range_end_inclusive_date = timezone.local_date(range_end - Duration::milliseconds(1));

    for occ in occurrences {
        if occ.status == CalendarEventStatus::Cancelled {
            continue;
        }

        let is_opaque = occ.transparency == CalendarEventTransparency::Opaque;

        if occ.all_day {
            let start_date = occ.starts_at.date_naive();
            let end_inclusive = if occ.ends_at > occ.starts_at {
                (occ.ends_at - Duration::milliseconds(1)).date_naive()
            } else {
                start_date
            };
            let clamped_start = start_date.max(range_start_date);
            let clamped_end = end_inclusive.min(range_end_inclusive_date);
            if clamped_start > clamped_end {
                continue;
            }
            total_occurrences = total_occurrences.saturating_add(1);
            let mut cursor = clamped_start;
            while cursor <= clamped_end {
                let date_key = format_date_key(cursor);
                active_day_keys.insert(date_key.clone());
                if granularity == CalendarDensityGranularity::Day {
                    let entry = bucket_map.entry((date_key, None)).or_insert((0, 0));
                    entry.0 = entry.0.saturating_add(1);
                    if is_opaque {
                        entry.1 = entry.1.saturating_add(480).min(1_440);
                    }
                }
                let Some(next) = cursor.succ_opt() else {
                    break;
                };
                cursor = next;
            }
            continue;
        }

        let effective_start = occ.starts_at.max(range_start);
        let raw_end = if occ.ends_at > occ.starts_at {
            occ.ends_at
        } else {
            occ.starts_at + Duration::minutes(1)
        };
        let effective_end = raw_end.min(range_end);
        if effective_end <= effective_start {
            continue;
        }

        total_occurrences = total_occurrences.saturating_add(1);

        match granularity {
            CalendarDensityGranularity::Day => {
                accumulate_timed_by_day(
                    effective_start,
                    effective_end,
                    timezone,
                    is_opaque,
                    &mut bucket_map,
                    &mut active_day_keys,
                );
            }
            CalendarDensityGranularity::Hour => {
                accumulate_timed_by_hour(
                    effective_start,
                    effective_end,
                    timezone,
                    is_opaque,
                    &mut bucket_map,
                    &mut active_day_keys,
                );
            }
        }
    }

    let buckets = bucket_map
        .into_iter()
        .map(
            |((date, hour), (event_count, busy_minutes))| CalendarDensityBucket {
                date,
                hour,
                event_count,
                busy_minutes,
            },
        )
        .collect();

    let active_days = u32::try_from(active_day_keys.len()).unwrap_or(u32::MAX);

    ComputedDensity {
        total_occurrences,
        active_days,
        buckets,
    }
}

fn accumulate_timed_by_day(
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    timezone: CalendarTimezone,
    is_opaque: bool,
    bucket_map: &mut BTreeMap<(String, Option<u8>), (u32, u32)>,
    active_day_keys: &mut BTreeSet<String>,
) {
    let mut cursor = start;
    while cursor < end {
        let local_dt = timezone.local_datetime(cursor);
        let local_date = local_dt.date();
        let next_midnight_utc = next_local_midnight(local_date, timezone, cursor);
        let segment_end = end.min(next_midnight_utc);
        let minutes = duration_minutes_ceil(segment_end - cursor);

        let date_key = format_date_key(local_date);
        active_day_keys.insert(date_key.clone());
        let entry = bucket_map.entry((date_key, None)).or_insert((0, 0));
        entry.0 = entry.0.saturating_add(1);
        if is_opaque {
            entry.1 = entry.1.saturating_add(minutes).min(1_440);
        }

        if segment_end <= cursor {
            break;
        }
        cursor = segment_end;
    }
}

fn accumulate_timed_by_hour(
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    timezone: CalendarTimezone,
    is_opaque: bool,
    bucket_map: &mut BTreeMap<(String, Option<u8>), (u32, u32)>,
    active_day_keys: &mut BTreeSet<String>,
) {
    let mut cursor = start;
    while cursor < end {
        let local_dt = timezone.local_datetime(cursor);
        let local_date = local_dt.date();
        let hour = u8::try_from(local_dt.hour()).unwrap_or(0);
        let next_hour_utc = next_local_hour(local_dt, timezone, cursor);
        let segment_end = end.min(next_hour_utc);
        let minutes = duration_minutes_ceil(segment_end - cursor);

        let date_key = format_date_key(local_date);
        active_day_keys.insert(date_key.clone());
        let entry = bucket_map.entry((date_key, Some(hour))).or_insert((0, 0));
        entry.0 = entry.0.saturating_add(1);
        if is_opaque {
            entry.1 = entry.1.saturating_add(minutes).min(60);
        }

        if segment_end <= cursor {
            break;
        }
        cursor = segment_end;
    }
}

fn next_local_midnight(
    date: NaiveDate,
    timezone: CalendarTimezone,
    fallback_after: DateTime<Utc>,
) -> DateTime<Utc> {
    if let Some(next_date) = date.succ_opt() {
        let naive = NaiveDateTime::new(next_date, NaiveTime::MIN);
        if let Some(utc) = timezone.local_to_utc(naive)
            && utc > fallback_after
        {
            return utc;
        }
    }
    fallback_after + Duration::hours(24)
}

fn next_local_hour(
    local_dt: NaiveDateTime,
    timezone: CalendarTimezone,
    fallback_after: DateTime<Utc>,
) -> DateTime<Utc> {
    let current_hour_start = NaiveDateTime::new(local_dt.date(), NaiveTime::MIN)
        + Duration::hours(i64::from(local_dt.hour()));
    let next_naive = current_hour_start + Duration::hours(1);
    if let Some(utc) = timezone.local_to_utc(next_naive)
        && utc > fallback_after
    {
        return utc;
    }
    fallback_after + Duration::hours(1)
}

fn duration_minutes_ceil(delta: Duration) -> u32 {
    let secs = delta.num_seconds();
    if secs <= 0 {
        return 0;
    }
    let mins = (secs + 59) / 60;
    u32::try_from(mins).unwrap_or(u32::MAX)
}

fn format_date_key(date: NaiveDate) -> String {
    date.format("%Y-%m-%d").to_string()
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;
    use fdbase_proto::{CalendarEventId, CalendarId, SpaceId};

    use super::*;
    use crate::domain::parse_timezone;

    fn utc(y: i32, m: u32, d: u32, hh: u32, mm: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(y, m, d, hh, mm, 0)
            .single()
            .unwrap_or_else(Utc::now)
    }

    fn make_occ(
        starts_at: DateTime<Utc>,
        ends_at: DateTime<Utc>,
        all_day: bool,
        status: CalendarEventStatus,
        transparency: CalendarEventTransparency,
    ) -> CalendarEventOccurrence {
        CalendarEventOccurrence {
            event_id: CalendarEventId::new(),
            calendar_id: CalendarId::new(),
            space_id: SpaceId::new(),
            title: "Test".to_string(),
            location: String::new(),
            starts_at,
            ends_at,
            all_day,
            status,
            transparency,
            is_recurring: false,
            rrule: None,
        }
    }

    #[test]
    fn aggregates_daily_density_with_timezone_all_day_and_status_filters() -> Result<(), AppError> {
        let tz = parse_timezone("Asia/Shanghai")?;
        let range_start = utc(2027, 1, 1, 0, 0);
        let range_end = utc(2027, 1, 10, 0, 0);

        let occs = vec![
            // 2027-01-01 18:00 UTC -> 2027-01-02 02:00..03:30 +08:00 (90m)
            make_occ(
                utc(2027, 1, 1, 18, 0),
                utc(2027, 1, 1, 19, 30),
                false,
                CalendarEventStatus::Confirmed,
                CalendarEventTransparency::Opaque,
            ),
            // Transparent timed event on same local day (counts event, 0 busy minutes)
            make_occ(
                utc(2027, 1, 2, 2, 0),
                utc(2027, 1, 2, 3, 0),
                false,
                CalendarEventStatus::Confirmed,
                CalendarEventTransparency::Transparent,
            ),
            // Cancelled event must be ignored completely
            make_occ(
                utc(2027, 1, 3, 2, 0),
                utc(2027, 1, 3, 3, 0),
                false,
                CalendarEventStatus::Cancelled,
                CalendarEventTransparency::Opaque,
            ),
            // All-day event on 2027-01-05 (exclusive midnight end 2027-01-06)
            make_occ(
                utc(2027, 1, 5, 0, 0),
                utc(2027, 1, 6, 0, 0),
                true,
                CalendarEventStatus::Confirmed,
                CalendarEventTransparency::Opaque,
            ),
        ];

        let density = compute_density_buckets(
            &occs,
            range_start,
            range_end,
            tz,
            CalendarDensityGranularity::Day,
        );

        assert_eq!(density.total_occurrences, 3);
        assert_eq!(density.active_days, 2);
        assert_eq!(density.buckets.len(), 2);
        assert_eq!(density.buckets[0].date, "2027-01-02");
        assert_eq!(density.buckets[0].hour, None);
        assert_eq!(density.buckets[0].event_count, 2);
        assert_eq!(density.buckets[0].busy_minutes, 90);
        assert_eq!(density.buckets[1].date, "2027-01-05");
        assert_eq!(density.buckets[1].event_count, 1);
        assert_eq!(density.buckets[1].busy_minutes, 480);
        Ok(())
    }

    #[test]
    fn aggregates_hourly_density_across_hour_boundaries() -> Result<(), AppError> {
        let tz = parse_timezone("+08:00")?;
        let range_start = utc(2027, 1, 2, 0, 0);
        let range_end = utc(2027, 1, 3, 0, 0);

        let occs = vec![
            // 01:30..03:15 UTC -> 09:30..11:15 +08:00 -> hours 9 (30m), 10 (60m), 11 (15m)
            make_occ(
                utc(2027, 1, 2, 1, 30),
                utc(2027, 1, 2, 3, 15),
                false,
                CalendarEventStatus::Confirmed,
                CalendarEventTransparency::Opaque,
            ),
        ];

        let density = compute_density_buckets(
            &occs,
            range_start,
            range_end,
            tz,
            CalendarDensityGranularity::Hour,
        );

        assert_eq!(density.total_occurrences, 1);
        assert_eq!(density.active_days, 1);
        assert_eq!(density.buckets.len(), 3);
        assert_eq!(density.buckets[0].hour, Some(9));
        assert_eq!(density.buckets[0].busy_minutes, 30);
        assert_eq!(density.buckets[1].hour, Some(10));
        assert_eq!(density.buckets[1].busy_minutes, 60);
        assert_eq!(density.buckets[2].hour, Some(11));
        assert_eq!(density.buckets[2].busy_minutes, 15);
        Ok(())
    }
}
