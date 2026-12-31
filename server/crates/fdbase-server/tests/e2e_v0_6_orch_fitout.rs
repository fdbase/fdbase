//! PostgreSQL 17 integration & security red-team E2E test suite for v0.6 orchestration and fitout
//! (`e2e_v0_6_orch_fitout`).
//!
//! Covers:
//! 1. Fitout v1.0 -> L5 tenant overlay -> L4 vendor v1.1 upgrade preserving L5 customizations,
//!    revision history, and negative security checks (CSS injection & leaked plaintext secrets).
//! 2. Connector inbound sync, HITL-gated outbound writeback, dual-vector antiloop blocking without
//!    cursor corruption, and per-connector RPM rate limiting.
//! 3. Channel bindings with Vault-encrypted signing secrets (zero plaintext in API/PG17), compact
//!    `<= 32B` `imcard` callback tokens, HMAC-SHA256 / timestamp / oversized-token / nonce-replay
//!    red-team checks, and end-to-end L1 HITL approval resolution.
//! 4. DevStudio 4-kind diagnostic probes (zero `test_secret` leakage), Viewer & cross-space RBAC,
//!    lossless `core.connectors` / `core.channels` / `core.devstudio` plugin toggles, and cascading
//!    `DELETE /api/v1/spaces/{id}` cleanup across all 9 new PostgreSQL 17 tables.

mod common;

use std::collections::BTreeMap;

use axum::http::{Method, StatusCode};
use chrono::Utc;
use fdbase_core::auth::AuthService;
use fdbase_mod_channels::sign_card_callback;
use fdbase_mod_devstudio::sign_webhook_payload;
use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest, DecideApprovalRequest};
use fdbase_proto::dto::auth::{AuthResponse, LoginRequest};
use fdbase_proto::dto::channels::{
    ChannelBindingSummary, ChannelImCardCallbackRequest, ChannelImCardCallbackResponse,
    ChannelImCardSummary, CreateChannelBindingRequest, SendChannelImCardRequest,
};
use fdbase_proto::dto::connectors::{
    ConnectorInboundSyncRequest, ConnectorSummary, ConnectorSyncResult, ConnectorSyncRunSummary,
    ConnectorWritebackRequest, CreateConnectorRequest,
};
use fdbase_proto::dto::devstudio::{DevStudioProbeSummary, RunDevStudioProbeRequest};
use fdbase_proto::dto::plugins::{
    CORE_PLUGIN_CHANNELS, CORE_PLUGIN_CONNECTORS, CORE_PLUGIN_DEVSTUDIO, PluginSummary,
    UpdatePluginStateRequest,
};
use fdbase_proto::dto::spaces::{CreateSpaceRequest, SpaceSummary};
use fdbase_proto::{
    ApplyOverlayPatchRequest, ApprovalDecision, ApprovalRiskLevel, ApprovalStatus,
    ChannelCardStatus, ChannelProviderKind, ConnectorSyncStatus, ErrorBody, FitoutAssetKind,
    FitoutInstallStatus, FitoutInstallSummary, FitoutManifestSpec, ImportFitoutRequest,
    OverlayLayerKind, OverlayRevisionSummary, OverlayUpgradeResult, UserId,
};
use serde_json::json;
use uuid::Uuid;

use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};

