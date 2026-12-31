//! Service methods for `core.bots` autonomous duty triggers (CRUD, Run-Now, Event Dispatch,
//! and Cron Polling).

use chrono::{DateTime, Utc};
use fdbase_proto::dto::bots::{
    BotThreadMessageDto, BotTriggerDto, BotTriggerRunDto, CreateBotTriggerRequest,
    PostBotThreadMessageRequest, RunBotTriggerRequest, RunBotTriggerResponse,
    UpdateBotTriggerRequest,
};
use fdbase_proto::{AppError, Principal, Role, SessionId, SpaceId};
use uuid::Uuid;

use crate::domain::{
    MAX_NAME_CHARS, MAX_TRIGGER_CONTEXT_CHARS, MAX_TRIGGER_PROMPT_CHARS, TRIGGER_STATUS_FAILED,
    TRIGGER_STATUS_RUNNING, TRIGGER_STATUS_SUCCEEDED, compute_next_cron_run, render_trigger_prompt,
    validate_cron_expr, validate_event_type, validate_non_empty_text, validate_optional_text,
    validate_trigger_kind, validate_trigger_source,
};
use crate::service::BotsService;
use crate::trigger_domain::validate_sop_graph_json;
use crate::trigger_repo::{
    FinishTriggerRunParams, InsertTriggerParams, InsertTriggerRunParams, UpdateTriggerParams,
    UpdateTriggerRunStateParams,
};

const DEFAULT_TRIGGER_RUNS_LIMIT: i64 = 50;
const MAX_TRIGGER_RUNS_LIMIT: i64 = 200;

struct ResolvedTriggerSchedule {
    cron_expr: Option<String>,
    event_type: Option<String>,
    next_run_at: Option<DateTime<Utc>>,
}

impl BotsService {
    /// Lists bot triggers in a space, optionally filtered by `bot_id`.
    pub async fn list_triggers(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        bot_id: Option<Uuid>,
    ) -> Result<Vec<BotTriggerDto>, AppError> {
        self.repo()
            .list_triggers(principal.org_id, space_id, bot_id)
            .await
    }

    /// Creates a new autonomous duty trigger for `bot_id` in `space_id`.
    pub async fn create_trigger(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        bot_id: Uuid,
        req: CreateBotTriggerRequest,
    ) -> Result<BotTriggerDto, AppError> {
        // Verify bot belongs to this org and space.
        let _ = self
            .repo()
            .get_bot(principal.org_id, space_id, bot_id)
            .await?;

        let name = validate_non_empty_text(&req.name, "name", MAX_NAME_CHARS)?;
        let kind = validate_trigger_kind(&req.kind)?;
        let prompt_template = validate_non_empty_text(
            &req.prompt_template,
            "prompt_template",
            MAX_TRIGGER_PROMPT_CHARS,
        )?;
        if let Some(ref sop) = req.sop_graph_json {
            validate_sop_graph_json(sop, None)?;
        }
        let enabled = req.enabled.unwrap_or(true);
        let require_hitl = req.require_hitl.unwrap_or(true);

        if let Some(tid) = req.thread_id {
            let _ = self
                .repo()
                .get_thread(principal.org_id, space_id, tid)
                .await?;
        }

        let schedule = resolve_trigger_schedule_fields(
            &kind,
            req.cron_expr.as_deref(),
            req.event_type.as_deref(),
            enabled,
            Utc::now(),
        )?;

        self.repo()
            .insert_trigger(InsertTriggerParams {
                org_id: principal.org_id,
                space_id,
                bot_id,
                thread_id: req.thread_id,
                name,
                kind,
                cron_expr: schedule.cron_expr,
                event_type: schedule.event_type,
                prompt_template,
                sop_graph_json: req.sop_graph_json,
                enabled,
                require_hitl,
                next_run_at: schedule.next_run_at,
                created_by: principal.user_id,
            })
            .await
    }

