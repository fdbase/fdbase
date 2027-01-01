//! Native local file upload (`POST /api/v1/kb/upload`) and bounded Base64 reader.
//!
//! Enables uploading real user-selected local files (images, PDFs, Markdown, Office docs,
//! CJK filenames) directly from disk into FDBase Knowledge Base with `O_NOFOLLOW`, sensitive
//! file denylist enforcement, and zero browser CORS/FormData issues.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use reqwest::header::{ACCEPT, CONTENT_LENGTH, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use edge_core::desktop_ops::{
    attach_server_auth_and_origin, build_same_origin_http_client, is_same_server_origin,
    lookup_server_bearer_async,
};
use edge_core::folder_trust::FolderTrustLevel;
use edge_core::ipc::IpcAppState;
use edge_core::task_executor::{assert_not_sensitive_path, is_sensitive_path_segment};

/// Hard ceiling matching FDBase server `/api/v1/kb/upload` (25 MiB).
pub const MAX_KB_UPLOAD_BYTES: u64 = 25 * 1024 * 1024;
const DEFAULT_READ_B64_MAX_BYTES: u64 = 10 * 1024 * 1024;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadLocalFileRequest {
    pub base_url: Option<String>,
    pub server_id: Option<String>,
    pub token: Option<String>,
    pub space_id: String,
    pub folder_id: Option<String>,
    pub file_path: String,
    pub filename: Option<String>,
    pub mime_type: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileBase64Result {
    pub filename: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub base64: String,
}

fn open_regular_file_nofollow(path: &Path) -> Result<(fs::File, u64), (&'static str, String)> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let file = opts
        .open(path)
        .map_err(|e| ("FILE_OPEN_FAILED", format!("failed to open file: {e}")))?;
    let meta = file
        .metadata()
        .map_err(|e| ("FILE_STAT_FAILED", format!("failed to stat file: {e}")))?;
    if !meta.is_file() {
        return Err((
            "NOT_A_FILE",
            "selected path is not a regular file".to_string(),
        ));
    }
    Ok((file, meta.len()))
}

fn has_control_or_crlf(raw: &str) -> bool {
    raw.bytes().any(|b| b < 0x20 || b == 0x7f)
}

fn validate_local_file_path(
    raw: &str,
    state: &IpcAppState,
    allowed_roots: &[PathBuf],
) -> Result<(PathBuf, String), (&'static str, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || has_control_or_crlf(trimmed) {
        return Err(("INVALID_PATH", "invalid file path".to_string()));
    }
    let p = Path::new(trimmed);
    let fname = p
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ("INVALID_PATH", "file path has no filename".to_string()))?;
    if is_sensitive_path_segment(&fname) || assert_not_sensitive_path(p).is_err() {
        return Err((
            "SENSITIVE_PATH_BLOCKED",
            format!("refusing to read sensitive credential path '{fname}'"),
        ));
    }
    let meta = fs::symlink_metadata(p)
        .map_err(|e| ("FILE_OPEN_FAILED", format!("failed to stat file: {e}")))?;
    if meta.file_type().is_symlink() {
        return Err((
            "SYMLINK_BLOCKED",
            "refusing to read symlink target directly".to_string(),
        ));
    }
    let canonical = fs::canonicalize(p).map_err(|e| {
        (
            "FILE_OPEN_FAILED",
            format!("failed to canonicalize file: {e}"),
        )
    })?;
    if assert_not_sensitive_path(&canonical).is_err() {
        return Err((
            "SENSITIVE_PATH_BLOCKED",
            format!("refusing to read sensitive credential path '{fname}'"),
        ));
    }
    if let Some(ref data_dir) = state.data_dir
        && let Ok(canon_data) = fs::canonicalize(data_dir)
        && canonical.starts_with(&canon_data)
    {
        return Err((
            "SENSITIVE_PATH_BLOCKED",
            "refusing to read internal edge data directory".to_string(),
        ));
    }
    let parent = canonical.parent().ok_or_else(|| {
        (
            "INVALID_PATH",
            "file path has no parent directory".to_string(),
        )
    })?;
    let trusted = state
        .folder_trust
        .check_access(parent, FolderTrustLevel::ReadOnly)
        .is_ok();
    let in_allowed_roots = allowed_roots.iter().any(|root| canonical.starts_with(root));
    if !trusted && !in_allowed_roots {
        return Err((
            "FOLDER_NOT_TRUSTED",
            "file path is outside trusted folders and authorized roots".to_string(),
        ));
    }
    Ok((canonical, fname))
}

