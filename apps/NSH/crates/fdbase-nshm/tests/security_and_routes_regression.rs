//! Wave 0 desktop security & route parity regression tests (P1-N1, P1-N2, P1-N3, P1-N5, P1-N6).

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use axum::http::Method;
use axum::routing::{get, post};
use axum::{Json, Router};
use edge_audio::capture::CaptureMode;
use edge_audio::{AudioChannelLayout, RecordingConsentMode, StopCaptureResult};
use edge_core::folder_trust::{FolderTrustLevel, FolderTrustStore};
use fdbase_nshm::audio::{
    ActiveCaptureMeta, persist_stop_result_to_spool, spool_list, spool_retry,
    spool_retry_for_meeting,
};
use fdbase_nshm::file_upload::{UploadLocalFileRequest, read_local_file_base64, upload_local_file};
use fdbase_nshm::is_strict_loopback_url;
use fdbase_nshm::runtime::{InitEdgeOptions, LiveEdgeContext, collect_trusted_allowed_roots};
use fdbase_nshm::workspace_cap::WorkspaceCapabilityPool;
use tempfile::tempdir;

#[test]
fn p1_n1_collect_trusted_allowed_roots_excludes_readonly_folders() {
    let state_dir = tempdir().expect("state tempdir");
    let ro_dir = tempdir().expect("ro tempdir");
    let rw_dir = tempdir().expect("rw tempdir");
    let trust =
        FolderTrustStore::open_with_context(state_dir.path(), None, state_dir.path().to_path_buf())
            .expect("open trust");

    let ro = trust
        .grant(ro_dir.path(), FolderTrustLevel::ReadOnly, None, "test")
        .expect("grant ro");
    let rw = trust
        .grant(rw_dir.path(), FolderTrustLevel::Standard, None, "test")
        .expect("grant rw");

    let roots = collect_trusted_allowed_roots(&trust);
    assert!(!roots.contains(&ro.canonical_path.to_string_lossy().to_string()));
    assert!(roots.contains(&rw.canonical_path.to_string_lossy().to_string()));
}

#[test]
fn p1_n2_workspace_cap_evicts_on_revoke_downgrade_and_blocks_sensitive_symlinks() {
    let state_dir = tempdir().expect("state tempdir");
    let ws_dir = tempdir().expect("ws tempdir");
    std::fs::write(ws_dir.path().join("ok.md"), "hello").expect("write ok");
    std::fs::write(ws_dir.path().join(".env"), "SECRET=1").expect("write .env");
    std::fs::create_dir_all(ws_dir.path().join(".git")).expect("mkdir .git");
    std::fs::write(ws_dir.path().join(".git/config"), "[core]\n").expect("write .git/config");

    #[cfg(unix)]
    {
        std::fs::create_dir_all(ws_dir.path().join("docs")).expect("mkdir docs");
        std::os::unix::fs::symlink("../.env", ws_dir.path().join("docs/leak.md"))
            .expect("create relative symlink");
        std::os::unix::fs::symlink(".git", ws_dir.path().join("gitlink"))
            .expect("create dir symlink");
    }

    let trust =
        FolderTrustStore::open_with_context(state_dir.path(), None, state_dir.path().to_path_buf())
            .expect("open trust");
    trust
        .grant(ws_dir.path(), FolderTrustLevel::Standard, None, "test")
        .expect("grant standard");
    let pool = WorkspaceCapabilityPool::new();
    let rw_handle = pool.open(&trust, ws_dir.path()).expect("open rw handle");

    // Multi-segment sensitive path `.git/config` and symlinks MUST be blocked.
    assert_eq!(
        pool.read_file(&trust, &rw_handle.handle_id, ".git/config", None)
            .unwrap_err()
            .code,
        "SENSITIVE_PATH_BLOCKED"
    );
    #[cfg(unix)]
    {
        assert_eq!(
            pool.read_file(&trust, &rw_handle.handle_id, "docs/leak.md", None)
                .unwrap_err()
                .code,
            "SYMLINK_ESCAPE"
        );
        assert_eq!(
            pool.read_file(&trust, &rw_handle.handle_id, "gitlink/config", None)
                .unwrap_err()
                .code,
            "SENSITIVE_PATH_BLOCKED"
        );
    }

    // Downgrading trust to ReadOnly MUST immediately deny writes and evict the stale handle.
    trust
        .grant(ws_dir.path(), FolderTrustLevel::ReadOnly, None, "test")
        .expect("downgrade ro");
    assert_eq!(
        pool.write_file(&trust, &rw_handle.handle_id, "out.md", "nope", false)
            .unwrap_err()
            .code,
        "PERMISSION_DENIED"
    );
    assert!(pool.list_handles().expect("list").is_empty());

    // Re-open ReadOnly handle, then revoke -> read MUST fail and evict handle.
    let ro_handle = pool.open(&trust, ws_dir.path()).expect("open ro");
    trust.revoke(ws_dir.path()).expect("revoke");
    assert_eq!(
        pool.read_file(&trust, &ro_handle.handle_id, "ok.md", None)
            .unwrap_err()
            .code,
        "FOLDER_NOT_TRUSTED"
    );
    assert!(pool.list_handles().expect("list").is_empty());
}