    /// Partially updates an existing bot trigger.
    pub async fn update_trigger(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        trigger_id: Uuid,
        req: UpdateBotTriggerRequest,
    ) -> Result<BotTriggerDto, AppError> {
        let existing = self
            .repo()
            .get_trigger(principal.org_id, space_id, trigger_id)
            .await?;

        let name = match req.name {
            Some(v) => validate_non_empty_text(&v, "name", MAX_NAME_CHARS)?,
            None => existing.name,
        };
        let prompt_template = match req.prompt_template {
            Some(v) => validate_non_empty_text(&v, "prompt_template", MAX_TRIGGER_PROMPT_CHARS)?,
            None => existing.prompt_template,
        };
        let thread_id = match req.thread_id {
            Some(tid) => {
                let _ = self
                    .repo()
                    .get_thread(principal.org_id, space_id, tid)
                    .await?;
                Some(tid)
            }
            None => existing.thread_id,
        };
        let sop_graph_json = match req.sop_graph_json {
            Some(sop) => {
                validate_sop_graph_json(&sop, None)?;
                Some(sop)
            }
            None => existing.sop_graph_json,
        };
        let enabled = req.enabled.unwrap_or(existing.enabled);
        let require_hitl = req.require_hitl.unwrap_or(existing.require_hitl);

        let raw_cron = req.cron_expr.or(existing.cron_expr);
        let raw_event = req.event_type.or(existing.event_type);

        let schedule = resolve_trigger_schedule_fields(
            &existing.kind,
            raw_cron.as_deref(),
            raw_event.as_deref(),
            enabled,
            Utc::now(),
        )?;

        self.repo()
            .update_trigger(UpdateTriggerParams {
                org_id: principal.org_id,
                space_id,
                trigger_id,
                thread_id,
                name,
                cron_expr: schedule.cron_expr,
                event_type: schedule.event_type,
                prompt_template,
                sop_graph_json,
                enabled,
                require_hitl,
                next_run_at: schedule.next_run_at,
            })
            .await
    }

    /// Deletes a bot trigger and its run history.
    pub async fn delete_trigger(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        trigger_id: Uuid,
    ) -> Result<(), AppError> {
        self.repo()
            .delete_trigger(principal.org_id, space_id, trigger_id)
            .await
    }

    /// Lists execution history records for a bot trigger.
    pub async fn list_trigger_runs(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        trigger_id: Uuid,
        limit: Option<i64>,
    ) -> Result<Vec<BotTriggerRunDto>, AppError> {
        let _ = self
            .repo()
            .get_trigger(principal.org_id, space_id, trigger_id)
            .await?;
        let clamped_limit = limit
            .unwrap_or(DEFAULT_TRIGGER_RUNS_LIMIT)
            .clamp(1, MAX_TRIGGER_RUNS_LIMIT);
        self.repo()
            .list_trigger_runs(principal.org_id, space_id, trigger_id, clamped_limit)
            .await
    }