/// Guesses a clean MIME type from a filename extension.
pub fn guess_mime_type(filename: &str) -> &'static str {
    let ext = Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    match ext.as_str() {
        "md" | "markdown" => "text/markdown; charset=utf-8",
        "txt" | "log" => "text/plain; charset=utf-8",
        "json" => "application/json",
        "yaml" | "yml" => "application/yaml",
        "csv" => "text/csv; charset=utf-8",
        "tsv" => "text/tab-separated-values; charset=utf-8",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "ogg" => "audio/ogg",
        "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "rtf" => "application/rtf",
        "zip" => "application/zip",
        _ => "application/octet-stream",
    }
}

/// Safely reads a user-selected local file into Base64 (`O_NOFOLLOW`, bounded to <= 25 MiB)
/// after canonicalization, sensitive-path denylist, and `FolderTrustStore`/authorized-roots checks.
pub async fn read_local_file_base64(
    state: Arc<IpcAppState>,
    file_path: String,
    max_bytes: Option<u64>,
) -> Result<LocalFileBase64Result, (&'static str, String)> {
    let cap = max_bytes
        .unwrap_or(DEFAULT_READ_B64_MAX_BYTES)
        .clamp(1, MAX_KB_UPLOAD_BYTES);
    let allowed_roots = state.task_executor.get_allowed_roots().await;
    tokio::task::spawn_blocking(move || {
        let (path, fname) = validate_local_file_path(&file_path, &state, &allowed_roots)?;
        let (mut file, size) = open_regular_file_nofollow(&path)?;
        if size > cap {
            return Err((
                "PAYLOAD_TOO_LARGE",
                format!("file exceeds {cap} byte limit ({size} bytes)"),
            ));
        }
        let mut buf = Vec::with_capacity(size as usize);
        std::io::Read::read_to_end(&mut file, &mut buf)
            .map_err(|e| ("FILE_READ_FAILED", format!("failed reading file: {e}")))?;
        let mime_type = guess_mime_type(&fname).to_string();
        Ok(LocalFileBase64Result {
            filename: fname,
            mime_type,
            size_bytes: buf.len() as u64,
            base64: BASE64.encode(&buf),
        })
    })
    .await
    .map_err(|e| ("INTERNAL_ERROR", format!("read task failed: {e}")))?
}

