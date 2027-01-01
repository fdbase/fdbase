//! Real PostgreSQL 17 HTTP E2E suite for Core Plugin `core.bots` (`fdbase-mod-bots`):
//! 1. Disabled `core.bots` rejects `/api/v1/spaces/{id}/bots` cleanly.
//! 2. Enable `core.bots`, create 2 Named Bots (`architect`, `reviewer`), configure
//!    `bot_plugin_bindings` (`core.workspace` read + `core.tables` write with `hitl_required: true`),
//!    and verify `GET /bots/{id}/bindings` and RBAC evaluation.
//! 3. Create a persistent thread, post `@all 请给出评审意见`, verify `201 Created` returns
//!    user message + 2 concurrent bot replies + 1 automatic summary message + incremented `rev`,
//!    and verify `GET /messages?since_rev=<prev>` returns only delta messages.
//! 4. Create & transition a `team` task (`pending -> in_progress -> completed`), verify invalid
//!    state transition is rejected with `400 Bad Request`, and verify `team_delegate_task` MCP
//!    tool enforces Bot x Plugin RBAC and annotates `hitl_required`.

mod common;

use axum::http::{Method, StatusCode};
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};
use fdbase_ext::{ToolAccessLevel, ToolScopeCeiling};
use fdbase_proto::dto::bots::{
    BotPluginAccessDecision, BotPluginBindingDto, BotPluginBindingInput, BotSummary,
    BotTeamTaskDto, BotThreadMessageDto, BotThreadSummary, BotTriggerDto, BotTriggerRunDto,
    CreateBotRequest, CreateBotTeamTaskRequest, CreateBotThreadRequest, CreateBotTriggerRequest,
    EvaluateBotPluginAccessRequest, PostBotThreadMessageRequest, PostBotThreadMessageResponse,
    RunBotTriggerRequest, RunBotTriggerResponse, SetBotPluginBindingsRequest,
    UpdateBotTeamTaskRequest, UpdateBotTriggerRequest,
};
use fdbase_proto::dto::plugins::{CORE_PLUGIN_BOTS, PluginSummary, UpdatePluginStateRequest};
use fdbase_proto::{AppError, Principal, Role, SessionId};
use serde_json::{Value, json};

