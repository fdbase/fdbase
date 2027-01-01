use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use axum::http::StatusCode;
use http_body_util::BodyExt;
use tempfile::tempdir;
use tokio::sync::{Mutex, RwLock, broadcast};
use zeroize::Zeroizing;

use crate::agent_shim::{ShimRegistry, ShimSignalKind};
use crate::compute_node::LocalCapabilities;
use crate::credentials::EncryptedFileCredentialStore;
use crate::desktop_ops::DesktopDropIngestRequest;
use crate::diagnostics::{DiagnosticsManager, DiagnosticsPreferencesPatch};
use crate::error::EdgeResult;
use crate::fallback::{FallbackPolicy, FallbackProfile, FallbackRouter};
use crate::folder_trust::{FolderTrustLevel, FolderTrustStore, PermissionRuleKind};
use crate::ipc::{
    AddServerRequest, BindNodeRequest, CancelLocalRunRequest, EdgeEventReplayRing, IpcAppState,
    PersistedServerPolicy, PreviewPairRequest, ProbeServerRequest, RespondLocalPermissionRequest,
    SetCapabilitiesRequest, StartLocalRunRequest, SteerLocalRunRequest,
};
use crate::lifecycle::ShutdownController;
use crate::pty::{PtyManager, PtySpawnConfig};
use crate::quick_ask::{QuickAskClarifyRequest, QuickAskManager, QuickAskStreamRequest};
use crate::services::{
    ServiceError, compute_supervisor, desktop, diagnostics, fallback_usage, harness_mgmt,
    probe_pair, pty_shim, run_orchestrator, servers, ssh, watch_folders, worktrees_trust,
};
use crate::ssh_node::{SshHostKeyPolicy, SshNodeRegistry, SshNodeTarget};
use crate::task_executor::LocalTaskExecutor;
use crate::usage_limits::{UsageLedger, UsageLimitsCollector};
use crate::watch_folder::{
    AddWatchFolderInput, BoxFuture, UploadPayload, WatchFolderManager, WatchFolderSyncMode,
    WatchUploader,
};
use crate::worktree::WORKTREES_DIR_NAME;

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