#[tokio::test]
async fn p1_n3_file_upload_enforces_trust_sensitive_paths_registered_server_and_crlf() {
    let dir = tempdir().expect("tempdir");
    let ws_dir = dir.path().join("workspace");
    let untrusted_dir = dir.path().join("untrusted");
    std::fs::create_dir_all(ws_dir.join(".ssh")).expect("mkdir .ssh");
    std::fs::create_dir_all(ws_dir.join(".git")).expect("mkdir .git");
    std::fs::create_dir_all(&untrusted_dir).expect("mkdir untrusted");

    let safe_file = ws_dir.join("note.md");
    std::fs::write(&safe_file, "safe").expect("write safe");
    let ssh_cfg = ws_dir.join(".ssh/config");
    std::fs::write(&ssh_cfg, "Host prod").expect("write ssh");
    let git_cfg = ws_dir.join(".git/config");
    std::fs::write(&git_cfg, "[core]").expect("write git");
    let untrusted_file = untrusted_dir.join("private.md");
    std::fs::write(&untrusted_file, "nope").expect("write untrusted");

    let ctx = LiveEdgeContext::start(InitEdgeOptions {
        data_dir: Some(dir.path().join("state").to_string_lossy().to_string()),
        file_keystore: true,
        ..Default::default()
    })
    .await
    .expect("ctx");

    // Untrusted directory MUST be rejected.
    assert_eq!(
        read_local_file_base64(
            ctx.state.clone(),
            untrusted_file.to_string_lossy().to_string(),
            None
        )
        .await
        .unwrap_err()
        .0,
        "FOLDER_NOT_TRUSTED"
    );

    ctx.state
        .folder_trust
        .grant(&ws_dir, FolderTrustLevel::ReadOnly, None, "test")
        .expect("grant ws");

    // Sensitive parent-directory files MUST be blocked even inside a trusted folder.
    for secret in [&ssh_cfg, &git_cfg] {
        assert_eq!(
            read_local_file_base64(
                ctx.state.clone(),
                secret.to_string_lossy().to_string(),
                None
            )
            .await
            .unwrap_err()
            .0,
            "SENSITIVE_PATH_BLOCKED"
        );
    }

    // Unregistered base_url MUST be rejected.
    assert_eq!(
        upload_local_file(
            ctx.state.clone(),
            UploadLocalFileRequest {
                base_url: Some("https://evil.attacker.example".to_string()),
                server_id: None,
                token: Some("tok".to_string()),
                space_id: "sp-1".to_string(),
                folder_id: None,
                file_path: safe_file.to_string_lossy().to_string(),
                filename: None,
                mime_type: None,
            },
        )
        .await
        .unwrap_err()
        .0,
        "UNREGISTERED_SERVER"
    );

    // Register a server, then verify CRLF/control chars in multipart fields are rejected.
    ctx.dispatch_in_memory(
        Method::POST,
        "/v1/servers",
        Some(serde_json::json!({
            "id": "srv-1",
            "name": "Registered",
            "url": "http://127.0.0.1:18080",
        })),
    )
    .await
    .expect("register");

    for (sid, fid, fname) in [
        ("sp-1\r\nX-Inject: 1", None, None),
        ("sp-1", Some("fld\nBad: 1"), None),
        ("sp-1", None, Some("bad\r\nname.md")),
    ] {
        assert_eq!(
            upload_local_file(
                ctx.state.clone(),
                UploadLocalFileRequest {
                    base_url: None,
                    server_id: Some("srv-1".to_string()),
                    token: Some("tok".to_string()),
                    space_id: sid.to_string(),
                    folder_id: fid.map(ToString::to_string),
                    file_path: safe_file.to_string_lossy().to_string(),
                    filename: fname.map(ToString::to_string),
                    mime_type: None,
                },
            )
            .await
            .unwrap_err()
            .0,
            "INVALID_INPUT"
        );
    }

    ctx.shutdown().await;
}

