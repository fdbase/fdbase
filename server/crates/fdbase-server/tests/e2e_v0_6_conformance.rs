//! Real end-to-end arbitration test suite for the `fdbase-conformance` CLI binary (`e2e_v0_6_conformance`).
//!
//! Executes the compiled `target/debug/fdbase-conformance` binary across all 6 subcommands
//! (`host`, `manifest`, `fitout`, `openapi`, `ontology`, `wire`) against a real spawned
//! `target/debug/fdbased serve` process (backed by an isolated temporary PostgreSQL 17 database)
//! and real sidecar binary, plus negative reverse-verification fixtures asserting fail-closed
//! non-zero exit codes.

use std::fs;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use fdbase_platform::db::{DbPool, resolve_test_database_url};
use fdbase_proto::dto::setup::{SetupInitRequest, SetupInitResponse};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::process::{Child, Command};
use uuid::Uuid;

fn default_echo_sidecar_bin() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../plugins/target/debug/fdbase-echo-sidecar")
}

/// Replaces the database name segment of a PostgreSQL connection URL while preserving scheme,
/// credentials, host, port, and query parameters.
fn replace_database_in_url(base_url: &str, new_db: &str) -> Result<String, String> {
    let (without_query, query_suffix) = match base_url.split_once('?') {
        Some((lhs, rhs)) => (lhs, format!("?{rhs}")),
        None => (base_url, String::new()),
    };
    let scheme_end = without_query
        .find("://")
        .ok_or_else(|| format!("DATABASE_URL missing scheme '://': {base_url}"))?;
    let after_scheme = &without_query[scheme_end + 3..];
    let slash_rel = after_scheme
        .find('/')
        .ok_or_else(|| format!("DATABASE_URL missing database path segment: {base_url}"))?;
    let prefix = &without_query[..scheme_end + 3 + slash_rel + 1];
    Ok(format!("{prefix}{new_db}{query_suffix}"))
}

/// Validates that a dynamically generated database identifier only contains safe ASCII characters.
fn validate_db_ident(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.len() > 63
        || !name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
    {
        return Err(format!("invalid PostgreSQL identifier: '{name}'"));
    }
    Ok(())
}

/// RAII guard that drops isolated PostgreSQL databases on exit (including panics or early errors).
struct IsolatedPgDatabasesGuard {
    admin_url: String,
    db_names: Vec<String>,
}

impl IsolatedPgDatabasesGuard {
    fn new(admin_url: String) -> Self {
        Self {
            admin_url,
            db_names: Vec::new(),
        }
    }

    async fn create_database(&mut self, admin_pool: &DbPool, db_name: &str) -> Result<(), String> {
        validate_db_ident(db_name)?;
        let stmt = format!("CREATE DATABASE \"{db_name}\"");
        sqlx::query(&stmt)
            .execute(admin_pool.pool())
            .await
            .map_err(|err| format!("failed to create isolated DB '{db_name}': {err}"))?;
        self.db_names.push(db_name.to_string());
        Ok(())
    }

    async fn drop_all_now(&mut self, admin_pool: &DbPool) {
        for db_name in self.db_names.drain(..) {
            let stmt = format!("DROP DATABASE IF EXISTS \"{db_name}\" WITH (FORCE)");
            let _ = sqlx::query(&stmt).execute(admin_pool.pool()).await;
        }
    }
}

impl Drop for IsolatedPgDatabasesGuard {
    fn drop(&mut self) {
        if self.db_names.is_empty() {
            return;
        }
        let admin_url = self.admin_url.clone();
        let db_names = std::mem::take(&mut self.db_names);
        let handle = std::thread::spawn(move || {
            if let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                rt.block_on(async move {
                    if let Ok(pool) = DbPool::connect(&admin_url, 2).await {
                        for db_name in db_names {
                            let stmt =
                                format!("DROP DATABASE IF EXISTS \"{db_name}\" WITH (FORCE)");
                            let _ = sqlx::query(&stmt).execute(pool.pool()).await;
                        }
                    }
                });
            }
        });
        let _ = handle.join();
    }
}

