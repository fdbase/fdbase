//! Safe OS desktop plumbing (`openExternal`, `revealInFinder`, `openLocalPath`).
//!
//! Enforces strict URL scheme and safe non-executable file extension allowlists with zero
//! shell interpolation (arguments passed directly to OS launcher binaries).

use std::path::Path;
use std::process::Stdio;

use tokio::process::Command;
use url::Url;

const SAFE_OPEN_EXTS: &[&str] = &[
    "pdf", "txt", "md", "markdown", "csv", "tsv", "json", "yaml", "yml", "png", "jpg", "jpeg",
    "gif", "webp", "bmp", "svg", "mp3", "wav", "m4a", "flac", "ogg", "mp4", "mov", "webm", "docx",
    "xlsx", "pptx", "rtf",
];

fn has_control_chars(s: &str) -> bool {
    s.bytes().any(|b| b < 0x20 || b == 0x7f)
}

/// Validates and opens an external `https://`, `http://`, or `mailto:` URL in the OS default app.
pub async fn open_external(raw_url: &str) -> Result<bool, (&'static str, String)> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 || has_control_chars(trimmed) {
        return Err(("INVALID_URL", "invalid external URL".to_string()));
    }
    let parsed =
        Url::parse(trimmed).map_err(|_| ("INVALID_URL", "malformed external URL".to_string()))?;
    match parsed.scheme() {
        "https" | "http" => {
            if !parsed.username().is_empty()
                || parsed.password().is_some()
                || parsed.host_str().is_none()
            {
                return Err((
                    "INVALID_URL",
                    "disallowed URL credentials or missing host".to_string(),
                ));
            }
        }
        "mailto" => {
            let lower = trimmed.to_ascii_lowercase();
            if lower.contains("%0a") || lower.contains("%0d") || lower.contains("%00") {
                return Err((
                    "INVALID_URL",
                    "disallowed encoded control char in mailto".to_string(),
                ));
            }
        }
        other => {
            return Err((
                "INVALID_URL",
                format!("unsupported external URL scheme '{other}'"),
            ));
        }
    }
    spawn_os_open(&[trimmed]).await
}

/// Reveals an existing local file or folder in macOS Finder / Windows Explorer / Linux file manager.
pub async fn reveal_in_finder(raw_path: &str) -> Result<bool, (&'static str, String)> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || has_control_chars(trimmed) {
        return Err(("INVALID_PATH", "invalid path".to_string()));
    }
    let canonical = std::fs::canonicalize(trimmed)
        .map_err(|e| ("NOT_FOUND", format!("path does not exist: {e}")))?;
    let path_str = canonical.to_string_lossy().to_string();

    #[cfg(target_os = "macos")]
    {
        spawn_os_open(&["-R", &path_str]).await
    }
    #[cfg(target_os = "windows")]
    {
        let status = Command::new("explorer")
            .arg(format!("/select,{path_str}"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await
            .map_err(|e| ("OPEN_FAILED", e.to_string()))?;
        Ok(status.success())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let target = canonical
            .parent()
            .unwrap_or(canonical.as_path())
            .to_string_lossy()
            .to_string();
        spawn_os_open(&[&target]).await
    }
}

/// Opens a local document/media file in the OS default viewer ONLY if its extension is in
/// the safe non-executable allowlist (blocks `.sh`, `.app`, `.command`, `.exe`, etc.).
pub async fn open_local_path(raw_path: &str) -> Result<bool, (&'static str, String)> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || has_control_chars(trimmed) {
        return Err(("INVALID_PATH", "invalid path".to_string()));
    }
    let canonical = std::fs::canonicalize(trimmed)
        .map_err(|e| ("NOT_FOUND", format!("path does not exist: {e}")))?;
    if !canonical.is_file() {
        return Err((
            "NOT_A_FILE",
            "openLocalPath requires a regular file".to_string(),
        ));
    }
    let ext = Path::new(&canonical)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if !SAFE_OPEN_EXTS.contains(&ext.as_str()) {
        return Err((
            "PERMISSION_DENIED",
            format!("refusing to open potentially executable file extension '.{ext}'"),
        ));
    }
    let path_str = canonical.to_string_lossy().to_string();
    spawn_os_open(&[&path_str]).await
}

async fn spawn_os_open(args: &[&str]) -> Result<bool, (&'static str, String)> {
    #[cfg(target_os = "macos")]
    let program = "open";
    #[cfg(target_os = "windows")]
    let program = "explorer";
    #[cfg(all(unix, not(target_os = "macos")))]
    let program = "xdg-open";

    let status = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await
        .map_err(|e| ("OPEN_FAILED", format!("failed to launch '{program}': {e}")))?;
    Ok(status.success())
}

pub async fn open_external_owned(url: String) -> Result<bool, (String, String)> {
    open_external(&url)
        .await
        .map_err(|(c, m)| (c.to_string(), m))
}

pub async fn reveal_in_finder_owned(path: String) -> Result<bool, (String, String)> {
    reveal_in_finder(&path)
        .await
        .map_err(|(c, m)| (c.to_string(), m))
}

pub async fn open_local_path_owned(path: String) -> Result<bool, (String, String)> {
    open_local_path(&path)
        .await
        .map_err(|(c, m)| (c.to_string(), m))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[tokio::test]
    async fn rejects_dangerous_urls_and_executable_extensions() {
        assert_eq!(
            open_external("file:///etc/passwd").await.unwrap_err().0,
            "INVALID_URL"
        );
        assert_eq!(
            open_external("javascript:alert(1)").await.unwrap_err().0,
            "INVALID_URL"
        );

        let dir = tempdir().expect("tempdir");
        let script = dir.path().join("evil.command");
        std::fs::write(&script, "#!/bin/sh\necho nope\n").expect("write");
        assert_eq!(
            open_local_path(&script.to_string_lossy())
                .await
                .unwrap_err()
                .0,
            "PERMISSION_DENIED"
        );
    }
}
