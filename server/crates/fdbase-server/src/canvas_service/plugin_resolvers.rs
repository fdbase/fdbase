//! Core Plugin widget resolvers for Composable Widget Canvases (ADR-0004).
//!
//! Resolves live, space-scoped, RBAC-enforced declarative payloads for the 8 Core Plugin
//! home widgets covering 7 high-frequency modules:
//! 1. `calendar_schedule` (`core.calendar`)
//! 2. `bot_triggers` (`core.bots`)
//! 3. `bot_team_tasks` (`core.bots`)
//! 4. `workflow_runs` (`core.workflows`)
//! 5. `project_progress` (`core.projects`)
//! 6. `recent_meetings` (`core.meetings`)
//! 7. `pinned_memories` (`core.memory`)
//! 8. `team_usage` (`core.usage` — strict Owner/Admin RBAC lock)

use std::collections::{BTreeMap, HashMap};

use chrono::{Datelike, Duration, NaiveDate, TimeZone, Utc};
use fdbase_proto::dto::canvases::{CanvasWidget, ResolvedWidget, ResolvedWidgetStatus, WidgetSize};
use fdbase_proto::dto::gateway::UsageSummary;
use fdbase_proto::dto::plugins::{
    CORE_PLUGIN_BOTS, CORE_PLUGIN_CALENDAR, CORE_PLUGIN_MEETINGS, CORE_PLUGIN_PROJECTS,
    CORE_PLUGIN_WORKFLOWS,
};
use fdbase_proto::{AppError, Principal, SpaceId};
use serde_json::{Value, json};

use super::CanvasService;
use super::validation::{CORE_PLUGIN_MEMORY, CORE_PLUGIN_USAGE};

/// Maximum items returned by list-based core plugin widgets.
const MAX_WIDGET_LIST_LIMIT: usize = 20;

/// Returns `true` when `(provider, widget_type)` should be handled by a Core Plugin resolver.
#[must_use]
pub(super) fn is_core_plugin_widget_route(provider: &str, widget_type: &str) -> bool {
    matches!(
        (provider, widget_type),
        (CORE_PLUGIN_CALENDAR | "builtin", "calendar_schedule")
            | (
                CORE_PLUGIN_BOTS | "builtin",
                "bot_triggers" | "bot_team_tasks"
            )
            | (CORE_PLUGIN_WORKFLOWS | "builtin", "workflow_runs")
            | (CORE_PLUGIN_PROJECTS | "builtin", "project_progress")
            | (CORE_PLUGIN_MEETINGS | "builtin", "recent_meetings")
            | (CORE_PLUGIN_MEMORY | "builtin", "pinned_memories")
            | (CORE_PLUGIN_USAGE | "builtin", "team_usage")
    )
}

impl CanvasService {
    /// Dispatches one of the 8 Core Plugin widgets to its live data resolver.
    pub(super) async fn resolve_core_plugin_widget(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: &CanvasWidget,
    ) -> Result<ResolvedWidget, AppError> {
        match widget.widget_type.as_str() {
            "calendar_schedule" => {
                self.resolve_calendar_schedule(principal, space_id, widget)
                    .await
            }
            "bot_triggers" => self.resolve_bot_triggers(principal, space_id, widget).await,
            "bot_team_tasks" => {
                self.resolve_bot_team_tasks(principal, space_id, widget)
                    .await
            }
            "workflow_runs" => {
                self.resolve_workflow_runs(principal, space_id, widget)
                    .await
            }
            "project_progress" => {
                self.resolve_project_progress(principal, space_id, widget)
                    .await
            }
            "recent_meetings" => {
                self.resolve_recent_meetings(principal, space_id, widget)
                    .await
            }
            "pinned_memories" => {
                self.resolve_pinned_memories(principal, space_id, widget)
                    .await
            }
            "team_usage" => self.resolve_team_usage(principal, space_id, widget).await,
            other => Ok(unavailable_widget(
                widget,
                format!("unsupported core plugin widget '{other}'"),
            )),
        }
    }