/// RAII guard for a temporary directory removed automatically on drop.
struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Result<Self, std::io::Error> {
        let dir = std::env::temp_dir().join(format!("fdbase-conf-{prefix}-{}", Uuid::new_v4()));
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

/// RAII guard for a spawned `fdbased` daemon process.
struct DaemonGuard {
    child: Option<Child>,
    stderr_log: PathBuf,
}

impl DaemonGuard {
    fn spawn(
        fdbased_bin: &Path,
        database_url: &str,
        bind_addr: &str,
        data_dir: &Path,
        web_dist_dir: &Path,
        migrations_dir: &Path,
        stderr_log: PathBuf,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let stderr_file = fs::File::create(&stderr_log)?;
        let child = Command::new(fdbased_bin)
            .arg("serve")
            .env("DATABASE_URL", database_url)
            .env("FDBASE_BIND_ADDR", bind_addr)
            .env("FDBASE_DATA_DIR", data_dir)
            .env("FDBASE_WEB_DIST_DIR", web_dist_dir)
            .env("FDBASE_MIGRATIONS_DIR", migrations_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::from(stderr_file))
            .spawn()?;
        Ok(Self {
            child: Some(child),
            stderr_log,
        })
    }

    async fn wait_healthy(
        &mut self,
        client: &reqwest::Client,
        base_url: &str,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let health_url = format!("{base_url}/healthz");
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            if let Some(child) = self.child.as_mut()
                && let Some(status) = child.try_wait()?
            {
                let stderr_text = fs::read_to_string(&self.stderr_log).unwrap_or_default();
                return Err(format!(
                    "fdbased exited prematurely ({status}) before /healthz became ready.\nstderr:\n{stderr_text}"
                )
                .into());
            }

            match client.get(&health_url).send().await {
                Ok(resp) if resp.status() == reqwest::StatusCode::OK => return Ok(()),
                _ if Instant::now() < deadline => {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                Ok(resp) => {
                    let stderr_text = fs::read_to_string(&self.stderr_log).unwrap_or_default();
                    return Err(format!(
                        "expected 200 OK from {health_url}, got {}.\nstderr:\n{stderr_text}",
                        resp.status()
                    )
                    .into());
                }
                Err(err) => {
                    let stderr_text = fs::read_to_string(&self.stderr_log).unwrap_or_default();
                    return Err(format!(
                        "timed out waiting for {health_url}: {err}.\nstderr:\n{stderr_text}"
                    )
                    .into());
                }
            }
        }
    }

    /// Terminates the running `fdbased` process and reaps its exit status.
    async fn stop(&mut self) -> Result<(), Box<dyn std::error::Error>> {
        if let Some(mut child) = self.child.take() {
            child.kill().await?;
            let _ = child.wait().await?;
        }
        Ok(())
    }
}

impl Drop for DaemonGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take()
            && child.try_wait().ok().flatten().is_none()
        {
            let _ = child.start_kill();
        }
    }
}

fn allocate_free_local_port() -> Result<u16, std::io::Error> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    Ok(listener.local_addr()?.port())
}

fn workspace_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn monorepo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..")
}

fn locate_debug_binary(root: &Path, bin_name: &str) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let exe_suffix = std::env::consts::EXE_SUFFIX;
    let bin_file = format!("{bin_name}{exe_suffix}");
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
        .args(["build", "--bin", bin_name])
        .output()?;
    if !build_out.status.success() {
        return Err(format!(
            "cargo build --bin {bin_name} failed ({}):\nstdout: {}\nstderr: {}",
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
        "compiled binary '{bin_name}' not found at '{}'",
        primary.display()
    )
    .into())
}

fn require_sidecar_e2e() -> bool {
    std::env::var("REQUIRE_SIDECAR_E2E").is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
}

