use axum::body::Body;
use axum::http::{Request, StatusCode};
use fdbase_platform::PlatformConfig;
use fdbase_proto::{AppError, OrgId, Principal, Role, SessionId, UserId};
use tower::ServiceExt;

use super::*;

fn make_principal(org_id: OrgId, user_id: UserId, role: Role) -> Principal {
    Principal {
        user_id,
        org_id,
        role,
        email: "sas-test@fdbase.local".into(),
        display_name: "SAS Tester".into(),
        session_id: SessionId::new(),
    }
}

#[tokio::test]
async fn setup_sas_routes_require_auth_and_enforce_owner_isolation()
-> Result<(), Box<dyn std::error::Error>> {
    let config = PlatformConfig::from_lookup(|_| None)?;
    let app = setup_sas_router().with_state(AppState::stateless(config));
    let pk = "ed25519:ZmRiYXNlLXNhcy10ZXN0";
    let nonce = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

    let c = global_sas_store().commit(SasCommitRequest {
        device_name: "Mac".into(),
        device_pubkey_b64: pk.into(),
        commitment_hex: compute_sas_commitment(pk, nonce),
    })?;
    let expected = derive_sas_code(pk, nonce, &c.host_nonce_hex);

    // Reveal returns state only (zero plaintext sas_code).
    let reveal_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/setup/sas/{}/reveal", c.grant_id))
        .header("content-type", "application/json")
        .body(Body::from(serde_json::to_vec(&SasRevealRequest {
            device_pubkey_b64: pk.into(),
            device_nonce_hex: nonce.into(),
        })?))?;
    let reveal_resp = app.clone().oneshot(reveal_req).await?;
    assert_eq!(reveal_resp.status(), StatusCode::OK);
    let reveal_bytes = axum::body::to_bytes(reveal_resp.into_body(), 16 * 1024).await?;
    let reveal_text = String::from_utf8_lossy(&reveal_bytes);
    assert!(!reveal_text.contains("sas_code") && !reveal_text.contains(&expected));

    // Unauthenticated approve -> 401 Unauthorized.
    let approve_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/setup/sas/{}/approve", c.grant_id))
        .header("content-type", "application/json")
        .body(Body::from(serde_json::to_vec(&SasApproveRequest {
            sas_code: expected.clone(),
            expected_device_pubkey_b64: pk.into(),
        })?))?;
    assert_eq!(
        app.clone().oneshot(approve_req).await?.status(),
        StatusCode::UNAUTHORIZED
    );

    // Approved device belongs to (org_id, owner_user_id); unauthenticated exit -> 401,
    // other member or other org -> 403 Forbidden.
    let org_id = OrgId::new();
    let owner = make_principal(org_id, UserId::new(), Role::Member);
    let other_member = make_principal(org_id, UserId::new(), Role::Member);
    let other_org_owner = make_principal(OrgId::new(), UserId::new(), Role::Owner);
    let dev = global_sas_store().approve(
        &owner,
        c.grant_id,
        SasApproveRequest {
            sas_code: expected,
            expected_device_pubkey_b64: pk.into(),
        },
    )?;

    let exit_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/setup/devices/{}/exit", dev.device_id))
        .header("content-type", "application/json")
        .body(Body::from(serde_json::to_vec(&DeviceExitRequest {
            mode: DeviceExitMode::FullRevoke,
        })?))?;
    assert_eq!(
        app.clone().oneshot(exit_req).await?.status(),
        StatusCode::UNAUTHORIZED
    );
    assert!(matches!(
        global_sas_store().exit_device(&other_member, dev.device_id, DeviceExitMode::FullRevoke),
        Err(AppError::Forbidden(_))
    ));
    assert!(matches!(
        global_sas_store().exit_device(&other_org_owner, dev.device_id, DeviceExitMode::FullRevoke),
        Err(AppError::Forbidden(_))
    ));
    Ok(())
}