#[tokio::test]
async fn zero_ipc_services_handle_watch_ssh_and_worktrees_trust_directly()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempdir()?;
    let state = make_test_state(dir.path())?;

    // 1. Watch folders: add -> list -> toggle -> not-found toggle -> delete.
    let watch_dir = dir.path().join("notes");
    std::fs::create_dir_all(&watch_dir)?;
    let added_watch = watch_folders::add_watch_folder(
        &state,
        AddWatchFolderInput {
            server_id: "srv-1".into(),
            local_dir: watch_dir.to_string_lossy().to_string(),
            space_slug: "personal".into(),
            remote_prefix: "inbox".into(),
            sync_mode: WatchFolderSyncMode::AllFiles,
            ..AddWatchFolderInput::default()
        },
    )
    .await
    .map_err(|e| e.message)?;
    assert_eq!(watch_folders::list_watch_folders(&state).await.len(), 1);
    let toggled = watch_folders::toggle_watch_folder(&state, &added_watch.id, false)
        .await
        .map_err(|e| e.message)?;
    assert!(!toggled.enabled);
    let missing_toggle = watch_folders::toggle_watch_folder(&state, "missing-id", true).await;
    assert!(matches!(missing_toggle, Err(ref e) if e.status == StatusCode::NOT_FOUND));
    assert!(
        watch_folders::delete_watch_folder(&state, &added_watch.id)
            .await
            .map_err(|e| e.message)?
    );
    assert!(watch_folders::list_watch_folders(&state).await.is_empty());

    // 2. SSH nodes: upsert -> list -> probe missing returns 404 -> delete.
    let saved_ssh = ssh::upsert_ssh_node(
        &state,
        SshNodeTarget {
            id: "node-1".into(),
            label: "Dev Box".into(),
            host: "dev.example.com".into(),
            port: 22,
            user: Some("alice".into()),
            identity_file: None,
            remote_socket_path: "/run/fdbase/node.sock".into(),
            strict_host_key: SshHostKeyPolicy::Strict,
            tags: vec!["gpu".into()],
        },
    )
    .await
    .map_err(|e| e.message)?;
    assert_eq!(saved_ssh.id, "node-1");
    assert_eq!(ssh::list_ssh_nodes(&state).len(), 1);
    let missing_probe =
        ssh::probe_ssh_node(&state, "no-such-node", ssh::SshProbeRequest::default()).await;
    assert!(matches!(missing_probe, Err(ref e) if e.status == StatusCode::NOT_FOUND));
    assert!(
        ssh::delete_ssh_node(&state, "node-1".into())
            .await
            .map_err(|e| e.message)?
    );
    assert!(ssh::list_ssh_nodes(&state).is_empty());

    // 3. Trusted folders & permission rules: grant -> check -> add/list/remove rule -> revoke.
    let ws = dir.path().join("workspace");
    std::fs::create_dir_all(&ws)?;
    let ws_str = ws.to_string_lossy().to_string();
    let granted = worktrees_trust::grant_trusted_folder(
        &state,
        worktrees_trust::TrustFolderGrantRequest {
            path: ws_str.clone(),
            trust_level: FolderTrustLevel::Standard,
            label: Some("Repo".into()),
            granted_by: Some("test".into()),
        },
    )
    .map_err(|e| e.message)?;
    assert_eq!(granted.trust_level, FolderTrustLevel::Standard);
    assert_eq!(worktrees_trust::list_trusted_folders(&state).len(), 1);
    let check_ok = worktrees_trust::check_trusted_folder(
        &state,
        worktrees_trust::TrustFolderCheckRequest {
            path: ws_str.clone(),
            required_level: Some(FolderTrustLevel::Standard),
        },
    );
    assert!(check_ok.trusted);
    assert!(check_ok.entry.is_some());

    let rule = worktrees_trust::add_permission_rule(
        &state,
        worktrees_trust::AddPermissionRuleRequest {
            workspace_path: ws_str.clone(),
            kind: PermissionRuleKind::ShellPrefix,
            pattern: "cargo test".into(),
            note: Some("unit tests".into()),
        },
    )
    .map_err(|e| e.message)?;
    assert_eq!(
        worktrees_trust::list_permission_rules(&state, Some(&ws_str)).len(),
        1
    );
    assert!(worktrees_trust::remove_permission_rule(&state, &rule.id).map_err(|e| e.message)?);
    assert!(worktrees_trust::list_permission_rules(&state, Some(&ws_str)).is_empty());
    assert!(worktrees_trust::revoke_trusted_folder(&state, &ws_str).map_err(|e| e.message)?);
    let check_denied = worktrees_trust::check_trusted_folder(
        &state,
        worktrees_trust::TrustFolderCheckRequest {
            path: ws_str,
            required_level: Some(FolderTrustLevel::Standard),
        },
    );
    assert!(!check_denied.trusted);
    assert!(check_denied.error.is_some());
    Ok(())
}