fn resolve_echo_sidecar_bin() -> Result<Option<PathBuf>, Box<dyn std::error::Error>> {
    let candidate = match std::env::var("FDBASE_ECHO_SIDECAR_BIN") {
        Ok(val) if !val.trim().is_empty() => PathBuf::from(val),
        _ => default_echo_sidecar_bin(),
    };
    if !candidate.is_file() {
        if require_sidecar_e2e() {
            return Err(format!(
                "REQUIRE_SIDECAR_E2E is set, but fdbase-echo-sidecar binary was not found at '{}' (set FDBASE_ECHO_SIDECAR_BIN or build fdbase-plugins)",
                candidate.display()
            )
            .into());
        }
        eprintln!(
            "skipping e2e_v0_6_conformance_all_six_subcommands_green: fdbase-echo-sidecar binary not found at '{}' (set REQUIRE_SIDECAR_E2E=1 to fail closed)",
            candidate.display()
        );
        return Ok(None);
    }
    Ok(Some(candidate))
}

async fn http_json<Req: Serialize, Resp: DeserializeOwned>(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: &str,
    body: Option<&Req>,
    expected: reqwest::StatusCode,
) -> Result<Resp, Box<dyn std::error::Error>> {
    let mut req = client.request(method.clone(), url);
    if let Some(payload) = body {
        req = req.json(payload);
    }
    let resp = req.send().await?;
    let status = resp.status();
    let bytes = resp.bytes().await?;
    if status != expected {
        return Err(format!(
            "{method} {url} returned {status} (expected {expected}): {}",
            String::from_utf8_lossy(&bytes)
        )
        .into());
    }
    let parsed = serde_json::from_slice::<Resp>(&bytes).map_err(|err| {
        format!(
            "failed deserializing response for {method} {url}: {err}; body={}",
            String::from_utf8_lossy(&bytes)
        )
    })?;
    Ok(parsed)
}

