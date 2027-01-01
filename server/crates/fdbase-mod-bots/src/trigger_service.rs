//! Service methods for `core.bots` autonomous duty triggers (CRUD, Run-Now, Event Dispatch,
//! and Cron Polling) with IANA timezone/DST scheduling, quiet `(pass)` handling, side-effect-aware
//! tiered retries, `setup_wait`, and nonce-fenced `progress_note` injection.

use chrono::{DateTime, Utc};
use fdbase_proto::dto::approvals::TrustCeiling;
use fdbase_proto::dto::bots::{
    BotThreadMessageDto, BotTriggerDto, BotTriggerRunDto, CreateBotTriggerRequest,
    PostBotThreadMessageRequest, RunBotTriggerRequest, RunBotTriggerResponse,
    UpdateBotTriggerRequest,
};
use fdbase_proto::{AppError, Principal, Role, SessionId, SpaceId};
use uuid::Uuid;

use crate::domain::{
    MAX_NAME_CHARS, MAX_TRIGGER_CONTEXT_CHARS, MAX_TRIGGER_PROMPT_CHARS, TRIGGER_STATUS_FAILED,
    TRIGGER_STATUS_RUNNING, TRIGGER_STATUS_SUCCEEDED, render_trigger_prompt, validate_cron_expr,
    validate_event_type, validate_non_empty_text, validate_optional_text, validate_trigger_kind,
    validate_trigger_source,
};
use crate::service::BotsService;
use crate::trigger_domain::validate_sop_graph_json;
use crate::trigger_reliability::{
    TRIGGER_STATUS_PASSED, TRIGGER_STATUS_SETUP_WAIT, TriggerFailureRecovery,
    compute_next_cron_run_in_tz, detect_acted_from_messages, is_quiet_pass_reply,
    plan_trigger_failure_recovery, validate_progress_note, validate_time_zone,
    wrap_progress_note_with_nonce,
};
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
        let time_zone = validate_time_zone(req.time_zone.as_deref())?;
        let quiet_pass_enabled = req.quiet_pass_enabled.unwrap_or(true);
        let progress_note = match req.progress_note.as_deref() {
            Some(note) => validate_progress_note(note)?,
            None => String::new(),
        };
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
            &time_zone,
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
                time_zone,
                quiet_pass_enabled,
                progress_note,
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
        let time_zone = match req.time_zone.as_deref() {
            Some(tz) => validate_time_zone(Some(tz))?,
            None => validate_time_zone(Some(&existing.time_zone))?,
        };
        let quiet_pass_enabled = req
            .quiet_pass_enabled
            .unwrap_or(existing.quiet_pass_enabled);
        let progress_note = match req.progress_note.as_deref() {
            Some(note) => validate_progress_note(note)?,
            None => existing.progress_note,
        };
        let enabled = req.enabled.unwrap_or(existing.enabled);
        let require_hitl = req.require_hitl.unwrap_or(existing.require_hitl);

        let raw_cron = req.cron_expr.or(existing.cron_expr);
        let raw_event = req.event_type.or(existing.event_type);

        let schedule = resolve_trigger_schedule_fields(
            &existing.kind,
            raw_cron.as_deref(),
            raw_event.as_deref(),
            &time_zone,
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
                time_zone,
                quiet_pass_enabled,
                progress_note,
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

    /// Immediately executes a bot trigger, posting the rendered prompt (with nonce-fenced
    /// user-side `progress_note` if present) into its bound duty thread, persisting the run
    /// record, and applying quiet `(pass)` or `acted`-aware retry/setup_wait recovery.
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

        let thread_id = self
            .resolve_or_create_duty_thread(
                principal,
                space_id,
                &bot.name,
                bot.id,
                trigger.thread_id,
            )
            .await?;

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
                setup_wait_reason: trigger.setup_wait_reason.as_deref(),
                retry_attempt: trigger.retry_attempt,
                retry_not_before: trigger.retry_not_before,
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

        let mut rendered_prompt = render_trigger_prompt(
            &bot.slug,
            &trigger.name,
            &trigger.prompt_template,
            input_context.as_deref(),
        );
        if !trigger.progress_note.trim().is_empty() {
            let nonce = run_record.id.simple().to_string();
            let fenced_note = wrap_progress_note_with_nonce(&trigger.progress_note, &nonce);
            rendered_prompt = format!("{fenced_note}\n\n{rendered_prompt}");
        }

        let now_after = Utc::now();
        let next_run_at = compute_updated_next_run(&trigger, now_after)?;

        let source_ceiling = TrustCeiling::from_trigger_source(&run_record.trigger_source);
        let effective_trigger_ceiling = if trigger.require_hitl {
            source_ceiling.min_ceiling(TrustCeiling::Ask)
        } else {
            source_ceiling
        };

        match self
            .post_thread_message_with_sop_and_ceiling(
                principal,
                space_id,
                thread_id,
                PostBotThreadMessageRequest {
                    content: rendered_prompt,
                    reasoning_effort: None,
                    model: None,
                    attachments: Vec::new(),
                },
                trigger.sop_graph_json.clone(),
                Some(effective_trigger_ceiling),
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

                let acted = detect_acted_from_messages(&posted_messages);
                let output_msg = posted_messages
                    .iter()
                    .rev()
                    .find(|m| m.sender_type == "bot");
                let output_message_id = output_msg.map(|m| m.id);
                let is_pass = trigger.quiet_pass_enabled
                    && output_msg.is_some_and(|m| is_quiet_pass_reply(&m.content));

                let (run_status, summary) = if is_pass {
                    (
                        TRIGGER_STATUS_PASSED,
                        format!("值班巡检 · {}（无异常静默跳过）", trigger.name),
                    )
                } else {
                    let s = output_msg.map_or_else(
                        || format!("Trigger '{}' executed", trigger.name),
                        |m| truncate_summary(&m.content, 400),
                    );
                    (TRIGGER_STATUS_SUCCEEDED, s)
                };

                let finished_run = self
                    .repo()
                    .finish_trigger_run(FinishTriggerRunParams {
                        org_id: principal.org_id,
                        space_id,
                        run_id: run_record.id,
                        status: run_status,
                        summary: &summary,
                        output_message_id,
                        error_message: None,
                        acted,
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
                        last_status: run_status,
                        setup_wait_reason: None,
                        retry_attempt: 0,
                        retry_not_before: None,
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
                let acted = false;
                let recovery = plan_trigger_failure_recovery(
                    acted,
                    trigger.retry_attempt,
                    &err_text,
                    now_after,
                );
                let (run_status, trigger_status, wait_reason, next_attempt, retry_at, next_sched) =
                    match recovery {
                        TriggerFailureRecovery::SetupWait {
                            reason,
                            next_probe_at,
                        } => (
                            TRIGGER_STATUS_SETUP_WAIT,
                            TRIGGER_STATUS_SETUP_WAIT,
                            Some(reason),
                            0,
                            None,
                            Some(next_probe_at),
                        ),
                        TriggerFailureRecovery::AutoRetry {
                            next_attempt,
                            retry_not_before,
                        } => (
                            TRIGGER_STATUS_FAILED,
                            TRIGGER_STATUS_FAILED,
                            None,
                            next_attempt,
                            Some(retry_not_before),
                            next_run_at,
                        ),
                        TriggerFailureRecovery::ManualRetryRequired => (
                            TRIGGER_STATUS_FAILED,
                            TRIGGER_STATUS_FAILED,
                            None,
                            trigger.retry_attempt,
                            None,
                            next_run_at,
                        ),
                    };

                let _ = self
                    .repo()
                    .finish_trigger_run(FinishTriggerRunParams {
                        org_id: principal.org_id,
                        space_id,
                        run_id: run_record.id,
                        status: run_status,
                        summary: "",
                        output_message_id: None,
                        error_message: Some(&err_text),
                        acted,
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
                        next_run_at: next_sched,
                        last_status: trigger_status,
                        setup_wait_reason: wait_reason.as_deref(),
                        retry_attempt: next_attempt,
                        retry_not_before: retry_at,
                    })
                    .await;
                Err(err)
            }
        }
    }

    /// Dispatches all enabled event triggers in `space_id` matching `event_type`.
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

    /// Polls and executes all enabled due cron or auto-retry triggers at `now`.
    pub async fn poll_due_cron_triggers(
        &self,
        now: DateTime<Utc>,
    ) -> Result<Vec<RunBotTriggerResponse>, AppError> {
        self.poll_due_cron_triggers_filtered(now, |_, _| async { true })
            .await
    }

    /// Polls and executes all enabled due cron or auto-retry triggers whose `(org_id, space_id)`
    /// satisfies `is_space_enabled`.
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
    time_zone: &str,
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
                Some(compute_next_cron_run_in_tz(&normalized, time_zone, now)?)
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
        let tz = validate_time_zone(Some(&trigger.time_zone))?;
        return Ok(Some(compute_next_cron_run_in_tz(expr, &tz, now)?));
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

        let s1 = resolve_trigger_schedule_fields(
            "cron",
            Some("*/10 * * * *"),
            None,
            "Asia/Shanghai",
            true,
            now,
        )?;
        assert_eq!(s1.cron_expr.as_deref(), Some("*/10 * * * *"));
        assert!(s1.event_type.is_none());
        assert!(s1.next_run_at.is_some());

        let s_dis =
            resolve_trigger_schedule_fields("cron", Some("*/10 * * * *"), None, "UTC", false, now)?;
        assert!(s_dis.next_run_at.is_none());

        assert!(resolve_trigger_schedule_fields("cron", None, None, "UTC", true, now).is_err());

        let s2 = resolve_trigger_schedule_fields(
            "event",
            None,
            Some(" FILE.INGESTED "),
            "UTC",
            true,
            now,
        )?;
        assert!(s2.cron_expr.is_none());
        assert_eq!(s2.event_type.as_deref(), Some("file.ingested"));
        assert!(s2.next_run_at.is_none());

        assert!(resolve_trigger_schedule_fields("event", None, None, "UTC", true, now).is_err());
        assert!(
            resolve_trigger_schedule_fields("event", None, Some("bad.event"), "UTC", true, now)
                .is_err()
        );

        let s3 = resolve_trigger_schedule_fields(
            "manual",
            Some("* * * * *"),
            Some("file.ingested"),
            "UTC",
            true,
            now,
        )?;
        assert!(s3.cron_expr.is_none());
        assert!(s3.event_type.is_none());
        assert!(s3.next_run_at.is_none());

        assert!(resolve_trigger_schedule_fields("invalid", None, None, "UTC", true, now).is_err());
        Ok(())
    }

    #[test]
    fn truncate_summary_respects_char_bound() {
        assert_eq!(truncate_summary("  hello  ", 10), "hello");
        assert_eq!(truncate_summary("abcdef", 4), "abcd...");
    }
}
