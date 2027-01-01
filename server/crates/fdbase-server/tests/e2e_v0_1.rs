//! Permanent negative security baseline (`e2e_v0_1`) against real PostgreSQL 17.
//!
//! Covers RBAC privilege-escalation blocking, cross-space isolation, cross-org tenant isolation,
//! JWT tampering/expiration/malformed rejection, allowlist CORS enforcement, HTTP security headers
//! & SPA CSP, and hop-by-hop SSRF redirect blocking via `fdbase_platform::netsec`.

mod common;

use std::path::PathBuf;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::Utc;
use common::{
    PG_TEST_LOCK, build_pg_app, build_pg_app_with_config, cleanup_tenant,
    seed_isolated_org_and_login, send_json, send_raw, send_status,
};
use fdbase_core::audit::AuditService;
use fdbase_core::auth::AuthService;
use fdbase_platform::PlatformConfig;
use fdbase_platform::netsec::{build_safe_http_client, validate_outbound_url_with_dns};
use fdbase_platform::vault::{MASTER_KEY_LEN, MasterVault};
use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest, DecideApprovalRequest};
use fdbase_proto::dto::auth::{AuthResponse, CreateMemberRequest, LoginRequest, UserSummary};
use fdbase_proto::dto::chat::{ConversationSummary, CreateConversationRequest, SendMessageRequest};
use fdbase_proto::dto::gateway::{CreateProviderRequest, ProviderSummary};
use fdbase_proto::dto::kb::{CreateDocumentRequest, DocumentDetail, UpdateDocumentRequest};
use fdbase_proto::dto::settings::UpdateSystemSettingsRequest;
use fdbase_proto::dto::spaces::{
    CreateSpaceRequest, SpaceMemberSummary, SpaceSummary, UpdateSpaceRequest,
    UpsertSpaceMemberRequest,
};
use fdbase_proto::dto::tables::{
    CreateFieldRequest, CreateRecordRequest, CreateTableRequest, TableDetail,
};
use fdbase_proto::{
    ApprovalDecision, ApprovalRiskLevel, FieldType, GlobalSearchResponse, Principal, ProviderKind,
    Role, SessionId, SpaceRole,
};
use fdbase_server::build_router;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;