    async fn ensure_core_plugin_enabled(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        plugin_id: &str,
        widget: &CanvasWidget,
    ) -> Result<Option<ResolvedWidget>, AppError> {
        let enabled = self
            .core
            .plugins
            .is_plugin_enabled(principal.org_id, Some(space_id), plugin_id)
            .await?;
        if enabled {
            Ok(None)
        } else {
            Ok(Some(unavailable_widget(
                widget,
                format!("plugin '{plugin_id}' is disabled in this space"),
            )))
        }
    }

    async fn resolve_calendar_schedule(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: &CanvasWidget,
    ) -> Result<ResolvedWidget, AppError> {
        if let Some(unavail) = self
            .ensure_core_plugin_enabled(principal, space_id, CORE_PLUGIN_CALENDAR, widget)
            .await?
        {
            return Ok(unavail);
        }

        let now = Utc::now();
        let (year, month_num) =
            parse_month_override(&widget.config).unwrap_or_else(|| (now.year(), now.month()));
        let month_label = format!("{year:04}-{month_num:02}");
        let month_start = Utc
            .with_ymd_and_hms(year, month_num, 1, 0, 0, 0)
            .single()
            .ok_or_else(|| AppError::BadRequest(format!("invalid month '{month_label}'")))?;
        let (next_year, next_month) = if month_num == 12 {
            (year + 1, 1)
        } else {
            (year, month_num + 1)
        };
        let month_end = Utc
            .with_ymd_and_hms(next_year, next_month, 1, 0, 0, 0)
            .single()
            .ok_or_else(|| AppError::Internal("failed computing next month boundary".into()))?;

        let events = self
            .calendar
            .list_events(
                principal,
                space_id,
                None,
                Some(month_start),
                Some(month_end),
            )
            .await?;

        let mut marker_counts: BTreeMap<String, usize> = BTreeMap::new();
        for ev in &events {
            let day_key = ev.starts_at.format("%Y-%m-%d").to_string();
            *marker_counts.entry(day_key).or_insert(0) += 1;
        }
        let href = format!("/spaces/{space_id}/calendar");
        let markers: Vec<Value> = marker_counts
            .into_iter()
            .map(|(date, count)| {
                json!({
                    "date": date,
                    "tone": "brand",
                    "count": count,
                    "href": href,
                })
            })
            .collect();

        let limit = widget_limit(&widget.config, 6);
        let today = now.date_naive();
        let tomorrow = today + Duration::days(1);
        let mut upcoming: Vec<Value> = events
            .iter()
            .filter(|ev| {
                let start_day = ev.starts_at.date_naive();
                let end_day = ev.ends_at.date_naive();
                (start_day <= tomorrow && end_day >= today) || start_day >= today
            })
            .take(limit)
            .map(|ev| {
                let time_label = if ev.all_day {
                    ev.starts_at.format("%m-%d 全天").to_string()
                } else {
                    format!(
                        "{} – {}",
                        ev.starts_at.format("%m-%d %H:%M"),
                        ev.ends_at.format("%H:%M")
                    )
                };
                json!({
                    "id": ev.id,
                    "title": ev.title,
                    "subtitle": time_label,
                    "meta": ev.location,
                    "href": href,
                })
            })
            .collect();

        if upcoming.is_empty() {
            upcoming = events
                .iter()
                .take(limit)
                .map(|ev| {
                    json!({
                        "id": ev.id,
                        "title": ev.title,
                        "subtitle": ev.starts_at.format("%m-%d %H:%M").to_string(),
                        "meta": ev.location,
                        "href": href,
                    })
                })
                .collect();
        }

        Ok(ok_widget(
            widget,
            build_calendar_schedule_spec(widget.size, &month_label, markers, upcoming),
        ))
    }

