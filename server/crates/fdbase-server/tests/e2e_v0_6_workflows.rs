//! PostgreSQL 17 E2E & real-process crash-resumption test suite for `core.workflows` (`e2e_v0_6_workflows`).
//!
//! Covers:
//! 1. Real `fdbased serve` OS process hard crash (`SIGKILL`) and brand-new process reboot mid-HITL,
//!    proving Step 1 is never re-executed (`attempt_count == 1` and identical `finished_at`).
//! 2. Cyclic DAG rejection (`400 Bad Request`) and HITL rejection state transitions (`Failed` /
//!    `Skipped` / `Cancelled`).
//! 3. Vault-encrypted webhook secret storage (zero plaintext in API responses or PG17
//!    `workflow_definitions`), `X-Webhook-Secret` auth enforcement, and Space Viewer / non-member
//!    RBAC isolation.
//! 4. Lossless `core.workflows` plugin toggle (`404 plugin_disabled` + tool catalog hiding and
//!    full restoration) and cascading `DELETE /api/v1/spaces/{id}` cleanup across all workflow tables.

mod common;

use std::fs;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use fdbase_core::auth::AuthService;
use fdbase_platform::db::{DbPool, resolve_test_database_url};
use fdbase_proto::dto::approvals::{ApprovalSummary, DecideApprovalRequest};
use fdbase_proto::dto::auth::{AuthResponse, LoginRequest};
use fdbase_proto::dto::plugins::{CORE_PLUGIN_WORKFLOWS, PluginSummary, UpdatePluginStateRequest};
use fdbase_proto::dto::setup::{SetupInitRequest, SetupInitResponse};
use fdbase_proto::dto::spaces::{CreateSpaceRequest, SpaceSummary};
use fdbase_proto::dto::workflows::{
    CreateWorkflowRequest, ResumeWorkflowRequest, TriggerWorkflowRequest, UpdateWorkflowRequest,
    WorkflowDefinitionSummary, WorkflowRunDetail, WorkflowRunSummary, WorkflowStepSpec,
};
use fdbase_proto::{
    ApprovalDecision, ApprovalStatus, ErrorBody, ToolDescriptor, UserId, WorkflowRunStatus,
    WorkflowStepKind, WorkflowStepStatus, WorkflowTriggerKind,
};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::json;
use tokio::process::{Child, Command};
use uuid::Uuid;