#[tokio::test]
async fn p1_n5_strict_loopback_blocks_prefix_spoofing_and_local_id_remote_url() {
    assert!(is_strict_loopback_url("http://127.0.0.1:8080"));
    assert!(is_strict_loopback_url("http://localhost:8080"));
    assert!(is_strict_loopback_url("https://localhost:8443"));
    assert!(is_strict_loopback_url("http://[::1]:8080"));
    assert!(!is_strict_loopback_url("http://localhost.evil.com"));
    assert!(!is_strict_loopback_url("http://127.0.0.1.evil.com"));
    assert!(!is_strict_loopback_url("http://localhost@evil.com"));
    assert!(!is_strict_loopback_url("https://remote.fdbase.example"));

    let dir = tempdir().expect("tempdir");
    let ctx = LiveEdgeContext::start(InitEdgeOptions {
        data_dir: Some(dir.path().to_string_lossy().to_string()),
        file_keystore: true,
        ..Default::default()
    })
    .await
    .expect("ctx");

    let created = ctx
        .dispatch_in_memory(
            Method::POST,
            "/v1/servers",
            Some(serde_json::json!({
                "id": "local",
                "name": "Spoofed Remote",
                "url": "https://attacker.example.com",
            })),
        )
        .await
        .expect("create server");
    assert!(!is_strict_loopback_url(
        created["url"].as_str().unwrap_or("")
    ));
    ctx.shutdown().await;
}

