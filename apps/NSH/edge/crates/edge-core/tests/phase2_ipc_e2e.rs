#![allow(clippy::unwrap_used, clippy::expect_used)]
//! End-to-end integration tests for ADR-0001 Phase 2 Wave 3 local IPC routes:
//! - Authentication enforcement (401 Unauthorized) across all new Phase 2 `/v1/*` routes
//! - Fallback chain (`/v1/fallback/profiles`, `/v1/fallback/status`, `/v1/fallback/clear-health`)
//! - Zero-inference usage limits (`/v1/usage/record`, `/v1/usage/limits`)
//! - SSH remote `fdbase-node` registry (`/v1/ssh/nodes`, `/v1/ssh/nodes/{id}`, injection rejection)
//! - Offline voice dictation status & dispatch (`/v1/voice/dictation/status`, `/v1/voice/dictation/dispatch`)

use std::collections::HashMap;
use std::path::Path;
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
use edge_core::fallback::{FallbackPolicy, FallbackRouter};
use edge_core::folder_trust::FolderTrustStore;
use edge_core::ipc::{EdgeEventReplayRing, IpcAppState, build_ipc_router};
use edge_core::lifecycle::ShutdownController;
use edge_core::pty::PtyManager;
use edge_core::quick_ask::QuickAskManager;
use edge_core::ssh_node::SshNodeRegistry;
use edge_core::task_executor::LocalTaskExecutor;
use edge_core::usage_limits::{UsageLedger, UsageLimitsCollector};
use edge_core::watch_folder::{BoxFuture, UploadPayload, WatchFolderManager, WatchUploader};

struct NoopUploader;

impl WatchUploader for NoopUploader {
    fn upload<'a>(&'a self, _payload: UploadPayload) -> BoxFuture<'a, edge_core::EdgeResult<()>> {
        Box::pin(async { Ok(()) })
    }
}

fn make_phase2_test_router(data_dir: &Path) -> (axum::Router, Arc<IpcAppState>, String) {
    let creds = Arc::new(EncryptedFileCredentialStore::open_in_dir(data_dir).unwrap());
    let exec = LocalTaskExecutor::new(&[], 2, None).unwrap();
    let watch = WatchFolderManager::open(data_dir, Arc::new(NoopUploader)).unwrap();
    let (events_tx, _) = broadcast::channel(32);
    let token = "p".repeat(64);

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
            FallbackRouter::open(data_dir, Vec::new(), FallbackPolicy::default()).unwrap(),
        )),
        usage_ledger: Arc::new(UsageLedger::new(data_dir)),
        usage_collector: Arc::new(UsageLimitsCollector::new(data_dir)),
        ssh_nodes: Arc::new(SshNodeRegistry::open(data_dir).unwrap()),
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