    async fn resolve_bot_triggers(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: &CanvasWidget,
    ) -> Result<ResolvedWidget, AppError> {
        if let Some(unavail) = self
            .ensure_core_plugin_enabled(principal, space_id, CORE_PLUGIN_BOTS, widget)
            .await?
        {
            return Ok(unavail);
        }

        let limit = widget_limit(&widget.config, 6);
        let triggers = self.bots.list_triggers(principal, space_id, None).await?;
        let href = format!("/spaces/{space_id}/bots");
        let items: Vec<Value> = triggers
            .into_iter()
            .take(limit)
            .map(|t| {
                let schedule_summary = t
                    .cron_expr
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .map(|c| format!("cron: {c}"))
                    .or_else(|| {
                        t.event_type
                            .as_deref()
                            .filter(|s| !s.is_empty())
                            .map(|e| format!("event: {e}"))
                    })
                    .unwrap_or_else(|| t.kind.clone());
                let badge = if !t.enabled {
                    "disabled".to_string()
                } else if t.last_status.trim().is_empty() {
                    "active".to_string()
                } else {
                    t.last_status
                };
                let meta = t.next_run_at.or(t.last_run_at).map(|dt| dt.to_rfc3339());
                json!({
                    "id": t.id,
                    "title": t.name,
                    "subtitle": schedule_summary,
                    "meta": meta,
                    "badge": badge,
                    "enabled": t.enabled,
                    "href": href,
                })
            })
            .collect();

        Ok(ok_widget(
            widget,
            json!({
                "primitive": "list",
                "items": items,
            }),
        ))
    }

    async fn resolve_bot_team_tasks(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: &CanvasWidget,
    ) -> Result<ResolvedWidget, AppError> {
        if let Some(unavail) = self
            .ensure_core_plugin_enabled(principal, space_id, CORE_PLUGIN_BOTS, widget)
            .await?
        {
            return Ok(unavail);
        }

        let limit = widget_limit(&widget.config, 6);
        let status_filter = widget.config.get("status").and_then(Value::as_str);
        let tasks = self
            .bots
            .list_team_tasks(principal, space_id, status_filter, None, None)
            .await?;
        let href = format!("/spaces/{space_id}/bots");
        let items: Vec<Value> = tasks
            .into_iter()
            .take(limit)
            .map(|task| {
                let subtitle = task
                    .result_text
                    .as_deref()
                    .map(|s| truncate_chars(s, 80))
                    .unwrap_or_default();
                json!({
                    "id": task.id,
                    "title": task.title,
                    "subtitle": subtitle,
                    "meta": task.updated_at.to_rfc3339(),
                    "badge": task.status,
                    "href": href,
                })
            })
            .collect();

        Ok(ok_widget(
            widget,
            json!({
                "primitive": "list",
                "items": items,
            }),
        ))
    }

    async fn resolve_workflow_runs(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: &CanvasWidget,
    ) -> Result<ResolvedWidget, AppError> {
        if let Some(unavail) = self
            .ensure_core_plugin_enabled(principal, space_id, CORE_PLUGIN_WORKFLOWS, widget)
            .await?
        {
            return Ok(unavail);
        }

        let limit = widget_limit(&widget.config, 6);
        let workflows = self.workflows.list_workflows(principal, space_id).await?;
        let name_by_id: HashMap<_, _> = workflows
            .iter()
            .map(|wf| (wf.id, wf.name.clone()))
            .collect();
        let runs = self
            .workflows
            .list_runs(principal, space_id, None, Some(limit))
            .await?;
        let href = format!("/spaces/{space_id}/workflows");

        let items: Vec<Value> = if runs.is_empty() {
            workflows
                .into_iter()
                .take(limit)
                .map(|wf| {
                    json!({
                        "id": wf.id,
                        "title": wf.name,
                        "subtitle": truncate_chars(&wf.description, 80),
                        "meta": wf.updated_at.to_rfc3339(),
                        "badge": if wf.enabled { "enabled" } else { "disabled" },
                        "href": href,
                    })
                })
                .collect()
        } else {
            runs.into_iter()
                .take(limit)
                .map(|run| {
                    let title = name_by_id
                        .get(&run.workflow_id)
                        .cloned()
                        .unwrap_or_else(|| format!("Workflow {}", run.workflow_id));
                    let subtitle = run
                        .current_step_key
                        .unwrap_or_else(|| format!("{:?}", run.trigger_kind).to_lowercase());
                    json!({
                        "id": run.id,
                        "title": title,
                        "subtitle": subtitle,
                        "meta": run.started_at.to_rfc3339(),
                        "badge": run.status,
                        "href": href,
                    })
                })
                .collect()
        };

        Ok(ok_widget(
            widget,
            json!({
                "primitive": "list",
                "items": items,
            }),
        ))
    }

