//! Live `watch_folder` debounce coalescing, `.gitignore` + hardcoded ignore-pattern filtering,
//! symlink rejection (`O_NOFOLLOW` + canonicalize jail), and bounded streaming fingerprint tests.

use std::fs;
use std::sync::Arc;
use std::time::Duration;

use edge_core::watch_folder::{
    AddWatchFolderInput, BoxFuture, UploadPayload, WatchFolderManager, WatchUploader,
    fingerprint_file_streaming_bounded,
};
use tempfile::tempdir;
use tokio::sync::{Mutex, Notify};

struct NotifyingUploader {
    uploads: Mutex<Vec<UploadPayload>>,
    deletes: Mutex<Vec<String>>,
    notify: Arc<Notify>,
}

impl WatchUploader for NotifyingUploader {
    fn upload<'a>(&'a self, payload: UploadPayload) -> BoxFuture<'a, edge_core::EdgeResult<()>> {
        Box::pin(async move {
            self.uploads.lock().await.push(payload);
            self.notify.notify_waiters();
            Ok(())
        })
    }

    fn delete_remote<'a>(
        &'a self,
        _server_id: &'a str,
        _space_slug: &'a str,
        rel_path: &'a str,
        _previous_blake3_hex: Option<&'a str>,
    ) -> BoxFuture<'a, edge_core::EdgeResult<()>> {
        let rel = rel_path.to_string();
        Box::pin(async move {
            self.deletes.lock().await.push(rel);
            self.notify.notify_waiters();
            Ok(())
        })
    }
}

#[tokio::test]
async fn watch_folder_live_debounce_coalesces_writes_and_skips_ignored_and_symlinks() {
    let data_dir = tempdir().unwrap();
    let watch_dir = tempdir().unwrap();
    let outside_dir = tempdir().unwrap();

    fs::write(outside_dir.path().join("outside-secret.txt"), "top-secret").unwrap();
    fs::write(
        watch_dir.path().join(".gitignore"),
        "*.log\nbuild/\n!.env\n",
    )
    .unwrap();
    fs::create_dir_all(watch_dir.path().join("build")).unwrap();

    let notify = Arc::new(Notify::new());
    let uploader = Arc::new(NotifyingUploader {
        uploads: Mutex::new(Vec::new()),
        deletes: Mutex::new(Vec::new()),
        notify: Arc::clone(&notify),
    });

    // Short 100ms debounce for fast deterministic coalescing verification
    let mgr = WatchFolderManager::open_with_debounce(
        data_dir.path(),
        uploader.clone(),
        Duration::from_millis(100),
    )
    .unwrap();

    let folder = mgr
        .add(AddWatchFolderInput {
            server_id: "srv-live".into(),
            local_dir: watch_dir.path().to_string_lossy().into(),
            space_slug: "live-kb".into(),
            remote_prefix: "docs".into(),
            enabled: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(folder.watching, "enabled watch folder must start watching");

    // Seed ignored/blacklisted/symlink files + rapid burst of writes to `notes.md`
    fs::write(watch_dir.path().join("debug.log"), "ignored by gitignore").unwrap();
    fs::write(watch_dir.path().join("build/out.txt"), "ignored build dir").unwrap();
    fs::write(watch_dir.path().join(".env"), "API_KEY=must-never-sync").unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(
            outside_dir.path().join("outside-secret.txt"),
            watch_dir.path().join("escape.md"),
        )
        .unwrap();
        symlink(outside_dir.path(), watch_dir.path().join("escape-dir")).unwrap();
    }

    // Rapid burst of 3 writes to the same file within a few ms -> debouncer coalesces to latest content
    let notes_path = watch_dir.path().join("notes.md");
    fs::write(&notes_path, "draft-v1").unwrap();
    fs::write(&notes_path, "draft-v2").unwrap();
    fs::write(&notes_path, "final-v3").unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(&notes_path, watch_dir.path().join("internal-link.md")).unwrap();
    }

    // Wait reactively for the debounced watcher to upload `docs/notes.md` with `"final-v3"`
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let notified = notify.notified();
            {
                let ups = uploader.uploads.lock().await;
                if ups
                    .iter()
                    .any(|u| u.rel_path == "docs/notes.md" && u.bytes == b"final-v3")
                {
                    return;
                }
            }
            notified.await;
        }
    })
    .await
    .expect("live watch debouncer must sync notes.md with final-v3");

    mgr.stop_all().await;

    let ups = uploader.uploads.lock().await;
    let paths: Vec<&str> = ups.iter().map(|u| u.rel_path.as_str()).collect();
    assert!(paths.contains(&"docs/notes.md"));
    assert!(
        !paths.iter().any(|p| p.contains(".log")
            || p.contains("build/")
            || p.contains(".env")
            || p.contains("escape")
            || p.contains("internal-link")),
        "ignored/blacklisted/symlink paths must NEVER be uploaded, got: {paths:?}"
    );
    // Burst of 3 writes should coalesce (<= 2 uploads even under slow FS notification delivery)
    let notes_uploads = ups.iter().filter(|u| u.rel_path == "docs/notes.md").count();
    assert!(
        notes_uploads <= 2,
        "rapid burst should coalesce via debouncer, saw {notes_uploads} uploads"
    );
}

