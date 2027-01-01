//! End-to-end PG17 & HTTP regression tests for `core.chat` Slice 4:
//! 1. `/plan` PG17 persistence across turns (`PlanReadOnlyToolBridge::new_persistent`), concurrent
//!    `save_plan_version` row-lock serialization, topological task spawning on approval, and
//!    clean reopen on rejection (`plan.propose_start_work`).
//! 2. Cross-space conversation existence-oracle elimination (404 for outsiders, 403 for Viewers
//!    attempting Editor mutations) and 256 KiB message content ceiling (400).
//! 3. Multiple compaction records preserved per message without overwriting earlier records.
//! 4. PG17 `0046_chat_indexes.sql` index presence and DDL idempotency.

mod common;

use std::sync::Arc;

use axum::http::{Method, StatusCode};
use chrono::Utc;
use fdbase_mod_chat::service::plan_work_repo::PlanWorkRepo;
use fdbase_mod_chat::service::{PLAN_TOOL_SAVE_PLAN, PlanReadOnlyToolBridge};
use fdbase_mod_chat::{
    APPROVAL_ACTION_PLAN_PROPOSE_START_WORK, ChatToolBridge, CompactionRecord,
    MAX_MESSAGE_CONTENT_BYTES, attach_compaction_records_metadata,
};
use fdbase_proto::dto::approvals::{ApprovalSummary, DecideApprovalRequest};
use fdbase_proto::dto::auth::{AuthResponse, CreateMemberRequest, LoginRequest};
use fdbase_proto::dto::bots::BotSummary;
use fdbase_proto::dto::chat::{ConversationSummary, CreateConversationRequest};
use fdbase_proto::dto::ext::ToolInvocation;
use fdbase_proto::dto::spaces::{CreateSpaceRequest, SpaceSummary, UpsertSpaceMemberRequest};
use fdbase_proto::{
    ApprovalDecision, ApprovalStatus, ConversationId, Principal, Role, SessionId, SpaceRole,
};
use fdbase_server::routes::chat_p02::CompactionRecordDto;
use fdbase_server::routes::chat_plan::{
    ChatPlanVersionDto, ConversationPlanResponse, PlanStatusDto, ProposalStatusDto,
    ProposePlanStartWorkRequest, ProposePlanStartWorkResponse, ProposedWorkTaskDto,
    SavePlanVersionRequest, WorkCapsuleResponse,
};
use serde_json::json;