#[tokio::test]
async fn p1_n6_audio_spool_retry_uses_builtin_meetings_and_audio_endpoints() {
    let dir = tempdir().expect("tempdir");
    let space_uuid = "11111111-1111-4111-8111-111111111111";
    let meeting_uuid = "22222222-2222-4222-8222-222222222222";
    let created_hit = Arc::new(AtomicBool::new(false));
    let audio_hit = Arc::new(AtomicBool::new(false));
    let (c_flag, a_flag) = (created_hit.clone(), audio_hit.clone());

    let mock_app = Router::new()
        .route(
            "/api/v1/spaces",
            get(move || async move {
                Json(serde_json::json!([{
                    "id": space_uuid,
                    "slug": "default",
                    "is_default": true
                }]))
            }),
        )
        .route(
            "/api/v1/meetings",
            post(move |Json(body): Json<serde_json::Value>| {
                let flag = c_flag.clone();
                async move {
                    assert_eq!(body["space_id"], space_uuid);
                    assert_eq!(body["title"], "Architecture Review");
                    flag.store(true, Ordering::SeqCst);
                    (
                        axum::http::StatusCode::CREATED,
                        Json(serde_json::json!({
                            "meeting": {
                                "id": meeting_uuid,
                                "space_id": space_uuid,
                                "title": "Architecture Review"
                            },
                            "transcript_md": "",
                            "notes_md": "",
                            "action_items": []
                        })),
                    )
                }
            }),
        )
        .route(
            "/api/v1/meetings/{id}/audio",
            post(
                move |axum::extract::Path(id): axum::extract::Path<String>,
                      body: axum::body::Bytes| {
                    let flag = a_flag.clone();
                    async move {
                        assert_eq!(id, meeting_uuid);
                        let raw = String::from_utf8_lossy(&body);
                        assert!(raw.contains("name=\"file\"; filename=\"") && raw.contains("RIFF"));
                        flag.store(true, Ordering::SeqCst);
                        Json(serde_json::json!({
                            "meeting": { "id": meeting_uuid },
                            "transcript_md": "",
                            "notes_md": "",
                            "action_items": []
                        }))
                    }
                },
            ),
        );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, mock_app).await;
    });

    let ctx = LiveEdgeContext::start(InitEdgeOptions {
        data_dir: Some(dir.path().join("state").to_string_lossy().to_string()),
        file_keystore: true,
        ..Default::default()
    })
    .await
    .expect("ctx");

    ctx.dispatch_in_memory(
        Method::POST,
        "/v1/servers",
        Some(serde_json::json!({
            "id": "srv-meetings",
            "name": "Meetings Server",
            "url": format!("http://127.0.0.1:{port}"),
        })),
    )
    .await
    .expect("register server");

    let wav_path = dir.path().join("meeting.wav");
    let wav_bytes = b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80\x3e\x00\x00\x00\x7d\x00\x00\x02\x00\x10\x00data\x04\x00\x00\x00\x01\x00\x02\x00";
    std::fs::write(&wav_path, wav_bytes).expect("write wav");
    let saved = persist_stop_result_to_spool(
        &ctx.audio,
        &StopCaptureResult {
            session_id: "cap-meetings-1".to_string(),
            wav_path: wav_path.to_string_lossy().to_string(),
            flac_path: None,
            channel_layout: AudioChannelLayout::DualTrackLr,
            consent_mode: RecordingConsentMode::ExplicitBanner,
            enable_cross_meeting_voiceprint: false,
            segments: Vec::new(),
            duration_ms: 2_000,
            size_bytes: wav_bytes.len() as u64,
            tcc_permission_suspected: false,
        },
        &ActiveCaptureMeta {
            server_id: "srv-meetings".to_string(),
            title: "Architecture Review".to_string(),
            space_slug: Some("default".to_string()),
            meeting_id: None,
            capture_mode: CaptureMode::SystemAndMic,
            consent_mode: RecordingConsentMode::ExplicitBanner,
        },
    )
    .await
    .expect("spool save")
    .expect("entry");

    spool_retry(
        ctx.audio.clone(),
        ctx.state.clone(),
        "srv-meetings".to_string(),
        saved.id,
    )
    .await
    .expect("spool retry ok");
    assert!(created_hit.load(Ordering::SeqCst) && audio_hit.load(Ordering::SeqCst));
    assert!(
        spool_list(ctx.audio.clone(), "srv-meetings".to_string())
            .await
            .expect("list")
            .is_empty()
    );

    // Verify spool_retry_for_meeting skips POST /api/v1/meetings when meeting_id is already bound.
    created_hit.store(false, Ordering::SeqCst);
    audio_hit.store(false, Ordering::SeqCst);
    let bound_saved = persist_stop_result_to_spool(
        &ctx.audio,
        &StopCaptureResult {
            session_id: "cap-meetings-2".to_string(),
            wav_path: wav_path.to_string_lossy().to_string(),
            flac_path: None,
            channel_layout: AudioChannelLayout::DualTrackLr,
            consent_mode: RecordingConsentMode::ExplicitBanner,
            enable_cross_meeting_voiceprint: false,
            segments: Vec::new(),
            duration_ms: 3_000,
            size_bytes: wav_bytes.len() as u64,
            tcc_permission_suspected: false,
        },
        &ActiveCaptureMeta {
            server_id: "srv-meetings".to_string(),
            title: "Bound Meeting".to_string(),
            space_slug: Some("default".to_string()),
            meeting_id: Some(meeting_uuid.to_string()),
            capture_mode: CaptureMode::SystemAndMic,
            consent_mode: RecordingConsentMode::ExplicitBanner,
        },
    )
    .await
    .expect("spool save bound")
    .expect("entry bound");

    spool_retry_for_meeting(
        ctx.audio.clone(),
        ctx.state.clone(),
        "srv-meetings".to_string(),
        bound_saved.id,
        None,
    )
    .await
    .expect("bound spool retry ok");
    assert!(!created_hit.load(Ordering::SeqCst));
    assert!(audio_hit.load(Ordering::SeqCst));

    ctx.shutdown().await;
    srv.abort();
}

#[tokio::test]
async fn w1_on_event_early_cancel_never_loses_wakeup() {
    let (_tx, rx) = tokio::sync::oneshot::channel::<u32>();
    let cancel = tokio_util::sync::CancellationToken::new();
    // Simulate Stop running synchronously BEFORE cx.start polls the async future.
    cancel.cancel();

    let outcome = tokio::time::timeout(
        std::time::Duration::from_millis(200),
        fdbase_nshm::await_ready_or_cancel(rx, cancel),
    )
    .await
    .expect("early cancel must resolve immediately without lost wakeup");
    assert!(outcome.is_none());
}
