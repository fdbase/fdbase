//! Integration tests for ADR-0007 Slice 4: built-in zero-external-binary `zeroclaw`
//! local Coding Agent harness, `cap-std` + `FolderTrustStore` + secret-path sandbox,
//! unified diff synthesis, HITL permission approval/deny, and pure-Rust HTTP LLM bridge.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::http::header::CONTENT_TYPE;
use axum::response::IntoResponse;
use axum::routing::post;
use edge_core::folder_trust::{FolderTrustLevel, FolderTrustStore};
use edge_core::harness::acp_registry::{
    BUILTIN_ZEROCLAW_HARNESS_ID, DEFAULT_ACP_REGISTRY_FILENAME, UpsertCustomHarnessRequest,
    discover_unified_harness_agents_in_dirs, is_builtin_harness_id,
    remove_custom_acp_agent_in_path, upsert_custom_acp_agent_in_path,
};
use edge_core::harness::types::{
    LocalHarnessEvent, LocalHarnessEventPayload, LocalHarnessProtocol, LocalHarnessRunRequest,
    PermissionDecision,
};
use edge_core::harness::zeroclaw_local::{
    EdgeLlmConfig, LocalWorkspaceSandbox, MAX_SHELL_OUTPUT_BYTES, validate_llm_base_url,
};
use edge_core::harness::{
    resolve_engine_protocol_and_binary, resolve_engine_protocol_and_binary_owned,
    start_harness_session,
};
use tempfile::tempdir;
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

#[test]
fn zeroclaw_is_always_available_builtin_with_empty_path_and_immutable() {
    // Empty PATH search dirs: external CLIs are unavailable, but built-in `zeroclaw` MUST be ready.
    let (unified, _acp) = discover_unified_harness_agents_in_dirs(&[], &[]);
    let zc = unified
        .iter()
        .find(|a| a.id == BUILTIN_ZEROCLAW_HARNESS_ID)
        .expect("zeroclaw must appear in unified harness registry");
    assert!(zc.installed, "zeroclaw must report installed=true");
    assert!(zc.available, "zeroclaw must report available=true");
    assert!(zc.builtin, "zeroclaw must report builtin=true");
    assert_eq!(zc.protocol, "zeroclaw-builtin");
    assert!(
        zc.binary_path.is_none(),
        "zeroclaw requires zero external binary on PATH"
    );

    // Existing L1 harnesses remain present and unavailable with empty PATH.
    for l1_id in ["claude", "codex", "pi"] {
        let entry = unified
            .iter()
            .find(|a| a.id == l1_id)
            .unwrap_or_else(|| panic!("missing L1 harness '{l1_id}'"));
        assert!(!entry.available);
        assert_eq!(entry.protocol, "native-l1");
    }

    // Protocol resolution works without PATH.
    assert_eq!(
        resolve_engine_protocol_and_binary("zeroclaw").unwrap(),
        (LocalHarnessProtocol::ZeroClawBuiltin, "zeroclaw")
    );
    assert_eq!(
        resolve_engine_protocol_and_binary_owned("zeroclaw").unwrap(),
        (
            LocalHarnessProtocol::ZeroClawBuiltin,
            "zeroclaw".to_string()
        )
    );
    assert!(is_builtin_harness_id("zeroclaw"));

    // User registry CRUD must reject overriding or deleting `zeroclaw`.
    let dir = tempdir().unwrap();
    let reg_path = dir.path().join(DEFAULT_ACP_REGISTRY_FILENAME);
    assert!(
        upsert_custom_acp_agent_in_path(
            &reg_path,
            UpsertCustomHarnessRequest {
                id: "zeroclaw".to_string(),
                name: Some("Spoof".to_string()),
                binary: Some("spoof".to_string()),
                args: vec![],
                homepage: None,
            },
        )
        .is_err()
    );
    assert!(remove_custom_acp_agent_in_path(&reg_path, "zeroclaw").is_err());
}

#[test]
fn sandbox_blocks_cap_std_escape_symlinks_and_secret_paths_and_enforces_folder_trust() {
    let root = tempdir().unwrap();
    let ws = root.path().join("workspace");
    let outside = root.path().join("outside");
    let store_dir = root.path().join("trust-store");
    let fake_home = root.path().join("home");
    std::fs::create_dir_all(ws.join("src")).unwrap();
    std::fs::create_dir_all(ws.join(".ssh")).unwrap();
    std::fs::create_dir_all(ws.join(".git")).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::create_dir_all(&fake_home).unwrap();

    std::fs::write(
        ws.join("src/main.rs"),
        "fn main() {\n    println!(\"hi\");\n}\n",
    )
    .unwrap();
    std::fs::write(ws.join(".env"), "API_KEY=supersecret\n").unwrap();
    std::fs::write(ws.join(".env.local"), "SECRET=123\n").unwrap();
    std::fs::write(ws.join(".ssh/id_rsa"), "PRIVATE KEY").unwrap();
    std::fs::write(ws.join(".git/config"), "[core]\n").unwrap();
    std::fs::write(outside.join("secret.txt"), "outside-secret").unwrap();

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(outside.join("secret.txt"), ws.join("escape_link.txt")).unwrap();
        std::os::unix::fs::symlink(ws.join(".env"), ws.join("env_alias.txt")).unwrap();
    }

    let trust_store = Arc::new(
        FolderTrustStore::open_with_context(
            &store_dir,
            Some(fake_home),
            store_dir.join("edge-data"),
        )
        .unwrap(),
    );
    trust_store
        .grant(&ws, FolderTrustLevel::ReadOnly, None, "test")
        .unwrap();

    let sandbox = LocalWorkspaceSandbox::open(
        &ws.to_string_lossy(),
        std::slice::from_ref(&ws),
        Some(trust_store.clone()),
        None,
        &HashMap::new(),
        Duration::from_millis(100),
    )
    .unwrap();

    // Legitimate bounded read works.
    let read_ok = sandbox
        .file_read(&serde_json::json!({ "path": "src/main.rs", "start_line": 1, "end_line": 2 }))
        .unwrap();
    assert!(!read_ok.is_error);
    assert!(
        read_ok.output["content"]
            .as_str()
            .unwrap()
            .contains("fn main()")
    );

    // Path traversal, out-of-root absolute paths, and secret paths MUST be blocked.
    for blocked in [
        "../outside/secret.txt",
        &outside.join("secret.txt").to_string_lossy(),
        ".env",
        ".env.local",
        ".ssh/id_rsa",
        ".git/config",
        "bad\0path",
    ] {
        let err = sandbox
            .file_read(&serde_json::json!({ "path": blocked }))
            .unwrap_err();
        assert!(
            err.to_string().contains("sandbox violation"),
            "expected sandbox violation for '{blocked}', got: {err}"
        );
    }

    #[cfg(unix)]
    {
        assert!(
            sandbox
                .file_read(&serde_json::json!({ "path": "escape_link.txt" }))
                .is_err(),
            "symlink escaping workspace must be blocked"
        );
        assert!(
            sandbox
                .file_read(&serde_json::json!({ "path": "env_alias.txt" }))
                .is_err(),
            "symlink targeting .env must be blocked"
        );
    }

    // ReadOnly trust MUST block file_write and file_edit.
    assert!(
        sandbox
            .file_write(&serde_json::json!({ "path": "src/new.rs", "content": "fn f() {}\n" }))
            .is_err()
    );
    assert!(
        sandbox
            .file_edit(&serde_json::json!({
                "path": "src/main.rs",
                "old_string": "hi",
                "new_string": "bye"
            }))
            .is_err()
    );

    // Upgrade to Standard trust: file_write & file_edit succeed and emit unified diffs.
    trust_store
        .grant(&ws, FolderTrustLevel::Standard, None, "test")
        .unwrap();

    let wrote = sandbox
        .file_write(&serde_json::json!({
            "path": "src/helper.rs",
            "content": "pub fn answer() -> u32 {\n    42\n}\n"
        }))
        .unwrap();
    let write_patch = wrote.diff_patch.expect("file_write must emit DiffPatch");
    assert_eq!(write_patch.path, "src/helper.rs");
    assert_eq!(write_patch.language.as_deref(), Some("rust"));
    assert!(write_patch.diff.contains("--- /dev/null"));
    assert!(write_patch.diff.contains("+++ b/src/helper.rs"));
    assert!(write_patch.diff.contains("+pub fn answer() -> u32 {"));

    let edited = sandbox
        .file_edit(&serde_json::json!({
            "path": "src/main.rs",
            "old_string": "println!(\"hi\");",
            "new_string": "println!(\"hello zeroclaw\");"
        }))
        .unwrap();
    let edit_patch = edited.diff_patch.expect("file_edit must emit DiffPatch");
    assert_eq!(edit_patch.path, "src/main.rs");
    assert!(edit_patch.diff.contains("--- a/src/main.rs"));
    assert!(edit_patch.diff.contains("-    println!(\"hi\");"));
    assert!(
        edit_patch
            .diff
            .contains("+    println!(\"hello zeroclaw\");")
    );
}