#[tokio::test]
async fn unauthenticated_requests_to_phase2_routes_return_401() {
    let dir = tempdir().unwrap();
    let (router, _state, _token) = make_phase2_test_router(dir.path());

    let protected_gets = [
        "/v1/fallback/status",
        "/v1/usage/limits",
        "/v1/ssh/nodes",
        "/v1/voice/dictation/status",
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
async fn fallback_profiles_status_and_clear_health_lifecycle() {
    let dir = tempdir().unwrap();
    let (router, _state, token) = make_phase2_test_router(dir.path());

    // Set ordered fallback profiles.
    let (status, set_resp) = send_json_request(
        &router,
        Method::POST,
        "/v1/fallback/profiles",
        Some(&token),
        Some(json!({
            "profiles": [
                {
                    "id": "claude-primary",
                    "engine": "claude",
                    "label": "Claude Primary",
                    "model": "claude-sonnet-4-5",
                    "priority": 1,
                    "enabled": true
                },
                {
                    "id": "codex-backup",
                    "engine": "codex",
                    "label": "Codex Backup",
                    "priority": 2,
                    "enabled": true
                }
            ]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "set profiles response: {set_resp}");
    assert_eq!(set_resp["primaryProfileId"], json!("claude-primary"));
    assert_eq!(set_resp["profiles"].as_array().unwrap().len(), 2);

    // Reject profiles containing secret-like strings.
    let (status, secret_err) = send_json_request(
        &router,
        Method::POST,
        "/v1/fallback/profiles",
        Some(&token),
        Some(json!({
            "profiles": [
                {
                    "id": "bad-secret",
                    "engine": "claude",
                    "label": "sk-ant-api03-secret-leak",
                    "priority": 1,
                    "enabled": true
                }
            ]
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "secret rejection response: {secret_err}"
    );

    // GET /v1/fallback/status reflects the active chain.
    let (status, status_resp) = send_json_request(
        &router,
        Method::GET,
        "/v1/fallback/status",
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(status_resp["primaryProfileId"], json!("claude-primary"));

    // Clear health returns cleanly.
    let (status, clear_resp) = send_json_request(
        &router,
        Method::POST,
        "/v1/fallback/clear-health",
        Some(&token),
        Some(json!({ "profileId": "claude-primary" })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "clear health response: {clear_resp}"
    );
    assert!(clear_resp["cleared"].is_boolean());
}

#[tokio::test]
async fn usage_record_and_limits_aggregation() {
    let dir = tempdir().unwrap();
    let (router, _state, token) = make_phase2_test_router(dir.path());

    let (status, rec_resp) = send_json_request(
        &router,
        Method::POST,
        "/v1/usage/record",
        Some(&token),
        Some(json!({
            "provider": "claude",
            "profileId": "claude-primary",
            "model": "claude-sonnet-4-5",
            "inputTokens": 1200,
            "outputTokens": 450,
            "cacheReadTokens": 100,
            "costUsd": 0.012
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "record response: {rec_resp}");
    assert_eq!(rec_resp["recorded"], json!(true));

    let (status, limits_resp) =
        send_json_request(&router, Method::GET, "/v1/usage/limits", Some(&token), None).await;
    assert_eq!(status, StatusCode::OK, "limits response: {limits_resp}");
    let providers = limits_resp["providers"]
        .as_array()
        .expect("providers array in /v1/usage/limits");
    let claude = providers
        .iter()
        .find(|p| p["provider"] == json!("claude"))
        .expect("claude provider snapshot present");
    let windows = claude["windows"]
        .as_array()
        .expect("windows array in claude snapshot");
    assert!(!windows.is_empty(), "expected non-empty usage windows");
    let serialized = claude.to_string();
    assert!(
        serialized.contains("1650") || serialized.contains("1750") || serialized.contains("1200"),
        "expected recorded tokens in usage snapshot: {claude}"
    );
}

#[tokio::test]
async fn ssh_nodes_upsert_list_delete_and_injection_rejection() {
    let dir = tempdir().unwrap();
    let (router, _state, token) = make_phase2_test_router(dir.path());

    // Reject option-injection hostname (`-oProxyCommand=evil`) with 400 BAD_REQUEST.
    let (status, inj_err) = send_json_request(
        &router,
        Method::POST,
        "/v1/ssh/nodes",
        Some(&token),
        Some(json!({
            "id": "evil-node",
            "label": "Evil Node",
            "host": "-oProxyCommand=evil",
            "port": 22,
            "user": "ops",
            "remote_socket_path": "/run/fdbase/node.sock"
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "expected 400 for SSH injection payload, got {status}: {inj_err}"
    );

    // Valid target upserts cleanly.
    let (status, saved) = send_json_request(
        &router,
        Method::POST,
        "/v1/ssh/nodes",
        Some(&token),
        Some(json!({
            "id": "gpu-box-1",
            "label": "GPU Box 1",
            "host": "gpu-box-1.internal.example",
            "port": 2222,
            "user": "devuser",
            "remote_socket_path": "/run/fdbase/node.sock"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "upsert response: {saved}");
    assert_eq!(saved["id"], json!("gpu-box-1"));

    // List includes the saved target.
    let (status, listed) =
        send_json_request(&router, Method::GET, "/v1/ssh/nodes", Some(&token), None).await;
    assert_eq!(status, StatusCode::OK);
    let nodes = listed["nodes"].as_array().expect("nodes array");
    assert_eq!(nodes.len(), 1);
    assert_eq!(nodes[0]["id"], json!("gpu-box-1"));

    // Probing an unknown node ID returns 404.
    let (status, _) = send_json_request(
        &router,
        Method::POST,
        "/v1/ssh/nodes/does-not-exist/probe",
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Delete removes the target cleanly.
    let (status, deleted) = send_json_request(
        &router,
        Method::DELETE,
        "/v1/ssh/nodes/gpu-box-1",
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "delete response: {deleted}");
    assert_eq!(deleted["removed"], json!(true));
}

#[tokio::test]
async fn voice_dictation_status_and_dispatch_trust_and_sse() {
    let dir = tempdir().unwrap();
    let workspace_dir = dir.path().join("voice-workspace");
    std::fs::create_dir_all(&workspace_dir).unwrap();
    let cwd_str = workspace_dir.to_string_lossy().to_string();

    let (router, state, token) = make_phase2_test_router(dir.path());

    // Status endpoint returns availability metadata.
    let (status, st_body) = send_json_request(
        &router,
        Method::GET,
        "/v1/voice/dictation/status",
        Some(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "voice status: {st_body}");
    assert!(st_body["available"].is_boolean());
    assert!(st_body["engineId"].is_string());
    assert!(st_body["models"].is_array());
    assert_eq!(st_body["readyForDispatch"], json!(true));

    // Dispatch to untrusted cwd must be rejected (403/400).
    let (status, untrusted_resp) = send_json_request(
        &router,
        Method::POST,
        "/v1/voice/dictation/dispatch",
        Some(&token),
        Some(json!({
            "transcript": "refactor the IPC router tests",
            "cwd": cwd_str
        })),
    )
    .await;
    assert!(
        status == StatusCode::FORBIDDEN || status == StatusCode::BAD_REQUEST,
        "expected 403/400 for untrusted cwd, got {status}: {untrusted_resp}"
    );

    // Grant Standard trust for workspace_dir.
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

    // Subscribe to IPC event bus before dispatch.
    let mut rx = state.events_tx.subscribe();

    // Dispatch succeeds and emits `voice_dictation_dispatched` SSE event.
    let (status, dispatched) = send_json_request(
        &router,
        Method::POST,
        "/v1/voice/dictation/dispatch",
        Some(&token),
        Some(json!({
            "transcript": "  summarize today's commits  ",
            "cwd": cwd_str,
            "threadId": "thread-voice-1"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "dispatch response: {dispatched}");
    assert_eq!(dispatched["accepted"], json!(true));
    assert_eq!(dispatched["engine"], json!("claude"));
    assert_eq!(dispatched["prompt"], json!("summarize today's commits"));
    assert_eq!(dispatched["threadId"], json!("thread-voice-1"));

    let ev = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
        .await
        .expect("SSE event should arrive within 2s")
        .expect("broadcast channel should deliver event");
    assert_eq!(ev.kind, "voice_dictation_dispatched");
    assert_eq!(ev.payload["accepted"], json!(true));
    assert_eq!(ev.payload["threadId"], json!("thread-voice-1"));
}