#[tokio::test]
async fn e2e_v0_8_bots_full_http_lifecycle_and_rbac() -> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "e2e-v08-bots").await?;
    let bots_base = format!("/api/v1/spaces/{}/bots", owner.space_id);

    // 1. Disable `core.bots` for this space and verify `/api/v1/spaces/{id}/bots` is rejected.
    let disabled_plugin: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&owner.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_BOTS.to_string(),
            space_id: Some(owner.space_id),
            enabled: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(!disabled_plugin.enabled);

    let (disabled_status, disabled_body) =
        send_status::<()>(&app, Method::GET, &bots_base, Some(&owner.token), None).await?;
    assert_eq!(
        disabled_status,
        StatusCode::NOT_FOUND,
        "disabled core.bots must reject GET {bots_base} with 404, got {disabled_status}: {}",
        String::from_utf8_lossy(&disabled_body)
    );

    // 2. Enable `core.bots`, create 2 Named Bots (`architect`, `reviewer`), configure bindings,
    //    and verify `GET /bots/{id}/bindings`.
    let enabled_plugin: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&owner.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_BOTS.to_string(),
            space_id: Some(owner.space_id),
            enabled: Some(true),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(enabled_plugin.enabled);

    let architect: BotSummary = send_json(
        &app,
        Method::POST,
        &bots_base,
        Some(&owner.token),
        Some(&CreateBotRequest {
            slug: "architect".to_string(),
            name: "System Architect".to_string(),
            description: Some("Reviews system architecture and RFCs".to_string()),
            avatar_emoji: Some("🏛️".to_string()),
            system_prompt: Some("You are a pragmatic distributed systems architect.".to_string()),
            harness_engine: Some("react".to_string()),
            local_harness_binding: None,
            model: Some("gpt-4o-mini".to_string()),
            enabled: Some(true),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(architect.slug, "architect");

    let reviewer: BotSummary = send_json(
        &app,
        Method::POST,
        &bots_base,
        Some(&owner.token),
        Some(&CreateBotRequest {
            slug: "reviewer".to_string(),
            name: "Code Reviewer".to_string(),
            description: Some("Audits code quality, tests, and invariants".to_string()),
            avatar_emoji: Some("🔍".to_string()),
            system_prompt: Some("You are a strict Rust code reviewer.".to_string()),
            harness_engine: Some("react".to_string()),
            local_harness_binding: None,
            model: Some("gpt-4o-mini".to_string()),
            enabled: Some(true),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(reviewer.slug, "reviewer");

    let bindings_url = format!("{bots_base}/{}/bindings", architect.id);
    let set_bindings: Vec<BotPluginBindingDto> = send_json(
        &app,
        Method::PUT,
        &bindings_url,
        Some(&owner.token),
        Some(&SetBotPluginBindingsRequest {
            bindings: vec![
                BotPluginBindingInput {
                    plugin_id: "core.workspace".to_string(),
                    plugin_driver: "core".to_string(),
                    allowed_capabilities: vec!["read".to_string()],
                    required_role: Some("member".to_string()),
                    hitl_required: Some(false),
                    enabled: Some(true),
                },
                BotPluginBindingInput {
                    plugin_id: "core.tables".to_string(),
                    plugin_driver: "core".to_string(),
                    allowed_capabilities: vec!["write".to_string()],
                    required_role: Some("admin".to_string()),
                    hitl_required: Some(true),
                    enabled: Some(true),
                },
            ],
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(set_bindings.len(), 2);

    let fetched_bindings: Vec<BotPluginBindingDto> = send_json::<(), _>(
        &app,
        Method::GET,
        &bindings_url,
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(fetched_bindings.len(), 2);
    let kb_binding = fetched_bindings
        .iter()
        .find(|b| b.plugin_id == "core.workspace")
        .ok_or("missing core.workspace binding")?;
    assert_eq!(kb_binding.allowed_capabilities, vec!["read"]);
    assert!(!kb_binding.hitl_required);
    let proj_binding = fetched_bindings
        .iter()
        .find(|b| b.plugin_id == "core.tables")
        .ok_or("missing core.tables binding")?;
    assert_eq!(proj_binding.allowed_capabilities, vec!["write"]);
    assert!(proj_binding.hitl_required);

    let eval_allowed: BotPluginAccessDecision = send_json(
        &app,
        Method::POST,
        &format!("{bindings_url}/evaluate"),
        Some(&owner.token),
        Some(&EvaluateBotPluginAccessRequest {
            plugin_id: "core.tables".to_string(),
            capability: "write".to_string(),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(eval_allowed.allowed);
    assert!(eval_allowed.hitl_required);

    // 3. Create a persistent thread, post `@all 请给出评审意见`, verify concurrent bot replies +
    //    automatic summary + incremented `rev`, and verify `?since_rev=` delta sync.
    let threads_url = format!("{bots_base}/threads");
    let thread: BotThreadSummary = send_json(
        &app,
        Method::POST,
        &threads_url,
        Some(&owner.token),
        Some(&CreateBotThreadRequest {
            title: "ADR-0001 Wave 5 Architecture Review".to_string(),
            participant_bot_ids: vec![architect.id, reviewer.id],
            summarizer_bot_id: Some(reviewer.id),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let initial_rev = thread.rev;

    let messages_url = format!("{threads_url}/{}/messages", thread.id);
    let post_resp: PostBotThreadMessageResponse = send_json(
        &app,
        Method::POST,
        &messages_url,
        Some(&owner.token),
        Some(&PostBotThreadMessageRequest {
            content: "@all 请给出评审意见".to_string(),
            reasoning_effort: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(post_resp.user_message.sender_type, "user");
    assert_eq!(post_resp.dispatched_bot_replies.len(), 2);
    let summary_msg = post_resp
        .summary_message
        .as_ref()
        .ok_or("expected automatic summary message when 2+ bots reply")?;
    assert!(summary_msg.is_summary);
    assert_eq!(summary_msg.sender_bot_id, Some(reviewer.id));
    assert_eq!(post_resp.rev, initial_rev + 4);

    let prev_rev = post_resp.rev;
    let followup_resp: PostBotThreadMessageResponse = send_json(
        &app,
        Method::POST,
        &messages_url,
        Some(&owner.token),
        Some(&PostBotThreadMessageRequest {
            content: "@architect 请补充接口兼容性风险".to_string(),
            reasoning_effort: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(followup_resp.dispatched_bot_replies.len(), 1);
    assert!(followup_resp.summary_message.is_none());
    assert_eq!(followup_resp.rev, prev_rev + 2);

    let delta_messages: Vec<BotThreadMessageDto> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("{messages_url}?since_rev={prev_rev}"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(delta_messages.len(), 2);
    assert!(delta_messages.iter().all(|m| m.rev > prev_rev));
    assert_eq!(delta_messages[0].id, followup_resp.user_message.id);
    assert_eq!(
        delta_messages[1].id,
        followup_resp.dispatched_bot_replies[0].id
    );

    // 4. Create & transition a `team` task (`pending -> in_progress -> completed`) and verify
    //    invalid state transition (`completed -> in_progress`) is rejected with `400`.
    let tasks_url = format!("{bots_base}/team-tasks");
    let task: BotTeamTaskDto = send_json(
        &app,
        Method::POST,
        &tasks_url,
        Some(&owner.token),
        Some(&CreateBotTeamTaskRequest {
            thread_id: Some(thread.id),
            from_bot_id: Some(architect.id),
            to_bot_id: reviewer.id,
            title: "Verify PG17 E2E invariants".to_string(),
            payload: Some(json!({ "scope": "core.bots" })),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(task.status, "pending");

    let task_url = format!("{tasks_url}/{}", task.id);
    let in_progress: BotTeamTaskDto = send_json(
        &app,
        Method::PATCH,
        &task_url,
        Some(&owner.token),
        Some(&UpdateBotTeamTaskRequest {
            status: Some("in_progress".to_string()),
            result_text: None,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(in_progress.status, "in_progress");

    let completed: BotTeamTaskDto = send_json(
        &app,
        Method::PATCH,
        &task_url,
        Some(&owner.token),
        Some(&UpdateBotTeamTaskRequest {
            status: Some("completed".to_string()),
            result_text: Some("All invariants verified.".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(completed.status, "completed");
    assert_eq!(
        completed.result_text.as_deref(),
        Some("All invariants verified.")
    );

    let (invalid_status, invalid_body) = send_status(
        &app,
        Method::PATCH,
        &task_url,
        Some(&owner.token),
        Some(&UpdateBotTeamTaskRequest {
            status: Some("in_progress".to_string()),
            result_text: None,
        }),
    )
    .await?;
    assert_eq!(
        invalid_status,
        StatusCode::BAD_REQUEST,
        "invalid transition completed -> in_progress must return 400, got {invalid_status}: {}",
        String::from_utf8_lossy(&invalid_body)
    );

    // 5. Verify `team_delegate_task` MCP tool enforces Bot x Plugin RBAC and annotates HITL.
    let services = state.require_services()?;
    let owner_principal = Principal {
        user_id: owner.user_id,
        org_id: owner.org_id,
        role: Role::Owner,
        email: owner.email.clone(),
        display_name: "Owner".to_string(),
        session_id: SessionId::new(),
    };
    let ceiling = ToolScopeCeiling::new(true, ToolAccessLevel::Allow, ToolAccessLevel::Allow);

    // Authorized delegation with HITL binding succeeds and annotates `hitl_required: true`.
    let allowed_out = services
        .tools
        .execute_with_ceiling(
            "team_delegate_task",
            &owner_principal,
            owner.space_id,
            json!({
                "to_bot_id": architect.id,
                "from_bot_id": reviewer.id,
                "thread_id": thread.id,
                "title": "Update project milestone",
                "required_plugin": "core.tables",
                "required_capability": "write"
            }),
            ceiling,
            true,
        )
        .await?;
    assert!(allowed_out.ok);
    assert_eq!(
        allowed_out
            .result_json
            .get("hitl_required")
            .and_then(Value::as_bool),
        Some(true)
    );
    assert!(allowed_out.summary.contains("HITL"));

    // Unauthorized capability (`delete` on `core.tables`) is rejected with Forbidden.
    let denied_res = services
        .tools
        .execute_with_ceiling(
            "team_delegate_task",
            &owner_principal,
            owner.space_id,
            json!({
                "to_bot_id": architect.id,
                "title": "Delete project",
                "payload": {
                    "required_plugin": "core.tables",
                    "required_capability": "delete"
                }
            }),
            ceiling,
            true,
        )
        .await;
    assert!(
        matches!(denied_res, Err(AppError::Forbidden(_))),
        "unauthorized delegation must return AppError::Forbidden, got {denied_res:?}"
    );

    // 6. Autonomous Duty Triggers: CRUD, invalid input rejection, Run-Now auto-thread, & runs.
    let create_trigger_url = format!("{bots_base}/{}/triggers", architect.id);
    let triggers_url = format!("{bots_base}/triggers");

    // Reject invalid cron expression and invalid event_type with 400 Bad Request.
    let (bad_cron_status, _) = send_status(
        &app,
        Method::POST,
        &create_trigger_url,
        Some(&owner.token),
        Some(&CreateBotTriggerRequest {
            name: "Bad Cron".to_string(),
            kind: "cron".to_string(),
            cron_expr: Some("99 * * * *".to_string()),
            time_zone: None,
            event_type: None,
            thread_id: None,
            prompt_template: "Check status".to_string(),
            sop_graph_json: None,
            enabled: Some(true),
            require_hitl: Some(true),
            quiet_pass_enabled: None,
            progress_note: None,
        }),
    )
    .await?;
    assert_eq!(bad_cron_status, StatusCode::BAD_REQUEST);

    let (bad_event_status, _) = send_status(
        &app,
        Method::POST,
        &create_trigger_url,
        Some(&owner.token),
        Some(&CreateBotTriggerRequest {
            name: "Bad Event".to_string(),
            kind: "event".to_string(),
            cron_expr: None,
            time_zone: None,
            event_type: Some("bogus.event".to_string()),
            thread_id: None,
            prompt_template: "Check event".to_string(),
            sop_graph_json: None,
            enabled: Some(true),
            require_hitl: Some(true),
            quiet_pass_enabled: None,
            progress_note: None,
        }),
    )
    .await?;
    assert_eq!(bad_event_status, StatusCode::BAD_REQUEST);

    // Create valid cron trigger (without thread_id -> run_trigger_now auto-creates duty thread).
    let cron_trigger: BotTriggerDto = send_json(
        &app,
        Method::POST,
        &create_trigger_url,
        Some(&owner.token),
        Some(&CreateBotTriggerRequest {
            name: "Morning Duty Digest".to_string(),
            kind: "cron".to_string(),
            cron_expr: Some("*/15 * * * *".to_string()),
            time_zone: None,
            event_type: None,
            thread_id: None,
            prompt_template: "Summarize overnight changes: {{input_context}}".to_string(),
            sop_graph_json: None,
            enabled: Some(true),
            require_hitl: Some(false),
            quiet_pass_enabled: None,
            progress_note: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(cron_trigger.kind, "cron");
    assert_eq!(cron_trigger.last_status, "idle");
    assert!(cron_trigger.next_run_at.is_some());

    // List triggers filtered by bot_id.
    let listed_triggers: Vec<BotTriggerDto> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("{triggers_url}?bot_id={}", architect.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(listed_triggers.len(), 1);
    assert_eq!(listed_triggers[0].id, cron_trigger.id);

    // Update trigger name & cron_expr.
    let trigger_item_url = format!("{triggers_url}/{}", cron_trigger.id);
    let updated_trigger: BotTriggerDto = send_json(
        &app,
        Method::PATCH,
        &trigger_item_url,
        Some(&owner.token),
        Some(&UpdateBotTriggerRequest {
            name: Some("Hourly Duty Digest".to_string()),
            cron_expr: Some("0 * * * *".to_string()),
            ..UpdateBotTriggerRequest::default()
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(updated_trigger.name, "Hourly Duty Digest");
    assert_eq!(updated_trigger.cron_expr.as_deref(), Some("0 * * * *"));

    // Run trigger immediately -> auto-creates duty thread, posts messages, records succeeded run.
    let run_resp: RunBotTriggerResponse = send_json(
        &app,
        Method::POST,
        &format!("{trigger_item_url}/run"),
        Some(&owner.token),
        Some(&RunBotTriggerRequest {
            input_context: Some("3 PRs merged".to_string()),
            source: Some("manual".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(run_resp.trigger.last_status, "succeeded");
    assert!(run_resp.trigger.thread_id.is_some());
    assert!(run_resp.trigger.last_run_at.is_some());
    assert_eq!(run_resp.run.status, "succeeded");
    assert_eq!(run_resp.run.trigger_source, "manual");
    assert!(run_resp.run.output_message_id.is_some());
    assert!(run_resp.posted_messages.len() >= 2);

    // List runs history.
    let runs: Vec<BotTriggerRunDto> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("{trigger_item_url}/runs?limit=10"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].id, run_resp.run.id);

    // Delete trigger -> 204 No Content.
    let (del_status, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &trigger_item_url,
        Some(&owner.token),
        None,
    )
    .await?;
    assert_eq!(del_status, StatusCode::NO_CONTENT);

    state.shutdown.cancel();
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn e2e_v0_8_bot_trigger_scheduler_and_async_event_dispatch()
-> Result<(), Box<dyn std::error::Error>> {
    use std::sync::Arc;
    use std::time::Duration;

    use chrono::Utc;
    use fdbase_server::{
        BotTriggerSchedulerConfig, fire_bot_event_triggers_async, run_single_bot_trigger_tick,
        spawn_bot_trigger_scheduler,
    };
    use tokio_util::sync::CancellationToken;

    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "e2e-v08-sched").await?;
    let bots_base = format!("/api/v1/spaces/{}/bots", owner.space_id);
    let services = state.require_services()?;

    let owner_principal = Principal {
        user_id: owner.user_id,
        org_id: owner.org_id,
        role: Role::Owner,
        email: owner.email.clone(),
        display_name: "Scheduler Owner".to_string(),
        session_id: SessionId::new(),
    };

    // Ensure `core.bots` is enabled in this space and create a duty bot.
    let _enabled: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&owner.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_BOTS.to_string(),
            space_id: Some(owner.space_id),
            enabled: Some(true),
        }),
        StatusCode::OK,
    )
    .await?;

    let duty_bot: BotSummary = send_json(
        &app,
        Method::POST,
        &bots_base,
        Some(&owner.token),
        Some(&CreateBotRequest {
            slug: "dutybot".to_string(),
            name: "Duty Bot".to_string(),
            description: Some("24/7 autonomous duty bot".to_string()),
            avatar_emoji: None,
            system_prompt: Some("Report concise operational status.".to_string()),
            harness_engine: Some("react".to_string()),
            local_harness_binding: None,
            model: None,
            enabled: Some(true),
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 1. Tick with no due triggers returns 0.
    assert_eq!(run_single_bot_trigger_tick(services, Utc::now()).await, 0);

    // 2. Create a Cron trigger, rewind `next_run_at` to the past, and verify tick executes it,
    //    writes `bot_trigger_runs` + thread messages, and advances `next_run_at` into the future.
    let create_trigger_url = format!("{bots_base}/{}/triggers", duty_bot.id);
    let cron_trigger: BotTriggerDto = send_json(
        &app,
        Method::POST,
        &create_trigger_url,
        Some(&owner.token),
        Some(&CreateBotTriggerRequest {
            name: "Every 5m Health Check".to_string(),
            kind: "cron".to_string(),
            cron_expr: Some("*/5 * * * *".to_string()),
            time_zone: None,
            event_type: None,
            thread_id: None,
            prompt_template: "Run scheduled health summary".to_string(),
            sop_graph_json: None,
            enabled: Some(true),
            require_hitl: Some(false),
            quiet_pass_enabled: None,
            progress_note: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Future next_run_at -> tick returns 0.
    assert_eq!(run_single_bot_trigger_tick(services, Utc::now()).await, 0);

    // Rewind next_run_at into the past -> tick executes 1 trigger.
    sqlx::query("UPDATE bot_triggers SET next_run_at = NOW() - INTERVAL '2 minutes' WHERE id = $1")
        .bind(cron_trigger.id)
        .execute(db.pool())
        .await?;

    let tick_now = Utc::now();
    let executed = run_single_bot_trigger_tick(services, tick_now).await;
    assert_eq!(executed, 1);

    // Subsequent immediate tick is idempotent and returns 0.
    assert_eq!(run_single_bot_trigger_tick(services, Utc::now()).await, 0);

    let triggers_after: Vec<BotTriggerDto> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("{bots_base}/triggers?bot_id={}", duty_bot.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let updated_cron = triggers_after
        .iter()
        .find(|t| t.id == cron_trigger.id)
        .ok_or("missing updated cron trigger")?;
    assert_eq!(updated_cron.last_status, "succeeded");
    assert!(
        updated_cron
            .next_run_at
            .is_some_and(|next_at| next_at > tick_now),
        "next_run_at must advance into the future"
    );
    let duty_thread_id = updated_cron
        .thread_id
        .ok_or("cron tick must auto-create and bind duty thread")?;

    let cron_runs: Vec<BotTriggerRunDto> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("{bots_base}/triggers/{}/runs", cron_trigger.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(cron_runs.len(), 1);
    assert_eq!(cron_runs[0].status, "succeeded");
    assert_eq!(cron_runs[0].trigger_source, "cron");

    let thread_msgs: Vec<BotThreadMessageDto> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("{bots_base}/threads/{duty_thread_id}/messages"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        thread_msgs.len() >= 2,
        "cron execution must post prompt and bot reply messages"
    );

    // 3. Create event triggers (`file.ingested` and `table.row_created`) and verify
    //    `fire_bot_event_triggers_async` persists succeeded run records.
    let file_trigger: BotTriggerDto = send_json(
        &app,
        Method::POST,
        &create_trigger_url,
        Some(&owner.token),
        Some(&CreateBotTriggerRequest {
            name: "On File Ingested".to_string(),
            kind: "event".to_string(),
            cron_expr: None,
            time_zone: None,
            event_type: Some("file.ingested".to_string()),
            thread_id: Some(duty_thread_id),
            prompt_template: "Review newly ingested file: {{input_context}}".to_string(),
            sop_graph_json: None,
            enabled: Some(true),
            require_hitl: Some(false),
            quiet_pass_enabled: None,
            progress_note: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let row_trigger: BotTriggerDto = send_json(
        &app,
        Method::POST,
        &create_trigger_url,
        Some(&owner.token),
        Some(&CreateBotTriggerRequest {
            name: "On Table Row Created".to_string(),
            kind: "event".to_string(),
            cron_expr: None,
            time_zone: None,
            event_type: Some("table.row_created".to_string()),
            thread_id: Some(duty_thread_id),
            prompt_template: "Inspect new table row: {{input_context}}".to_string(),
            sop_graph_json: None,
            enabled: Some(true),
            require_hitl: Some(false),
            quiet_pass_enabled: None,
            progress_note: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    fire_bot_event_triggers_async(
        Arc::clone(services),
        owner_principal.clone(),
        owner.space_id,
        "file.ingested",
        "Uploaded quarterly-report.pdf".to_string(),
    )
    .await?;
    fire_bot_event_triggers_async(
        Arc::clone(services),
        owner_principal.clone(),
        owner.space_id,
        "table.row_created",
        "Table 'Leads' row created".to_string(),
    )
    .await?;

    let file_runs: Vec<BotTriggerRunDto> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("{bots_base}/triggers/{}/runs", file_trigger.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(file_runs.len(), 1);
    assert_eq!(file_runs[0].status, "succeeded");
    assert_eq!(file_runs[0].trigger_source, "event");

    let row_runs: Vec<BotTriggerRunDto> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("{bots_base}/triggers/{}/runs", row_trigger.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(row_runs.len(), 1);
    assert_eq!(row_runs[0].status, "succeeded");
    assert_eq!(row_runs[0].trigger_source, "event");

    // 4. Disable `core.bots` for this space -> both Cron polling and async event dispatch skip.
    let _disabled: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&owner.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_BOTS.to_string(),
            space_id: Some(owner.space_id),
            enabled: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;

    sqlx::query("UPDATE bot_triggers SET next_run_at = NOW() - INTERVAL '2 minutes' WHERE id = $1")
        .bind(cron_trigger.id)
        .execute(db.pool())
        .await?;

    assert_eq!(
        run_single_bot_trigger_tick(services, Utc::now()).await,
        0,
        "cron tick must skip spaces where core.bots is disabled"
    );

    fire_bot_event_triggers_async(
        Arc::clone(services),
        owner_principal,
        owner.space_id,
        "file.ingested",
        "Ignored while disabled".to_string(),
    )
    .await?;

    let cron_run_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM bot_trigger_runs WHERE trigger_id = $1")
            .bind(cron_trigger.id)
            .fetch_one(db.pool())
            .await?;
    assert_eq!(cron_run_count, 1);

    let file_run_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM bot_trigger_runs WHERE trigger_id = $1")
            .bind(file_trigger.id)
            .fetch_one(db.pool())
            .await?;
    assert_eq!(file_run_count, 1);

    // 5. Verify background scheduler task exits promptly on CancellationToken cancellation.
    let sched_cancel = CancellationToken::new();
    let sched_handle = spawn_bot_trigger_scheduler(
        Arc::clone(services),
        BotTriggerSchedulerConfig::default(),
        sched_cancel.clone(),
    );
    sched_cancel.cancel();
    tokio::time::timeout(Duration::from_secs(1), sched_handle).await??;

    state.shutdown.cancel();
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}