#[tokio::test]
async fn service_error_with_json_body_preserves_http_409_payload_and_code_message()
-> Result<(), Box<dyn std::error::Error>> {
    let msg =
        "cannot remove worktree 'wt-1': occupied by 1 active run(s) and 0 active PTY session(s)";
    let expected = serde_json::json!({
        "code": "WORKTREE_IN_USE",
        "error": msg,
        "activeRunIds": ["run-42"],
        "activePtyIds": [],
        "worktreePath": "/tmp/repo/.fdbase-worktrees/wt-1",
    });
    let err = ServiceError::with_json_body(
        StatusCode::CONFLICT,
        "WORKTREE_IN_USE",
        msg,
        expected.clone(),
    );
    assert_eq!(
        err.clone().into_code_message(),
        ("WORKTREE_IN_USE".to_string(), msg.to_string())
    );

    let resp = err.into_response();
    assert_eq!(resp.status(), StatusCode::CONFLICT);
    let body_bytes = resp.into_body().collect().await?.to_bytes();
    let parsed: serde_json::Value = serde_json::from_slice(&body_bytes)?;
    assert_eq!(parsed, expected);
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn cleanup_worktree_reports_worktree_in_use_409_with_active_pty_ids()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempdir()?;
    let state = make_test_state(dir.path())?;
    let repo_dir = dir.path().join("repo");
    let wt_dir = repo_dir.join(WORKTREES_DIR_NAME).join("thread-busy");
    std::fs::create_dir_all(&wt_dir)?;

    let repo_str = repo_dir.to_string_lossy().to_string();
    worktrees_trust::grant_trusted_folder(
        &state,
        worktrees_trust::TrustFolderGrantRequest {
            path: repo_str.clone(),
            trust_level: FolderTrustLevel::Standard,
            label: Some("Repo".into()),
            granted_by: Some("test".into()),
        },
    )
    .map_err(|e| e.message)?;

    state.pty_manager.spawn(
        PtySpawnConfig {
            session_id: Some("pty-busy-1".into()),
            cwd: wt_dir.clone(),
            command: Some("/bin/sleep".into()),
            args: vec!["30".into()],
            cols: 80,
            rows: 24,
            env: HashMap::new(),
            worktree_id: Some("thread-busy".into()),
        },
        &state.folder_trust,
    )?;

    let result = worktrees_trust::cleanup_worktree(
        &state,
        worktrees_trust::WorktreeCleanupRequest {
            repo_root: repo_str,
            thread_id: "thread-busy".into(),
            force: false,
            delete_branch: false,
        },
    )
    .await;
    let _ = state.pty_manager.close("pty-busy-1");

    let err = match result {
        Err(e) => e,
        Ok(_) => return Err("expected WORKTREE_IN_USE 409 error".into()),
    };
    assert_eq!(err.status, StatusCode::CONFLICT);
    assert_eq!(err.code, "WORKTREE_IN_USE");
    let (code, message) = err.clone().into_code_message();
    assert_eq!(code, "WORKTREE_IN_USE");
    assert!(message.contains("occupied by 0 active run(s) and 1 active PTY session(s)"));

    let body = err
        .body
        .clone()
        .ok_or("expected custom JSON body on WORKTREE_IN_USE ServiceError")?;
    assert_eq!(body["code"], "WORKTREE_IN_USE");
    assert_eq!(body["activeRunIds"], serde_json::json!([]));
    assert_eq!(body["activePtyIds"], serde_json::json!(["pty-busy-1"]));
    assert!(
        body["worktreePath"]
            .as_str()
            .is_some_and(|p| p.ends_with("thread-busy"))
    );

    let resp = err.into_response();
    assert_eq!(resp.status(), StatusCode::CONFLICT);
    let resp_bytes = resp.into_body().collect().await?.to_bytes();
    let resp_json: serde_json::Value = serde_json::from_slice(&resp_bytes)?;
    assert_eq!(resp_json, body);
    Ok(())
}