    async fn resolve_project_progress(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: &CanvasWidget,
    ) -> Result<ResolvedWidget, AppError> {
        if let Some(unavail) = self
            .ensure_core_plugin_enabled(principal, space_id, CORE_PLUGIN_PROJECTS, widget)
            .await?
        {
            return Ok(unavail);
        }

        let limit = widget_limit(&widget.config, 6);
        let projects = self
            .projects
            .list_projects(principal, Some(space_id), None)
            .await?;

        let mut total_tasks: i64 = 0;
        let mut done_tasks: i64 = 0;
        let mut segments = Vec::with_capacity(projects.len().min(limit));
        let mut items = Vec::with_capacity(projects.len().min(limit));

        for project in projects.into_iter().take(limit) {
            total_tasks += project.task_count;
            done_tasks += project.done_task_count;
            segments.push(json!({
                "id": project.id,
                "label": project.name,
                "value": project.done_task_count,
                "target": project.task_count,
            }));
            items.push(json!({
                "id": project.id,
                "title": project.name,
                "subtitle": format!("{}/{} 任务完成", project.done_task_count, project.task_count),
                "badge": project.status,
                "href": format!("/spaces/{space_id}/projects/{}", project.id),
            }));
        }

        Ok(ok_widget(
            widget,
            build_project_progress_spec(widget.size, done_tasks, total_tasks, segments, items),
        ))
    }

    async fn resolve_recent_meetings(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: &CanvasWidget,
    ) -> Result<ResolvedWidget, AppError> {
        if let Some(unavail) = self
            .ensure_core_plugin_enabled(principal, space_id, CORE_PLUGIN_MEETINGS, widget)
            .await?
        {
            return Ok(unavail);
        }

        let limit = widget_limit(&widget.config, 6);
        let meetings = self
            .meetings
            .list_meetings(principal, Some(space_id), None, None)
            .await?;
        let items: Vec<Value> = meetings
            .into_iter()
            .take(limit)
            .map(|m| {
                let summary_line = m
                    .summary_md
                    .lines()
                    .map(str::trim)
                    .find(|l| !l.is_empty())
                    .map(|l| truncate_chars(l, 90))
                    .unwrap_or_else(|| m.location.clone());
                let meta = m.started_at.map(|dt| dt.to_rfc3339());
                json!({
                    "id": m.id,
                    "title": m.title,
                    "subtitle": summary_line,
                    "meta": meta,
                    "badge": m.status,
                    "open_action_count": m.open_action_count,
                    "href": format!("/spaces/{space_id}/meetings/{}", m.id),
                })
            })
            .collect();

        Ok(ok_widget(
            widget,
            json!({
                "primitive": "list",
                "items": items,
            }),
        ))
    }

    async fn resolve_pinned_memories(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: &CanvasWidget,
    ) -> Result<ResolvedWidget, AppError> {
        if let Some(unavail) = self
            .ensure_core_plugin_enabled(principal, space_id, CORE_PLUGIN_MEMORY, widget)
            .await?
        {
            return Ok(unavail);
        }

        let limit = widget_limit(&widget.config, 6);
        let fetch_limit = i64::try_from((limit * 3).min(60)).unwrap_or(18);
        let mut entries = self
            .memory
            .list_entries(principal.org_id, space_id, None, None, fetch_limit)
            .await?;

        // Surface pinned entries first while preserving newest-first ordering within each bucket.
        entries.sort_by_key(|entry| {
            let is_pinned = entry
                .tags
                .iter()
                .any(|t| t.eq_ignore_ascii_case("pinned") || t == "置顶");
            !is_pinned
        });

        let href = format!("/spaces/{space_id}/memory");
        let items: Vec<Value> = entries
            .into_iter()
            .take(limit)
            .map(|e| {
                let first_line = e
                    .content
                    .lines()
                    .map(str::trim)
                    .find(|l| !l.is_empty())
                    .unwrap_or(&e.content);
                json!({
                    "id": e.id,
                    "title": truncate_chars(first_line, 80),
                    "subtitle": e.source_label,
                    "meta": e.updated_at.to_rfc3339(),
                    "badge": e.kind,
                    "source_uri": e.source_uri,
                    "tags": e.tags,
                    "href": href,
                })
            })
            .collect();

        Ok(ok_widget(
            widget,
            json!({
                "primitive": "list",
                "items": items,
            }),
        ))
    }

