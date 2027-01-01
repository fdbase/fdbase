#![allow(clippy::unwrap_used, clippy::expect_used)]
//! End-to-end integration tests for ADR-0001 Phase 1 Wave 2 local IPC routes:
//! - Authentication enforcement (401 Unauthorized) across all new `/v1/*` routes
//! - Dynamic ACP harness registry discovery (`GET /v1/harness/registry`)
//! - Folder Trust grant / check / revoke + denylisted sensitive path rejection
//! - Git Worktree create / list / diff / cleanup lifecycle on a real git repository
//! - PTY spawn trust enforcement, input/resize/close lifecycle (Unix)
//! - Agent Shim sessions listing and 404 handling for missing sessions

use std::collections::HashMap;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tempfile::tempdir;
use tokio::sync::{Mutex, RwLock, broadcast};
use tower::ServiceExt;

use edge_core::agent_shim::ShimRegistry;
use edge_core::compute_node::LocalCapabilities;
use edge_core::credentials::EncryptedFileCredentialStore;
use edge_core::folder_trust::FolderTrustStore;
use edge_core::harness::resolve_engine_protocol_and_binary_owned;
use edge_core::harness::types::LocalHarnessProtocol;
use edge_core::ipc::{EdgeEventReplayRing, IpcAppState, build_ipc_router};
use edge_core::lifecycle::ShutdownController;
use edge_core::pty::PtyManager;
use edge_core::quick_ask::QuickAskManager;
use edge_core::task_executor::LocalTaskExecutor;
use edge_core::watch_folder::{BoxFuture, UploadPayload, WatchFolderManager, WatchUploader};

struct NoopUploader;

impl WatchUploader for NoopUploader {
    fn upload<'a>(&'a self, _payload: UploadPayload) -> BoxFuture<'a, edge_core::EdgeResult<()>> {
        Box::pin(async { Ok(()) })
    }
}

fn make_phase1_test_router(
    data_dir: &Path,
    allowed_roots: &[String],
) -> (axum::Router, Arc<IpcAppState>, String) {
    let creds = Arc::new(EncryptedFileCredentialStore::open_in_dir(data_dir).unwrap());
    let exec = LocalTaskExecutor::new(allowed_roots, 2, None).unwrap();
    let watch = WatchFolderManager::open(data_dir, Arc::new(NoopUploader)).unwrap();
    let (events_tx, _) = broadcast::channel(16);
    let token = "e".repeat(64);

    let state = Arc::new(IpcAppState {
        data_dir: Some(data_dir.to_path_buf()),
        file_cache_dir: None,
        ipc_token: token.clone().into(),
        app_version: "0.3.0-test".to_string(),
        shutdown: ShutdownController::default(),
        credentials: creds,
        task_executor: exec,
        watch_manager: watch,
        diagnostics: None,
        compute_node: RwLock::new(None),
        compute_node_cancel: Mutex::new(None),
        local_capabilities: RwLock::new(LocalCapabilities::default()),
        server_policies: RwLock::new(HashMap::new()),
        server_compute_nodes: RwLock::new(HashMap::new()),
        node_bindings: RwLock::new(HashMap::new()),
        servers: Arc::new(RwLock::new(Vec::new())),
        active_runs: Mutex::new(HashMap::new()),
        quick_ask: QuickAskManager::new(Some(data_dir.to_path_buf())),
        folder_trust: Arc::new(FolderTrustStore::open(data_dir).unwrap()),
        pty_manager: Arc::new(PtyManager::new()),
        shim_registry: Arc::new(ShimRegistry::new()),
        fallback_router: Arc::new(RwLock::new(
            edge_core::fallback::FallbackRouter::open(
                data_dir,
                Vec::new(),
                edge_core::fallback::FallbackPolicy::default(),
            )
            .unwrap(),
        )),
        usage_ledger: Arc::new(edge_core::usage_limits::UsageLedger::new(data_dir)),
        usage_collector: Arc::new(edge_core::usage_limits::UsageLimitsCollector::new(data_dir)),
        ssh_nodes: Arc::new(edge_core::ssh_node::SshNodeRegistry::open(data_dir).unwrap()),
        events_tx,
        event_replay: Arc::new(EdgeEventReplayRing::default()),
    });
    let router = build_ipc_router(state.clone(), None);
    (router, state, token)
}

async fn send_json_request(
    router: &axum::Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        builder = builder.header("authorization", format!("Bearer {tok}"));
    }
    let req = if let Some(payload) = body {
        builder
            .header("content-type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap()
    } else {
        builder.body(Body::empty()).unwrap()
    };

    let resp = router.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let json_val = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| json!({ "raw": String::from_utf8_lossy(&bytes).to_string() }))
    };
    (status, json_val)
}