#[tokio::test]
async fn zero_ipc_desktop_service_validates_voice_dispatch_and_serves_file_cache()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempdir()?;
    let state = make_test_state(dir.path())?;
    let dispatch = |transcript: &str, cwd: &str, engine: Option<&str>| {
        desktop::VoiceDictationDispatchRequest {
            transcript: transcript.to_string(),
            cwd: cwd.to_string(),
            engine: engine.map(ToString::to_string),
            thread_id: Some("thr-1".into()),
            model: Some(" gpt-x ".into()),
        }
    };

    // Input validation: empty transcript, oversized transcript, empty cwd -> 400.
    let empty =
        desktop::voice_dictation_dispatch(&state, dispatch("  \u{7}  ", "/tmp", None)).await;
    assert!(matches!(empty, Err(ref e) if e.status == StatusCode::BAD_REQUEST));
    let huge = "a".repeat(desktop::MAX_VOICE_TRANSCRIPT_BYTES + 1);
    let too_big = desktop::voice_dictation_dispatch(&state, dispatch(&huge, "/tmp", None)).await;
    assert!(matches!(too_big, Err(ref e) if e.status == StatusCode::BAD_REQUEST));
    let no_cwd = desktop::voice_dictation_dispatch(&state, dispatch("hello", "  ", None)).await;
    assert!(matches!(no_cwd, Err(ref e) if e.status == StatusCode::BAD_REQUEST));

    // Untrusted cwd is rejected with 403 before any event is emitted.
    let ws = dir.path().join("voice-ws");
    std::fs::create_dir_all(&ws)?;
    let ws_str = ws.to_string_lossy().to_string();
    let mut rx = state.events_tx.subscribe();
    let untrusted =
        desktop::voice_dictation_dispatch(&state, dispatch("hello", &ws_str, Some("claude"))).await;
    assert!(matches!(untrusted, Err(ref e) if e.status == StatusCode::FORBIDDEN));
    assert!(rx.try_recv().is_err());

    // Trusted cwd: invalid engine identifier -> 400; valid -> accepted payload + EdgeEvent.
    worktrees_trust::grant_trusted_folder(
        &state,
        worktrees_trust::TrustFolderGrantRequest {
            path: ws_str.clone(),
            trust_level: FolderTrustLevel::Standard,
            label: None,
            granted_by: Some("test".into()),
        },
    )
    .map_err(|e| e.message)?;
    let bad_engine =
        desktop::voice_dictation_dispatch(&state, dispatch("hello", &ws_str, Some("bad engine!")))
            .await;
    assert!(matches!(bad_engine, Err(ref e) if e.status == StatusCode::BAD_REQUEST));
    let ok =
        desktop::voice_dictation_dispatch(&state, dispatch("hello\tworld", &ws_str, Some("codex")))
            .await
            .map_err(|e| e.message)?;
    assert_eq!(ok["accepted"], true);
    assert_eq!(ok["engine"], "codex");
    assert_eq!(ok["prompt"], "hello\tworld");
    assert_eq!(ok["model"], "gpt-x");
    assert!(rx.try_recv().is_ok());

    // File cache resolves to `<data_dir>/file-cache` and is empty.
    let stats = desktop::file_cache_stats(&state, None)
        .await
        .map_err(|e| e.message)?;
    assert_eq!(stats.file_count, 0);
    let cleared = desktop::file_cache_clear(&state)
        .await
        .map_err(|e| e.message)?;
    assert!(cleared.ok);
    assert_eq!(cleared.cleared_files, 0);

    // Drop ingest against an unregistered server keeps the legacy 404 JSON contract.
    let missing = desktop::drop_ingest(
        &state,
        DesktopDropIngestRequest {
            server_id: "nope".into(),
            space_slug: "personal".into(),
            remote_prefix: None,
            files: Vec::new(),
            cookie_header: None,
            job_id: None,
            part_size_bytes: None,
        },
    )
    .await;
    let err = match missing {
        Err(e) => e,
        Ok(_) => return Err("expected SERVER_NOT_FOUND".into()),
    };
    assert_eq!(err.status, StatusCode::NOT_FOUND);
    assert_eq!(err.code, "SERVER_NOT_FOUND");
    assert_eq!(
        err.body,
        Some(serde_json::json!({ "ok": false, "errorCode": "SERVER_NOT_FOUND" }))
    );
    Ok(())
}