async fn run_conformance_cli(
    bin: &Path,
    args: &[&str],
) -> Result<(std::process::ExitStatus, Value, String), Box<dyn std::error::Error>> {
    let output = Command::new(bin)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await?;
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

fn assert_conformance_passed(
    suite: &str,
    status: std::process::ExitStatus,
    report: &Value,
    stderr: &str,
) {
    assert!(
        status.success(),
        "expected exit code 0 for suite '{suite}', got {status}\nreport: {report}\nstderr: {stderr}"
    );
    assert_eq!(
        report["suite"],
        json!(suite),
        "unexpected suite name in report: {report}"
    );
    assert_eq!(
        report["passed"],
        json!(true),
        "expected report.passed == true for suite '{suite}', got: {report}"
    );
    assert_eq!(
        report["failed_count"],
        json!(0),
        "expected report.failed_count == 0 for suite '{suite}', got: {report}"
    );
}

fn assert_conformance_failed(
    suite: &str,
    case_name: &str,
    status: std::process::ExitStatus,
    report: &Value,
    expected_failed_check_id: &str,
) {
    assert!(
        !status.success(),
        "expected non-zero exit code for negative case '{case_name}' (suite '{suite}'), got {status}\nreport: {report}"
    );
    assert_eq!(
        report["suite"],
        json!(suite),
        "unexpected suite name for negative case '{case_name}': {report}"
    );
    assert_eq!(
        report["passed"],
        json!(false),
        "expected report.passed == false for negative case '{case_name}', got: {report}"
    );
    let failed_match = report["checks"].as_array().is_some_and(|checks| {
        checks
            .iter()
            .any(|c| c["id"] == json!(expected_failed_check_id) && c["ok"] == json!(false))
    });
    assert!(
        failed_match,
        "expected failing check '{expected_failed_check_id}' in negative case '{case_name}', got: {report}"
    );
}

fn valid_manifest_fixture() -> Value {
    json!({
        "schema_version": "fdbase.ext/v2",
        "id": "com.fdbase.conformance-demo",
        "slug": "conformance-demo",
        "version": "1.0.0",
        "name": { "en": "Conformance Demo", "zh-CN": "一致性演示插件" },
        "license": "Apache-2.0",
        "runtime": {
            "tier": "sidecar",
            "transport": "reverse_ws",
            "healthcheck": "/healthz",
            "rpc_timeout_sec": 30
        },
        "permissions": {
            "required_role": "admin",
            "scopes": ["kb.read", "channel.write"],
            "egress_domains": ["open.feishu.cn"]
        },
        "vault_secrets": [
            { "key": "DEMO_APP_SECRET", "label": "App Secret", "required": true }
        ],
        "capabilities": ["channel", "tools"]
    })
}

fn valid_fitout_fixture() -> Value {
    json!({
        "pack_id": "fitout-conformance-e2e",
        "name": "Conformance E2E Fitout",
        "version": "1.0.0",
        "asset_kind": "fitout",
        "requires_plugins": ["core.chat", "core.tables", "com.fdbase.feishu"],
        "theme_tokens": {
            "--accent": "oklch(0.62 0.14 250)",
            "--surface": "oklch(0.98 0.005 240)"
        },
        "config_json": {
            "locale": "zh-CN",
            "workflows": { "auto_approve": false }
        }
    })
}

fn valid_ontology_fixture() -> Value {
    json!({
        "object_types": [
            {
                "api_name": "customer_account",
                "display_name": "Customer Account",
                "osp_policy": {
                    "allowed_roles": ["owner", "admin", "member"],
                    "restrict_to_owner_for_roles": ["member"],
                    "owner_field": "owner_user_id"
                },
                "properties": [
                    {
                        "key": "company_name",
                        "name": "Company",
                        "prop_type": "string",
                        "required": true,
                        "psp": null
                    },
                    {
                        "key": "contact_phone",
                        "name": "Phone",
                        "prop_type": "string",
                        "required": false,
                        "psp": {
                            "allowed_roles": ["owner", "admin"],
                            "mask_kind": "partial",
                            "mask_replacement": "***"
                        }
                    },
                    {
                        "key": "cost_floor",
                        "name": "Cost Floor",
                        "prop_type": "number",
                        "required": false,
                        "psp": {
                            "allowed_roles": ["owner"],
                            "mask_kind": "redact",
                            "mask_replacement": "[REDACTED]"
                        }
                    }
                ]
            },
            {
                "api_name": "sales_order",
                "display_name": "Sales Order",
                "properties": [
                    {
                        "key": "order_no",
                        "name": "Order No",
                        "prop_type": "string",
                        "required": true,
                        "psp": null
                    }
                ]
            }
        ],
        "link_types": [
            {
                "api_name": "customer_orders",
                "source_type": "customer_account",
                "target_type": "sales_order"
            }
        ],
        "action_types": [
            {
                "api_name": "approve_discount",
                "target_type": "sales_order",
                "risk_level": "high",
                "allowed_patch_fields": ["discount_rate", "status"]
            }
        ]
    })
}

#[tokio::test]
async fn e2e_v0_6_conformance_all_six_subcommands_green() -> Result<(), Box<dyn std::error::Error>>
{
    let Some(base_database_url) = resolve_test_database_url() else {
        return Ok(());
    };

    let Some(sidecar_bin) = resolve_echo_sidecar_bin()? else {
        return Ok(());
    };

    let root = workspace_root();
    let migrations_dir = root.join("migrations");
    let openapi_path = monorepo_root().join("docs/openapi.json");
    let conformance_bin = locate_debug_binary(&root, "fdbase-conformance")?;
    let fdbased_bin = locate_debug_binary(&root, "fdbased")?;

    let run_suffix = Uuid::new_v4().simple().to_string();
    let temp_db_name = format!("fdbase_conf_e2e_{}", &run_suffix[..16]);
    let admin_url = replace_database_in_url(&base_database_url, "postgres")?;
    let temp_db_url = replace_database_in_url(&base_database_url, &temp_db_name)?;

    let admin_pool = DbPool::connect(&admin_url, 2).await?;
    let mut db_guard = IsolatedPgDatabasesGuard::new(admin_url);
    db_guard.create_database(&admin_pool, &temp_db_name).await?;

    let work = TempDirGuard::new("all-six")?;
    let data_dir = work.path().join("data");
    let web_dist_dir = work.path().join("web-dist");
    fs::create_dir_all(&data_dir)?;
    fs::create_dir_all(&web_dist_dir)?;
    fs::write(
        web_dist_dir.join("index.html"),
        "<!doctype html><html><body><h1>FDBase Conformance E2E</h1></body></html>",
    )?;

    let manifest_path = work.path().join("valid-manifest.json");
    fs::write(
        &manifest_path,
        serde_json::to_vec_pretty(&valid_manifest_fixture())?,
    )?;

    let fitout_path = work.path().join("valid-fitout.json");
    fs::write(
        &fitout_path,
        serde_json::to_vec_pretty(&valid_fitout_fixture())?,
    )?;

    let ontology_path = work.path().join("valid-ontology.json");
    fs::write(
        &ontology_path,
        serde_json::to_vec_pretty(&valid_ontology_fixture())?,
    )?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()?;

    let port = allocate_free_local_port()?;
    let bind_addr = format!("127.0.0.1:{port}");
    let base_url = format!("http://{bind_addr}");

    let mut daemon = DaemonGuard::spawn(
        &fdbased_bin,
        &temp_db_url,
        &bind_addr,
        &data_dir,
        &web_dist_dir,
        &migrations_dir,
        work.path().join("fdbased.stderr.log"),
    )?;
    daemon.wait_healthy(&client, &base_url).await?;

    let setup_resp: SetupInitResponse = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{base_url}/api/v1/setup/init"),
        Some(&SetupInitRequest {
            site_name: "FDBase Conformance Host".to_string(),
            admin_email: format!("conf-admin-{run_suffix}@fdbase.local"),
            admin_display_name: "Conformance Admin".to_string(),
            admin_password: "ConformancePass!2026".to_string(),
            default_space_name: "Conformance Space".to_string(),
        }),
        reqwest::StatusCode::CREATED,
    )
    .await?;
    let jwt = setup_resp.token;

    // 1. `host`: live fdbased + authenticated /plugins, /tools, /events/stream SSE
    let (host_status, host_report, host_stderr) = run_conformance_cli(
        &conformance_bin,
        &["--json", "host", "--url", &base_url, "--token", &jwt],
    )
    .await?;
    assert_conformance_passed("host", host_status, &host_report, &host_stderr);
    assert_eq!(
        host_report["passed_count"],
        json!(6),
        "expected all 6 host checks (healthz, version, setup_status, plugins, tools, events_stream) to pass: {host_report}"
    );

    // 2. `manifest`: valid ManifestV2 fixture
    let manifest_str = manifest_path.to_string_lossy().to_string();
    let (manifest_status, manifest_report, manifest_stderr) = run_conformance_cli(
        &conformance_bin,
        &["--json", "manifest", "--path", &manifest_str],
    )
    .await?;
    assert_conformance_passed(
        "manifest",
        manifest_status,
        &manifest_report,
        &manifest_stderr,
    );

    // 3. `fitout`: valid OKLCH tokens + L4 config + RFC 7396 L5 preservation sanity check
    let fitout_str = fitout_path.to_string_lossy().to_string();
    let (fitout_status, fitout_report, fitout_stderr) = run_conformance_cli(
        &conformance_bin,
        &["--json", "fitout", "--path", &fitout_str],
    )
    .await?;
    assert_conformance_passed("fitout", fitout_status, &fitout_report, &fitout_stderr);

    // 4. `openapi`: real workspace docs/openapi.json
    let openapi_str = openapi_path.to_string_lossy().to_string();
    let (openapi_status, openapi_report, openapi_stderr) = run_conformance_cli(
        &conformance_bin,
        &["--json", "openapi", "--path", &openapi_str],
    )
    .await?;
    assert_conformance_passed("openapi", openapi_status, &openapi_report, &openapi_stderr);

    // 5. `ontology`: OSP + PSP on sensitive fields + governed actions
    let ontology_str = ontology_path.to_string_lossy().to_string();
    let (ontology_status, ontology_report, ontology_stderr) = run_conformance_cli(
        &conformance_bin,
        &["--json", "ontology", "--path", &ontology_str],
    )
    .await?;
    assert_conformance_passed(
        "ontology",
        ontology_status,
        &ontology_report,
        &ontology_stderr,
    );

    // 6. `wire`: real pure-Rust fdbase-echo-sidecar handshake + plugin.health + clean exit
    let sidecar_str = sidecar_bin.to_string_lossy().to_string();
    let (wire_status, wire_report, wire_stderr) = run_conformance_cli(
        &conformance_bin,
        &[
            "--json",
            "wire",
            "--bin",
            &sidecar_str,
            "--timeout-sec",
            "10",
        ],
    )
    .await?;
    assert_conformance_passed("wire", wire_status, &wire_report, &wire_stderr);

    daemon.stop().await?;
    db_guard.drop_all_now(&admin_pool).await;
    drop(work);

    Ok(())
}

