//! End-to-End Verification for the 4 Pure-Rust Data Plugins, 7-Plugin Conformance Gate,
//! and `.fdbpkg` / TUF-Lite Supply-Chain Signing (`e2e_v0_7_data_plugins`, T46).
//!
//! Verifies against real PostgreSQL 17, live TCP/WebSocket Axum `fdbase-server`, real compiled
//! pure-Rust sidecar binaries, and `target/debug/fdbase-conformance`:
//! 1. All 4 pure-Rust data sidecars (`ext-office-refinery`, `ext-conn-feishu`,
//!    `ext-matrix-extractor`, `ext-webhook-ingest`) connected simultaneously over real Wire v2
//!    Reverse-WS: DOCX/XLSX roundtrip + spoofed PDF rejection, 2-page incremental Feishu cursor
//!    resume + antiloop echo suppression + fail-closed ACL mirror, bilingual EN/ZH matrix
//!    extraction with exact provenance, and HMAC-SHA256 webhook ingest + forged/replay rejection.
//! 2. `fdbase-conformance --json manifest` AND `fdbase-conformance --json wire` across ALL 7
//!    curated pure-Rust plugins (`14/14 PASS`, zero zombies).
//! 3. `.fdbpkg` packaging + Ed25519 signing/verification + safe extraction + 1-byte tamper
//!    fail-closed rejection + TUF-Lite signed `index.json` verification + curated 14-entry
//!    `../fdbase-plugins/registry/index.json` audit (zero legacy Go plugins).

mod common;

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use axum::http::{Method, StatusCode};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use chrono::{Duration as ChronoDuration, Utc};
use common::{PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json};
use fdbase_ext::package::{
    FDBPKG_MANIFEST_FILENAME, FdbpkgLimits, build_test_fdbpkg_tar_gz, extract_fdbpkg_safely,
    verify_and_validate_fdbpkg,
};
use fdbase_ext::registry::{
    REGISTRY_INDEX_SCHEMA_VERSION_V1, RegistryIndexSnapshot, RegistryPackageEntry,
    RegistryTrustStore, TufLiteVerifier,
};
use fdbase_ext::{WireHttpInvokeParams, WireHttpInvokeResult, WirePluginInfo};
use fdbase_platform::webhooks::hmac_sha256;
use fdbase_proto::dto::auth::{CreateApiTokenRequest, CreatedApiTokenResponse};
use fdbase_server::build_router;
use fdbase_updater::crypto::{encode_spki_pem, generate_keypair, sha256_hex, sign_bytes};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::process::{Child, Command};
use tokio::sync::Mutex;
use uuid::Uuid;

const SEVEN_PLUGINS: [&str; 7] = [
    "channel-feishu",
    "channel-wecom",
    "channel-email",
    "ext-office-refinery",
    "ext-conn-feishu",
    "ext-matrix-extractor",
    "ext-webhook-ingest",
];

const LEGACY_GO_PLUGINS: [&str; 10] = [
    "ext-office-tools",
    "ext-office-preview",
    "plugin-tables-pro",
    "ext-ambient-capture",
    "ext-external-portal",
    "ext-atomic-handover",
    "ext-ceo-cockpit",
    "channel-wechat-clawbot",
    "channel-whatsapp-cloud",
    "channel-dingtalk",
];

struct ChildKillGuard {
    name: String,
    child: Option<Child>,
    stdout_buf: Arc<Mutex<String>>,
    stderr_buf: Arc<Mutex<String>>,
}

impl ChildKillGuard {
    fn spawn_with_logs(name: &str, mut cmd: Command) -> Result<Self, Box<dyn std::error::Error>> {
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = cmd.spawn()?;
        let stdout_buf = Arc::new(Mutex::new(String::new()));
        let stderr_buf = Arc::new(Mutex::new(String::new()));

        if let Some(mut stdout) = child.stdout.take() {
            let buf = Arc::clone(&stdout_buf);
            tokio::spawn(async move {
                let mut tmp = Vec::new();
                let _ = stdout.read_to_end(&mut tmp).await;
                let mut guard = buf.lock().await;
                guard.push_str(&String::from_utf8_lossy(&tmp));
            });
        }
        if let Some(mut stderr) = child.stderr.take() {
            let buf = Arc::clone(&stderr_buf);
            tokio::spawn(async move {
                let mut tmp = Vec::new();
                let _ = stderr.read_to_end(&mut tmp).await;
                let mut guard = buf.lock().await;
                guard.push_str(&String::from_utf8_lossy(&tmp));
            });
        }

        Ok(Self {
            name: name.to_string(),
            child: Some(child),
            stdout_buf,
            stderr_buf,
        })
    }

    fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        if let Some(ref mut child) = self.child {
            child.try_wait()
        } else {
            Ok(None)
        }
    }

    async fn kill_and_wait(&mut self) -> Result<(), Box<dyn std::error::Error>> {
        if let Some(ref mut child) = self.child {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        self.child = None;
        Ok(())
    }

    async fn logs(&self) -> (String, String) {
        let out = self.stdout_buf.lock().await.clone();
        let err = self.stderr_buf.lock().await.clone();
        (out, err)
    }
}