    /// Immediately executes a bot trigger, posting the rendered prompt into its bound (or
    /// auto-created) duty thread, persisting the run record, and updating trigger status/schedule.
    pub async fn run_trigger_now(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        trigger_id: Uuid,
        req: RunBotTriggerRequest,
    ) -> Result<RunBotTriggerResponse, AppError> {
        let trigger = self
            .repo()
            .get_trigger(principal.org_id, space_id, trigger_id)
            .await?;
        if let Some(ref sop) = trigger.sop_graph_json {
            validate_sop_graph_json(sop, None)?;
        }
        let bot = self
            .repo()
            .get_bot(principal.org_id, space_id, trigger.bot_id)
            .await?;
        let source = validate_trigger_source(req.source.as_deref(), "manual")?;
        let input_context = validate_optional_text(
            req.input_context,
            "input_context",
            MAX_TRIGGER_CONTEXT_CHARS,
        )?;

        // Ensure the trigger has a valid duty thread in this space.
        let thread_id = self
            .resolve_or_create_duty_thread(
                principal,
                space_id,
                &bot.name,
                bot.id,
                trigger.thread_id,
            )
            .await?;

        // Mark trigger running & create run record.
        let _ = self
            .repo()
            .update_trigger_run_state(UpdateTriggerRunStateParams {
                org_id: principal.org_id,
                space_id,
                trigger_id: trigger.id,
                thread_id: Some(thread_id),
                last_run_at: trigger.last_run_at,
                next_run_at: trigger.next_run_at,
                last_status: TRIGGER_STATUS_RUNNING,
            })
            .await?;

        let run_record = self
            .repo()
            .insert_trigger_run(InsertTriggerRunParams {
                org_id: principal.org_id,
                space_id,
                trigger_id: trigger.id,
                bot_id: bot.id,
                thread_id: Some(thread_id),
                trigger_source: source,
            })
            .await?;

        let rendered_prompt = render_trigger_prompt(
            &bot.slug,
            &trigger.name,
            &trigger.prompt_template,
            input_context.as_deref(),
        );

        let now_after = Utc::now();
        let next_run_at = compute_updated_next_run(&trigger, now_after)?;

        match self
            .post_thread_message_with_sop(
                principal,
                space_id,
                thread_id,
                PostBotThreadMessageRequest {
                    content: rendered_prompt,
                    reasoning_effort: None,
                },
                trigger.sop_graph_json.clone(),
            )
            .await
        {
            Ok(post_resp) => {
                let mut posted_messages: Vec<BotThreadMessageDto> =
                    Vec::with_capacity(1 + post_resp.dispatched_bot_replies.len() + 1);
                posted_messages.push(post_resp.user_message);
                posted_messages.extend(post_resp.dispatched_bot_replies);
                if let Some(summary_msg) = post_resp.summary_message {
                    posted_messages.push(summary_msg);
                }

                let output_msg = posted_messages
                    .iter()
                    .rev()
                    .find(|m| m.sender_type == "bot");
                let output_message_id = output_msg.map(|m| m.id);
                let summary = output_msg.map_or_else(
                    || format!("Trigger '{}' executed", trigger.name),
                    |m| truncate_summary(&m.content, 400),
                );

                let finished_run = self
                    .repo()
                    .finish_trigger_run(FinishTriggerRunParams {
                        org_id: principal.org_id,
                        space_id,
                        run_id: run_record.id,
                        status: TRIGGER_STATUS_SUCCEEDED,
                        summary: &summary,
                        output_message_id,
                        error_message: None,
                    })
                    .await?;

                let updated_trigger = self
                    .repo()
                    .update_trigger_run_state(UpdateTriggerRunStateParams {
                        org_id: principal.org_id,
                        space_id,
                        trigger_id: trigger.id,
                        thread_id: Some(thread_id),
                        last_run_at: Some(now_after),
                        next_run_at,
                        last_status: TRIGGER_STATUS_SUCCEEDED,
                    })
                    .await?;

                Ok(RunBotTriggerResponse {
                    trigger: updated_trigger,
                    run: finished_run,
                    posted_messages,
                })
            }
            Err(err) => {
                let err_text = err.to_string();
                let _ = self
                    .repo()
                    .finish_trigger_run(FinishTriggerRunParams {
                        org_id: principal.org_id,
                        space_id,
                        run_id: run_record.id,
                        status: TRIGGER_STATUS_FAILED,
                        summary: "",
                        output_message_id: None,
                        error_message: Some(&err_text),
                    })
                    .await;
                let _ = self
                    .repo()
                    .update_trigger_run_state(UpdateTriggerRunStateParams {
                        org_id: principal.org_id,
                        space_id,
                        trigger_id: trigger.id,
                        thread_id: Some(thread_id),
                        last_run_at: Some(now_after),
                        next_run_at,
                        last_status: TRIGGER_STATUS_FAILED,
                    })
                    .await;
                Err(err)
            }
        }
    }

