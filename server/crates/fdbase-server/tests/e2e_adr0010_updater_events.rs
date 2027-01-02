//! ADR-0010 E2E verification suite (`e2e_adr0010_updater_events`):
//! 1. `GET /api/v1/updater/check` emits `updater.available` and `updater.failed` onto `EventBus`.
//! 2. `POST /api/v1/updater/apply` emits `updater.downloading` -> `updater.verified` ->
//!    `updater.completed` / `updater.rolled_back` / `updater.failed` onto `EventBus` with strict
//!    credential & host-path sanitization.
//! 3. `core.workflows` `WorkflowTriggerKind::Event` subscribed to `"updater.available"` is
//!    triggered automatically when `updater.available` is emitted on `EventBus`, while non-admin
//!    principals and tampered signatures remain strictly blocked on `/api/v1/updater/apply`.

mod common;

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use axum::Router;
use axum::http::{Method, StatusCode};
use chrono::Utc;
use common::{
    PG_TEST_LOCK, cleanup_tenant, default_module_registry, seed_isolated_org_and_login, send_json,
    send_status,
};
use fdbase_core::CoreServices;
use fdbase_mod_bots::BotsService;
use fdbase_mod_calendar::CalendarService;
use fdbase_mod_chat::ChatService;
use fdbase_mod_kb::KbService;
use fdbase_mod_meetings::MeetingsService;
use fdbase_mod_tables::TablesService;
use fdbase_mod_workflows::WorkflowService;
use fdbase_platform::PlatformConfig;
use fdbase_platform::blob::BlobStore;
use fdbase_platform::db::DbPool;
use fdbase_platform::vault::{MASTER_KEY_LEN, MasterVault};
use fdbase_proto::dto::auth::{AuthResponse, CreateMemberRequest, LoginRequest, UserSummary};
use fdbase_proto::dto::events::{
    EVENT_UPDATER_AVAILABLE, EVENT_UPDATER_COMPLETED, EVENT_UPDATER_DOWNLOADING,
    EVENT_UPDATER_FAILED, EVENT_UPDATER_ROLLED_BACK, EVENT_UPDATER_VERIFIED, SequencedEvent,
    SystemEvent, UPDATER_TARGET_SERVER,
};
use fdbase_proto::dto::updater::UpdateCheckResponse;
use fdbase_proto::dto::workflows::{
    CreateWorkflowRequest, WorkflowDefinitionSummary, WorkflowRunSummary, WorkflowStepSpec,
};
use fdbase_proto::{Role, WorkflowRunStatus, WorkflowStepKind, WorkflowTriggerKind};
use fdbase_server::routes::updater::{ApplyUpdateRequest, ApplyUpdateResponse};
use fdbase_server::{AppState, build_router, spawn_system_event_workflow_dispatcher};
use fdbase_updater::{
    ReleaseArtifact, SignedReleaseManifest, UpdatePhase, UpdaterService, current_host_platform,
    generate_keypair, sha256_hex, sign_bytes,
};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Result<Self, std::io::Error> {
        let dir = std::env::temp_dir().join(format!("fdbase-adr10-{prefix}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

async fn spawn_mock_release_server(
    routes: HashMap<String, (u16, Vec<u8>)>,
    corrupt_manifest_sig: Arc<AtomicBool>,
) -> Result<(String, tokio::task::JoinHandle<()>), Box<dyn std::error::Error>> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let routes = Arc::new(routes);
    let handle = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let routes_clone = Arc::clone(&routes);
            let corrupt_clone = Arc::clone(&corrupt_manifest_sig);
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let Ok(n) = stream.read(&mut buf).await else {
                    return;
                };
                let req = String::from_utf8_lossy(&buf[..n]);
                let raw_path = req
                    .lines()
                    .next()
                    .and_then(|line| line.split_whitespace().nth(1))
                    .unwrap_or("/");
                let path_only = raw_path.split('?').next().unwrap_or(raw_path);
                let (status, body) =
                    if path_only == "/manifest.json.sig" && corrupt_clone.load(Ordering::SeqCst) {
                        (200, b"tampered-sig".to_vec())
                    } else {
                        routes_clone
                            .get(path_only)
                            .cloned()
                            .unwrap_or_else(|| (404, b"not found".to_vec()))
                    };
                let reason = match status {
                    200 => "OK",
                    404 => "Not Found",
                    500 => "Internal Server Error",
                    _ => "Error",
                };
                let header = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(header.as_bytes()).await;
                let _ = stream.write_all(&body).await;
            });
        }
    });
    Ok((format!("http://{addr}"), handle))
}