impl Drop for ChildKillGuard {
    fn drop(&mut self) {
        if let Some(ref mut child) = self.child {
            let _ = child.start_kill();
        }
    }
}

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Result<Self, std::io::Error> {
        let dir =
            std::env::temp_dir().join(format!("fdbase-t46-{prefix}-{}", Uuid::new_v4().simple()));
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

fn workspace_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn plugins_repo_dir() -> PathBuf {
    if let Ok(val) = std::env::var("FDBASE_PLUGINS_DIR")
        && !val.trim().is_empty()
    {
        return PathBuf::from(val);
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../plugins")
}

fn require_sidecar_e2e() -> bool {
    std::env::var("REQUIRE_SIDECAR_E2E").is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
}

fn plugin_binary_path(plugins_dir: &Path, slug: &str) -> PathBuf {
    let exe_suffix = std::env::consts::EXE_SUFFIX;
    plugins_dir
        .join("target/debug")
        .join(format!("{slug}{exe_suffix}"))
}

fn plugin_manifest_path(plugins_dir: &Path, slug: &str) -> PathBuf {
    plugins_dir
        .join("plugins")
        .join(slug)
        .join("fdbase-extension.json")
}

fn locate_conformance_binary(root: &Path) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let exe_suffix = std::env::consts::EXE_SUFFIX;
    let bin_file = format!("fdbase-conformance{exe_suffix}");
    let primary = root.join("target/debug").join(&bin_file);
    if primary.is_file() {
        return Ok(primary);
    }

    if let Ok(exe) = std::env::current_exe()
        && let Some(debug_dir) = exe.parent().and_then(Path::parent)
    {
        let sibling = debug_dir.join(&bin_file);
        if sibling.is_file() {
            return Ok(sibling);
        }
    }

    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".to_string());
    let build_out = std::process::Command::new(&cargo)
        .current_dir(root)
        .args(["build", "--bin", "fdbase-conformance"])
        .output()?;
    if !build_out.status.success() {
        return Err(format!(
            "cargo build --bin fdbase-conformance failed ({}):\nstdout: {}\nstderr: {}",
            build_out.status,
            String::from_utf8_lossy(&build_out.stdout),
            String::from_utf8_lossy(&build_out.stderr)
        )
        .into());
    }

    if primary.is_file() {
        return Ok(primary);
    }

    Err(format!(
        "compiled fdbase-conformance binary not found at '{}'",
        primary.display()
    )
    .into())
}

fn hex_encode_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn compute_webhook_signature(secret: &[u8], timestamp: i64, body: &[u8]) -> String {
    let mut signed = Vec::with_capacity(24 + body.len());
    signed.extend_from_slice(timestamp.to_string().as_bytes());
    signed.push(b'.');
    signed.extend_from_slice(body);
    let mac = hmac_sha256(secret, &signed);
    format!("sha256={}", hex_encode_lower(&mac))
}

#[derive(Debug, Clone)]
struct MockHttpRequest {
    method: String,
    path: String,
    query: HashMap<String, String>,
    headers: HashMap<String, String>,
}

struct MockFeishuServer {
    base_url: String,
    auth_calls: Arc<AtomicUsize>,
    handle: tokio::task::JoinHandle<()>,
}

impl MockFeishuServer {
    async fn start() -> Result<Self, Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let auth_calls = Arc::new(AtomicUsize::new(0));
        let auth_ref = Arc::clone(&auth_calls);

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let auth = Arc::clone(&auth_ref);
                tokio::spawn(async move {
                    let Ok(parsed) = read_mock_http_request(&mut stream).await else {
                        return;
                    };
                    let (status, body) = route_mock_feishu(&parsed, &auth);
                    let resp = format!(
                        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        Ok(Self {
            base_url: format!("http://{addr}/open-apis"),
            auth_calls,
            handle,
        })
    }
}

impl Drop for MockFeishuServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

async fn read_mock_http_request(
    stream: &mut tokio::net::TcpStream,
) -> Result<MockHttpRequest, Box<dyn std::error::Error + Send + Sync>> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 1024];
    let header_end = loop {
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            return Err("eof before HTTP headers".into());
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };

    let header_text = String::from_utf8_lossy(&buf[..header_end]);
    let mut lines = header_text.split("\r\n");
    let req_line = lines.next().unwrap_or_default();
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or_default().to_string();
    let raw_target = parts.next().unwrap_or_default();
    let (path, query_str) = match raw_target.split_once('?') {
        Some((p, q)) => (p.to_string(), q),
        None => (raw_target.to_string(), ""),
    };

    let mut query = HashMap::new();
    for pair in query_str.split('&').filter(|s| !s.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        query.insert(k.to_string(), v.to_string());
    }

    let mut headers = HashMap::new();
    let mut content_length = 0usize;
    for line in lines.filter(|l| !l.is_empty()) {
        if let Some((k, v)) = line.split_once(':') {
            let lower = k.trim().to_ascii_lowercase();
            let val = v.trim().to_string();
            if lower == "content-length" {
                content_length = val.parse::<usize>().unwrap_or(0);
            }
            headers.insert(lower, val);
        }
    }

    while buf.len() < header_end + content_length {
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }

    Ok(MockHttpRequest {
        method,
        path,
        query,
        headers,
    })
}

fn route_mock_feishu(req: &MockHttpRequest, auth_calls: &AtomicUsize) -> (u16, String) {
    if req.method == "POST" && req.path == "/open-apis/auth/v3/tenant_access_token/internal" {
        let count = auth_calls.fetch_add(1, Ordering::SeqCst) + 1;
        return (
            200,
            json!({
                "code": 0,
                "msg": "ok",
                "tenant_access_token": format!("t-e2e-token-{count}"),
                "expire": 7200
            })
            .to_string(),
        );
    }

    let auth_ok = req
        .headers
        .get("authorization")
        .is_some_and(|v| v.starts_with("Bearer t-e2e-token-"));
    if !auth_ok {
        return (
            401,
            json!({ "code": 99991663, "msg": "invalid access token" }).to_string(),
        );
    }

    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/open-apis/bitable/v1/apps/app_e2e/tables/tbl_deals/records") => {
            match req.query.get("page_token").map(String::as_str) {
                None => (
                    200,
                    json!({
                        "code": 0,
                        "msg": "ok",
                        "data": {
                            "has_more": true,
                            "page_token": "p2",
                            "items": [
                                {
                                    "record_id": "rec_1",
                                    "last_modified_time": 1700000100,
                                    "fields": {
                                        "title": "Deal Alpha",
                                        "status": "open"
                                    }
                                },
                                {
                                    "record_id": "rec_echo_loop",
                                    "last_modified_time": 1700000120,
                                    "fields": {
                                        "title": "Self Echoed Deal",
                                        "origin_echo": "fdbase"
                                    }
                                }
                            ]
                        }
                    })
                    .to_string(),
                ),
                Some("p2") => (
                    200,
                    json!({
                        "code": 0,
                        "msg": "ok",
                        "data": {
                            "has_more": false,
                            "page_token": "",
                            "items": [
                                {
                                    "record_id": "rec_2",
                                    "last_modified_time": 1700000200,
                                    "fields": {
                                        "title": "Deal Beta",
                                        "status": "qualified"
                                    }
                                },
                                {
                                    "record_id": "rec_3",
                                    "last_modified_time": 1700000250,
                                    "fields": {
                                        "title": "Deal Gamma",
                                        "status": "won"
                                    }
                                }
                            ]
                        }
                    })
                    .to_string(),
                ),
                _ => (
                    200,
                    json!({ "code": 0, "msg": "ok", "data": { "has_more": false, "items": [] } })
                        .to_string(),
                ),
            }
        }
        ("GET", "/open-apis/drive/v1/permissions/doccn_e2e_1/members") => (
            200,
            json!({
                "code": 0,
                "msg": "ok",
                "data": {
                    "has_more": false,
                    "items": [
                        { "member_type": "openid", "member_id": "ou_viewer", "perm": "view" },
                        { "member_type": "openid", "member_id": "ou_editor", "perm": "edit" },
                        { "member_type": "openid", "member_id": "ou_admin", "perm": "full_access" },
                        { "member_type": "openid", "member_id": "ou_unknown", "perm": "comment_only" }
                    ]
                }
            })
            .to_string(),
        ),
        _ => (
            404,
            json!({ "code": 404, "msg": format!("unmocked {} {}", req.method, req.path) })
                .to_string(),
        ),
    }
}

