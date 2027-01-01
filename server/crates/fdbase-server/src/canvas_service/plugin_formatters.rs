//! Pure formatting and data-shaping helpers for Core Plugin home widgets
//! (`calendar_schedule`, ADR-0004 polish T2).

use std::collections::BTreeMap;

use chrono::{DateTime, Duration, NaiveDate, Utc};
use fdbase_mod_calendar::domain::CalendarTimezone;
use fdbase_proto::CalendarEventStatus;
use fdbase_proto::dto::calendar::{CalendarEventOccurrence, CalendarEventSummary};
use serde_json::{Value, json};
use uuid::Uuid;

/// Maximum left-column schedule entries displayed in the `calendar_schedule` split card.
pub const MAX_CALENDAR_SCHEDULE_ITEMS: usize = 4;

/// Maximum character length for calendar event titles in the compact left list.
const MAX_CALENDAR_TITLE_CHARS: usize = 28;

struct ScheduleEntry<'a> {
    id: Uuid,
    title: &'a str,
    location: &'a str,
    starts_at: DateTime<Utc>,
    ends_at: DateTime<Utc>,
    all_day: bool,
    status: CalendarEventStatus,
}

impl<'a> From<&'a CalendarEventSummary> for ScheduleEntry<'a> {
    fn from(ev: &'a CalendarEventSummary) -> Self {
        Self {
            id: ev.id.as_uuid(),
            title: &ev.title,
            location: &ev.location,
            starts_at: ev.starts_at,
            ends_at: ev.ends_at,
            all_day: ev.all_day,
            status: ev.status,
        }
    }
}

impl<'a> From<&'a CalendarEventOccurrence> for ScheduleEntry<'a> {
    fn from(occ: &'a CalendarEventOccurrence) -> Self {
        Self {
            id: occ.event_id.as_uuid(),
            title: &occ.title,
            location: &occ.location,
            starts_at: occ.starts_at,
            ends_at: occ.ends_at,
            all_day: occ.all_day,
            status: occ.status,
        }
    }
}

/// Builds backward-compatible monthly calendar day markers (`date`, `tone`, `count`, `href`)
/// from raw [`CalendarEventSummary`] items in UTC, excluding `Cancelled` events.
#[must_use]
pub fn build_calendar_markers(events: &[CalendarEventSummary], href: &str) -> Vec<Value> {
    let entries: Vec<ScheduleEntry<'_>> = events.iter().map(ScheduleEntry::from).collect();
    build_markers_for_entries(&entries, CalendarTimezone::utc(), href)
}

/// Builds monthly calendar day markers (`date`, `tone`, `count`, `href`) from expanded
/// [`CalendarEventOccurrence`] items in the target timezone, excluding `Cancelled` occurrences.
#[must_use]
pub fn build_calendar_occurrence_markers(
    occurrences: &[CalendarEventOccurrence],
    tz: CalendarTimezone,
    href: &str,
) -> Vec<Value> {
    let entries: Vec<ScheduleEntry<'_>> = occurrences.iter().map(ScheduleEntry::from).collect();
    build_markers_for_entries(&entries, tz, href)
}