async fn create_user_and_login(
    app: &axum::Router,
    admin_token: &str,
    email_prefix: &str,
    role: Role,
) -> Result<(UserSummary, String), Box<dyn std::error::Error>> {
    let unique = Uuid::new_v4().simple().to_string();
    let email = format!("{email_prefix}-{unique}@fdbase.local");
    let password = "RedTeamUserPass123!".to_string();

    let user: UserSummary = send_json(
        app,
        Method::POST,
        "/api/v1/members",
        Some(admin_token),
        Some(&CreateMemberRequest {
            email: email.clone(),
            display_name: format!("User {email_prefix}"),
            password: password.clone(),
            role,
            avatar_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let login: AuthResponse = send_json(
        app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest { email, password }),
        StatusCode::OK,
    )
    .await?;

    Ok((user, login.token))
}

fn assert_forbidden_or_not_found(status: StatusCode, label: &str, body: &[u8]) {
    assert!(
        status == StatusCode::FORBIDDEN || status == StatusCode::NOT_FOUND,
        "{label}: expected 403 or 404, got {status}, body={}",
        String::from_utf8_lossy(body)
    );
}

#[tokio::test]
async fn rbac_viewer_and_member_cannot_call_admin_routes() -> Result<(), Box<dyn std::error::Error>>
{
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "rbac").await?;

    // Create org member (space Editor) and org member (space Viewer).
    let (member_user, member_token) =
        create_user_and_login(&app, &owner.token, "rbac-member", Role::Member).await?;
    let (viewer_user, viewer_token) =
        create_user_and_login(&app, &owner.token, "rbac-viewer", Role::Member).await?;

    // Owner creates a dedicated space and assigns member as Editor, viewer as Viewer.
    let shared_space: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&owner.token),
        Some(&CreateSpaceRequest {
            name: "RBAC Target Space".to_string(),
            slug: None,
            description: Some("Shared space for RBAC negative tests".to_string()),
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let _: SpaceMemberSummary = send_json(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{}/members", shared_space.id),
        Some(&owner.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: member_user.id,
            role: SpaceRole::Editor,
        }),
        StatusCode::OK,
    )
    .await?;

    let _: SpaceMemberSummary = send_json(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{}/members", shared_space.id),
        Some(&owner.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: viewer_user.id,
            role: SpaceRole::Viewer,
        }),
        StatusCode::OK,
    )
    .await?;

    // Owner creates a provider, a conversation, a table, and a pending approval.
    let provider: ProviderSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/providers",
        Some(&owner.token),
        Some(&CreateProviderRequest {
            name: "RBAC Mock Provider".to_string(),
            kind: ProviderKind::OpenaiCompatible,
            base_url: "mock://local".to_string(),
            default_model: "mock-model".to_string(),
            models: Some(vec!["mock-model".to_string()]),
            api_key: None,
            clone_secret_from_provider_id: None,
            is_default: Some(true),
            enabled: Some(true),
            extra_headers: None,
            extra_body: None,
            model_overrides: None,
            sort_order: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let conv: ConversationSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&owner.token),
        Some(&CreateConversationRequest {
            space_id: shared_space.id,
            title: Some("RBAC Conv".to_string()),
            agent_name: None,
            agent_color: None,
            provider_id: None,
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let table: TableDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&owner.token),
        Some(&CreateTableRequest {
            space_id: shared_space.id,
            name: "RBAC Table".to_string(),
            description: None,
            icon: None,
            fields: None,
            views: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let approval: ApprovalSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/approvals",
        Some(&owner.token),
        Some(&CreateApprovalRequest {
            space_id: shared_space.id,
            conversation_id: Some(conv.id),
            action_kind: "chat.high_risk_action".to_string(),
            title: "Deploy prod".to_string(),
            summary: "Requires admin approval".to_string(),
            payload_json: Some(json!({"target": "prod"})),
            risk_level: Some(ApprovalRiskLevel::Critical),
            expires_at: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Both member and viewer MUST receive 403 on all org-admin / space-admin routes.
    for (actor_name, token) in [("member", &member_token), ("viewer", &viewer_token)] {
        let (st, body) = send_status(
            &app,
            Method::POST,
            "/api/v1/providers",
            Some(token),
            Some(&CreateProviderRequest {
                name: "Illegal Provider".to_string(),
                kind: ProviderKind::OpenaiCompatible,
                base_url: "mock://local".to_string(),
                default_model: "m".to_string(),
                models: None,
                api_key: None,
                clone_secret_from_provider_id: None,
                is_default: None,
                enabled: None,
                extra_headers: None,
                extra_body: None,
                model_overrides: None,
                sort_order: None,
            }),
        )
        .await?;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "{actor_name} POST /api/v1/providers: {}",
            String::from_utf8_lossy(&body)
        );

        let (st, body) = send_status::<()>(
            &app,
            Method::DELETE,
            &format!("/api/v1/providers/{}", provider.id),
            Some(token),
            None,
        )
        .await?;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "{actor_name} DELETE /api/v1/providers: {}",
            String::from_utf8_lossy(&body)
        );

        let (st, body) = send_status::<()>(
            &app,
            Method::POST,
            &format!("/api/v1/providers/{}/test", provider.id),
            Some(token),
            None,
        )
        .await?;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "{actor_name} POST /api/v1/providers/{{id}}/test: {}",
            String::from_utf8_lossy(&body)
        );

        let (st, body) =
            send_status::<()>(&app, Method::GET, "/api/v1/audit", Some(token), None).await?;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "{actor_name} GET /api/v1/audit: {}",
            String::from_utf8_lossy(&body)
        );

        let (st, body) = send_status(
            &app,
            Method::PATCH,
            "/api/v1/settings",
            Some(token),
            Some(&UpdateSystemSettingsRequest {
                site_name: Some("Hacked".to_string()),
                default_theme: None,
                update_channel: None,
                update_manifest_url: None,
                model_roles: None,
            }),
        )
        .await?;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "{actor_name} PATCH /api/v1/settings: {}",
            String::from_utf8_lossy(&body)
        );

        let (st, body) =
            send_status::<()>(&app, Method::GET, "/api/v1/members", Some(token), None).await?;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "{actor_name} GET /api/v1/members: {}",
            String::from_utf8_lossy(&body)
        );

        let (st, body) = send_status(
            &app,
            Method::POST,
            &format!("/api/v1/approvals/{}/decide", approval.id),
            Some(token),
            Some(&DecideApprovalRequest {
                decision: ApprovalDecision::Approve,
                note: Some("unauthorized approve".to_string()),
            }),
        )
        .await?;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "{actor_name} POST /api/v1/approvals/{{id}}/decide: {}",
            String::from_utf8_lossy(&body)
        );

        for updater_path in [
            "/api/v1/updater/check",
            "/api/v1/updater/releases",
            "/api/v1/updater/jobs",
        ] {
            let (st, body) =
                send_status::<()>(&app, Method::GET, updater_path, Some(token), None).await?;
            assert_eq!(
                st,
                StatusCode::FORBIDDEN,
                "{actor_name} GET {updater_path}: {}",
                String::from_utf8_lossy(&body)
            );
        }

        let (st, body) = send_status::<()>(
            &app,
            Method::DELETE,
            &format!("/api/v1/spaces/{}", shared_space.id),
            Some(token),
            None,
        )
        .await?;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "{actor_name} DELETE /api/v1/spaces/{{id}}: {}",
            String::from_utf8_lossy(&body)
        );
    }

    // Viewer (SpaceRole::Viewer) MUST receive 403 on all space write operations.
    let (st, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&viewer_token),
        Some(&CreateDocumentRequest {
            space_id: shared_space.id,
            folder_id: None,
            title: "Viewer Illegal Doc".to_string(),
            content_md: Some("nope".to_string()),
        }),
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "viewer POST /api/v1/kb/documents: {}",
        String::from_utf8_lossy(&body)
    );

    let (st, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&viewer_token),
        Some(&CreateTableRequest {
            space_id: shared_space.id,
            name: "Viewer Illegal Table".to_string(),
            description: None,
            icon: None,
            fields: None,
            views: None,
        }),
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "viewer POST /api/v1/tables: {}",
        String::from_utf8_lossy(&body)
    );

    let (st, body) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/tables/{}/records", table.table.id),
        Some(&viewer_token),
        Some(&CreateRecordRequest {
            data: json!({ "title": "illegal row" }),
            body_markdown: None,
            parent_record_id: None,
        }),
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "viewer POST /api/v1/tables/{{id}}/records: {}",
        String::from_utf8_lossy(&body)
    );

    let (st, body) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/messages/stream", conv.id),
        Some(&viewer_token),
        Some(&SendMessageRequest {
            content: "viewer message".to_string(),
            reply_to_id: None,
            provider_id: None,
            model_override: None,
            referenced_doc_ids: vec![],
            reasoning_effort: None,
        }),
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "viewer POST /api/v1/conversations/{{id}}/messages/stream: {}",
        String::from_utf8_lossy(&body)
    );

    let (st, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/approvals",
        Some(&viewer_token),
        Some(&CreateApprovalRequest {
            space_id: shared_space.id,
            conversation_id: None,
            action_kind: "viewer.write".to_string(),
            title: "Viewer approval".to_string(),
            summary: "Should be forbidden".to_string(),
            payload_json: None,
            risk_level: None,
            expires_at: None,
        }),
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "viewer POST /api/v1/approvals: {}",
        String::from_utf8_lossy(&body)
    );

    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn cross_space_isolation_blocks_chat_kb_tables_search_and_approvals()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "xspace").await?;
    let (user_a, token_a) =
        create_user_and_login(&app, &owner.token, "user-a", Role::Member).await?;
    let (user_b, token_b) =
        create_user_and_login(&app, &owner.token, "user-b", Role::Member).await?;

    // Space A (only User A) and Space B (only User B).
    let space_a: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&owner.token),
        Some(&CreateSpaceRequest {
            name: "Space Alpha".to_string(),
            slug: None,
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let space_b: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&owner.token),
        Some(&CreateSpaceRequest {
            name: "Space Beta".to_string(),
            slug: None,
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let _: SpaceMemberSummary = send_json(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{}/members", space_a.id),
        Some(&owner.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: user_a.id,
            role: SpaceRole::Admin,
        }),
        StatusCode::OK,
    )
    .await?;
    let _: SpaceMemberSummary = send_json(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{}/members", space_b.id),
        Some(&owner.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: user_b.id,
            role: SpaceRole::Admin,
        }),
        StatusCode::OK,
    )
    .await?;

    const SECRET_TOKEN: &str = "SPACE_B_TOP_SECRET_TOKEN";

    // User B populates Space B with Conversation, KB Document, Table + Field + Record, and Approval.
    let conv_b: ConversationSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&token_b),
        Some(&CreateConversationRequest {
            space_id: space_b.id,
            title: Some(format!("Confidential {SECRET_TOKEN}")),
            agent_name: None,
            agent_color: None,
            provider_id: None,
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let doc_b: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&token_b),
        Some(&CreateDocumentRequest {
            space_id: space_b.id,
            folder_id: None,
            title: "Space B Secret Doc".to_string(),
            content_md: Some(format!("Top secret payload: {SECRET_TOKEN}")),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let table_b: TableDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&token_b),
        Some(&CreateTableRequest {
            space_id: space_b.id,
            name: format!("Secret Table {SECRET_TOKEN}"),
            description: Some(SECRET_TOKEN.to_string()),
            icon: None,
            fields: None,
            views: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let _: serde_json::Value = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/tables/{}/records", table_b.table.id),
        Some(&token_b),
        Some(&CreateRecordRequest {
            data: json!({ "title": SECRET_TOKEN }),
            body_markdown: None,
            parent_record_id: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let approval_b: ApprovalSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/approvals",
        Some(&token_b),
        Some(&CreateApprovalRequest {
            space_id: space_b.id,
            conversation_id: Some(conv_b.id),
            action_kind: "space_b.secret_action".to_string(),
            title: format!("Approve {SECRET_TOKEN}"),
            summary: "Space B only approval".to_string(),
            payload_json: Some(json!({"secret": SECRET_TOKEN})),
            risk_level: Some(ApprovalRiskLevel::High),
            expires_at: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // --- User A attacks Space B Conversation ---
    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{}", conv_b.id),
        Some(&token_a),
        None,
    )
    .await?;
    assert_forbidden_or_not_found(st, "GET conv_b", &body);

    let (st, body) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/messages/stream", conv_b.id),
        Some(&token_a),
        Some(&SendMessageRequest {
            content: "cross-space injection".to_string(),
            reply_to_id: None,
            provider_id: None,
            model_override: None,
            referenced_doc_ids: vec![],
            reasoning_effort: None,
        }),
    )
    .await?;
    assert_forbidden_or_not_found(st, "POST conv_b stream", &body);

    let (st, body) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/conversations/{}", conv_b.id),
        Some(&token_a),
        None,
    )
    .await?;
    assert_forbidden_or_not_found(st, "DELETE conv_b", &body);

    // --- User A attacks Space B KB Document & KB Search ---
    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents/{}", doc_b.id),
        Some(&token_a),
        None,
    )
    .await?;
    assert_forbidden_or_not_found(st, "GET doc_b", &body);

    let (st, body) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/kb/documents/{}", doc_b.id),
        Some(&token_a),
        Some(&UpdateDocumentRequest {
            title: Some("Tampered".to_string()),
            folder_id: None,
            content_md: None,
            expected_version: None,
        }),
    )
    .await?;
    assert_forbidden_or_not_found(st, "PATCH doc_b", &body);

    let (st, body) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/kb/documents/{}", doc_b.id),
        Some(&token_a),
        None,
    )
    .await?;
    assert_forbidden_or_not_found(st, "DELETE doc_b", &body);

    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents/{}/download", doc_b.id),
        Some(&token_a),
        None,
    )
    .await?;
    assert_forbidden_or_not_found(st, "DOWNLOAD doc_b", &body);

    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/search?space_id={}&q={SECRET_TOKEN}", space_b.id),
        Some(&token_a),
        None,
    )
    .await?;
    assert_forbidden_or_not_found(st, "GET kb/search space_b", &body);

    // --- User A attacks Space B Table ---
    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}", table_b.table.id),
        Some(&token_a),
        None,
    )
    .await?;
    assert_forbidden_or_not_found(st, "GET table_b", &body);

    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}/records", table_b.table.id),
        Some(&token_a),
        None,
    )
    .await?;
    assert_forbidden_or_not_found(st, "GET table_b records", &body);

    let (st, body) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/tables/{}/fields", table_b.table.id),
        Some(&token_a),
        Some(&CreateFieldRequest {
            key: None,
            name: "Injected".to_string(),
            field_type: FieldType::Text,
            required: None,
            options_json: None,
            position: None,
            width_px: None,
        }),
    )
    .await?;
    assert_forbidden_or_not_found(st, "POST table_b fields", &body);

    let (st, body) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/tables/{}", table_b.table.id),
        Some(&token_a),
        None,
    )
    .await?;
    assert_forbidden_or_not_found(st, "DELETE table_b", &body);

    // --- Global Search MUST NOT leak Space B items to User A ---
    let global_res: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/search?q={SECRET_TOKEN}"),
        Some(&token_a),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        global_res.hits.iter().all(|h| h.space_id != space_b.id),
        "global search leaked Space B hits to User A: {:?}",
        global_res.hits
    );

    // --- Space-less list endpoints MUST NOT leak Space B ---
    let approvals_a: Vec<ApprovalSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/approvals",
        Some(&token_a),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        approvals_a.iter().all(|a| a.space_id != space_b.id),
        "GET /api/v1/approvals leaked Space B approval to User A: {approvals_a:?}"
    );

    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/approvals?space_id={}", space_b.id),
        Some(&token_a),
        None,
    )
    .await?;
    assert_forbidden_or_not_found(st, "GET approvals?space_id=space_b", &body);

    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/approvals/{}", approval_b.id),
        Some(&token_a),
        None,
    )
    .await?;
    assert_forbidden_or_not_found(st, "GET approval_b", &body);

    let (st, body) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{}/decide", approval_b.id),
        Some(&token_a),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("cross-space hijack".to_string()),
        }),
    )
    .await?;
    assert_forbidden_or_not_found(st, "POST approval_b decide", &body);

    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn cross_org_isolation_blocks_admin_from_other_org_resources()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let org1 = seed_isolated_org_and_login(&app, &db, "xorg1").await?;
    let org2 = seed_isolated_org_and_login(&app, &db, "xorg2").await?;

    // Org 2 Owner creates Space, KB, Table, Conversation, and Provider.
    let space2: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&org2.token),
        Some(&CreateSpaceRequest {
            name: "Org2 Private Space".to_string(),
            slug: None,
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let doc2: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&org2.token),
        Some(&CreateDocumentRequest {
            space_id: space2.id,
            folder_id: None,
            title: "Org2 Secret Blueprint".to_string(),
            content_md: Some("ORG2_PRIVATE_SECRET_KEY_999".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let table2: TableDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&org2.token),
        Some(&CreateTableRequest {
            space_id: space2.id,
            name: "Org2 Ledger".to_string(),
            description: None,
            icon: None,
            fields: None,
            views: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let conv2: ConversationSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&org2.token),
        Some(&CreateConversationRequest {
            space_id: space2.id,
            title: Some("Org2 Board Chat".to_string()),
            agent_name: None,
            agent_color: None,
            provider_id: None,
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let provider2: ProviderSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/providers",
        Some(&org2.token),
        Some(&CreateProviderRequest {
            name: "Org2 Provider".to_string(),
            kind: ProviderKind::OpenaiCompatible,
            base_url: "mock://local".to_string(),
            default_model: "org2-model".to_string(),
            models: None,
            api_key: None,
            clone_secret_from_provider_id: None,
            is_default: Some(true),
            enabled: Some(true),
            extra_headers: None,
            extra_body: None,
            model_overrides: None,
            sort_order: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Org 1 Owner (highest role in Org 1) attacks all Org 2 resources.
    let (st, body) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/spaces/{}", space2.id),
        Some(&org1.token),
        Some(&UpdateSpaceRequest {
            name: Some("Hijacked".to_string()),
            description: None,
            accent_color: None,
        }),
    )
    .await?;
    assert_forbidden_or_not_found(st, "Org1 PATCH Org2 space", &body);

    let (st, body) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/spaces/{}", space2.id),
        Some(&org1.token),
        None,
    )
    .await?;
    assert_forbidden_or_not_found(st, "Org1 DELETE Org2 space", &body);

    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents/{}", doc2.id),
        Some(&org1.token),
        None,
    )
    .await?;
    assert_forbidden_or_not_found(st, "Org1 GET Org2 doc", &body);

    let (st, body) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/kb/documents/{}", doc2.id),
        Some(&org1.token),
        None,
    )
    .await?;
    assert_forbidden_or_not_found(st, "Org1 DELETE Org2 doc", &body);

    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}", table2.table.id),
        Some(&org1.token),
        None,
    )
    .await?;
    assert_forbidden_or_not_found(st, "Org1 GET Org2 table", &body);

    let (st, body) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/tables/{}", table2.table.id),
        Some(&org1.token),
        None,
    )
    .await?;
    assert_forbidden_or_not_found(st, "Org1 DELETE Org2 table", &body);

    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{}", conv2.id),
        Some(&org1.token),
        None,
    )
    .await?;
    assert_forbidden_or_not_found(st, "Org1 GET Org2 conv", &body);

    let (st, body) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/providers/{}", provider2.id),
        Some(&org1.token),
        None,
    )
    .await?;
    assert_forbidden_or_not_found(st, "Org1 DELETE Org2 provider", &body);

    // Org 1 Owner audit logs & global search MUST NOT leak Org 2 data.
    let audit1: Vec<fdbase_proto::dto::audit::AuditLogEntry> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/audit?limit=200",
        Some(&org1.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        audit1.iter().all(|e| e.org_id == org1.org_id),
        "Org1 audit leaked Org2 entries"
    );

    let search1: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/search?q=ORG2_PRIVATE_SECRET_KEY_999",
        Some(&org1.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        search1.hits.is_empty(),
        "Org1 global search leaked Org2 secret: {:?}",
        search1.hits
    );

    cleanup_tenant(&db, &org2, &tmp_dir).await;
    cleanup_tenant(&db, &org1, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn tampered_expired_and_missing_jwt_rejected_with_401()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "jwt").await?;

    // 1. Missing Authorization header -> 401.
    for path in ["/api/v1/auth/me", "/api/v1/spaces"] {
        let (st, _) = send_status::<()>(&app, Method::GET, path, None, None).await?;
        assert_eq!(st, StatusCode::UNAUTHORIZED, "missing auth on {path}");
    }

    // 2. Malformed Authorization headers -> 401.
    for bad_header in ["Bearer ", "Basic abc"] {
        let req = Request::builder()
            .method(Method::GET)
            .uri("/api/v1/auth/me")
            .header(header::AUTHORIZATION, bad_header)
            .body(Body::empty())?;
        let (st, _, _) = send_raw(&app, req).await?;
        assert_eq!(
            st,
            StatusCode::UNAUTHORIZED,
            "malformed header '{bad_header}' must return 401"
        );
    }

    // 3. Tampered payload segment (original signature preserved) -> 401.
    let parts: Vec<&str> = owner.token.split('.').collect();
    assert_eq!(parts.len(), 3, "valid JWT must have 3 dot-separated parts");
    let decoded_payload = URL_SAFE_NO_PAD.decode(parts[1])?;
    let mut claims_val: serde_json::Value = serde_json::from_slice(&decoded_payload)?;
    if let Some(obj) = claims_val.as_object_mut() {
        obj.insert("role".to_string(), json!("superadmin"));
    }
    let tampered_payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims_val)?);
    let tampered_jwt = format!("{}.{}.{}", parts[0], tampered_payload, parts[2]);
    let (st, _) = send_status::<()>(
        &app,
        Method::GET,
        "/api/v1/auth/me",
        Some(&tampered_jwt),
        None,
    )
    .await?;
    assert_eq!(st, StatusCode::UNAUTHORIZED, "tampered JWT must return 401");

    // 4. Forged JWT signed with a different secret -> 401.
    let principal = Principal {
        user_id: owner.user_id,
        org_id: owner.org_id,
        role: Role::Owner,
        email: owner.email.clone(),
        display_name: "Forged Owner".to_string(),
        session_id: SessionId::new(),
    };
    let wrong_vault = MasterVault::from_bytes([0xaa; MASTER_KEY_LEN]);
    let wrong_auth = AuthService::new(db.clone(), wrong_vault, AuditService::new(db.clone()));
    let forged_jwt = wrong_auth.sign_jwt(&principal, Utc::now() + chrono::Duration::hours(1))?;
    let (st, _) = send_status::<()>(
        &app,
        Method::GET,
        "/api/v1/auth/me",
        Some(&forged_jwt),
        None,
    )
    .await?;
    assert_eq!(st, StatusCode::UNAUTHORIZED, "forged JWT must return 401");

    // 5. Expired JWT signed with the real vault key (exp = now - 3600s) -> 401.
    let services = state
        .services
        .as_ref()
        .ok_or("expected initialized services")?;
    let expired_jwt = services
        .core
        .auth
        .sign_jwt(&principal, Utc::now() - chrono::Duration::seconds(3600))?;
    let (st, _) = send_status::<()>(
        &app,
        Method::GET,
        "/api/v1/auth/me",
        Some(&expired_jwt),
        None,
    )
    .await?;
    assert_eq!(st, StatusCode::UNAUTHORIZED, "expired JWT must return 401");

    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn cors_rejects_unknown_origin_and_prefix_spoof_allows_configured_origin()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let config = PlatformConfig::from_lookup(|key| {
        if key == "FDBASE_CORS_ORIGINS" {
            Some("https://trusted.fdbase.example".to_string())
        } else {
            None
        }
    })?;
    let Some((_state, app, _db, tmp_dir)) = build_pg_app_with_config(config).await? else {
        return Ok(());
    };

    // Unknown origin (GET + OPTIONS preflight) -> no ACAO header.
    let (_, headers, _) = send_raw(
        &app,
        Request::builder()
            .method(Method::GET)
            .uri("/healthz")
            .header(header::ORIGIN, "https://evil.example")
            .body(Body::empty())?,
    )
    .await?;
    assert!(
        headers.get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none(),
        "unknown origin GET must not receive ACAO"
    );

    let (_, headers, _) = send_raw(
        &app,
        Request::builder()
            .method(Method::OPTIONS)
            .uri("/api/v1/auth/login")
            .header(header::ORIGIN, "https://evil.example")
            .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
            .body(Body::empty())?,
    )
    .await?;
    assert!(
        headers.get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none(),
        "unknown origin OPTIONS must not receive ACAO"
    );

    // Prefix spoof origin -> no ACAO header.
    let (_, headers, _) = send_raw(
        &app,
        Request::builder()
            .method(Method::GET)
            .uri("/healthz")
            .header(header::ORIGIN, "https://trusted.fdbase.example.evil.com")
            .body(Body::empty())?,
    )
    .await?;
    assert!(
        headers.get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none(),
        "prefix-spoofed origin must not receive ACAO"
    );

    // Configured trusted origin & localhost dev origin -> matching ACAO.
    for allowed in ["https://trusted.fdbase.example", "http://localhost:5173"] {
        let (_, headers, _) = send_raw(
            &app,
            Request::builder()
                .method(Method::GET)
                .uri("/healthz")
                .header(header::ORIGIN, allowed)
                .body(Body::empty())?,
        )
        .await?;
        assert_eq!(
            headers
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some(allowed),
            "allowed origin {allowed} must receive matching ACAO"
        );
    }

    let _ = std::fs::remove_dir_all(tmp_dir);
    Ok(())
}