#[tokio::test]
async fn zero_ipc_probe_pair_service_rejects_invalid_origin_and_empty_pair_code()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempdir()?;
    let state = make_test_state(dir.path())?;

    let probe = probe_pair::probe_server(
        &state,
        ProbeServerRequest {
            url: "ftp://example.com".into(),
            server_id: None,
            pinned_cert_spki_sha256: None,
            timeout_ms: None,
        },
    )
    .await;
    assert_eq!(probe["ok"], false);
    assert_eq!(probe["reachable"], false);
    assert_eq!(probe["errorCode"], "INVALID_URL");

    let bad_url = probe_pair::preview_pair(
        &state,
        PreviewPairRequest {
            url: "https://user:pw@example.com".into(),
            code: "ABC".into(),
            server_id: None,
            pinned_cert_spki_sha256: None,
            timeout_ms: None,
        },
    )
    .await;
    assert_eq!(bad_url["previewError"], "INVALID_URL");

    let empty_code = probe_pair::preview_pair(
        &state,
        PreviewPairRequest {
            url: "https://example.com".into(),
            code: "   ".into(),
            server_id: None,
            pinned_cert_spki_sha256: None,
            timeout_ms: None,
        },
    )
    .await;
    assert_eq!(empty_code["previewError"], "INVALID_INPUT");
    Ok(())
}

#[tokio::test]
async fn zero_ipc_pty_shim_harness_mgmt_and_quick_ask_preserve_error_contracts()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempdir()?;
    let state = make_test_state(dir.path())?;

    // 1. Health & QuickAsk missing-server error contracts.
    let h = desktop::health(&state);
    assert_eq!(h["status"], "ok");
    assert_eq!(h["tls_provider"], "ring");
    let qa_stream = desktop::quick_ask_stream(
        &state,
        QuickAskStreamRequest {
            server_id: "missing-srv".into(),
            prompt: "hi".into(),
            run_id: None,
            conversation_id: None,
            space_id: None,
            steer: false,
            context: None,
            cookie_header: None,
        },
    )
    .await;
    assert!(!qa_stream.ok);
    assert_eq!(qa_stream.error_code.as_deref(), Some("NO_ACTIVE_SERVER"));
    let qa_clarify = desktop::quick_ask_clarify(
        &state,
        QuickAskClarifyRequest {
            server_id: "missing-srv".into(),
            run_id: "run-1".into(),
            question_id: "q-1".into(),
            answer: "yes".into(),
            option_id: None,
            cookie_header: None,
        },
    )
    .await;
    assert_eq!(qa_clarify["ok"], false);
    assert_eq!(qa_clarify["errorCode"], "NO_ACTIVE_SERVER");
    let qa_clear = desktop::quick_ask_clear(&state, "missing-srv").await;
    assert_eq!(qa_clear["cleared"], true);

    // 2. PTY input validation + Shim untrusted folder 403 JSON + missing session 404.
    let bad_b64 = pty_shim::pty_input(
        &state,
        "no-pty",
        pty_shim::PtyInputRequest {
            data_b64: Some("%%%not-base64%%%".into()),
            text: None,
        },
    );
    assert!(matches!(bad_b64, Err(ref e) if e.status == StatusCode::BAD_REQUEST));
    let missing_payload = pty_shim::pty_input(
        &state,
        "no-pty",
        pty_shim::PtyInputRequest {
            data_b64: None,
            text: None,
        },
    );
    assert!(matches!(missing_payload, Err(ref e) if e.status == StatusCode::BAD_REQUEST));

    let untrusted_dir = dir.path().join("untrusted-shim");
    std::fs::create_dir_all(&untrusted_dir)?;
    let shim_denied = pty_shim::shim_spawn(
        &state,
        pty_shim::ShimSpawnRequest {
            session_id: None,
            command: "echo".into(),
            args: Vec::new(),
            cwd: untrusted_dir.to_string_lossy().to_string(),
            env: std::collections::BTreeMap::new(),
            socket_path: None,
        },
    )
    .await;
    let err = match shim_denied {
        Err(e) => e,
        Ok(_) => return Err("expected FOLDER_UNTRUSTED 403".into()),
    };
    assert_eq!(err.status, StatusCode::FORBIDDEN);
    assert_eq!(err.code, "FOLDER_UNTRUSTED");
    assert_eq!(
        err.body.as_ref().and_then(|v| v.get("code")),
        Some(&serde_json::json!("FOLDER_UNTRUSTED"))
    );
    let missing_hitl = pty_shim::shim_resolve_hitl(
        &state,
        "no-shim",
        pty_shim::ShimResolveHitlRequest {
            request_id: "req-1".into(),
            decision: "approve".into(),
        },
    );
    assert!(matches!(missing_hitl, Err(ref e) if e.status == StatusCode::NOT_FOUND));
    let missing_sig = pty_shim::shim_signal(&state, "no-shim", ShimSignalKind::Terminate);
    assert!(matches!(missing_sig, Err(ref e) if e.status == StatusCode::NOT_FOUND));

    // 3. Harness management & background shell tail 404.
    let reg = harness_mgmt::harness_registry(&state)
        .await
        .map_err(|e| e.message)?;
    assert_eq!(reg["source"], "edge-registry");
    assert!(reg["agents"].is_array());
    let missing_tail =
        harness_mgmt::background_shell_tail("nonexistent-bg-task".into(), Some(1024)).await;
    assert!(matches!(missing_tail, Err(ref e) if e.status == StatusCode::NOT_FOUND));
    assert!(
        !harness_mgmt::delete_harness_agent(&state, "no-such-agent".into())
            .await
            .map_err(|e| e.message)?
    );
    Ok(())
}