use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_raw,
    send_status,
};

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
        let dir = std::env::temp_dir().join(format!("fdbase-wf-{prefix}-{}", Uuid::new_v4()));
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

    /// Hard-kills the running `fdbased` process (`SIGKILL` on Unix) and reaps its exit status.
    async fn hard_kill(&mut self) -> Result<(), Box<dyn std::error::Error>> {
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

/// Builds (fast incremental) and locates the compiled `fdbased` debug binary.
fn ensure_fdbased_binary(workspace_root: &Path) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".to_string());
    let output = std::process::Command::new(&cargo)
        .current_dir(workspace_root)
        .args(["build", "--bin", "fdbased"])
        .output()?;
    if !output.status.success() {
        return Err(format!(
            "cargo build --bin fdbased failed ({}):\nstdout: {}\nstderr: {}",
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
    if !fdbased_bin.is_file() {
        let fallback = workspace_root
            .join("target/debug")
            .join(format!("fdbased{exe_suffix}"));
        if fallback.is_file() {
            return Ok(fallback);
        }
        return Err(format!("fdbased binary not found at '{}'", fdbased_bin.display()).into());
    }
    Ok(fdbased_bin)
}

async fn http_json<Req: Serialize, Resp: DeserializeOwned>(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: &str,
    token: Option<&str>,
    body: Option<&Req>,
    expected: reqwest::StatusCode,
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

fn three_step_hitl_steps() -> Vec<WorkflowStepSpec> {
    vec![
        WorkflowStepSpec {
            step_key: "step_1".to_string(),
            name: "Calculate Total".to_string(),
            kind: WorkflowStepKind::Compute,
            depends_on: vec![],
            requires_approval: false,
            config_json: json!({
                "operation": "multiply",
                "lhs": "{{input.amount}}",
                "rhs": 4
            }),
        },
        WorkflowStepSpec {
            step_key: "step_2".to_string(),
            name: "Approve Ledger Write".to_string(),
            kind: WorkflowStepKind::WriteAction,
            depends_on: vec!["step_1".to_string()],
            requires_approval: true,
            config_json: json!({
                "action": "ledger.post",
                "title": "Approve ledger write for {{steps.step_1.result}}",
                "summary": "Write computed total {{steps.step_1.result}} to ledger",
                "payload": {
                    "calculated_total": "{{steps.step_1.result}}"
                }
            }),
        },
        WorkflowStepSpec {
            step_key: "step_3".to_string(),
            name: "Synthesize Final Receipt".to_string(),
            kind: WorkflowStepKind::Compute,
            depends_on: vec!["step_2".to_string()],
            requires_approval: false,
            config_json: json!({
                "operation": "template",
                "template": "total={{steps.step_1.result}};approved={{steps.step_2.approved}};executed={{steps.step_2.executed}}"
            }),
        },
    ]
}

fn find_step<'a>(
    detail: &'a WorkflowRunDetail,
    key: &str,
) -> Result<&'a fdbase_proto::dto::workflows::WorkflowStepRunSummary, Box<dyn std::error::Error>> {
    detail
        .steps
        .iter()
        .find(|s| s.step_key == key)
        .ok_or_else(|| format!("step '{key}' not found in workflow run detail").into())
}

#[tokio::test]
async fn e2e_v0_6_workflow_real_process_hard_restart_hitl_resume()
-> Result<(), Box<dyn std::error::Error>> {
    let Some(base_database_url) = resolve_test_database_url() else {
        return Ok(());
    };

    let workspace_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let migrations_dir = workspace_root.join("migrations");
    let fdbased_bin = ensure_fdbased_binary(&workspace_root)?;

    let run_id_suffix = Uuid::new_v4().simple().to_string();
    let temp_db_name = format!("fdbase_wf_restart_{run_id_suffix}");

    let admin_url = replace_database_in_url(&base_database_url, "postgres")?;
    let temp_db_url = replace_database_in_url(&base_database_url, &temp_db_name)?;

    let admin_pool = DbPool::connect(&admin_url, 2).await?;
    let mut db_guard = IsolatedPgDatabasesGuard::new(admin_url);
    db_guard.create_database(&admin_pool, &temp_db_name).await?;

    let work = TempDirGuard::new("restart")?;
    let data_dir = work.path().join("data");
    let web_dist_dir = work.path().join("web-dist");
    fs::create_dir_all(&data_dir)?;
    fs::create_dir_all(&web_dist_dir)?;
    fs::write(
        web_dist_dir.join("index.html"),
        "<!doctype html><html><body><h1>FDBase Workflow Restart Test</h1></body></html>",
    )?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()?;

    // 1. Spawn Process #1 (`fdbased serve`) on ephemeral port #1
    let port_1 = allocate_free_local_port()?;
    let bind_addr_1 = format!("127.0.0.1:{port_1}");
    let base_url_1 = format!("http://{bind_addr_1}");

    let mut daemon_1 = DaemonGuard::spawn(
        &fdbased_bin,
        &temp_db_url,
        &bind_addr_1,
        &data_dir,
        &web_dist_dir,
        &migrations_dir,
        work.path().join("fdbased-1.stderr.log"),
    )?;
    daemon_1.wait_healthy(&client, &base_url_1).await?;

    // 2. Bootstrap Admin + Default Space
    let admin_email = format!("wf-admin-{run_id_suffix}@fdbase.local");
    let admin_password = "WorkflowRestartPass!2026";
    let setup_resp: SetupInitResponse = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{base_url_1}/api/v1/setup/init"),
        None,
        Some(&SetupInitRequest {
            site_name: "FDBase Workflow Restart".to_string(),
            admin_email: admin_email.clone(),
            admin_display_name: "Workflow Admin".to_string(),
            admin_password: admin_password.to_string(),
            default_space_name: "Workflow Space".to_string(),
        }),
        reqwest::StatusCode::CREATED,
    )
    .await?;
    let token_1 = setup_resp.token;
    let space_id = setup_resp.default_space.id;

    // 3. Create 3-step DAG workflow (step_1 Compute -> step_2 WriteAction HITL -> step_3 Compute)
    let created_wf: WorkflowDefinitionSummary = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{base_url_1}/api/v1/workflows"),
        Some(&token_1),
        Some(&CreateWorkflowRequest {
            space_id,
            name: "Crash-Resumable Payout DAG".to_string(),
            description: Some("3-step HITL DAG surviving SIGKILL restart".to_string()),
            trigger_kind: Some(WorkflowTriggerKind::Manual),
            trigger_config_json: None,
            steps: three_step_hitl_steps(),
            enabled: Some(true),
            webhook_secret: None,
        }),
        reqwest::StatusCode::CREATED,
    )
    .await?;

    // 4. Trigger workflow and assert HITL suspension at step_2
    let triggered: WorkflowRunDetail = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{base_url_1}/api/v1/workflows/{}/trigger", created_wf.id),
        Some(&token_1),
        Some(&TriggerWorkflowRequest {
            input_json: Some(json!({ "amount": 15 })),
        }),
        reqwest::StatusCode::OK,
    )
    .await?;

    let run_id = triggered.run.id;
    assert_eq!(triggered.run.status, WorkflowRunStatus::WaitingApproval);
    let approval_id = triggered
        .run
        .waiting_approval_id
        .ok_or("expected run.waiting_approval_id to be Some")?;

    let step_1_before = find_step(&triggered, "step_1")?;
    assert_eq!(step_1_before.status, WorkflowStepStatus::Succeeded);
    assert_eq!(step_1_before.attempt_count, 1);
    assert_eq!(step_1_before.output_json["result"], json!(60));
    let original_step_1_finished_at = step_1_before
        .finished_at
        .ok_or("expected step_1.finished_at to be Some")?;
    let original_step_1_output = step_1_before.output_json.clone();

    let step_2_before = find_step(&triggered, "step_2")?;
    assert_eq!(step_2_before.status, WorkflowStepStatus::WaitingApproval);
    assert_eq!(step_2_before.attempt_count, 1);
    assert_eq!(step_2_before.approval_id, Some(approval_id));

    let step_3_before = find_step(&triggered, "step_3")?;
    assert_eq!(step_3_before.status, WorkflowStepStatus::Pending);
    assert_eq!(step_3_before.attempt_count, 0);

    // 5. HARD CRASH: SIGKILL Process #1 and confirm old port is dead
    daemon_1.hard_kill().await?;
    let old_port_probe = client.get(format!("{base_url_1}/healthz")).send().await;
    assert!(
        old_port_probe.is_err(),
        "expected killed fdbased port {port_1} to refuse connections"
    );

    // 6. Boot BRAND-NEW Process #2 (`fdbased serve`) on a new ephemeral port pointing to the
    //    EXACT SAME PG17 database & data_dir
    let port_2 = allocate_free_local_port()?;
    let bind_addr_2 = format!("127.0.0.1:{port_2}");
    let base_url_2 = format!("http://{bind_addr_2}");

    let mut daemon_2 = DaemonGuard::spawn(
        &fdbased_bin,
        &temp_db_url,
        &bind_addr_2,
        &data_dir,
        &web_dist_dir,
        &migrations_dir,
        work.path().join("fdbased-2.stderr.log"),
    )?;
    daemon_2.wait_healthy(&client, &base_url_2).await?;

    // 7. Login on the restarted process
    let login_resp: AuthResponse = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{base_url_2}/api/v1/auth/login"),
        None,
        Some(&LoginRequest {
            email: admin_email,
            password: admin_password.to_string(),
        }),
        reqwest::StatusCode::OK,
    )
    .await?;
    let token_2 = login_resp.token;

    // 8. Inspect persisted checkpoint BEFORE approving
    let checkpoint_after_reboot: WorkflowRunDetail = http_json::<(), _>(
        &client,
        reqwest::Method::GET,
        &format!("{base_url_2}/api/v1/workflows/runs/{run_id}"),
        Some(&token_2),
        None,
        reqwest::StatusCode::OK,
    )
    .await?;
    assert_eq!(
        checkpoint_after_reboot.run.status,
        WorkflowRunStatus::WaitingApproval
    );
    assert_eq!(
        checkpoint_after_reboot.run.waiting_approval_id,
        Some(approval_id)
    );
    let step_1_reboot = find_step(&checkpoint_after_reboot, "step_1")?;
    assert_eq!(step_1_reboot.status, WorkflowStepStatus::Succeeded);
    assert_eq!(step_1_reboot.attempt_count, 1);
    assert_eq!(step_1_reboot.finished_at, Some(original_step_1_finished_at));
    assert_eq!(step_1_reboot.output_json, original_step_1_output);

    let step_2_reboot = find_step(&checkpoint_after_reboot, "step_2")?;
    assert_eq!(step_2_reboot.status, WorkflowStepStatus::WaitingApproval);
    assert_eq!(step_2_reboot.attempt_count, 1);
    assert_eq!(step_2_reboot.approval_id, Some(approval_id));

    let step_3_reboot = find_step(&checkpoint_after_reboot, "step_3")?;
    assert_eq!(step_3_reboot.status, WorkflowStepStatus::Pending);
    assert_eq!(step_3_reboot.attempt_count, 0);

    // 9. Approve HITL gate on the restarted process
    let approved: ApprovalSummary = http_json(
        &client,
        reqwest::Method::POST,
        &format!("{base_url_2}/api/v1/approvals/{approval_id}/decide"),
        Some(&token_2),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("approved after hard restart".to_string()),
        }),
        reqwest::StatusCode::OK,
    )
    .await?;
    assert_eq!(approved.status, ApprovalStatus::Approved);

    // 10. Verify final run state proves Step 1 was NOT re-executed
    let final_detail: WorkflowRunDetail = http_json::<(), _>(
        &client,
        reqwest::Method::GET,
        &format!("{base_url_2}/api/v1/workflows/runs/{run_id}"),
        Some(&token_2),
        None,
        reqwest::StatusCode::OK,
    )
    .await?;
    assert_eq!(final_detail.run.status, WorkflowRunStatus::Succeeded);
    assert!(final_detail.run.finished_at.is_some());

    let step_1_final = find_step(&final_detail, "step_1")?;
    assert_eq!(step_1_final.status, WorkflowStepStatus::Succeeded);
    assert_eq!(step_1_final.attempt_count, 1);
    assert_eq!(step_1_final.finished_at, Some(original_step_1_finished_at));
    assert_eq!(step_1_final.output_json, original_step_1_output);

    let step_2_final = find_step(&final_detail, "step_2")?;
    assert_eq!(step_2_final.status, WorkflowStepStatus::Succeeded);
    assert_eq!(step_2_final.attempt_count, 1);
    assert_eq!(step_2_final.output_json["approved"], json!(true));
    assert_eq!(step_2_final.output_json["executed"], json!(true));

    let step_3_final = find_step(&final_detail, "step_3")?;
    assert_eq!(step_3_final.status, WorkflowStepStatus::Succeeded);
    assert_eq!(step_3_final.attempt_count, 1);
    assert_eq!(
        step_3_final.output_json["result"],
        json!("total=60;approved=true;executed=true")
    );

    // 11. Teardown: kill Process #2, drop temp DB, temp dir cleaned on drop
    daemon_2.hard_kill().await?;
    db_guard.drop_all_now(&admin_pool).await;
    drop(work);

    Ok(())
}

