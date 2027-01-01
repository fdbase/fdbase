use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use axum::http::StatusCode;
use tempfile::tempdir;
use tokio::sync::{Mutex, RwLock, broadcast};
use zeroize::Zeroizing;

use crate::agent_shim::ShimRegistry;
use crate::compute_node::LocalCapabilities;
use crate::credentials::EncryptedFileCredentialStore;
use crate::diagnostics::{DiagnosticsManager, DiagnosticsPreferencesPatch};
use crate::error::EdgeResult;
use crate::fallback::{FallbackPolicy, FallbackProfile, FallbackRouter};
use crate::folder_trust::FolderTrustStore;
use crate::ipc::{AddServerRequest, EdgeEventReplayRing, IpcAppState, PersistedServerPolicy};
use crate::lifecycle::ShutdownController;
use crate::pty::PtyManager;
use crate::quick_ask::QuickAskManager;
use crate::services::{diagnostics, fallback_usage, servers};
use crate::ssh_node::SshNodeRegistry;
use crate::task_executor::LocalTaskExecutor;
use crate::usage_limits::{UsageLedger, UsageLimitsCollector};
use crate::watch_folder::{BoxFuture, UploadPayload, WatchFolderManager, WatchUploader};

struct NoopUploader;
impl WatchUploader for NoopUploader {
    fn upload<'a>(&'a self, _payload: UploadPayload) -> BoxFuture<'a, EdgeResult<()>> {
        Box::pin(async { Ok(()) })
    }
}

fn make_test_state(dir: &Path) -> Result<Arc<IpcAppState>, Box<dyn std::error::Error>> {
    let creds = Arc::new(EncryptedFileCredentialStore::open_in_dir(dir)?);
    let exec = LocalTaskExecutor::new(&[], 2, None)?;
    let watch = WatchFolderManager::open(dir, Arc::new(NoopUploader))?;
    let (events_tx, _) = broadcast::channel(16);
    Ok(Arc::new(IpcAppState {
        data_dir: Some(dir.to_path_buf()),
        file_cache_dir: None,
        ipc_token: Zeroizing::new("c".repeat(64)),
        app_version: "0.3.0-test".to_string(),
        shutdown: ShutdownController::default(),
        credentials: creds,
        task_executor: exec,
        watch_manager: watch,
        diagnostics: Some(DiagnosticsManager::open(dir, "0.3.0-test")?),
        compute_node: RwLock::new(None),
        compute_node_cancel: Mutex::new(None),
        local_capabilities: RwLock::new(LocalCapabilities::default()),
        server_policies: RwLock::new(HashMap::new()),
        server_compute_nodes: RwLock::new(HashMap::new()),
        node_bindings: RwLock::new(HashMap::new()),
        servers: Arc::new(RwLock::new(Vec::new())),
        active_runs: Mutex::new(HashMap::new()),
        quick_ask: QuickAskManager::new(Some(dir.to_path_buf())),
        folder_trust: Arc::new(FolderTrustStore::open(dir)?),
        pty_manager: Arc::new(PtyManager::new()),
        shim_registry: Arc::new(ShimRegistry::new()),
        fallback_router: Arc::new(RwLock::new(FallbackRouter::open(
            dir,
            Vec::new(),
            FallbackPolicy::default(),
        )?)),
        usage_ledger: Arc::new(UsageLedger::new(dir)),
        usage_collector: Arc::new(UsageLimitsCollector::new(dir)),
        ssh_nodes: Arc::new(SshNodeRegistry::open(dir)?),
        events_tx,
        event_replay: Arc::new(EdgeEventReplayRing::default()),
    }))
}

#[tokio::test]
async fn zero_ipc_services_handle_servers_diagnostics_and_fallback_directly()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempdir()?;
    let state = make_test_state(dir.path())?;

    // 1. Servers: add HTTPS -> enable caps -> downgrade to plaintext http:// revokes caps -> delete.
    let added = servers::add_server(
        &state,
        AddServerRequest {
            id: Some("srv-1".into()),
            name: "Prod".into(),
            url: "https://workspace.example.com/".into(),
            api_token: Some("tok-secret".into()),
            pinned_cert_spki_sha256: None,
        },
    )
    .await
    .map_err(|e| e.message)?;
    assert_eq!(added.id, "srv-1");
    assert!(added.has_token);
    assert_eq!(servers::list_servers(&state).await.len(), 1);

    state.server_policies.write().await.insert(
        "srv-1".into(),
        PersistedServerPolicy {
            local_capabilities: LocalCapabilities {
                local_cli_agents: true,
                local_model_bridge: true,
                ..LocalCapabilities::default()
            },
            compute_enabled: true,
            allowed_roots: Vec::new(),
        },
    );
    let _ = servers::add_server(
        &state,
        AddServerRequest {
            id: Some("srv-1".into()),
            name: "Prod".into(),
            url: "http://workspace.example.com".into(),
            api_token: None,
            pinned_cert_spki_sha256: None,
        },
    )
    .await
    .map_err(|e| e.message)?;
    let pol = state.server_policies.read().await.get("srv-1").cloned();
    assert!(pol.is_some_and(|p| !p.local_capabilities.local_cli_agents && !p.compute_enabled));
    assert!(servers::delete_server(&state, "srv-1").await);
    assert!(servers::list_servers(&state).await.is_empty());

    // 2. Fallback & Usage: rejects secret-bearing profiles, accepts valid profile.
    let bad = fallback_usage::set_fallback_profiles(
        &state,
        fallback_usage::SetFallbackProfilesRequest::List(vec![FallbackProfile {
            id: "p1".into(),
            engine: "claude".into(),
            label: "sk-ant-leaked".into(),
            model: None,
            billing_mode: None,
            priority: 1,
            enabled: true,
        }]),
    )
    .await;
    assert!(matches!(bad, Err(ref e) if e.status == StatusCode::BAD_REQUEST));

    let good = fallback_usage::set_fallback_profiles(
        &state,
        fallback_usage::SetFallbackProfilesRequest::List(vec![FallbackProfile {
            id: "p1".into(),
            engine: "claude".into(),
            label: "Claude Sonnet".into(),
            model: Some("claude-sonnet".into()),
            billing_mode: None,
            priority: 1,
            enabled: true,
        }]),
    )
    .await
    .map_err(|e| e.message)?;
    assert_eq!(good.primary_profile_id.as_deref(), Some("p1"));
    assert_eq!(
        fallback_usage::get_fallback_status(&state)
            .await
            .profiles
            .len(),
        1
    );

    // 3. Diagnostics preferences patch + install ID rotation.
    let prefs0 = diagnostics::get_preferences(&state)
        .await
        .map_err(|e| e.message)?;
    let patched = diagnostics::patch_preferences(
        &state,
        DiagnosticsPreferencesPatch {
            offline_mode: Some(true),
            ..DiagnosticsPreferencesPatch::default()
        },
    )
    .await
    .map_err(|e| e.message)?;
    assert!(patched.offline_mode);
    let rotated = diagnostics::reset_install_id(&state)
        .await
        .map_err(|e| e.message)?;
    assert_ne!(rotated.install_id, prefs0.install_id);
    Ok(())
}