fn run_git(repo_dir: &Path, args: &[&str]) {
    let status = Command::new("git")
        .args(args)
        .current_dir(repo_dir)
        .status()
        .expect("git binary must be available for worktree integration tests");
    assert!(
        status.success(),
        "git {:?} failed with status {:?}",
        args,
        status
    );
}

#[tokio::test]
async fn unauthenticated_requests_to_phase1_routes_return_401() {
    let dir = tempdir().unwrap();
    let (router, _state, _token) = make_phase1_test_router(dir.path(), &[]);

    let protected_gets = [
        "/v1/harness/registry",
        "/v1/trust/folders",
        "/v1/worktrees?repo_root=/tmp",
        "/v1/pty/sessions",
        "/v1/shim/sessions",
    ];

    for uri in protected_gets {
        let (status, _body) = send_json_request(&router, Method::GET, uri, None, None).await;
        assert_eq!(
            status,
            StatusCode::UNAUTHORIZED,
            "expected 401 Unauthorized for unauthenticated GET {uri}"
        );
    }
}

#[tokio::test]
async fn harness_registry_returns_l1_engines_and_acp_catalog_and_resolves_dynamically() {
    let dir = tempdir().unwrap();
    let (router, _state, token) = make_phase1_test_router(dir.path(), &[]);

    let (status, body) = send_json_request(
        &router,
        Method::GET,
        "/v1/harness/registry",
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let l1 = body["l1Engines"].as_array().expect("l1Engines array");
    let l1_names: Vec<&str> = l1.iter().filter_map(|v| v.as_str()).collect();
    assert_eq!(l1_names, vec!["zeroclaw", "claude", "codex", "pi"]);

    let acp_agents = body["acpAgents"].as_array().expect("acpAgents array");
    assert!(
        acp_agents.len() >= 30,
        "expected at least 30 built-in ACP catalog entries, got {}",
        acp_agents.len()
    );

    let agents = body["agents"].as_array().expect("unified agents array");
    assert!(
        agents.len() >= acp_agents.len() + 3,
        "unified agents must include L1 + L2 agents"
    );
    let claude = agents
        .iter()
        .find(|a| a["id"] == "claude")
        .expect("claude L1 entry");
    assert_eq!(claude["protocol"], json!("native-l1"));
    assert_eq!(claude["tier"], json!("l1"));
    assert_eq!(claude["builtin"], json!(true));

    // Upsert a custom local CLI agent via POST /v1/harness/registry/agents
    let (upsert_status, saved) = send_json_request(
        &router,
        Method::POST,
        "/v1/harness/registry/agents",
        Some(&token),
        Some(json!({
            "id": "custom-e2e-cli",
            "name": "Custom E2E CLI",
            "command": "custom-e2e-cli",
            "args": ["--acp"]
        })),
    )
    .await;
    assert_eq!(upsert_status, StatusCode::CREATED);
    assert_eq!(saved["id"], json!("custom-e2e-cli"));
    assert_eq!(saved["builtin"], json!(false));
    assert_eq!(saved["protocol"], json!("acp"));

    // GET /v1/harness/registry now surfaces the custom agent
    let (status2, body2) = send_json_request(
        &router,
        Method::GET,
        "/v1/harness/registry",
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status2, StatusCode::OK);
    assert!(
        body2["agents"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["id"] == "custom-e2e-cli")
    );

    // Deleting built-in entries MUST be rejected with 400 Bad Request
    let (del_builtin_status, _) = send_json_request(
        &router,
        Method::DELETE,
        "/v1/harness/registry/agents/claude",
        Some(&token),
        None,
    )
    .await;
    assert_eq!(del_builtin_status, StatusCode::BAD_REQUEST);

    // Deleting custom entry succeeds
    let (del_custom_status, del_body) = send_json_request(
        &router,
        Method::DELETE,
        "/v1/harness/registry/agents/custom-e2e-cli",
        Some(&token),
        None,
    )
    .await;
    assert_eq!(del_custom_status, StatusCode::OK);
    assert_eq!(del_body["deleted"], json!(true));

    // Verify dynamic ACP resolution works for both L1 and catalog entries beyond the legacy static list.
    let (proto, bin) = resolve_engine_protocol_and_binary_owned("claude").unwrap();
    assert_eq!(proto, LocalHarnessProtocol::ClaudeByok);
    assert_eq!(bin, "claude");

    let first_acp_id = acp_agents[0]["id"].as_str().unwrap();
    let first_acp_bin = acp_agents[0]["binary"].as_str().unwrap();
    let (acp_proto, resolved_bin) = resolve_engine_protocol_and_binary_owned(first_acp_id).unwrap();
    assert_eq!(acp_proto, LocalHarnessProtocol::AcpStdio);
    assert_eq!(resolved_bin, first_acp_bin);
}

#[tokio::test]
async fn folder_trust_lifecycle_and_sensitive_path_rejection() {
    let dir = tempdir().unwrap();
    let project_dir = dir.path().join("workspace-proj");
    std::fs::create_dir_all(&project_dir).unwrap();
    let project_str = project_dir.to_string_lossy().to_string();

    let (router, _state, token) = make_phase1_test_router(dir.path(), &[]);

    // Initially untrusted.
    let (status, check_before) = send_json_request(
        &router,
        Method::POST,
        "/v1/trust/folders/check",
        Some(&token),
        Some(json!({ "path": project_str })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(check_before["trusted"], json!(false));

    // Grant Standard trust.
    let (status, granted) = send_json_request(
        &router,
        Method::POST,
        "/v1/trust/folders/grant",
        Some(&token),
        Some(json!({
            "path": project_str,
            "trustLevel": "standard",
            "label": "Test Project",
            "grantedBy": "e2e"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(granted["label"], json!("Test Project"));

    // List reflects the granted folder.
    let (status, listed) = send_json_request(
        &router,
        Method::GET,
        "/v1/trust/folders",
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed["folders"].as_array().unwrap().len(), 1);

    // Check succeeds for Standard.
    let (status, check_after) = send_json_request(
        &router,
        Method::POST,
        "/v1/trust/folders/check",
        Some(&token),
        Some(json!({ "path": project_str, "requiredLevel": "standard" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(check_after["trusted"], json!(true));

    // Revoke succeeds.
    let (status, revoked) = send_json_request(
        &router,
        Method::POST,
        "/v1/trust/folders/revoke",
        Some(&token),
        Some(json!({ "path": project_str })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(revoked["revoked"], json!(true));

    // Reject sensitive system path (/etc on Unix).
    #[cfg(unix)]
    {
        let (status, _err_body) = send_json_request(
            &router,
            Method::POST,
            "/v1/trust/folders/grant",
            Some(&token),
            Some(json!({
                "path": "/etc",
                "trustLevel": "standard"
            })),
        )
        .await;
        assert!(
            status == StatusCode::FORBIDDEN || status == StatusCode::BAD_REQUEST,
            "expected 403 or 400 when granting sensitive path /etc, got {status}"
        );
    }
}

#[tokio::test]
async fn worktree_create_list_diff_cleanup_lifecycle() {
    let dir = tempdir().unwrap();
    let repo_dir = dir.path().join("demo-repo");
    std::fs::create_dir_all(&repo_dir).unwrap();

    // Initialize a real temporary git repo with one initial commit.
    run_git(&repo_dir, &["init", "-b", "main"]);
    run_git(&repo_dir, &["config", "user.email", "test@fdbase.local"]);
    run_git(&repo_dir, &["config", "user.name", "FDBase Test"]);
    std::fs::write(repo_dir.join("README.md"), "# Demo\n").unwrap();
    run_git(&repo_dir, &["add", "README.md"]);
    run_git(&repo_dir, &["commit", "-m", "initial commit"]);

    let repo_str = repo_dir.to_string_lossy().to_string();
    let (router, _state, token) =
        make_phase1_test_router(dir.path(), std::slice::from_ref(&repo_str));

    // Before trusting the folder, creating a worktree must be rejected.
    let (status, _) = send_json_request(
        &router,
        Method::POST,
        "/v1/worktrees/create",
        Some(&token),
        Some(json!({
            "repoRoot": repo_str,
            "threadId": "thread-e2e-1"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Grant folder trust for repo_dir.
    let (status, _) = send_json_request(
        &router,
        Method::POST,
        "/v1/trust/folders/grant",
        Some(&token),
        Some(json!({
            "path": repo_str,
            "trustLevel": "standard"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    // Create worktree.
    let (status, created) = send_json_request(
        &router,
        Method::POST,
        "/v1/worktrees/create",
        Some(&token),
        Some(json!({
            "repoRoot": repo_str,
            "threadId": "thread-e2e-1"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create response: {created}");
    let wt_path = created["worktree_path"]
        .as_str()
        .or_else(|| created["worktreePath"].as_str())
        .expect("worktree path in create response");
    assert!(Path::new(wt_path).exists());

    // Modify a file inside the worktree so diff has content.
    std::fs::write(Path::new(wt_path).join("README.md"), "# Demo\nUpdated\n").unwrap();

    // List worktrees.
    let encoded_repo =
        url::form_urlencoded::byte_serialize(repo_str.as_bytes()).collect::<String>();
    let (status, listed) = send_json_request(
        &router,
        Method::GET,
        &format!("/v1/worktrees?repo_root={encoded_repo}"),
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "list response: {listed}");
    let worktrees = listed["worktrees"].as_array().expect("worktrees array");
    assert!(!worktrees.is_empty());

    // Diff worktree.
    let (status, diff) = send_json_request(
        &router,
        Method::POST,
        "/v1/worktrees/diff",
        Some(&token),
        Some(json!({
            "repoRoot": repo_str,
            "threadId": "thread-e2e-1"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "diff response: {diff}");
    assert!(
        diff.to_string().contains("Updated"),
        "expected diff output to include file change: {diff}"
    );

    // Cleanup worktree.
    let (status, cleanup) = send_json_request(
        &router,
        Method::POST,
        "/v1/worktrees/cleanup",
        Some(&token),
        Some(json!({
            "repoRoot": repo_str,
            "threadId": "thread-e2e-1",
            "force": true,
            "deleteBranch": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "cleanup response: {cleanup}");
}

#[cfg(unix)]
#[tokio::test]
async fn pty_spawn_trust_enforcement_input_resize_and_close() {
    let dir = tempdir().unwrap();
    let pty_cwd = dir.path().join("pty-workdir");
    std::fs::create_dir_all(&pty_cwd).unwrap();
    let cwd_str = pty_cwd.to_string_lossy().to_string();

    let (router, _state, token) = make_phase1_test_router(dir.path(), &[]);

    // Spawning in an untrusted directory must be rejected.
    let (status, _) = send_json_request(
        &router,
        Method::POST,
        "/v1/pty/spawn",
        Some(&token),
        Some(json!({
            "cwd": cwd_str,
            "command": "/bin/sh",
            "cols": 80,
            "rows": 24
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Grant Standard trust.
    let (status, _) = send_json_request(
        &router,
        Method::POST,
        "/v1/trust/folders/grant",
        Some(&token),
        Some(json!({
            "path": cwd_str,
            "trustLevel": "standard"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    // Spawn PTY.
    let (status, spawned) = send_json_request(
        &router,
        Method::POST,
        "/v1/pty/spawn",
        Some(&token),
        Some(json!({
            "cwd": cwd_str,
            "command": "/bin/sh",
            "cols": 80,
            "rows": 24
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "pty spawn response: {spawned}");
    let session_id = spawned["session_id"]
        .as_str()
        .or_else(|| spawned["sessionId"].as_str())
        .expect("session_id in pty spawn response")
        .to_string();

    // List sessions includes our spawned session.
    let (status, listed) =
        send_json_request(&router, Method::GET, "/v1/pty/sessions", Some(&token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(listed["sessions"].to_string().contains(&session_id));

    // Write input (text mode).
    let (status, input_resp) = send_json_request(
        &router,
        Method::POST,
        &format!("/v1/pty/{session_id}/input"),
        Some(&token),
        Some(json!({ "text": "echo hello\n" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "input response: {input_resp}");

    // Resize PTY.
    let (status, resize_resp) = send_json_request(
        &router,
        Method::POST,
        &format!("/v1/pty/{session_id}/resize"),
        Some(&token),
        Some(json!({ "cols": 100, "rows": 32 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "resize response: {resize_resp}");

    // Close PTY cleanly.
    let (status, close_resp) = send_json_request(
        &router,
        Method::DELETE,
        &format!("/v1/pty/{session_id}"),
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "close response: {close_resp}");
    assert_eq!(close_resp["closed"], json!(true));
}

#[tokio::test]
async fn shim_sessions_list_and_missing_session_returns_404() {
    let dir = tempdir().unwrap();
    let (router, _state, token) = make_phase1_test_router(dir.path(), &[]);

    let (status, listed) = send_json_request(
        &router,
        Method::GET,
        "/v1/shim/sessions",
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed["sessions"], json!([]));

    let (status, _) = send_json_request(
        &router,
        Method::POST,
        "/v1/shim/nonexistent-session/hitl/resolve",
        Some(&token),
        Some(json!({ "requestId": "req-1", "decision": "allow" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _) = send_json_request(
        &router,
        Method::POST,
        "/v1/shim/nonexistent-session/signal",
        Some(&token),
        Some(json!({ "signal": "interrupt" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