#[tokio::test]
async fn e2e_v0_6_conformance_negative_fixtures_fail_closed()
-> Result<(), Box<dyn std::error::Error>> {
    let root = workspace_root();
    let conformance_bin = locate_debug_binary(&root, "fdbase-conformance")?;
    let work = TempDirGuard::new("negative")?;

    // 1. Bad manifest: leaked sk-live-secret + invalid Wire schema_version
    let bad_manifest_path = work.path().join("bad-manifest.json");
    let bad_manifest = json!({
        "schema_version": "fdbase.ext/v1",
        "id": "com.fdbase.bad-secret",
        "slug": "bad-secret",
        "version": "1.0.0",
        "name": { "en": "Bad Manifest" },
        "license": "Apache-2.0",
        "runtime": {
            "tier": "sidecar",
            "transport": "reverse_ws"
        },
        "permissions": {
            "scopes": ["kb.read"],
            "egress_domains": ["api.example.com"]
        },
        "vault_secrets": [
            { "key": "API_KEY", "label": "sk-live-secret999999", "required": true }
        ]
    });
    fs::write(
        &bad_manifest_path,
        serde_json::to_vec_pretty(&bad_manifest)?,
    )?;
    let bad_manifest_str = bad_manifest_path.to_string_lossy().to_string();
    let (m_status, m_report, _) = run_conformance_cli(
        &conformance_bin,
        &["--json", "manifest", "--path", &bad_manifest_str],
    )
    .await?;
    assert_conformance_failed(
        "manifest",
        "leaked_secret_manifest",
        m_status,
        &m_report,
        "manifest.no_raw_secrets",
    );

    // 2. Bad fitout: CSS injection url(javascript:alert(1)) + leaked ghp_secret123
    let bad_fitout_path = work.path().join("bad-fitout.json");
    let bad_fitout = json!({
        "pack_id": "bad-fitout-e2e",
        "name": "Unsafe Fitout",
        "version": "1.0.0",
        "asset_kind": "theme",
        "requires_plugins": ["core.chat"],
        "theme_tokens": {
            "--bg": "url(javascript:alert(1))"
        },
        "config_json": {
            "github_token": "ghp_secret1234567890"
        }
    });
    fs::write(&bad_fitout_path, serde_json::to_vec_pretty(&bad_fitout)?)?;
    let bad_fitout_str = bad_fitout_path.to_string_lossy().to_string();
    let (f_status, f_report, _) = run_conformance_cli(
        &conformance_bin,
        &["--json", "fitout", "--path", &bad_fitout_str],
    )
    .await?;
    assert_conformance_failed(
        "fitout",
        "css_injection_fitout",
        f_status,
        &f_report,
        "fitout.theme_tokens",
    );
    assert_conformance_failed(
        "fitout",
        "leaked_secret_fitout",
        f_status,
        &f_report,
        "fitout.no_raw_secrets",
    );

    // 3. Bad ontology: dangling link target type + unprotected sensitive cost_floor without PSP
    let bad_ontology_path = work.path().join("bad-ontology.json");
    let bad_ontology = json!({
        "object_types": [
            {
                "api_name": "product_sku",
                "display_name": "Product SKU",
                "properties": [
                    {
                        "key": "cost_floor",
                        "name": "Cost Floor",
                        "prop_type": "number",
                        "required": true,
                        "psp": null
                    }
                ]
            }
        ],
        "link_types": [
            {
                "api_name": "sku_supplier",
                "source_type": "product_sku",
                "target_type": "missing_supplier"
            }
        ],
        "action_types": [
            {
                "api_name": "update_sku",
                "target_type": "product_sku",
                "risk_level": "medium",
                "allowed_patch_fields": ["cost_floor"]
            }
        ]
    });
    fs::write(
        &bad_ontology_path,
        serde_json::to_vec_pretty(&bad_ontology)?,
    )?;
    let bad_ontology_str = bad_ontology_path.to_string_lossy().to_string();
    let (o_status, o_report, _) = run_conformance_cli(
        &conformance_bin,
        &["--json", "ontology", "--path", &bad_ontology_str],
    )
    .await?;
    assert_conformance_failed(
        "ontology",
        "dangling_link_ontology",
        o_status,
        &o_report,
        "ontology.link_references",
    );
    assert_conformance_failed(
        "ontology",
        "unprotected_cost_floor_ontology",
        o_status,
        &o_report,
        "ontology.osp_psp_policies",
    );

    // 4. Bad openapi: broken $ref (#/components/schemas/DoesNotExist)
    let bad_openapi_path = work.path().join("bad-openapi.json");
    let bad_openapi = json!({
        "openapi": "3.1.0",
        "info": { "title": "Broken API", "version": "0.1.0" },
        "paths": {
            "/healthz": {
                "get": {
                    "responses": {
                        "200": {
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/DoesNotExist" }
                                }
                            }
                        }
                    }
                }
            }
        },
        "components": {
            "schemas": {
                "Ok": { "type": "object" }
            },
            "securitySchemes": {
                "bearer_auth": { "type": "http", "scheme": "bearer" }
            }
        }
    });
    fs::write(&bad_openapi_path, serde_json::to_vec_pretty(&bad_openapi)?)?;
    let bad_openapi_str = bad_openapi_path.to_string_lossy().to_string();
    let (oa_status, oa_report, _) = run_conformance_cli(
        &conformance_bin,
        &["--json", "openapi", "--path", &bad_openapi_str],
    )
    .await?;
    assert_conformance_failed(
        "openapi",
        "broken_ref_openapi",
        oa_status,
        &oa_report,
        "openapi.refs_resolved",
    );

    // 5. Bad wire: non-Wire binary that exits immediately without connecting to Reverse-WS
    let (w_status, w_report, _) = run_conformance_cli(
        &conformance_bin,
        &[
            "--json",
            "wire",
            "--bin",
            "/usr/bin/false",
            "--timeout-sec",
            "3",
        ],
    )
    .await?;
    assert_conformance_failed(
        "wire",
        "non_wire_binary",
        w_status,
        &w_report,
        "wire.ws_connect",
    );

    // 6. Bad host: unreachable local port -> fails closed on host.healthz
    let unused_port = allocate_free_local_port()?;
    let dead_url = format!("http://127.0.0.1:{unused_port}");
    let (h_status, h_report, _) =
        run_conformance_cli(&conformance_bin, &["--json", "host", "--url", &dead_url]).await?;
    assert_conformance_failed(
        "host",
        "unreachable_host",
        h_status,
        &h_report,
        "host.healthz",
    );

    drop(work);
    Ok(())
}