    async fn resolve_team_usage(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: &CanvasWidget,
    ) -> Result<ResolvedWidget, AppError> {
        let is_admin = self.is_space_admin(principal, space_id).await?;
        if !is_admin {
            return Ok(locked_team_usage_widget(widget));
        }

        let days = widget
            .config
            .get("days")
            .and_then(Value::as_i64)
            .unwrap_or(7)
            .clamp(1, 90) as i32;

        let usage = self.core.gateway.usage_summary(principal, days).await?;
        let audit_count = self
            .core
            .audit
            .list(principal.org_id, 100, 0)
            .await
            .map(|v| v.len())
            .unwrap_or(0);
        let conversation_count = self
            .chat
            .list_conversations(principal, Some(space_id), None)
            .await
            .map(|v| v.len())
            .unwrap_or(0);
        let project_task_count: i64 = self
            .projects
            .list_projects(principal, Some(space_id), None)
            .await
            .map(|ps| ps.iter().map(|p| p.task_count).sum())
            .unwrap_or(0);

        Ok(ok_widget(
            widget,
            build_team_usage_spec(&usage, audit_count, conversation_count, project_task_count),
        ))
    }
}

/// Builds the size-adaptive declarative spec for `calendar_schedule`:
/// - `1x1`: `{ "primitive": "calendar", "month": "YYYY-MM", "markers": [...] }`
/// - `2x1` / `2x2` (and wider): `split(ratio="1:2", left=list, right=calendar)`
#[must_use]
pub(super) fn build_calendar_schedule_spec(
    size: WidgetSize,
    month: &str,
    markers: Vec<Value>,
    items: Vec<Value>,
) -> Value {
    let calendar = json!({
        "primitive": "calendar",
        "month": month,
        "markers": markers,
    });
    match size {
        WidgetSize::S1x1 => calendar,
        WidgetSize::S2x1 | WidgetSize::S2x2 | WidgetSize::S1x2 | WidgetSize::S4x1 => json!({
            "primitive": "split",
            "ratio": "1:2",
            "left": {
                "primitive": "list",
                "items": items,
            },
            "right": calendar,
        }),
    }
}

/// Builds the size-adaptive declarative spec for `project_progress`:
/// - `1x1`: `progress`
/// - `2x1` / `2x2` (and wider): `split(progress, list)`
#[must_use]
pub(super) fn build_project_progress_spec(
    size: WidgetSize,
    value: i64,
    target: i64,
    segments: Vec<Value>,
    items: Vec<Value>,
) -> Value {
    let progress = json!({
        "primitive": "progress",
        "value": value,
        "target": target,
        "segments": segments,
    });
    match size {
        WidgetSize::S1x1 => progress,
        WidgetSize::S2x1 | WidgetSize::S2x2 | WidgetSize::S1x2 | WidgetSize::S4x1 => json!({
            "primitive": "split",
            "ratio": "1:1",
            "left": progress,
            "right": {
                "primitive": "list",
                "items": items,
            },
        }),
    }
}

/// Builds the locked response for non-admin callers attempting to view `team_usage`.
#[must_use]
pub(super) fn locked_team_usage_widget(widget: &CanvasWidget) -> ResolvedWidget {
    ResolvedWidget {
        widget_id: widget.id.clone(),
        status: ResolvedWidgetStatus::Locked,
        title: widget.title.clone(),
        reason: Some("仅管理员可查看团队用量".to_string()),
        spec: None,
    }
}

