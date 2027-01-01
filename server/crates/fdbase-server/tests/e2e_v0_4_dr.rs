//! Full-chain empty-database disaster recovery (DR) E2E drill (`e2e_v0_4_dr`).
//!
//! Exercises the **actual compiled `fdbased` and `fdbase-cli` binaries** against **two brand-new
//! isolated PostgreSQL 17 databases** (`fdbase_dr_src_<uuid>` and `fdbase_dr_dst_<uuid>`) and
//! isolated temporary data directories:
//! 1. Provisions two fresh isolated PG17 databases with RAII cleanup (`DROP DATABASE ... WITH (FORCE)`).
//! 2. Boots a real `fdbased serve` on `src_db` + `src_data_dir` and populates rich multi-tenant
//!    state: multi-org & multi-space, AES-256-GCM Vault encrypted credentials, KB folder +
//!    Markdown document + 16 KiB non-UTF-8 binary blob attachment, multi-dimensional table +
//!    custom fields + records, chat conversation, and pending HITL approval.
//! 3. Gracefully stops source `fdbased` via `SIGTERM` and creates a real `.tar.zst` backup via
//!    `fdbase-cli backup --json`, independently verifying `.master.key` is absent from the archive.
//! 4. Executes fail-closed negative security drills (wrong `.master.key` and tampered archive)
//!    proving `dst_db` remains at 0 tables and `blobs/` is never created.
//! 5. Performs a full empty-DB + empty-blobs restore via `fdbase-cli restore --json` and verifies
//!    deployment health via `fdbase-cli ops doctor --json`.
//! 6. Boots a fresh `fdbased serve` on restored `dst_db` + `dst_data_dir` and verifies 100%
//!    business integrity (JWT login, cross-org isolation, Vault decryption + provider test,
//!    byte-for-byte binary blob SHA-256 match, table records, conversation, pending approval,
//!    and post-restore writeability) before clean `SIGTERM` shutdown.

use std::fs;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use fdbase_platform::backup::{BackupReport, RestoreReport};
use fdbase_platform::db::{DbPool, resolve_test_database_url};
use fdbase_platform::ops::OpsDoctorReport;
use fdbase_platform::vault::{MASTER_KEY_FILENAME, MasterVault, SecretStore};
use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest, DecideApprovalRequest};
use fdbase_proto::dto::auth::{AuthResponse, LoginRequest};
use fdbase_proto::dto::chat::{ConversationSummary, CreateConversationRequest};
use fdbase_proto::dto::gateway::{CreateProviderRequest, ProviderSummary, ProviderTestResponse};
use fdbase_proto::dto::kb::{
    CreateDocumentRequest, CreateFolderRequest, DocumentDetail, FolderSummary,
};
use fdbase_proto::dto::setup::{SetupInitRequest, SetupInitResponse};
use fdbase_proto::dto::spaces::{CreateSpaceRequest, SpaceSummary};
use fdbase_proto::dto::tables::{
    CreateFieldRequest, CreateRecordRequest, CreateTableRequest, QueryRecordsResponse, TableDetail,
    TableFieldView, TableRecordView,
};
use fdbase_proto::{
    ApprovalDecision, ApprovalRiskLevel, ApprovalStatus, FieldType, OrgId, ProviderKind,
    SecretScopeType, SpaceId,
};
use fdbase_server::routes::auth::MeResponse;
use fdbase_updater::sha256_hex;
use reqwest::StatusCode;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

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

