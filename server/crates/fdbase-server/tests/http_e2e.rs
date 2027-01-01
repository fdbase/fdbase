//! End-to-end HTTP + SSE integration tests and 50-concurrent SSE cancellation stress test.

mod common;

use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use common::{
    PG_TEST_LOCK, build_pg_app, build_pg_app_with_registry, cleanup_tenant,
    default_module_registry, seed_isolated_org_and_login, send_json, send_status,
};
use fdbase_core::auth::AuthService;
use fdbase_ext::FdbUri;
use fdbase_platform::PlatformConfig;
use fdbase_proto::dto::approvals::{ApprovalSummary, DecideApprovalRequest};
use fdbase_proto::dto::audit::AuditLogEntry;
use fdbase_proto::dto::auth::{AuthResponse, LoginRequest};
use fdbase_proto::dto::chat::{
    ConversationSummary, CreateConversationRequest, MessageView, SendMessageRequest,
};
use fdbase_proto::dto::gateway::{CreateProviderRequest, ProviderSummary};
use fdbase_proto::dto::kb::{CreateDocumentRequest, DocumentDetail, KbSearchHit};
use fdbase_proto::dto::setup::{SetupInitRequest, SetupInitResponse, SetupStatusResponse};
use fdbase_proto::dto::spaces::{CreateSpaceRequest, SpaceSummary};
use fdbase_proto::dto::tables::{
    BulkImportRecordsRequest, BulkImportRecordsResponse, CreateFieldRequest, CreateRecordRequest,
    CreateTableRequest, QueryRecordsResponse, TableDetail, TableFieldView, TableRecordView,
    TableSummary, UpdateFieldRequest, UpdateRecordRequest, UpdateTableRequest,
};
use fdbase_proto::dto::updater::UpdateCheckResponse;
use fdbase_proto::{
    ApprovalDecision, ApprovalId, ApprovalStatus, FieldType, GlobalSearchResponse, HealthResponse,
    OrgId, ProviderKind, SpaceId, ToolDescriptor, UserId,
};
use fdbase_server::routes::auth::MeResponse;
use futures_util::StreamExt;
use tokio_util::sync::CancellationToken;
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn pg17_http_e2e_full_lifecycle_when_database_url_set()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    // 1. /healthz
    let health: HealthResponse =
        send_json::<(), _>(&app, Method::GET, "/healthz", None, None, StatusCode::OK).await?;
    assert_eq!(health.status, "ok");

    // 2. /api/v1/setup/status & /api/v1/setup/init
    let unique = Uuid::new_v4().simple().to_string();
    let owner_email = format!("http-e2e-{unique}@fdbase.local");
    let owner_pass = "SuperSecureHttpPass123!";

    let setup_status: SetupStatusResponse = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/setup/status",
        None,
        None,
        StatusCode::OK,
    )
    .await?;

    let (org_id, was_uninitialized) = if !setup_status.initialized {
        let init_req = SetupInitRequest {
            site_name: "FDBase HTTP E2E".to_string(),
            admin_email: owner_email.clone(),
            admin_display_name: "HTTP Owner".to_string(),
            admin_password: owner_pass.to_string(),
            default_space_name: "General".to_string(),
        };
        let init_resp: SetupInitResponse = send_json(
            &app,
            Method::POST,
            "/api/v1/setup/init",
            None,
            Some(&init_req),
            StatusCode::CREATED,
        )
        .await?;
        assert!(!init_resp.token.is_empty());

        // Second setup attempt must fail with 409 Conflict
        let (dup_status, _) = send_status(
            &app,
            Method::POST,
            "/api/v1/setup/init",
            None,
            Some(&init_req),
        )
        .await?;
        assert_eq!(dup_status, StatusCode::CONFLICT);
        (init_resp.org.id, true)
    } else {
        // Already initialized: verify setup/init returns 409 Conflict and seed isolated org for E2E
        let dup_req = SetupInitRequest {
            site_name: "Duplicate".to_string(),
            admin_email: format!("dup-{unique}@fdbase.local"),
            admin_display_name: "Dup".to_string(),
            admin_password: owner_pass.to_string(),
            default_space_name: "General".to_string(),
        };
        let (dup_status, _) = send_status(
            &app,
            Method::POST,
            "/api/v1/setup/init",
            None,
            Some(&dup_req),
        )
        .await?;
        assert_eq!(dup_status, StatusCode::CONFLICT);

        let org_id = OrgId::new();
        let user_id = UserId::new();
        let space_id = SpaceId::new();
        let pw_hash = AuthService::hash_password(owner_pass)?;

        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(format!("http-e2e-org-{unique}"))
            .bind("FDBase HTTP E2E")
            .execute(db.pool())
            .await?;
        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role, status) VALUES ($1, $2, $3, $4, $5, 'owner', 'active')",
        )
        .bind(user_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(&owner_email)
        .bind("HTTP Owner")
        .bind(&pw_hash)
        .execute(db.pool())
        .await?;
        sqlx::query(
            "INSERT INTO spaces (id, org_id, slug, name, is_default, created_by) VALUES ($1, $2, 'general', 'General', TRUE, $3)",
        )
        .bind(space_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(user_id.as_uuid())
        .execute(db.pool())
        .await?;
        sqlx::query("INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'admin')")
            .bind(space_id.as_uuid())
            .bind(user_id.as_uuid())
            .execute(db.pool())
            .await?;
        (org_id, false)
    };

    // 3. /api/v1/auth/login -> /api/v1/auth/me
    let login_resp: AuthResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest {
            email: owner_email.clone(),
            password: owner_pass.to_string(),
        }),
        StatusCode::OK,
    )
    .await?;
    let token = login_resp.token.clone();

    let me: MeResponse = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/auth/me",
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(me.user.email, owner_email);
    assert_eq!(me.org.id, org_id);
    let me_raw = serde_json::to_string(&me)?;
    assert!(!me_raw.contains("password_hash"));

    // 4. Create space
    let space: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&token),
        Some(&CreateSpaceRequest {
            slug: Some(format!("ops-{unique}")),
            name: "Operations".to_string(),
            description: Some("Ops workspace".to_string()),
            accent_color: Some("#2563eb".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 5. Create mock provider and verify secret API key is NEVER leaked in JSON
    let secret_api_key = "sk-top-secret-never-return-me";
    let provider: ProviderSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/providers",
        Some(&token),
        Some(&CreateProviderRequest {
            name: "Mock Provider".to_string(),
            kind: ProviderKind::OpenaiCompatible,
            base_url: "mock://http-e2e".to_string(),
            default_model: "mock-gpt".to_string(),
            models: Some(vec!["mock-gpt".to_string()]),
            api_key: Some(secret_api_key.to_string()),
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
    assert!(provider.has_api_key);
    let provider_json = serde_json::to_string(&provider)?;
    assert!(!provider_json.contains(secret_api_key));

    // 6. Create conversation
    let conv: ConversationSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&token),
        Some(&CreateConversationRequest {
            space_id: space.id,
            title: Some("Deploy Control".to_string()),
            agent_name: Some("Ops Agent".to_string()),
            agent_color: None,
            provider_id: Some(provider.id),
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 7. Stream normal message SSE
    let stream_url = format!("/api/v1/conversations/{}/messages/stream", conv.id);
    let (stream_status, stream_bytes) = send_status(
        &app,
        Method::POST,
        &stream_url,
        Some(&token),
        Some(&SendMessageRequest {
            content: "Hello from HTTP E2E".to_string(),
            reply_to_id: None,
            provider_id: None,
            model_override: None,
            referenced_doc_ids: Vec::new(),
            reasoning_effort: None,
        }),
    )
    .await?;
    assert_eq!(stream_status, StatusCode::OK);
    let sse_text = String::from_utf8(stream_bytes)?;
    assert!(sse_text.contains("event: chat"));
    assert!(sse_text.contains("message_started"));
    assert!(sse_text.contains("completed"));

    // 8. Stream `/approve deploy prod` SSE triggering HITL approval
    let (approve_stream_status, approve_stream_bytes) = send_status(
        &app,
        Method::POST,
        &stream_url,
        Some(&token),
        Some(&SendMessageRequest {
            content: "/approve deploy prod".to_string(),
            reply_to_id: None,
            provider_id: None,
            model_override: None,
            referenced_doc_ids: Vec::new(),
            reasoning_effort: None,
        }),
    )
    .await?;
    assert_eq!(approve_stream_status, StatusCode::OK);
    let approve_sse = String::from_utf8(approve_stream_bytes)?;
    assert!(approve_sse.contains("approval_required"));
    assert!(approve_sse.contains("deploy prod"));

    // 9. List conversations verifying pending_approval_count == 1
    let list_conv_url = format!("/api/v1/conversations?space_id={}", space.id);
    let convs: Vec<ConversationSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &list_conv_url,
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    let target_conv = convs
        .iter()
        .find(|c| c.id == conv.id)
        .ok_or("expected created conversation in list")?;
    assert_eq!(target_conv.pending_approval_count, 1);

    // 10. Fetch pending approval, decide it, and verify double-decide returns 409 Conflict
    let approvals: Vec<ApprovalSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/approvals?space_id={}&status=pending", space.id),
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(approvals.len(), 1);
    let approval_id: ApprovalId = approvals[0].id;

    let decide_url = format!("/api/v1/approvals/{approval_id}/decide");
    let decided: ApprovalSummary = send_json(
        &app,
        Method::POST,
        &decide_url,
        Some(&token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("Verified in HTTP E2E".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(decided.status, ApprovalStatus::Approved);

    let (double_decide_status, _) = send_status(
        &app,
        Method::POST,
        &decide_url,
        Some(&token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Reject,
            note: Some("Should conflict".to_string()),
        }),
    )
    .await?;
    assert_eq!(double_decide_status, StatusCode::CONFLICT);

    // 11. Check /api/v1/audit and /api/v1/updater/check
    let audit_entries: Vec<AuditLogEntry> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/audit?limit=20&offset=0",
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(!audit_entries.is_empty());

    let updater_check: UpdateCheckResponse = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/updater/check",
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(updater_check.current_version, "0.1.0");

    // 12. Logout & verify revoked token gets 401 Unauthorized
    let (logout_status, _) = send_status::<()>(
        &app,
        Method::POST,
        "/api/v1/auth/logout",
        Some(&token),
        None,
    )
    .await?;
    assert_eq!(logout_status, StatusCode::NO_CONTENT);

    let (revoked_status, _) =
        send_status::<()>(&app, Method::GET, "/api/v1/auth/me", Some(&token), None).await?;
    assert_eq!(revoked_status, StatusCode::UNAUTHORIZED);

    // Ensure TaskTracker drains cleanly
    state.tracker.close();
    tokio::time::timeout(Duration::from_secs(5), state.tracker.wait()).await?;

    // Clean up test org and temp blob dir
    if was_uninitialized {
        let _ = sqlx::query("DELETE FROM system_settings WHERE key = 'site_name'")
            .execute(db.pool())
            .await;
    }
    let _ = sqlx::query("DELETE FROM llm_usage_ledger WHERE org_id = $1")
        .bind(org_id.as_uuid())
        .execute(db.pool())
        .await;
    let _ = sqlx::query("DELETE FROM orgs WHERE id = $1")
        .bind(org_id.as_uuid())
        .execute(db.pool())
        .await;
    let _ = std::fs::remove_dir_all(&tmp_dir);

    Ok(())
}

#[tokio::test]
async fn pg17_sse_50_concurrent_cancellation_stress_test() -> Result<(), Box<dyn std::error::Error>>
{
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    // Seed isolated org, owner, default space, mock provider, and 50 conversations
    let tenant = seed_isolated_org_and_login(&app, &db, "stress").await?;
    let space_id = tenant.space_id;
    let token = tenant.token.clone();

    let provider: ProviderSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/providers",
        Some(&token),
        Some(&CreateProviderRequest {
            name: "Mock Stress".to_string(),
            kind: ProviderKind::OpenaiCompatible,
            base_url: "mock://stress".to_string(),
            default_model: "mock-gpt".to_string(),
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

    const CONCURRENCY: usize = 50;
    let mut conv_ids = Vec::with_capacity(CONCURRENCY);
    for idx in 0..CONCURRENCY {
        let conv: ConversationSummary = send_json(
            &app,
            Method::POST,
            "/api/v1/conversations",
            Some(&token),
            Some(&CreateConversationRequest {
                space_id,
                title: Some(format!("Stress Conv {idx}")),
                agent_name: None,
                agent_color: None,
                provider_id: Some(provider.id),
                model_override: None,
            }),
            StatusCode::CREATED,
        )
        .await?;
        conv_ids.push(conv.id);
    }

    // Spawn 50 concurrent SSE streaming requests, read 1 frame each, then drop the stream mid-flight!
    let mut handles = Vec::with_capacity(CONCURRENCY);
    for (idx, conv_id) in conv_ids.into_iter().enumerate() {
        let app_clone = app.clone();
        let token_clone = token.clone();
        handles.push(tokio::spawn(async move {
            let uri = format!("/api/v1/conversations/{conv_id}/messages/stream");
            let payload = SendMessageRequest {
                content: format!("Concurrent stress prompt #{idx} with multiple words to stream"),
                reply_to_id: None,
                provider_id: None,
                model_override: None,
                referenced_doc_ids: Vec::new(),
                reasoning_effort: None,
            };
            let req = Request::builder()
                .method(Method::POST)
                .uri(&uri)
                .header(header::AUTHORIZATION, format!("Bearer {token_clone}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(serde_json::to_vec(&payload).unwrap_or_default()))?;
            let resp = app_clone.oneshot(req).await?;
            assert_eq!(resp.status(), StatusCode::OK);

            // Read the first SSE frame so the stream is actively running, then drop it early.
            let mut body_stream = resp.into_body().into_data_stream();
            let _first_frame = body_stream.next().await;
            drop(body_stream);
            Ok::<(), Box<dyn std::error::Error + Send + Sync>>(())
        }));
    }

    for handle in handles {
        handle
            .await
            .map_err(|err| format!("stress task panicked: {err}"))?
            .map_err(|err| format!("stress request failed: {err}"))?;
    }

    // Close tracker and assert ALL 50 background stream tasks drain to 0 cleanly within 5 seconds!
    state.tracker.close();
    tokio::time::timeout(Duration::from_secs(5), state.tracker.wait()).await?;
    assert!(
        state.tracker.is_empty(),
        "expected TaskTracker to drain to 0 active tasks, got {}",
        state.tracker.len()
    );

    cleanup_tenant(&db, &tenant, &tmp_dir).await;

    Ok(())
}

#[tokio::test]
async fn pg17_http_e2e_tables_full_lifecycle_when_database_url_set()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let tenant = seed_isolated_org_and_login(&app, &db, "tables-e2e").await?;
    let space_id = tenant.space_id;
    let token = tenant.token.clone();

    // 1. Create table (with default starter field)
    let created: TableDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&token),
        Some(&CreateTableRequest {
            space_id,
            name: "Project Roadmap".to_string(),
            description: Some("Q4 milestones".to_string()),
            icon: Some("grid".to_string()),
            fields: None,
            views: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let table_id = created.table.id;
    assert_eq!(created.fields.len(), 1);
    assert_eq!(created.fields[0].key, "title");

    // 2. List & update table metadata
    let listed: Vec<TableSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables?space_id={space_id}"),
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, table_id);

    let renamed: TableSummary = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/tables/{table_id}"),
        Some(&token),
        Some(&UpdateTableRequest {
            name: Some("Project Tracker".to_string()),
            description: None,
            icon: None,
            views: None,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(renamed.name, "Project Tracker");

    // 3. Create fields (select + number), update field, and fetch detail
    let status_field: TableFieldView = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/tables/{table_id}/fields"),
        Some(&token),
        Some(&CreateFieldRequest {
            key: Some("status".to_string()),
            name: "Status".to_string(),
            field_type: FieldType::Select,
            required: Some(false),
            options_json: Some(serde_json::json!({ "choices": ["Todo", "In Progress", "Done"] })),
            position: Some(1),
            width_px: Some(150),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let points_field: TableFieldView = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/tables/{table_id}/fields"),
        Some(&token),
        Some(&CreateFieldRequest {
            key: None,
            name: "Story Points".to_string(),
            field_type: FieldType::Number,
            required: Some(false),
            options_json: None,
            position: Some(2),
            width_px: Some(120),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(points_field.key, "fld_story_points");

    let updated_field: TableFieldView = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/tables/{table_id}/fields/{}", status_field.id),
        Some(&token),
        Some(&UpdateFieldRequest {
            width_px: Some(180),
            ..Default::default()
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(updated_field.width_px, 180);

    let detail: TableDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{table_id}"),
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(detail.fields.len(), 3);

    // 4. Create record, reject invalid cell type, patch-merge record
    let rec1: TableRecordView = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/tables/{table_id}/records"),
        Some(&token),
        Some(&CreateRecordRequest {
            data: serde_json::json!({
                "title": "Ship Tables Engine",
                "status": "In Progress",
                "fld_story_points": 8
            }),
            body_markdown: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(rec1.data["status"], "In Progress");

    let (bad_status, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/tables/{table_id}/records"),
        Some(&token),
        Some(&CreateRecordRequest {
            data: serde_json::json!({
                "title": "Bad Row",
                "status": "InvalidChoice"
            }),
            body_markdown: None,
        }),
    )
    .await?;
    assert_eq!(bad_status, StatusCode::BAD_REQUEST);

    let patched: TableRecordView = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/tables/{table_id}/records/{}", rec1.id),
        Some(&token),
        Some(&UpdateRecordRequest {
            data: serde_json::json!({ "status": "Done" }),
            body_markdown: None,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(patched.data["title"], "Ship Tables Engine");
    assert_eq!(patched.data["status"], "Done");

    // 5. Bulk import + query with filter, sort, and search
    let bulk: BulkImportRecordsResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/tables/{table_id}/records/import"),
        Some(&token),
        Some(&BulkImportRecordsRequest {
            records: vec![
                serde_json::json!({ "title": "Build Frontend Grid", "status": "Todo", "fld_story_points": 13 }),
                serde_json::json!({ "title": "Write Docs", "status": "Todo", "fld_story_points": 3 }),
            ],
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(bulk.inserted, 2);

    let queried: QueryRecordsResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{table_id}/records?filter_field=status&filter_value=Todo&sort_field=fld_story_points&sort_dir=asc"),
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(queried.total, 2);
    assert_eq!(queried.records[0].data["fld_story_points"], 3);
    assert_eq!(queried.records[1].data["fld_story_points"], 13);

    // 6. Export CSV
    let (csv_status, csv_bytes) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{table_id}/export.csv"),
        Some(&token),
        None,
    )
    .await?;
    assert_eq!(csv_status, StatusCode::OK);
    let csv_text = String::from_utf8(csv_bytes)?;
    assert!(csv_text.contains("Title,Status,Story Points"));
    assert!(csv_text.contains("Ship Tables Engine,Done,8"));

    // 7. Delete record, delete field, delete table
    let (del_rec_status, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/tables/{table_id}/records/{}", rec1.id),
        Some(&token),
        None,
    )
    .await?;
    assert_eq!(del_rec_status, StatusCode::NO_CONTENT);

    let (del_fld_status, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/tables/{table_id}/fields/{}", points_field.id),
        Some(&token),
        None,
    )
    .await?;
    assert_eq!(del_fld_status, StatusCode::NO_CONTENT);

    let (del_tbl_status, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/tables/{table_id}"),
        Some(&token),
        None,
    )
    .await?;
    assert_eq!(del_tbl_status, StatusCode::NO_CONTENT);

    state.tracker.close();
    tokio::time::timeout(Duration::from_secs(5), state.tracker.wait()).await?;

    cleanup_tenant(&db, &tenant, &tmp_dir).await;

    Ok(())
}

#[tokio::test]
async fn pg17_http_e2e_agent_tools_and_global_search_when_database_url_set()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let tenant = seed_isolated_org_and_login(&app, &db, "tools-e2e").await?;
    let space_id = tenant.space_id;
    let token = tenant.token.clone();

    let provider: ProviderSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/providers",
        Some(&token),
        Some(&CreateProviderRequest {
            name: "Mock Tools Provider".to_string(),
            kind: ProviderKind::OpenaiCompatible,
            base_url: "mock://tools-e2e".to_string(),
            default_model: "mock-gpt".to_string(),
            models: Some(vec!["mock-gpt".to_string()]),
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

    // 1. GET /api/v1/tools lists all 19 built-in tools
    let tools: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/tools",
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    let tool_names: Vec<&str> = tools.iter().map(|t| t.name.as_str()).collect();
    assert_eq!(
        tool_names,
        vec![
            "calendar_create_event",
            "calendar_list_events",
            "collab_list_threads",
            "gitkb_status",
            "gitkb_sync_push",
            "kb_read",
            "kb_search",
            "meetings_create_action_item",
            "meetings_search",
            "ontology_execute_action",
            "ontology_query",
            "projects_batch_transition_tasks",
            "projects_create_task",
            "projects_list_tasks",
            "refinery_search_chunks",
            "table_create_record",
            "table_list",
            "table_query",
            "workflow_trigger",
        ]
    );

    // Seed matching Conversation, KB Document, and Data Table with shared keyword 'nebula'
    let conv: ConversationSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&token),
        Some(&CreateConversationRequest {
            space_id,
            title: Some("Nebula Launch Plan".to_string()),
            agent_name: Some("Agent Runtime".to_string()),
            agent_color: None,
            provider_id: Some(provider.id),
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let doc: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&token),
        Some(&CreateDocumentRequest {
            space_id,
            folder_id: None,
            title: "Nebula Operations Runbook".to_string(),
            content_md: Some("Nebula telemetry guide for FDBase microkernel.".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let table: TableDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&token),
        Some(&CreateTableRequest {
            space_id,
            name: "Nebula Tasks".to_string(),
            description: Some("Tracked Nebula action items".to_string()),
            icon: Some("grid".to_string()),
            fields: None,
            views: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let table_id = table.table.id;

    // 2. GET /api/v1/search?q=nebula returns hits across Conversations, KB, and Tables with valid fdb:// URIs
    let search_resp: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/search?q=nebula&space_id={space_id}&limit=20"),
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(search_resp.query, "nebula");
    assert!(
        search_resp
            .hits
            .iter()
            .any(|h| h.module_id == "chat" && h.id == conv.id.to_string())
    );
    assert!(
        search_resp
            .hits
            .iter()
            .any(|h| h.module_id == "kb" && h.id == doc.id.to_string())
    );
    assert!(
        search_resp
            .hits
            .iter()
            .any(|h| h.module_id == "tables" && h.id == table_id.to_string())
    );
    for hit in &search_resp.hits {
        let parsed = FdbUri::parse(&hit.uri)?;
        assert_eq!(parsed.space_id, space_id);
        assert_eq!(parsed.module, hit.module_id);
        assert_eq!(parsed.kind, hit.kind);
        assert_eq!(parsed.id, hit.id);
    }

    // 3. Chat /tool kb_search executes inline read-only tool & emits tool_started + tool_completed
    let stream_url = format!("/api/v1/conversations/{}/messages/stream", conv.id);
    let (ro_status, ro_bytes) = send_status(
        &app,
        Method::POST,
        &stream_url,
        Some(&token),
        Some(&SendMessageRequest {
            content: r#"/tool kb_search {"query":"Nebula"}"#.to_string(),
            reply_to_id: None,
            provider_id: None,
            model_override: None,
            referenced_doc_ids: Vec::new(),
            reasoning_effort: None,
        }),
    )
    .await?;
    assert_eq!(ro_status, StatusCode::OK);
    let ro_sse = String::from_utf8(ro_bytes)?;
    assert!(ro_sse.contains("\"type\":\"tool_started\""), "sse={ro_sse}");
    assert!(
        ro_sse.contains("\"type\":\"tool_completed\""),
        "sse={ro_sse}"
    );
    assert!(ro_sse.contains("Nebula Operations Runbook"), "sse={ro_sse}");
    assert!(ro_sse.contains("\"type\":\"completed\""), "sse={ro_sse}");

    let msgs_after_ro: Vec<MessageView> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{}/messages?limit=10", conv.id),
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    let assistant_ro = msgs_after_ro
        .last()
        .ok_or("expected assistant message after kb_search")?;
    let tool_calls = assistant_ro
        .metadata_json
        .get("tool_calls")
        .and_then(|v| v.as_array())
        .ok_or("expected metadata_json.tool_calls array")?;
    assert_eq!(tool_calls.len(), 1);
    assert_eq!(tool_calls[0]["tool_name"], "kb_search");

    // 4. Chat /tool table_create_record creates pending HITL approval WITHOUT inserting the row yet
    let write_cmd = format!(
        "/tool table_create_record {{\"table_id\":\"{table_id}\",\"data\":{{\"title\":\"Approved Nebula Row\"}}}}"
    );
    let (wr_status, wr_bytes) = send_status(
        &app,
        Method::POST,
        &stream_url,
        Some(&token),
        Some(&SendMessageRequest {
            content: write_cmd,
            reply_to_id: None,
            provider_id: None,
            model_override: None,
            referenced_doc_ids: Vec::new(),
            reasoning_effort: None,
        }),
    )
    .await?;
    assert_eq!(wr_status, StatusCode::OK);
    let wr_sse = String::from_utf8(wr_bytes)?;
    assert!(
        wr_sse.contains("\"type\":\"approval_required\""),
        "sse={wr_sse}"
    );
    assert!(wr_sse.contains("tool.table_create_record"), "sse={wr_sse}");

    // Verify row does NOT exist yet before approval
    let before_records: QueryRecordsResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{table_id}/records"),
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(before_records.total, 0);

    // Approve the pending tool approval
    let pending_approvals: Vec<ApprovalSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/approvals?space_id={space_id}&status=pending"),
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(pending_approvals.len(), 1);
    let approval_id = pending_approvals[0].id;
    assert_eq!(pending_approvals[0].action_kind, "tool.table_create_record");

    let decided: ApprovalSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{approval_id}/decide"),
        Some(&token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("Approve automated row creation".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(decided.status, ApprovalStatus::Approved);

    // Verify the row ACTUALLY EXISTS now in GET /api/v1/tables/{id}/records
    let after_records: QueryRecordsResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{table_id}/records"),
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(after_records.total, 1);
    assert_eq!(
        after_records.records[0].data["title"],
        "Approved Nebula Row"
    );

    // Verify audit_logs records tool.executed_after_approval
    let audit_entries: Vec<AuditLogEntry> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/audit?limit=20&offset=0",
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        audit_entries
            .iter()
            .any(|e| e.action == "tool.executed_after_approval"
                && e.target_id.as_deref() == Some(approval_id.to_string().as_str())),
        "expected tool.executed_after_approval audit entry, got {audit_entries:?}"
    );

    state.tracker.close();
    tokio::time::timeout(Duration::from_secs(5), state.tracker.wait()).await?;

    cleanup_tenant(&db, &tenant, &tmp_dir).await;

    Ok(())
}

#[tokio::test]
async fn pg17_http_e2e_kb_and_chat_citations_when_database_url_set()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let tenant = seed_isolated_org_and_login(&app, &db, "kb-e2e").await?;
    let space_id = tenant.space_id;
    let token = tenant.token.clone();

    let provider: ProviderSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/providers",
        Some(&token),
        Some(&CreateProviderRequest {
            name: "Mock KB Provider".to_string(),
            kind: ProviderKind::OpenaiCompatible,
            base_url: "mock://kb-e2e".to_string(),
            default_model: "mock-gpt".to_string(),
            models: Some(vec!["mock-gpt".to_string()]),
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

    // 1. Create a KB markdown document
    let doc: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&token),
        Some(&CreateDocumentRequest {
            space_id,
            folder_id: None,
            title: "部署架构说明".to_string(),
            content_md: Some(
                "FDBase Rust microkernel runs on PostgreSQL 17 with 混合全文检索.".to_string(),
            ),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(doc.version, 1);

    // 2. Search via GET /api/v1/kb/search (English + CJK)
    let hits: Vec<KbSearchHit> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/search?q=microkernel&space_id={space_id}&limit=10"),
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].document.id, doc.id);

    // 3. Create conversation and stream message with @ referenced_doc_ids
    let conv: ConversationSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&token),
        Some(&CreateConversationRequest {
            space_id,
            title: Some("KB Citation Chat".to_string()),
            agent_name: Some("KB Copilot".to_string()),
            agent_color: None,
            provider_id: Some(provider.id),
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let stream_url = format!("/api/v1/conversations/{}/messages/stream", conv.id);
    let (stream_status, stream_bytes) = send_status(
        &app,
        Method::POST,
        &stream_url,
        Some(&token),
        Some(&SendMessageRequest {
            content: "Summarize the architecture doc".to_string(),
            reply_to_id: None,
            provider_id: None,
            model_override: None,
            referenced_doc_ids: vec![doc.id],
            reasoning_effort: None,
        }),
    )
    .await?;
    assert_eq!(stream_status, StatusCode::OK);
    let sse_text = String::from_utf8(stream_bytes)?;
    assert!(sse_text.contains("completed"));

    // 4. Verify citations are stored in persisted message metadata_json
    let messages: Vec<MessageView> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{}/messages?limit=20", conv.id),
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(messages.len(), 2);
    for msg in &messages {
        let citations = msg
            .metadata_json
            .get("citations")
            .and_then(|v| v.as_array())
            .ok_or("expected citations array in message metadata_json")?;
        assert_eq!(citations.len(), 1);
        assert_eq!(
            citations[0].get("document_id").and_then(|v| v.as_str()),
            Some(doc.id.to_string().as_str())
        );
        assert_eq!(
            citations[0].get("title").and_then(|v| v.as_str()),
            Some("部署架构说明")
        );
    }

    state.tracker.close();
    tokio::time::timeout(Duration::from_secs(5), state.tracker.wait()).await?;

    cleanup_tenant(&db, &tenant, &tmp_dir).await;

    Ok(())
}

#[tokio::test]
async fn pg17_wire_v2_live_websocket_and_space_delete_hooks_e2e()
-> Result<(), Box<dyn std::error::Error>> {
    use fdbase_ext::{BoxFuture, SpaceDeleteHook, WireFrame, WirePluginInfo};
    use fdbase_proto::sync::LockExt;
    use fdbase_proto::{AppError, Principal};
    use futures_util::SinkExt;
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::Message as WsMessage;

    let _guard = PG_TEST_LOCK.lock().await;

    struct RecordingSpaceDeleteHook {
        id: &'static str,
        deleted_spaces: Arc<std::sync::Mutex<Vec<(&'static str, SpaceId)>>>,
    }

    impl SpaceDeleteHook for RecordingSpaceDeleteHook {
        fn module_id(&self) -> &'static str {
            self.id
        }

        fn on_space_delete<'a>(
            &'a self,
            _principal: &'a Principal,
            space_id: SpaceId,
        ) -> BoxFuture<'a, Result<(), AppError>> {
            let log = Arc::clone(&self.deleted_spaces);
            let id = self.id;
            Box::pin(async move {
                let mut guard = log.locked();
                guard.push((id, space_id));
                Ok(())
            })
        }
    }

    let deleted_log = Arc::new(std::sync::Mutex::new(Vec::new()));
    let mut registry = default_module_registry()?;
    registry.register_space_delete_hook(Arc::new(RecordingSpaceDeleteHook {
        id: "kb",
        deleted_spaces: Arc::clone(&deleted_log),
    }))?;
    registry.register_space_delete_hook(Arc::new(RecordingSpaceDeleteHook {
        id: "tables",
        deleted_spaces: Arc::clone(&deleted_log),
    }))?;

    let shutdown = CancellationToken::new();
    let config = PlatformConfig::from_lookup(|_| None)?;
    let Some((state, app, db, tmp_dir)) =
        build_pg_app_with_registry(config, registry, shutdown.clone()).await?
    else {
        return Ok(());
    };

    let unique = Uuid::new_v4().simple().to_string();
    let tenant = seed_isolated_org_and_login(&app, &db, "wire-e2e").await?;
    let space_id = tenant.space_id;
    let token = tenant.token.clone();

    // 1. Bind a real TCP listener and serve Axum with live WebSocket upgrade support
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let server_shutdown = shutdown.clone();
    let server_app = app.clone();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, server_app)
            .with_graceful_shutdown(server_shutdown.cancelled_owned())
            .await;
    });

    // 2. Connect external plugin over live WebSocket using `?token=`
    let ws_url = format!("ws://{addr}/api/v1/ext/wire/ws?token={token}");
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(&ws_url).await?;

    // 3. Register a custom Wire v2 tool
    let reg = WireFrame::request(
        "reg-1",
        "wire.register",
        serde_json::json!({
            "plugin_id": "weather-ext",
            "version": "2.0.0",
            "tools": [
                {
                    "name": "wire_weather_lookup",
                    "module_id": "weather-ext",
                    "description": "Live weather lookup over Wire v2",
                    "risk_level": "read_only",
                    "parameters_schema": {
                        "type": "object",
                        "properties": { "city": { "type": "string" } },
                        "required": ["city"]
                    }
                }
            ]
        }),
    );
    ws_stream
        .send(WsMessage::Text(serde_json::to_string(&reg)?.into()))
        .await?;

    let ack_msg = tokio::time::timeout(Duration::from_secs(5), ws_stream.next())
        .await?
        .ok_or("expected register ack frame")??;
    let ack_text = ack_msg.into_text()?;
    let ack_frame: WireFrame = serde_json::from_str(&ack_text)?;
    assert!(
        ack_frame.error.is_none(),
        "ack error: {:?}",
        ack_frame.error
    );
    assert_eq!(
        ack_frame
            .result
            .as_ref()
            .and_then(|v| v.get("registered"))
            .and_then(serde_json::Value::as_bool),
        Some(true)
    );

    // 4. Verify GET /api/v1/ext/plugins and GET /api/v1/tools expose the external tool
    let plugins: Vec<WirePluginInfo> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/ext/plugins",
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(plugins.len(), 1);
    assert_eq!(plugins[0].plugin_id, "weather-ext");
    assert_eq!(plugins[0].version, "2.0.0");
    assert_eq!(plugins[0].tools, vec!["wire_weather_lookup"]);

    let tools_before: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/tools",
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        tools_before.iter().any(|t| t.name == "wire_weather_lookup"),
        "expected wire_weather_lookup in GET /api/v1/tools"
    );

    // 5. Invoke the remote tool via ToolRegistry and reply over live WebSocket
    let principal = state
        .require_services()?
        .core
        .auth
        .authenticate_token(&token)
        .await?;
    let tools_reg = Arc::clone(&state.require_services()?.tools);
    let invoke_handle = tokio::spawn(async move {
        tools_reg
            .execute_read_only(
                "wire_weather_lookup",
                &principal,
                space_id,
                serde_json::json!({"city": "Tokyo"}),
            )
            .await
    });

    let invoke_msg = tokio::time::timeout(Duration::from_secs(5), ws_stream.next())
        .await?
        .ok_or("expected tool.invoke frame")??;
    let invoke_frame: WireFrame = serde_json::from_str(&invoke_msg.into_text()?)?;
    assert_eq!(invoke_frame.method.as_deref(), Some("tool.invoke"));
    let corr_id = invoke_frame.id.ok_or("expected correlation id")?;
    assert_eq!(
        invoke_frame
            .params
            .as_ref()
            .and_then(|p| p.get("arguments"))
            .and_then(|a| a.get("city"))
            .and_then(serde_json::Value::as_str),
        Some("Tokyo")
    );

    let reply = WireFrame::request(
        corr_id,
        "tool.result",
        serde_json::json!({
            "tool_name": "wire_weather_lookup",
            "ok": true,
            "summary": "Tokyo is 22C sunny",
            "result_json": {"city": "Tokyo", "temp_c": 22}
        }),
    );
    ws_stream
        .send(WsMessage::Text(serde_json::to_string(&reply)?.into()))
        .await?;

    let tool_output = invoke_handle.await??;
    assert!(tool_output.ok);
    assert_eq!(tool_output.summary, "Tokyo is 22C sunny");
    assert_eq!(tool_output.result_json["temp_c"], 22);

    // 6. Disconnect WebSocket and verify zero-zombie automatic tool cleanup
    ws_stream.close(None).await?;
    drop(ws_stream);

    let mut cleaned_up = false;
    for _ in 0..40 {
        let tools_after: Vec<ToolDescriptor> = send_json::<(), _>(
            &app,
            Method::GET,
            "/api/v1/tools",
            Some(&token),
            None,
            StatusCode::OK,
        )
        .await?;
        let plugins_after: Vec<WirePluginInfo> = send_json::<(), _>(
            &app,
            Method::GET,
            "/api/v1/ext/plugins",
            Some(&token),
            None,
            StatusCode::OK,
        )
        .await?;
        if !tools_after.iter().any(|t| t.name == "wire_weather_lookup") && plugins_after.is_empty()
        {
            cleaned_up = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        cleaned_up,
        "expected wire_weather_lookup and plugin entry to vanish after WebSocket disconnect"
    );

    // 7. Create a non-default space, delete it via DELETE /api/v1/spaces/{id}, and verify LIFO hooks ran
    let extra_space: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&token),
        Some(&CreateSpaceRequest {
            slug: Some(format!("cleanup-{unique}")),
            name: "Cleanup Space".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let (del_status, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/spaces/{}", extra_space.id),
        Some(&token),
        None,
    )
    .await?;
    assert_eq!(del_status, StatusCode::NO_CONTENT);

    let recorded = deleted_log.locked().clone();
    assert_eq!(
        recorded,
        vec![("tables", extra_space.id), ("kb", extra_space.id)]
    );

    // Shut down live server cleanly
    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;

    cleanup_tenant(&db, &tenant, &tmp_dir).await;

    Ok(())
}

#[tokio::test]
async fn pg17_compat_handshake_pair_codes_web_ticket_and_compute_nodes_ws()
-> Result<(), Box<dyn std::error::Error>> {
    use axum::body::to_bytes;
    use fdbase_proto::dto::compat::{
        ClientCapabilitiesResponse, ComputeNodeHeartbeatRequest, ComputeNodeHeartbeatResponse,
        PairCodeCreateResponse, PairCodeRedeemRequest, PairCodeRedeemResponse,
        ShellBootstrapResponse, WebTicketCreateResponse, WebTicketRedeemRequest,
        WebTicketRedeemResponse,
    };
    use fdbase_proto::dto::plugins::{CORE_PLUGIN_TABLES, UpdatePluginStateRequest};
    use futures_util::SinkExt;
    use serde_json::{Value, json};
    use tokio_tungstenite::tungstenite::Message as WsMessage;

    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "compat").await?;
    let token = tenant.token.clone();

    // 1. /api/v1/capabilities with compatible client headers + space plugin toggle
    let _ = send_json::<_, Value>(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_TABLES.to_string(),
            space_id: Some(tenant.space_id),
            enabled: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;

    let ok_req = Request::builder()
        .method(Method::GET)
        .uri(format!("/api/v1/capabilities?space_id={}", tenant.space_id))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header("x-client-platform", "ios")
        .header("x-client-version", "0.1.0")
        .body(Body::empty())?;
    let ok_resp = app.clone().oneshot(ok_req).await?;
    assert_eq!(ok_resp.status(), StatusCode::OK);
    assert_eq!(
        ok_resp
            .headers()
            .get("x-fdbase-client-compatible")
            .and_then(|v| v.to_str().ok()),
        Some("true")
    );
    let ok_caps: ClientCapabilitiesResponse =
        serde_json::from_slice(&to_bytes(ok_resp.into_body(), 1024 * 1024).await?)?;
    assert_eq!(ok_caps.api_version, "v1");
    assert_eq!(ok_caps.min_client_version.ios, "0.1.0");
    assert!(ok_caps.client_compatible);
    assert!(!ok_caps.update_required);
    assert_eq!(ok_caps.required_min_version, None);
    assert!(
        !ok_caps
            .enabled_plugins
            .contains(&CORE_PLUGIN_TABLES.to_string())
    );

    // Outdated client version flags update_required cleanly
    let old_req = Request::builder()
        .method(Method::GET)
        .uri("/api/v1/capabilities")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header("x-client-platform", "ios")
        .header("x-client-version", "0.0.9")
        .body(Body::empty())?;
    let old_resp = app.clone().oneshot(old_req).await?;
    assert_eq!(old_resp.status(), StatusCode::OK);
    assert_eq!(
        old_resp
            .headers()
            .get("x-fdbase-client-compatible")
            .and_then(|v| v.to_str().ok()),
        Some("false")
    );
    let old_caps: ClientCapabilitiesResponse =
        serde_json::from_slice(&to_bytes(old_resp.into_body(), 1024 * 1024).await?)?;
    assert!(!old_caps.client_compatible);
    assert!(old_caps.update_required);
    assert_eq!(old_caps.required_min_version.as_deref(), Some("0.1.0"));

    // Unreadable dev client version must never lock out development builds
    let dev_req = Request::builder()
        .method(Method::GET)
        .uri("/api/v1/capabilities")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header("x-client-platform", "desktop")
        .header("x-client-version", "dev-local")
        .body(Body::empty())?;
    let dev_resp = app.clone().oneshot(dev_req).await?;
    assert_eq!(dev_resp.status(), StatusCode::OK);
    let dev_caps: ClientCapabilitiesResponse =
        serde_json::from_slice(&to_bytes(dev_resp.into_body(), 1024 * 1024).await?)?;
    assert!(dev_caps.client_compatible);
    assert!(!dev_caps.update_required);

    // 2. /api/v1/shell/bootstrap unified payload
    let bootstrap: ShellBootstrapResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/shell/bootstrap?space_id={}", tenant.space_id),
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(bootstrap.user.id, tenant.user_id);
    assert_eq!(bootstrap.org.id, tenant.org_id);
    assert!(bootstrap.spaces.iter().any(|s| s.id == tenant.space_id));
    assert_eq!(bootstrap.capabilities.api_version, "v1");
    assert!(!bootstrap.enabled_plugins.is_empty());

    // 3. Pair-code create -> redeem -> immediate replay rejection (401)
    let pair_created: PairCodeCreateResponse = send_json::<(), _>(
        &app,
        Method::POST,
        "/api/v1/auth/pair-codes",
        Some(&token),
        None,
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(pair_created.ttl_seconds, 120);
    assert!(pair_created.code.starts_with("fdb_pc_"));

    let pair_redeemed: PairCodeRedeemResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/pair-codes/redeem",
        None,
        Some(&PairCodeRedeemRequest {
            code: pair_created.code.clone(),
            device_name: Some("MacBook Pro".to_string()),
            platform: Some("desktop".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(pair_redeemed.user.id, tenant.user_id);
    assert!(!pair_redeemed.token.is_empty());

    let paired_me: MeResponse = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/auth/me",
        Some(&pair_redeemed.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(paired_me.user.id, tenant.user_id);

    let (pair_replay_status, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/auth/pair-codes/redeem",
        None,
        Some(&PairCodeRedeemRequest {
            code: pair_created.code.clone(),
            device_name: None,
            platform: None,
        }),
    )
    .await?;
    assert_eq!(pair_replay_status, StatusCode::UNAUTHORIZED);

    // 4. Web-ticket create -> redeem -> immediate replay rejection (401)
    let ticket_created: WebTicketCreateResponse = send_json::<(), _>(
        &app,
        Method::POST,
        "/api/v1/auth/web-ticket",
        Some(&token),
        None,
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(ticket_created.ttl_seconds, 120);
    assert!(ticket_created.ticket.starts_with("fdb_wt_"));

    let ticket_redeemed: WebTicketRedeemResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/web-ticket/redeem",
        None,
        Some(&WebTicketRedeemRequest {
            ticket: ticket_created.ticket.clone(),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(ticket_redeemed.user.id, tenant.user_id);

    let ticket_me: MeResponse = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/auth/me",
        Some(&ticket_redeemed.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(ticket_me.user.id, tenant.user_id);

    let (ticket_replay_status, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/auth/web-ticket/redeem",
        None,
        Some(&WebTicketRedeemRequest {
            ticket: ticket_created.ticket.clone(),
        }),
    )
    .await?;
    assert_eq!(ticket_replay_status, StatusCode::UNAUTHORIZED);

    // 5. Compute-node HTTP heartbeat + invalid slug rejection
    let hb_resp: ComputeNodeHeartbeatResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/compute-nodes/heartbeat",
        Some(&token),
        Some(&ComputeNodeHeartbeatRequest {
            slug: "Mac-Studio-01".to_string(),
            name: Some("Mac Studio".to_string()),
            kind: Some("desktop_local".to_string()),
            protocol_version: Some("1.0".to_string()),
            max_slots: 4,
            active_slots: 1,
            capabilities: vec!["local_files".to_string(), "local_llm".to_string()],
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(hb_resp.slug, "mac-studio-01");
    assert_eq!(hb_resp.org_id, tenant.org_id);
    assert_eq!(hb_resp.status, "online");
    assert_eq!(hb_resp.protocol_version, "1.0");
    assert_eq!(hb_resp.heartbeat_interval_secs, 30);

    let (bad_slug_status, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/compute-nodes/heartbeat",
        Some(&token),
        Some(&ComputeNodeHeartbeatRequest {
            slug: "../etc/passwd".to_string(),
            name: None,
            kind: None,
            protocol_version: None,
            max_slots: 1,
            active_slots: 0,
            capabilities: Vec::new(),
        }),
    )
    .await?;
    assert_eq!(bad_slug_status, StatusCode::BAD_REQUEST);

    // 6. Compute-node authenticated JSON-RPC 2.0 WebSocket bridge
    let (unauth_ws_status, _) = send_status::<()>(
        &app,
        Method::GET,
        "/api/v1/compute-nodes/mac-studio-01/ws",
        None,
        None,
    )
    .await?;
    assert_eq!(unauth_ws_status, StatusCode::UNAUTHORIZED);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let shutdown = state.shutdown.clone();
    let server_router = app.clone();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, server_router)
            .with_graceful_shutdown(shutdown.cancelled_owned())
            .await;
    });

    let ws_url = format!("ws://{addr}/api/v1/compute-nodes/mac-studio-01/ws?token={token}");
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(&ws_url).await?;

    // node.register_capabilities
    ws_stream
        .send(WsMessage::Text(
            json!({
                "jsonrpc": "2.0",
                "id": "cap-1",
                "method": "node.register_capabilities",
                "params": {
                    "slug": "mac-studio-01",
                    "capabilities": { "tags": ["local_files", "local_llm"] }
                }
            })
            .to_string()
            .into(),
        ))
        .await?;
    let cap_msg = tokio::time::timeout(Duration::from_secs(5), ws_stream.next())
        .await?
        .ok_or("missing register_capabilities ack")??;
    let cap_val: Value = serde_json::from_str(&cap_msg.into_text()?)?;
    assert_eq!(cap_val["id"], "cap-1");
    assert_eq!(cap_val["result"]["ok"], true);
    assert_eq!(cap_val["result"]["slug"], "mac-studio-01");

    // heartbeat
    ws_stream
        .send(WsMessage::Text(
            json!({ "jsonrpc": "2.0", "id": 2, "method": "heartbeat", "params": {} })
                .to_string()
                .into(),
        ))
        .await?;
    let hb_msg = tokio::time::timeout(Duration::from_secs(5), ws_stream.next())
        .await?
        .ok_or("missing heartbeat ack")??;
    let hb_val: Value = serde_json::from_str(&hb_msg.into_text()?)?;
    assert_eq!(hb_val["id"], 2);
    assert_eq!(hb_val["result"]["ok"], true);
    assert_eq!(hb_val["result"]["status"], "online");

    // ping
    ws_stream
        .send(WsMessage::Text(
            json!({ "jsonrpc": "2.0", "id": 3, "method": "ping" })
                .to_string()
                .into(),
        ))
        .await?;
    let ping_msg = tokio::time::timeout(Duration::from_secs(5), ws_stream.next())
        .await?
        .ok_or("missing ping ack")??;
    let ping_val: Value = serde_json::from_str(&ping_msg.into_text()?)?;
    assert_eq!(ping_val["id"], 3);
    assert_eq!(ping_val["result"]["pong"], true);

    // echo
    ws_stream
        .send(WsMessage::Text(
            json!({ "jsonrpc": "2.0", "id": "echo-1", "method": "echo", "params": { "msg": "hello" } })
                .to_string()
                .into(),
        ))
        .await?;
    let echo_msg = tokio::time::timeout(Duration::from_secs(5), ws_stream.next())
        .await?
        .ok_or("missing echo ack")??;
    let echo_val: Value = serde_json::from_str(&echo_msg.into_text()?)?;
    assert_eq!(echo_val["id"], "echo-1");
    assert_eq!(echo_val["result"]["echo"]["msg"], "hello");

    // unknown method -> -32601
    ws_stream
        .send(WsMessage::Text(
            json!({ "jsonrpc": "2.0", "id": 99, "method": "no.such.method" })
                .to_string()
                .into(),
        ))
        .await?;
    let err_msg = tokio::time::timeout(Duration::from_secs(5), ws_stream.next())
        .await?
        .ok_or("missing error ack")??;
    let err_val: Value = serde_json::from_str(&err_msg.into_text()?)?;
    assert_eq!(err_val["id"], 99);
    assert_eq!(err_val["error"]["code"], -32601);

    ws_stream.close(None).await?;
    drop(ws_stream);

    state.shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;
    cleanup_tenant(&db, &tenant, &tmp_dir).await;

    Ok(())
}
