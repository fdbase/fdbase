//! End-to-end HTTP integration tests for ADR-0009 `/api/v1/connect/*` routes,
//! PG17 persistence, SAS commit->reveal->approve->list->exit lifecycle, and driver cascade.

mod common;

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use ed25519_dalek::{Signer, SigningKey};
use fdbase_platform::PlatformConfig;
use fdbase_proto::dto::connect::{
    AuthorizedDeviceListResponse, CONNECT_DRIVER_CLOUD, CORE_CONNECT_PLUGIN_ID,
    ConnectDriverRuntimeState, ConnectDriverView, ConnectPairResponse, ConnectStatusResponse,
    DeviceScope, UpdateConnectDriverRequest,
};
use fdbase_server::routes::setup_sas::{
    DeviceExitMode, DeviceExitRequest, DeviceExitResponse, SasApproveRequest, SasApproveResponse,
    SasCommitRequest, SasCommitResponse, SasRevealRequest, SasRevealResponse,
    compute_sas_commitment, derive_sas_code,
};
use serde_json::json;
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn pg17_connect_http_routes_end_to_end() -> Result<(), Box<dyn std::error::Error>> {
    let _lock = common::PG_TEST_LOCK.lock().await;
    let id_dir =
        std::env::temp_dir().join(format!("fdbase-connect-e2e-{}", Uuid::new_v4().simple()));
    let mut cfg = PlatformConfig::from_lookup(|_| None)?;
    cfg.data_dir = id_dir.clone();

    let Some((_state, app, db, tmp_dir)) = common::build_pg_app_with_config(cfg).await? else {
        return Ok(());
    };

    sqlx::query("DELETE FROM host_identity_binding")
        .execute(db.pool())
        .await?;
    sqlx::query("DELETE FROM connect_driver_states")
        .execute(db.pool())
        .await?;

    let tenant = common::bootstrap_setup_and_login(&app, &db, "connect").await?;
    let token = &tenant.token;

    // 1. GET /api/v1/connect/status requires auth (401 without bearer).
    let unauth = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/v1/connect/status")
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    // Authenticated status returns Dormant-by-Default connect.cloud & zero outbound endpoints.
    let status_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/v1/connect/status")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(status_resp.status(), StatusCode::OK);
    let status_body = to_bytes(status_resp.into_body(), 128 * 1024).await?;
    let status: ConnectStatusResponse = serde_json::from_slice(&status_body)?;
    assert!(status.host_id.starts_with("fdb_host_"));
    assert!(status.outbound_endpoints.is_empty());

    // 2. Full SAS Commit -> Reveal (with Ed25519 PoP) -> Approve -> persists to PG17 authorized_devices.
    let dev_sk = SigningKey::from_bytes(&[0x7a; 32]);
    let dev_pk = format!(
        "ed25519:{}",
        STANDARD.encode(dev_sk.verifying_key().to_bytes())
    );
    let dev_nonce = "0102030405060708090a0b0c0d0e0f100102030405060708090a0b0c0d0e0f10";

    let commit_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/connect/sas/commit")
                .header("content-type", "application/json")
                .header("x-forwarded-for", "198.51.100.42")
                .body(Body::from(serde_json::to_vec(&SasCommitRequest {
                    device_name: "Field iPhone".into(),
                    device_pubkey_b64: dev_pk.clone(),
                    commitment_hex: compute_sas_commitment(&dev_pk, dev_nonce),
                })?))?,
        )
        .await?;
    assert_eq!(commit_resp.status(), StatusCode::CREATED);
    let commit: SasCommitResponse =
        serde_json::from_slice(&to_bytes(commit_resp.into_body(), 64 * 1024).await?)?;
    assert_eq!(commit.host_sign_pub_b64, status.host_sign_pub_b64);

    let pop_msg = format!(
        "fdbase:sas:pop:v1:{}:{}:{}:{}:{}",
        commit.host_sign_pub_b64.trim(),
        commit.grant_id,
        dev_pk.trim(),
        dev_nonce.trim().to_ascii_lowercase(),
        commit.host_nonce_hex.trim().to_ascii_lowercase()
    );
    let pop = STANDARD.encode(dev_sk.sign(pop_msg.as_bytes()).to_bytes());
    let reveal_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/v1/connect/sas/{}/reveal", commit.grant_id))
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&SasRevealRequest {
                    device_pubkey_b64: dev_pk.clone(),
                    device_nonce_hex: dev_nonce.into(),
                    pop_signature_b64: pop,
                })?))?,
        )
        .await?;
    assert_eq!(reveal_resp.status(), StatusCode::OK);
    let _reveal: SasRevealResponse =
        serde_json::from_slice(&to_bytes(reveal_resp.into_body(), 64 * 1024).await?)?;

    let sas_code = derive_sas_code(
        &commit.host_sign_pub_b64,
        &dev_pk,
        commit.grant_id,
        dev_nonce,
        &commit.host_nonce_hex,
    );
    let approve_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/v1/connect/sas/{}/approve", commit.grant_id))
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from(serde_json::to_vec(&SasApproveRequest {
                    sas_code,
                    expected_device_pubkey_b64: dev_pk,
                })?))?,
        )
        .await?;
    assert_eq!(approve_resp.status(), StatusCode::OK);
    let approved: SasApproveResponse =
        serde_json::from_slice(&to_bytes(approve_resp.into_body(), 64 * 1024).await?)?;

    // 3. GET /api/v1/connect/devices returns the PG17-persisted device without admin.pairing.
    let list_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/v1/connect/devices")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(list_resp.status(), StatusCode::OK);
    let listed: AuthorizedDeviceListResponse =
        serde_json::from_slice(&to_bytes(list_resp.into_body(), 128 * 1024).await?)?;
    let found = listed
        .devices
        .iter()
        .find(|d| d.device_id == approved.device_id)
        .ok_or("approved device missing from GET /api/v1/connect/devices")?;
    assert!(!found.scopes.contains(&DeviceScope::AdminPairing));

    // 4. POST /api/v1/connect/pair generates fdb://pair?v=2 URI.
    let pair_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/connect/pair")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from(serde_json::to_vec(&json!({"ttl_secs": 150}))?))?,
        )
        .await?;
    assert_eq!(pair_resp.status(), StatusCode::CREATED);
    let pair: ConnectPairResponse =
        serde_json::from_slice(&to_bytes(pair_resp.into_body(), 64 * 1024).await?)?;
    assert!(pair.uri.starts_with("fdb://pair?v=2&id="));

    // 5. PUT /api/v1/connect/drivers/connect.cloud supports relay_url override & uninstall.
    let update_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("PUT")
                .uri(format!("/api/v1/connect/drivers/{CONNECT_DRIVER_CLOUD}"))
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from(serde_json::to_vec(
                    &UpdateConnectDriverRequest {
                        config: Some(
                            json!({"claimed": true, "relay_url": "wss://relay.example.org/ws"}),
                        ),
                        ..Default::default()
                    },
                )?))?,
        )
        .await?;
    assert_eq!(update_resp.status(), StatusCode::OK);
    let drv: ConnectDriverView =
        serde_json::from_slice(&to_bytes(update_resp.into_body(), 64 * 1024).await?)?;
    assert_eq!(drv.runtime_state, ConnectDriverRuntimeState::Active);

    // Uninstall connect.cloud -> Uninstalled, while core.connect cannot be uninstalled.
    let uninstall_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("PUT")
                .uri(format!("/api/v1/connect/drivers/{CONNECT_DRIVER_CLOUD}"))
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from(serde_json::to_vec(
                    &UpdateConnectDriverRequest {
                        uninstall: Some(true),
                        ..Default::default()
                    },
                )?))?,
        )
        .await?;
    assert_eq!(uninstall_resp.status(), StatusCode::OK);
    let drv_u: ConnectDriverView =
        serde_json::from_slice(&to_bytes(uninstall_resp.into_body(), 64 * 1024).await?)?;
    assert!(!drv_u.installed);

    let bad_uninstall = app
        .clone()
        .oneshot(
            Request::builder()
                .method("PUT")
                .uri(format!("/api/v1/connect/drivers/{CORE_CONNECT_PLUGIN_ID}"))
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from(serde_json::to_vec(
                    &UpdateConnectDriverRequest {
                        uninstall: Some(true),
                        ..Default::default()
                    },
                )?))?,
        )
        .await?;
    assert_eq!(bad_uninstall.status(), StatusCode::BAD_REQUEST);

    // 6. POST /api/v1/connect/devices/{id}/exit (daily_logout then full_revoke).
    let daily_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!(
                    "/api/v1/connect/devices/{}/exit",
                    approved.device_id
                ))
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from(serde_json::to_vec(&DeviceExitRequest {
                    mode: DeviceExitMode::DailyLogout,
                })?))?,
        )
        .await?;
    assert_eq!(daily_resp.status(), StatusCode::OK);
    let daily: DeviceExitResponse =
        serde_json::from_slice(&to_bytes(daily_resp.into_body(), 64 * 1024).await?)?;
    assert!(daily.session_cleared && daily.device_key_retained && !daily.sse_disconnected);

    let revoke_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!(
                    "/api/v1/connect/devices/{}/exit",
                    approved.device_id
                ))
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from(serde_json::to_vec(&DeviceExitRequest {
                    mode: DeviceExitMode::FullRevoke,
                })?))?,
        )
        .await?;
    assert_eq!(revoke_resp.status(), StatusCode::OK);
    let revoked: DeviceExitResponse =
        serde_json::from_slice(&to_bytes(revoke_resp.into_body(), 64 * 1024).await?)?;
    assert!(revoked.session_cleared && !revoked.device_key_retained && revoked.sse_disconnected);

    let _ = sqlx::query("DELETE FROM host_identity_binding")
        .execute(db.pool())
        .await;
    let _ = sqlx::query("DELETE FROM connect_driver_states")
        .execute(db.pool())
        .await;
    common::cleanup_tenant(&db, &tenant, &tmp_dir).await;
    let _ = std::fs::remove_dir_all(&id_dir);
    Ok(())
}