async fn build_pg_app_with_updater(
    pub_key_b64: &str,
    manifest_url: &str,
) -> Result<Option<(AppState, Router, DbPool, TempDirGuard)>, Box<dyn std::error::Error>> {
    let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
        return Ok(None);
    };
    let db = DbPool::connect(&database_url, 16).await?;
    let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
    let _ = db.run_migrations(&migrations_dir, "1.0.0").await?;

    let tmp = TempDirGuard::new("app")?;
    let vault = MasterVault::from_bytes([0x4a; MASTER_KEY_LEN]);
    let blobs = BlobStore::new_local(&tmp.0)?;
    let core = Arc::new(CoreServices::new(db.clone(), vault)?);
    let chat = Arc::new(ChatService::new(db.clone()));
    let kb = Arc::new(KbService::new(db.clone(), blobs.clone()));
    let tables = Arc::new(TablesService::new(db.clone()));
    let calendar = Arc::new(CalendarService::new(db.clone()));
    let meetings = Arc::new(MeetingsService::new(db.clone(), blobs.clone()));
    let workflows = Arc::new(WorkflowService::new(db.clone(), core.secrets.clone()));
    let bots = Arc::new(BotsService::new(db.clone()));
    let updater = Arc::new(
        UpdaterService::new("1.0.0")?
            .with_db(db.clone())
            .with_manifest_url(manifest_url)
            .with_public_key_b64(pub_key_b64)
            .with_require_manifest_sig(true)
            .with_allow_private_manifest_url(true)
            .with_deployment_mode("binary"),
    );
    let registry = default_module_registry()?;
    let config = PlatformConfig::from_lookup(|_| None)?;
    let state = AppState::new(
        config,
        core,
        chat,
        kb,
        tables,
        calendar,
        meetings,
        workflows,
        bots,
        updater,
        Arc::new(registry),
        blobs,
        CancellationToken::new(),
    );
    let router = build_router(state.clone());
    Ok(Some((state, router, db, tmp)))
}

fn drain_updater_events(rx: &mut broadcast::Receiver<SequencedEvent>) -> Vec<SystemEvent> {
    let mut out = Vec::new();
    while let Ok(seq) = rx.try_recv() {
        if seq.event.is_updater_event() {
            out.push(seq.event);
        }
    }
    out
}