#[tokio::test]
async fn zero_ipc_compute_supervisor_and_desktop_snapshot_enforce_security_guards()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempdir()?;
    let state = make_test_state(dir.path())?;

    // 1. Unbound server -> NODE_UNBOUND 400 with legacy JSON body.
    let unbound = compute_supervisor::set_node_enabled(&state, Some("srv-none".into()), true).await;
    let err = match unbound {
        Err(e) => e,
        Ok(_) => return Err("expected NODE_UNBOUND".into()),
    };
    assert_eq!(err.status, StatusCode::BAD_REQUEST);
    assert_eq!(err.code, "NODE_UNBOUND");
    assert_eq!(
        err.body.as_ref().and_then(|v| v.get("code")),
        Some(&serde_json::json!("NODE_UNBOUND"))
    );

    // 2. Bind empty token -> 400; bind plaintext non-loopback http:// -> INSECURE_ORIGIN on caps & enable.
    let bad_bind = compute_supervisor::bind_node(
        &state,
        BindNodeRequest {
            server_id: "srv-http".into(),
            server_url: Some("http://remote.example.com".into()),
            slug: "My Box".into(),
            node_token: "  ".into(),
            pinned_cert_spki_sha256: None,
        },
    )
    .await;
    assert!(matches!(bad_bind, Err(ref e) if e.status == StatusCode::BAD_REQUEST));

    let bound = compute_supervisor::bind_node(
        &state,
        BindNodeRequest {
            server_id: "srv-http".into(),
            server_url: Some("http://remote.example.com".into()),
            slug: "My Box".into(),
            node_token: "tok-123".into(),
            pinned_cert_spki_sha256: None,
        },
    )
    .await
    .map_err(|e| e.message)?;
    assert_eq!(bound["bound"], true);
    assert_eq!(bound["serverId"], "srv-http");

    let insecure_caps = compute_supervisor::set_capabilities(
        &state,
        SetCapabilitiesRequest {
            server_id: Some("srv-http".into()),
            local_cli_agents: Some(true),
            ..SetCapabilitiesRequest::default()
        },
    )
    .await;
    assert!(
        matches!(insecure_caps, Err(ref e) if e.status == StatusCode::BAD_REQUEST && e.code == "INSECURE_ORIGIN")
    );

    let insecure_enable =
        compute_supervisor::set_node_enabled(&state, Some("srv-http".into()), true).await;
    assert!(
        matches!(insecure_enable, Err(ref e) if e.status == StatusCode::BAD_REQUEST && e.code == "INSECURE_ORIGIN")
    );

    // 3. Disable stops cleanly and emits stopped payload; desktop_snapshot reflects bound=true, enabled=false.
    let stopped = compute_supervisor::set_node_enabled(&state, Some("srv-http".into()), false)
        .await
        .map_err(|e| e.message)?;
    assert_eq!(stopped["enabled"], false);
    assert_eq!(stopped["state"], "stopped");

    let snap = desktop::desktop_snapshot(&state, Some("srv-http")).await;
    assert!(snap.ok);
    assert!(snap.compute.bound);
    assert!(!snap.compute.enabled);
    assert_eq!(snap.compute.state, "stopped");
    Ok(())
}