async fn run_conformance_cli(
    bin: &Path,
    args: &[&str],
    extra_env: &[(&str, &str)],
) -> Result<(std::process::ExitStatus, Value, String), Box<dyn std::error::Error>> {
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    let output = cmd.output().await?;
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let parsed: Value = serde_json::from_str(&stdout).map_err(|err| {
        format!(
            "fdbase-conformance {:?} did not emit valid JSON ({}): {err}\nstdout:\n{stdout}\nstderr:\n{stderr}",
            args, output.status
        )
    })?;
    Ok((output.status, parsed, stderr))
}

#[tokio::test]
async fn e2e_v0_7_four_data_plugins_live_wire_v2_roundtrip()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let plugins_dir = plugins_repo_dir();
    let data_plugins = [
        "ext-office-refinery",
        "ext-conn-feishu",
        "ext-matrix-extractor",
        "ext-webhook-ingest",
    ];
    for slug in data_plugins {
        let bin = plugin_binary_path(&plugins_dir, slug);
        if !bin.is_file() {
            let _ = fs::remove_dir_all(&tmp_dir);
            if require_sidecar_e2e() {
                return Err(format!(
                    "REQUIRE_SIDECAR_E2E is set, but pure-Rust plugin binary '{slug}' is missing at '{}'",
                    bin.display()
                )
                .into());
            }
            eprintln!(
                "skipping e2e_v0_7_four_data_plugins_live_wire_v2_roundtrip: plugin binary '{slug}' not found at '{}' (set REQUIRE_SIDECAR_E2E=1 to fail closed)",
                bin.display()
            );
            return Ok(());
        }
    }

    let owner = seed_isolated_org_and_login(&app, &db, "data-plugins").await?;
    let rw_pat: CreatedApiTokenResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/tokens",
        Some(&owner.token),
        Some(&CreateApiTokenRequest {
            name: "T46 Data Plugins Wire RW PAT".to_string(),
            scopes: vec!["read".to_string(), "write".to_string()],
            expires_in_days: Some(7),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let server_shutdown = state.shutdown.clone();
    let server_router = build_router(state.clone());
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, server_router)
            .with_graceful_shutdown(server_shutdown.cancelled_owned())
            .await;
    });

    let mock_feishu = MockFeishuServer::start().await?;
    let webhook_secret = "t46-e2e-webhook-signing-secret";
    let webhook_mappings = json!({
        "crm": {
            "target": "table_row",
            "target_id": "tbl_leads",
            "mappings": [
                {
                    "target_field": "lead_email",
                    "source_path": "lead.email",
                    "required": true
                },
                {
                    "target_field": "amount_usd",
                    "source_path": "lead.amount_usd",
                    "required": true,
                    "coerce": "number"
                }
            ]
        }
    })
    .to_string();

    let mut children: Vec<ChildKillGuard> = Vec::with_capacity(4);

    // 1. Spawn ext-office-refinery
    let mut office_cmd = Command::new(plugin_binary_path(&plugins_dir, "ext-office-refinery"));
    office_cmd
        .env(
            "FDBASE_WIRE_URL",
            format!("ws://{addr}/api/v1/ext/wire/ws?plugin_id=ext-office-refinery"),
        )
        .env("FDBASE_PLUGIN_TOKEN", &rw_pat.token)
        .env("FDBASE_PLUGIN_ID", "ext-office-refinery");
    children.push(ChildKillGuard::spawn_with_logs(
        "ext-office-refinery",
        office_cmd,
    )?);

    // 2. Spawn ext-conn-feishu pointing to local MockFeishuServer
    let mut feishu_cmd = Command::new(plugin_binary_path(&plugins_dir, "ext-conn-feishu"));
    feishu_cmd
        .env(
            "FDBASE_WIRE_URL",
            format!("ws://{addr}/api/v1/ext/wire/ws?plugin_id=ext-conn-feishu"),
        )
        .env("FDBASE_PLUGIN_TOKEN", &rw_pat.token)
        .env("FDBASE_PLUGIN_ID", "ext-conn-feishu")
        .env("FEISHU_API_BASE", &mock_feishu.base_url)
        .env("FEISHU_APP_ID", "cli_e2e_app")
        .env("FEISHU_APP_SECRET", "sec_e2e_secret");
    children.push(ChildKillGuard::spawn_with_logs(
        "ext-conn-feishu",
        feishu_cmd,
    )?);

    // 3. Spawn ext-matrix-extractor
    let mut matrix_cmd = Command::new(plugin_binary_path(&plugins_dir, "ext-matrix-extractor"));
    matrix_cmd
        .env(
            "FDBASE_WIRE_URL",
            format!("ws://{addr}/api/v1/ext/wire/ws?plugin_id=ext-matrix-extractor"),
        )
        .env("FDBASE_PLUGIN_TOKEN", &rw_pat.token)
        .env("FDBASE_PLUGIN_ID", "ext-matrix-extractor");
    children.push(ChildKillGuard::spawn_with_logs(
        "ext-matrix-extractor",
        matrix_cmd,
    )?);

    // 4. Spawn ext-webhook-ingest
    let mut webhook_cmd = Command::new(plugin_binary_path(&plugins_dir, "ext-webhook-ingest"));
    webhook_cmd
        .env(
            "FDBASE_WIRE_URL",
            format!("ws://{addr}/api/v1/ext/wire/ws?plugin_id=ext-webhook-ingest"),
        )
        .env("FDBASE_PLUGIN_TOKEN", &rw_pat.token)
        .env("FDBASE_PLUGIN_ID", "ext-webhook-ingest")
        .env("WEBHOOK_SIGNING_SECRET", webhook_secret)
        .env("WEBHOOK_MAPPINGS_JSON", &webhook_mappings);
    children.push(ChildKillGuard::spawn_with_logs(
        "ext-webhook-ingest",
        webhook_cmd,
    )?);

    // Wait up to 8s for all 4 plugins and their key tools to register via Wire v2 Reverse-WS
    let expected_tools: [(&str, &str); 4] = [
        ("ext-office-refinery", "office_parse_docir"),
        ("ext-conn-feishu", "feishu_sync_pull"),
        ("ext-matrix-extractor", "matrix_extract_batch"),
        ("ext-webhook-ingest", "webhook_test_transform"),
    ];
    let deadline = Instant::now() + Duration::from_secs(8);
    let mut all_ready = false;
    while Instant::now() < deadline {
        let plugins: Vec<WirePluginInfo> = send_json::<(), _>(
            &app,
            Method::GET,
            "/api/v1/ext/plugins",
            Some(&owner.token),
            None,
            StatusCode::OK,
        )
        .await?;
        let ready = expected_tools.iter().all(|(pid, tool)| {
            plugins
                .iter()
                .any(|p| p.plugin_id == *pid && p.tools.iter().any(|t| t == tool))
        });
        if ready {
            all_ready = true;
            break;
        }
        for child in &mut children {
            if let Some(status) = child.try_wait()? {
                let (out, err) = child.logs().await;
                return Err(format!(
                    "plugin '{}' exited early ({status})\nstdout:\n{out}\nstderr:\n{err}",
                    child.name
                )
                .into());
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    if !all_ready {
        let mut diag = String::new();
        for child in &mut children {
            let _ = child.kill_and_wait().await;
            let (out, err) = child.logs().await;
            diag.push_str(&format!(
                "--- {} ---\nstdout:\n{out}\nstderr:\n{err}\n",
                child.name
            ));
        }
        state.shutdown.cancel();
        let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;
        cleanup_tenant(&db, &owner, &tmp_dir).await;
        return Err(
            format!("timed out waiting for all 4 data plugins to register:\n{diag}").into(),
        );
    }

    let services = state.require_services()?;
    let principal = services.core.auth.authenticate_token(&owner.token).await?;
    let http_client = reqwest::Client::new();

    // =========================================================================
    // A. ext-office-refinery: DOCX + XLSX roundtrip + spoofed PDF rejection
    // =========================================================================
    let docx_gen = services
        .tools
        .execute_read_only(
            "office_generate_docx",
            &principal,
            owner.space_id,
            json!({
                "title": "T46 Quarterly Report",
                "paragraphs": ["Executive summary paragraph.", "Revenue grew 35% YoY."],
                "tables": [{
                    "name": "KPIs",
                    "headers": ["Metric", "Value"],
                    "rows": [["ARR", "$2.4M"], ["NRR", "124%"]]
                }]
            }),
        )
        .await?;
    assert!(
        docx_gen.ok,
        "office_generate_docx failed: {}",
        docx_gen.summary
    );
    let docx_b64 = docx_gen.result_json["content_base64"]
        .as_str()
        .ok_or("office_generate_docx missing content_base64")?;

    let docx_docir = services
        .tools
        .execute_read_only(
            "office_parse_docir",
            &principal,
            owner.space_id,
            json!({ "content_base64": docx_b64, "format": "docx" }),
        )
        .await?;
    assert!(
        docx_docir.ok,
        "office_parse_docir (docx) failed: {}",
        docx_docir.summary
    );
    assert_eq!(docx_docir.result_json["format"], json!("docx"));
    assert_eq!(
        docx_docir.result_json["title"],
        json!("T46 Quarterly Report")
    );
    assert_eq!(
        docx_docir.result_json["tables"].as_array().map(Vec::len),
        Some(1),
        "expected 1 parsed DOCX table: {}",
        docx_docir.result_json
    );
    assert!(
        docx_docir.result_json["chunks"]
            .as_array()
            .is_some_and(|c| !c.is_empty()),
        "expected non-empty DocIr chunks for DOCX"
    );

    let xlsx_gen = services
        .tools
        .execute_read_only(
            "office_generate_xlsx",
            &principal,
            owner.space_id,
            json!({
                "sheet_name": "Ledger",
                "headers": ["SKU", "UnitPrice"],
                "rows": [["SF-FAN-01", "36.0"], ["SF-LAMP-02", "19.5"]]
            }),
        )
        .await?;
    assert!(
        xlsx_gen.ok,
        "office_generate_xlsx failed: {}",
        xlsx_gen.summary
    );
    let xlsx_b64 = xlsx_gen.result_json["content_base64"]
        .as_str()
        .ok_or("office_generate_xlsx missing content_base64")?;

    let xlsx_docir = services
        .tools
        .execute_read_only(
            "office_parse_docir",
            &principal,
            owner.space_id,
            json!({ "content_base64": xlsx_b64, "format": "xlsx" }),
        )
        .await?;
    assert!(
        xlsx_docir.ok,
        "office_parse_docir (xlsx) failed: {}",
        xlsx_docir.summary
    );
    assert_eq!(xlsx_docir.result_json["format"], json!("xlsx"));
    assert_eq!(
        xlsx_docir.result_json["tables"][0]["rows"]
            .as_array()
            .map(Vec::len),
        Some(2),
        "expected 2 parsed XLSX rows: {}",
        xlsx_docir.result_json
    );

    let spoofed_pdf_b64 = BASE64_STANDARD.encode(b"NOT_A_REAL_PDF_HEADER");
    let spoof_http = http_client
        .post(format!(
            "http://{addr}/api/v1/ext/plugins/ext-office-refinery/http"
        ))
        .bearer_auth(&owner.token)
        .json(&WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/api/office/parse".to_string(),
            query: HashMap::new(),
            headers: HashMap::new(),
            body: Some(json!({ "content_base64": spoofed_pdf_b64, "format": "pdf" }).to_string()),
        })
        .send()
        .await?;
    assert_eq!(spoof_http.status().as_u16(), 200);
    let spoof_res: WireHttpInvokeResult = spoof_http.json().await?;
    assert_eq!(
        spoof_res.status, 400,
        "spoofed PDF must be rejected with 400, got: {spoof_res:?}"
    );

    // =========================================================================
    // B. ext-conn-feishu: 2-page incremental cursor resume + antiloop + ACL mirror
    // =========================================================================
    let sync_page1 = services
        .tools
        .execute_read_only(
            "feishu_sync_pull",
            &principal,
            owner.space_id,
            json!({
                "source": "bitable",
                "app_token": "app_e2e",
                "table_id": "tbl_deals",
                "max_pages": 1
            }),
        )
        .await?;
    assert!(
        sync_page1.ok,
        "feishu_sync_pull page 1 failed: {}",
        sync_page1.summary
    );
    assert_eq!(sync_page1.result_json["has_more"], json!(true));
    assert_eq!(
        sync_page1.result_json["items"].as_array().map(Vec::len),
        Some(1),
        "expected 1 non-echo item on page 1: {}",
        sync_page1.result_json
    );
    assert_eq!(
        sync_page1.result_json["items"][0]["external_id"],
        json!("rec_1")
    );
    assert_eq!(
        sync_page1.result_json["dropped_echo_count"],
        json!(1),
        "origin_echo=fdbase item must be suppressed by antiloop"
    );
    assert_eq!(sync_page1.result_json["cursor"]["page_token"], json!("p2"));

    // Page 2 resumes from stored cursor automatically without re-fetching page 1
    let sync_page2 = services
        .tools
        .execute_read_only(
            "feishu_sync_pull",
            &principal,
            owner.space_id,
            json!({
                "source": "bitable",
                "app_token": "app_e2e",
                "table_id": "tbl_deals",
                "max_pages": 5
            }),
        )
        .await?;
    assert!(
        sync_page2.ok,
        "feishu_sync_pull page 2 failed: {}",
        sync_page2.summary
    );
    assert_eq!(sync_page2.result_json["has_more"], json!(false));
    assert_eq!(
        sync_page2.result_json["items"].as_array().map(Vec::len),
        Some(2),
        "expected 2 items on resumed page 2: {}",
        sync_page2.result_json
    );
    assert_eq!(
        sync_page2.result_json["items"][0]["external_id"],
        json!("rec_2")
    );
    assert_eq!(
        sync_page2.result_json["items"][1]["external_id"],
        json!("rec_3")
    );
    assert_eq!(
        mock_feishu.auth_calls.load(Ordering::SeqCst),
        1,
        "tenant_access_token must be cached across sync calls"
    );

    let acl_res = services
        .tools
        .execute_read_only(
            "feishu_mirror_acl",
            &principal,
            owner.space_id,
            json!({
                "resource_token": "doccn_e2e_1",
                "resource_type": "docx"
            }),
        )
        .await?;
    assert!(acl_res.ok, "feishu_mirror_acl failed: {}", acl_res.summary);
    assert_eq!(
        acl_res.result_json["entries"].as_array().map(Vec::len),
        Some(3),
        "expected 3 mapped ACL grants (viewer/editor/admin): {}",
        acl_res.result_json
    );
    assert_eq!(
        acl_res.result_json["dropped_count"],
        json!(1),
        "unknown Feishu permission must be fail-closed dropped"
    );

    // =========================================================================
    // C. ext-matrix-extractor: bilingual EN/ZH extraction + exact provenance
    // =========================================================================
    let matrix_res = services
        .tools
        .execute_read_only(
            "matrix_extract_batch",
            &principal,
            owner.space_id,
            json!({
                "schema": {
                    "table_name": "trade_invoices",
                    "fields": [
                        {
                            "key": "doc_no",
                            "label": "Document No.",
                            "field_type": "text",
                            "aliases": ["合同编号", "Invoice No."],
                            "required": true
                        },
                        {
                            "key": "total_amount",
                            "label": "Total Amount",
                            "field_type": "currency",
                            "aliases": ["合同金额", "Invoice Total"],
                            "required": true
                        },
                        {
                            "key": "signed_date",
                            "label": "Signed Date",
                            "field_type": "date",
                            "aliases": ["签订日期", "Issue Date"],
                            "required": true
                        }
                    ]
                },
                "documents": [
                    {
                        "doc_id": "zh-contract-1",
                        "source_uri": "fdb://space/legal/vfs/contracts/zh-1.pdf",
                        "content": "合同编号：HT-2026-088\n合同金额：CNY 52,000.00\n签订日期：2026-03-15\n"
                    },
                    {
                        "doc_id": "en-invoice-2",
                        "source_uri": "fdb://space/trade/vfs/invoices/en-2.pdf",
                        "content": "Invoice No.: INV-2026-099\nInvoice Total: USD 18,900.50\nIssue Date: 2026-04-20\n"
                    }
                ]
            }),
        )
        .await?;
    assert!(
        matrix_res.ok,
        "matrix_extract_batch failed: {}",
        matrix_res.summary
    );
    assert_eq!(
        matrix_res.result_json["stats"]["complete_documents"],
        json!(2),
        "expected both EN & ZH docs completely extracted: {}",
        matrix_res.result_json
    );
    let zh_row = &matrix_res.result_json["rows"][0];
    assert_eq!(zh_row["cells"]["doc_no"]["value"]["type"], json!("text"));
    assert_eq!(
        zh_row["cells"]["doc_no"]["value"]["value"],
        json!("HT-2026-088")
    );
    assert_eq!(
        zh_row["cells"]["total_amount"]["value"]["currency"],
        json!("CNY")
    );
    assert_eq!(
        zh_row["cells"]["total_amount"]["value"]["amount"],
        json!(52000.0)
    );
    assert_eq!(
        zh_row["cells"]["total_amount"]["provenance"]["source_uri"],
        json!("fdb://space/legal/vfs/contracts/zh-1.pdf")
    );
    assert_eq!(
        zh_row["cells"]["total_amount"]["provenance"]["line_no"],
        json!(2)
    );

    let en_row = &matrix_res.result_json["rows"][1];
    assert_eq!(en_row["cells"]["doc_no"]["value"]["type"], json!("text"));
    assert_eq!(
        en_row["cells"]["doc_no"]["value"]["value"],
        json!("INV-2026-099")
    );
    assert_eq!(
        en_row["cells"]["total_amount"]["value"]["currency"],
        json!("USD")
    );
    assert_eq!(
        en_row["cells"]["total_amount"]["value"]["amount"],
        json!(18900.5)
    );
    assert_eq!(
        en_row["cells"]["signed_date"]["provenance"]["source_uri"],
        json!("fdb://space/trade/vfs/invoices/en-2.pdf")
    );
    assert_eq!(
        en_row["cells"]["signed_date"]["provenance"]["line_no"],
        json!(3)
    );

    // =========================================================================
    // D. ext-webhook-ingest: HMAC-SHA256 ingest + forged signature & replay block
    // =========================================================================
    let now_ts = Utc::now().timestamp();
    let webhook_body = r#"{"lead":{"email":"hans@outdoor.example","amount_usd":"86400"}}"#;
    let valid_sig =
        compute_webhook_signature(webhook_secret.as_bytes(), now_ts, webhook_body.as_bytes());
    let mut webhook_headers = HashMap::new();
    webhook_headers.insert("X-FDBase-Signature".to_string(), valid_sig.clone());
    webhook_headers.insert("X-FDBase-Timestamp".to_string(), now_ts.to_string());
    webhook_headers.insert(
        "X-FDBase-Delivery-Id".to_string(),
        "deliv-t46-unique-1".to_string(),
    );

    let ok_wh_http = http_client
        .post(format!(
            "http://{addr}/api/v1/ext/plugins/ext-webhook-ingest/http"
        ))
        .bearer_auth(&owner.token)
        .json(&WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/ingest/crm".to_string(),
            query: HashMap::new(),
            headers: webhook_headers.clone(),
            body: Some(webhook_body.to_string()),
        })
        .send()
        .await?;
    assert_eq!(ok_wh_http.status().as_u16(), 200);
    let ok_wh: WireHttpInvokeResult = ok_wh_http.json().await?;
    assert_eq!(
        ok_wh.status, 202,
        "valid signed webhook must return 202: {ok_wh:?}"
    );
    let ok_wh_body: Value = serde_json::from_str(&ok_wh.body)?;
    assert_eq!(ok_wh_body["accepted"], json!(true));
    assert_eq!(
        ok_wh_body["fields"]["lead_email"],
        json!("hans@outdoor.example")
    );
    assert_eq!(ok_wh_body["fields"]["amount_usd"], json!(86400));

    // Replay same delivery_id -> 409 Conflict
    let replay_http = http_client
        .post(format!(
            "http://{addr}/api/v1/ext/plugins/ext-webhook-ingest/http"
        ))
        .bearer_auth(&owner.token)
        .json(&WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/ingest/crm".to_string(),
            query: HashMap::new(),
            headers: webhook_headers,
            body: Some(webhook_body.to_string()),
        })
        .send()
        .await?;
    assert_eq!(replay_http.status().as_u16(), 200);
    let replay_res: WireHttpInvokeResult = replay_http.json().await?;
    assert_eq!(
        replay_res.status, 409,
        "replayed webhook delivery_id must be rejected with 409: {replay_res:?}"
    );

    // Forged signature -> 401 Unauthorized
    let mut forged_headers = HashMap::new();
    forged_headers.insert(
        "X-FDBase-Signature".to_string(),
        format!("sha256={}", "0".repeat(64)),
    );
    forged_headers.insert("X-FDBase-Timestamp".to_string(), now_ts.to_string());
    forged_headers.insert(
        "X-FDBase-Delivery-Id".to_string(),
        "deliv-t46-forged-2".to_string(),
    );
    let forged_http = http_client
        .post(format!(
            "http://{addr}/api/v1/ext/plugins/ext-webhook-ingest/http"
        ))
        .bearer_auth(&owner.token)
        .json(&WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/webhook/ingest/crm".to_string(),
            query: HashMap::new(),
            headers: forged_headers,
            body: Some(webhook_body.to_string()),
        })
        .send()
        .await?;
    assert_eq!(forged_http.status().as_u16(), 200);
    let forged_res: WireHttpInvokeResult = forged_http.json().await?;
    assert_eq!(
        forged_res.status, 401,
        "forged HMAC-SHA256 webhook must be rejected with 401: {forged_res:?}"
    );

    // =========================================================================
    // E. Clean teardown & zero-zombie assertion
    // =========================================================================
    for child in &mut children {
        child.kill_and_wait().await?;
    }

    let cleanup_deadline = Instant::now() + Duration::from_secs(3);
    let mut cleaned = false;
    while Instant::now() < cleanup_deadline {
        let plugins_after: Vec<WirePluginInfo> = send_json::<(), _>(
            &app,
            Method::GET,
            "/api/v1/ext/plugins",
            Some(&owner.token),
            None,
            StatusCode::OK,
        )
        .await?;
        if data_plugins
            .iter()
            .all(|slug| !plugins_after.iter().any(|p| p.plugin_id == *slug))
        {
            cleaned = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        cleaned,
        "all 4 data plugins must be cleaned up without zombies"
    );

    drop(mock_feishu);
    state.shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn e2e_v0_7_all_seven_plugins_conformance_manifest_and_wire()
-> Result<(), Box<dyn std::error::Error>> {
    let root = workspace_root();
    let plugins_dir = plugins_repo_dir();

    for slug in SEVEN_PLUGINS {
        let manifest_path = plugin_manifest_path(&plugins_dir, slug);
        let bin_path = plugin_binary_path(&plugins_dir, slug);
        if !manifest_path.is_file() || !bin_path.is_file() {
            if require_sidecar_e2e() {
                return Err(format!(
                    "REQUIRE_SIDECAR_E2E is set, but plugin '{slug}' artifacts are missing (manifest='{}', bin='{}')",
                    manifest_path.display(),
                    bin_path.display()
                )
                .into());
            }
            eprintln!(
                "skipping e2e_v0_7_all_seven_plugins_conformance_manifest_and_wire: plugin '{slug}' artifacts not found (manifest='{}', bin='{}'; set REQUIRE_SIDECAR_E2E=1 to fail closed)",
                manifest_path.display(),
                bin_path.display()
            );
            return Ok(());
        }
    }

    let conformance_bin = locate_conformance_binary(&root)?;

    let mut passed_total = 0usize;

    for slug in SEVEN_PLUGINS {
        let manifest_path = plugin_manifest_path(&plugins_dir, slug);
        let bin_path = plugin_binary_path(&plugins_dir, slug);

        let manifest_str = manifest_path.to_string_lossy().to_string();
        let (m_status, m_report, m_stderr) = run_conformance_cli(
            &conformance_bin,
            &["--json", "manifest", "--path", &manifest_str],
            &[],
        )
        .await?;
        assert!(
            m_status.success()
                && m_report["passed"] == json!(true)
                && m_report["failed_count"] == json!(0),
            "manifest conformance failed for '{slug}': status={m_status}\nreport={m_report}\nstderr={m_stderr}"
        );
        passed_total += 1;

        let bin_str = bin_path.to_string_lossy().to_string();
        let extra_env: Vec<(&str, &str)> = if slug == "channel-wecom" {
            vec![
                ("WECOM_CORP_ID", "ww_conformance_test"),
                ("WECOM_TOKEN", "conformance_token"),
                (
                    "WECOM_ENCODING_AES_KEY",
                    "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG",
                ),
            ]
        } else {
            Vec::new()
        };
        let (w_status, w_report, w_stderr) = run_conformance_cli(
            &conformance_bin,
            &["--json", "wire", "--bin", &bin_str, "--timeout-sec", "10"],
            &extra_env,
        )
        .await?;
        assert!(
            w_status.success()
                && w_report["passed"] == json!(true)
                && w_report["failed_count"] == json!(0),
            "wire conformance failed for '{slug}': status={w_status}\nreport={w_report}\nstderr={w_stderr}"
        );
        let clean_shutdown_ok = w_report["checks"].as_array().is_some_and(|checks| {
            checks
                .iter()
                .any(|c| c["id"] == json!("wire.clean_shutdown") && c["ok"] == json!(true))
        });
        assert!(
            clean_shutdown_ok,
            "wire.clean_shutdown must pass (zero zombies) for '{slug}': {w_report}"
        );
        passed_total += 1;
    }

    assert_eq!(
        passed_total, 14,
        "expected 14/14 conformance checks (7 manifest + 7 wire)"
    );
    Ok(())
}

#[tokio::test]
async fn e2e_v0_7_seven_plugins_fdbpkg_tuf_lite_sign_verify_and_install()
-> Result<(), Box<dyn std::error::Error>> {
    let plugins_dir = plugins_repo_dir();
    let repo_index_path = plugins_dir.join("registry/index.json");
    if !repo_index_path.is_file()
        || SEVEN_PLUGINS
            .iter()
            .any(|slug| !plugin_manifest_path(&plugins_dir, slug).is_file())
    {
        if require_sidecar_e2e() {
            return Err(format!(
                "REQUIRE_SIDECAR_E2E is set, but plugins registry/manifests are missing under '{}'",
                plugins_dir.display()
            )
            .into());
        }
        eprintln!(
            "skipping e2e_v0_7_seven_plugins_fdbpkg_tuf_lite_sign_verify_and_install: plugins repo manifests/registry not found under '{}' (set REQUIRE_SIDECAR_E2E=1 to fail closed)",
            plugins_dir.display()
        );
        return Ok(());
    }
    let tmp = TempDirGuard::new("supply-chain")?;
    let key_id = "fdbase-t46-signing-key-2026";
    let (secret_b64, public_b64) = generate_keypair();
    let public_pem = encode_spki_pem(&public_b64)?;

    let mut trust = RegistryTrustStore::new();
    trust.add_trusted_key(key_id, &public_pem)?;

    let limits = FdbpkgLimits::default();
    let mut signed_entries: Vec<RegistryPackageEntry> = Vec::with_capacity(SEVEN_PLUGINS.len());

    for slug in SEVEN_PLUGINS {
        let manifest_path = plugin_manifest_path(&plugins_dir, slug);
        let manifest_bytes = fs::read(&manifest_path)?;
        let manifest_val: Value = serde_json::from_slice(&manifest_bytes)?;
        let version = manifest_val["version"]
            .as_str()
            .ok_or_else(|| format!("manifest for '{slug}' missing version"))?
            .to_string();
        let id = manifest_val["id"]
            .as_str()
            .ok_or_else(|| format!("manifest for '{slug}' missing id"))?
            .to_string();

        let stub_payload = format!("packaged-artifact:{slug}:{version}");
        let archive_bytes = build_test_fdbpkg_tar_gz(&[
            (FDBPKG_MANIFEST_FILENAME, &manifest_bytes),
            ("bin/artifact.txt", stub_payload.as_bytes()),
        ])?;

        let archive_sha = sha256_hex(&archive_bytes);
        let archive_sig = sign_bytes(&secret_b64, &archive_bytes)?;

        let pkg_path = tmp.path().join(format!("{slug}-{version}.fdbpkg"));
        let sig_path = tmp.path().join(format!("{slug}-{version}.fdbpkg.sig"));
        fs::write(&pkg_path, &archive_bytes)?;
        fs::write(&sig_path, &archive_sig)?;

        // Positive crypto + structural verification
        let verified = verify_and_validate_fdbpkg(
            &archive_bytes,
            Some(&archive_sha),
            Some(&public_pem),
            Some(&archive_sig),
            &limits,
        )?;
        assert_eq!(verified.manifest.slug, slug);
        assert_eq!(verified.archive_sha256, archive_sha);

        // Safe extraction into isolated install dir
        let install_dir = tmp.path().join("installed").join(slug);
        let extracted = extract_fdbpkg_safely(&archive_bytes, &install_dir, &limits)?;
        assert_eq!(extracted.manifest.slug, slug);
        assert!(install_dir.join(FDBPKG_MANIFEST_FILENAME).is_file());

        // 1-byte tamper negative check must fail closed (both signature & sha256)
        let mut tampered = archive_bytes.clone();
        let mid = tampered.len() / 2;
        tampered[mid] ^= 0x01;
        assert!(
            verify_and_validate_fdbpkg(
                &tampered,
                None,
                Some(&public_pem),
                Some(&archive_sig),
                &limits,
            )
            .is_err(),
            "1-byte tampered .fdbpkg for '{slug}' must fail Ed25519 signature verification"
        );
        assert!(
            verify_and_validate_fdbpkg(&tampered, Some(&archive_sha), None, None, &limits,)
                .is_err(),
            "1-byte tampered .fdbpkg for '{slug}' must fail SHA-256 verification"
        );

        signed_entries.push(RegistryPackageEntry {
            id,
            slug: slug.to_string(),
            version: version.clone(),
            tier: "sidecar".to_string(),
            download_url: format!("http://127.0.0.1:9000/releases/{slug}-{version}.fdbpkg"),
            sha256: archive_sha,
            signature_b64: archive_sig,
            size_bytes: archive_bytes.len() as u64,
            key_id: Some(key_id.to_string()),
        });
    }

    // Generate signed TUF-Lite index.json + index.json.sig in temp dir and verify
    let now = Utc::now();
    let snapshot = RegistryIndexSnapshot {
        schema_version: REGISTRY_INDEX_SCHEMA_VERSION_V1.to_string(),
        seq: 1,
        published_at: now,
        expires_at: now + ChronoDuration::days(30),
        key_id: key_id.to_string(),
        revoked_key_ids: Vec::new(),
        entries: signed_entries,
    };
    let raw_index = serde_json::to_vec_pretty(&snapshot)?;
    let index_sig = sign_bytes(&secret_b64, &raw_index)?;
    fs::write(tmp.path().join("index.json"), &raw_index)?;
    fs::write(tmp.path().join("index.json.sig"), &index_sig)?;

    let verified_snapshot = TufLiteVerifier::verify_snapshot_bytes_with_options(
        &raw_index, &index_sig, &trust, 0, now, true,
    )?;
    assert_eq!(verified_snapshot.entries.len(), 7);

    // 1-byte tamper of index.json fails closed
    let mut tampered_index = raw_index.clone();
    let idx_mid = tampered_index.len() / 2;
    tampered_index[idx_mid] ^= 0x01;
    assert!(
        TufLiteVerifier::verify_snapshot_bytes_with_options(
            &tampered_index,
            &index_sig,
            &trust,
            0,
            now,
            true,
        )
        .is_err(),
        "1-byte tampered TUF-Lite index.json must fail closed"
    );

    // Monotonic seq anti-rollback rejects replayed seq=1 when last_seen_seq=1
    assert!(
        TufLiteVerifier::verify_snapshot_bytes_with_options(
            &raw_index, &index_sig, &trust, 1, now, true,
        )
        .is_err(),
        "TUF-Lite anti-rollback must reject seq <= last_seen_seq"
    );

    // Audit real curated registry/index.json in fdbase-plugins: 14 curated entries, zero legacy Go plugins
    let repo_index_path = plugins_dir.join("registry/index.json");
    let repo_index_raw = fs::read(&repo_index_path)?;
    let repo_snapshot: RegistryIndexSnapshot = serde_json::from_slice(&repo_index_raw)?;
    assert_eq!(
        repo_snapshot.schema_version, REGISTRY_INDEX_SCHEMA_VERSION_V1,
        "unexpected registry schema_version"
    );
    assert_eq!(
        repo_snapshot.entries.len(),
        14,
        "expected exactly 14 curated entries (7 plugins + 4 templates + 3 themes), got {}",
        repo_snapshot.entries.len()
    );

    let sidecar_slugs: HashSet<String> = repo_snapshot
        .entries
        .iter()
        .filter(|e| e.tier == "sidecar")
        .map(|e| e.slug.clone())
        .collect();
    let expected_sidecars: HashSet<String> =
        SEVEN_PLUGINS.iter().map(|s| (*s).to_string()).collect();
    assert_eq!(
        sidecar_slugs, expected_sidecars,
        "registry sidecar entries must match exact 7 curated pure-Rust plugins"
    );

    let declarative_count = repo_snapshot
        .entries
        .iter()
        .filter(|e| e.tier == "declarative")
        .count();
    assert_eq!(
        declarative_count, 7,
        "expected 7 curated declarative entries (4 templates + 3 themes)"
    );

    for entry in &repo_snapshot.entries {
        assert!(
            !LEGACY_GO_PLUGINS.contains(&entry.slug.as_str()),
            "legacy Go plugin '{}' must not exist in curated registry/index.json",
            entry.slug
        );
        assert_eq!(
            entry.sha256.len(),
            64,
            "entry '{}' has invalid sha256 length",
            entry.slug
        );
        assert!(
            !entry.signature_b64.trim().is_empty(),
            "entry '{}' missing signature_b64",
            entry.slug
        );
        assert!(
            entry.download_url.starts_with("https://"),
            "entry '{}' download_url must use https://",
            entry.slug
        );
    }

    Ok(())
}