#[tokio::test]
async fn updater_routes_emit_sanitized_events_and_trigger_event_workflows_e2e()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let (sec, pub_b64) = generate_keypair();
    let bin_dir = TempDirGuard::new("bin")?;
    let target_bin = bin_dir.0.join("fdbased");
    fs::write(&target_bin, b"server-v1.0.0")?;

    let (os, arch) = current_host_platform();
    let artifact_bytes = b"server-v9.9.0-signed-binary".to_vec();
    let artifact_sha = sha256_hex(&artifact_bytes);
    let artifact_sig = sign_bytes(&sec, &artifact_bytes)?;
    let manifest = SignedReleaseManifest {
        version: "9.9.0".to_string(),
        channel: "stable".to_string(),
        published_at: Utc::now(),
        notes_md: "Security update: avoid leaking /Users/ops/secret.pem or Bearer tok123456".into(),
        min_compatible_version: "1.0.0".to_string(),
        artifacts: vec![ReleaseArtifact {
            os: os.to_string(),
            arch: arch.to_string(),
            url: "/releases/v9.9.0/fdbased".to_string(),
            sha256: artifact_sha.clone(),
            signature_b64: artifact_sig.clone(),
            size_bytes: artifact_bytes.len() as u64,
        }],
        key_id: Some("default".to_string()),
        seq: 42,
        expires_at: None,
    };
    let manifest_raw = serde_json::to_vec(&manifest)?;
    let manifest_sig = sign_bytes(&sec, &manifest_raw)?;

    let mut routes = HashMap::new();
    routes.insert("/manifest.json".to_string(), (200, manifest_raw));
    routes.insert(
        "/manifest.json.sig".to_string(),
        (200, manifest_sig.into_bytes()),
    );
    routes.insert(
        "/releases/v9.9.0/fdbased".to_string(),
        (200, artifact_bytes.clone()),
    );
    let corrupt_manifest_sig = Arc::new(AtomicBool::new(false));
    let (mock_base, mock_handle) =
        spawn_mock_release_server(routes, Arc::clone(&corrupt_manifest_sig)).await?;

    let Some((state, app, db, tmp_app)) =
        build_pg_app_with_updater(&pub_b64, &format!("{mock_base}/manifest.json")).await?
    else {
        mock_handle.abort();
        eprintln!("skipping e2e_adr0010_updater_events: DATABASE_URL unset");
        return Ok(());
    };

    let services = Arc::clone(state.require_services()?);
    let tenant = seed_isolated_org_and_login(&app, &db, "adr10").await?;

    // 1. Create an event-triggered workflow subscribed to `updater.available` and start the
    //    EventBus workflow dispatcher.
    let wf: WorkflowDefinitionSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/workflows",
        Some(&tenant.token),
        Some(&CreateWorkflowRequest {
            space_id: tenant.space_id,
            name: "Updater Available Notifier".to_string(),
            description: Some("Triggered automatically on updater.available".to_string()),
            trigger_kind: Some(WorkflowTriggerKind::Event),
            trigger_config_json: Some(json!({ "event_type": EVENT_UPDATER_AVAILABLE })),
            steps: vec![WorkflowStepSpec {
                step_key: "notify_ops".to_string(),
                name: "Notify Ops".to_string(),
                kind: WorkflowStepKind::Notify,
                depends_on: Vec::new(),
                requires_approval: false,
                config_json: json!({
                    "title": "New server update available",
                    "message": "Review release notes before approving maintenance window"
                }),
                when: None,
                timeout_secs: None,
                max_retries: Some(0),
                continue_on_error: false,
            }],
            enabled: Some(true),
            webhook_secret: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let dispatcher_shutdown = CancellationToken::new();
    let dispatcher_handle =
        spawn_system_event_workflow_dispatcher(Arc::clone(&services), dispatcher_shutdown.clone());
    let mut bus_rx = services.core.events.subscribe();

    // 2. Call `GET /api/v1/updater/check` -> must emit `updater.available` AND trigger the workflow!
    let check_resp: UpdateCheckResponse = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/updater/check",
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(check_resp.update_available);
    assert_eq!(check_resp.latest_version.as_deref(), Some("9.9.0"));

    let emitted = drain_updater_events(&mut bus_rx);
    assert_eq!(emitted.len(), 1);
    let avail_json = serde_json::to_value(&emitted[0])?;
    assert_eq!(avail_json["type"], EVENT_UPDATER_AVAILABLE);
    assert_eq!(avail_json["target"], UPDATER_TARGET_SERVER);
    assert_eq!(avail_json["latest_version"], "9.9.0");
    let summary_str = avail_json["notes_summary"].as_str().unwrap_or_default();
    assert!(!summary_str.contains("/Users/ops"));
    assert!(!summary_str.contains("tok123456"));

    // Poll workflow runs until the EventBus-triggered run finishes.
    let mut triggered_runs: Vec<WorkflowRunSummary> = Vec::new();
    for _ in 0..40 {
        let runs: Vec<WorkflowRunSummary> = send_json::<(), _>(
            &app,
            Method::GET,
            &format!(
                "/api/v1/workflows/runs?space_id={}&workflow_id={}",
                tenant.space_id, wf.id
            ),
            Some(&tenant.token),
            None,
            StatusCode::OK,
        )
        .await?;
        if !runs.is_empty() && runs[0].status == WorkflowRunStatus::Succeeded {
            triggered_runs = runs;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(
        triggered_runs.len(),
        1,
        "expected updater.available on EventBus to automatically trigger subscribed workflow"
    );
    assert_eq!(triggered_runs[0].trigger_kind, WorkflowTriggerKind::Event);
    assert_eq!(
        triggered_runs[0].input_json["event_type"],
        EVENT_UPDATER_AVAILABLE
    );
    assert_eq!(
        triggered_runs[0].input_json["payload"]["type"],
        EVENT_UPDATER_AVAILABLE
    );
    assert_eq!(
        triggered_runs[0].input_json["payload"]["latest_version"],
        "9.9.0"
    );

    // 3. Direct EventBus publish of `updater.available` also triggers a second workflow run.
    let _ = services.core.events.publish(SystemEvent::UpdaterAvailable {
        target: UPDATER_TARGET_SERVER.to_string(),
        channel: "beta".to_string(),
        current_version: "1.0.0".to_string(),
        latest_version: "9.10.0-beta.1".to_string(),
        published_at: None,
        notes_summary: "Beta preview".to_string(),
    });
    let mut second_seen = false;
    for _ in 0..40 {
        let runs: Vec<WorkflowRunSummary> = send_json::<(), _>(
            &app,
            Method::GET,
            &format!(
                "/api/v1/workflows/runs?space_id={}&workflow_id={}",
                tenant.space_id, wf.id
            ),
            Some(&tenant.token),
            None,
            StatusCode::OK,
        )
        .await?;
        if runs.len() >= 2 {
            second_seen = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        second_seen,
        "direct EventBus publish of updater.available must trigger subscribed workflow"
    );
    let _ = drain_updater_events(&mut bus_rx);

    // 4. Security redline: non-admin Member CANNOT call `/api/v1/updater/apply` (403, zero events).
    let member_email = format!("member-{}@example.com", Uuid::new_v4().simple());
    let _member: UserSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/members",
        Some(&tenant.token),
        Some(&CreateMemberRequest {
            email: member_email.clone(),
            display_name: "Regular Member".to_string(),
            password: "MemberPass123!".to_string(),
            role: Role::Member,
            avatar_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let member_auth: AuthResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest {
            email: member_email,
            password: "MemberPass123!".to_string(),
        }),
        StatusCode::OK,
    )
    .await?;
    let (member_apply_status, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/updater/apply",
        Some(&member_auth.token),
        Some(&ApplyUpdateRequest {
            target_version: "9.9.0".to_string(),
            artifact_url: Some(format!("{mock_base}/releases/v9.9.0/fdbased")),
            expected_sha256: Some(artifact_sha.clone()),
            signature_b64: Some(artifact_sig.clone()),
            public_key_override: None,
            target_binary_path: Some(target_bin.display().to_string()),
            healthz_url: None,
            health_timeout_secs: None,
            mode: None,
        }),
    )
    .await?;
    assert_eq!(member_apply_status, StatusCode::FORBIDDEN);
    assert!(
        drain_updater_events(&mut bus_rx).is_empty(),
        "rejected non-admin apply must not emit spoofed updater events"
    );

    // 5. `POST /api/v1/updater/apply` with tampered signature fails closed (403) and emits `updater.failed`.
    let tampered_sig = sign_bytes(&sec, b"tampered-artifact-payload")?;
    let (bad_sig_status, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/updater/apply",
        Some(&tenant.token),
        Some(&ApplyUpdateRequest {
            target_version: "9.9.0".to_string(),
            artifact_url: Some(format!("{mock_base}/releases/v9.9.0/fdbased")),
            expected_sha256: Some(artifact_sha.clone()),
            signature_b64: Some(tampered_sig),
            public_key_override: None,
            target_binary_path: Some(target_bin.display().to_string()),
            healthz_url: None,
            health_timeout_secs: None,
            mode: None,
        }),
    )
    .await?;
    assert_eq!(bad_sig_status, StatusCode::BAD_REQUEST);
    let bad_sig_events = drain_updater_events(&mut bus_rx);
    assert_eq!(bad_sig_events.len(), 2);
    assert_eq!(
        bad_sig_events[0].event_type_name(),
        EVENT_UPDATER_DOWNLOADING
    );
    assert_eq!(bad_sig_events[1].event_type_name(), EVENT_UPDATER_FAILED);
    let bad_sig_json = serde_json::to_value(&bad_sig_events[1])?;
    assert_eq!(bad_sig_json["phase"], "verifying");
    assert_eq!(bad_sig_json["error_code"], "signature_invalid");

    // 6. `POST /api/v1/updater/apply` succeeds and emits downloading -> verified -> completed.
    let apply_resp: ApplyUpdateResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/updater/apply",
        Some(&tenant.token),
        Some(&ApplyUpdateRequest {
            target_version: "9.9.0".to_string(),
            artifact_url: Some(
                mock_base.replacen("http://", "http://ops:topsecret@", 1)
                    + "/releases/v9.9.0/fdbased?token=querysecret",
            ),
            expected_sha256: Some(artifact_sha.clone()),
            signature_b64: Some(artifact_sig.clone()),
            public_key_override: None,
            target_binary_path: Some(target_bin.display().to_string()),
            healthz_url: None,
            health_timeout_secs: None,
            mode: None,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(apply_resp.outcome.phase, UpdatePhase::Completed);
    let ok_events = drain_updater_events(&mut bus_rx);
    assert_eq!(ok_events.len(), 3);
    assert_eq!(ok_events[0].event_type_name(), EVENT_UPDATER_DOWNLOADING);
    assert_eq!(ok_events[1].event_type_name(), EVENT_UPDATER_VERIFIED);
    assert_eq!(ok_events[2].event_type_name(), EVENT_UPDATER_COMPLETED);
    let ok_dump = serde_json::to_string(&ok_events)?;
    assert!(!ok_dump.contains("topsecret"));
    assert!(!ok_dump.contains("querysecret"));
    assert!(!ok_dump.contains(&bin_dir.0.display().to_string()));

    // 7. `POST /api/v1/updater/apply` with unreachable healthz rolls back and emits `updater.rolled_back`.
    let dead = TcpListener::bind("127.0.0.1:0").await?;
    let dead_addr = dead.local_addr()?;
    drop(dead);
    let rb_resp: ApplyUpdateResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/updater/apply",
        Some(&tenant.token),
        Some(&ApplyUpdateRequest {
            target_version: "9.9.1".to_string(),
            artifact_url: Some(format!("{mock_base}/releases/v9.9.0/fdbased")),
            expected_sha256: Some(artifact_sha),
            signature_b64: Some(artifact_sig),
            public_key_override: None,
            target_binary_path: Some(target_bin.display().to_string()),
            healthz_url: Some(format!("http://{dead_addr}/healthz")),
            health_timeout_secs: Some(1),
            mode: None,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(rb_resp.outcome.phase, UpdatePhase::RolledBack);
    let rb_events = drain_updater_events(&mut bus_rx);
    assert_eq!(rb_events.len(), 3);
    assert_eq!(rb_events[0].event_type_name(), EVENT_UPDATER_DOWNLOADING);
    assert_eq!(rb_events[1].event_type_name(), EVENT_UPDATER_VERIFIED);
    assert_eq!(rb_events[2].event_type_name(), EVENT_UPDATER_ROLLED_BACK);
    let rb_json = serde_json::to_value(&rb_events[2])?;
    assert_eq!(rb_json["backup_ref"], "fdbased.bak");
    assert!(
        !rb_json
            .to_string()
            .contains(&bin_dir.0.display().to_string())
    );

    // 8. Check with bad signature emits `updater.failed` (`phase = "checking"`).
    corrupt_manifest_sig.store(true, Ordering::SeqCst);
    let (bad_check_status, _) = send_status::<()>(
        &app,
        Method::GET,
        "/api/v1/updater/check",
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_eq!(bad_check_status, StatusCode::FORBIDDEN);
    let check_fail_events = drain_updater_events(&mut bus_rx);
    assert_eq!(check_fail_events.len(), 1);
    assert_eq!(check_fail_events[0].event_type_name(), EVENT_UPDATER_FAILED);
    let check_fail_json = serde_json::to_value(&check_fail_events[0])?;
    assert_eq!(check_fail_json["phase"], "checking");
    assert_eq!(check_fail_json["error_code"], "signature_invalid");

    dispatcher_shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(2), dispatcher_handle).await;
    mock_handle.abort();
    cleanup_tenant(&db, &tenant, &tmp_app.0).await;
    Ok(())
}