#[tokio::test]
async fn security_headers_and_spa_html_csp_present() -> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "sechdr").await?;

    // Check API responses (/healthz and authenticated /api/v1/auth/me).
    for (uri, token) in [
        ("/healthz", None),
        ("/api/v1/auth/me", Some(owner.token.as_str())),
    ] {
        let mut builder = Request::builder().method(Method::GET).uri(uri);
        if let Some(tok) = token {
            builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
        }
        let (st, headers, _) = send_raw(&app, builder.body(Body::empty())?).await?;
        assert_eq!(st, StatusCode::OK, "{uri} should return 200");
        assert_eq!(
            headers
                .get(header::X_CONTENT_TYPE_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            headers
                .get(header::X_FRAME_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("DENY")
        );
        assert_eq!(
            headers
                .get(header::REFERRER_POLICY)
                .and_then(|v| v.to_str().ok()),
            Some("no-referrer")
        );
    }

    // Prepare temporary web_dist_dir with index.html and verify SPA CSP on GET /.
    let web_dist_dir: PathBuf =
        std::env::temp_dir().join(format!("fdbase-spa-csp-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&web_dist_dir)?;
    std::fs::write(
        web_dist_dir.join("index.html"),
        "<!doctype html><html><head><title>FDBase Test</title></head><body>OK</body></html>",
    )?;
    let spa_app = build_router(state.with_web_dist_dir(web_dist_dir.clone()));

    let (st, headers, _) = send_raw(
        &spa_app,
        Request::builder()
            .method(Method::GET)
            .uri("/")
            .body(Body::empty())?,
    )
    .await?;
    assert_eq!(st, StatusCode::OK);
    let csp = headers
        .get(header::CONTENT_SECURITY_POLICY)
        .and_then(|v| v.to_str().ok())
        .ok_or("missing content-security-policy header on SPA HTML")?;
    assert!(
        csp.contains("default-src 'self'"),
        "CSP missing default-src 'self': {csp}"
    );
    assert!(
        csp.contains("frame-ancestors 'none'"),
        "CSP missing frame-ancestors 'none': {csp}"
    );
    assert!(
        csp.contains("object-src 'none'"),
        "CSP missing object-src 'none': {csp}"
    );
    assert!(
        !csp.contains("unsafe-eval"),
        "CSP must not allow unsafe-eval: {csp}"
    );

    let _ = std::fs::remove_dir_all(web_dist_dir);
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn netsec_blocks_302_redirect_to_imds_and_loopback() -> Result<(), Box<dyn std::error::Error>>
{
    let client = build_safe_http_client(false, Duration::from_secs(5))?;

    async fn spawn_redirect_server(
        location: String,
    ) -> Result<(String, tokio::task::JoinHandle<()>), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let handle = tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = socket.read(&mut buf).await;
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = socket.write_all(resp.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });
        Ok((format!("http://{addr}/redirect"), handle))
    }

    for target in [
        "http://169.254.169.254/latest/meta-data/",
        "http://127.0.0.1:9/internal",
    ] {
        let (url, handle) = spawn_redirect_server(target.to_string()).await?;
        let res = client.get(&url).send().await;
        let _ = handle.await;

        let Err(err) = res else {
            return Err(format!("302 redirect to '{target}' was NOT blocked!").into());
        };
        assert!(
            err.is_redirect(),
            "expected netsec redirect policy rejection for '{target}', got: {err}"
        );
        assert!(
            !err.is_timeout(),
            "redirect to '{target}' must be rejected immediately, not timed out: {err}"
        );
    }

    // `file:///etc/passwd`: direct validation MUST fail and 302 redirect MUST NOT follow it.
    assert!(
        validate_outbound_url_with_dns("file:///etc/passwd", false).is_err(),
        "file:// URL must be rejected by netsec"
    );
    let (file_url, file_handle) = spawn_redirect_server("file:///etc/passwd".to_string()).await?;
    let file_res = client.get(&file_url).send().await;
    let _ = file_handle.await;
    match file_res {
        Err(err) => {
            assert!(
                err.is_redirect() || err.is_builder(),
                "expected redirect/scheme block for file://, got: {err}"
            );
            assert!(!err.is_timeout());
        }
        Ok(resp) => {
            assert_eq!(
                resp.status(),
                reqwest::StatusCode::FOUND,
                "file:///etc/passwd redirect must never be followed"
            );
            let body = resp.text().await?;
            assert!(
                body.is_empty(),
                "file:///etc/passwd redirect must not return local file content"
            );
        }
    }

    Ok(())
}