fn build_markers_for_entries(
    entries: &[ScheduleEntry<'_>],
    tz: CalendarTimezone,
    href: &str,
) -> Vec<Value> {
    let mut marker_counts: BTreeMap<String, usize> = BTreeMap::new();
    for ev in entries {
        if ev.status == CalendarEventStatus::Cancelled {
            continue;
        }
        let day_key = tz.local_date(ev.starts_at).format("%Y-%m-%d").to_string();
        *marker_counts.entry(day_key).or_insert(0) += 1;
    }
    marker_counts
        .into_iter()
        .map(|(date, count)| {
            json!({
                "date": date,
                "tone": "brand",
                "count": count,
                "href": href,
            })
        })
        .collect()
}

/// Shapes left-column schedule items for `calendar_schedule` from raw [`CalendarEventSummary`]
/// items in UTC, excluding `Cancelled` events and honoring exclusive `ends_at` boundaries.
#[must_use]
pub fn build_calendar_schedule_items(
    events: &[CalendarEventSummary],
    today: NaiveDate,
    limit: usize,
    href: &str,
) -> Vec<Value> {
    let entries: Vec<ScheduleEntry<'_>> = events.iter().map(ScheduleEntry::from).collect();
    build_schedule_items_for_entries(&entries, CalendarTimezone::utc(), today, limit, href)
}

/// Shapes left-column schedule items for `calendar_schedule` from expanded
/// [`CalendarEventOccurrence`] items in `tz`, excluding `Cancelled` occurrences, prioritizing
/// today/tomorrow, and honoring exclusive `ends_at` boundaries (preventing yesterday's all-day
/// event from spilling into today).
#[must_use]
pub fn build_calendar_occurrence_schedule_items(
    occurrences: &[CalendarEventOccurrence],
    tz: CalendarTimezone,
    today: NaiveDate,
    limit: usize,
    href: &str,
) -> Vec<Value> {
    let entries: Vec<ScheduleEntry<'_>> = occurrences.iter().map(ScheduleEntry::from).collect();
    build_schedule_items_for_entries(&entries, tz, today, limit, href)
}

fn build_schedule_items_for_entries(
    entries: &[ScheduleEntry<'_>],
    tz: CalendarTimezone,
    today: NaiveDate,
    limit: usize,
    href: &str,
) -> Vec<Value> {
    let effective_limit = limit.clamp(1, MAX_CALENDAR_SCHEDULE_ITEMS);
    let tomorrow = today + Duration::days(1);

    let active: Vec<&ScheduleEntry<'_>> = entries
        .iter()
        .filter(|ev| ev.status != CalendarEventStatus::Cancelled)
        .collect();

    let mut prioritized: Vec<(u8, &ScheduleEntry<'_>)> = active
        .iter()
        .copied()
        .filter_map(|ev| {
            let start_day = tz.local_date(ev.starts_at);
            let inclusive_end_day = inclusive_end_local_date(ev.starts_at, ev.ends_at, tz);
            if start_day == today || (start_day < today && inclusive_end_day >= today) {
                Some((0, ev))
            } else if start_day == tomorrow {
                Some((1, ev))
            } else if start_day > tomorrow {
                Some((2, ev))
            } else {
                None
            }
        })
        .collect();

    prioritized.sort_by(|(bucket_a, ev_a), (bucket_b, ev_b)| {
        bucket_a
            .cmp(bucket_b)
            .then_with(|| ev_a.starts_at.cmp(&ev_b.starts_at))
            .then_with(|| ev_a.id.cmp(&ev_b.id))
    });

    if !prioritized.is_empty() {
        return prioritized
            .into_iter()
            .take(effective_limit)
            .map(|(_, ev)| format_schedule_entry(ev, tz, today, tomorrow, href))
            .collect();
    }

    let mut fallback: Vec<&ScheduleEntry<'_>> = active;
    fallback.sort_by(|a, b| a.starts_at.cmp(&b.starts_at).then_with(|| a.id.cmp(&b.id)));
    fallback
        .into_iter()
        .take(effective_limit)
        .map(|ev| format_schedule_entry(ev, tz, today, tomorrow, href))
        .collect()
}

/// Computes the inclusive last local calendar date covered by the half-open interval
/// `[starts_at, ends_at)` in `tz`, ensuring an all-day event ending at `00:00` next day
/// does not spill onto the next day.
fn inclusive_end_local_date(
    starts_at: DateTime<Utc>,
    ends_at: DateTime<Utc>,
    tz: CalendarTimezone,
) -> NaiveDate {
    let start_day = tz.local_date(starts_at);
    if ends_at <= starts_at {
        return start_day;
    }
    let last_instant = ends_at - Duration::nanoseconds(1);
    tz.local_date(last_instant).max(start_day)
}

fn format_schedule_entry(
    ev: &ScheduleEntry<'_>,
    tz: CalendarTimezone,
    today: NaiveDate,
    tomorrow: NaiveDate,
    href: &str,
) -> Value {
    let start_day = tz.local_date(ev.starts_at);
    let inclusive_end_day = inclusive_end_local_date(ev.starts_at, ev.ends_at, tz);
    let effective_day = if start_day < today && inclusive_end_day >= today {
        today
    } else {
        start_day
    };
    let date_str = effective_day.format("%Y-%m-%d").to_string();
    let group_label = if effective_day == today {
        "今天".to_string()
    } else if effective_day == tomorrow {
        "明天".to_string()
    } else {
        effective_day.format("%m-%d").to_string()
    };
    let time_label = if ev.all_day {
        "全天".to_string()
    } else {
        tz.local_time(ev.starts_at).format("%H:%M").to_string()
    };
    let subtitle = format!("{group_label} · {time_label}");

    json!({
        "id": ev.id,
        "title": truncate_chars(ev.title, MAX_CALENDAR_TITLE_CHARS),
        "subtitle": subtitle,
        "date": date_str,
        "group": group_label,
        "time": time_label,
        "meta": date_str,
        "location": ev.location,
        "href": href,
    })
}

/// Truncates `input` to at most `max_chars` Unicode scalar values, appending `…` if clipped.
#[must_use]
pub fn truncate_chars(input: &str, max_chars: usize) -> String {
    let trimmed = input.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let prefix: String = trimmed.chars().take(max_chars).collect();
    format!("{prefix}…")
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;
    use fdbase_mod_calendar::domain::parse_timezone;
    use fdbase_proto::dto::calendar::CalendarEventTransparency;
    use fdbase_proto::{CalendarEventId, CalendarId, SpaceId};

    use super::*;

    fn utc(y: i32, m: u32, d: u32, hh: u32, mm: u32) -> Result<DateTime<Utc>, String> {
        Utc.with_ymd_and_hms(y, m, d, hh, mm, 0)
            .single()
            .ok_or_else(|| format!("invalid date {y}-{m}-{d} {hh}:{mm}"))
    }

    fn make_occ(
        title: &str,
        starts_at: DateTime<Utc>,
        ends_at: DateTime<Utc>,
        all_day: bool,
        status: CalendarEventStatus,
        is_recurring: bool,
    ) -> CalendarEventOccurrence {
        CalendarEventOccurrence {
            event_id: CalendarEventId::new(),
            calendar_id: CalendarId::new(),
            space_id: SpaceId::new(),
            title: title.to_string(),
            location: String::new(),
            starts_at,
            ends_at,
            all_day,
            status,
            transparency: CalendarEventTransparency::Opaque,
            is_recurring,
            rrule: is_recurring.then(|| "FREQ=DAILY;COUNT=3".to_string()),
        }
    }

    #[test]
    fn bento_home_excludes_yesterday_all_day_and_cancelled_and_shows_recurring_in_local_tz()
    -> Result<(), Box<dyn std::error::Error>> {
        let tz = parse_timezone("Asia/Shanghai")?;
        // Today in Asia/Shanghai (+08:00) is 2027-01-02.
        let today = NaiveDate::from_ymd_opt(2027, 1, 2).ok_or("invalid today")?;
        let href = "/spaces/demo/calendar";

        // 1. Yesterday's all-day event (2027-01-01 00:00+08 -> 2027-01-02 00:00+08):
        //    ends_at is midnight at start of today, so it MUST NOT show as "今天 · 全天"!
        let yesterday_all_day = make_occ(
            "元旦放假（昨日全天不应串天）",
            utc(2026, 12, 31, 16, 0)?,
            utc(2027, 1, 1, 16, 0)?,
            true,
            CalendarEventStatus::Confirmed,
            false,
        );

        // 2. Multi-day all-day event spanning Jan 1 and Jan 2 (+08): SHOULD show as "今天 · 全天"
        let multiday_all_day = make_occ(
            "跨日值班",
            utc(2026, 12, 31, 16, 0)?,
            utc(2027, 1, 2, 16, 0)?,
            true,
            CalendarEventStatus::Confirmed,
            false,
        );

        // 3. Cancelled event today: MUST be filtered out of both items and markers!
        let cancelled_today = make_occ(
            "已取消会议",
            utc(2027, 1, 2, 2, 0)?,
            utc(2027, 1, 2, 3, 0)?,
            false,
            CalendarEventStatus::Cancelled,
            false,
        );

        // 4. Recurring standup occurrences today (09:30+08 = 01:30Z) and tomorrow (09:30+08)
        let recurring_today = make_occ(
            "每日站会",
            utc(2027, 1, 2, 1, 30)?,
            utc(2027, 1, 2, 2, 0)?,
            false,
            CalendarEventStatus::Confirmed,
            true,
        );
        let recurring_tomorrow = make_occ(
            "每日站会",
            utc(2027, 1, 3, 1, 30)?,
            utc(2027, 1, 3, 2, 0)?,
            false,
            CalendarEventStatus::Confirmed,
            true,
        );

        let occs = vec![
            yesterday_all_day,
            multiday_all_day,
            cancelled_today,
            recurring_today,
            recurring_tomorrow,
        ];

        let items = build_calendar_occurrence_schedule_items(&occs, tz, today, 4, href);
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["title"], json!("跨日值班"));
        assert_eq!(items[0]["subtitle"], json!("今天 · 全天"));
        assert_eq!(items[0]["date"], json!("2027-01-02"));

        assert_eq!(items[1]["title"], json!("每日站会"));
        assert_eq!(items[1]["subtitle"], json!("今天 · 09:30"));
        assert_eq!(items[1]["date"], json!("2027-01-02"));

        assert_eq!(items[2]["title"], json!("每日站会"));
        assert_eq!(items[2]["subtitle"], json!("明天 · 09:30"));
        assert_eq!(items[2]["date"], json!("2027-01-03"));

        // Verify markers: Cancelled excluded, recurring dates both marked, local dates used.
        let markers = build_calendar_occurrence_markers(&occs, tz, href);
        assert!(
            markers
                .iter()
                .any(|m| m["date"] == json!("2027-01-02") && m["count"] == json!(1)),
            "expected exactly 1 active marker on 2027-01-02 (cancelled excluded), got {markers:?}"
        );
        assert!(
            markers
                .iter()
                .any(|m| m["date"] == json!("2027-01-03") && m["count"] == json!(1)),
            "expected recurring tomorrow marker on 2027-01-03, got {markers:?}"
        );
        Ok(())
    }
}
