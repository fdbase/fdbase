//! Integration tests for ADR-0010 read-only `updater.*` lifecycle events emitted by
//! `UpdaterService` and `UpdateStateMachine` without depending on `fdbase-core` or PostgreSQL.

use std::collections::HashMap;
use std::fs;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use fdbase_proto::LockExt;
use fdbase_proto::dto::events::{
    EVENT_UPDATER_AVAILABLE, EVENT_UPDATER_COMPLETED, EVENT_UPDATER_DOWNLOADING,
    EVENT_UPDATER_FAILED, EVENT_UPDATER_ROLLED_BACK, EVENT_UPDATER_VERIFIED, SystemEvent,
};
use fdbase_updater::{
    ReleaseArtifact, SignedReleaseManifest, UpdatePhase, UpdaterEventObserver, UpdaterService,
    current_host_platform, generate_keypair, sha256_hex, sign_bytes,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;

#[derive(Debug, Default)]
struct RecordingObserver {
    events: Mutex<Vec<SystemEvent>>,
}

impl RecordingObserver {
    fn snapshot(&self) -> Vec<SystemEvent> {
        self.events.locked().clone()
    }

    fn clear(&self) {
        self.events.locked().clear();
    }
}

impl UpdaterEventObserver for RecordingObserver {
    fn on_event(&self, event: SystemEvent) {
        self.events.locked().push(event);
    }
}

async fn spawn_static_http_server(
    routes: HashMap<String, (u16, Vec<u8>)>,
) -> Result<(String, tokio::task::JoinHandle<()>), Box<dyn std::error::Error>> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let routes = Arc::new(routes);
    let handle = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let routes_clone = Arc::clone(&routes);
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
                let (status, body) = routes_clone
                    .get(path_only)
                    .cloned()
                    .unwrap_or_else(|| (404, b"not found".to_vec()));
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

#[tokio::test]
async fn check_for_updates_emits_available_and_failed_with_sanitized_payloads()
-> Result<(), Box<dyn std::error::Error>> {
    let (sec, pub_b64) = generate_keypair();
    let (os, arch) = current_host_platform();
    let published_at = Utc::now();
    let manifest = SignedReleaseManifest {
        version: "2.0.0".to_string(),
        channel: "stable".to_string(),
        published_at,
        notes_md: format!(
            "Release 2.0.0 fixes /Users/secret/path and Authorization: Bearer supersecret {}",
            "note ".repeat(100)
        ),
        min_compatible_version: "1.0.0".to_string(),
        artifacts: vec![ReleaseArtifact {
            os: os.to_string(),
            arch: arch.to_string(),
            url: "/releases/v2.0.0/fdbased".to_string(),
            sha256: "a".repeat(64),
            signature_b64: "c2ln".to_string(),
            size_bytes: 128,
        }],
        key_id: Some("default".to_string()),
        seq: 10,
        expires_at: None,
    };
    let manifest_bytes = serde_json::to_vec(&manifest)?;
    let sig_b64 = sign_bytes(&sec, &manifest_bytes)?;

    let mut routes = HashMap::new();
    routes.insert("/manifest.json".to_string(), (200, manifest_bytes.clone()));
    routes.insert(
        "/manifest.json.sig".to_string(),
        (200, sig_b64.into_bytes()),
    );
    routes.insert("/bad/manifest.json".to_string(), (200, manifest_bytes));
    routes.insert(
        "/bad/manifest.json.sig".to_string(),
        (200, b"invalid-signature-bytes".to_vec()),
    );
    let (base_url, server_handle) = spawn_static_http_server(routes).await?;

    let observer = Arc::new(RecordingObserver::default());
    let svc = UpdaterService::new("1.0.0")?
        .with_public_key_b64(&pub_b64)
        .with_require_manifest_sig(true)
        .with_allow_private_manifest_url(true)
        .with_event_observer(observer.clone());

    // 1. Valid newer signed manifest -> emits `updater.available` with sanitized summary.
    let resp = svc
        .check_for_updates_with_overrides(None, Some(&format!("{base_url}/manifest.json")))
        .await?;
    assert!(resp.update_available);
    let recorded = observer.snapshot();
    assert_eq!(recorded.len(), 1);
    let ev_json = serde_json::to_value(&recorded[0])?;
    assert_eq!(ev_json["type"], EVENT_UPDATER_AVAILABLE);
    assert_eq!(ev_json["target"], "server");
    assert_eq!(ev_json["channel"], "stable");
    assert_eq!(ev_json["current_version"], "1.0.0");
    assert_eq!(ev_json["latest_version"], "2.0.0");
    let notes = ev_json["notes_summary"].as_str().unwrap_or_default();
    assert!(notes.chars().count() <= 280);
    assert!(!notes.contains("/Users/secret"));
    assert!(!notes.contains("supersecret"));

    // 2. Bad detached signature -> fail-closed error AND emits `updater.failed`.
    observer.clear();
    let err = svc
        .check_for_updates_with_overrides(None, Some(&format!("{base_url}/bad/manifest.json")))
        .await;
    assert!(err.is_err());
    let failed_events = observer.snapshot();
    assert_eq!(failed_events.len(), 1);
    let failed_json = serde_json::to_value(&failed_events[0])?;
    assert_eq!(failed_json["type"], EVENT_UPDATER_FAILED);
    assert!(failed_json.get("job_id").is_none());
    assert_eq!(failed_json["phase"], "checking");
    assert_eq!(failed_json["error_code"], "signature_invalid");

    server_handle.abort();
    Ok(())
}

#[tokio::test]
async fn apply_lifecycle_emits_downloading_verified_completed_rolled_back_and_failed()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = std::env::temp_dir().join(format!("fdbase-upd-ev-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir)?;
    let target = dir.join("fdbased");
    fs::write(&target, b"binary-v1")?;

    let (sec, pub_b64) = generate_keypair();
    let bin_v2 = b"binary-v2-verified-payload".to_vec();
    let sha_v2 = sha256_hex(&bin_v2);
    let sig_v2 = sign_bytes(&sec, &bin_v2)?;

    let mut routes = HashMap::new();
    routes.insert("/bin/fdbased".to_string(), (200, bin_v2.clone()));
    routes.insert("/bin/broken".to_string(), (500, b"boom".to_vec()));
    let (base_url, server_handle) = spawn_static_http_server(routes).await?;

    let observer = Arc::new(RecordingObserver::default());
    let svc = UpdaterService::new("1.0.0")?
        .with_public_key_b64(&pub_b64)
        .with_allow_private_manifest_url(true)
        .with_event_observer(observer.clone());

    // 1. Successful apply with credentialed URL -> emits downloading (redacted URL) -> verified -> completed.
    let secret_url = base_url.replacen("http://", "http://admin:s3cr3tpass@", 1)
        + "/bin/fdbased?token=leakme&api_key=sk-9999999999";
    let outcome = svc
        .download_and_apply_with_rollback_for_job(
            "1.1.0",
            &secret_url,
            &sha_v2,
            &sig_v2,
            None,
            &target,
            None,
            Duration::from_secs(1),
            Some("job-apply-ok"),
            None,
        )
        .await?;
    assert_eq!(outcome.phase, UpdatePhase::Completed);

    let events = observer.snapshot();
    assert_eq!(events.len(), 3);
    let j0 = serde_json::to_value(&events[0])?;
    let j1 = serde_json::to_value(&events[1])?;
    let j2 = serde_json::to_value(&events[2])?;
    assert_eq!(j0["type"], EVENT_UPDATER_DOWNLOADING);
    assert_eq!(j0["job_id"], "job-apply-ok");
    assert_eq!(j0["target_version"], "1.1.0");
    assert_eq!(j0["size_bytes"], bin_v2.len() as u64);
    let src_url = j0["source_url"].as_str().unwrap_or_default();
    assert_eq!(src_url, format!("{base_url}/bin/fdbased"));
    assert!(!src_url.contains("s3cr3tpass"));
    assert!(!src_url.contains("leakme"));
    assert!(!src_url.contains("sk-9999999999"));

    assert_eq!(j1["type"], EVENT_UPDATER_VERIFIED);
    assert_eq!(j1["job_id"], "job-apply-ok");
    assert_eq!(j1["target_version"], "1.1.0");
    assert_eq!(j1["verified_sha256"], sha_v2);

    assert_eq!(j2["type"], EVENT_UPDATER_COMPLETED);
    assert_eq!(j2["job_id"], "job-apply-ok");
    assert_eq!(j2["from_version"], "1.0.0");
    assert_eq!(j2["to_version"], "1.1.0");
    assert!(j2["duration_ms"].is_u64());

    // 2. Failed /healthz probe -> automatic rollback emits downloading -> verified -> rolled_back (filename-only backup_ref).
    observer.clear();
    let dead = TcpListener::bind("127.0.0.1:0").await?;
    let dead_addr = dead.local_addr()?;
    drop(dead);
    let dead_healthz = format!("http://{dead_addr}/healthz");

    let rb_outcome = svc
        .download_and_apply_with_rollback_for_job(
            "1.2.0",
            &format!("{base_url}/bin/fdbased"),
            &sha_v2,
            &sig_v2,
            None,
            &target,
            Some(&dead_healthz),
            Duration::from_millis(120),
            Some("job-apply-rb"),
            None,
        )
        .await?;
    assert_eq!(rb_outcome.phase, UpdatePhase::RolledBack);
    let rb_events = observer.snapshot();
    assert_eq!(rb_events.len(), 3);
    assert_eq!(rb_events[0].event_type_name(), EVENT_UPDATER_DOWNLOADING);
    assert_eq!(rb_events[1].event_type_name(), EVENT_UPDATER_VERIFIED);
    let rb_json = serde_json::to_value(&rb_events[2])?;
    assert_eq!(rb_json["type"], EVENT_UPDATER_ROLLED_BACK);
    assert_eq!(rb_json["job_id"], "job-apply-rb");
    assert_eq!(rb_json["from_version"], "1.2.0");
    assert_eq!(rb_json["to_version"], "1.1.0");
    assert_eq!(rb_json["backup_ref"], "fdbased.bak");
    let serialized_rb = rb_json.to_string();
    assert!(
        !serialized_rb.contains(&dir.display().to_string()),
        "rolled_back event must not leak host directory path: {serialized_rb}"
    );

    // 3. Tampered SHA-256 -> emits downloading -> failed(verifying, checksum_mismatch) and never swaps binary.
    observer.clear();
    let bad_sha_res = svc
        .download_and_apply_with_rollback_for_job(
            "1.3.0",
            &format!("{base_url}/bin/fdbased"),
            &"0".repeat(64),
            &sig_v2,
            None,
            &target,
            None,
            Duration::from_secs(1),
            Some("job-bad-sha"),
            None,
        )
        .await;
    assert!(bad_sha_res.is_err());
    let bad_events = observer.snapshot();
    assert_eq!(bad_events.len(), 2);
    assert_eq!(bad_events[0].event_type_name(), EVENT_UPDATER_DOWNLOADING);
    let fail_json = serde_json::to_value(&bad_events[1])?;
    assert_eq!(fail_json["type"], EVENT_UPDATER_FAILED);
    assert_eq!(fail_json["job_id"], "job-bad-sha");
    assert_eq!(fail_json["phase"], "verifying");
    assert_eq!(fail_json["error_code"], "checksum_mismatch");

    // 4. HTTP 500 download failure -> emits failed(downloading, download_failed).
    observer.clear();
    let http_err = svc
        .download_and_apply_with_rollback_for_job(
            "1.4.0",
            &format!("{base_url}/bin/broken"),
            &sha_v2,
            &sig_v2,
            None,
            &target,
            None,
            Duration::from_secs(1),
            Some("job-http-500"),
            None,
        )
        .await;
    assert!(http_err.is_err());
    let dl_fail_events = observer.snapshot();
    assert_eq!(dl_fail_events.len(), 1);
    let dl_fail_json = serde_json::to_value(&dl_fail_events[0])?;
    assert_eq!(dl_fail_json["type"], EVENT_UPDATER_FAILED);
    assert_eq!(dl_fail_json["job_id"], "job-http-500");
    assert_eq!(dl_fail_json["phase"], "downloading");
    assert_eq!(dl_fail_json["error_code"], "download_failed");

    server_handle.abort();
    let _ = fs::remove_dir_all(&dir);
    Ok(())
}