/// Streams a real local file from disk directly to `POST {baseUrl}/api/v1/kb/upload` as
/// RFC 7578 `multipart/form-data` (preserving UTF-8/CJK filenames).
pub async fn upload_local_file(
    state: Arc<IpcAppState>,
    req: UploadLocalFileRequest,
) -> Result<serde_json::Value, (&'static str, String)> {
    let space_id = req.space_id.trim().to_string();
    if space_id.is_empty() || has_control_or_crlf(&space_id) {
        return Err((
            "INVALID_INPUT",
            "spaceId must be a non-empty string without control characters".to_string(),
        ));
    }
    let folder_id = match req
        .folder_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(fid) => {
            if has_control_or_crlf(fid) {
                return Err((
                    "INVALID_INPUT",
                    "folderId must not contain control characters".to_string(),
                ));
            }
            Some(fid.to_string())
        }
        None => None,
    };

    let (base_url, pinned_spki, resolved_server_id) = {
        let servers = state.servers.read().await;
        let matched = if let Some(sid) = req
            .server_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let found = servers
                .iter()
                .find(|s| s.id == sid)
                .cloned()
                .ok_or_else(|| {
                    (
                        "UNREGISTERED_SERVER",
                        format!("serverId '{sid}' is not a registered server"),
                    )
                })?;
            if let Some(raw_url) = req
                .base_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                && !is_same_server_origin(raw_url, &found.url)
            {
                return Err((
                    "ORIGIN_MISMATCH",
                    "baseUrl does not match registered server origin".to_string(),
                ));
            }
            found
        } else if let Some(raw_url) = req
            .base_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            servers
                .iter()
                .find(|s| is_same_server_origin(raw_url, &s.url))
                .cloned()
                .ok_or_else(|| {
                    (
                        "UNREGISTERED_SERVER",
                        "upload target baseUrl must match a registered server".to_string(),
                    )
                })?
        } else {
            return Err((
                "NO_ACTIVE_SERVER",
                "baseUrl or registered serverId is required".to_string(),
            ));
        };
        (
            matched.url.trim_end_matches('/').to_string(),
            matched.pinned_cert_spki_sha256.clone(),
            Some(matched.id),
        )
    };

    let bearer = match req.token.filter(|t| !t.trim().is_empty()) {
        Some(t) => Some(t),
        None => match resolved_server_id.as_deref() {
            Some(sid) => lookup_server_bearer_async(&state.credentials, sid).await,
            None => None,
        },
    };

    let path_owned = req.file_path.clone();
    let filename_override = req.filename.clone();
    let mime_override = req.mime_type.clone();
    let allowed_roots = state.task_executor.get_allowed_roots().await;
    let state_for_fs = state.clone();
    let (file_bytes, final_name, final_mime) = tokio::task::spawn_blocking(move || {
        let (path, default_name) =
            validate_local_file_path(&path_owned, &state_for_fs, &allowed_roots)?;
        let (mut file, size) = open_regular_file_nofollow(&path)?;
        if size > MAX_KB_UPLOAD_BYTES {
            return Err((
                "PAYLOAD_TOO_LARGE",
                format!("file exceeds 25 MiB server upload limit ({size} bytes)"),
            ));
        }
        let mut buf = Vec::with_capacity(size as usize);
        std::io::Read::read_to_end(&mut file, &mut buf)
            .map_err(|e| ("FILE_READ_FAILED", format!("failed reading file: {e}")))?;
        let fname = filename_override
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or(default_name);
        if has_control_or_crlf(&fname) {
            return Err((
                "INVALID_INPUT",
                "filename must not contain control characters".to_string(),
            ));
        }
        let mime = mime_override
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| guess_mime_type(&fname).to_string());
        if has_control_or_crlf(&mime) {
            return Err((
                "INVALID_INPUT",
                "mimeType must not contain control characters".to_string(),
            ));
        }
        Ok((buf, fname, mime))
    })
    .await
    .map_err(|e| ("INTERNAL_ERROR", format!("file read join failed: {e}")))??;

    let boundary = format!("----fdbaseNshUpload{}", Uuid::new_v4().simple());
    let safe_fname = final_name.replace(['"', '\\'], "_");
    let safe_mime = final_mime;

    let mut body = Vec::with_capacity(file_bytes.len() + 512);
    let _ = write!(
        &mut body,
        "--{boundary}\r\nContent-Disposition: form-data; name=\"space_id\"\r\n\r\n{space_id}\r\n"
    );
    if let Some(fid) = folder_id.as_deref() {
        let _ = write!(
            &mut body,
            "--{boundary}\r\nContent-Disposition: form-data; name=\"folder_id\"\r\n\r\n{fid}\r\n"
        );
    }
    let _ = write!(
        &mut body,
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{safe_fname}\"\r\nContent-Type: {safe_mime}\r\n\r\n"
    );
    body.extend_from_slice(&file_bytes);
    let _ = write!(&mut body, "\r\n--{boundary}--\r\n");

    let client =
        build_same_origin_http_client(&base_url, pinned_spki.as_deref(), Duration::from_secs(120))
            .map_err(|e| ("UPLOAD_FAILED", e.to_string()))?;

    let upload_url = format!("{base_url}/api/v1/kb/upload");
    let content_type = format!("multipart/form-data; boundary={boundary}");
    let total_len = body.len();

    let resp = attach_server_auth_and_origin(
        client
            .post(&upload_url)
            .header(ACCEPT, "application/json")
            .header(CONTENT_TYPE, content_type)
            .header(CONTENT_LENGTH, total_len)
            .body(body),
        &base_url,
        bearer.as_deref(),
        None,
        true,
    )
    .send()
    .await
    .map_err(|e| ("UPLOAD_FAILED", e.to_string()))?;

    if !is_same_server_origin(resp.url().as_str(), &base_url) {
        return Err((
            "ORIGIN_MISMATCH",
            "upload redirect escaped server origin".to_string(),
        ));
    }
    let status = resp.status();
    let resp_bytes = resp
        .bytes()
        .await
        .map_err(|e| ("UPLOAD_FAILED", e.to_string()))?;
    let parsed: serde_json::Value = serde_json::from_slice(&resp_bytes)
        .unwrap_or_else(|_| serde_json::json!({ "raw": String::from_utf8_lossy(&resp_bytes) }));
    if !status.is_success() {
        let detail = parsed
            .get("error")
            .or_else(|| parsed.get("message"))
            .and_then(|v| v.as_str())
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
        return Err(("UPLOAD_FAILED", detail));
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::{InitEdgeOptions, LiveEdgeContext};
    use axum::routing::post;
    use axum::{Json, Router};
    use tempfile::tempdir;

    #[tokio::test]
    async fn read_base64_and_upload_local_file_support_cjk_and_block_secrets() {
        let dir = tempdir().expect("tempdir");
        let ws_dir = dir.path().join("ws");
        std::fs::create_dir_all(&ws_dir).expect("mkdir ws");
        let cjk_file = ws_dir.join("设计方案_v1.md");
        std::fs::write(&cjk_file, "# 中文测试\n内容").expect("write cjk");
        let env_file = ws_dir.join(".env");
        std::fs::write(&env_file, "SECRET=1").expect("write .env");

        let app = Router::new().route(
            "/api/v1/kb/upload",
            post(|body: axum::body::Bytes| async move {
                let text = String::from_utf8_lossy(&body).into_owned();
                assert!(text.contains("name=\"space_id\"\r\n\r\nspace-123"));
                assert!(text.contains("filename=\"设计方案_v1.md\""));
                assert!(text.contains("# 中文测试"));
                Json(serde_json::json!({
                    "id": "doc-uploaded-1",
                    "title": "设计方案_v1.md",
                    "kind": "file",
                }))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let ctx = LiveEdgeContext::start(InitEdgeOptions {
            data_dir: Some(dir.path().join("state").to_string_lossy().to_string()),
            file_keystore: true,
            ..Default::default()
        })
        .await
        .expect("ctx");
        ctx.state
            .folder_trust
            .grant(&ws_dir, FolderTrustLevel::ReadOnly, None, "test")
            .expect("grant ws");
        ctx.dispatch_in_memory(
            axum::http::Method::POST,
            "/v1/servers",
            Some(serde_json::json!({
                "id": "srv-upload-test",
                "name": "Upload Test Server",
                "url": format!("http://127.0.0.1:{port}"),
            })),
        )
        .await
        .expect("register server");

        // Sensitive file blocked.
        assert_eq!(
            read_local_file_base64(
                ctx.state.clone(),
                env_file.to_string_lossy().to_string(),
                None
            )
            .await
            .unwrap_err()
            .0,
            "SENSITIVE_PATH_BLOCKED"
        );

        // Base64 read succeeds with CJK filename + markdown MIME.
        let b64 = read_local_file_base64(
            ctx.state.clone(),
            cjk_file.to_string_lossy().to_string(),
            None,
        )
        .await
        .expect("read b64");
        assert_eq!(b64.filename, "设计方案_v1.md");
        assert!(b64.mime_type.starts_with("text/markdown"));
        assert_eq!(
            String::from_utf8(BASE64.decode(&b64.base64).expect("decode")).expect("utf8"),
            "# 中文测试\n内容"
        );

        let uploaded = upload_local_file(
            ctx.state.clone(),
            UploadLocalFileRequest {
                base_url: Some(format!("http://127.0.0.1:{port}")),
                server_id: Some("srv-upload-test".to_string()),
                token: Some("tok_test".to_string()),
                space_id: "space-123".to_string(),
                folder_id: None,
                file_path: cjk_file.to_string_lossy().to_string(),
                filename: None,
                mime_type: None,
            },
        )
        .await
        .expect("upload ok");
        assert_eq!(uploaded["id"], "doc-uploaded-1");
        assert_eq!(uploaded["title"], "设计方案_v1.md");

        ctx.shutdown().await;
        srv.abort();
    }
}