/// Builds the `tabs` declarative spec for `team_usage` (admin-only):
/// - Tab 1 「用量排行」: `chart(kind="bar")`
/// - Tab 2 「概览统计」: `stat_grid`
#[must_use]
pub(super) fn build_team_usage_spec(
    usage: &UsageSummary,
    audit_count: usize,
    conversation_count: usize,
    project_task_count: i64,
) -> Value {
    let total_tokens = usage.prompt_tokens + usage.completion_tokens;
    let mut points: Vec<Value> = usage
        .by_model
        .iter()
        .map(|m| {
            json!({
                "x": m.model,
                "y": m.requests,
                "tokens": m.prompt_tokens + m.completion_tokens,
            })
        })
        .collect();
    if points.is_empty() {
        points = vec![
            json!({ "x": "AI 对话", "y": conversation_count }),
            json!({ "x": "审计活动", "y": audit_count }),
            json!({ "x": "项目任务", "y": project_task_count }),
        ];
    }

    json!({
        "primitive": "tabs",
        "tabs": [
            {
                "id": "ranking",
                "label": "用量排行",
                "spec": {
                    "primitive": "chart",
                    "kind": "bar",
                    "points": points,
                }
            },
            {
                "id": "overview",
                "label": "概览统计",
                "spec": {
                    "primitive": "stat_grid",
                    "items": [
                        { "label": "模型请求", "value": usage.total_requests },
                        { "label": "Token 消耗", "value": total_tokens },
                        { "label": "空间对话", "value": conversation_count },
                        { "label": "审计活动", "value": audit_count },
                    ]
                }
            }
        ]
    })
}

/// Evaluates `team_usage` RBAC gate purely for unit tests.
#[cfg(test)]
#[must_use]
fn resolve_team_usage_with_role(
    is_admin: bool,
    widget: &CanvasWidget,
    usage: &UsageSummary,
    audit_count: usize,
    conversation_count: usize,
    project_task_count: i64,
) -> ResolvedWidget {
    if !is_admin {
        return locked_team_usage_widget(widget);
    }
    ok_widget(
        widget,
        build_team_usage_spec(usage, audit_count, conversation_count, project_task_count),
    )
}

/// Builds a uniform `Unavailable` resolved widget when a plugin is disabled in the space.
#[must_use]
pub(super) fn unavailable_widget(widget: &CanvasWidget, reason: String) -> ResolvedWidget {
    ResolvedWidget {
        widget_id: widget.id.clone(),
        status: ResolvedWidgetStatus::Unavailable,
        title: widget.title.clone(),
        reason: Some(reason),
        spec: None,
    }
}

fn ok_widget(widget: &CanvasWidget, spec: Value) -> ResolvedWidget {
    ResolvedWidget {
        widget_id: widget.id.clone(),
        status: ResolvedWidgetStatus::Ok,
        title: widget.title.clone(),
        reason: None,
        spec: Some(spec),
    }
}

fn widget_limit(config: &Value, default: usize) -> usize {
    config
        .get("limit")
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .unwrap_or(default)
        .clamp(1, MAX_WIDGET_LIST_LIMIT)
}

fn parse_month_override(config: &Value) -> Option<(i32, u32)> {
    let raw = config.get("month").and_then(Value::as_str)?.trim();
    let date = NaiveDate::parse_from_str(&format!("{raw}-01"), "%Y-%m-%d").ok()?;
    Some((date.year(), date.month()))
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    let trimmed = input.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let prefix: String = trimmed.chars().take(max_chars).collect();
    format!("{prefix}…")
}

#[cfg(test)]
mod tests {
    use fdbase_proto::dto::canvases::{WidgetAppearance, WidgetPosition};
    use fdbase_proto::dto::gateway::ModelUsageBreakdown;

    use super::*;

    fn sample_widget(provider: &str, widget_type: &str, size: WidgetSize) -> CanvasWidget {
        CanvasWidget {
            id: format!("w_{widget_type}"),
            provider: provider.to_string(),
            widget_type: widget_type.to_string(),
            size,
            pos: WidgetPosition { col: 0, row: 0 },
            title: widget_type.to_string(),
            appearance: WidgetAppearance::default(),
            config: json!({}),
            spec: Value::Null,
        }
    }