#[tokio::test]
async fn plan_bridge_persists_across_turns_and_serializes_concurrent_version_saves()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = common::PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = common::build_pg_app().await? else {
        return Ok(());
    };
    let tenant = common::bootstrap_setup_and_login(&app, &db, "plan-persist").await?;

    let conv: ConversationSummary = common::send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&tenant.token),
        Some(&CreateConversationRequest {
            space_id: tenant.space_id,
            title: Some("[Plan] PG17 Persistence".to_string()),
            agent_name: None,
            agent_color: None,
            provider_id: None,
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let principal = Principal {
        user_id: tenant.user_id,
        org_id: tenant.org_id,
        role: Role::Owner,
        email: "owner@fdbase.local".to_string(),
        display_name: "Owner".to_string(),
        session_id: SessionId::new(),
    };
    let repo = PlanWorkRepo::new(db.clone());

    // Turn 1: instantiate PlanReadOnlyToolBridge backed by PG17 and save v1.
    let bridge_turn1 =
        PlanReadOnlyToolBridge::new_persistent(None, repo.clone(), conv.id, None, "PG17 Plan");
    let out1 = bridge_turn1
        .invoke_tool(
            &principal,
            tenant.space_id,
            ToolInvocation {
                tool_name: PLAN_TOOL_SAVE_PLAN.to_string(),
                arguments: json!({ "content": "# v1 Draft\nInitial investigation." }),
            },
        )
        .await?;
    assert!(out1.ok);
    assert_eq!(out1.result_json["version"], json!(1));
    drop(bridge_turn1);

    // Turn 2: fresh PlanReadOnlyToolBridge instance reads history from PG17 and increments to v2.
    let bridge_turn2 =
        PlanReadOnlyToolBridge::new_persistent(None, repo.clone(), conv.id, None, "Fallback");
    let out2 = bridge_turn2
        .invoke_tool(
            &principal,
            tenant.space_id,
            ToolInvocation {
                tool_name: PLAN_TOOL_SAVE_PLAN.to_string(),
                arguments: json!({ "content": "# v2 Final\nPersisted across turns." }),
            },
        )
        .await?;
    assert!(out2.ok);
    assert_eq!(out2.result_json["version"], json!(2));
    assert_eq!(out2.result_json["topic"], json!("PG17 Plan"));

    // Concurrent saves on the same conversation MUST serialize via FOR UPDATE without 500 collisions.
    let services = Arc::clone(state.services.as_ref().ok_or("missing services")?);
    let (r1, r2, r3, r4, r5) = tokio::join!(
        services
            .chat
            .save_plan_version(&principal, conv.id, "# Concurrent A"),
        services
            .chat
            .save_plan_version(&principal, conv.id, "# Concurrent B"),
        services
            .chat
            .save_plan_version(&principal, conv.id, "# Concurrent C"),
        services
            .chat
            .save_plan_version(&principal, conv.id, "# Concurrent D"),
        services
            .chat
            .save_plan_version(&principal, conv.id, "# Concurrent E"),
    );
    let mut versions = vec![
        r1?.version,
        r2?.version,
        r3?.version,
        r4?.version,
        r5?.version,
    ];
    versions.sort_unstable();
    assert_eq!(versions, vec![3, 4, 5, 6, 7]);

    let latest_resp: ConversationPlanResponse = common::send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{}/plan", conv.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(latest_resp.plan.as_ref().map(|p| p.version), Some(7));

    common::cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn plan_approval_spawns_topologically_ordered_tasks_and_rejection_reopens_plan()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = common::PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = common::build_pg_app().await? else {
        return Ok(());
    };
    let tenant = common::bootstrap_setup_and_login(&app, &db, "plan-approve").await?;

    // Create a Space bot to receive derived work tasks.
    let bot: BotSummary = common::send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{}/bots", tenant.space_id),
        Some(&tenant.token),
        Some(&json!({
            "slug": "plan-runner",
            "name": "Plan Runner",
            "system_prompt": "Execute finalized plans.",
            "enabled": true,
        })),
        StatusCode::CREATED,
    )
    .await?;

    let conv: ConversationSummary = common::send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&tenant.token),
        Some(&CreateConversationRequest {
            space_id: tenant.space_id,
            title: Some("[Plan] Topological Spawn".to_string()),
            agent_name: None,
            agent_color: None,
            provider_id: None,
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 1. Save plan v1 via HTTP.
    let saved: ChatPlanVersionDto = common::send_json(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/plan", conv.id),
        Some(&tenant.token),
        Some(&SavePlanVersionRequest {
            content: "# Final Plan\n1. Migrate\n2. Build\n3. Deploy".to_string(),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(saved.version, 1);

    // 2. Cyclic dependency proposal MUST be rejected with 400.
    let (cycle_status, _) = common::send_status(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/plan/propose", conv.id),
        Some(&tenant.token),
        Some(&ProposePlanStartWorkRequest {
            tasks: vec![
                ProposedWorkTaskDto {
                    task_key: "a".to_string(),
                    title: "A".to_string(),
                    after_task_key: Some("b".to_string()),
                    worktree_branch: None,
                },
                ProposedWorkTaskDto {
                    task_key: "b".to_string(),
                    title: "B".to_string(),
                    after_task_key: Some("a".to_string()),
                    worktree_branch: None,
                },
            ],
        }),
    )
    .await?;
    assert_eq!(cycle_status, StatusCode::BAD_REQUEST);

    // 3. Propose tasks in REVERSE dependency order: deploy -> build -> migrate.
    let reverse_tasks = vec![
        ProposedWorkTaskDto {
            task_key: "deploy".to_string(),
            title: "Deploy release".to_string(),
            after_task_key: Some("build".to_string()),
            worktree_branch: Some("wt/deploy".to_string()),
        },
        ProposedWorkTaskDto {
            task_key: "build".to_string(),
            title: "Build binary".to_string(),
            after_task_key: Some("migrate".to_string()),
            worktree_branch: Some("wt/build".to_string()),
        },
        ProposedWorkTaskDto {
            task_key: "migrate".to_string(),
            title: "Apply PG17 migration".to_string(),
            after_task_key: None,
            worktree_branch: Some("wt/migrate".to_string()),
        },
    ];
    let first_proposal: ProposePlanStartWorkResponse = common::send_json(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/plan/propose", conv.id),
        Some(&tenant.token),
        Some(&ProposePlanStartWorkRequest {
            tasks: reverse_tasks.clone(),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(
        first_proposal.approval.action_kind,
        APPROVAL_ACTION_PLAN_PROPOSE_START_WORK
    );

    // 4. Rejecting the approval reopens the plan and spawns zero tasks.
    let rejected_approval: ApprovalSummary = common::send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{}/decide", first_proposal.approval.id),
        Some(&tenant.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Reject,
            note: Some("Need rollback notes first".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(rejected_approval.status, ApprovalStatus::Rejected);

    let after_reject: ConversationPlanResponse = common::send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{}/plan", conv.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let rejected_plan = after_reject.plan.ok_or("expected plan after rejection")?;
    assert_eq!(rejected_plan.status, PlanStatusDto::Open);
    assert_eq!(rejected_plan.proposal_status, ProposalStatusDto::Rejected);
    assert!(rejected_plan.plan_open);
    assert!(rejected_plan.spawned_task_ids.is_empty());

    // 5. Re-propose in reverse order and APPROVE -> tasks spawn in topological order with non-NULL after_task_id.
    let second_proposal: ProposePlanStartWorkResponse = common::send_json(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/plan/propose", conv.id),
        Some(&tenant.token),
        Some(&ProposePlanStartWorkRequest {
            tasks: reverse_tasks,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let approved: ApprovalSummary = common::send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{}/decide", second_proposal.approval.id),
        Some(&tenant.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("LGTM".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(approved.status, ApprovalStatus::Approved);

    let capsule: WorkCapsuleResponse = common::send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/chat/work-capsule?space_id={}", tenant.space_id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(capsule.summary.queued_count, 3);
    assert_eq!(capsule.tasks.len(), 3);
    let migrate_task = capsule
        .tasks
        .iter()
        .find(|t| t.title == "Apply PG17 migration")
        .ok_or("missing migrate task")?;
    let build_task = capsule
        .tasks
        .iter()
        .find(|t| t.title == "Build binary")
        .ok_or("missing build task")?;
    let deploy_task = capsule
        .tasks
        .iter()
        .find(|t| t.title == "Deploy release")
        .ok_or("missing deploy task")?;
    assert_eq!(migrate_task.to_bot_id, bot.id);
    assert_eq!(migrate_task.after_task_id, None);
    assert_eq!(
        build_task.after_task_id,
        Some(migrate_task.id),
        "reverse-ordered dependent task must resolve after_task_id instead of NULL"
    );
    assert_eq!(
        deploy_task.after_task_id,
        Some(build_task.id),
        "reverse-ordered final task must resolve after_task_id instead of NULL"
    );

    let after_approve: ConversationPlanResponse = common::send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{}/plan", conv.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let approved_plan = after_approve.plan.ok_or("expected approved plan")?;
    assert_eq!(approved_plan.status, PlanStatusDto::Approved);
    assert_eq!(approved_plan.proposal_status, ProposalStatusDto::Approved);
    assert!(!approved_plan.plan_open);
    assert_eq!(approved_plan.spawned_task_ids.len(), 3);

    common::cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn cross_space_conversation_hides_existence_as_404_and_oversized_message_returns_400()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = common::PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = common::build_pg_app().await? else {
        return Ok(());
    };
    let tenant = common::bootstrap_setup_and_login(&app, &db, "oracle-404").await?;

    let space_b: SpaceSummary = common::send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&tenant.token),
        Some(&CreateSpaceRequest {
            name: "Private Space B".to_string(),
            slug: None,
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let conv_b: ConversationSummary = common::send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&tenant.token),
        Some(&CreateConversationRequest {
            space_id: space_b.id,
            title: Some("Secret B".to_string()),
            agent_name: None,
            agent_color: None,
            provider_id: None,
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let conv_a: ConversationSummary = common::send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&tenant.token),
        Some(&CreateConversationRequest {
            space_id: tenant.space_id,
            title: Some("Shared A".to_string()),
            agent_name: None,
            agent_color: None,
            provider_id: None,
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Create a Member who is a Viewer in Space A and has NO membership in Space B.
    let member_email = format!("viewer-{}@fdbase.local", uuid::Uuid::new_v4());
    let created_member: serde_json::Value = common::send_json(
        &app,
        Method::POST,
        "/api/v1/members",
        Some(&tenant.token),
        Some(&CreateMemberRequest {
            email: member_email.clone(),
            password: "ViewerPassword123!".to_string(),
            display_name: "Space A Viewer".to_string(),
            role: Role::Member,
            avatar_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let member_user_id: fdbase_proto::UserId =
        serde_json::from_value(created_member["id"].clone())?;
    let _: serde_json::Value = common::send_json(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{}/members", tenant.space_id),
        Some(&tenant.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: member_user_id,
            role: SpaceRole::Viewer,
        }),
        StatusCode::OK,
    )
    .await?;
    let member_login: AuthResponse = common::send_json(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest {
            email: member_email,
            password: "ViewerPassword123!".to_string(),
        }),
        StatusCode::OK,
    )
    .await?;

    // Cross-space outsider probing conv_b MUST receive 404 (matching a nonexistent UUID).
    let missing_id = ConversationId::new();
    for path in [
        format!("/api/v1/conversations/{}", conv_b.id),
        format!("/api/v1/conversations/{}/messages", conv_b.id),
        format!("/api/v1/conversations/{}/plan", conv_b.id),
        format!("/api/v1/conversations/{}/compactions", conv_b.id),
        format!("/api/v1/conversations/{missing_id}"),
    ] {
        let (st, _) =
            common::send_status::<()>(&app, Method::GET, &path, Some(&member_login.token), None)
                .await?;
        assert_eq!(
            st,
            StatusCode::NOT_FOUND,
            "expected 404 NotFound for {path}, got {st}"
        );
    }

    // Legitimate Space A Viewer trying to write to conv_a STILL receives 403 Forbidden.
    let (viewer_write_st, _) = common::send_status(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/messages/stream", conv_a.id),
        Some(&member_login.token),
        Some(&json!({ "content": "Viewer cannot write" })),
    )
    .await?;
    assert_eq!(viewer_write_st, StatusCode::FORBIDDEN);

    // Oversized message (> 256 KiB) fails fast with 400 Bad Request.
    let oversized = "x".repeat(MAX_MESSAGE_CONTENT_BYTES + 1);
    let (oversized_st, _) = common::send_status(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/messages/stream", conv_a.id),
        Some(&tenant.token),
        Some(&json!({ "content": oversized })),
    )
    .await?;
    assert_eq!(oversized_st, StatusCode::BAD_REQUEST);

    common::cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn multi_compaction_records_preserved_and_0046_indexes_are_present_and_idempotent()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = common::PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = common::build_pg_app().await? else {
        return Ok(());
    };
    let tenant = common::bootstrap_setup_and_login(&app, &db, "compaction-idx").await?;

    let conv: ConversationSummary = common::send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&tenant.token),
        Some(&CreateConversationRequest {
            space_id: tenant.space_id,
            title: Some("Multi-compaction".to_string()),
            agent_name: None,
            agent_color: None,
            provider_id: None,
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Persist an assistant message carrying TWO compaction records in the same turn.
    let mut meta = json!({});
    let rec1 = CompactionRecord {
        summary: "First compaction batch".to_string(),
        compacted_count: 8,
        created_at: Utc::now(),
        tokens_before: Some(90_000),
        tokens_after: Some(30_000),
        redaction_count: Some(1),
        anchor_message_id: None,
    };
    let rec2 = CompactionRecord {
        summary: "Second compaction batch".to_string(),
        compacted_count: 4,
        created_at: Utc::now(),
        tokens_before: Some(50_000),
        tokens_after: Some(20_000),
        redaction_count: Some(0),
        anchor_message_id: None,
    };
    attach_compaction_records_metadata(&mut meta, &[rec1, rec2]);

    sqlx::query(
        "INSERT INTO messages (conversation_id, org_id, space_id, role, author_name, content, status, metadata_json) \
         VALUES ($1, $2, $3, 'assistant', 'Copilot', 'Done', 'completed', $4)",
    )
    .bind(conv.id.as_uuid())
    .bind(tenant.org_id.as_uuid())
    .bind(tenant.space_id.as_uuid())
    .bind(&meta)
    .execute(db.pool())
    .await?;

    let compactions: Vec<CompactionRecordDto> = common::send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{}/compactions", conv.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        compactions.len(),
        2,
        "both compaction records must be preserved without overwriting earlier ones"
    );
    assert_eq!(compactions[0].summary, "First compaction batch");
    assert_eq!(compactions[1].summary, "Second compaction batch");

    // Re-execute 0046_chat_indexes.sql to verify DDL syntax & idempotency on live PG17.
    let sql = include_str!("../../../migrations/0046_chat_indexes.sql");
    sqlx::raw_sql(sql).execute(db.pool()).await?;

    let index_names: Vec<String> = sqlx::query_scalar(
        "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' \
         AND indexname = ANY($1) ORDER BY indexname",
    )
    .bind(vec![
        "idx_approvals_conversation_status_created",
        "idx_messages_compaction_active",
        "idx_messages_content_fts_active",
        "idx_messages_org_space_created_active",
    ])
    .fetch_all(db.pool())
    .await?;
    assert_eq!(
        index_names,
        vec![
            "idx_approvals_conversation_status_created",
            "idx_messages_compaction_active",
            "idx_messages_content_fts_active",
            "idx_messages_org_space_created_active",
        ]
    );

    common::cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}
