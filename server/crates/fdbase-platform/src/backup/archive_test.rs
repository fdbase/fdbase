use std::fs;

use super::*;

#[test]
fn tar_zst_streaming_extract_rejects_zip_bomb_without_temp_tar()
-> Result<(), Box<dyn std::error::Error>> {
    let Some(zstd) = find_binary_on_path("zstd") else {
        return Ok(());
    };
    let dir = TempDirGuard::new("fdbase-zst-bomb-test")?;
    let stage = dir.path().join("stage");
    fs::create_dir_all(&stage)?;
    // 256 KiB of zeros compresses to < 1 KiB with zstd, testing bounded streaming decompression.
    fs::write(stage.join("bomb.bin"), vec![0u8; 256 * 1024])?;

    let archive_path = dir.path().join("bomb.tar.zst");
    let files = collect_regular_files(&stage)?;
    write_tar_zst(&files, &archive_path, Some(&zstd))?;

    let out_dir = dir.path().join("out");
    fs::create_dir_all(&out_dir)?;
    let res = extract_archive_safely(&archive_path, &out_dir, Some(&zstd), 64 * 1024);
    let Err(err) = res else {
        return Err("expected zip-bomb .tar.zst exceeding max_archive_bytes to fail".into());
    };
    assert!(
        err.to_string()
            .contains("exceeds maximum allowed decompressed size"),
        "unexpected error: {err}"
    );
    // Must stream directly from zstd stdout without leaving any `.extract-*.tar` on disk.
    for entry in fs::read_dir(&out_dir)? {
        let name = entry?.file_name().to_string_lossy().into_owned();
        assert!(
            !name.starts_with(".extract-"),
            "streaming zstd extract must not create temp tar file: {name}"
        );
    }
    Ok(())
}

#[test]
fn swap_blobs_surfaces_rollback_failure_with_prev_backup_path()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = TempDirGuard::new("fdbase-rollback-err-test")?;
    let restore_stage = dir.path().join(".blobs.restore-1");
    let prev_backup = dir.path().join(".blobs.prev-1");
    let live_blobs = dir.path().join("blobs");
    fs::create_dir_all(&restore_stage)?;
    fs::create_dir_all(&prev_backup)?;
    // Non-empty destination directory forces both swap and rollback `rename` to fail with ENOTEMPTY.
    fs::create_dir_all(&live_blobs)?;
    fs::write(live_blobs.join("blocker.bin"), b"occupied")?;
    fs::write(prev_backup.join("precious.bin"), b"keep-me")?;

    let Err(err) = swap_blobs_dir_with_rollback(&restore_stage, &prev_backup, &live_blobs, true)
    else {
        return Err("expected swap+rollback failure when live_blobs is non-empty".into());
    };
    let msg = err.to_string();
    assert!(
        msg.contains("CRITICAL") && msg.contains(&prev_backup.display().to_string()),
        "error must surface CRITICAL rollback failure and prev_backup path, got: {msg}"
    );
    assert!(
        !msg.contains("(rolled back)"),
        "error must not claim rolled back when rollback failed: {msg}"
    );
    assert!(prev_backup.join("precious.bin").exists());
    Ok(())
}