#[tokio::test]
async fn zero_ipc_run_orchestrator_enforces_origin_trust_and_missing_run_contracts()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempdir()?;
    let state = make_test_state(dir.path())?;

    // 1. Insecure remote http:// workspace rejected with 403 INSECURE_ORIGIN on inspect/start.
    let _ = servers::add_server(
        &state,
        AddServerRequest {
            id: Some("srv-insec".into()),
            name: "Insecure".into(),
            url: "http://remote.example.com".into(),
            api_token: None,
            pinned_cert_spki_sha256: None,
        },
    )
    .await
    .map_err(|e| e.message)?;
    let insec_req: StartLocalRunRequest = serde_json::from_value(serde_json::json!({
        "serverId": "srv-insec",
        "runId": "run-insec-1",
        "engine": "claude",
        "prompt": "hi",
        "cwd": dir.path().to_string_lossy(),
    }))?;
    let insec_err = match run_orchestrator::inspect_effective_runtime(&state, &insec_req).await {
        Err(e) => e,
        Ok(_) => return Err("expected INSECURE_ORIGIN 403".into()),
    };
    assert_eq!(insec_err.status, StatusCode::FORBIDDEN);
    assert_eq!(insec_err.code, "INSECURE_ORIGIN");
    assert_eq!(
        insec_err.body.as_ref().and_then(|v| v.get("code")),
        Some(&serde_json::json!("INSECURE_ORIGIN"))
    );

    // 2. Disabled localCliAgents -> 403 TOOL_GROUP_DISABLED.
    let disabled_req: StartLocalRunRequest = serde_json::from_value(serde_json::json!({
        "runId": "run-disabled-1",
        "engine": "claude",
        "prompt": "hi",
        "cwd": dir.path().to_string_lossy(),
    }))?;
    let disabled_err = match run_orchestrator::start_local_run(&state, disabled_req).await {
        Err(e) => e,
        Ok(_) => return Err("expected TOOL_GROUP_DISABLED 403".into()),
    };
    assert_eq!(disabled_err.status, StatusCode::FORBIDDEN);
    assert_eq!(disabled_err.code, "TOOL_GROUP_DISABLED");

    // 3. Steer / permission on missing run -> 404; cancel on missing run -> Ok(false).
    let steer_missing = run_orchestrator::steer_local_run(
        &state,
        "no-such-run",
        SteerLocalRunRequest {
            prompt: "continue".into(),
            mode: Some("steer".into()),
            server_id: None,
        },
    )
    .await;
    assert!(matches!(steer_missing, Err(ref e) if e.status == StatusCode::NOT_FOUND));

    let perm_missing = run_orchestrator::respond_local_permission(
        &state,
        "no-such-run",
        RespondLocalPermissionRequest {
            request_id: "req-1".into(),
            decision: "allow_once".into(),
            reason: None,
            server_id: None,
        },
    )
    .await;
    assert!(matches!(perm_missing, Err(ref e) if e.status == StatusCode::NOT_FOUND));

    let cancelled = run_orchestrator::cancel_local_run(
        &state,
        "no-such-run",
        Some(CancelLocalRunRequest {
            reason: Some("test".into()),
            server_id: None,
        }),
    )
    .await
    .map_err(|e| e.message)?;
    assert!(!cancelled);
    Ok(())
}