    /// Dispatches all enabled event triggers in `space_id` matching `event_type`.
    /// Individual trigger failures are isolated and logged via `tracing::warn!`.
    pub async fn dispatch_event_triggers(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        event_type: &str,
        input_context: Option<String>,
    ) -> Result<Vec<RunBotTriggerResponse>, AppError> {
        let norm_event = validate_event_type(event_type)?;
        let triggers = self
            .repo()
            .list_enabled_event_triggers(principal.org_id, space_id, &norm_event)
            .await?;

        let mut results = Vec::with_capacity(triggers.len());
        for trigger in triggers {
            match self
                .run_trigger_now(
                    principal,
                    space_id,
                    trigger.id,
                    RunBotTriggerRequest {
                        input_context: input_context.clone(),
                        source: Some("event".to_string()),
                    },
                )
                .await
            {
                Ok(resp) => results.push(resp),
                Err(err) => {
                    tracing::warn!(
                        trigger_id = %trigger.id,
                        space_id = %space_id,
                        event_type = %norm_event,
                        error = %err,
                        "event bot trigger execution failed"
                    );
                }
            }
        }
        Ok(results)
    }

    /// Polls and executes all enabled cron triggers whose `next_run_at <= now`.
    pub async fn poll_due_cron_triggers(
        &self,
        now: DateTime<Utc>,
    ) -> Result<Vec<RunBotTriggerResponse>, AppError> {
        self.poll_due_cron_triggers_filtered(now, |_, _| async { true })
            .await
    }

    /// Polls and executes all enabled cron triggers whose `next_run_at <= now`, skipping any
    /// trigger whose `(org_id, space_id)` does not satisfy `is_space_enabled`.
    pub async fn poll_due_cron_triggers_filtered<F, Fut>(
        &self,
        now: DateTime<Utc>,
        mut is_space_enabled: F,
    ) -> Result<Vec<RunBotTriggerResponse>, AppError>
    where
        F: FnMut(fdbase_proto::OrgId, SpaceId) -> Fut,
        Fut: std::future::Future<Output = bool>,
    {
        let due = self.repo().list_due_cron_triggers(now).await?;
        let mut results = Vec::with_capacity(due.len());

        for trigger in due {
            if !is_space_enabled(trigger.org_id, trigger.space_id).await {
                tracing::debug!(
                    trigger_id = %trigger.id,
                    space_id = %trigger.space_id,
                    "skipping due cron bot trigger because core.bots is disabled in space"
                );
                continue;
            }
            let scheduler_principal = Principal {
                user_id: trigger.created_by,
                org_id: trigger.org_id,
                role: Role::Member,
                email: "cron@fdbase.local".to_string(),
                display_name: "Bot Trigger Scheduler".to_string(),
                session_id: SessionId::new(),
            };
            match self
                .run_trigger_now(
                    &scheduler_principal,
                    trigger.space_id,
                    trigger.id,
                    RunBotTriggerRequest {
                        input_context: None,
                        source: Some("cron".to_string()),
                    },
                )
                .await
            {
                Ok(resp) => results.push(resp),
                Err(err) => {
                    tracing::warn!(
                        trigger_id = %trigger.id,
                        space_id = %trigger.space_id,
                        error = %err,
                        "scheduled cron bot trigger execution failed"
                    );
                }
            }
        }
        Ok(results)
    }

    async fn resolve_or_create_duty_thread(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        bot_name: &str,
        bot_id: Uuid,
        bound_thread_id: Option<Uuid>,
    ) -> Result<Uuid, AppError> {
        if let Some(tid) = bound_thread_id
            && self
                .repo()
                .get_thread(principal.org_id, space_id, tid)
                .await
                .is_ok()
        {
            return Ok(tid);
        }

        let duty_title = format!("值班汇报 · {bot_name}");
        let existing_threads = self.repo().list_threads(principal.org_id, space_id).await?;
        if let Some(found) = existing_threads.into_iter().find(|t| t.title == duty_title) {
            return Ok(found.id);
        }

        let created = self
            .repo()
            .insert_thread(
                principal.org_id,
                space_id,
                &duty_title,
                &[bot_id],
                None,
                principal.user_id,
            )
            .await?;
        Ok(created.id)
    }
}

