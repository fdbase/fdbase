//! Stage VII (`v0.9.0`) consolidated E2E verification lock (`e2e_v0_9`).
//!
//! Exercises:
//! 1. Multi-client compatibility handshake (`GET /api/v1/capabilities` with `min_client_version`
//!    and `X-Client-Version`/`X-Client-Platform` evaluation), unified `GET /api/v1/shell/bootstrap`,
//!    single-use SHA-256 `pair-codes` & `web-ticket` consume-once replay rejection, and live
//!    authenticated `GET /api/v1/compute-nodes/{slug}/ws` JSON-RPC bridge.
//! 2. In-process mock `releases-worker` HTTP server serving Ed25519-signed `manifest.json` +
//!    `manifest.json.sig` + `.sha256` + binary (strict `404` JSON on unknown keys), verifying
//!    atomic signed upgrade, fail-closed 1-byte `.sig`/`.sha256` tamper rejection, and automatic
//!    rollback when a target binary fails `/healthz`.

mod common;

use std::collections::HashMap;
use std::fs;
use std::net::TcpListener as StdTcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command as StdCommand, Stdio};
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::State as AxumState;
use axum::http::{Method, Request, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use chrono::{Duration as ChronoDuration, Utc};
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};
use fdbase_proto::dto::compat::{
    ClientCapabilitiesResponse, ComputeNodeHeartbeatRequest, ComputeNodeHeartbeatResponse,
    PairCodeCreateResponse, PairCodeRedeemRequest, PairCodeRedeemResponse, ShellBootstrapResponse,
    WebTicketCreateResponse, WebTicketRedeemRequest, WebTicketRedeemResponse,
};
use fdbase_proto::dto::plugins::{CORE_PLUGIN_WORKSPACE, UpdatePluginStateRequest};
use fdbase_proto::{UpdateJobStatus, UpdateMode};
use fdbase_server::routes::auth::MeResponse;
use fdbase_updater::{
    BinarySwapConfig, KeyRing, ManifestVerifyPolicy, ReleaseArtifact, SignedReleaseManifest,
    UpdaterService, atomic_swap_binary, encode_spki_pem, generate_keypair, probe_healthz,
    rollback_binary, sha256_hex, sign_bytes, stage_and_verify_artifact,
    verify_and_parse_signed_manifest,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_util::sync::CancellationToken;
use tower::ServiceExt;
use uuid::Uuid;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Result<Self, Box<dyn std::error::Error>> {
        let dir = std::env::temp_dir().join(format!("fdbase-e2e-v09-{prefix}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct ChildGuard(Option<Child>);

impl ChildGuard {
    fn new(child: Child) -> Self {
        Self(Some(child))
    }

    fn terminate(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        self.terminate();
    }
}

fn allocate_free_local_port() -> Result<u16, Box<dyn std::error::Error>> {
    let listener = StdTcpListener::bind("127.0.0.1:0")?;
    Ok(listener.local_addr()?.port())
}

#[cfg(unix)]
fn write_executable_script(path: &Path, content: &[u8]) -> Result<(), Box<dyn std::error::Error>> {
    use std::os::unix::fs::PermissionsExt;

    fs::write(path, content)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o755))?;
    Ok(())
}

fn healthy_healthz_script(version: &str) -> Vec<u8> {
    format!(
        r#"#!/bin/sh
set -eu
python3 - "$HEALTH_PORT" "{version}" <<'PY'
import http.server, json, socketserver, sys
port = int(sys.argv[1])
version = sys.argv[2]
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/healthz":
            payload = json.dumps({{"status": "ok", "version": version}}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        else:
            self.send_response(404)
            self.end_headers()
    def log_message(self, format, *args):
        pass
class Server(socketserver.TCPServer):
    allow_reuse_address = True
with Server(("127.0.0.1", port), Handler) as httpd:
    httpd.serve_forever()
PY
"#
    )
    .into_bytes()
}

fn flip_one_base64_char(sig: &str) -> String {
    let mut bytes = sig.as_bytes().to_vec();
    if let Some(slot) = bytes.get_mut(8) {
        *slot = if *slot == b'A' { b'B' } else { b'A' };
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

#[derive(Clone)]
struct MockReleasesWorkerState {
    files: Arc<HashMap<String, (String, Vec<u8>)>>,
}

async fn mock_releases_handler(
    AxumState(state): AxumState<MockReleasesWorkerState>,
    uri: Uri,
) -> Response {
    let path = uri.path().to_string();
    if let Some((content_type, body)) = state.files.get(&path) {
        return (
            StatusCode::OK,
            [(header::CONTENT_TYPE, content_type.as_str())],
            body.clone(),
        )
            .into_response();
    }
    (
        StatusCode::NOT_FOUND,
        [(header::CONTENT_TYPE, "application/json")],
        serde_json::to_vec(&json!({
            "error": "not_found",
            "path": path,
        }))
        .unwrap_or_default(),
    )
        .into_response()
}

#[tokio::test]
async fn e2e_v0_9_multi_client_compat_bootstrap_pair_ticket_and_compute_ws()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "e2e-v09-compat").await?;
    let token = tenant.token.clone();

    // Toggle a space plugin off to verify space-scoped capability reporting.
    let _ = send_json::<_, Value>(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_WORKSPACE.to_string(),
            space_id: Some(tenant.space_id),
            enabled: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;

    // 1. GET /api/v1/capabilities — compatible client header.
    let compat_req = Request::builder()
        .method(Method::GET)
        .uri(format!("/api/v1/capabilities?space_id={}", tenant.space_id))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header("x-client-platform", "ios")
        .header("x-client-version", "0.1.0")
        .body(Body::empty())?;
    let compat_resp = app.clone().oneshot(compat_req).await?;
    assert_eq!(compat_resp.status(), StatusCode::OK);
    assert_eq!(
        compat_resp
            .headers()
            .get("x-fdbase-client-compatible")
            .and_then(|v| v.to_str().ok()),
        Some("true")
    );
    let compat_caps: ClientCapabilitiesResponse =
        serde_json::from_slice(&to_bytes(compat_resp.into_body(), 1024 * 1024).await?)?;
    assert_eq!(compat_caps.api_version, "v1");
    assert_eq!(compat_caps.min_client_version.desktop, "0.1.0");
    assert_eq!(compat_caps.min_client_version.ios, "0.1.0");
    assert_eq!(compat_caps.min_client_version.android, "0.1.0");
    assert!(compat_caps.client_compatible);
    assert!(!compat_caps.update_required);
    assert!(
        !compat_caps
            .enabled_plugins
            .contains(&CORE_PLUGIN_WORKSPACE.to_string())
    );

    // 2. GET /api/v1/capabilities — outdated client version flags update_required cleanly.
    let stale_req = Request::builder()
        .method(Method::GET)
        .uri("/api/v1/capabilities")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header("x-client-platform", "android")
        .header("x-client-version", "0.0.8")
        .body(Body::empty())?;
    let stale_resp = app.clone().oneshot(stale_req).await?;
    assert_eq!(stale_resp.status(), StatusCode::OK);
    assert_eq!(
        stale_resp
            .headers()
            .get("x-fdbase-client-compatible")
            .and_then(|v| v.to_str().ok()),
        Some("false")
    );
    let stale_caps: ClientCapabilitiesResponse =
        serde_json::from_slice(&to_bytes(stale_resp.into_body(), 1024 * 1024).await?)?;
    assert!(!stale_caps.client_compatible);
    assert!(stale_caps.update_required);
    assert_eq!(stale_caps.required_min_version.as_deref(), Some("0.1.0"));

    // 3. GET /api/v1/shell/bootstrap unified payload.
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

    // 4. Pair-code create -> preview twice (200, non-consuming) -> redeem (200) -> replay (401).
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

    let preview_req = fdbase_proto::dto::compat::PairCodePreviewRequest {
        code: pair_created.code.clone(),
    };
    let preview_1: fdbase_proto::dto::compat::PairCodePreviewResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/pair-codes/preview",
        None,
        Some(&preview_req),
        StatusCode::OK,
    )
    .await?;
    let preview_2: fdbase_proto::dto::compat::PairCodePreviewResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/pair-codes/preview",
        None,
        Some(&preview_req),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        preview_1.verification_fingerprint,
        preview_2.verification_fingerprint
    );
    assert_eq!(preview_1.verification_fingerprint.len(), 6);
    assert!(preview_1.ttl_seconds <= 120);

    let pair_redeemed: PairCodeRedeemResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/pair-codes/redeem",
        None,
        Some(&PairCodeRedeemRequest {
            code: pair_created.code.clone(),
            device_name: Some("iPhone 17".to_string()),
            platform: Some("ios".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    let pair_me: MeResponse = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/auth/me",
        Some(&pair_redeemed.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(pair_me.user.id, tenant.user_id);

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

    // 5. Web-ticket create -> redeem -> verify Bearer JWT -> immediate 401 replay rejection.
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

    // 6. Compute-node HTTP heartbeat + live authenticated JSON-RPC 2.0 WebSocket bridge.
    let hb: ComputeNodeHeartbeatResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/compute-nodes/heartbeat",
        Some(&token),
        Some(&ComputeNodeHeartbeatRequest {
            slug: "edge-mac-01".to_string(),
            name: Some("Edge Mac".to_string()),
            kind: Some("desktop_local".to_string()),
            protocol_version: Some("1.0".to_string()),
            max_slots: 4,
            active_slots: 1,
            capabilities: vec!["local_files".to_string()],
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(hb.slug, "edge-mac-01");
    assert_eq!(hb.status, "online");

    let (unauth_status, _) = send_status::<()>(
        &app,
        Method::GET,
        "/api/v1/compute-nodes/edge-mac-01/ws",
        None,
        None,
    )
    .await?;
    assert_eq!(unauth_status, StatusCode::UNAUTHORIZED);

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let shutdown = state.shutdown.clone();
    let server_router = app.clone();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, server_router)
            .with_graceful_shutdown(shutdown.cancelled_owned())
            .await;
    });

    let ws_url = format!("ws://{addr}/api/v1/compute-nodes/edge-mac-01/ws?token={token}");
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(&ws_url).await?;

    // heartbeat
    ws_stream
        .send(WsMessage::Text(
            json!({ "jsonrpc": "2.0", "id": "hb-1", "method": "heartbeat", "params": {} })
                .to_string()
                .into(),
        ))
        .await?;
    let hb_frame = tokio::time::timeout(Duration::from_secs(5), ws_stream.next())
        .await?
        .ok_or("missing ws heartbeat reply")??;
    let hb_json: Value = serde_json::from_str(&hb_frame.into_text()?)?;
    assert_eq!(hb_json["id"], "hb-1");
    assert_eq!(hb_json["result"]["ok"], true);
    assert_eq!(hb_json["result"]["slug"], "edge-mac-01");

    // ping
    ws_stream
        .send(WsMessage::Text(
            json!({ "jsonrpc": "2.0", "id": "ping-1", "method": "ping" })
                .to_string()
                .into(),
        ))
        .await?;
    let ping_frame = tokio::time::timeout(Duration::from_secs(5), ws_stream.next())
        .await?
        .ok_or("missing ws ping reply")??;
    let ping_json: Value = serde_json::from_str(&ping_frame.into_text()?)?;
    assert_eq!(ping_json["id"], "ping-1");
    assert_eq!(ping_json["result"]["pong"], true);

    // echo
    ws_stream
        .send(WsMessage::Text(
            json!({
                "jsonrpc": "2.0",
                "id": "echo-1",
                "method": "echo",
                "params": { "probe": "v0.9.0" }
            })
            .to_string()
            .into(),
        ))
        .await?;
    let echo_frame = tokio::time::timeout(Duration::from_secs(5), ws_stream.next())
        .await?
        .ok_or("missing ws echo reply")??;
    let echo_json: Value = serde_json::from_str(&echo_frame.into_text()?)?;
    assert_eq!(echo_json["id"], "echo-1");
    assert_eq!(echo_json["result"]["echo"]["probe"], "v0.9.0");

    ws_stream.close(None).await?;
    drop(ws_stream);
    state.shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;
    cleanup_tenant(&db, &tenant, &tmp_dir).await;

    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn e2e_v0_9_updater_releases_worker_signed_upgrade_and_broken_rollback()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, app_tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let owner = seed_isolated_org_and_login(&app, &db, "e2e-v09-updater").await?;
    let work_dir = TempDirGuard::new("releases-worker")?;

    // Build Ed25519 release signing keypair + SPKI PEM keyring.
    let (release_sec, release_pub_b64) = generate_keypair();
    let release_pub_pem = encode_spki_pem(&release_pub_b64)?;
    let keyring = KeyRing::from_single_key("release-key-v09", &release_pub_pem);

    // Prepare initial v0.8.0 binary, healthy v0.9.0 upgrade binary, and broken v0.9.1-broken binary.
    let v08_bytes = healthy_healthz_script("0.8.0");
    let v09_bytes = healthy_healthz_script("0.9.0");
    let v09_sha = sha256_hex(&v09_bytes);
    let v09_sig = sign_bytes(&release_sec, &v09_bytes)?;

    let broken_bytes = b"#!/bin/sh\nexit 1\n".to_vec();
    let broken_sha = sha256_hex(&broken_bytes);
    let broken_sig = sign_bytes(&release_sec, &broken_bytes)?;

    // Start in-process mock `releases-worker` HTTP server.
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let base_url = format!("http://{addr}");

    let unique_channel = format!("v09-{}", Uuid::new_v4().simple());
    let manifest_v09 = SignedReleaseManifest {
        version: "0.9.0".to_string(),
        channel: unique_channel.clone(),
        min_compatible_version: "0.8.0".to_string(),
        published_at: Utc::now() - ChronoDuration::minutes(1),
        seq: 9,
        expires_at: Some(Utc::now() + ChronoDuration::hours(24)),
        key_id: Some("release-key-v09".to_string()),
        notes_md: "Stage VII v0.9.0 signed release".to_string(),
        artifacts: vec![ReleaseArtifact {
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            url: format!("{base_url}/releases/v0.9.0/fdbased.bin"),
            sha256: v09_sha.clone(),
            signature_b64: v09_sig.clone(),
            size_bytes: v09_bytes.len() as u64,
        }],
    };
    let manifest_raw = serde_json::to_vec(&manifest_v09)?;
    let manifest_sig = sign_bytes(&release_sec, &manifest_raw)?;

    let mut files: HashMap<String, (String, Vec<u8>)> = HashMap::new();
    files.insert(
        "/releases/manifest.json".to_string(),
        ("application/json".to_string(), manifest_raw.clone()),
    );
    files.insert(
        "/releases/manifest.json.sig".to_string(),
        (
            "text/plain; charset=utf-8".to_string(),
            manifest_sig.as_bytes().to_vec(),
        ),
    );
    files.insert(
        "/releases/v0.9.0/fdbased.bin".to_string(),
        ("application/octet-stream".to_string(), v09_bytes.clone()),
    );
    files.insert(
        "/releases/v0.9.0/fdbased.bin.sha256".to_string(),
        (
            "text/plain; charset=utf-8".to_string(),
            format!("{v09_sha}  fdbased.bin\n").into_bytes(),
        ),
    );
    files.insert(
        "/releases/v0.9.1-broken/fdbased.bin".to_string(),
        ("application/octet-stream".to_string(), broken_bytes.clone()),
    );
    files.insert(
        "/releases/v0.9.1-broken/fdbased.bin.sha256".to_string(),
        (
            "text/plain; charset=utf-8".to_string(),
            format!("{broken_sha}  fdbased.bin\n").into_bytes(),
        ),
    );

    let worker_shutdown = CancellationToken::new();
    let worker_cancel = worker_shutdown.clone();
    let worker_router = Router::new()
        .route("/releases/{*rest}", get(mock_releases_handler))
        .fallback(mock_releases_handler)
        .with_state(MockReleasesWorkerState {
            files: Arc::new(files),
        });
    let worker_task = tokio::spawn(async move {
        let _ = axum::serve(listener, worker_router)
            .with_graceful_shutdown(worker_cancel.cancelled_owned())
            .await;
    });

    let http = reqwest::Client::new();

    // Verify unknown keys return strict 404 JSON (never SPA HTML fallback).
    let missing_resp = http
        .get(format!("{base_url}/releases/v9.9.9/nonexistent.bin"))
        .send()
        .await?;
    assert_eq!(missing_resp.status(), StatusCode::NOT_FOUND);
    let missing_ct = missing_resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(missing_ct.contains("application/json"));
    let missing_body: Value = missing_resp.json().await?;
    assert_eq!(missing_body["error"], "not_found");

    // (a) Valid Ed25519-signed 0.8.0 -> 0.9.0 atomic upgrade via UpdaterService + mock releases-worker.
    let target_path = work_dir.path().join("fdbased");
    let swap_cfg = BinarySwapConfig::for_target(&target_path);
    write_executable_script(&target_path, &v08_bytes)?;

    let updater = UpdaterService::new("0.8.0")?
        .with_db(db.clone())
        .with_channel(&unique_channel)
        .with_manifest_url(format!("{base_url}/releases/manifest.json"))
        .with_allow_private_manifest_url(true)
        .with_keyring(keyring.clone())
        .with_min_seq(8)
        .with_require_manifest_sig(true);

    let check = updater.check_for_updates().await?;
    assert!(check.update_available);
    assert_eq!(check.latest_version.as_deref(), Some("0.9.0"));

    let fetched_bin = http
        .get(format!("{base_url}/releases/v0.9.0/fdbased.bin"))
        .send()
        .await?
        .bytes()
        .await?;
    let fetched_sha_line = http
        .get(format!("{base_url}/releases/v0.9.0/fdbased.bin.sha256"))
        .send()
        .await?
        .text()
        .await?;
    let fetched_sha = fetched_sha_line
        .split_whitespace()
        .next()
        .ok_or("missing sha256 digest in .sha256 file")?;
    assert_eq!(fetched_sha, v09_sha);

    let job_ok = updater
        .record_update_job(
            "0.8.0",
            "0.9.0",
            UpdateMode::Binary,
            UpdateJobStatus::Applying,
            None,
            Some(owner.user_id),
        )
        .await?;

    stage_and_verify_artifact(
        &fetched_bin,
        fetched_sha,
        &release_pub_pem,
        &v09_sig,
        &swap_cfg.staging_path,
    )?;
    atomic_swap_binary(&swap_cfg)?;

    let port_v09 = allocate_free_local_port()?;
    let mut child_v09 = ChildGuard::new(
        StdCommand::new(&swap_cfg.target_path)
            .env("HEALTH_PORT", port_v09.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?,
    );
    probe_healthz(
        &format!("http://127.0.0.1:{port_v09}/healthz"),
        Duration::from_secs(5),
        Duration::from_millis(50),
    )
    .await?;
    child_v09.terminate();

    let job_ok_done = updater
        .finish_update_job(job_ok.id, UpdateJobStatus::Succeeded, None, None)
        .await?;
    assert_eq!(job_ok_done.status, UpdateJobStatus::Succeeded);
    assert_eq!(sha256_hex(&fs::read(&swap_cfg.target_path)?), v09_sha);

    // (b) 1-byte tampered `.sig` AND 1-byte tampered `.sha256` fail closed without touching binary.
    let tampered_sig = flip_one_base64_char(&manifest_sig);
    let policy = ManifestVerifyPolicy {
        min_seq: 8,
        now: Utc::now(),
        require_expires_at: true,
    };
    assert!(
        verify_and_parse_signed_manifest(&manifest_raw, &tampered_sig, &keyring, &policy).is_err(),
        "1-byte tampered manifest.json.sig must fail closed"
    );

    let mut tampered_sha = v09_sha.clone();
    let replacement_hex = if tampered_sha.starts_with('0') {
        "1"
    } else {
        "0"
    };
    tampered_sha.replace_range(0..1, replacement_hex);
    assert!(
        stage_and_verify_artifact(
            &fetched_bin,
            &tampered_sha,
            &release_pub_pem,
            &v09_sig,
            &swap_cfg.staging_path,
        )
        .is_err(),
        "1-byte tampered .sha256 digest must fail closed"
    );
    assert_eq!(
        sha256_hex(&fs::read(&swap_cfg.target_path)?),
        v09_sha,
        "installed binary must remain byte-for-byte untouched after tamper rejection"
    );

    // (c) Broken target binary (v0.9.1-broken) fails /healthz and rolls back automatically to v0.9.0.
    let fetched_broken = http
        .get(format!("{base_url}/releases/v0.9.1-broken/fdbased.bin"))
        .send()
        .await?
        .bytes()
        .await?;
    let job_broken = updater
        .record_update_job(
            "0.9.0",
            "0.9.1-broken",
            UpdateMode::Binary,
            UpdateJobStatus::Applying,
            Some(&swap_cfg.backup_path.display().to_string()),
            Some(owner.user_id),
        )
        .await?;

    stage_and_verify_artifact(
        &fetched_broken,
        &broken_sha,
        &release_pub_pem,
        &broken_sig,
        &swap_cfg.staging_path,
    )?;
    atomic_swap_binary(&swap_cfg)?;

    let port_broken = allocate_free_local_port()?;
    let mut child_broken = ChildGuard::new(
        StdCommand::new(&swap_cfg.target_path)
            .env("HEALTH_PORT", port_broken.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?,
    );
    let broken_probe = probe_healthz(
        &format!("http://127.0.0.1:{port_broken}/healthz"),
        Duration::from_millis(350),
        Duration::from_millis(50),
    )
    .await;
    child_broken.terminate();
    assert!(
        broken_probe.is_err(),
        "broken binary must fail /healthz probe"
    );

    rollback_binary(&swap_cfg)?;
    let job_rolled_back = updater
        .finish_update_job(
            job_broken.id,
            UpdateJobStatus::RolledBack,
            None,
            Some("v0.9.1-broken failed /healthz; rolled back to v0.9.0"),
        )
        .await?;
    assert_eq!(job_rolled_back.status, UpdateJobStatus::RolledBack);

    // Confirm restored binary matches v0.9.0 SHA-256 and passes /healthz again.
    assert_eq!(sha256_hex(&fs::read(&swap_cfg.target_path)?), v09_sha);
    let port_restored = allocate_free_local_port()?;
    let mut child_restored = ChildGuard::new(
        StdCommand::new(&swap_cfg.target_path)
            .env("HEALTH_PORT", port_restored.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?,
    );
    probe_healthz(
        &format!("http://127.0.0.1:{port_restored}/healthz"),
        Duration::from_secs(5),
        Duration::from_millis(50),
    )
    .await?;
    child_restored.terminate();

    worker_shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), worker_task).await;
    cleanup_tenant(&db, &owner, &app_tmp_dir).await;

    Ok(())
}