#[tokio::test]
async fn e2e_v0_6_fitout_v1_0_l5_tenant_upgrade_v1_1_preserves_l5()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "fitout-l5").await?;

    // 1. Import fitout v1.0 with valid OKLCH token and baseline config
    let mut theme_tokens = BTreeMap::new();
    theme_tokens.insert(
        "--brand-accent".to_string(),
        "oklch(0.62 0.16 255)".to_string(),
    );

    let imported: FitoutInstallSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/fitout/import",
        Some(&tenant.token),
        Some(&ImportFitoutRequest {
            space_id: tenant.space_id,
            manifest: FitoutManifestSpec {
                pack_id: "vendor.sales.fitout".to_string(),
                name: "Sales Ops Fitout".to_string(),
                version: "1.0.0".to_string(),
                asset_kind: FitoutAssetKind::Fitout,
                requires_plugins: vec![],
                theme_tokens,
                config_json: json!({
                    "tables": {
                        "deals": {
                            "stage": "string"
                        }
                    },
                    "prompts": {
                        "sales_coach": "Vendor v1.0 prompt"
                    },
                    "workflows": {
                        "lead_intake": {
                            "enabled": true
                        }
                    }
                }),
            },
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(imported.version, "1.0.0");
    assert_eq!(imported.status, FitoutInstallStatus::Installed);
    assert_eq!(
        imported.effective_json["prompts"]["sales_coach"],
        json!("Vendor v1.0 prompt")
    );

    // 2. Tenant applies L5 customization
    let l5_result: OverlayUpgradeResult = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/fitout/installs/{}/overlay", imported.id),
        Some(&tenant.token),
        Some(&ApplyOverlayPatchRequest {
            layer: OverlayLayerKind::L5Tenant,
            version_tag: "tenant-1".to_string(),
            patch_json: json!({
                "prompts": {
                    "sales_coach": "Tenant Custom L5 Prompt"
                },
                "tables": {
                    "deals": {
                        "tenant_custom_field": "vip_tier"
                    }
                }
            }),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        l5_result.install.effective_json["prompts"]["sales_coach"],
        json!("Tenant Custom L5 Prompt")
    );
    assert_eq!(
        l5_result.install.effective_json["tables"]["deals"]["tenant_custom_field"],
        json!("vip_tier")
    );

    // 3. Vendor upgrades to v1.1.0 adding new fields and attempting to overwrite prompts.sales_coach
    let upgrade: OverlayUpgradeResult = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/fitout/installs/{}/overlay", imported.id),
        Some(&tenant.token),
        Some(&ApplyOverlayPatchRequest {
            layer: OverlayLayerKind::L4Vendor,
            version_tag: "1.1.0".to_string(),
            patch_json: json!({
                "tables": {
                    "shipments": {
                        "tracking_no": "string"
                    }
                },
                "rules": {
                    "compliance_v2": true
                },
                "prompts": {
                    "sales_coach": "Vendor v1.1 prompt"
                }
            }),
        }),
        StatusCode::OK,
    )
    .await?;

    assert_eq!(upgrade.version_before, "1.0.0");
    assert_eq!(upgrade.version_after, "1.1.0");
    assert_eq!(upgrade.install.status, FitoutInstallStatus::Upgraded);
    assert_eq!(
        upgrade.install.effective_json["tables"]["shipments"]["tracking_no"],
        json!("string")
    );
    assert_eq!(
        upgrade.install.effective_json["rules"]["compliance_v2"],
        json!(true)
    );
    // L5 tenant customizations MUST be 100% preserved
    assert_eq!(
        upgrade.install.effective_json["prompts"]["sales_coach"],
        json!("Tenant Custom L5 Prompt")
    );
    assert_eq!(
        upgrade.install.effective_json["tables"]["deals"]["tenant_custom_field"],
        json!("vip_tier")
    );

    // 4. Verify all 3 revisions are recorded
    let revisions: Vec<OverlayRevisionSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/fitout/installs/{}/revisions", imported.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(revisions.len(), 3);

    // 5. Negative security check: CSS injection in theme_tokens -> 400 Bad Request
    let mut bad_tokens = BTreeMap::new();
    bad_tokens.insert(
        "--brand-accent".to_string(),
        "url(javascript:alert(1))".to_string(),
    );
    let (css_status, css_body) = send_status(
        &app,
        Method::POST,
        "/api/v1/fitout/import",
        Some(&tenant.token),
        Some(&ImportFitoutRequest {
            space_id: tenant.space_id,
            manifest: FitoutManifestSpec {
                pack_id: "vendor.malicious.theme".to_string(),
                name: "Malicious Theme".to_string(),
                version: "1.0.0".to_string(),
                asset_kind: FitoutAssetKind::Theme,
                requires_plugins: vec![],
                theme_tokens: bad_tokens,
                config_json: json!({}),
            },
        }),
    )
    .await?;
    assert_eq!(
        css_status,
        StatusCode::BAD_REQUEST,
        "expected 400 for CSS injection, body={}",
        String::from_utf8_lossy(&css_body)
    );

    // 6. Negative security check: leaked sk-secret-token in overlay patch_json -> 400 Bad Request
    let (secret_status, secret_body) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/fitout/installs/{}/overlay", imported.id),
        Some(&tenant.token),
        Some(&ApplyOverlayPatchRequest {
            layer: OverlayLayerKind::L5Tenant,
            version_tag: "tenant-leak".to_string(),
            patch_json: json!({
                "credentials": {
                    "api_key": "sk-secret-token-1234567890abcdef"
                }
            }),
        }),
    )
    .await?;
    assert_eq!(
        secret_status,
        StatusCode::BAD_REQUEST,
        "expected 400 for leaked secret token, body={}",
        String::from_utf8_lossy(&secret_body)
    );

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn e2e_v0_6_connector_antiloop_rate_limit_and_hitl_writeback()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "conn-e2e").await?;

    // 1. Create connector with rate_limit_rpm=100 and HITL writeback approval enabled
    let connector: ConnectorSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/connectors",
        Some(&tenant.token),
        Some(&CreateConnectorRequest {
            space_id: tenant.space_id,
            name: "CRM Bi-Directional Sync".to_string(),
            connector_kind: "crm_webhook".to_string(),
            plugin_id: CORE_PLUGIN_CONNECTORS.to_string(),
            rate_limit_rpm: Some(100),
            require_writeback_approval: Some(true),
            config_json: Some(json!({ "endpoint": "https://crm.example.com/api" })),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(connector.rate_limit_rpm, 100);
    assert!(connector.require_writeback_approval);

    // 2. Normal inbound sync -> Succeeded, antiloop_blocked=false, cursor updated to {"seq": 10}
    let inbound_ok: ConnectorSyncResult = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connectors/{}/inbound", connector.id),
        Some(&tenant.token),
        Some(&ConnectorInboundSyncRequest {
            idempotency_key: "in-batch-1".to_string(),
            origin_echo: None,
            next_cursor_json: Some(json!({ "seq": 10 })),
            records_json: vec![json!({ "id": "deal-1" }), json!({ "id": "deal-2" })],
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(inbound_ok.run.status, ConnectorSyncStatus::Succeeded);
    assert!(!inbound_ok.antiloop_blocked);
    assert_eq!(inbound_ok.run.records_processed, 2);
    assert_eq!(inbound_ok.connector.cursor_json, json!({ "seq": 10 }));

    // 3. Outbound writeback -> requires_approval=true, approval_id & outbound_echo_token present
    let writeback: ConnectorSyncResult = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connectors/{}/writeback", connector.id),
        Some(&tenant.token),
        Some(&ConnectorWritebackRequest {
            idempotency_key: "wb-1".to_string(),
            target_external_id: "crm-deal-101".to_string(),
            payload_json: json!({ "stage": "closed_won" }),
            note: Some("Sync closed deal".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(writeback.requires_approval);
    let approval_id = writeback
        .approval_id
        .ok_or("expected writeback approval_id to be Some")?;
    let outbound_echo_token = writeback
        .outbound_echo_token
        .clone()
        .ok_or("expected writeback outbound_echo_token to be Some")?;
    assert_eq!(writeback.run.status, ConnectorSyncStatus::PendingApproval);

    // 4. Approve via L1 HITL -> verify connector run transitions to Succeeded
    let approved: ApprovalSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{approval_id}/decide"),
        Some(&tenant.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("Approved writeback".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(approved.status, ApprovalStatus::Approved);

    let runs: Vec<ConnectorSyncRunSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/connectors/{}/runs", connector.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let wb_run = runs
        .iter()
        .find(|r| r.id == writeback.run.id)
        .ok_or("expected writeback run in GET /api/v1/connectors/{id}/runs")?;
    assert_eq!(wb_run.status, ConnectorSyncStatus::Succeeded);

    // 5. Antiloop vector 1: literal "origin_echo" marker -> BlockedAntiloop, cursor unchanged
    let echo_static: ConnectorSyncResult = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connectors/{}/inbound", connector.id),
        Some(&tenant.token),
        Some(&ConnectorInboundSyncRequest {
            idempotency_key: "in-echo-static".to_string(),
            origin_echo: Some("origin_echo".to_string()),
            next_cursor_json: Some(json!({ "seq": 99 })),
            records_json: vec![json!({ "id": "loop-1" })],
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(echo_static.antiloop_blocked);
    assert_eq!(echo_static.run.status, ConnectorSyncStatus::BlockedAntiloop);
    assert_eq!(echo_static.run.records_processed, 0);
    assert_eq!(echo_static.connector.cursor_json, json!({ "seq": 10 }));

    // 6. Antiloop vector 2: echoed outbound_echo_token -> BlockedAntiloop, cursor unchanged
    let echo_token: ConnectorSyncResult = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connectors/{}/inbound", connector.id),
        Some(&tenant.token),
        Some(&ConnectorInboundSyncRequest {
            idempotency_key: "in-echo-token".to_string(),
            origin_echo: Some(outbound_echo_token),
            next_cursor_json: Some(json!({ "seq": 100 })),
            records_json: vec![json!({ "id": "loop-2" })],
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(echo_token.antiloop_blocked);
    assert_eq!(echo_token.run.status, ConnectorSyncStatus::BlockedAntiloop);
    assert_eq!(echo_token.run.records_processed, 0);
    assert_eq!(echo_token.connector.cursor_json, json!({ "seq": 10 }));

    // 7. Rate limit: 2nd connector with rate_limit_rpm=1 -> 1st succeeds, 2nd rate-limited
    let rl_connector: ConnectorSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/connectors",
        Some(&tenant.token),
        Some(&CreateConnectorRequest {
            space_id: tenant.space_id,
            name: "Strict RPM Connector".to_string(),
            connector_kind: "erp_sync".to_string(),
            plugin_id: CORE_PLUGIN_CONNECTORS.to_string(),
            rate_limit_rpm: Some(1),
            require_writeback_approval: Some(false),
            config_json: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let rl_first: ConnectorSyncResult = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connectors/{}/inbound", rl_connector.id),
        Some(&tenant.token),
        Some(&ConnectorInboundSyncRequest {
            idempotency_key: "rl-1".to_string(),
            origin_echo: None,
            next_cursor_json: Some(json!({ "seq": 1 })),
            records_json: vec![json!({ "id": "ok-1" })],
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(!rl_first.rate_limited);
    assert_eq!(rl_first.run.status, ConnectorSyncStatus::Succeeded);

    let rl_second: ConnectorSyncResult = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connectors/{}/inbound", rl_connector.id),
        Some(&tenant.token),
        Some(&ConnectorInboundSyncRequest {
            idempotency_key: "rl-2".to_string(),
            origin_echo: None,
            next_cursor_json: Some(json!({ "seq": 2 })),
            records_json: vec![json!({ "id": "throttled-2" })],
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(rl_second.rate_limited);
    assert_eq!(rl_second.run.status, ConnectorSyncStatus::RateLimited);

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn e2e_v0_6_channels_imcard_hmac_antireplay_and_hitl_approval()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "chan-imcard").await?;

    let raw_secret = "chan_secret_xyz_99";

    // 1. Create Feishu binding with signing_secret -> zero plaintext in response JSON and PG17
    let (create_status, create_bytes) = send_status(
        &app,
        Method::POST,
        "/api/v1/channels/bindings",
        Some(&tenant.token),
        Some(&CreateChannelBindingRequest {
            space_id: tenant.space_id,
            provider_kind: ChannelProviderKind::Feishu,
            display_name: "Ops Approval Channel".to_string(),
            external_chat_id: "oc_feishu_ops_001".to_string(),
            conversation_id: None,
            signing_secret: Some(raw_secret.to_string()),
        }),
    )
    .await?;
    assert_eq!(create_status, StatusCode::CREATED);
    let create_text = String::from_utf8_lossy(&create_bytes);
    assert!(
        !create_text.contains(raw_secret),
        "plaintext signing_secret leaked in channel binding response"
    );
    let binding: ChannelBindingSummary = serde_json::from_slice(&create_bytes)?;
    assert!(binding.has_signing_secret);

    let pg_row_text: String = sqlx::query_scalar(
        "SELECT row_to_json(cb)::text FROM channel_bindings cb WHERE cb.id = $1",
    )
    .bind(binding.id.as_uuid())
    .fetch_one(db.pool())
    .await?;
    assert!(
        !pg_row_text.contains(raw_secret),
        "SECURITY VIOLATION: plaintext signing_secret found in PG17 channel_bindings"
    );

    // 2. Create pending L1 HITL approval and issue compact <= 32B interactive card
    let approval: ApprovalSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/approvals",
        Some(&tenant.token),
        Some(&CreateApprovalRequest {
            space_id: tenant.space_id,
            conversation_id: None,
            action_kind: "deploy.release".to_string(),
            title: "Approve Release v0.6".to_string(),
            summary: "Promote v0.6 release candidate to production".to_string(),
            payload_json: Some(json!({ "release": "v0.6.0" })),
            risk_level: Some(ApprovalRiskLevel::High),
            expires_at: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(approval.status, ApprovalStatus::Pending);

    let card: ChannelImCardSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/channels/cards",
        Some(&tenant.token),
        Some(&SendChannelImCardRequest {
            binding_id: binding.id,
            approval_id: approval.id,
            title: "Approve Release v0.6".to_string(),
            summary: "Click Approve to promote v0.6.0".to_string(),
            ttl_secs: Some(600),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert!(
        card.callback_token.len() <= 32,
        "callback_token exceeded 32 bytes: len={}",
        card.callback_token.len()
    );

    let now_ts = Utc::now().timestamp();
    let actor = "feishu:ou_approver_42";

    // 3a. Red-team: oversized callback_token (40 chars > 32B) -> rejected (400/401)
    let (oversized_st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/channels/cards/callback",
        Some(&tenant.token),
        Some(&ChannelImCardCallbackRequest {
            callback_token: "t".repeat(40),
            decision: ApprovalDecision::Approve,
            timestamp: now_ts,
            nonce: "nonce-oversized-1".to_string(),
            signature: "0".repeat(64),
            actor_external_id: actor.to_string(),
            note: None,
        }),
    )
    .await?;
    assert!(
        matches!(
            oversized_st,
            StatusCode::BAD_REQUEST | StatusCode::UNAUTHORIZED
        ),
        "expected 400/401 for oversized callback_token, got {oversized_st}"
    );

    // 3b. Red-team: forged HMAC signature -> rejected (401/403)
    let (forged_st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/channels/cards/callback",
        Some(&tenant.token),
        Some(&ChannelImCardCallbackRequest {
            callback_token: card.callback_token.clone(),
            decision: ApprovalDecision::Approve,
            timestamp: now_ts,
            nonce: "nonce-forged-1".to_string(),
            signature: "f".repeat(64),
            actor_external_id: actor.to_string(),
            note: None,
        }),
    )
    .await?;
    assert!(
        matches!(forged_st, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN),
        "expected 401/403 for forged HMAC signature, got {forged_st}"
    );

    // 3c. Red-team: expired timestamp (now - 600s) -> rejected (401/403)
    let expired_ts = now_ts - 600;
    let expired_sig = sign_card_callback(
        raw_secret.as_bytes(),
        &card.callback_token,
        ApprovalDecision::Approve,
        expired_ts,
        "nonce-expired-1",
        actor,
    )?;
    let (expired_st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/channels/cards/callback",
        Some(&tenant.token),
        Some(&ChannelImCardCallbackRequest {
            callback_token: card.callback_token.clone(),
            decision: ApprovalDecision::Approve,
            timestamp: expired_ts,
            nonce: "nonce-expired-1".to_string(),
            signature: expired_sig,
            actor_external_id: actor.to_string(),
            note: None,
        }),
    )
    .await?;
    assert!(
        matches!(expired_st, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN),
        "expected 401/403 for expired timestamp, got {expired_st}"
    );

    // 4. Valid HMAC-SHA256 callback -> 200 OK, card Approved, L1 approval Approved
    let valid_nonce = format!("nonce-valid-{}", Uuid::new_v4().simple());
    let valid_sig = sign_card_callback(
        raw_secret.as_bytes(),
        &card.callback_token,
        ApprovalDecision::Approve,
        now_ts,
        &valid_nonce,
        actor,
    )?;
    let valid_payload = ChannelImCardCallbackRequest {
        callback_token: card.callback_token.clone(),
        decision: ApprovalDecision::Approve,
        timestamp: now_ts,
        nonce: valid_nonce,
        signature: valid_sig,
        actor_external_id: actor.to_string(),
        note: Some("Approved via Feishu card".to_string()),
    };

    let resolved: ChannelImCardCallbackResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/channels/cards/callback",
        Some(&tenant.token),
        Some(&valid_payload),
        StatusCode::OK,
    )
    .await?;
    assert!(resolved.verified);
    assert_eq!(resolved.card.status, ChannelCardStatus::Approved);
    assert_eq!(resolved.approval_id, approval.id);

    let approval_after: ApprovalSummary = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/approvals/{}", approval.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(approval_after.status, ApprovalStatus::Approved);

    // 5. Nonce replay attack: re-submitting exact same callback payload -> rejected (401/403/409)
    let (replay_st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/channels/cards/callback",
        Some(&tenant.token),
        Some(&valid_payload),
    )
    .await?;
    assert!(
        matches!(
            replay_st,
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::CONFLICT
        ),
        "expected 401/403/409 for replayed callback payload, got {replay_st}"
    );

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn e2e_v0_6_devstudio_probes_rbac_plugin_toggles_and_space_delete()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "dev-rbac").await?;
    let unique = Uuid::new_v4().simple().to_string();

    // Create Space A (deletable non-default space) and Space B (cross-space isolation target)
    let space_a: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&tenant.token),
        Some(&CreateSpaceRequest {
            slug: Some(format!("orch-a-{unique}")),
            name: "Orch Space A".to_string(),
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
        Some(&tenant.token),
        Some(&CreateSpaceRequest {
            slug: Some(format!("orch-b-{unique}")),
            name: "Orch Space B".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 1. Run all 4 DevStudio probe kinds in Space A and verify zero test_secret leakage
    let ephemeral_secret = "devstudio_ephemeral_test_secret_98765";
    let wh_payload = json!({ "event": "connector.sync", "batch": 7 });
    let wh_sig = sign_webhook_payload(ephemeral_secret.as_bytes(), &wh_payload)?;

    let p_manifest: DevStudioProbeSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/devstudio/probes",
        Some(&tenant.token),
        Some(&RunDevStudioProbeRequest {
            space_id: space_a.id,
            probe_kind: "manifest".to_string(),
            payload_json: json!({
                "id": "ext.crm.sync",
                "name": "CRM Sync",
                "version": "1.0.0",
                "capabilities": ["read", "write"]
            }),
            signature_header: None,
            test_secret: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert!(p_manifest.ok);

    let p_webhook: DevStudioProbeSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/devstudio/probes",
        Some(&tenant.token),
        Some(&RunDevStudioProbeRequest {
            space_id: space_a.id,
            probe_kind: "webhook_signature".to_string(),
            payload_json: wh_payload,
            signature_header: Some(format!("sha256={wh_sig}")),
            test_secret: Some(ephemeral_secret.to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert!(p_webhook.ok);

    let p_wire: DevStudioProbeSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/devstudio/probes",
        Some(&tenant.token),
        Some(&RunDevStudioProbeRequest {
            space_id: space_a.id,
            probe_kind: "wire_frame".to_string(),
            payload_json: json!({
                "jsonrpc": "2.0",
                "method": "tools/list",
                "id": 1
            }),
            signature_header: None,
            test_secret: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert!(p_wire.ok);

    let p_fitout: DevStudioProbeSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/devstudio/probes",
        Some(&tenant.token),
        Some(&RunDevStudioProbeRequest {
            space_id: space_a.id,
            probe_kind: "fitout_preview".to_string(),
            payload_json: json!({
                "id": "fitout.sales.preview",
                "theme": {
                    "--brand-accent": "oklch(0.62 0.16 255)"
                }
            }),
            signature_header: None,
            test_secret: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert!(p_fitout.ok);

    let (list_probes_st, list_probes_bytes) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/devstudio/probes?space_id={}", space_a.id),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_eq!(list_probes_st, StatusCode::OK);
    let probes_text = String::from_utf8_lossy(&list_probes_bytes);
    assert!(
        !probes_text.contains(ephemeral_secret),
        "test_secret leaked in GET /api/v1/devstudio/probes"
    );
    let probes_list: Vec<DevStudioProbeSummary> = serde_json::from_slice(&list_probes_bytes)?;
    assert_eq!(probes_list.len(), 4);

    let leaked_probe_rows: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM devstudio_probes \
         WHERE space_id = $1 AND row_to_json(devstudio_probes)::text LIKE $2",
    )
    .bind(space_a.id.as_uuid())
    .bind(format!("%{ephemeral_secret}%"))
    .fetch_one(db.pool())
    .await?;
    assert_eq!(
        leaked_probe_rows, 0,
        "SECURITY VIOLATION: test_secret persisted in PG17 devstudio_probes"
    );

    // Populate remaining 8 tables in Space A so SpaceDeleteHook cleanup is proven on non-empty tables
    let conn: ConnectorSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/connectors",
        Some(&tenant.token),
        Some(&CreateConnectorRequest {
            space_id: space_a.id,
            name: "Space A Connector".to_string(),
            connector_kind: "crm".to_string(),
            plugin_id: CORE_PLUGIN_CONNECTORS.to_string(),
            rate_limit_rpm: Some(60),
            require_writeback_approval: Some(false),
            config_json: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let wb: ConnectorSyncResult = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connectors/{}/writeback", conn.id),
        Some(&tenant.token),
        Some(&ConnectorWritebackRequest {
            idempotency_key: "space-a-wb-1".to_string(),
            target_external_id: "ext-1".to_string(),
            payload_json: json!({ "k": "v" }),
            note: None,
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(wb.outbound_echo_token.is_some());

    let chan_secret = "space_a_chan_secret_123";
    let binding: ChannelBindingSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/channels/bindings",
        Some(&tenant.token),
        Some(&CreateChannelBindingRequest {
            space_id: space_a.id,
            provider_kind: ChannelProviderKind::Webhook,
            display_name: "Space A Webhook".to_string(),
            external_chat_id: "wh_space_a".to_string(),
            conversation_id: None,
            signing_secret: Some(chan_secret.to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let approval_a: ApprovalSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/approvals",
        Some(&tenant.token),
        Some(&CreateApprovalRequest {
            space_id: space_a.id,
            conversation_id: None,
            action_kind: "space_a.action".to_string(),
            title: "Space A Approval".to_string(),
            summary: "Populate channel_im_cards and channel_callback_nonces".to_string(),
            payload_json: None,
            risk_level: Some(ApprovalRiskLevel::Low),
            expires_at: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let card_a: ChannelImCardSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/channels/cards",
        Some(&tenant.token),
        Some(&SendChannelImCardRequest {
            binding_id: binding.id,
            approval_id: approval_a.id,
            title: "Space A Card".to_string(),
            summary: "Resolve to insert callback nonce".to_string(),
            ttl_secs: Some(600),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let ts_a = Utc::now().timestamp();
    let nonce_a = format!("nonce-space-a-{unique}");
    let sig_a = sign_card_callback(
        chan_secret.as_bytes(),
        &card_a.callback_token,
        ApprovalDecision::Approve,
        ts_a,
        &nonce_a,
        "actor:space_a",
    )?;
    let _resolved_a: ChannelImCardCallbackResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/channels/cards/callback",
        Some(&tenant.token),
        Some(&ChannelImCardCallbackRequest {
            callback_token: card_a.callback_token.clone(),
            decision: ApprovalDecision::Approve,
            timestamp: ts_a,
            nonce: nonce_a,
            signature: sig_a,
            actor_external_id: "actor:space_a".to_string(),
            note: None,
        }),
        StatusCode::OK,
    )
    .await?;

    let fitout_a: FitoutInstallSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/fitout/import",
        Some(&tenant.token),
        Some(&ImportFitoutRequest {
            space_id: space_a.id,
            manifest: FitoutManifestSpec {
                pack_id: "space_a.fitout".to_string(),
                name: "Space A Fitout".to_string(),
                version: "1.0.0".to_string(),
                asset_kind: FitoutAssetKind::Fitout,
                requires_plugins: vec![],
                theme_tokens: BTreeMap::new(),
                config_json: json!({ "k": "v1" }),
            },
        }),
        StatusCode::CREATED,
    )
    .await?;
    let _overlay_a: OverlayUpgradeResult = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/fitout/installs/{}/overlay", fitout_a.id),
        Some(&tenant.token),
        Some(&ApplyOverlayPatchRequest {
            layer: OverlayLayerKind::L5Tenant,
            version_tag: "t-1".to_string(),
            patch_json: json!({ "k": "v2" }),
        }),
        StatusCode::OK,
    )
    .await?;

    // 2. RBAC: Seed Viewer in Space A (not a member of Space B)
    let viewer_id = UserId::new();
    let viewer_email = format!("orch-viewer-{unique}@fdbase.local");
    let viewer_password = "ViewerPassphrase!2026";
    let viewer_hash = AuthService::hash_password(viewer_password)?;
    sqlx::query(
        "INSERT INTO users (id, org_id, email, display_name, password_hash, role, status) \
         VALUES ($1, $2, $3, $4, $5, 'member', 'active')",
    )
    .bind(viewer_id.as_uuid())
    .bind(tenant.org_id.as_uuid())
    .bind(&viewer_email)
    .bind("Orch Viewer")
    .bind(&viewer_hash)
    .execute(db.pool())
    .await?;
    sqlx::query("INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'viewer')")
        .bind(space_a.id.as_uuid())
        .bind(viewer_id.as_uuid())
        .execute(db.pool())
        .await?;

    let viewer_login: AuthResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest {
            email: viewer_email,
            password: viewer_password.to_string(),
        }),
        StatusCode::OK,
    )
    .await?;
    let viewer_token = viewer_login.token;

    // Viewer gets 403 Forbidden on all 4 mutation endpoints in Space A
    let (v_conn_st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/connectors",
        Some(&viewer_token),
        Some(&CreateConnectorRequest {
            space_id: space_a.id,
            name: "Denied Connector".to_string(),
            connector_kind: "crm".to_string(),
            plugin_id: CORE_PLUGIN_CONNECTORS.to_string(),
            rate_limit_rpm: None,
            require_writeback_approval: None,
            config_json: None,
        }),
    )
    .await?;
    assert_eq!(v_conn_st, StatusCode::FORBIDDEN);

    let (v_chan_st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/channels/bindings",
        Some(&viewer_token),
        Some(&CreateChannelBindingRequest {
            space_id: space_a.id,
            provider_kind: ChannelProviderKind::Feishu,
            display_name: "Denied Binding".to_string(),
            external_chat_id: "oc_denied".to_string(),
            conversation_id: None,
            signing_secret: None,
        }),
    )
    .await?;
    assert_eq!(v_chan_st, StatusCode::FORBIDDEN);

    let (v_dev_st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/devstudio/probes",
        Some(&viewer_token),
        Some(&RunDevStudioProbeRequest {
            space_id: space_a.id,
            probe_kind: "manifest".to_string(),
            payload_json: json!({ "id": "x", "name": "x", "version": "1.0.0" }),
            signature_header: None,
            test_secret: None,
        }),
    )
    .await?;
    assert_eq!(v_dev_st, StatusCode::FORBIDDEN);

    let (v_fitout_st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/fitout/import",
        Some(&viewer_token),
        Some(&ImportFitoutRequest {
            space_id: space_a.id,
            manifest: FitoutManifestSpec {
                pack_id: "denied.pack".to_string(),
                name: "Denied Pack".to_string(),
                version: "1.0.0".to_string(),
                asset_kind: FitoutAssetKind::Template,
                requires_plugins: vec![],
                theme_tokens: BTreeMap::new(),
                config_json: json!({}),
            },
        }),
    )
    .await?;
    assert_eq!(v_fitout_st, StatusCode::FORBIDDEN);

    // Space B non-member gets 403 Forbidden across all 4 modules
    for uri in [
        format!("/api/v1/connectors?space_id={}", space_b.id),
        format!("/api/v1/channels/bindings?space_id={}", space_b.id),
        format!("/api/v1/devstudio/probes?space_id={}", space_b.id),
        format!("/api/v1/fitout/installs?space_id={}", space_b.id),
    ] {
        let (st, _) = send_status::<()>(&app, Method::GET, &uri, Some(&viewer_token), None).await?;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "expected 403 for Space B non-member on {uri}"
        );
    }

    // 3. Plugin toggles: OFF -> 404 plugin_disabled; ON -> lossless restore
    for plugin_id in [
        CORE_PLUGIN_CONNECTORS,
        CORE_PLUGIN_CHANNELS,
        CORE_PLUGIN_DEVSTUDIO,
    ] {
        let off: PluginSummary = send_json(
            &app,
            Method::PATCH,
            "/api/v1/plugins",
            Some(&tenant.token),
            Some(&UpdatePluginStateRequest {
                plugin_id: plugin_id.to_string(),
                space_id: Some(space_a.id),
                enabled: Some(false),
            }),
            StatusCode::OK,
        )
        .await?;
        assert!(!off.enabled);
    }

    for uri in [
        format!("/api/v1/connectors?space_id={}", space_a.id),
        format!("/api/v1/channels/bindings?space_id={}", space_a.id),
        format!("/api/v1/devstudio/probes?space_id={}", space_a.id),
    ] {
        let (st, bytes) =
            send_status::<()>(&app, Method::GET, &uri, Some(&tenant.token), None).await?;
        assert_eq!(
            st,
            StatusCode::NOT_FOUND,
            "expected 404 when plugin disabled on {uri}"
        );
        let err_body: ErrorBody = serde_json::from_slice(&bytes)?;
        assert!(
            err_body.message.contains("plugin_disabled"),
            "expected plugin_disabled in error message for {uri}, got '{}'",
            err_body.message
        );
    }

    for plugin_id in [
        CORE_PLUGIN_CONNECTORS,
        CORE_PLUGIN_CHANNELS,
        CORE_PLUGIN_DEVSTUDIO,
    ] {
        let on: PluginSummary = send_json(
            &app,
            Method::PATCH,
            "/api/v1/plugins",
            Some(&tenant.token),
            Some(&UpdatePluginStateRequest {
                plugin_id: plugin_id.to_string(),
                space_id: Some(space_a.id),
                enabled: Some(true),
            }),
            StatusCode::OK,
        )
        .await?;
        assert!(on.enabled);
    }

    let restored_conns: Vec<ConnectorSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/connectors?space_id={}", space_a.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(restored_conns.iter().any(|c| c.id == conn.id));

    let restored_bindings: Vec<ChannelBindingSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/channels/bindings?space_id={}", space_a.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(restored_bindings.iter().any(|b| b.id == binding.id));

    let restored_probes: Vec<DevStudioProbeSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/devstudio/probes?space_id={}", space_a.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_probes.len(), 4);

    // 4. Delete Space A and assert 0 rows across all 9 new PostgreSQL 17 tables
    let (del_st, del_bytes) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/spaces/{}", space_a.id),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_eq!(
        del_st,
        StatusCode::NO_CONTENT,
        "expected 204 deleting space_a, body={}",
        String::from_utf8_lossy(&del_bytes)
    );

    let tables = [
        "connector_instances",
        "connector_sync_runs",
        "connector_antiloop_seen",
        "channel_bindings",
        "channel_im_cards",
        "channel_callback_nonces",
        "devstudio_probes",
        "fitout_installs",
        "fitout_overlay_revisions",
    ];
    for table in tables {
        let query = format!("SELECT count(*)::bigint FROM {table} WHERE space_id = $1");
        let count: i64 = sqlx::query_scalar(&query)
            .bind(space_a.id.as_uuid())
            .fetch_one(db.pool())
            .await?;
        assert_eq!(
            count, 0,
            "expected 0 rows in '{table}' after SpaceDeleteHook"
        );
    }

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}
