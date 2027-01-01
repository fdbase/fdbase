//! Independent red-team security baseline (`e2e_v0_3_auth`) against real PostgreSQL 17.
//!
//! Verifies:
//! 1. OIDC SSRF/IMDS/NAT64 blocking on provider registration, discovery documents, and 302 redirects.
//! 2. OIDC PKCE S256 end-to-end flow, state replay rejection, and `auto_provision` enforcement.
//! 3. Zero-plaintext DB storage for sessions and scoped API tokens, scope ceiling, rotation,
//!    expiration, and instant revocation.
//! 4. Controlled read-only share links: RBAC, zero-plaintext token/passcode hashing, passcode gate,
//!    strict resource isolation, bearer-use rejection, instant revocation, and expiration.

mod common;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::{Method, StatusCode};
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use chrono::Utc;
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};
use fdbase_core::oidc::compute_pkce_s256_challenge;
use fdbase_platform::webhooks::hmac_sha256;
use fdbase_proto::dto::auth::{
    ApiTokenSummary, AuthResponse, CreateApiTokenRequest, CreateMemberRequest,
    CreatedApiTokenResponse, LoginRequest, SessionSummary, UserSummary,
};
use fdbase_proto::dto::chat::CreateConversationRequest;
use fdbase_proto::dto::kb::{CreateDocumentRequest, DocumentDetail, UpdateDocumentRequest};
use fdbase_proto::dto::oidc::{
    CreateOidcProviderRequest, OidcCallbackRequest, OidcProviderSummary, OidcStartRequest,
    OidcStartResponse, PublicOidcProvider,
};
use fdbase_proto::dto::settings::UpdateSystemSettingsRequest;
use fdbase_proto::dto::shares::{
    AccessPublicShareRequest, CreateShareLinkRequest, CreatedShareLinkResponse, PublicShareContent,
    ShareLinkSummary, ShareResourceKind,
};
use fdbase_proto::dto::spaces::{
    CreateSpaceRequest, SpaceMemberSummary, SpaceSummary, UpsertSpaceMemberRequest,
};
use fdbase_proto::dto::tables::{CreateRecordRequest, CreateTableRequest, TableDetail};
use fdbase_proto::{Role, SpaceRole};
use jsonwebtoken::{Algorithm, EncodingKey, Header as JwtHeader, encode as jwt_encode};
use serde_json::json;
use sqlx::Row;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;
use uuid::Uuid;

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn parse_form_pairs(raw: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in raw.split('&') {
        if pair.is_empty() {
            continue;
        }
        if let Some((k, v)) = pair.split_once('=') {
            map.insert(percent_decode(k), percent_decode(v));
        }
    }
    map
}

fn parse_url_query(url_str: &str) -> HashMap<String, String> {
    match url_str.split_once('?') {
        Some((_, query)) => {
            let clean = query.split('#').next().unwrap_or(query);
            parse_form_pairs(clean)
        }
        None => HashMap::new(),
    }
}

struct RawHttpRequest {
    path: String,
    body: String,
}

async fn read_http_request(socket: &mut TcpStream) -> RawHttpRequest {
    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    let mut header_end: Option<usize> = None;
    let mut content_length: usize = 0;

    loop {
        let n = socket.read(&mut buf).await.unwrap_or(0);
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&buf[..n]);
        if header_end.is_none()
            && let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n")
        {
            header_end = Some(pos + 4);
            let head = String::from_utf8_lossy(&raw[..pos]);
            for line in head.lines().skip(1) {
                if let Some((k, v)) = line.split_once(':')
                    && k.trim().eq_ignore_ascii_case("content-length")
                {
                    content_length = v.trim().parse::<usize>().unwrap_or(0);
                }
            }
        }
        if let Some(end) = header_end
            && raw.len() >= end + content_length
        {
            break;
        }
    }

    let end = header_end.unwrap_or(raw.len());
    let head = String::from_utf8_lossy(&raw[..end]);
    let path = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or("/")
        .to_string();
    let body = if end <= raw.len() {
        String::from_utf8_lossy(&raw[end..]).into_owned()
    } else {
        String::new()
    };

    RawHttpRequest { path, body }
}

async fn write_http_json(socket: &mut TcpStream, status_line: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = socket.write_all(resp.as_bytes()).await;
    let _ = socket.shutdown().await;
}

fn sign_hs256_jwt(secret: &str, payload: &serde_json::Value) -> Result<String, serde_json::Error> {
    let header_json = serde_json::to_vec(&json!({ "alg": "HS256", "typ": "JWT" }))?;
    let payload_json = serde_json::to_vec(payload)?;
    let signing_input = format!(
        "{}.{}",
        URL_SAFE_NO_PAD.encode(&header_json),
        URL_SAFE_NO_PAD.encode(&payload_json)
    );
    let mac = hmac_sha256(secret.as_bytes(), signing_input.as_bytes());
    Ok(format!("{signing_input}.{}", URL_SAFE_NO_PAD.encode(mac)))
}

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

