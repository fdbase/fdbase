use axum::body::Body;
use axum::http::{Request, StatusCode};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use ed25519_dalek::{Signer, SigningKey};
use fdbase_platform::PlatformConfig;
use fdbase_proto::{AppError, OrgId, Principal, Role, SessionId, UserId};
use tower::ServiceExt;

use super::*;

fn sign_sas_pop(sk: &SigningKey, hp: &str, gid: Uuid, dp: &str, dn: &str, hn: &str) -> String {
    let m = format!(
        "fdbase:sas:pop:v1:{}:{gid}:{}:{}:{}",
        hp.trim(),
        dp.trim(),
        dn.trim().to_ascii_lowercase(),
        hn.trim().to_ascii_lowercase()
    );
    STANDARD.encode(sk.sign(m.as_bytes()).to_bytes())
}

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

fn gen_device_key(seed_byte: u8) -> (SigningKey, String) {
    let sk = SigningKey::from_bytes(&[seed_byte; 32]);
    let pk = format!("ed25519:{}", STANDARD.encode(sk.verifying_key().to_bytes()));
    (sk, pk)
}

#[tokio::test]
async fn setup_sas_routes_require_auth_and_enforce_owner_isolation()
-> Result<(), Box<dyn std::error::Error>> {
    let config = PlatformConfig::from_lookup(|_| None)?;
    let app = setup_sas_router().with_state(AppState::stateless(config));
    let (sk, pk) = gen_device_key(0x11);
    let nonce = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

    let c = global_sas_store().commit_from_source(
        "test-owner-isolation",
        SasCommitRequest {
            device_name: "Mac".into(),
            device_pubkey_b64: pk.clone(),
            commitment_hex: compute_sas_commitment(&pk, nonce),
        },
    )?;
    let expected = derive_sas_code(
        &c.host_sign_pub_b64,
        &pk,
        c.grant_id,
        nonce,
        &c.host_nonce_hex,
    );
    let pop = sign_sas_pop(
        &sk,
        &c.host_sign_pub_b64,
        c.grant_id,
        &pk,
        nonce,
        &c.host_nonce_hex,
    );

    // Reveal returns state only (zero plaintext sas_code).
    let reveal_req = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/setup/sas/{}/reveal", c.grant_id))
        .header("content-type", "application/json")
        .body(Body::from(serde_json::to_vec(&SasRevealRequest {
            device_pubkey_b64: pk.clone(),
            device_nonce_hex: nonce.into(),
            pop_signature_b64: pop,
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
            expected_device_pubkey_b64: pk.clone(),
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
            expected_device_pubkey_b64: pk,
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

// ---------------------------------------------------------------------------
// ADR-0009 P0 Red-Team Regression Tests (all 4 vulnerabilities)
// ---------------------------------------------------------------------------

#[test]
fn redteam_p0_1_cross_host_reflection_produces_different_sas_and_rejects_pop()
-> Result<(), Box<dyn std::error::Error>> {
    let (_, host_a_pub) = gen_device_key(0xA1);
    let (_, host_b_pub) = gen_device_key(0xB2);
    let (dev_sk, dev_pk) = gen_device_key(0x33);
    let nonce = "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";

    // Identical grant_id, device_pubkey, device_nonce, and host_nonce on two different hosts
    // MUST yield distinct SAS codes (prevents MITM reflection between Host A and Host B).
    let grant_id = Uuid::new_v4();
    let host_nonce = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";
    let sas_a = derive_sas_code(&host_a_pub, &dev_pk, grant_id, nonce, host_nonce);
    let sas_b = derive_sas_code(&host_b_pub, &dev_pk, grant_id, nonce, host_nonce);
    assert_ne!(sas_a, sas_b);

    // Distinct grant_ids on the same host MUST also yield distinct SAS codes.
    let sas_other_grant = derive_sas_code(&host_a_pub, &dev_pk, Uuid::new_v4(), nonce, host_nonce);
    assert_ne!(sas_a, sas_other_grant);

    // A PoP signature signed for Host A MUST be rejected when replayed to Host B.
    let host_b = SasGrantStore::with_host_sign_pub(host_b_pub);
    let c = host_b.commit_from_source(
        "10.0.0.5",
        SasCommitRequest {
            device_name: "Reflected".into(),
            device_pubkey_b64: dev_pk.clone(),
            commitment_hex: compute_sas_commitment(&dev_pk, nonce),
        },
    )?;
    let pop_for_host_a = sign_sas_pop(
        &dev_sk,
        &host_a_pub,
        c.grant_id,
        &dev_pk,
        nonce,
        &c.host_nonce_hex,
    );
    let err = host_b.reveal(
        c.grant_id,
        SasRevealRequest {
            device_pubkey_b64: dev_pk,
            device_nonce_hex: nonce.into(),
            pop_signature_b64: pop_for_host_a,
        },
    );
    assert!(matches!(err, Err(AppError::Unauthorized(_))));
    assert_eq!(host_b.grant_state(c.grant_id), Some(SasGrantState::Aborted));
    Ok(())
}

#[test]
fn redteam_p0_2_wrong_sas_code_burns_grant_immediately_preventing_bruteforce()
-> Result<(), Box<dyn std::error::Error>> {
    let store = SasGrantStore::new();
    let owner = make_principal(OrgId::new(), UserId::new(), Role::Owner);
    let (sk, pk) = gen_device_key(0x44);
    let nonce = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

    let c = store.commit_from_source(
        "192.168.1.9",
        SasCommitRequest {
            device_name: "iPhone".into(),
            device_pubkey_b64: pk.clone(),
            commitment_hex: compute_sas_commitment(&pk, nonce),
        },
    )?;
    let real_sas = derive_sas_code(
        &c.host_sign_pub_b64,
        &pk,
        c.grant_id,
        nonce,
        &c.host_nonce_hex,
    );
    let wrong_sas = if real_sas == "000000" {
        "999999".to_string()
    } else {
        "000000".to_string()
    };

    let pop = sign_sas_pop(
        &sk,
        &c.host_sign_pub_b64,
        c.grant_id,
        &pk,
        nonce,
        &c.host_nonce_hex,
    );
    store.reveal(
        c.grant_id,
        SasRevealRequest {
            device_pubkey_b64: pk.clone(),
            device_nonce_hex: nonce.into(),
            pop_signature_b64: pop,
        },
    )?;

    // First wrong guess MUST fail AND immediately transition grant to Aborted.
    let wrong_res = store.approve(
        &owner,
        c.grant_id,
        SasApproveRequest {
            sas_code: wrong_sas,
            expected_device_pubkey_b64: pk.clone(),
        },
    );
    assert!(matches!(wrong_res, Err(AppError::Conflict(_))));
    assert_eq!(store.grant_state(c.grant_id), Some(SasGrantState::Aborted));

    // Subsequent retry even with the REAL SAS code MUST be rejected (zero retries allowed).
    let retry_res = store.approve(
        &owner,
        c.grant_id,
        SasApproveRequest {
            sas_code: real_sas,
            expected_device_pubkey_b64: pk,
        },
    );
    assert!(matches!(retry_res, Err(AppError::Conflict(_))));
    Ok(())
}

#[test]
fn redteam_p0_3_source_rate_limit_blocks_flood_without_denying_other_sources()
-> Result<(), Box<dyn std::error::Error>> {
    let store = SasGrantStore::new();
    let (_, pk) = gen_device_key(0x55);
    let nonce = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    for _ in 0..MAX_SAS_COMMITS_PER_SOURCE_WINDOW {
        store.commit_from_source(
            "203.0.113.99",
            SasCommitRequest {
                device_name: "Attacker".into(),
                device_pubkey_b64: pk.clone(),
                commitment_hex: compute_sas_commitment(&pk, nonce),
            },
        )?;
    }

    // Next request from attacker IP MUST be rejected with RateLimited (429).
    let flooded = store.commit_from_source(
        "203.0.113.99",
        SasCommitRequest {
            device_name: "Attacker".into(),
            device_pubkey_b64: pk.clone(),
            commitment_hex: compute_sas_commitment(&pk, nonce),
        },
    );
    assert!(matches!(flooded, Err(AppError::RateLimited(_))));

    // Legitimate user from a different source IP MUST still succeed.
    let legit = store.commit_from_source(
        "198.51.100.7",
        SasCommitRequest {
            device_name: "Legit iPhone".into(),
            device_pubkey_b64: pk.clone(),
            commitment_hex: compute_sas_commitment(&pk, nonce),
        },
    );
    assert!(legit.is_ok());
    Ok(())
}

#[test]
fn redteam_p0_4_invalid_ed25519_pubkey_and_missing_or_forged_pop_rejected()
-> Result<(), Box<dyn std::error::Error>> {
    let store = SasGrantStore::new();
    let nonce = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef";

    // Invalid pubkeys (not 32 bytes / not base64 / arbitrary strings) rejected at commit.
    for bad_pk in [
        "ed25519:not-32-bytes",
        "ed25519:!!!invalid-base64!!!",
        "ed25519:ZmRiYXNl",
        "",
    ] {
        let res = store.commit_from_source(
            &format!("bad-pk-src-{bad_pk}"),
            SasCommitRequest {
                device_name: "Spoof".into(),
                device_pubkey_b64: bad_pk.into(),
                commitment_hex: compute_sas_commitment(bad_pk, nonce),
            },
        );
        assert!(
            matches!(res, Err(AppError::BadRequest(_))),
            "expected invalid pubkey '{bad_pk}' to be rejected with BadRequest, got {res:?}"
        );
    }

    // Valid 32-byte Ed25519 pubkey, but missing PoP signature -> Unauthorized + Aborted.
    let (_victim_sk, victim_pk) = gen_device_key(0x66);
    let (attacker_sk, _) = gen_device_key(0x77);
    let c1 = store.commit_from_source(
        "pop-test-1",
        SasCommitRequest {
            device_name: "Victim".into(),
            device_pubkey_b64: victim_pk.clone(),
            commitment_hex: compute_sas_commitment(&victim_pk, nonce),
        },
    )?;
    let missing_pop = store.reveal(
        c1.grant_id,
        SasRevealRequest {
            device_pubkey_b64: victim_pk.clone(),
            device_nonce_hex: nonce.into(),
            pop_signature_b64: String::new(),
        },
    );
    assert!(matches!(missing_pop, Err(AppError::Unauthorized(_))));
    assert_eq!(store.grant_state(c1.grant_id), Some(SasGrantState::Aborted));

    // Attacker signs PoP with wrong private key -> Unauthorized + Aborted.
    let c2 = store.commit_from_source(
        "pop-test-2",
        SasCommitRequest {
            device_name: "Victim".into(),
            device_pubkey_b64: victim_pk.clone(),
            commitment_hex: compute_sas_commitment(&victim_pk, nonce),
        },
    )?;
    let forged_pop = sign_sas_pop(
        &attacker_sk,
        &c2.host_sign_pub_b64,
        c2.grant_id,
        &victim_pk,
        nonce,
        &c2.host_nonce_hex,
    );
    let bad_pop = store.reveal(
        c2.grant_id,
        SasRevealRequest {
            device_pubkey_b64: victim_pk,
            device_nonce_hex: nonce.into(),
            pop_signature_b64: forged_pop,
        },
    );
    assert!(matches!(bad_pop, Err(AppError::Unauthorized(_))));
    assert_eq!(store.grant_state(c2.grant_id), Some(SasGrantState::Aborted));
    Ok(())
}