#[tokio::test]
async fn watch_folder_streaming_fingerprint_rejects_symlinks_and_enforces_byte_cap() {
    let dir = tempdir().unwrap();
    let real_file = dir.path().join("payload.bin");
    fs::write(&real_file, vec![b'K'; 4096]).unwrap();

    // Bounded reader aborts when file exceeds max_bytes ceiling
    let err = fingerprint_file_streaming_bounded(&real_file, 1024)
        .await
        .unwrap_err();
    assert!(
        err.to_string().contains("exceeded maximum allowed size"),
        "unexpected error: {err}"
    );

    // Exact boundary succeeds
    let fp = fingerprint_file_streaming_bounded(&real_file, 4096)
        .await
        .unwrap();
    assert_eq!(fp.size_bytes, 4096);

    // Unix O_NOFOLLOW rejects symlink target
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let sym = dir.path().join("sym.bin");
        symlink(&real_file, &sym).unwrap();
        assert!(
            fingerprint_file_streaming_bounded(&sym, 8192)
                .await
                .is_err(),
            "O_NOFOLLOW must reject symlinked file during streaming fingerprint"
        );
    }
}

#[tokio::test]
async fn watch_folder_incremental_path_handles_edit_delete_and_security_without_full_scan() {
    let data_dir = tempdir().unwrap();
    let watch_dir = tempdir().unwrap();
    let outside_dir = tempdir().unwrap();

    fs::write(outside_dir.path().join("secret.txt"), "do-not-leak").unwrap();
    fs::write(watch_dir.path().join(".gitignore"), "*.log\n!.env\n").unwrap();

    // Populate multiple unrelated subdirectories so a full scan would walk many files.
    for dir_idx in 0..8 {
        let sub = watch_dir.path().join(format!("subdir-{dir_idx:02}"));
        fs::create_dir_all(&sub).unwrap();
        for file_idx in 0..10 {
            fs::write(
                sub.join(format!("doc-{file_idx:02}.md")),
                format!("subdir {dir_idx} file {file_idx}"),
            )
            .unwrap();
        }
    }

    let target_file = watch_dir.path().join("subdir-03").join("doc-05.md");
    let delete_file = watch_dir.path().join("subdir-07").join("doc-09.md");

    let notify = Arc::new(Notify::new());
    let uploader = Arc::new(NotifyingUploader {
        uploads: Mutex::new(Vec::new()),
        deletes: Mutex::new(Vec::new()),
        notify: Arc::clone(&notify),
    });

    let mgr = WatchFolderManager::open_with_debounce(
        data_dir.path(),
        uploader.clone(),
        Duration::from_millis(80),
    )
    .unwrap();

    let folder = mgr
        .add(AddWatchFolderInput {
            server_id: "srv-inc".into(),
            local_dir: watch_dir.path().to_string_lossy().into(),
            space_slug: "inc-kb".into(),
            remote_prefix: "vault".into(),
            enabled: Some(false),
            ..Default::default()
        })
        .await
        .unwrap();

    let (sync_tx, mut sync_rx) = tokio::sync::mpsc::unbounded_channel();
    mgr.set_event_callback(Arc::new(move |res| {
        let _ = sync_tx.send(res);
    }))
    .await;

    // Initial full scan populates the manifest with all 80 files.
    let initial = mgr.sync_folder(&folder.id).await.unwrap();
    assert!(initial.ok);
    assert_eq!(initial.uploaded, 80);
    assert_eq!(mgr.full_scan_runs(), 1);
    assert_eq!(mgr.incremental_sync_runs(), 0);
    let _ = sync_rx.recv().await;

    // Start live watcher AFTER initial seeding so subsequent edits/deletes use incremental sync.
    mgr.start_watching(&folder.id).await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;

    let full_scans_before = mgr.full_scan_runs();

    // 1. Single-file edit inside subdir-03 must sync incrementally without triggering a full scan.
    // On macOS, FSEventStream startup can lag slightly under parallel test load; re-write once
    // if no event has arrived yet so the test never flakes on watcher subscription startup.
    fs::write(&target_file, "updated-incrementally-v2").unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut retry_tick = tokio::time::interval(Duration::from_millis(350));
        retry_tick.tick().await;
        loop {
            {
                let ups = uploader.uploads.lock().await;
                if ups.iter().any(|u| {
                    u.rel_path == "vault/subdir-03/doc-05.md"
                        && u.bytes == b"updated-incrementally-v2"
                }) {
                    break;
                }
            }
            tokio::select! {
                res = sync_rx.recv() => {
                    if res.is_none() {
                        break;
                    }
                }
                _ = retry_tick.tick() => {
                    let _ = fs::write(&target_file, "updated-incrementally-v2");
                }
            }
        }
    })
    .await
    .expect("incremental watcher must upload modified target_file");

    assert!(
        mgr.incremental_sync_runs() >= 1,
        "expected incremental sync run, got {}",
        mgr.incremental_sync_runs()
    );
    assert_eq!(
        mgr.full_scan_runs(),
        full_scans_before,
        "single-file edit must not trigger a full WalkBuilder scan"
    );
    assert_eq!(
        mgr.last_sync_bytes_hashed(),
        b"updated-incrementally-v2".len() as u64,
        "incremental sync must hash only the modified file"
    );

    // 2. Single-file deletion removes state cleanly via incremental path & calls delete_remote.
    fs::remove_file(&delete_file).unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let Some(res) = sync_rx.recv().await else {
                break;
            };
            if res.deleted >= 1 {
                let dels = uploader.deletes.lock().await;
                if dels.iter().any(|p| p == "vault/subdir-07/doc-09.md") {
                    return;
                }
            }
        }
    })
    .await
    .expect("incremental watcher must propagate file deletion");

    assert_eq!(
        mgr.full_scan_runs(),
        full_scans_before,
        "single-file delete must not trigger a full WalkBuilder scan"
    );

    // Verify manifest no longer contains the deleted entry (event_callback fires after persist).
    let manifest_raw = fs::read_to_string(
        data_dir
            .path()
            .join(format!("watch-manifest-{}.json", folder.id)),
    )
    .unwrap();
    assert!(
        !manifest_raw.contains("subdir-07/doc-09.md"),
        "deleted file must be removed from persisted manifest"
    );

    // 3. Symlink, secret blacklist, and .gitignore rules are strictly enforced on incremental paths.
    let env_path = watch_dir.path().join("subdir-01").join(".env");
    let log_path = watch_dir.path().join("subdir-01").join("trace.log");
    fs::write(&env_path, "SECRET=blocked").unwrap();
    fs::write(&log_path, "ignored-by-gitignore").unwrap();

    #[allow(unused_mut)]
    let mut security_paths = vec![env_path, log_path];
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let sym_path = watch_dir.path().join("subdir-01").join("escape.md");
        symlink(outside_dir.path().join("secret.txt"), &sym_path).unwrap();
        security_paths.push(sym_path);
    }

    let sec_res = mgr
        .sync_folder_incremental(&folder.id, &security_paths)
        .await
        .unwrap();
    assert!(sec_res.ok);
    assert_eq!(
        sec_res.uploaded, 0,
        "secret/symlink/gitignored files must never upload on incremental path"
    );
    assert_eq!(mgr.full_scan_runs(), full_scans_before);

    mgr.stop_all().await;

    let ups = uploader.uploads.lock().await;
    assert!(
        !ups.iter().any(|u| u.rel_path.contains(".env")
            || u.rel_path.contains("trace.log")
            || u.rel_path.contains("escape.md")),
        "blacklisted/symlink/ignored paths must never appear in uploads"
    );
}