#[tokio::test]
async fn oidc_ssrf_blocks_private_nat64_imds_discovery_and_redirects()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "oidc-ssrf").await?;
    let unique = Uuid::new_v4().simple().to_string();

    // 1. Direct provider registration with allow_private=false MUST reject loopback,
    //    RFC1918 private IP, IMDS IPv4, and NAT64 IPv6 embedding IMDS with 403 Forbidden.
    for (idx, blocked_issuer) in [
        "http://127.0.0.1:8080",
        "http://10.0.0.1:8080",
        "http://169.254.169.254/latest/meta-data/",
        "http://[64:ff9b::a9fe:a9fe]/",
    ]
    .iter()
    .enumerate()
    {
        let (st, body) = send_status(
            &app,
            Method::POST,
            "/api/v1/oidc/providers",
            Some(&owner.token),
            Some(&CreateOidcProviderRequest {
                slug: format!("blocked-{idx}-{}", &unique[..8]),
                display_name: format!("Blocked {idx}"),
                issuer_url: (*blocked_issuer).to_string(),
                client_id: "client-blocked".to_string(),
                client_secret: Some("should-never-store".to_string()),
                scopes: None,
                auto_provision: Some(false),
                enabled: Some(true),
                allow_private: Some(false),
            }),
        )
        .await?;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "issuer '{blocked_issuer}' with allow_private=false must return 403 Forbidden, body={}",
            String::from_utf8_lossy(&body)
        );
    }

    // 2. Mock A (Evil Discovery):
    //    - /evil-token/.well-known/openid-configuration -> token_endpoint = IMDS IPv4
    //    - /evil-jwks/.well-known/openid-configuration  -> jwks_uri = NAT64 IMDS IPv6
    let listener_a = TcpListener::bind("127.0.0.1:0").await?;
    let addr_a = listener_a.local_addr()?;
    let mock_a = tokio::spawn(async move {
        for _ in 0..10 {
            let Ok((mut socket, _)) = listener_a.accept().await else {
                break;
            };
            let req = read_http_request(&mut socket).await;
            let body = if req.path.starts_with("/evil-token/") {
                json!({
                    "issuer": format!("http://{addr_a}/evil-token"),
                    "authorization_endpoint": format!("http://{addr_a}/authorize"),
                    "token_endpoint": "http://169.254.169.254/latest/meta-data/",
                    "jwks_uri": format!("http://{addr_a}/jwks.json"),
                })
                .to_string()
            } else {
                json!({
                    "issuer": format!("http://{addr_a}/evil-jwks"),
                    "authorization_endpoint": format!("http://{addr_a}/authorize"),
                    "token_endpoint": format!("http://{addr_a}/token"),
                    "jwks_uri": "http://[64:ff9b::a9fe:a9fe]/jwks.json",
                })
                .to_string()
            };
            write_http_json(&mut socket, "200 OK", &body).await;
        }
    });

    let secret_sentinel = format!("oidc_client_secret_never_leak_{}", &unique[..10]);

    let evil_token_slug = format!("evil-tok-{}", &unique[..8]);
    let evil_token_provider: OidcProviderSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/oidc/providers",
        Some(&owner.token),
        Some(&CreateOidcProviderRequest {
            slug: evil_token_slug.clone(),
            display_name: "Evil Discovery Token".to_string(),
            issuer_url: format!("http://{addr_a}/evil-token"),
            client_id: "client-evil-tok".to_string(),
            client_secret: Some(secret_sentinel.clone()),
            scopes: None,
            auto_provision: Some(false),
            enabled: Some(true),
            allow_private: Some(true),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert!(evil_token_provider.has_client_secret);

    let (st, body) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/auth/oidc/{evil_token_slug}/start"),
        None,
        Some(&OidcStartRequest {
            redirect_uri: "http://localhost:5173/auth/oidc/callback".to_string(),
        }),
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "poisoned discovery token_endpoint (IMDS) must return 403 Forbidden, body={}",
        String::from_utf8_lossy(&body)
    );

    let evil_jwks_slug = format!("evil-jwks-{}", &unique[..8]);
    let _: OidcProviderSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/oidc/providers",
        Some(&owner.token),
        Some(&CreateOidcProviderRequest {
            slug: evil_jwks_slug.clone(),
            display_name: "Evil Discovery NAT64 JWKS".to_string(),
            issuer_url: format!("http://{addr_a}/evil-jwks"),
            client_id: "client-evil-jwks".to_string(),
            client_secret: Some(secret_sentinel.clone()),
            scopes: None,
            auto_provision: Some(false),
            enabled: Some(true),
            allow_private: Some(true),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let (st, body) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/auth/oidc/{evil_jwks_slug}/start"),
        None,
        Some(&OidcStartRequest {
            redirect_uri: "http://localhost:5173/auth/oidc/callback".to_string(),
        }),
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "poisoned discovery jwks_uri (NAT64 IMDS) must return 403 Forbidden, body={}",
        String::from_utf8_lossy(&body)
    );

    // 3. Mock B (Evil 302 Redirect): discovery returns 302 -> http://169.254.169.254/latest/meta-data/
    let listener_b = TcpListener::bind("127.0.0.1:0").await?;
    let addr_b = listener_b.local_addr()?;
    let mock_b = tokio::spawn(async move {
        if let Ok((mut socket, _)) = listener_b.accept().await {
            let _ = read_http_request(&mut socket).await;
            let resp = "HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            let _ = socket.write_all(resp.as_bytes()).await;
            let _ = socket.shutdown().await;
        }
    });

    let evil_redir_slug = format!("evil-redir-{}", &unique[..8]);
    let _: OidcProviderSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/oidc/providers",
        Some(&owner.token),
        Some(&CreateOidcProviderRequest {
            slug: evil_redir_slug.clone(),
            display_name: "Evil Redirect Provider".to_string(),
            issuer_url: format!("http://{addr_b}"),
            client_id: "client-evil-redir".to_string(),
            client_secret: Some(secret_sentinel.clone()),
            scopes: None,
            auto_provision: Some(false),
            enabled: Some(true),
            allow_private: Some(true),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let started_at = Instant::now();
    let (st, body) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/auth/oidc/{evil_redir_slug}/start"),
        None,
        Some(&OidcStartRequest {
            redirect_uri: "http://localhost:5173/auth/oidc/callback".to_string(),
        }),
    )
    .await?;
    let elapsed = started_at.elapsed();
    let body_text = String::from_utf8_lossy(&body);
    assert_ne!(
        st,
        StatusCode::OK,
        "302 redirect to IMDS must fail-closed (never 200 OK)"
    );
    assert!(
        elapsed < Duration::from_secs(3),
        "302 redirect to IMDS must be rejected immediately by redirect policy (not follow/timeout after {elapsed:?}): status={st}, body={body_text}"
    );
    assert!(
        body_text.to_ascii_lowercase().contains("redirect")
            || body_text.to_ascii_lowercase().contains("blocked")
            || st == StatusCode::FORBIDDEN,
        "302 redirect to IMDS must fail via SSRF redirect block (not upstream TCP connect error): status={st}, body={body_text}"
    );

    // 4. Verify client_secret is NEVER returned in admin or public provider listings.
    let (st_admin, raw_admin) = send_status::<()>(
        &app,
        Method::GET,
        "/api/v1/oidc/providers",
        Some(&owner.token),
        None,
    )
    .await?;
    assert_eq!(st_admin, StatusCode::OK);
    let raw_admin_str = String::from_utf8_lossy(&raw_admin);
    assert!(
        !raw_admin_str.contains(&secret_sentinel),
        "GET /api/v1/oidc/providers leaked client_secret!"
    );
    let admin_json: Vec<serde_json::Value> = serde_json::from_slice(&raw_admin)?;
    for item in &admin_json {
        assert!(
            item.get("client_secret").is_none(),
            "admin provider JSON must not contain client_secret field: {item}"
        );
    }

    let (st_pub, raw_pub) =
        send_status::<()>(&app, Method::GET, "/api/v1/auth/oidc/providers", None, None).await?;
    assert_eq!(st_pub, StatusCode::OK);
    let raw_pub_str = String::from_utf8_lossy(&raw_pub);
    assert!(
        !raw_pub_str.contains(&secret_sentinel),
        "GET /api/v1/auth/oidc/providers leaked client_secret!"
    );
    let pub_providers: Vec<PublicOidcProvider> = serde_json::from_slice(&raw_pub)?;
    assert!(
        pub_providers.iter().any(|p| p.slug == evil_token_slug),
        "public OIDC provider list should contain registered enabled provider"
    );

    mock_a.abort();
    mock_b.abort();
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

const TEST_OIDC_EC_PKCS8_DER_B64: &str = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgn6Ns2/VYGbEuQ2DunlCovLSTcTioux76GZOSPqrjgHihRANCAARaPcBpjtPMJtjdeqABVUTjW6E9ypEunjNEZLG+4AhlN551Acq4wAYzmcq+2/1M7AGH426p4AVejl154jvOM+Zd";
const TEST_OIDC_EC_JWK_X: &str = "Wj3AaY7TzCbY3XqgAVVE41uhPcqRLp4zRGSxvuAIZTc";
const TEST_OIDC_EC_JWK_Y: &str = "nnUByrjABjOZyr7b_UzsAYfjbqngBV6OXXniO84z5l0";
const TEST_OIDC_EC_KID: &str = "mock-es256-sig-1";

fn sign_es256_jwt(payload: &serde_json::Value) -> Result<String, Box<dyn std::error::Error>> {
    let der = STANDARD.decode(TEST_OIDC_EC_PKCS8_DER_B64)?;
    let key = EncodingKey::from_ec_der(&der);
    let mut header = JwtHeader::new(Algorithm::ES256);
    header.kid = Some(TEST_OIDC_EC_KID.to_string());
    Ok(jwt_encode(&header, payload, &key)?)
}

#[derive(Debug, Default)]
struct MockIdpState {
    expected_code: String,
    expected_challenge: String,
    expected_nonce: String,
    client_id: String,
    client_secret: String,
    email: String,
    name: String,
    sub_override: Option<String>,
    email_verified: bool,
    omit_id_token: bool,
    use_hs256: bool,
    pkce_verified_count: usize,
}

#[tokio::test]
async fn oidc_pkce_s256_end_to_end_replay_protection_and_auto_provision()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "oidc-pkce").await?;
    let unique = Uuid::new_v4().simple().to_string();

    let idp_state = Arc::new(Mutex::new(MockIdpState::default()));
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let issuer_url = format!("http://{addr}");

    let server_state = Arc::clone(&idp_state);
    let server_issuer = issuer_url.clone();
    let idp_handle = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let req = read_http_request(&mut socket).await;
            if req.path == "/.well-known/openid-configuration" {
                let doc = json!({
                    "issuer": server_issuer,
                    "authorization_endpoint": format!("{server_issuer}/authorize"),
                    "token_endpoint": format!("{server_issuer}/token"),
                    "jwks_uri": format!("{server_issuer}/jwks.json"),
                    "userinfo_endpoint": format!("{server_issuer}/userinfo"),
                })
                .to_string();
                write_http_json(&mut socket, "200 OK", &doc).await;
            } else if req.path == "/jwks.json" {
                let jwks = json!({
                    "keys": [{
                        "kty": "EC",
                        "crv": "P-256",
                        "use": "sig",
                        "alg": "ES256",
                        "kid": TEST_OIDC_EC_KID,
                        "x": TEST_OIDC_EC_JWK_X,
                        "y": TEST_OIDC_EC_JWK_Y,
                    }]
                })
                .to_string();
                write_http_json(&mut socket, "200 OK", &jwks).await;
            } else if req.path == "/token" {
                let form = parse_form_pairs(&req.body);
                let mut st = server_state.lock().await;
                let code = form.get("code").cloned().unwrap_or_default();
                let verifier = form.get("code_verifier").cloned().unwrap_or_default();
                let computed_challenge = compute_pkce_s256_challenge(&verifier);

                if code != st.expected_code || computed_challenge != st.expected_challenge {
                    let err_body = json!({
                        "error": "invalid_grant",
                        "error_description": "PKCE code_verifier S256 mismatch or invalid code",
                    })
                    .to_string();
                    write_http_json(&mut socket, "400 Bad Request", &err_body).await;
                    continue;
                }

                st.pkce_verified_count += 1;
                if st.omit_id_token {
                    let body = json!({
                        "access_token": "mock_access_token_xyz",
                        "token_type": "Bearer",
                    })
                    .to_string();
                    write_http_json(&mut socket, "200 OK", &body).await;
                    continue;
                }
                let exp = (Utc::now() + chrono::Duration::hours(1)).timestamp();
                let sub = st
                    .sub_override
                    .clone()
                    .unwrap_or_else(|| format!("oidc-sub-{}", st.email));
                let claims = json!({
                    "iss": server_issuer,
                    "sub": sub,
                    "aud": st.client_id,
                    "nonce": st.expected_nonce,
                    "exp": exp,
                    "email": st.email,
                    "email_verified": st.email_verified,
                    "name": st.name,
                });
                let id_token_opt = if st.use_hs256 {
                    sign_hs256_jwt(&st.client_secret, &claims).ok()
                } else {
                    sign_es256_jwt(&claims).ok()
                };
                let Some(id_token) = id_token_opt else {
                    write_http_json(
                        &mut socket,
                        "500 Internal Server Error",
                        r#"{"error":"sign_failed"}"#,
                    )
                    .await;
                    continue;
                };
                let body = json!({
                    "access_token": "mock_access_token_xyz",
                    "token_type": "Bearer",
                    "id_token": id_token,
                })
                .to_string();
                write_http_json(&mut socket, "200 OK", &body).await;
            } else if req.path == "/userinfo" {
                let st = server_state.lock().await;
                let sub = st
                    .sub_override
                    .clone()
                    .unwrap_or_else(|| format!("oidc-sub-{}", st.email));
                let body = json!({
                    "sub": sub,
                    "email": st.email,
                    "email_verified": st.email_verified,
                    "name": st.name,
                })
                .to_string();
                write_http_json(&mut socket, "200 OK", &body).await;
            } else {
                write_http_json(&mut socket, "404 Not Found", r#"{"error":"not_found"}"#).await;
            }
        }
    });

    // 1. Register provider with auto_provision: true.
    let slug_auto = format!("mock-idp-auto-{}", &unique[..8]);
    let client_id = "fdbase-pkce-client";
    let client_secret = "pkce_hs256_test_secret_key_2026";
    let _: OidcProviderSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/oidc/providers",
        Some(&owner.token),
        Some(&CreateOidcProviderRequest {
            slug: slug_auto.clone(),
            display_name: "Mock IdP Auto".to_string(),
            issuer_url: issuer_url.clone(),
            client_id: client_id.to_string(),
            client_secret: Some(client_secret.to_string()),
            scopes: Some("openid email profile".to_string()),
            auto_provision: Some(true),
            enabled: Some(true),
            allow_private: Some(true),
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 2. Call /start and verify PKCE S256 parameters in authorization_url.
    let start_resp: OidcStartResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/auth/oidc/{slug_auto}/start"),
        None,
        Some(&OidcStartRequest {
            redirect_uri: "http://localhost:5173/auth/oidc/callback".to_string(),
        }),
        StatusCode::OK,
    )
    .await?;

    let params = parse_url_query(&start_resp.authorization_url);
    assert_eq!(
        params.get("code_challenge_method").map(String::as_str),
        Some("S256"),
        "authorization_url must specify code_challenge_method=S256: {}",
        start_resp.authorization_url
    );
    let code_challenge = params
        .get("code_challenge")
        .cloned()
        .filter(|s| !s.is_empty())
        .ok_or("authorization_url missing code_challenge")?;
    let state_param = params
        .get("state")
        .cloned()
        .ok_or("authorization_url missing state")?;
    assert_eq!(state_param, start_resp.state);
    let nonce_param = params
        .get("nonce")
        .cloned()
        .filter(|s| !s.is_empty())
        .ok_or("authorization_url missing nonce")?;

    let provisioned_email = format!("alice-oidc-{}@example.com", &unique[..8]);
    let auth_code = format!("auth_code_{}", &unique[..10]);
    {
        let mut st = idp_state.lock().await;
        st.expected_code = auth_code.clone();
        st.expected_challenge = code_challenge;
        st.expected_nonce = nonce_param;
        st.client_id = client_id.to_string();
        st.client_secret = client_secret.to_string();
        st.email = provisioned_email.clone();
        st.name = "Alice OIDC".to_string();
        st.email_verified = true;
        st.omit_id_token = false;
        st.use_hs256 = false;
        st.sub_override = None;
    }

    // 3. Complete callback -> 200 OK with working session token for auto-provisioned user.
    let auth_resp: AuthResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/auth/oidc/{slug_auto}/callback"),
        None,
        Some(&OidcCallbackRequest {
            code: auth_code.clone(),
            state: start_resp.state.clone(),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(auth_resp.user.email, provisioned_email);
    assert_eq!(auth_resp.user.display_name, "Alice OIDC");
    assert_eq!(idp_state.lock().await.pkce_verified_count, 1);

    // Verify issued session token works on GET /api/v1/auth/me.
    let me_val: serde_json::Value = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/auth/me",
        Some(&auth_resp.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        me_val
            .get("user")
            .and_then(|u| u.get("email"))
            .and_then(|v| v.as_str()),
        Some(provisioned_email.as_str())
    );

    // 4. Replay attack: re-submitting exact same (code, state) MUST return 401 Unauthorized.
    let (st_replay, body_replay) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/auth/oidc/{slug_auto}/callback"),
        None,
        Some(&OidcCallbackRequest {
            code: auth_code,
            state: start_resp.state,
        }),
    )
    .await?;
    assert_eq!(
        st_replay,
        StatusCode::UNAUTHORIZED,
        "replayed OIDC callback must return 401 Unauthorized, body={}",
        String::from_utf8_lossy(&body_replay)
    );

    // 5. Auto-provision disabled: register second provider with auto_provision: false and
    //    attempt callback for an unknown email -> MUST fail with 403 Forbidden.
    let slug_no_auto = format!("mock-idp-noauto-{}", &unique[..8]);
    let _: OidcProviderSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/oidc/providers",
        Some(&owner.token),
        Some(&CreateOidcProviderRequest {
            slug: slug_no_auto.clone(),
            display_name: "Mock IdP No Auto Provision".to_string(),
            issuer_url: issuer_url.clone(),
            client_id: client_id.to_string(),
            client_secret: Some(client_secret.to_string()),
            scopes: None,
            auto_provision: Some(false),
            enabled: Some(true),
            allow_private: Some(true),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let start2: OidcStartResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/auth/oidc/{slug_no_auto}/start"),
        None,
        Some(&OidcStartRequest {
            redirect_uri: "http://localhost:5173/auth/oidc/callback".to_string(),
        }),
        StatusCode::OK,
    )
    .await?;
    let params2 = parse_url_query(&start2.authorization_url);
    let challenge2 = params2
        .get("code_challenge")
        .cloned()
        .ok_or("missing code_challenge on second start")?;
    let nonce2 = params2
        .get("nonce")
        .cloned()
        .ok_or("missing nonce on second start")?;

    let code2 = format!("auth_code_noauto_{}", &unique[..8]);
    {
        let mut st = idp_state.lock().await;
        st.expected_code = code2.clone();
        st.expected_challenge = challenge2;
        st.expected_nonce = nonce2;
        st.email = format!("unknown-stranger-{}@example.com", &unique[..8]);
        st.name = "Unknown Stranger".to_string();
    }

    let (st_noauto, body_noauto) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/auth/oidc/{slug_no_auto}/callback"),
        None,
        Some(&OidcCallbackRequest {
            code: code2,
            state: start2.state,
        }),
    )
    .await?;
    assert_eq!(
        st_noauto,
        StatusCode::FORBIDDEN,
        "unknown user with auto_provision=false must return 403 Forbidden, body={}",
        String::from_utf8_lossy(&body_noauto)
    );

    // 6. P1-S4 hardening: open redirect_uri rejected (400), HS256 / missing id_token /
    //    unverified email rejected (401), and hijacking linked user with a different `sub` rejected (403).
    let (st_open_redir, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/auth/oidc/{slug_auto}/start"),
        None,
        Some(&OidcStartRequest {
            redirect_uri: "https://evil.example/steal".to_string(),
        }),
    )
    .await?;
    assert_eq!(st_open_redir, StatusCode::BAD_REQUEST);

    for (case_label, email_verified, omit_id_token, use_hs256, sub_override, expected_status) in [
        (
            "missing_id_token",
            true,
            true,
            false,
            None,
            StatusCode::UNAUTHORIZED,
        ),
        (
            "hs256_alg_confusion",
            true,
            false,
            true,
            None,
            StatusCode::UNAUTHORIZED,
        ),
        (
            "unverified_email",
            false,
            false,
            false,
            None,
            StatusCode::UNAUTHORIZED,
        ),
        (
            "sub_hijack_existing_user",
            true,
            false,
            false,
            Some("attacker-different-sub".to_string()),
            StatusCode::FORBIDDEN,
        ),
    ] {
        let s: OidcStartResponse = send_json(
            &app,
            Method::POST,
            &format!("/api/v1/auth/oidc/{slug_auto}/start"),
            None,
            Some(&OidcStartRequest {
                redirect_uri: "http://localhost:5173/auth/oidc/callback".to_string(),
            }),
            StatusCode::OK,
        )
        .await?;
        let p = parse_url_query(&s.authorization_url);
        let code_case = format!("code_{case_label}_{}", &unique[..6]);
        {
            let mut st = idp_state.lock().await;
            st.expected_code = code_case.clone();
            st.expected_challenge = p.get("code_challenge").cloned().unwrap_or_default();
            st.expected_nonce = p.get("nonce").cloned().unwrap_or_default();
            st.email = provisioned_email.clone();
            st.email_verified = email_verified;
            st.omit_id_token = omit_id_token;
            st.use_hs256 = use_hs256;
            st.sub_override = sub_override;
        }
        let (st_case, body_case) = send_status(
            &app,
            Method::POST,
            &format!("/api/v1/auth/oidc/{slug_auto}/callback"),
            None,
            Some(&OidcCallbackRequest {
                code: code_case,
                state: s.state,
            }),
        )
        .await?;
        assert_eq!(
            st_case,
            expected_status,
            "OIDC security case '{case_label}' expected {expected_status}, got {st_case}: {}",
            String::from_utf8_lossy(&body_case)
        );
    }

    idp_handle.abort();
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn sessions_and_scoped_api_tokens_zero_plaintext_instant_revocation_and_scope_ceiling()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "tok-sec").await?;

    // 1. Reject invalid expires_in_days bounds (91 and 0 -> 400 Bad Request).
    for invalid_days in [91, 0] {
        let (st, body) = send_status(
            &app,
            Method::POST,
            "/api/v1/auth/tokens",
            Some(&owner.token),
            Some(&CreateApiTokenRequest {
                name: format!("Invalid TTL {invalid_days}"),
                scopes: vec!["read".to_string()],
                expires_in_days: Some(invalid_days),
            }),
        )
        .await?;
        assert_eq!(
            st,
            StatusCode::BAD_REQUEST,
            "expires_in_days={invalid_days} must return 400 BadRequest, body={}",
            String::from_utf8_lossy(&body)
        );
    }

    // 2. Create a read-only API token (scopes: ["read"], expires_in_days: 30).
    let ro_created: CreatedApiTokenResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/tokens",
        Some(&owner.token),
        Some(&CreateApiTokenRequest {
            name: "Read-Only CI Token".to_string(),
            scopes: vec!["read".to_string()],
            expires_in_days: Some(30),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert!(ro_created.token.starts_with("fdb_pat_"));
    assert_eq!(ro_created.summary.scopes, vec!["read".to_string()]);

    // 3. Raw SQL zero-plaintext audit on sessions.token_hash and api_tokens.token_hash.
    let session_hashes: Vec<String> =
        sqlx::query_scalar("SELECT token_hash FROM sessions WHERE org_id = $1")
            .bind(owner.org_id.as_uuid())
            .fetch_all(db.pool())
            .await?;
    assert!(!session_hashes.is_empty());
    for h in &session_hashes {
        assert!(
            is_sha256_hex(h),
            "sessions.token_hash must be 64-char SHA-256 hex, got: {h}"
        );
        assert_ne!(h, &owner.token, "sessions.token_hash stored raw JWT!");
        assert!(!h.contains('.'), "sessions.token_hash looks like raw JWT!");
    }

    let api_token_rows =
        sqlx::query("SELECT token_prefix, token_hash FROM api_tokens WHERE org_id = $1")
            .bind(owner.org_id.as_uuid())
            .fetch_all(db.pool())
            .await?;
    assert!(!api_token_rows.is_empty());
    for row in &api_token_rows {
        let prefix: String = row.try_get("token_prefix")?;
        let hash: String = row.try_get("token_hash")?;
        assert!(
            is_sha256_hex(&hash),
            "api_tokens.token_hash must be 64-char SHA-256 hex, got: {hash}"
        );
        assert_ne!(
            hash, ro_created.token,
            "api_tokens.token_hash stored raw PAT!"
        );
        assert!(
            !hash.starts_with("fdb_pat_"),
            "api_tokens.token_hash contains raw prefix!"
        );
        assert!(
            prefix.len() < ro_created.token.len(),
            "api_tokens.token_prefix must not store full raw PAT!"
        );
    }

    // 4. Read-only PAT: read routes return 200 OK.
    for read_path in ["/api/v1/auth/me", "/api/v1/spaces"] {
        let (st, body) =
            send_status::<()>(&app, Method::GET, read_path, Some(&ro_created.token), None).await?;
        assert_eq!(
            st,
            StatusCode::OK,
            "read-only PAT GET {read_path} must return 200 OK, body={}",
            String::from_utf8_lossy(&body)
        );
    }

    // 5. Read-only PAT: ALL write routes MUST return 403 Forbidden!
    let (st, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&ro_created.token),
        Some(&CreateSpaceRequest {
            name: "Blocked Space".to_string(),
            slug: None,
            description: None,
            accent_color: None,
        }),
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "read-only PAT POST /api/v1/spaces must return 403, body={}",
        String::from_utf8_lossy(&body)
    );

    let (st, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&ro_created.token),
        Some(&CreateDocumentRequest {
            space_id: owner.space_id,
            folder_id: None,
            title: "Blocked Doc".to_string(),
            content_md: Some("nope".to_string()),
        }),
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "read-only PAT POST /api/v1/kb/documents must return 403, body={}",
        String::from_utf8_lossy(&body)
    );

    let (st, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&ro_created.token),
        Some(&CreateConversationRequest {
            space_id: owner.space_id,
            title: Some("Blocked Conv".to_string()),
            agent_name: None,
            agent_color: None,
            provider_id: None,
            model_override: None,
        }),
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "read-only PAT POST /api/v1/conversations must return 403, body={}",
        String::from_utf8_lossy(&body)
    );

    let (st, body) = send_status(
        &app,
        Method::PATCH,
        "/api/v1/settings",
        Some(&ro_created.token),
        Some(&UpdateSystemSettingsRequest {
            site_name: Some("Hacked Name".to_string()),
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
        "read-only PAT PATCH /api/v1/settings must return 403, body={}",
        String::from_utf8_lossy(&body)
    );

    let (st, body) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/auth/tokens/{}", ro_created.summary.id),
        Some(&ro_created.token),
        None,
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "read-only PAT DELETE /api/v1/auth/tokens/{{id}} must return 403, body={}",
        String::from_utf8_lossy(&body)
    );

    // 6. Read+Write PAT: can POST /api/v1/spaces -> 201 Created.
    let rw_created: CreatedApiTokenResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/tokens",
        Some(&owner.token),
        Some(&CreateApiTokenRequest {
            name: "Read-Write Automation Token".to_string(),
            scopes: vec!["read".to_string(), "write".to_string()],
            expires_in_days: Some(30),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let _: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&rw_created.token),
        Some(&CreateSpaceRequest {
            name: "RW PAT Space".to_string(),
            slug: None,
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 7. Rotation: old token IMMEDIATELY returns 401, new token returns 200.
    let rotated: CreatedApiTokenResponse = send_json::<(), _>(
        &app,
        Method::POST,
        &format!("/api/v1/auth/tokens/{}/rotate", rw_created.summary.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_ne!(rotated.token, rw_created.token);

    let (st_old, _) = send_status::<()>(
        &app,
        Method::GET,
        "/api/v1/auth/me",
        Some(&rw_created.token),
        None,
    )
    .await?;
    assert_eq!(
        st_old,
        StatusCode::UNAUTHORIZED,
        "rotated-out API token must immediately return 401"
    );

    let (st_new, _) = send_status::<()>(
        &app,
        Method::GET,
        "/api/v1/auth/me",
        Some(&rotated.token),
        None,
    )
    .await?;
    assert_eq!(
        st_new,
        StatusCode::OK,
        "freshly rotated API token must return 200"
    );

    // 8. Instant Revocation: DELETE /api/v1/auth/tokens/{new_id} -> IMMEDIATELY 401.
    let (st_del, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/auth/tokens/{}", rotated.summary.id),
        Some(&owner.token),
        None,
    )
    .await?;
    assert_eq!(st_del, StatusCode::NO_CONTENT);

    let (st_after_rev, _) = send_status::<()>(
        &app,
        Method::GET,
        "/api/v1/auth/me",
        Some(&rotated.token),
        None,
    )
    .await?;
    assert_eq!(
        st_after_rev,
        StatusCode::UNAUTHORIZED,
        "revoked API token must immediately return 401"
    );

    // 9. Expired Token: backdate expires_at = now() - interval '1 minute' -> IMMEDIATELY 401.
    sqlx::query("UPDATE api_tokens SET expires_at = now() - interval '1 minute' WHERE id = $1")
        .bind(ro_created.summary.id)
        .execute(db.pool())
        .await?;
    let (st_exp, _) = send_status::<()>(
        &app,
        Method::GET,
        "/api/v1/auth/me",
        Some(&ro_created.token),
        None,
    )
    .await?;
    assert_eq!(
        st_exp,
        StatusCode::UNAUTHORIZED,
        "expired API token must immediately return 401"
    );

    // Ensure token list still works and never leaks plaintext.
    let listed_tokens: Vec<ApiTokenSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/auth/tokens",
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(listed_tokens.len() >= 3);

    // 10. Active Session Revocation: login a second session, check is_current, revoke other session.
    let second_login: AuthResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest {
            email: owner.email.clone(),
            password: owner.password.clone(),
        }),
        StatusCode::OK,
    )
    .await?;

    let sessions: Vec<SessionSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/auth/sessions",
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(sessions.len(), 2, "expected 2 active sessions");
    let current_count = sessions.iter().filter(|s| s.is_current).count();
    let other_sessions: Vec<&SessionSummary> = sessions.iter().filter(|s| !s.is_current).collect();
    assert_eq!(
        current_count, 1,
        "exactly one session must have is_current=true"
    );
    assert_eq!(
        other_sessions.len(),
        1,
        "exactly one session must have is_current=false"
    );
    let other_session_id = other_sessions[0].id;

    let (st_rev_sess, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/auth/sessions/{other_session_id}"),
        Some(&owner.token),
        None,
    )
    .await?;
    assert_eq!(st_rev_sess, StatusCode::NO_CONTENT);

    let (st_other_me, _) = send_status::<()>(
        &app,
        Method::GET,
        "/api/v1/auth/me",
        Some(&second_login.token),
        None,
    )
    .await?;
    assert_eq!(
        st_other_me,
        StatusCode::UNAUTHORIZED,
        "revoked other session must immediately return 401"
    );

    let (st_cur_me, _) = send_status::<()>(
        &app,
        Method::GET,
        "/api/v1/auth/me",
        Some(&owner.token),
        None,
    )
    .await?;
    assert_eq!(
        st_cur_me,
        StatusCode::OK,
        "current session must remain valid after revoking other session"
    );

    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn share_links_zero_plaintext_passcode_instant_revocation_and_strict_isolation()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "share-sec").await?;
    let (viewer_user, viewer_token) =
        create_user_and_login(&app, &owner.token, "share-viewer", Role::Member).await?;
    let (editor_user, editor_token) =
        create_user_and_login(&app, &owner.token, "share-editor", Role::Member).await?;

    // 1. Create Space A (Doc A1, Doc A2, Table T1) and Space B (Doc B1).
    let space_a: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&owner.token),
        Some(&CreateSpaceRequest {
            name: "Share Space A".to_string(),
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
            name: "Share Space B".to_string(),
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
            user_id: viewer_user.id,
            role: SpaceRole::Viewer,
        }),
        StatusCode::OK,
    )
    .await?;
    let _: SpaceMemberSummary = send_json(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{}/members", space_a.id),
        Some(&owner.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: editor_user.id,
            role: SpaceRole::Editor,
        }),
        StatusCode::OK,
    )
    .await?;

    const DOC_A1_MARKER: &str = "PUBLIC_DOC_A1_CONTENT_ONLY";
    const DOC_A2_SECRET: &str = "PRIVATE_DOC_A2_SIBLING_SECRET";
    const DOC_B1_SECRET: &str = "PRIVATE_DOC_B1_CROSS_SPACE_SECRET";

    let doc_a1: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&owner.token),
        Some(&CreateDocumentRequest {
            space_id: space_a.id,
            folder_id: None,
            title: "Doc A1 Shared".to_string(),
            content_md: Some(format!("# Shared\n{DOC_A1_MARKER}")),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let _doc_a2: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&owner.token),
        Some(&CreateDocumentRequest {
            space_id: space_a.id,
            folder_id: None,
            title: "Doc A2 Private".to_string(),
            content_md: Some(format!("Confidential sibling: {DOC_A2_SECRET}")),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let doc_b1: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&owner.token),
        Some(&CreateDocumentRequest {
            space_id: space_b.id,
            folder_id: None,
            title: "Doc B1 Private".to_string(),
            content_md: Some(format!("Confidential Space B: {DOC_B1_SECRET}")),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let table_t1: TableDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&owner.token),
        Some(&CreateTableRequest {
            space_id: space_a.id,
            name: "Shared Table T1".to_string(),
            description: Some("Read-only public table".to_string()),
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
        &format!("/api/v1/tables/{}/records", table_t1.table.id),
        Some(&owner.token),
        Some(&CreateRecordRequest {
            data: json!({ "title": "Row 1 Public Value" }),
            body_markdown: None,
            parent_record_id: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 2. RBAC: Viewer cannot create a share link -> 403 Forbidden.
    let (st_viewer, body_viewer) = send_status(
        &app,
        Method::POST,
        "/api/v1/shares",
        Some(&viewer_token),
        Some(&CreateShareLinkRequest {
            space_id: space_a.id,
            resource_kind: ShareResourceKind::KbDocument,
            resource_id: doc_a1.id.as_uuid(),
            title: None,
            passcode: None,
            expires_in_hours: Some(24),
        }),
    )
    .await?;
    assert_eq!(
        st_viewer,
        StatusCode::FORBIDDEN,
        "Viewer must not create share links, body={}",
        String::from_utf8_lossy(&body_viewer)
    );

    // Editor cannot create a share link for a doc belonging to Space B -> 400/403/404.
    for target_space_id in [space_a.id, space_b.id] {
        let (st_ed, body_ed) = send_status(
            &app,
            Method::POST,
            "/api/v1/shares",
            Some(&editor_token),
            Some(&CreateShareLinkRequest {
                space_id: target_space_id,
                resource_kind: ShareResourceKind::KbDocument,
                resource_id: doc_b1.id.as_uuid(),
                title: None,
                passcode: None,
                expires_in_hours: Some(24),
            }),
        )
        .await?;
        assert!(
            matches!(
                st_ed,
                StatusCode::BAD_REQUEST | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND
            ),
            "Editor must not create share link for Space B doc (space_id={target_space_id}), got {st_ed}, body={}",
            String::from_utf8_lossy(&body_ed)
        );
    }

    // 3. Create passcode-protected share link for Doc A1 and unprotected share link for Table T1.
    let raw_passcode = "Pass2026!";
    let doc_share: CreatedShareLinkResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/shares",
        Some(&editor_token),
        Some(&CreateShareLinkRequest {
            space_id: space_a.id,
            resource_kind: ShareResourceKind::KbDocument,
            resource_id: doc_a1.id.as_uuid(),
            title: Some("Public Doc A1".to_string()),
            passcode: Some(raw_passcode.to_string()),
            expires_in_hours: Some(24),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert!(doc_share.share_token.starts_with("fdb_shr_"));
    assert!(doc_share.summary.has_passcode);

    let table_share: CreatedShareLinkResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/shares",
        Some(&editor_token),
        Some(&CreateShareLinkRequest {
            space_id: space_a.id,
            resource_kind: ShareResourceKind::Table,
            resource_id: table_t1.table.id.as_uuid(),
            title: Some("Public Table T1".to_string()),
            passcode: None,
            expires_in_hours: Some(24),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert!(table_share.share_token.starts_with("fdb_shr_"));
    assert!(!table_share.summary.has_passcode);

    // 4. Zero-plaintext audit in PG17 share_links table.
    let share_row = sqlx::query(
        "SELECT token_prefix, token_hash, passcode_hash FROM share_links WHERE id = $1",
    )
    .bind(doc_share.summary.id)
    .fetch_one(db.pool())
    .await?;
    let stored_prefix: String = share_row.try_get("token_prefix")?;
    let stored_token_hash: String = share_row.try_get("token_hash")?;
    let stored_passcode_hash: Option<String> = share_row.try_get("passcode_hash")?;

    assert!(
        is_sha256_hex(&stored_token_hash),
        "share_links.token_hash must be 64-char SHA-256 hex, got: {stored_token_hash}"
    );
    assert_ne!(stored_token_hash, doc_share.share_token);
    assert!(!stored_token_hash.contains("fdb_shr_"));
    assert!(stored_prefix.len() < doc_share.share_token.len());

    let pass_hash = stored_passcode_hash.ok_or("expected passcode_hash to be populated")?;
    assert!(
        pass_hash.starts_with("$argon2"),
        "passcode_hash must be Argon2id PHC hash, got: {pass_hash}"
    );
    assert!(
        !pass_hash.contains(raw_passcode),
        "passcode_hash must never contain raw passcode"
    );

    // 5. Passcode gate on POST /api/v1/public/shares/{doc_token}.
    let doc_public_uri = format!("/api/v1/public/shares/{}", doc_share.share_token);
    let (st_no_pass, _) = send_status(
        &app,
        Method::POST,
        &doc_public_uri,
        None,
        Some(&AccessPublicShareRequest {
            passcode: None,
            ..Default::default()
        }),
    )
    .await?;
    assert_eq!(
        st_no_pass,
        StatusCode::FORBIDDEN,
        "access without passcode must return 403"
    );

    let (st_bad_pass, _) = send_status(
        &app,
        Method::POST,
        &doc_public_uri,
        None,
        Some(&AccessPublicShareRequest {
            passcode: Some("WrongPass!".to_string()),
            ..Default::default()
        }),
    )
    .await?;
    assert_eq!(
        st_bad_pass,
        StatusCode::FORBIDDEN,
        "access with wrong passcode must return 403"
    );

    let (st_ok_pass, raw_doc_resp) = send_status(
        &app,
        Method::POST,
        &doc_public_uri,
        None,
        Some(&AccessPublicShareRequest {
            passcode: Some(raw_passcode.to_string()),
            ..Default::default()
        }),
    )
    .await?;
    assert_eq!(
        st_ok_pass,
        StatusCode::OK,
        "access with valid passcode must return 200, body={}",
        String::from_utf8_lossy(&raw_doc_resp)
    );
    let raw_doc_text = String::from_utf8_lossy(&raw_doc_resp);
    assert!(raw_doc_text.contains(DOC_A1_MARKER));
    assert!(
        !raw_doc_text.contains(DOC_A2_SECRET),
        "public Doc A1 response leaked sibling Doc A2!"
    );
    assert!(
        !raw_doc_text.contains(DOC_B1_SECRET),
        "public Doc A1 response leaked cross-space Doc B1!"
    );
    let parsed_doc_share: PublicShareContent = serde_json::from_slice(&raw_doc_resp)?;
    match parsed_doc_share {
        PublicShareContent::KbDocument { document, .. } => {
            assert_eq!(document.id, doc_a1.id.as_uuid());
            assert!(document.content.contains(DOC_A1_MARKER));
        }
        other => return Err(format!("expected KbDocument share payload, got {other:?}").into()),
    }

    // Verify access_count incremented.
    let shares_list: Vec<ShareLinkSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/shares?space_id={}", space_a.id),
        Some(&editor_token),
        None,
        StatusCode::OK,
    )
    .await?;
    let doc_share_summary = shares_list
        .iter()
        .find(|s| s.id == doc_share.summary.id)
        .ok_or("doc share link missing from listing")?;
    assert_eq!(doc_share_summary.access_count, 1);

    // 6. Strict bearer blocking: using raw share token as Authorization: Bearer <share_token>
    //    on KB read & write routes MUST ALL return 401 Unauthorized!
    let (st_get_docs, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents?space_id={}", space_a.id),
        Some(&doc_share.share_token),
        None,
    )
    .await?;
    assert_eq!(
        st_get_docs,
        StatusCode::UNAUTHORIZED,
        "share token as Bearer on GET /api/v1/kb/documents must return 401"
    );

    let (st_post_doc, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&doc_share.share_token),
        Some(&CreateDocumentRequest {
            space_id: space_a.id,
            folder_id: None,
            title: "Illegal Share Write".to_string(),
            content_md: Some("nope".to_string()),
        }),
    )
    .await?;
    assert_eq!(
        st_post_doc,
        StatusCode::UNAUTHORIZED,
        "share token as Bearer on POST /api/v1/kb/documents must return 401"
    );

    let (st_patch_doc, _) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/kb/documents/{}", doc_a1.id),
        Some(&doc_share.share_token),
        Some(&UpdateDocumentRequest {
            title: Some("Tampered".to_string()),
            folder_id: None,
            content_md: None,
            expected_version: None,
        }),
    )
    .await?;
    assert_eq!(
        st_patch_doc,
        StatusCode::UNAUTHORIZED,
        "share token as Bearer on PATCH /api/v1/kb/documents/{{id}} must return 401"
    );

    let (st_del_doc, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/kb/documents/{}", doc_a1.id),
        Some(&doc_share.share_token),
        None,
    )
    .await?;
    assert_eq!(
        st_del_doc,
        StatusCode::UNAUTHORIZED,
        "share token as Bearer on DELETE /api/v1/kb/documents/{{id}} must return 401"
    );

    // 7. Table T1 share link returns fields + records read-only.
    let table_public_uri = format!("/api/v1/public/shares/{}", table_share.share_token);
    let table_content: PublicShareContent = send_json(
        &app,
        Method::POST,
        &table_public_uri,
        None,
        Some(&AccessPublicShareRequest {
            passcode: None,
            ..Default::default()
        }),
        StatusCode::OK,
    )
    .await?;
    match table_content {
        PublicShareContent::Table { table, .. } => {
            assert_eq!(table.id, table_t1.table.id.as_uuid());
            assert!(!table.fields.is_empty(), "shared table must return fields");
            assert_eq!(table.records.len(), 1, "shared table must return 1 record");
            assert_eq!(
                table.records[0].data.get("title").and_then(|v| v.as_str()),
                Some("Row 1 Public Value")
            );
        }
        other => return Err(format!("expected Table share payload, got {other:?}").into()),
    }

    // 8. Instant revocation: DELETE /api/v1/shares/{doc_share_id} -> IMMEDIATELY 404 NotFound.
    let (st_rev, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/shares/{}", doc_share.summary.id),
        Some(&editor_token),
        None,
    )
    .await?;
    assert_eq!(st_rev, StatusCode::NO_CONTENT);

    let (st_after_rev, _) = send_status(
        &app,
        Method::POST,
        &doc_public_uri,
        None,
        Some(&AccessPublicShareRequest {
            passcode: Some(raw_passcode.to_string()),
            ..Default::default()
        }),
    )
    .await?;
    assert_eq!(
        st_after_rev,
        StatusCode::NOT_FOUND,
        "revoked share link must immediately return 404"
    );

    // 9. Expiration: backdate Table T1 share link expires_at = now() - interval '1 minute' -> 404.
    sqlx::query("UPDATE share_links SET expires_at = now() - interval '1 minute' WHERE id = $1")
        .bind(table_share.summary.id)
        .execute(db.pool())
        .await?;
    let (st_after_exp, _) = send_status(
        &app,
        Method::POST,
        &table_public_uri,
        None,
        Some(&AccessPublicShareRequest {
            passcode: None,
            ..Default::default()
        }),
    )
    .await?;
    assert_eq!(
        st_after_exp,
        StatusCode::NOT_FOUND,
        "expired share link must immediately return 404"
    );

    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}
