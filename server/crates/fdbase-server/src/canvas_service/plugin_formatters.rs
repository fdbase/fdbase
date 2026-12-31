//! Pure formatting and data-shaping helpers for Core Plugin home widgets
//! (`calendar_schedule` and `project_progress`, ADR-0004 polish T2 & T5).

use std::collections::BTreeMap;

use chrono::{Duration, NaiveDate};
use fdbase_proto::dto::calendar::CalendarEventSummary;
use fdbase_proto::dto::projects::ProjectSummary;
use fdbase_proto::{ProjectStatus, SpaceId};
use serde_json::{Value, json};

/// Maximum left-column schedule entries displayed in the `calendar_schedule` split card.
pub const MAX_CALENDAR_SCHEDULE_ITEMS: usize = 4;

/// Maximum active project segments displayed in the `project_progress` card.
pub const MAX_PROJECT_PROGRESS_SEGMENTS: usize = 3;

/// Maximum character length for calendar event titles in the compact left list.
const MAX_CALENDAR_TITLE_CHARS: usize = 28;

/// Aggregated payload for the `project_progress` widget resolver.
#[derive(Debug, Clone, PartialEq)]
pub struct ProjectProgressPayload {
    pub done_tasks: i64,
    pub total_tasks: i64,
    pub segments: Vec<Value>,
    pub items: Vec<Value>,
}

/// Builds backward-compatible monthly calendar day markers (`date`, `tone`, `count`, `href`).
#[must_use]
pub fn build_calendar_markers(events: &[CalendarEventSummary], href: &str) -> Vec<Value> {
    let mut marker_counts: BTreeMap<String, usize> = BTreeMap::new();
    for ev in events {
        let day_key = ev.starts_at.format("%Y-%m-%d").to_string();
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

/// Shapes left-column schedule items for `calendar_schedule`:
/// - Prioritizes today (`今天`) and tomorrow (`明天`) ahead of later dates (`MM-DD`).
/// - Formats `HH:mm` (or `全天`) alongside the group label so narrow cards stay readable.
/// - Preserves structured `date` (`YYYY-MM-DD`) and mirrors it into `meta` for frontend
///   calendar-day click filtering, while retaining `href` and `location`.
/// - Caps output to at most [`MAX_CALENDAR_SCHEDULE_ITEMS`] (4) entries.
#[must_use]
pub fn build_calendar_schedule_items(
    events: &[CalendarEventSummary],
    today: NaiveDate,
    limit: usize,
    href: &str,
) -> Vec<Value> {
    let effective_limit = limit.clamp(1, MAX_CALENDAR_SCHEDULE_ITEMS);
    let tomorrow = today + Duration::days(1);

    let mut prioritized: Vec<(u8, &CalendarEventSummary)> = events
        .iter()
        .filter_map(|ev| {
            let start_day = ev.starts_at.date_naive();
            let end_day = ev.ends_at.date_naive();
            if start_day == today || (start_day < today && end_day >= today) {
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
            .then_with(|| ev_a.id.as_uuid().cmp(&ev_b.id.as_uuid()))
    });

    if !prioritized.is_empty() {
        return prioritized
            .into_iter()
            .take(effective_limit)
            .map(|(_, ev)| format_calendar_schedule_item(ev, today, tomorrow, href))
            .collect();
    }

    let mut fallback: Vec<&CalendarEventSummary> = events.iter().collect();
    fallback.sort_by(|a, b| {
        a.starts_at
            .cmp(&b.starts_at)
            .then_with(|| a.id.as_uuid().cmp(&b.id.as_uuid()))
    });
    fallback
        .into_iter()
        .take(effective_limit)
        .map(|ev| format_calendar_schedule_item(ev, today, tomorrow, href))
        .collect()
}

fn format_calendar_schedule_item(
    ev: &CalendarEventSummary,
    today: NaiveDate,
    tomorrow: NaiveDate,
    href: &str,
) -> Value {
    let start_day = ev.starts_at.date_naive();
    let end_day = ev.ends_at.date_naive();
    let effective_day = if start_day < today && end_day >= today {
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
        ev.starts_at.format("%H:%M").to_string()
    };
    let subtitle = format!("{group_label} · {time_label}");

    json!({
        "id": ev.id,
        "title": truncate_chars(&ev.title, MAX_CALENDAR_TITLE_CHARS),
        "subtitle": subtitle,
        "date": date_str,
        "group": group_label,
        "time": time_label,
        "meta": date_str,
        "location": ev.location,
        "href": href,
    })
}

/// Shapes accurate aggregate progress totals and up to [`MAX_PROJECT_PROGRESS_SEGMENTS`] (3)
/// active project segments for `project_progress`.
#[must_use]
pub fn build_project_progress_payload(
    projects: &[ProjectSummary],
    space_id: SpaceId,
    item_limit: usize,
) -> ProjectProgressPayload {
    let active_projects: Vec<&ProjectSummary> = projects
        .iter()
        .filter(|p| p.status == ProjectStatus::Active)
        .collect();
    let cohort: Vec<&ProjectSummary> = if active_projects.is_empty() {
        projects.iter().collect()
    } else {
        active_projects
    };

    let mut total_tasks: i64 = 0;
    let mut done_tasks: i64 = 0;
    for project in &cohort {
        total_tasks += project.task_count;
        done_tasks += project.done_task_count;
    }

    // Prefer active projects that already have tasks tracked, preserving relative order.
    let mut segment_candidates = cohort.clone();
    segment_candidates.sort_by_key(|p| p.task_count == 0);
    let segments: Vec<Value> = segment_candidates
        .into_iter()
        .take(MAX_PROJECT_PROGRESS_SEGMENTS)
        .map(|project| {
            json!({
                "id": project.id,
                "label": project.name,
                "value": project.done_task_count,
                "target": project.task_count,
            })
        })
        .collect();

    let items: Vec<Value> = cohort
        .into_iter()
        .take(item_limit)
        .map(|project| {
            json!({
                "id": project.id,
                "title": project.name,
                "subtitle": format!("{}/{} 任务完成", project.done_task_count, project.task_count),
                "badge": project.status,
                "href": format!("/spaces/{space_id}/projects/{}", project.id),
            })
        })
        .collect();

    ProjectProgressPayload {
        done_tasks,
        total_tasks,
        segments,
        items,
    }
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