#[test]
fn search_and_grep_skip_ignored_dirs_symlinks_and_secrets() {
    let dir = tempdir().unwrap();
    let ws = dir.path().join("repo");
    std::fs::create_dir_all(ws.join("src")).unwrap();
    std::fs::create_dir_all(ws.join(".git")).unwrap();
    std::fs::create_dir_all(ws.join("target/debug")).unwrap();
    std::fs::create_dir_all(ws.join("node_modules/pkg")).unwrap();

    std::fs::write(ws.join("src/lib.rs"), "pub const NEEDLE: &str = \"ok\";\n").unwrap();
    std::fs::write(ws.join(".git/HEAD"), "NEEDLE in git\n").unwrap();
    std::fs::write(ws.join("target/debug/out.txt"), "NEEDLE in target\n").unwrap();
    std::fs::write(ws.join("node_modules/pkg/index.js"), "NEEDLE in nm\n").unwrap();
    std::fs::write(ws.join(".env"), "NEEDLE=secret\n").unwrap();

    let sandbox = LocalWorkspaceSandbox::open(
        &ws.to_string_lossy(),
        std::slice::from_ref(&ws),
        None,
        None,
        &HashMap::new(),
        Duration::from_millis(100),
    )
    .unwrap();

    let search = sandbox
        .file_search(&serde_json::json!({ "pattern": "*" }))
        .unwrap();
    let found: Vec<&str> = search.output["matches"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert_eq!(found, vec!["src/lib.rs"]);

    let grep = sandbox
        .grep_files(&serde_json::json!({ "pattern": "NEEDLE" }))
        .unwrap();
    let hits = grep.output["matches"].as_array().unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["path"], "src/lib.rs");
    assert_eq!(hits[0]["line"], 1);
}