#[tokio::test]
async fn e2e_v0_6_workflow_hitl_rejection_and_dag_validation()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "wf-reject").await?;

    // 1. Cyclic DAG (`a -> b -> a`) must be rejected with 400 Bad Request
    let (cycle_status, cycle_body) = send_status(
        &app,
        Method::POST,
        "/api/v1/workflows",
        Some(&tenant.token),
        Some(&CreateWorkflowRequest {
            space_id: tenant.space_id,
            name: "Cyclic Workflow".to_string(),
            description: None,
            trigger_kind: Some(WorkflowTriggerKind::Manual),
            trigger_config_json: None,
            steps: vec![
                WorkflowStepSpec {
                    step_key: "a".to_string(),
                    name: "Step A".to_string(),
                    kind: WorkflowStepKind::Compute,
                    depends_on: vec!["b".to_string()],
                    requires_approval: false,
                    config_json: json!({ "operation": "echo", "value": 1 }),
                },
                WorkflowStepSpec {
                    step_key: "b".to_string(),
                    name: "Step B".to_string(),
                    kind: WorkflowStepKind::Compute,
                    depends_on: vec!["a".to_string()],
                    requires_approval: false,
                    config_json: json!({ "operation": "echo", "value": 2 }),
                },
            ],
            enabled: Some(true),
            webhook_secret: None,
        }),
    )
    .await?;
    assert_eq!(
        cycle_status,
        StatusCode::BAD_REQUEST,
        "expected 400 for cyclic DAG, body={}",
        String::from_utf8_lossy(&cycle_body)
    );

    // 2. Create and trigger 3-step HITL workflow, then reject the approval
    let wf: WorkflowDefinitionSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/workflows",
        Some(&tenant.token),
        Some(&CreateWorkflowRequest {
            space_id: tenant.space_id,
            name: "HITL Rejection DAG".to_string(),
            description: None,
            trigger_kind: Some(WorkflowTriggerKind::Manual),
            trigger_config_json: None,
            steps: three_step_hitl_steps(),
            enabled: Some(true),
            webhook_secret: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let triggered: WorkflowRunDetail = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/workflows/{}/trigger", wf.id),
        Some(&tenant.token),
        Some(&TriggerWorkflowRequest {
            input_json: Some(json!({ "amount": 10 })),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(triggered.run.status, WorkflowRunStatus::WaitingApproval);
    let approval_id = triggered
        .run
        .waiting_approval_id
        .ok_or("expected waiting_approval_id")?;

    let rejected: ApprovalSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{approval_id}/decide"),
        Some(&tenant.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Reject,
            note: Some("rejected by compliance review".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(rejected.status, ApprovalStatus::Rejected);

    let after_reject: WorkflowRunDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/workflows/runs/{}", triggered.run.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(after_reject.run.status, WorkflowRunStatus::Cancelled);

    let step_1 = find_step(&after_reject, "step_1")?;
    assert_eq!(step_1.status, WorkflowStepStatus::Succeeded);
    assert_eq!(step_1.attempt_count, 1);

    let step_2 = find_step(&after_reject, "step_2")?;
    assert_eq!(step_2.status, WorkflowStepStatus::Failed);

    let step_3 = find_step(&after_reject, "step_3")?;
    assert_eq!(step_3.status, WorkflowStepStatus::Skipped);

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn e2e_v0_6_workflow_webhook_vault_secret_and_rbac() -> Result<(), Box<dyn std::error::Error>>
{
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "wf-rbac").await?;

    let raw_secret = "whsec_super_secret_42";

    // 1. Create webhook workflow with Vault-encrypted webhook_secret
    let (create_status, create_bytes) = send_status(
        &app,
        Method::POST,
        "/api/v1/workflows",
        Some(&tenant.token),
        Some(&CreateWorkflowRequest {
            space_id: tenant.space_id,
            name: "Webhook Echo Workflow".to_string(),
            description: Some("Vault secret & RBAC test".to_string()),
            trigger_kind: Some(WorkflowTriggerKind::Webhook),
            trigger_config_json: None,
            steps: vec![WorkflowStepSpec {
                step_key: "step_1".to_string(),
                name: "Multiply Payload".to_string(),
                kind: WorkflowStepKind::Compute,
                depends_on: vec![],
                requires_approval: false,
                config_json: json!({
                    "operation": "multiply",
                    "lhs": "{{input.amount}}",
                    "rhs": 2
                }),
            }],
            enabled: Some(true),
            webhook_secret: Some(raw_secret.to_string()),
        }),
    )
    .await?;
    assert_eq!(create_status, StatusCode::CREATED);
    let create_json_text = String::from_utf8_lossy(&create_bytes);
    assert!(
        !create_json_text.contains(raw_secret),
        "webhook secret leaked into create response JSON"
    );
    let wf: WorkflowDefinitionSummary = serde_json::from_slice(&create_bytes)?;
    assert!(wf.has_webhook_secret);

    // Verify PG17 `workflow_definitions` stores ZERO plaintext secret
    let row_json_text: String = sqlx::query_scalar(
        "SELECT row_to_json(w)::text FROM workflow_definitions w WHERE w.id = $1",
    )
    .bind(wf.id.as_uuid())
    .fetch_one(db.pool())
    .await?;
    assert!(
        !row_json_text.contains(raw_secret),
        "SECURITY VIOLATION: plaintext webhook secret found in workflow_definitions row"
    );

    // 2. Wrong `X-Webhook-Secret` header -> rejected (401 or 403)
    let wrong_req = Request::builder()
        .method(Method::POST)
        .uri(format!("/api/v1/workflows/{}/webhook", wf.id))
        .header(header::AUTHORIZATION, format!("Bearer {}", tenant.token))
        .header(header::CONTENT_TYPE, "application/json")
        .header("X-Webhook-Secret", "whsec_wrong_secret")
        .body(Body::from(serde_json::to_vec(&json!({ "amount": 21 }))?))?;
    let (wrong_status, _, _) = send_raw(&app, wrong_req).await?;
    assert!(
        matches!(
            wrong_status,
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
        ),
        "expected 401/403 for wrong webhook secret, got {wrong_status}"
    );

    // 3. Valid `X-Webhook-Secret` header -> 200 OK triggers workflow run
    let valid_req = Request::builder()
        .method(Method::POST)
        .uri(format!("/api/v1/workflows/{}/webhook", wf.id))
        .header(header::AUTHORIZATION, format!("Bearer {}", tenant.token))
        .header(header::CONTENT_TYPE, "application/json")
        .header("X-Webhook-Secret", raw_secret)
        .body(Body::from(serde_json::to_vec(&json!({ "amount": 21 }))?))?;
    let (valid_status, _, valid_bytes) = send_raw(&app, valid_req).await?;
    assert_eq!(
        valid_status,
        StatusCode::OK,
        "expected 200 OK for valid webhook secret, body={}",
        String::from_utf8_lossy(&valid_bytes)
    );
    let webhook_run: WorkflowRunDetail = serde_json::from_slice(&valid_bytes)?;
    assert_eq!(webhook_run.run.trigger_kind, WorkflowTriggerKind::Webhook);
    assert_eq!(webhook_run.run.status, WorkflowRunStatus::Succeeded);
    assert_eq!(
        find_step(&webhook_run, "step_1")?.output_json["result"],
        json!(42)
    );

    // 4. Seed a Space Viewer user and verify read-only RBAC
    let unique = Uuid::new_v4().simple().to_string();
    let viewer_id = UserId::new();
    let viewer_email = format!("wf-viewer-{unique}@fdbase.local");
    let viewer_password = "ViewerPassphrase!2026";
    let viewer_hash = AuthService::hash_password(viewer_password)?;
    sqlx::query(
        "INSERT INTO users (id, org_id, email, display_name, password_hash, role, status) VALUES ($1, $2, $3, $4, $5, 'member', 'active')",
    )
    .bind(viewer_id.as_uuid())
    .bind(tenant.org_id.as_uuid())
    .bind(&viewer_email)
    .bind("Workflow Viewer")
    .bind(&viewer_hash)
    .execute(db.pool())
    .await?;
    sqlx::query("INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'viewer')")
        .bind(tenant.space_id.as_uuid())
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

    // Viewer gets 200 on list/get workflows & runs
    let listed_wfs: Vec<WorkflowDefinitionSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/workflows?space_id={}", tenant.space_id),
        Some(&viewer_token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(listed_wfs.iter().any(|w| w.id == wf.id));

    let fetched_wf: WorkflowDefinitionSummary = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/workflows/{}", wf.id),
        Some(&viewer_token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(fetched_wf.id, wf.id);

    let listed_runs: Vec<WorkflowRunSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/workflows/runs?space_id={}", tenant.space_id),
        Some(&viewer_token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(listed_runs.iter().any(|r| r.id == webhook_run.run.id));

    let fetched_run: WorkflowRunDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/workflows/runs/{}", webhook_run.run.id),
        Some(&viewer_token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(fetched_run.run.id, webhook_run.run.id);

    // Viewer gets 403 Forbidden on create/update/delete/trigger/resume
    let (st_create, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/workflows",
        Some(&viewer_token),
        Some(&CreateWorkflowRequest {
            space_id: tenant.space_id,
            name: "Unauthorized Create".to_string(),
            description: None,
            trigger_kind: None,
            trigger_config_json: None,
            steps: three_step_hitl_steps(),
            enabled: Some(true),
            webhook_secret: None,
        }),
    )
    .await?;
    assert_eq!(st_create, StatusCode::FORBIDDEN);

    let (st_update, _) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/workflows/{}", wf.id),
        Some(&viewer_token),
        Some(&UpdateWorkflowRequest {
            name: Some("Unauthorized Rename".to_string()),
            description: None,
            trigger_kind: None,
            trigger_config_json: None,
            steps: None,
            enabled: None,
            webhook_secret: None,
        }),
    )
    .await?;
    assert_eq!(st_update, StatusCode::FORBIDDEN);

    let (st_delete, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/workflows/{}", wf.id),
        Some(&viewer_token),
        None,
    )
    .await?;
    assert_eq!(st_delete, StatusCode::FORBIDDEN);

    let (st_trigger, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/workflows/{}/trigger", wf.id),
        Some(&viewer_token),
        Some(&TriggerWorkflowRequest { input_json: None }),
    )
    .await?;
    assert_eq!(st_trigger, StatusCode::FORBIDDEN);

    let (st_resume, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/workflows/runs/{}/resume", webhook_run.run.id),
        Some(&viewer_token),
        Some(&ResumeWorkflowRequest {
            step_run_id: None,
            approved: Some(true),
            note: None,
        }),
    )
    .await?;
    assert_eq!(st_resume, StatusCode::FORBIDDEN);

    // 5. Space B non-member gets 403 Forbidden
    let space_b: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&tenant.token),
        Some(&CreateSpaceRequest {
            slug: Some(format!("space-b-{unique}")),
            name: "Space B Restricted".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let (st_non_member_list, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/workflows?space_id={}", space_b.id),
        Some(&viewer_token),
        None,
    )
    .await?;
    assert_eq!(st_non_member_list, StatusCode::FORBIDDEN);

    let (st_non_member_create, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/workflows",
        Some(&viewer_token),
        Some(&CreateWorkflowRequest {
            space_id: space_b.id,
            name: "Cross Space Attempt".to_string(),
            description: None,
            trigger_kind: None,
            trigger_config_json: None,
            steps: three_step_hitl_steps(),
            enabled: Some(true),
            webhook_secret: None,
        }),
    )
    .await?;
    assert_eq!(st_non_member_create, StatusCode::FORBIDDEN);

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn e2e_v0_6_workflow_plugin_toggle_lossless_and_space_delete()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "wf-plugin").await?;

    // Create a non-default space so we can exercise `DELETE /api/v1/spaces/{id}` at the end.
    let unique = Uuid::new_v4().simple().to_string();
    let space: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&tenant.token),
        Some(&CreateSpaceRequest {
            slug: Some(format!("wf-ephemeral-{unique}")),
            name: "Workflow Plugin Space".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let space_id = space.id;

    // Seed a workflow definition + run + 3 step checkpoints
    let wf: WorkflowDefinitionSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/workflows",
        Some(&tenant.token),
        Some(&CreateWorkflowRequest {
            space_id,
            name: "Toggle Resilient DAG".to_string(),
            description: None,
            trigger_kind: Some(WorkflowTriggerKind::Manual),
            trigger_config_json: None,
            steps: three_step_hitl_steps(),
            enabled: Some(true),
            webhook_secret: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let triggered: WorkflowRunDetail = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/workflows/{}/trigger", wf.id),
        Some(&tenant.token),
        Some(&TriggerWorkflowRequest {
            input_json: Some(json!({ "amount": 7 })),
        }),
        StatusCode::OK,
    )
    .await?;
    let run_id = triggered.run.id;
    assert_eq!(triggered.steps.len(), 3);

    // Baseline: `workflow_trigger` tool is visible in `/api/v1/tools`
    let tools_before: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        tools_before.iter().any(|t| t.name == "workflow_trigger"),
        "expected workflow_trigger in GET /api/v1/tools before disabling plugin"
    );

    // 1. Toggle `core.workflows` OFF for this space
    let disabled_plugin: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&tenant.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_WORKFLOWS.to_string(),
            space_id: Some(space_id),
            enabled: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(!disabled_plugin.enabled);

    // Workflow routes return 404 with `plugin_disabled` error code
    for uri in [
        format!("/api/v1/workflows?space_id={space_id}"),
        format!("/api/v1/workflows/{}", wf.id),
        format!("/api/v1/workflows/runs?space_id={space_id}"),
        format!("/api/v1/workflows/runs/{run_id}"),
    ] {
        let (status, bytes) =
            send_status::<()>(&app, Method::GET, &uri, Some(&tenant.token), None).await?;
        assert_eq!(
            status,
            StatusCode::NOT_FOUND,
            "expected 404 for {uri} when core.workflows is disabled"
        );
        let err_body: ErrorBody = serde_json::from_slice(&bytes)?;
        assert_eq!(
            err_body.code, "not_found",
            "expected error code 'not_found' for {uri}, got '{}'",
            err_body.code
        );
        assert!(
            err_body.message.contains("plugin_disabled"),
            "expected error message to contain 'plugin_disabled' for {uri}, got '{}'",
            err_body.message
        );
    }

    // `workflow_trigger` disappears from `GET /api/v1/tools`
    let tools_disabled: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        !tools_disabled.iter().any(|t| t.name == "workflow_trigger"),
        "workflow_trigger must disappear from GET /api/v1/tools when core.workflows is disabled"
    );

    // 2. Re-enable `core.workflows` and verify 100% lossless restoration
    let enabled_plugin: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&tenant.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_WORKFLOWS.to_string(),
            space_id: Some(space_id),
            enabled: Some(true),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(enabled_plugin.enabled);

    let restored_wfs: Vec<WorkflowDefinitionSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/workflows?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(restored_wfs.iter().any(|w| w.id == wf.id));

    let restored_runs: Vec<WorkflowRunSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/workflows/runs?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(restored_runs.iter().any(|r| r.id == run_id));

    let restored_detail: WorkflowRunDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/workflows/runs/{run_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        restored_detail.run.status,
        WorkflowRunStatus::WaitingApproval
    );
    assert_eq!(restored_detail.steps.len(), 3);
    assert_eq!(
        find_step(&restored_detail, "step_1")?.output_json["result"],
        json!(28)
    );

    let tools_restored: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        tools_restored.iter().any(|t| t.name == "workflow_trigger"),
        "workflow_trigger must be restored in GET /api/v1/tools after re-enabling core.workflows"
    );

    // 3. Delete Space and assert 0 rows in `workflow_definitions`, `workflow_runs`, `workflow_step_runs`
    let (del_status, del_bytes) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/spaces/{space_id}"),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_eq!(
        del_status,
        StatusCode::NO_CONTENT,
        "expected 204 deleting space, body={}",
        String::from_utf8_lossy(&del_bytes)
    );

    let def_count: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM workflow_definitions WHERE space_id = $1")
            .bind(space_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    let run_count: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM workflow_runs WHERE space_id = $1")
            .bind(space_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    let step_count: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM workflow_step_runs WHERE run_id = $1")
            .bind(run_id.as_uuid())
            .fetch_one(db.pool())
            .await?;

    assert_eq!(
        def_count, 0,
        "expected 0 workflow_definitions after space delete"
    );
    assert_eq!(run_count, 0, "expected 0 workflow_runs after space delete");
    assert_eq!(
        step_count, 0,
        "expected 0 workflow_step_runs after space delete"
    );

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}