    #[test]
    fn calendar_schedule_adapts_layout_by_widget_size() {
        let markers = vec![json!({ "date": "2027-01-15", "tone": "brand", "count": 2 })];
        let items = vec![json!({ "id": "ev-1", "title": "产品周会" })];

        let compact = build_calendar_schedule_spec(
            WidgetSize::S1x1,
            "2027-01",
            markers.clone(),
            items.clone(),
        );
        assert_eq!(compact["primitive"], json!("calendar"));
        assert_eq!(compact["month"], json!("2027-01"));
        assert_eq!(compact["markers"].as_array().map(Vec::len), Some(1));

        let wide = build_calendar_schedule_spec(WidgetSize::S2x1, "2027-01", markers, items);
        assert_eq!(wide["primitive"], json!("split"));
        assert_eq!(wide["ratio"], json!("1:2"));
        assert_eq!(wide["left"]["primitive"], json!("list"));
        assert_eq!(wide["left"]["items"].as_array().map(Vec::len), Some(1));
        assert_eq!(wide["right"]["primitive"], json!("calendar"));
        assert_eq!(wide["right"]["month"], json!("2027-01"));
    }

    #[test]
    fn project_progress_adapts_layout_by_widget_size() {
        let segments = vec![json!({ "label": "Alpha", "value": 3, "target": 5 })];
        let items = vec![json!({ "id": "p-1", "title": "Alpha" })];

        let compact =
            build_project_progress_spec(WidgetSize::S1x1, 3, 5, segments.clone(), items.clone());
        assert_eq!(compact["primitive"], json!("progress"));
        assert_eq!(compact["value"], json!(3));
        assert_eq!(compact["target"], json!(5));

        let wide = build_project_progress_spec(WidgetSize::S2x1, 3, 5, segments, items);
        assert_eq!(wide["primitive"], json!("split"));
        assert_eq!(wide["left"]["primitive"], json!("progress"));
        assert_eq!(wide["right"]["primitive"], json!("list"));
    }

    #[test]
    fn team_usage_locks_non_admins_and_returns_tabs_for_admins() {
        let widget = sample_widget(CORE_PLUGIN_USAGE, "team_usage", WidgetSize::S2x1);
        let usage = UsageSummary {
            total_requests: 42,
            prompt_tokens: 12_000,
            completion_tokens: 3_500,
            by_model: vec![ModelUsageBreakdown {
                model: "gpt-4.1".to_string(),
                requests: 42,
                prompt_tokens: 12_000,
                completion_tokens: 3_500,
            }],
        };

        let locked = resolve_team_usage_with_role(false, &widget, &usage, 18, 9, 25);
        assert_eq!(locked.status, ResolvedWidgetStatus::Locked);
        assert_eq!(locked.reason.as_deref(), Some("仅管理员可查看团队用量"));
        assert!(locked.spec.is_none());

        let allowed = resolve_team_usage_with_role(true, &widget, &usage, 18, 9, 25);
        assert_eq!(allowed.status, ResolvedWidgetStatus::Ok);
        let spec = allowed.spec.as_ref();
        assert_eq!(spec.and_then(|s| s.get("primitive")), Some(&json!("tabs")));
        let tabs = spec.and_then(|s| s.get("tabs")).and_then(Value::as_array);
        assert_eq!(tabs.map(Vec::len), Some(2));
        assert_eq!(
            tabs.and_then(|t| t.first())
                .and_then(|tab| tab.get("spec"))
                .and_then(|s| s.get("primitive")),
            Some(&json!("chart"))
        );
        assert_eq!(
            tabs.and_then(|t| t.first())
                .and_then(|tab| tab.get("spec"))
                .and_then(|s| s.get("kind")),
            Some(&json!("bar"))
        );
        assert_eq!(
            tabs.and_then(|t| t.get(1))
                .and_then(|tab| tab.get("spec"))
                .and_then(|s| s.get("primitive")),
            Some(&json!("stat_grid"))
        );
    }

    #[test]
    fn disabled_plugin_maps_to_unavailable_status() {
        let widget = sample_widget(CORE_PLUGIN_CALENDAR, "calendar_schedule", WidgetSize::S2x1);
        let unavail = unavailable_widget(
            &widget,
            format!("plugin '{CORE_PLUGIN_CALENDAR}' is disabled in this space"),
        );
        assert_eq!(unavail.status, ResolvedWidgetStatus::Unavailable);
        assert!(unavail.spec.is_none());
        assert!(
            unavail
                .reason
                .as_deref()
                .is_some_and(|r| r.contains(CORE_PLUGIN_CALENDAR))
        );
    }
}