fn resolve_trigger_schedule_fields(
    kind: &str,
    cron_expr: Option<&str>,
    event_type: Option<&str>,
    enabled: bool,
    now: DateTime<Utc>,
) -> Result<ResolvedTriggerSchedule, AppError> {
    match kind {
        "cron" => {
            let raw = cron_expr
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest("cron_expr is required when kind is 'cron'".into())
                })?;
            let normalized = validate_cron_expr(raw)?;
            let next_run_at = if enabled {
                Some(compute_next_cron_run(&normalized, now)?)
            } else {
                None
            };
            Ok(ResolvedTriggerSchedule {
                cron_expr: Some(normalized),
                event_type: None,
                next_run_at,
            })
        }
        "event" => {
            let raw = event_type
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest("event_type is required when kind is 'event'".into())
                })?;
            let normalized = validate_event_type(raw)?;
            Ok(ResolvedTriggerSchedule {
                cron_expr: None,
                event_type: Some(normalized),
                next_run_at: None,
            })
        }
        "manual" => Ok(ResolvedTriggerSchedule {
            cron_expr: None,
            event_type: None,
            next_run_at: None,
        }),
        other => Err(AppError::BadRequest(format!(
            "unsupported trigger kind '{other}'"
        ))),
    }
}

fn compute_updated_next_run(
    trigger: &BotTriggerDto,
    now: DateTime<Utc>,
) -> Result<Option<DateTime<Utc>>, AppError> {
    if trigger.kind == "cron"
        && trigger.enabled
        && let Some(expr) = trigger.cron_expr.as_deref()
    {
        return Ok(Some(compute_next_cron_run(expr, now)?));
    }
    Ok(None)
}

fn truncate_summary(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let prefix: String = trimmed.chars().take(max_chars).collect();
    format!("{prefix}...")
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    #[test]
    fn resolve_schedule_fields_validates_cron_event_and_manual_kinds()
    -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc
            .with_ymd_and_hms(2026, 6, 15, 10, 0, 0)
            .single()
            .unwrap_or_else(Utc::now);

        // Cron enabled -> computes next_run_at
        let s1 = resolve_trigger_schedule_fields("cron", Some("*/10 * * * *"), None, true, now)?;
        assert_eq!(s1.cron_expr.as_deref(), Some("*/10 * * * *"));
        assert!(s1.event_type.is_none());
        assert!(s1.next_run_at.is_some());

        // Cron disabled -> next_run_at is None
        let s_dis =
            resolve_trigger_schedule_fields("cron", Some("*/10 * * * *"), None, false, now)?;
        assert!(s_dis.next_run_at.is_none());

        // Cron missing expression -> error
        assert!(resolve_trigger_schedule_fields("cron", None, None, true, now).is_err());

        // Event valid -> normalized event_type
        let s2 =
            resolve_trigger_schedule_fields("event", None, Some(" FILE.INGESTED "), true, now)?;
        assert!(s2.cron_expr.is_none());
        assert_eq!(s2.event_type.as_deref(), Some("file.ingested"));
        assert!(s2.next_run_at.is_none());

        // Event missing or invalid -> error
        assert!(resolve_trigger_schedule_fields("event", None, None, true, now).is_err());
        assert!(
            resolve_trigger_schedule_fields("event", None, Some("bad.event"), true, now).is_err()
        );

        // Manual -> clears cron & event
        let s3 = resolve_trigger_schedule_fields(
            "manual",
            Some("* * * * *"),
            Some("file.ingested"),
            true,
            now,
        )?;
        assert!(s3.cron_expr.is_none());
        assert!(s3.event_type.is_none());
        assert!(s3.next_run_at.is_none());

        // Invalid kind -> error
        assert!(resolve_trigger_schedule_fields("invalid", None, None, true, now).is_err());

        Ok(())
    }

    #[test]
    fn truncate_summary_respects_char_bound() {
        assert_eq!(truncate_summary("  hello  ", 10), "hello");
        assert_eq!(truncate_summary("abcdef", 4), "abcd...");
    }
}