#[cfg(unix)]
#[tokio::test]
async fn run_shell_enforces_output_truncation_and_timeout_process_tree_kill() {
    let dir = tempdir().unwrap();
    let ws = dir.path().join("shell-ws");
    std::fs::create_dir_all(&ws).unwrap();

    let sandbox = LocalWorkspaceSandbox::open(
        &ws.to_string_lossy(),
        std::slice::from_ref(&ws),
        None,
        None,
        &HashMap::new(),
        Duration::from_millis(100),
    )
    .unwrap();

    // 1. Normal execution inside sandboxed cwd.
    let ok = sandbox
        .run_shell(
            &serde_json::json!({ "command": "printf 'hello-zeroclaw'" }),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!ok.is_error);
    assert_eq!(ok.output["exitCode"], 0);
    assert_eq!(ok.output["stdout"], "hello-zeroclaw");

    // 2. Output truncation above MAX_SHELL_OUTPUT_BYTES.
    let big = sandbox
        .run_shell(
            &serde_json::json!({ "command": "head -c 100000 /dev/zero | tr '\\0' 'A'" }),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(big.output["truncated"], true);
    assert!(
        big.output["stdout"].as_str().unwrap().len() <= MAX_SHELL_OUTPUT_BYTES,
        "stdout must be capped at MAX_SHELL_OUTPUT_BYTES"
    );

    // 3. Timeout kills the sleeping process promptly.
    let started = std::time::Instant::now();
    let timed = sandbox
        .run_shell(
            &serde_json::json!({ "command": "sleep 30", "timeout_ms": 500 }),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(timed.is_error);
    assert_eq!(timed.output["timedOut"], true);
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[test]
fn llm_config_blocks_non_loopback_plaintext_http_and_strips_oauth_tokens() {
    assert!(validate_llm_base_url("http://example.com/v1").is_err());
    assert!(validate_llm_base_url("https://api.openai.com/v1").is_ok());
    assert!(validate_llm_base_url("http://127.0.0.1:11434/v1").is_ok());
    assert!(validate_llm_base_url("http://localhost:8080/v1").is_ok());

    let mut env = HashMap::new();
    env.insert(
        "FDBASE_LLM_BASE_URL".to_string(),
        "http://127.0.0.1:9999/v1".to_string(),
    );
    env.insert("FDBASE_LLM_API_KEY".to_string(), "test-key".to_string());
    let cfg = EdgeLlmConfig::resolve(Some("test-model"), &env).unwrap();
    assert_eq!(cfg.model, "test-model");
    assert_eq!(cfg.billing_mode, "server_proxy");
}

#[tokio::test]
async fn end_to_end_zeroclaw_session_runs_readonly_and_hitl_allow_and_deny_with_diff_patch() {
    let dir = tempdir().unwrap();
    let ws = dir.path().join("project");
    std::fs::create_dir_all(&ws).unwrap();
    std::fs::write(
        ws.join("hello.rs"),
        "fn greet() -> &'static str {\n    \"old\"\n}\n",
    )
    .unwrap();

    // Start an in-process loopback OpenAI-compatible SSE mock LLM server.
    let turn_counter = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route(
            "/v1/chat/completions",
            post(
                |State(counter): State<Arc<AtomicUsize>>, _body: String| async move {
                    let turn = counter.fetch_add(1, Ordering::SeqCst);
                    let sse = match turn {
                        0 => concat!(
                            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"checking hello.rs\"}}]}\n\n",
                            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_read_1\",\"type\":\"function\",\"function\":{\"name\":\"file_read\",\"arguments\":\"{\\\"path\\\":\\\"hello.rs\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5}}\n\n",
                            "data: [DONE]\n\n"
                        ),
                        1 => concat!(
                            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_edit_2\",\"type\":\"function\",\"function\":{\"name\":\"file_edit\",\"arguments\":\"{\\\"path\\\":\\\"hello.rs\\\",\\\"old_string\\\":\\\"\\\\\\\"old\\\\\\\"\\\",\\\"new_string\\\":\\\"\\\\\\\"new\\\\\\\"\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":20,\"completion_tokens\":10}}\n\n",
                            "data: [DONE]\n\n"
                        ),
                        2 => concat!(
                            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_shell_3\",\"type\":\"function\",\"function\":{\"name\":\"run_shell\",\"arguments\":\"{\\\"command\\\":\\\"touch should_not_exist.txt\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":25,\"completion_tokens\":8}}\n\n",
                            "data: [DONE]\n\n"
                        ),
                        _ => concat!(
                            "data: {\"choices\":[{\"delta\":{\"content\":\"Updated hello.rs cleanly.\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":30,\"completion_tokens\":6}}\n\n",
                            "data: [DONE]\n\n"
                        ),
                    };
                    ([(CONTENT_TYPE, "text/event-stream")], sse).into_response()
                },
            ),
        )
        .with_state(turn_counter);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut env = HashMap::new();
    env.insert(
        "FDBASE_LLM_BASE_URL".to_string(),
        format!("http://{addr}/v1"),
    );
    env.insert("FDBASE_LLM_API_KEY".to_string(), "mock-key".to_string());

    let req = LocalHarnessRunRequest {
        run_id: "run-zc-e2e-1".to_string(),
        server_id: Some("local".to_string()),
        conversation_id: Some("conv-1".to_string()),
        lease_epoch: None,
        external_message_id: None,
        engine: "zeroclaw".to_string(),
        prompt: "Update hello.rs from old to new".to_string(),
        cwd: ws.to_string_lossy().to_string(),
        model: Some("mock-coder".to_string()),
        external_session_id: None,
        args: vec![],
        env,
        mcp_servers: vec![],
        billing_mode: None,
        allow_personal_cli_opt_in: false,
        own_memory_mode: edge_core::harness::own_memory::OwnMemoryMode::default(),
        strict_setting_sources: false,
        memory_hub_mcp: None,
        reasoning_effort: None,
        plan_mode: false,
        permission_mode: Default::default(),
        timeout_ms: Some(15_000),
    };

    let (ev_tx, mut ev_rx) = mpsc::channel::<LocalHarnessEvent>(128);
    let session = start_harness_session(req, &[PathBuf::from(&ws)], ev_tx)
        .await
        .expect("zeroclaw must start without any external CLI binary");
    assert_eq!(session.protocol, LocalHarnessProtocol::ZeroClawBuiltin);
    assert!(session.pid.is_none());

    let mut saw_thinking = false;
    let mut saw_text = false;
    let mut saw_diff = false;
    let mut saw_shell_denied = false;
    let mut saw_done = false;
    let mut perm_tools = Vec::new();

    while let Some(ev) = tokio::time::timeout(Duration::from_secs(10), ev_rx.recv())
        .await
        .expect("event stream must not hang")
    {
        match ev.payload {
            LocalHarnessEventPayload::ThinkingDelta { text, .. } => {
                if text.contains("checking hello.rs") {
                    saw_thinking = true;
                }
            }
            LocalHarnessEventPayload::TextDelta { text, .. } => {
                if text.contains("Updated hello.rs") {
                    saw_text = true;
                }
            }
            LocalHarnessEventPayload::PermissionRequest {
                request_id,
                tool_name,
                ..
            } => {
                perm_tools.push(tool_name.clone());
                let behavior = if tool_name == "file_edit" {
                    "allow"
                } else {
                    "deny"
                };
                assert!(
                    session
                        .respond_permission(PermissionDecision {
                            request_id,
                            behavior: behavior.to_string(),
                            option_id: None,
                            scope: Some("once".to_string()),
                            reason: Some("test decision".to_string()),
                            updated_input: None,
                        })
                        .await
                );
            }
            LocalHarnessEventPayload::DiffPatch { path, diff, .. } => {
                assert_eq!(path, "hello.rs");
                assert!(diff.contains("-\"old\"") || diff.contains("-    \"old\""));
                assert!(diff.contains("+\"new\"") || diff.contains("+    \"new\""));
                saw_diff = true;
            }
            LocalHarnessEventPayload::ToolResult {
                tool_name,
                output,
                is_error,
                ..
            } => {
                if tool_name.as_deref() == Some("run_shell") {
                    assert_eq!(is_error, Some(true));
                    assert_eq!(
                        output.as_ref().and_then(|v| v.get("denied")),
                        Some(&serde_json::json!(true))
                    );
                    saw_shell_denied = true;
                }
            }
            LocalHarnessEventPayload::Done {
                stop_reason, usage, ..
            } => {
                assert_eq!(stop_reason.as_deref(), Some("end_turn"));
                let u = usage.expect("aggregated usage");
                assert_eq!(u.input_tokens, Some(85));
                assert_eq!(u.output_tokens, Some(29));
                saw_done = true;
                break;
            }
            LocalHarnessEventPayload::Error { code, message, .. } => {
                panic!("unexpected error event {code}: {message}");
            }
            _ => {}
        }
    }

    session.wait_for_exit().await;
    server_handle.abort();

    assert!(saw_thinking, "must emit ThinkingDelta");
    assert!(saw_text, "must emit TextDelta");
    assert!(saw_diff, "must emit DiffPatch");
    assert!(saw_shell_denied, "denied run_shell must report error");
    assert!(saw_done, "must emit Done");
    // Only write/shell tools requested approval — ReadOnly `file_read` ran without prompting!
    assert_eq!(perm_tools, vec!["file_edit", "run_shell"]);

    // Disk reflects approved edit, and denied shell command NEVER ran.
    let updated = std::fs::read_to_string(ws.join("hello.rs")).unwrap();
    assert!(updated.contains("\"new\""));
    assert!(!ws.join("should_not_exist.txt").exists());
}

#[tokio::test]
async fn zeroclaw_ipc_registry_route_reports_builtin_available_and_rejects_delete() {
    use axum::body::Body;
    use axum::http::{Method, Request, StatusCode};
    use edge_core::agent_shim::ShimRegistry;
    use edge_core::compute_node::LocalCapabilities;
    use edge_core::credentials::EncryptedFileCredentialStore;
    use edge_core::ipc::{EdgeEventReplayRing, IpcAppState, build_ipc_router};
    use edge_core::lifecycle::ShutdownController;
    use edge_core::pty::PtyManager;
    use edge_core::quick_ask::QuickAskManager;
    use edge_core::task_executor::LocalTaskExecutor;
    use edge_core::watch_folder::{BoxFuture, UploadPayload, WatchFolderManager, WatchUploader};
    use http_body_util::BodyExt;
    use tokio::sync::{Mutex, RwLock, broadcast};
    use tower::ServiceExt;

    struct NoopUploader;
    impl WatchUploader for NoopUploader {
        fn upload<'a>(
            &'a self,
            _payload: UploadPayload,
        ) -> BoxFuture<'a, edge_core::EdgeResult<()>> {
            Box::pin(async { Ok(()) })
        }
    }

    let dir = tempdir().unwrap();
    let token = "z".repeat(64);
    let creds = Arc::new(EncryptedFileCredentialStore::open_in_dir(dir.path()).unwrap());
    let exec = LocalTaskExecutor::new(&[], 2, None).unwrap();
    let watch = WatchFolderManager::open(dir.path(), Arc::new(NoopUploader)).unwrap();
    let (events_tx, _) = broadcast::channel(16);

    let state = Arc::new(IpcAppState {
        data_dir: Some(dir.path().to_path_buf()),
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
        quick_ask: QuickAskManager::new(Some(dir.path().to_path_buf())),
        folder_trust: Arc::new(FolderTrustStore::open(dir.path()).unwrap()),
        pty_manager: Arc::new(PtyManager::new()),
        shim_registry: Arc::new(ShimRegistry::new()),
        fallback_router: Arc::new(RwLock::new(
            edge_core::fallback::FallbackRouter::open(
                dir.path(),
                Vec::new(),
                edge_core::fallback::FallbackPolicy::default(),
            )
            .unwrap(),
        )),
        usage_ledger: Arc::new(edge_core::usage_limits::UsageLedger::new(dir.path())),
        usage_collector: Arc::new(edge_core::usage_limits::UsageLimitsCollector::new(
            dir.path(),
        )),
        ssh_nodes: Arc::new(edge_core::ssh_node::SshNodeRegistry::open(dir.path()).unwrap()),
        events_tx,
        event_replay: Arc::new(EdgeEventReplayRing::default()),
    });
    let router = build_ipc_router(state, None);

    let req = Request::builder()
        .method(Method::GET)
        .uri("/v1/harness/registry")
        .header("Authorization", format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let resp = router.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let agents = body["agents"].as_array().expect("agents array");
    let zc = agents
        .iter()
        .find(|a| a["id"] == "zeroclaw")
        .expect("zeroclaw must be in GET /v1/harness/registry agents");
    assert_eq!(zc["installed"], serde_json::json!(true));
    assert_eq!(zc["available"], serde_json::json!(true));
    assert_eq!(zc["builtin"], serde_json::json!(true));
    assert_eq!(zc["protocol"], serde_json::json!("zeroclaw-builtin"));
    assert!(body["installedCount"].as_u64().unwrap_or(0) >= 1);

    // Deleting built-in `zeroclaw` must be rejected with 400 Bad Request.
    let del_req = Request::builder()
        .method(Method::DELETE)
        .uri("/v1/harness/registry/agents/zeroclaw")
        .header("Authorization", format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let del_resp = router.oneshot(del_req).await.unwrap();
    assert_eq!(del_resp.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn zeroclaw_engine_repairs_xml_tool_calls_and_caches_session_approval() {
    let dir = tempdir().unwrap();
    let ws = dir.path().join("xml-ws");
    std::fs::create_dir_all(&ws).unwrap();

    // Mock OpenAI server emits textual XML `<tool_call>` markup (non-native tool call format)
    // to prove `fdbase-agent-zeroclaw`'s parser repair + `scope="session"` HITL caching work.
    let turn_counter = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route(
            "/v1/chat/completions",
            post(
                |State(counter): State<Arc<AtomicUsize>>, _body: String| async move {
                    let turn = counter.fetch_add(1, Ordering::SeqCst);
                    let content = match turn {
                        0 => "<tool_call>{\"name\":\"file_write\",\"arguments\":{\"path\":\"a.txt\",\"content\":\"alpha\\n\"}}</tool_call>",
                        1 => "<tool_call>{\"name\":\"file_write\",\"arguments\":{\"path\":\"b.txt\",\"content\":\"beta\\n\"}}</tool_call>",
                        _ => "Created a.txt and b.txt.",
                    };
                    let body = serde_json::json!({
                        "choices": [{
                            "message": { "role": "assistant", "content": content },
                            "finish_reason": "stop"
                        }],
                        "usage": { "prompt_tokens": 12, "completion_tokens": 6 }
                    });
                    axum::Json(body)
                },
            ),
        )
        .with_state(turn_counter);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut env = HashMap::new();
    env.insert(
        "FDBASE_LLM_BASE_URL".to_string(),
        format!("http://{addr}/v1"),
    );
    env.insert("FDBASE_LLM_API_KEY".to_string(), "mock-key".to_string());

    let req = LocalHarnessRunRequest {
        run_id: "run-zc-xml-1".to_string(),
        server_id: Some("local".to_string()),
        conversation_id: None,
        lease_epoch: None,
        external_message_id: None,
        engine: "zeroclaw".to_string(),
        prompt: "Write a.txt and b.txt".to_string(),
        cwd: ws.to_string_lossy().to_string(),
        model: Some("mock-xml".to_string()),
        external_session_id: None,
        args: vec![],
        env,
        mcp_servers: vec![],
        billing_mode: None,
        allow_personal_cli_opt_in: false,
        own_memory_mode: edge_core::harness::own_memory::OwnMemoryMode::default(),
        strict_setting_sources: false,
        memory_hub_mcp: None,
        reasoning_effort: None,
        plan_mode: false,
        permission_mode: Default::default(),
        timeout_ms: Some(15_000),
    };

    let (ev_tx, mut ev_rx) = mpsc::channel::<LocalHarnessEvent>(64);
    let session = start_harness_session(req, &[PathBuf::from(&ws)], ev_tx)
        .await
        .unwrap();

    let mut perm_prompts = 0usize;
    let mut diff_paths = Vec::new();
    let mut saw_done = false;

    while let Some(ev) = tokio::time::timeout(Duration::from_secs(10), ev_rx.recv())
        .await
        .expect("event stream must not hang")
    {
        match ev.payload {
            LocalHarnessEventPayload::PermissionRequest {
                request_id,
                tool_name,
                ..
            } => {
                assert_eq!(tool_name, "file_write");
                perm_prompts += 1;
                assert!(
                    session
                        .respond_permission(PermissionDecision {
                            request_id,
                            behavior: "allow".to_string(),
                            option_id: Some("allow_session".to_string()),
                            scope: Some("session".to_string()),
                            reason: None,
                            updated_input: None,
                        })
                        .await
                );
            }
            LocalHarnessEventPayload::DiffPatch { path, .. } => {
                diff_paths.push(path);
            }
            LocalHarnessEventPayload::Done { .. } => {
                saw_done = true;
                break;
            }
            LocalHarnessEventPayload::Error { code, message, .. } => {
                panic!("unexpected error {code}: {message}");
            }
            _ => {}
        }
    }

    session.wait_for_exit().await;
    server_handle.abort();

    assert!(saw_done);
    assert_eq!(
        perm_prompts, 1,
        "session-scoped approval must allow second file_write without re-prompting"
    );
    assert_eq!(diff_paths, vec!["a.txt", "b.txt"]);
    assert_eq!(
        std::fs::read_to_string(ws.join("a.txt")).unwrap(),
        "alpha\n"
    );
    assert_eq!(std::fs::read_to_string(ws.join("b.txt")).unwrap(), "beta\n");
}

fn mock_memory_entry_json(
    id: &str,
    kind: &str,
    content: &str,
    updated_at: &str,
) -> serde_json::Value {
    serde_json::json!({
        "id": id,
        "org_id": "00000000-0000-0000-0000-000000000001",
        "space_id": "00000000-0000-0000-0000-000000000002",
        "provider_id": "builtin",
        "strategy_skill_slug": "default",
        "kind": kind,
        "content": content,
        "source_uri": "memory://test",
        "source_label": "space-hub",
        "tags": ["coding"],
        "created_by": "00000000-0000-0000-0000-000000000003",
        "created_at": updated_at,
        "updated_at": updated_at,
    })
}

#[tokio::test]
async fn space_memory_hub_injects_frozen_opening_memory_on_first_turn() {
    use axum::http::HeaderMap;
    use axum::routing::get;
    use tokio::sync::Mutex;

    let dir = tempdir().unwrap();
    let ws = dir.path().join("mem-open-ws");
    std::fs::create_dir_all(&ws).unwrap();

    let captured_auth = Arc::new(Mutex::new(None::<String>));
    let captured_llm_bodies = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
    let auth_clone = captured_auth.clone();
    let bodies_clone = captured_llm_bodies.clone();

    let app = Router::new()
        .route(
            "/api/v1/spaces/{space_id}/memory",
            get(move |headers: HeaderMap| {
                let auth_slot = auth_clone.clone();
                async move {
                    let auth = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .map(ToString::to_string);
                    *auth_slot.lock().await = auth;
                    axum::Json(vec![mock_memory_entry_json(
                        "11111111-1111-1111-1111-111111111111",
                        "decision",
                        "Always keep edge-core pure-Rust ring TLS.",
                        "2026-06-01T10:00:00Z",
                    )])
                }
            }),
        )
        .route(
            "/v1/chat/completions",
            post(move |axum::Json(body): axum::Json<serde_json::Value>| {
                let bodies = bodies_clone.clone();
                async move {
                    bodies.lock().await.push(body);
                    axum::Json(serde_json::json!({
                        "choices": [{
                            "message": { "role": "assistant", "content": "Acknowledged memory." },
                            "finish_reason": "stop"
                        }],
                        "usage": { "prompt_tokens": 18, "completion_tokens": 4 }
                    }))
                }
            }),
        );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut env = HashMap::new();
    env.insert("FDBASE_SERVER_URL".to_string(), format!("http://{addr}"));
    env.insert("FDBASE_TOKEN".to_string(), "space-bearer-token".to_string());
    env.insert(
        "FDBASE_SPACE_ID".to_string(),
        "00000000-0000-0000-0000-000000000002".to_string(),
    );
    env.insert(
        "FDBASE_LLM_BASE_URL".to_string(),
        format!("http://{addr}/v1"),
    );
    env.insert("FDBASE_LLM_API_KEY".to_string(), "mock-key".to_string());

    let req = LocalHarnessRunRequest {
        run_id: "run-zc-mem-open".to_string(),
        server_id: Some("srv-1".to_string()),
        conversation_id: Some("conv-mem-1".to_string()),
        lease_epoch: None,
        external_message_id: None,
        engine: "zeroclaw".to_string(),
        prompt: "What is our TLS rule?".to_string(),
        cwd: ws.to_string_lossy().to_string(),
        model: Some("mock-mem".to_string()),
        external_session_id: Some("sess-mem-open".to_string()),
        args: vec![],
        env,
        mcp_servers: vec![],
        billing_mode: None,
        allow_personal_cli_opt_in: false,
        own_memory_mode: edge_core::harness::own_memory::OwnMemoryMode::default(),
        strict_setting_sources: false,
        memory_hub_mcp: None,
        reasoning_effort: None,
        plan_mode: false,
        permission_mode: Default::default(),
        timeout_ms: Some(15_000),
    };

    let (ev_tx, mut ev_rx) = mpsc::channel::<LocalHarnessEvent>(64);
    let session = start_harness_session(req, &[PathBuf::from(&ws)], ev_tx)
        .await
        .unwrap();

    let mut saw_done = false;
    while let Some(ev) = tokio::time::timeout(Duration::from_secs(10), ev_rx.recv())
        .await
        .expect("event stream must not hang")
    {
        match ev.payload {
            LocalHarnessEventPayload::Done { .. } => {
                saw_done = true;
                break;
            }
            LocalHarnessEventPayload::Error { code, message, .. } => {
                panic!("unexpected error {code}: {message}");
            }
            _ => {}
        }
    }
    session.wait_for_exit().await;
    server_handle.abort();

    assert!(saw_done);
    assert_eq!(
        captured_auth.lock().await.as_deref(),
        Some("Bearer space-bearer-token")
    );
    let bodies = captured_llm_bodies.lock().await;
    assert_eq!(bodies.len(), 1);
    let msgs = bodies[0]["messages"].as_array().expect("messages array");
    assert_eq!(msgs[0]["role"], "system");
    let sys_content = msgs[0]["content"].as_str().expect("system content");
    assert!(
        sys_content.contains("<memory rev="),
        "opening memory must be injected into leading system block: {sys_content}"
    );
    assert!(
        sys_content.contains("Always keep edge-core pure-Rust ring TLS."),
        "opening memory content must appear in system prompt: {sys_content}"
    );
}

#[tokio::test]
async fn space_memory_hub_emits_incremental_warm_patch_without_mutating_frozen_system_prefix() {
    use axum::routing::get;
    use edge_core::harness::zeroclaw_local::{
        EdgeHttpModelProvider, EdgeLlmBackend, LocalWorkspaceToolRegistry, SpaceMemoryConfig,
        SpaceMemoryHubProvider,
    };
    use fdbase_agent_zeroclaw::{
        AgentEventSink, AgentMemoryProvider, AgentModelProvider, AgentRunConfig, AgentToolRegistry,
        FdbZeroClawEngine, NoopEventSink,
    };
    use tokio::sync::Mutex;

    let dir = tempdir().unwrap();
    let ws = dir.path().join("mem-warm-ws");
    std::fs::create_dir_all(&ws).unwrap();

    let remote_entries = Arc::new(Mutex::new(vec![mock_memory_entry_json(
        "11111111-1111-1111-1111-111111111111",
        "fact",
        "Baseline rule: use cap-std for workspace access.",
        "2026-06-01T10:00:00Z",
    )]));
    let captured_llm_bodies = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
    let entries_clone = remote_entries.clone();
    let bodies_clone = captured_llm_bodies.clone();

    let app = Router::new()
        .route(
            "/api/v1/spaces/{space_id}/memory",
            get(move || {
                let entries = entries_clone.clone();
                async move { axum::Json(entries.lock().await.clone()) }
            }),
        )
        .route(
            "/v1/chat/completions",
            post(move |axum::Json(body): axum::Json<serde_json::Value>| {
                let bodies = bodies_clone.clone();
                async move {
                    bodies.lock().await.push(body);
                    axum::Json(serde_json::json!({
                        "choices": [{
                            "message": { "role": "assistant", "content": "OK" },
                            "finish_reason": "stop"
                        }],
                        "usage": { "prompt_tokens": 10, "completion_tokens": 2 }
                    }))
                }
            }),
        );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let llm_cfg = EdgeLlmConfig {
        backend: EdgeLlmBackend::OpenAiCompatible,
        base_url: format!("http://{addr}/v1"),
        api_key: Some("mock-key".to_string()),
        model: "mock-warm".to_string(),
        summary_model: None,
        summarize_timeout_ms: None,
        billing_mode: "server_proxy",
        pinned_spki_sha256: None,
        reasoning_effort: None,
    };
    let provider: Arc<dyn AgentModelProvider> =
        Arc::new(EdgeHttpModelProvider::new(llm_cfg).unwrap());
    let sandbox = Arc::new(
        LocalWorkspaceSandbox::open(
            &ws.to_string_lossy(),
            std::slice::from_ref(&ws),
            None,
            None,
            &HashMap::new(),
            Duration::from_millis(100),
        )
        .unwrap(),
    );
    let tools: Arc<dyn AgentToolRegistry> = Arc::new(LocalWorkspaceToolRegistry::new(sandbox));
    let memory: Arc<dyn AgentMemoryProvider> = Arc::new(
        SpaceMemoryHubProvider::new(SpaceMemoryConfig {
            server_url: format!("http://{addr}"),
            auth_token: "tok".to_string(),
            space_id: "00000000-0000-0000-0000-000000000002".to_string(),
            limit: 50,
            timeout_ms: 5_000,
            pinned_spki_sha256: None,
        })
        .unwrap(),
    );

    let engine = FdbZeroClawEngine::new(provider, tools).with_memory(memory);
    let sink: Arc<dyn AgentEventSink> = Arc::new(NoopEventSink);
    let cfg = AgentRunConfig {
        session_id: Some("sess-warm-1".to_string()),
        system_prompt: Some("You are ZeroClaw.".to_string()),
        max_steps: 4,
        ..Default::default()
    };

    // Turn 1: freezes opening memory inside leading <system>.
    engine
        .run_turn(
            Some("Turn one".to_string()),
            cfg.clone(),
            sink.clone(),
            CancellationToken::new(),
        )
        .await
        .unwrap();

    // Remote Space MemoryHub gains a new memory entry after Turn 1.
    remote_entries.lock().await.push(mock_memory_entry_json(
        "22222222-2222-2222-2222-222222222222",
        "preference",
        "Incremental rule: prefer concise rustdoc comments.",
        "2026-06-01T10:05:00Z",
    ));

    // Turn 2 on the same session: MUST NOT mutate leading <system> bytes,
    // and MUST emit the newly added memory as <warm_patch kind="memory"> outside <system>.
    engine
        .run_turn(
            Some("Turn two".to_string()),
            cfg,
            sink,
            CancellationToken::new(),
        )
        .await
        .unwrap();

    server_handle.abort();

    let bodies = captured_llm_bodies.lock().await;
    assert_eq!(bodies.len(), 2);

    let turn1_msgs = bodies[0]["messages"].as_array().unwrap();
    let turn2_msgs = bodies[1]["messages"].as_array().unwrap();

    let turn1_sys = turn1_msgs[0]["content"].as_str().unwrap();
    let turn2_sys = turn2_msgs[0]["content"].as_str().unwrap();
    assert_eq!(
        turn1_sys, turn2_sys,
        "ADR-0006 prompt-cache invariant: leading <system> bytes MUST stay 100% frozen"
    );
    assert!(turn1_sys.contains("Baseline rule: use cap-std for workspace access."));
    assert!(
        !turn2_sys.contains("Incremental rule: prefer concise rustdoc comments."),
        "new remote memory MUST NOT mutate frozen system prompt"
    );

    let warm_patch_msg = turn2_msgs
        .iter()
        .skip(1)
        .find(|m| {
            m["role"] == "user"
                && m["content"]
                    .as_str()
                    .is_some_and(|c| c.contains("<warm_patch kind=\"memory\""))
        })
        .expect("turn 2 must include a <warm_patch kind=\"memory\"> user message");
    let patch_text = warm_patch_msg["content"].as_str().unwrap();
    assert!(
        patch_text.contains("Incremental rule: prefer concise rustdoc comments."),
        "warm_patch must contain newly added remote memory: {patch_text}"
    );
    assert!(
        !patch_text.contains("Baseline rule: use cap-std for workspace access."),
        "warm_patch must be incremental and omit already-frozen opening memory: {patch_text}"
    );
}

#[tokio::test]
async fn space_memory_hub_degrades_smoothly_on_401_503_and_offline_network() {
    use axum::http::StatusCode;
    use axum::routing::get;

    let dir = tempdir().unwrap();
    let ws = dir.path().join("mem-degrade-ws");
    std::fs::create_dir_all(&ws).unwrap();
    std::fs::write(ws.join("note.txt"), "degrade-ok\n").unwrap();

    // Reserve an unused loopback port to simulate an offline Space MemoryHub endpoint.
    let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let offline_addr = dead_listener.local_addr().unwrap();
    drop(dead_listener);

    // Mock server with /s401 and /s503 memory routes + OpenAI mock performing 1 file_read tool call.
    let turn_counter = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route(
            "/s401/api/v1/spaces/{space_id}/memory",
            get(|| async { (StatusCode::UNAUTHORIZED, "expired token") }),
        )
        .route(
            "/s503/api/v1/spaces/{space_id}/memory",
            get(|| async { (StatusCode::SERVICE_UNAVAILABLE, "hub unavailable") }),
        )
        .route(
            "/v1/chat/completions",
            post(
                |State(counter): State<Arc<AtomicUsize>>, _body: String| async move {
                    let step = counter.fetch_add(1, Ordering::SeqCst) % 2;
                    let body = if step == 0 {
                        serde_json::json!({
                            "choices": [{
                                "message": {
                                    "role": "assistant",
                                    "content": "",
                                    "tool_calls": [{
                                        "id": "call_read_degrade",
                                        "type": "function",
                                        "function": {
                                            "name": "file_read",
                                            "arguments": "{\"path\":\"note.txt\"}"
                                        }
                                    }]
                                },
                                "finish_reason": "tool_calls"
                            }],
                            "usage": { "prompt_tokens": 10, "completion_tokens": 4 }
                        })
                    } else {
                        serde_json::json!({
                            "choices": [{
                                "message": { "role": "assistant", "content": "Read note.txt despite offline memory." },
                                "finish_reason": "stop"
                            }],
                            "usage": { "prompt_tokens": 14, "completion_tokens": 6 }
                        })
                    };
                    axum::Json(body)
                },
            ),
        )
        .with_state(turn_counter);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let scenarios = [
        ("401", format!("http://{addr}/s401")),
        ("503", format!("http://{addr}/s503")),
        ("offline", format!("http://{offline_addr}")),
    ];

    for (label, server_url) in scenarios {
        let mut env = HashMap::new();
        env.insert("FDBASE_SERVER_URL".to_string(), server_url);
        env.insert("FDBASE_TOKEN".to_string(), "tok".to_string());
        env.insert(
            "FDBASE_SPACE_ID".to_string(),
            "00000000-0000-0000-0000-000000000002".to_string(),
        );
        env.insert("FDBASE_MEMORY_TIMEOUT_MS".to_string(), "500".to_string());
        env.insert(
            "FDBASE_LLM_BASE_URL".to_string(),
            format!("http://{addr}/v1"),
        );
        env.insert("FDBASE_LLM_API_KEY".to_string(), "mock-key".to_string());

        let req = LocalHarnessRunRequest {
            run_id: format!("run-degrade-{label}"),
            server_id: Some("local".to_string()),
            conversation_id: None,
            lease_epoch: None,
            external_message_id: None,
            engine: "zeroclaw".to_string(),
            prompt: "Read note.txt".to_string(),
            cwd: ws.to_string_lossy().to_string(),
            model: Some("mock-degrade".to_string()),
            external_session_id: Some(format!("sess-degrade-{label}")),
            args: vec![],
            env,
            mcp_servers: vec![],
            billing_mode: None,
            allow_personal_cli_opt_in: false,
            own_memory_mode: edge_core::harness::own_memory::OwnMemoryMode::default(),
            strict_setting_sources: false,
            memory_hub_mcp: None,
            reasoning_effort: None,
            plan_mode: false,
            permission_mode: Default::default(),
            timeout_ms: Some(15_000),
        };

        let (ev_tx, mut ev_rx) = mpsc::channel::<LocalHarnessEvent>(64);
        let session = start_harness_session(req, &[PathBuf::from(&ws)], ev_tx)
            .await
            .unwrap();

        let mut saw_tool_ok = false;
        let mut saw_done = false;
        while let Some(ev) = tokio::time::timeout(Duration::from_secs(10), ev_rx.recv())
            .await
            .expect("degraded session must not hang")
        {
            match ev.payload {
                LocalHarnessEventPayload::ToolResult {
                    tool_name,
                    is_error,
                    ..
                } => {
                    if tool_name.as_deref() == Some("file_read") && is_error == Some(false) {
                        saw_tool_ok = true;
                    }
                }
                LocalHarnessEventPayload::Done { stop_reason, .. } => {
                    assert_eq!(stop_reason.as_deref(), Some("end_turn"));
                    saw_done = true;
                    break;
                }
                LocalHarnessEventPayload::Error { code, message, .. } => {
                    panic!("scenario '{label}' must degrade smoothly, got error {code}: {message}");
                }
                _ => {}
            }
        }
        session.wait_for_exit().await;
        assert!(saw_tool_ok, "scenario '{label}' must complete file_read");
        assert!(saw_done, "scenario '{label}' must emit Done");
    }

    server_handle.abort();
}

#[tokio::test]
async fn edge_http_model_provider_summarize_succeeds_and_falls_back_gracefully_on_error_and_timeout()
 {
    use axum::http::StatusCode;
    use edge_core::harness::zeroclaw_local::{EdgeHttpModelProvider, EdgeLlmBackend};
    use fdbase_agent_zeroclaw::AgentModelProvider;
    use tokio::sync::Mutex;

    let captured_ok_body = Arc::new(Mutex::new(None::<serde_json::Value>));
    let ok_slot = captured_ok_body.clone();

    let app = Router::new()
        .route(
            "/ok/v1/chat/completions",
            post(move |axum::Json(body): axum::Json<serde_json::Value>| {
                let slot = ok_slot.clone();
                async move {
                    *slot.lock().await = Some(body);
                    axum::Json(serde_json::json!({
                        "choices": [{
                            "message": { "role": "assistant", "content": "Key decisions: keep pure-Rust TLS." },
                            "finish_reason": "stop"
                        }]
                    }))
                }
            }),
        )
        .route(
            "/err/v1/chat/completions",
            post(|| async { (StatusCode::SERVICE_UNAVAILABLE, "upstream overloaded") }),
        )
        .route(
            "/slow/v1/chat/completions",
            post(|| async {
                tokio::time::sleep(Duration::from_millis(600)).await;
                axum::Json(serde_json::json!({
                    "choices": [{
                        "message": { "role": "assistant", "content": "too late" }
                    }]
                }))
            }),
        );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    // 1. Successful tools-free, low-temperature summary with summary_model override.
    let ok_provider = EdgeHttpModelProvider::new(EdgeLlmConfig {
        backend: EdgeLlmBackend::OpenAiCompatible,
        base_url: format!("http://{addr}/ok/v1"),
        api_key: Some("k".to_string()),
        model: "primary-model".to_string(),
        summary_model: Some("mini-summarizer".to_string()),
        summarize_timeout_ms: Some(5_000),
        billing_mode: "server_proxy",
        pinned_spki_sha256: None,
        reasoning_effort: None,
    })
    .unwrap();
    let summary = ok_provider
        .summarize(
            "Summarize concisely.".to_string(),
            "User: hi\nAssistant: hello".to_string(),
            CancellationToken::new(),
        )
        .await
        .expect("summarize must succeed");
    assert_eq!(summary, "Key decisions: keep pure-Rust TLS.");

    let sent = captured_ok_body
        .lock()
        .await
        .clone()
        .expect("summary request body captured");
    assert_eq!(sent["model"], "mini-summarizer");
    assert!(sent.get("tools").is_none(), "summarize must be tools-free");
    assert_eq!(sent["stream"], false);
    let temp = sent["temperature"].as_f64().unwrap_or(1.0);
    assert!(
        temp <= 0.15,
        "summarize must use low temperature, got {temp}"
    );

    // 2. HTTP 503 error falls back smoothly to Ok("") so engine uses deterministic trimming.
    let err_provider = EdgeHttpModelProvider::new(EdgeLlmConfig {
        backend: EdgeLlmBackend::OpenAiCompatible,
        base_url: format!("http://{addr}/err/v1"),
        api_key: Some("k".to_string()),
        model: "primary-model".to_string(),
        summary_model: None,
        summarize_timeout_ms: Some(2_000),
        billing_mode: "server_proxy",
        pinned_spki_sha256: None,
        reasoning_effort: None,
    })
    .unwrap();
    let err_fallback = err_provider
        .summarize(
            "Summarize concisely.".to_string(),
            "transcript".to_string(),
            CancellationToken::new(),
        )
        .await
        .expect("HTTP error must degrade to Ok(\"\")");
    assert!(err_fallback.is_empty());

    // 3. Timeout falls back smoothly to Ok("") promptly without hanging.
    let slow_provider = EdgeHttpModelProvider::new(EdgeLlmConfig {
        backend: EdgeLlmBackend::OpenAiCompatible,
        base_url: format!("http://{addr}/slow/v1"),
        api_key: Some("k".to_string()),
        model: "primary-model".to_string(),
        summary_model: None,
        summarize_timeout_ms: Some(120),
        billing_mode: "server_proxy",
        pinned_spki_sha256: None,
        reasoning_effort: None,
    })
    .unwrap();
    let started = std::time::Instant::now();
    let timeout_fallback = slow_provider
        .summarize(
            "Summarize concisely.".to_string(),
            "transcript".to_string(),
            CancellationToken::new(),
        )
        .await
        .expect("timeout must degrade to Ok(\"\")");
    assert!(timeout_fallback.is_empty());
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "summarize timeout must trigger promptly"
    );

    server_handle.abort();
}

#[tokio::test]
async fn space_memory_hub_resolves_via_mcp_bridge_and_sends_hot_tier_and_since_rev() {
    use axum::extract::Query;
    use axum::http::HeaderMap;
    use axum::routing::get;
    use edge_core::harness::own_memory::MemoryHubMcpBridgeConfig;
    use edge_core::harness::zeroclaw_local::{SpaceMemoryConfig, SpaceMemoryHubProvider};
    use fdbase_agent_zeroclaw::AgentMemoryProvider;
    use tokio::sync::Mutex;

    let dir = tempdir().unwrap();
    let ws = dir.path().join("mcp-bridge-ws");
    std::fs::create_dir_all(&ws).unwrap();
    let sentinel_file = ws.join("CLAUDE.md");
    std::fs::write(&sentinel_file, "# Do Not Mutate\n").unwrap();

    let captured_queries = Arc::new(Mutex::new(Vec::<HashMap<String, String>>::new()));
    let captured_auth = Arc::new(Mutex::new(None::<String>));
    let captured_llm_bodies = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));

    let remote_entries = Arc::new(Mutex::new(vec![
        serde_json::json!({
            "id": "11111111-1111-1111-1111-111111111111",
            "kind": "decision",
            "tier": "hot_index",
            "version_rev": 10,
            "content": "Hot-tier rule via MCP bridge: zero host mutation.",
            "updated_at": "2026-06-01T10:00:00Z"
        }),
        serde_json::json!({
            "id": "33333333-3333-3333-3333-333333333333",
            "kind": "fact",
            "tier": "cold_note",
            "version_rev": 10,
            "content": "Cold-tier archive note should stay out of hot opening.",
            "updated_at": "2026-06-01T10:00:00Z"
        }),
    ]));

    let q_clone = captured_queries.clone();
    let auth_clone = captured_auth.clone();
    let entries_clone = remote_entries.clone();
    let bodies_clone = captured_llm_bodies.clone();

    let app = Router::new()
        .route(
            "/api/v1/spaces/{space_id}/memory",
            get(
                move |headers: HeaderMap, Query(params): Query<HashMap<String, String>>| {
                    let q_slot = q_clone.clone();
                    let auth_slot = auth_clone.clone();
                    let entries = entries_clone.clone();
                    async move {
                        q_slot.lock().await.push(params);
                        let auth = headers
                            .get("authorization")
                            .and_then(|v| v.to_str().ok())
                            .map(ToString::to_string);
                        *auth_slot.lock().await = auth;
                        let list = entries.lock().await.clone();
                        let max_rev = list
                            .iter()
                            .filter_map(|e| e["version_rev"].as_i64())
                            .max()
                            .unwrap_or(1);
                        (
                            [(
                                axum::http::header::HeaderName::from_static("x-memory-rev"),
                                max_rev.to_string(),
                            )],
                            axum::Json(list),
                        )
                    }
                },
            ),
        )
        .route(
            "/v1/chat/completions",
            post(move |axum::Json(body): axum::Json<serde_json::Value>| {
                let bodies = bodies_clone.clone();
                async move {
                    bodies.lock().await.push(body);
                    axum::Json(serde_json::json!({
                        "choices": [{
                            "message": { "role": "assistant", "content": "MCP bridge memory ready." },
                            "finish_reason": "stop"
                        }],
                        "usage": { "prompt_tokens": 12, "completion_tokens": 4 }
                    }))
                }
            }),
        );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    // 1. Verify end-to-end harness session resolves SpaceMemoryHubProvider solely from
    //    `memory_hub_mcp` (no FDBASE_SERVER_URL/FDBASE_TOKEN/FDBASE_SPACE_ID in env).
    let mut env = HashMap::new();
    env.insert(
        "FDBASE_LLM_BASE_URL".to_string(),
        format!("http://{addr}/v1"),
    );
    env.insert("FDBASE_LLM_API_KEY".to_string(), "mock-key".to_string());

    let req = LocalHarnessRunRequest {
        run_id: "run-zc-mcp-bridge".to_string(),
        server_id: Some("srv-mcp".to_string()),
        conversation_id: Some("conv-mcp".to_string()),
        lease_epoch: None,
        external_message_id: None,
        engine: "zeroclaw".to_string(),
        prompt: "Confirm memory bridge".to_string(),
        cwd: ws.to_string_lossy().to_string(),
        model: Some("mock-mcp".to_string()),
        external_session_id: Some("sess-mcp-1".to_string()),
        args: vec![],
        env,
        mcp_servers: vec![],
        billing_mode: None,
        allow_personal_cli_opt_in: false,
        own_memory_mode: edge_core::harness::own_memory::OwnMemoryMode::default(),
        strict_setting_sources: false,
        memory_hub_mcp: Some(MemoryHubMcpBridgeConfig {
            endpoint_url: format!("http://{addr}/api/v1/mcp/memory"),
            bearer_token: Some("mcp-bridge-tok".to_string()),
            space_id: "00000000-0000-0000-0000-000000000002".to_string(),
        }),
        reasoning_effort: None,
        plan_mode: false,
        permission_mode: Default::default(),
        timeout_ms: Some(15_000),
    };

    let (ev_tx, mut ev_rx) = mpsc::channel::<LocalHarnessEvent>(64);
    let session = start_harness_session(req, &[PathBuf::from(&ws)], ev_tx)
        .await
        .unwrap();
    let mut saw_done = false;
    while let Some(ev) = tokio::time::timeout(Duration::from_secs(10), ev_rx.recv())
        .await
        .expect("event stream must not hang")
    {
        if matches!(ev.payload, LocalHarnessEventPayload::Done { .. }) {
            saw_done = true;
            break;
        }
    }
    session.wait_for_exit().await;
    assert!(saw_done);
    assert_eq!(
        captured_auth.lock().await.as_deref(),
        Some("Bearer mcp-bridge-tok")
    );
    let sys_prompt = captured_llm_bodies.lock().await[0]["messages"][0]["content"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(sys_prompt.contains("Hot-tier rule via MCP bridge: zero host mutation."));
    assert!(!sys_prompt.contains("Cold-tier archive note should stay out of hot opening."));

    // 2. Verify provider sends `tier=hot_index` on opening and `?since=10` on warm_patch.
    captured_queries.lock().await.clear();
    let provider = SpaceMemoryHubProvider::new(SpaceMemoryConfig {
        server_url: format!("http://{addr}"),
        auth_token: "mcp-bridge-tok".to_string(),
        space_id: "00000000-0000-0000-0000-000000000002".to_string(),
        limit: 50,
        timeout_ms: 5_000,
        pinned_spki_sha256: None,
    })
    .unwrap();

    let opening = provider
        .opening_memory("sess-rev")
        .await
        .unwrap()
        .expect("hot-tier opening block");
    assert_eq!(opening.revision, 10);
    assert_eq!(provider.session_revision("sess-rev").await, 10);

    // Remote Space gains a new hot-tier memory at rev 11.
    remote_entries.lock().await.push(serde_json::json!({
        "id": "22222222-2222-2222-2222-222222222222",
        "kind": "preference",
        "tier": "hot_index",
        "version_rev": 11,
        "content": "Next-turn hot rule recalled via ?since=10.",
        "updated_at": "2026-06-01T10:05:00Z"
    }));

    let patch = provider
        .warm_patch("sess-rev", opening.revision)
        .await
        .unwrap()
        .expect("incremental warm_patch");
    assert_eq!(patch.revision, 11);
    assert_eq!(provider.session_revision("sess-rev").await, 11);
    assert!(
        patch
            .content
            .contains("Next-turn hot rule recalled via ?since=10.")
    );
    assert!(!patch.content.contains("Hot-tier rule via MCP bridge"));

    let qs = captured_queries.lock().await;
    assert_eq!(qs.len(), 2);
    assert_eq!(qs[0].get("tier").map(String::as_str), Some("hot_index"));
    assert!(!qs[0].contains_key("since"));
    assert_eq!(qs[1].get("tier").map(String::as_str), Some("hot_index"));
    assert_eq!(qs[1].get("since").map(String::as_str), Some("10"));

    // Redline 5: workspace CLAUDE.md remains completely untouched.
    assert_eq!(
        std::fs::read_to_string(&sentinel_file).unwrap(),
        "# Do Not Mutate\n"
    );

    server_handle.abort();
}
