//! End-to-end HTTP regression tests for `core.chat` and `approvals` security/reliability polish:
//! - Cross-space IDOR rejection on `POST /api/v1/approvals` and `POST /api/v1/approvals/{id}/decide`
//! - `POST /api/v1/conversations/{id}/messages/regenerate` 404 on unknown `message_id` and non-duplicating regeneration
//! - Single-point SSE error emission on `edit_message_and_resend` / `regenerate_message`
//! - `GET /api/v1/chat/search` negative/oversized parameter clamping

mod common;

use axum::http::{Method, StatusCode};
use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest, DecideApprovalRequest};
use fdbase_proto::dto::chat::{ConversationSummary, CreateConversationRequest, MessageView};
use fdbase_proto::dto::spaces::{CreateSpaceRequest, SpaceSummary};
use fdbase_proto::{ApprovalDecision, ApprovalStatus, MessageId, MessageRole};
use serde_json::json;

#[tokio::test]
async fn http_approvals_idor_blocks_cross_space_conversation_on_create_and_decide()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = common::PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = common::build_pg_app().await? else {
        return Ok(());
    };
    let tenant = common::bootstrap_setup_and_login(&app, &db, "chat-idor").await?;

    // Create a second space B inside the same org and a conversation inside Space B.
    let space_b: SpaceSummary = common::send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&tenant.token),
        Some(&CreateSpaceRequest {
            name: "Space B".to_string(),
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
            title: Some("Secret Space B Conv".to_string()),
            agent_name: None,
            agent_color: None,
            provider_id: None,
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 1. Creating an approval in Space A referencing Space B's conversation_id MUST return 403.
    let (status_create_col, _) = common::send_status(
        &app,
        Method::POST,
        "/api/v1/approvals",
        Some(&tenant.token),
        Some(&CreateApprovalRequest {
            space_id: tenant.space_id,
            conversation_id: Some(conv_b.id),
            action_kind: "tool.tables_create_record".to_string(),
            title: "Cross-space IDOR".to_string(),
            summary: "Should be blocked".to_string(),
            payload_json: None,
            risk_level: None,
            expires_at: None,
        }),
    )
    .await?;
    assert_eq!(status_create_col, StatusCode::FORBIDDEN);

    // 2. Creating an approval in Space A with poisoned payload_json["conversation_id"] MUST return 403.
    let (status_create_payload, _) = common::send_status(
        &app,
        Method::POST,
        "/api/v1/approvals",
        Some(&tenant.token),
        Some(&CreateApprovalRequest {
            space_id: tenant.space_id,
            conversation_id: None,
            action_kind: "tool.tables_create_record".to_string(),
            title: "Payload IDOR".to_string(),
            summary: "Should be blocked".to_string(),
            payload_json: Some(json!({
                "conversation_id": conv_b.id,
                "react_suspended": true,
            })),
            risk_level: None,
            expires_at: None,
        }),
    )
    .await?;
    assert_eq!(status_create_payload, StatusCode::FORBIDDEN);

    // 3. Even if a legacy DB row exists in Space A with poisoned payload_json["conversation_id"]
    //    pointing to Space B, `POST /api/v1/approvals/{id}/decide` MUST return 403 without
    //    mutating the approval status or resuming Space B's conversation.
    let approval_a: ApprovalSummary = common::send_json(
        &app,
        Method::POST,
        "/api/v1/approvals",
        Some(&tenant.token),
        Some(&CreateApprovalRequest {
            space_id: tenant.space_id,
            conversation_id: None,
            action_kind: "chat.manual_approval".to_string(),
            title: "Legacy row".to_string(),
            summary: "Will be poisoned in DB".to_string(),
            payload_json: Some(json!({ "react_suspended": true })),
            risk_level: None,
            expires_at: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    sqlx::query("UPDATE approvals SET payload_json = $1 WHERE id = $2")
        .bind(json!({
            "conversation_id": conv_b.id,
            "react_suspended": true,
        }))
        .bind(approval_a.id.as_uuid())
        .execute(db.pool())
        .await?;

    let (status_decide, _) = common::send_status(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{}/decide", approval_a.id),
        Some(&tenant.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Reject,
            note: Some("Attempt cross-space resume".to_string()),
        }),
    )
    .await?;
    assert_eq!(status_decide, StatusCode::FORBIDDEN);

    // Approval must still be pending and Space B conversation must have 0 messages.
    let fetched: ApprovalSummary = common::send_json(
        &app,
        Method::GET,
        &format!("/api/v1/approvals/{}", approval_a.id),
        Some(&tenant.token),
        None::<&()>,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(fetched.status, ApprovalStatus::Pending);

    let conv_b_msgs: Vec<MessageView> = common::send_json(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{}/messages", conv_b.id),
        Some(&tenant.token),
        None::<&()>,
        StatusCode::OK,
    )
    .await?;
    assert!(conv_b_msgs.is_empty());

    common::cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn http_regenerate_latest_404_no_duplicate_user_and_search_clamps_params()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = common::PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = common::build_pg_app().await? else {
        return Ok(());
    };
    let tenant = common::bootstrap_setup_and_login(&app, &db, "chat-regen").await?;

    let conv: ConversationSummary = common::send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&tenant.token),
        Some(&CreateConversationRequest {
            space_id: tenant.space_id,
            title: Some("Regen Test".to_string()),
            agent_name: None,
            agent_color: None,
            provider_id: None,
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 1. Send initial streaming turn (mock local gateway) and verify `MessageStarted.user_message_id`.
    let (stream_status, stream_bytes) = common::send_status(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/messages/stream", conv.id),
        Some(&tenant.token),
        Some(&json!({ "content": "Hello FDBase polish test" })),
    )
    .await?;
    assert_eq!(stream_status, StatusCode::OK);
    let stream_text = String::from_utf8_lossy(&stream_bytes);
    assert!(
        stream_text.contains(r#""type":"message_started""#)
            && stream_text.contains(r#""user_message_id":"#),
        "expected MessageStarted with user_message_id in SSE body: {stream_text}"
    );

    let msgs_before: Vec<MessageView> = common::send_json(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{}/messages", conv.id),
        Some(&tenant.token),
        None::<&()>,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(msgs_before.len(), 2);

    // 2. Regenerate with non-existent `message_id` MUST return 404 (never silent fallback).
    let missing_id = MessageId::new();
    let (missing_status, _) = common::send_status(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/messages/regenerate", conv.id),
        Some(&tenant.token),
        Some(&json!({ "message_id": missing_id })),
    )
    .await?;
    assert_eq!(missing_status, StatusCode::NOT_FOUND);

    // 3. Regenerate latest without `message_id` MUST NOT duplicate the user message.
    let (regen_status, regen_bytes) = common::send_status(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/messages/regenerate", conv.id),
        Some(&tenant.token),
        Some(&json!({})),
    )
    .await?;
    assert_eq!(regen_status, StatusCode::OK);
    let regen_text = String::from_utf8_lossy(&regen_bytes);
    assert!(
        regen_text.contains(r#""type":"message_started""#)
            && regen_text.contains(r#""user_message_id":"#),
        "expected regenerated MessageStarted with user_message_id: {regen_text}"
    );

    let msgs_after: Vec<MessageView> = common::send_json(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{}/messages", conv.id),
        Some(&tenant.token),
        None::<&()>,
        StatusCode::OK,
    )
    .await?;
    let user_count = msgs_after
        .iter()
        .filter(|m| m.role == MessageRole::User)
        .count();
    assert_eq!(
        user_count, 1,
        "regenerate_latest_message must not duplicate user messages"
    );

    // 4. `POST /api/v1/conversations/{id}/messages/{missing}/regenerate` emits at most ONE SSE error frame.
    let (err_sse_status, err_sse_bytes) = common::send_status(
        &app,
        Method::POST,
        &format!(
            "/api/v1/conversations/{}/messages/{}/regenerate",
            conv.id, missing_id
        ),
        Some(&tenant.token),
        Some(&json!({})),
    )
    .await?;
    assert_eq!(err_sse_status, StatusCode::OK);
    let err_sse_text = String::from_utf8_lossy(&err_sse_bytes);
    let error_frame_count = err_sse_text.matches(r#""type":"error""#).count();
    assert_eq!(
        error_frame_count, 1,
        "SSE stream must emit exactly one error frame, got: {err_sse_text}"
    );

    // 5. `GET /api/v1/chat/search` clamps negative limit & offset cleanly and returns 200.
    let (search_status, _) = common::send_status::<()>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/chat/search?space_id={}&q=polish&limit=-10&offset=-5",
            tenant.space_id
        ),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_eq!(search_status, StatusCode::OK);

    common::cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}