/// RAII guard that drops isolated PostgreSQL databases on exit (including panics).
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
        // Run cleanup in a dedicated thread + runtime so Drop works even on panic inside tokio.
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
        let dir = std::env::temp_dir().join(format!("fdbase-dr-{prefix}-{}", Uuid::new_v4()));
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
    pid: u32,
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
        let pid = child.id();
        Ok(Self {
            child: Some(child),
            pid,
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
                Ok(resp) if resp.status() == StatusCode::OK => return Ok(()),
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

    async fn stop_with_sigterm(&mut self) -> Result<(), Box<dyn std::error::Error>> {
        #[cfg(unix)]
        {
            let status = Command::new("kill")
                .args(["-TERM", &self.pid.to_string()])
                .status()?;
            if !status.success() {
                return Err(format!(
                    "failed sending SIGTERM to fdbased pid {}: {status}",
                    self.pid
                )
                .into());
            }
        }
        #[cfg(not(unix))]
        {
            if let Some(child) = self.child.as_mut() {
                child.kill()?;
            }
        }

        let deadline = Instant::now() + Duration::from_secs(10);
        let exit_status = loop {
            if let Some(child) = self.child.as_mut()
                && let Some(status) = child.try_wait()?
            {
                self.child = None;
                break status;
            }
            if Instant::now() >= deadline {
                return Err(format!(
                    "fdbased pid {} did not exit within 10s after SIGTERM",
                    self.pid
                )
                .into());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        };

        #[cfg(unix)]
        if !exit_status.success() {
            let stderr_text = fs::read_to_string(&self.stderr_log).unwrap_or_default();
            return Err(format!(
                "expected clean exit code 0 on SIGTERM for fdbased, got {exit_status}.\nstderr:\n{stderr_text}"
            )
            .into());
        }

        Ok(())
    }
}

impl Drop for DaemonGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take()
            && child.try_wait().ok().flatten().is_none()
        {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn allocate_free_local_port() -> Result<u16, std::io::Error> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    Ok(listener.local_addr()?.port())
}

/// Builds (fast incremental) and locates the compiled `fdbased` and `fdbase-cli` debug binaries
/// so the drill always exercises the current workspace sources rather than stale artifacts.
fn ensure_real_binaries(
    workspace_root: &Path,
) -> Result<(PathBuf, PathBuf), Box<dyn std::error::Error>> {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".to_string());
    let output = Command::new(&cargo)
        .current_dir(workspace_root)
        .args(["build", "--bin", "fdbased", "--bin", "fdbase-cli"])
        .output()?;
    if !output.status.success() {
        return Err(format!(
            "cargo build --bin fdbased --bin fdbase-cli failed ({}):\nstdout: {}\nstderr: {}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )
        .into());
    }

    let debug_dir = std::env::current_exe()?
        .parent()
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .unwrap_or_else(|| workspace_root.join("target/debug"));

    let exe_suffix = std::env::consts::EXE_SUFFIX;
    let fdbased_bin = debug_dir.join(format!("fdbased{exe_suffix}"));
    let cli_bin = debug_dir.join(format!("fdbase-cli{exe_suffix}"));

    if !fdbased_bin.is_file() {
        return Err(format!("fdbased binary not found at '{}'", fdbased_bin.display()).into());
    }
    if !cli_bin.is_file() {
        return Err(format!("fdbase-cli binary not found at '{}'", cli_bin.display()).into());
    }
    Ok((fdbased_bin, cli_bin))
}

async fn http_json<Req: Serialize, Resp: DeserializeOwned>(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: &str,
    token: Option<&str>,
    body: Option<&Req>,
    expected: StatusCode,
) -> Result<Resp, Box<dyn std::error::Error>> {
    let mut req = client.request(method.clone(), url);
    if let Some(tok) = token {
        req = req.bearer_auth(tok);
    }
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

/// Builds a `multipart/form-data` request body for `POST /api/v1/kb/upload` without requiring
/// `reqwest`'s `multipart` feature flag.
fn build_kb_upload_multipart(
    boundary: &str,
    space_id: SpaceId,
    folder_id: Option<fdbase_proto::FolderId>,
    filename: &str,
    content_type: &str,
    file_bytes: &[u8],
) -> Vec<u8> {
    let mut body = Vec::with_capacity(file_bytes.len() + 512);
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"space_id\"\r\n\r\n{space_id}\r\n"
        )
        .as_bytes(),
    );
    if let Some(fid) = folder_id {
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"folder_id\"\r\n\r\n{fid}\r\n"
            )
            .as_bytes(),
        );
    }
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: {content_type}\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(file_bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

/// Counts all regular files recursively under `dir`.
fn count_files_recursive(dir: &Path) -> Result<usize, std::io::Error> {
    if !dir.exists() {
        return Ok(0);
    }
    let mut count = 0usize;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if path.is_dir() {
            count += count_files_recursive(&path)?;
        } else if path.is_file() {
            count += 1;
        }
    }
    Ok(count)
}

/// Decompresses a `.tar.zst` archive via `zstd -d` and lists all tar entries via `tar -tf`.
fn list_tar_zst_entries(
    archive_path: &Path,
    scratch_dir: &Path,
) -> Result<Vec<String>, Box<dyn std::error::Error>> {
    let decompressed_tar = scratch_dir.join("inspect-archive.tar");
    let zstd_out = Command::new("zstd")
        .args([
            "-d",
            "-f",
            "-q",
            "-o",
            decompressed_tar.to_str().ok_or("non-utf8 tar path")?,
            archive_path.to_str().ok_or("non-utf8 archive path")?,
        ])
        .output()?;
    if !zstd_out.status.success() {
        return Err(format!(
            "zstd -d failed ({}): {}",
            zstd_out.status,
            String::from_utf8_lossy(&zstd_out.stderr)
        )
        .into());
    }

    let tar_out = Command::new("tar")
        .args(["-tf", decompressed_tar.to_str().ok_or("non-utf8 tar path")?])
        .output()?;
    let _ = fs::remove_file(&decompressed_tar);
    if !tar_out.status.success() {
        return Err(format!(
            "tar -tf failed ({}): {}",
            tar_out.status,
            String::from_utf8_lossy(&tar_out.stderr)
        )
        .into());
    }

    let entries = String::from_utf8_lossy(&tar_out.stdout)
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect();
    Ok(entries)
}

async fn count_public_tables(database_url: &str) -> Result<i64, Box<dyn std::error::Error>> {
    let pool = DbPool::connect(database_url, 2).await?;
    let row =
        sqlx::query("SELECT count(*)::bigint AS cnt FROM pg_tables WHERE schemaname = 'public'")
            .fetch_one(pool.pool())
            .await?;
    let cnt: i64 = row.try_get("cnt")?;
    Ok(cnt)
}

/// Builds a deterministic 16 KiB binary payload containing non-UTF-8 byte sequences (`0x00`,
/// `0x80..=0xFF`, invalid surrogates, etc.) to verify binary fidelity across backup & restore.
fn deterministic_binary_payload_16k() -> Vec<u8> {
    let mut payload = Vec::with_capacity(16 * 1024);
    // Start with explicit non-UTF-8 magic bytes (PNG-like + 0xFF/0xFE/0x00).
    payload.extend_from_slice(&[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0xFF, 0xFE, 0x80,
    ]);
    let mut state: u64 = 0x517C_C1B7_2722_0A95;
    while payload.len() < 16 * 1024 {
        state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        payload.push((state >> 56) as u8);
    }
    payload
}

#[tokio::test]
async fn pg17_full_chain_empty_db_disaster_recovery_drill() -> Result<(), Box<dyn std::error::Error>>
{
    let Some(base_database_url) = resolve_test_database_url() else {
        return Ok(());
    };

    let workspace_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let migrations_dir = workspace_root.join("migrations");
    let (fdbased_bin, cli_bin) = ensure_real_binaries(&workspace_root)?;

    // =========================================================================
    // 1. Provision 2 fresh isolated PG17 databases (`src_db`, `dst_db`)
    // =========================================================================
    let run_id = Uuid::new_v4().simple().to_string();
    let src_db_name = format!("fdbase_dr_src_{run_id}");
    let dst_db_name = format!("fdbase_dr_dst_{run_id}");

    let admin_url = replace_database_in_url(&base_database_url, "postgres")?;
    let src_db_url = replace_database_in_url(&base_database_url, &src_db_name)?;
    let dst_db_url = replace_database_in_url(&base_database_url, &dst_db_name)?;

    let admin_pool = DbPool::connect(&admin_url, 2).await?;
    let mut db_guard = IsolatedPgDatabasesGuard::new(admin_url.clone());
    db_guard.create_database(&admin_pool, &src_db_name).await?;
    db_guard.create_database(&admin_pool, &dst_db_name).await?;

    let work = TempDirGuard::new("drill")?;
    let src_data_dir = work.path().join("src-data");
    let dst_data_dir = work.path().join("dst-data");
    let web_dist_dir = work.path().join("web-dist");
    fs::create_dir_all(&src_data_dir)?;
    fs::create_dir_all(&web_dist_dir)?;
    fs::write(
        web_dist_dir.join("index.html"),
        "<!doctype html><html><body><h1>FDBase DR Drill</h1></body></html>",
    )?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()?;

    // =========================================================================
    // 2. Populate rich multi-tenant state via real `fdbased serve` on `src_db`
    // =========================================================================
    let src_port = allocate_free_local_port()?;
    let src_bind_addr = format!("127.0.0.1:{src_port}");
    let src_base_url = format!("http://{src_bind_addr}");

    let mut src_daemon = DaemonGuard::spawn(
        &fdbased_bin,
        &src_db_url,
        &src_bind_addr,
        &src_data_dir,
        &web_dist_dir,
        &migrations_dir,
        work.path().join("src-fdbased.stderr.log"),
    )?;
    src_daemon.wait_healthy(&client, &src_base_url).await?;

    // 2a. Multi-Org & Multi-Space: Org A via /api/v1/setup/init + Space A2 via /api/v1/spaces
    let admin_a_email = format!("dr-admin-a-{run_id}@fdbase.local");
    let admin_a_pass = "DrStrongPassphrase!2026";
    let setup_resp: SetupInitResponse = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{src_base_url}/api/v1/setup/init"),
        None,
        Some(&SetupInitRequest {
            site_name: "FDBase DR Production".to_string(),
            admin_email: admin_a_email.clone(),
            admin_display_name: "DR Admin A".to_string(),
            admin_password: admin_a_pass.to_string(),
            default_space_name: "Space A1".to_string(),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let token_a = setup_resp.token.clone();
    let org_a_id = setup_resp.org.id;
    let admin_a_user_id = setup_resp.user.id;
    let space_a1_id = setup_resp.default_space.id;

    let space_a2: SpaceSummary = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{src_base_url}/api/v1/spaces"),
        Some(&token_a),
        Some(&CreateSpaceRequest {
            slug: Some("space-a2".to_string()),
            name: "Space A2".to_string(),
            description: Some("Secondary operations space".to_string()),
            accent_color: Some("#0f766e".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let space_a2_id = space_a2.id;

    // Seed isolated Org B + Space B1 directly in `src_db` for multi-org backup & isolation check.
    let src_pool = DbPool::connect(&src_db_url, 4).await?;
    let org_b_id = OrgId::new();
    let space_b1_id = SpaceId::new();
    sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
        .bind(org_b_id.as_uuid())
        .bind(format!("org-b-{run_id}"))
        .bind("Isolated Org B")
        .execute(src_pool.pool())
        .await?;
    sqlx::query(
        "INSERT INTO spaces (id, org_id, slug, name, is_default) VALUES ($1, $2, 'space-b1', 'Space B1', TRUE)",
    )
    .bind(space_b1_id.as_uuid())
    .bind(org_b_id.as_uuid())
    .execute(src_pool.pool())
    .await?;

    // 2b. AES-256-GCM Vault Encrypted Credentials (Provider API key + explicit SecretStore row)
    let provider_api_key = "sk-dr-vault-secret-roundtrip-99887766";
    let provider: ProviderSummary = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{src_base_url}/api/v1/providers"),
        Some(&token_a),
        Some(&CreateProviderRequest {
            name: "DR Mock Vault Provider".to_string(),
            kind: ProviderKind::OpenaiCompatible,
            base_url: "mock://dr-vault-test".to_string(),
            default_model: "mock-gpt".to_string(),
            models: Some(vec!["mock-gpt".to_string()]),
            api_key: Some(provider_api_key.to_string()),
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

    let explicit_secret_plaintext = b"sk-dr-explicit-vault-plaintext-424242";
    let src_vault = MasterVault::load_existing(&src_data_dir)?;
    let src_secret_store = SecretStore::new(src_pool.clone(), src_vault.clone());
    let explicit_secret_id = src_secret_store
        .upsert_secret(
            org_a_id,
            SecretScopeType::Org,
            None,
            "dr_explicit_vault_secret",
            explicit_secret_plaintext,
            Some(admin_a_user_id),
        )
        .await?;
    drop(src_pool);

    // 2c. KB Folder + Markdown Document + 16 KiB Non-UTF-8 Binary Uploaded Attachment Blob
    let kb_folder: FolderSummary = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{src_base_url}/api/v1/kb/folders"),
        Some(&token_a),
        Some(&CreateFolderRequest {
            space_id: space_a1_id,
            parent_id: None,
            name: "DR Runbooks".to_string(),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let kb_md_doc: DocumentDetail = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{src_base_url}/api/v1/kb/documents"),
        Some(&token_a),
        Some(&CreateDocumentRequest {
            space_id: space_a1_id,
            folder_id: Some(kb_folder.id),
            title: "Disaster Recovery Runbook".to_string(),
            content_md: Some(
                "# DR Runbook\nVerify zero-data-loss recovery across PG17 + blobs.".to_string(),
            ),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let binary_payload = deterministic_binary_payload_16k();
    assert_eq!(binary_payload.len(), 16 * 1024);
    assert!(
        std::str::from_utf8(&binary_payload).is_err(),
        "binary attachment must contain non-UTF-8 bytes"
    );
    let expected_blob_sha256 = sha256_hex(&binary_payload);

    let boundary = format!("----FDBaseDrBoundary{run_id}");
    let multipart_body = build_kb_upload_multipart(
        &boundary,
        space_a1_id,
        Some(kb_folder.id),
        "dr-snapshot.bin",
        "application/octet-stream",
        &binary_payload,
    );
    let upload_resp = client
        .post(format!("{src_base_url}/api/v1/kb/upload"))
        .bearer_auth(&token_a)
        .header(
            reqwest::header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(multipart_body)
        .send()
        .await?;
    let upload_status = upload_resp.status();
    let upload_bytes = upload_resp.bytes().await?;
    if upload_status != StatusCode::CREATED {
        return Err(format!(
            "POST /api/v1/kb/upload returned {upload_status}: {}",
            String::from_utf8_lossy(&upload_bytes)
        )
        .into());
    }
    let uploaded_doc: DocumentDetail = serde_json::from_slice(&upload_bytes)?;
    assert_eq!(uploaded_doc.size_bytes, binary_payload.len() as i64);

    let src_blob_files = count_files_recursive(&src_data_dir.join("blobs"))?;
    assert!(
        src_blob_files >= 1,
        "expected <src_data_dir>/blobs to contain at least 1 blob file, found {src_blob_files}"
    );

    // 2d. Multi-dimensional Table + Custom Fields + Records
    let table: TableDetail = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{src_base_url}/api/v1/tables"),
        Some(&token_a),
        Some(&CreateTableRequest {
            space_id: space_a1_id,
            name: "DR Asset Ledger".to_string(),
            description: Some("Critical production assets".to_string()),
            icon: Some("database".to_string()),
            fields: None,
            views: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let table_id = table.table.id;

    let _status_field: TableFieldView = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{src_base_url}/api/v1/tables/{table_id}/fields"),
        Some(&token_a),
        Some(&CreateFieldRequest {
            key: Some("status".to_string()),
            name: "Status".to_string(),
            field_type: FieldType::Select,
            required: Some(true),
            options_json: Some(json!({ "choices": ["Active", "Standby", "Retired"] })),
            position: Some(1),
            width_px: Some(140),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let _rpo_field: TableFieldView = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{src_base_url}/api/v1/tables/{table_id}/fields"),
        Some(&token_a),
        Some(&CreateFieldRequest {
            key: Some("rpo_minutes".to_string()),
            name: "RPO Minutes".to_string(),
            field_type: FieldType::Number,
            required: Some(false),
            options_json: None,
            position: Some(2),
            width_px: Some(120),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let rec1: TableRecordView = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{src_base_url}/api/v1/tables/{table_id}/records"),
        Some(&token_a),
        Some(&CreateRecordRequest {
            data: json!({
                "title": "Primary PG17 Cluster",
                "status": "Active",
                "rpo_minutes": 5
            }),
            body_markdown: None,
            parent_record_id: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let rec2: TableRecordView = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{src_base_url}/api/v1/tables/{table_id}/records"),
        Some(&token_a),
        Some(&CreateRecordRequest {
            data: json!({
                "title": "Warm Standby Replica",
                "status": "Standby",
                "rpo_minutes": 15
            }),
            body_markdown: None,
            parent_record_id: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 2e. Chat Conversation + Pending HITL Approval
    let conversation: ConversationSummary = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{src_base_url}/api/v1/conversations"),
        Some(&token_a),
        Some(&CreateConversationRequest {
            space_id: space_a1_id,
            title: Some("DR Failover Coordination".to_string()),
            agent_name: Some("SRE Copilot".to_string()),
            agent_color: Some("#2563eb".to_string()),
            provider_id: Some(provider.id),
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let approval: ApprovalSummary = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{src_base_url}/api/v1/approvals"),
        Some(&token_a),
        Some(&CreateApprovalRequest {
            space_id: space_a1_id,
            conversation_id: Some(conversation.id),
            action_kind: "ops.failover_cutover".to_string(),
            title: "Approve DR Cutover".to_string(),
            summary: "Promote restored PG17 cluster to active primary".to_string(),
            payload_json: Some(json!({ "target": "dst_db", "ticket": "DR-2026-001" })),
            risk_level: Some(ApprovalRiskLevel::High),
            expires_at: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(approval.status, ApprovalStatus::Pending);

    // Gracefully stop source `fdbased` via SIGTERM and assert exit code 0.
    src_daemon.stop_with_sigterm().await?;

    // =========================================================================
    // 3. Run real `fdbase-cli backup --out <tmp>/dr-backup.tar.zst --json`
    // =========================================================================
    let archive_path = work.path().join("dr-backup.tar.zst");
    let backup_output = Command::new(&cli_bin)
        .args([
            "backup",
            "--out",
            archive_path.to_str().ok_or("non-utf8 archive_path")?,
            "--database-url",
            &src_db_url,
            "--data-dir",
            src_data_dir.to_str().ok_or("non-utf8 src_data_dir")?,
            "--migrations-dir",
            migrations_dir.to_str().ok_or("non-utf8 migrations_dir")?,
            "--require-vault",
            "--json",
        ])
        .output()?;
    if !backup_output.status.success() {
        return Err(format!(
            "fdbase-cli backup failed ({}):\nstdout: {}\nstderr: {}",
            backup_output.status,
            String::from_utf8_lossy(&backup_output.stdout),
            String::from_utf8_lossy(&backup_output.stderr)
        )
        .into());
    }

    let backup_report: BackupReport = serde_json::from_slice(&backup_output.stdout)?;
    assert_eq!(backup_report.manifest.schema_version, 21);
    assert!(backup_report.manifest.vault_present);
    assert!(
        backup_report.manifest.blob_count >= 1,
        "expected blob_count >= 1, got {}",
        backup_report.manifest.blob_count
    );

    // Independently inspect archive entries to assert `.master.key` is NEVER bundled.
    let archive_entries = list_tar_zst_entries(&archive_path, work.path())?;
    assert!(
        !archive_entries.is_empty(),
        "expected non-empty tar entries in backup archive"
    );
    assert!(
        archive_entries
            .iter()
            .all(|entry| !entry.contains(MASTER_KEY_FILENAME)),
        "SECURITY VIOLATION: .master.key found in backup archive entries: {archive_entries:?}"
    );

    // =========================================================================
    // 4. Negative Security Drills (Fail-Closed BEFORE touching dst_db/dst_data)
    // =========================================================================
    // 4a. Wrong `.master.key` rejection
    let bad_data_dir = work.path().join("bad-key-data");
    let bad_vault = MasterVault::load_or_create(&bad_data_dir)?;
    assert_ne!(
        bad_vault.key_fingerprint(),
        src_vault.key_fingerprint(),
        "bad_data_dir must have a distinct master key"
    );

    let wrong_key_out = Command::new(&cli_bin)
        .args([
            "restore",
            "--in",
            archive_path.to_str().ok_or("non-utf8 archive_path")?,
            "--database-url",
            &dst_db_url,
            "--data-dir",
            bad_data_dir.to_str().ok_or("non-utf8 bad_data_dir")?,
            "--migrations-dir",
            migrations_dir.to_str().ok_or("non-utf8 migrations_dir")?,
        ])
        .output()?;
    assert!(
        !wrong_key_out.status.success(),
        "restore with wrong .master.key MUST fail closed with non-zero exit code"
    );
    let wrong_key_stderr = String::from_utf8_lossy(&wrong_key_out.stderr).to_lowercase();
    assert!(
        wrong_key_stderr.contains("fingerprint") || wrong_key_stderr.contains("key"),
        "expected stderr to mention key/fingerprint mismatch, got: {wrong_key_stderr}"
    );
    assert!(
        wrong_key_stderr.contains("mismatch"),
        "expected stderr to mention mismatch, got: {wrong_key_stderr}"
    );
    assert_eq!(
        count_public_tables(&dst_db_url).await?,
        0,
        "dst_db must remain strictly untouched (0 tables) after wrong-key rejection"
    );
    assert!(
        !bad_data_dir.join("blobs").exists(),
        "bad_data_dir/blobs must not be created after wrong-key rejection"
    );

    // 4b. Tampered archive rejection (using valid `.master.key` so tamper check is isolated)
    let tampered_archive = work.path().join("tampered.tar.zst");
    let mut tampered_bytes = fs::read(&archive_path)?;
    let mid = tampered_bytes.len() / 2;
    tampered_bytes[mid] ^= 0xFF;
    fs::write(&tampered_archive, &tampered_bytes)?;

    let tamper_data_dir = work.path().join("tamper-data");
    fs::create_dir_all(&tamper_data_dir)?;
    copy_master_key_0600(&src_data_dir, &tamper_data_dir)?;

    let tamper_out = Command::new(&cli_bin)
        .args([
            "restore",
            "--in",
            tampered_archive
                .to_str()
                .ok_or("non-utf8 tampered_archive")?,
            "--database-url",
            &dst_db_url,
            "--data-dir",
            tamper_data_dir.to_str().ok_or("non-utf8 tamper_data_dir")?,
            "--migrations-dir",
            migrations_dir.to_str().ok_or("non-utf8 migrations_dir")?,
        ])
        .output()?;
    assert!(
        !tamper_out.status.success(),
        "restore with tampered archive MUST fail closed with non-zero exit code"
    );
    assert_eq!(
        count_public_tables(&dst_db_url).await?,
        0,
        "dst_db must still have 0 tables after tampered-archive rejection"
    );
    assert!(
        !tamper_data_dir.join("blobs").exists(),
        "tamper_data_dir/blobs must not be created after tampered-archive rejection"
    );

    // =========================================================================
    // 5. Full Empty-DB + Empty-Blobs Disaster Recovery
    // =========================================================================
    fs::create_dir_all(&dst_data_dir)?;
    copy_master_key_0600(&src_data_dir, &dst_data_dir)?;
    assert!(
        !dst_data_dir.join("blobs").exists(),
        "dst_data_dir must start with NO blobs/ directory"
    );

    let restore_output = Command::new(&cli_bin)
        .args([
            "restore",
            "--in",
            archive_path.to_str().ok_or("non-utf8 archive_path")?,
            "--database-url",
            &dst_db_url,
            "--data-dir",
            dst_data_dir.to_str().ok_or("non-utf8 dst_data_dir")?,
            "--migrations-dir",
            migrations_dir.to_str().ok_or("non-utf8 migrations_dir")?,
            "--json",
        ])
        .output()?;
    if !restore_output.status.success() {
        return Err(format!(
            "fdbase-cli restore failed ({}):\nstdout: {}\nstderr: {}",
            restore_output.status,
            String::from_utf8_lossy(&restore_output.stdout),
            String::from_utf8_lossy(&restore_output.stderr)
        )
        .into());
    }
    let restore_report: RestoreReport = serde_json::from_slice(&restore_output.stdout)?;
    assert_eq!(restore_report.schema_version, 21);
    assert!(restore_report.vault_verified);
    assert!(restore_report.blobs_restored >= 1);

    let doctor_output = Command::new(&cli_bin)
        .args([
            "ops",
            "doctor",
            "--database-url",
            &dst_db_url,
            "--data-dir",
            dst_data_dir.to_str().ok_or("non-utf8 dst_data_dir")?,
            "--migrations-dir",
            migrations_dir.to_str().ok_or("non-utf8 migrations_dir")?,
            "--json",
        ])
        .output()?;
    if !doctor_output.status.success() {
        return Err(format!(
            "fdbase-cli ops doctor failed ({}):\nstdout: {}\nstderr: {}",
            doctor_output.status,
            String::from_utf8_lossy(&doctor_output.stdout),
            String::from_utf8_lossy(&doctor_output.stderr)
        )
        .into());
    }
    let doctor_report: OpsDoctorReport = serde_json::from_slice(&doctor_output.stdout)?;
    assert!(
        doctor_report.ok,
        "expected ops doctor ok == true, got: {doctor_report:?}"
    );

    // =========================================================================
    // 6. Boot real `fdbased serve` on restored `dst_db` & verify 100% integrity
    // =========================================================================
    let dst_port = allocate_free_local_port()?;
    let dst_bind_addr = format!("127.0.0.1:{dst_port}");
    let dst_base_url = format!("http://{dst_bind_addr}");

    let mut dst_daemon = DaemonGuard::spawn(
        &fdbased_bin,
        &dst_db_url,
        &dst_bind_addr,
        &dst_data_dir,
        &web_dist_dir,
        &migrations_dir,
        work.path().join("dst-fdbased.stderr.log"),
    )?;
    dst_daemon.wait_healthy(&client, &dst_base_url).await?;

    // 6a. Login as Admin A & verify JWT works
    let login_resp: AuthResponse = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{dst_base_url}/api/v1/auth/login"),
        None,
        Some(&LoginRequest {
            email: admin_a_email.clone(),
            password: admin_a_pass.to_string(),
        }),
        StatusCode::OK,
    )
    .await?;
    let restored_token_a = login_resp.token.clone();

    let me: MeResponse = http_json::<(), _>(
        &client,
        reqwest::Method::GET,
        &format!("{dst_base_url}/api/v1/auth/me"),
        Some(&restored_token_a),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(me.org.id, org_a_id);
    assert_eq!(me.user.email, admin_a_email);

    // 6b. Multi-org & multi-space isolation check
    let restored_spaces: Vec<SpaceSummary> = http_json::<(), _>(
        &client,
        reqwest::Method::GET,
        &format!("{dst_base_url}/api/v1/spaces"),
        Some(&restored_token_a),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(restored_spaces.iter().any(|s| s.id == space_a1_id));
    assert!(restored_spaces.iter().any(|s| s.id == space_a2_id));
    assert!(
        !restored_spaces.iter().any(|s| s.id == space_b1_id),
        "Admin A must NOT see Org B's Space B1 after restore"
    );

    let dst_pool = DbPool::connect(&dst_db_url, 4).await?;
    let org_b_exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM orgs WHERE id = $1)")
        .bind(org_b_id.as_uuid())
        .fetch_one(dst_pool.pool())
        .await?;
    assert!(org_b_exists, "Org B row must exist in restored dst_db");
    let space_b1_exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM spaces WHERE id = $1 AND org_id = $2)")
            .bind(space_b1_id.as_uuid())
            .bind(org_b_id.as_uuid())
            .fetch_one(dst_pool.pool())
            .await?;
    assert!(
        space_b1_exists,
        "Space B1 row must exist under Org B in restored dst_db"
    );

    // 6c. Verify Vault Decryption directly AND via restored `fdbased` provider test endpoint
    let dst_vault = MasterVault::load_existing(&dst_data_dir)?;
    let dst_secret_store = SecretStore::new(dst_pool.clone(), dst_vault);
    let decrypted_explicit = dst_secret_store
        .get_secret_plaintext(org_a_id, explicit_secret_id)
        .await?;
    assert_eq!(
        decrypted_explicit, explicit_secret_plaintext,
        "restored Vault secret must decrypt byte-for-byte identically"
    );
    drop(dst_secret_store);
    drop(dst_pool);

    let provider_probe: ProviderTestResponse = http_json::<(), _>(
        &client,
        reqwest::Method::POST,
        &format!("{dst_base_url}/api/v1/providers/{}/test", provider.id),
        Some(&restored_token_a),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        provider_probe.ok,
        "restored provider connectivity test must succeed: {provider_probe:?}"
    );

    // 6d. Verify KB Folder, Markdown Document, and Binary Attachment Blob Byte-for-Byte
    let restored_folders: Vec<FolderSummary> = http_json::<(), _>(
        &client,
        reqwest::Method::GET,
        &format!("{dst_base_url}/api/v1/kb/folders?space_id={space_a1_id}"),
        Some(&restored_token_a),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        restored_folders
            .iter()
            .any(|f| f.id == kb_folder.id && f.name == "DR Runbooks")
    );

    let restored_md_doc: DocumentDetail = http_json::<(), _>(
        &client,
        reqwest::Method::GET,
        &format!("{dst_base_url}/api/v1/kb/documents/{}", kb_md_doc.id),
        Some(&restored_token_a),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_md_doc.title, "Disaster Recovery Runbook");
    assert_eq!(restored_md_doc.content_md, kb_md_doc.content_md);

    let dl_resp = client
        .get(format!(
            "{dst_base_url}/api/v1/kb/documents/{}/download",
            uploaded_doc.id
        ))
        .bearer_auth(&restored_token_a)
        .send()
        .await?;
    assert_eq!(dl_resp.status(), StatusCode::OK);
    let downloaded_bytes = dl_resp.bytes().await?;
    assert_eq!(downloaded_bytes.len(), binary_payload.len());
    assert_eq!(
        sha256_hex(&downloaded_bytes),
        expected_blob_sha256,
        "downloaded binary attachment SHA-256 must match original 16 KiB payload"
    );
    assert_eq!(downloaded_bytes.as_ref(), binary_payload.as_slice());

    // 6e. Verify Multi-Dimensional Table Records, Chat Conversation, and HITL Approval
    let restored_records: QueryRecordsResponse = http_json::<(), _>(
        &client,
        reqwest::Method::GET,
        &format!("{dst_base_url}/api/v1/tables/{table_id}/records"),
        Some(&restored_token_a),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_records.total, 2);
    assert!(
        restored_records.records.iter().any(|r| {
            r.id == rec1.id
                && r.data["title"] == "Primary PG17 Cluster"
                && r.data["status"] == "Active"
                && r.data["rpo_minutes"] == 5
        }),
        "missing restored record 1"
    );
    assert!(
        restored_records.records.iter().any(|r| {
            r.id == rec2.id
                && r.data["title"] == "Warm Standby Replica"
                && r.data["status"] == "Standby"
                && r.data["rpo_minutes"] == 15
        }),
        "missing restored record 2"
    );

    let restored_convs: Vec<ConversationSummary> = http_json::<(), _>(
        &client,
        reqwest::Method::GET,
        &format!("{dst_base_url}/api/v1/conversations?space_id={space_a1_id}"),
        Some(&restored_token_a),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        restored_convs
            .iter()
            .any(|c| c.id == conversation.id && c.title == "DR Failover Coordination")
    );

    let restored_approvals: Vec<ApprovalSummary> = http_json::<(), _>(
        &client,
        reqwest::Method::GET,
        &format!("{dst_base_url}/api/v1/approvals?space_id={space_a1_id}&status=pending"),
        Some(&restored_token_a),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        restored_approvals
            .iter()
            .any(|a| a.id == approval.id && a.status == ApprovalStatus::Pending)
    );

    // 6f. Verify Post-Restore Writeability (sequences, indexes, constraints intact)
    let new_record: TableRecordView = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{dst_base_url}/api/v1/tables/{table_id}/records"),
        Some(&restored_token_a),
        Some(&CreateRecordRequest {
            data: json!({
                "title": "Post-DR Verification Node",
                "status": "Active",
                "rpo_minutes": 1
            }),
            body_markdown: None,
            parent_record_id: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(new_record.data["title"], "Post-DR Verification Node");

    let new_kb_doc: DocumentDetail = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{dst_base_url}/api/v1/kb/documents"),
        Some(&restored_token_a),
        Some(&CreateDocumentRequest {
            space_id: space_a1_id,
            folder_id: Some(kb_folder.id),
            title: "Post-DR Cutover Log".to_string(),
            content_md: Some("Restored cluster verified writable.".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(new_kb_doc.title, "Post-DR Cutover Log");

    let approved: ApprovalSummary = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{dst_base_url}/api/v1/approvals/{}/decide", approval.id),
        Some(&restored_token_a),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("Cutover approved post-DR".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(approved.status, ApprovalStatus::Approved);

    // Cleanly stop restored `fdbased` via SIGTERM and assert exit code 0.
    dst_daemon.stop_with_sigterm().await?;

    // Explicitly drop both isolated databases before returning (RAII guard also protects panics).
    db_guard.drop_all_now(&admin_pool).await;

    Ok(())
}

/// Copies `<src_dir>/.master.key` into `<dst_dir>/.master.key` and enforces `0600` permissions.
fn copy_master_key_0600(src_dir: &Path, dst_dir: &Path) -> Result<(), std::io::Error> {
    let src_key = src_dir.join(MASTER_KEY_FILENAME);
    let dst_key = dst_dir.join(MASTER_KEY_FILENAME);
    fs::copy(&src_key, &dst_key)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dst_key, fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}
