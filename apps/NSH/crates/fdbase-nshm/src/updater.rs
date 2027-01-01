//! In-app incremental updater bridge connecting `fdbase-nshm` to the server's `fdbase-updater`
//! endpoints (`/api/v1/updater/check`, `/api/v1/updater/releases`, `/api/v1/updater/jobs`),
//! managing SHA-256 verified artifact downloads and safe restart handoff.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::{RwLock, broadcast};
use url::Url;

use edge_core::compute_node::read_reqwest_body_bounded;
use edge_core::credentials::ensure_private_dir;
use edge_core::desktop_ops::{
    attach_server_auth_and_origin, build_same_origin_http_client, is_same_server_origin,
    lookup_server_bearer_async,
};
use edge_core::ipc::{EdgeEvent, EdgeEventReplayRing, IpcAppState};
use edge_core::task_executor::assert_loopback_url;

const MAX_UPDATER_JSON_BYTES: usize = 512 * 1024;
const MAX_UPDATE_ARTIFACT_BYTES: usize = 256 * 1024 * 1024; // 256 MiB ceiling

/// Lifecycle phase of the desktop in-app incremental updater.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopUpdaterPhase {
    Idle,
    Checking,
    UpToDate,
    Available,
    Downloading,
    Verified,
    ReadyToRestart,
    Error,
}

/// Snapshot of desktop updater state exposed to the NSH UI.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdaterStatus {
    pub phase: DesktopUpdaterPhase,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub update_available: bool,
    pub channel: Option<String>,
    pub notes_md: String,
    pub published_at: Option<String>,
    pub artifact_url: Option<String>,
    pub expected_sha256: Option<String>,
    pub downloaded_path: Option<String>,
    pub verified_sha256: Option<String>,
    pub last_checked_at: Option<String>,
    pub error: Option<String>,
}

/// Request options for checking updates against a configured server.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterCheckRequest {
    pub server_id: Option<String>,
    pub server_url: Option<String>,
    pub bearer_token: Option<String>,
}

/// Request to download and SHA-256 verify an update artifact.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterDownloadRequest {
    pub server_id: Option<String>,
    pub version: Option<String>,
    pub artifact_url: Option<String>,
    pub expected_sha256: Option<String>,
    pub bearer_token: Option<String>,
}

/// Request to trigger restart handoff for a verified staged update.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterRestartRequest {
    /// When `true`, writes the handoff marker and emits the restart event without killing the process.
    #[serde(default)]
    pub dry_run: bool,
}

/// Result returned when triggering an in-app restart for a staged update.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterRestartResult {
    pub scheduled: bool,
    pub dry_run: bool,
    pub target_version: String,
    pub artifact_path: String,
    pub verified_sha256: String,
    pub handoff_marker_path: String,
}

/// Stateful in-process manager for desktop update checks, verified downloads, and restart handoff.
pub struct DesktopUpdaterManager {
    data_dir: PathBuf,
    cache_dir: PathBuf,
    events_tx: broadcast::Sender<EdgeEvent>,
    event_replay: Arc<EdgeEventReplayRing>,
    status: RwLock<DesktopUpdaterStatus>,
}

impl DesktopUpdaterManager {
    pub fn new(
        current_version: String,
        data_dir: PathBuf,
        cache_dir: PathBuf,
        events_tx: broadcast::Sender<EdgeEvent>,
        event_replay: Arc<EdgeEventReplayRing>,
    ) -> Self {
        Self {
            data_dir,
            cache_dir,
            events_tx,
            event_replay,
            status: RwLock::new(DesktopUpdaterStatus {
                phase: DesktopUpdaterPhase::Idle,
                current_version,
                latest_version: None,
                update_available: false,
                channel: None,
                notes_md: String::new(),
                published_at: None,
                artifact_url: None,
                expected_sha256: None,
                downloaded_path: None,
                verified_sha256: None,
                last_checked_at: None,
                error: None,
            }),
        }
    }

    pub async fn status(&self) -> DesktopUpdaterStatus {
        self.status.read().await.clone()
    }

    fn emit_status(&self, snap: &DesktopUpdaterStatus) {
        if let Ok(val) = serde_json::to_value(snap) {
            self.event_replay
                .emit(&self.events_tx, "updater_state", val);
        }
    }

    /// Queries `GET /api/v1/updater/check` (and optionally `/api/v1/updater/releases`) on the
    /// resolved FDBase server and updates the in-process updater status.
    pub async fn check_updates(
        &self,
        state: &Arc<IpcAppState>,
        req: UpdaterCheckRequest,
    ) -> Result<DesktopUpdaterStatus, (&'static str, String)> {
        let (server_url, bearer, pinned_spki) = resolve_updater_server(
            state,
            req.server_id.as_deref(),
            req.server_url.as_deref(),
            req.bearer_token.as_deref(),
        )
        .await?;

        {
            let mut st = self.status.write().await;
            st.phase = DesktopUpdaterPhase::Checking;
            st.error = None;
        }
        self.emit_status(&self.status().await);

        let client = build_same_origin_http_client(
            &server_url,
            pinned_spki.as_deref(),
            Duration::from_secs(15),
        )
        .map_err(|e| ("UPDATER_HTTP_ERROR", e.to_string()))?;

        let check_url = format!("{server_url}/api/v1/updater/check");
        let resp = attach_server_auth_and_origin(
            client
                .get(&check_url)
                .header(reqwest::header::ACCEPT, "application/json"),
            &server_url,
            bearer.as_deref(),
            None,
            true,
        )
        .send()
        .await
        .map_err(|e| ("UPDATER_CHECK_FAILED", e.to_string()))?;

        if !is_same_server_origin(resp.url().as_str(), &server_url) {
            return Err((
                "ORIGIN_MISMATCH",
                "updater redirect escaped server origin".into(),
            ));
        }
        if !resp.status().is_success() {
            let msg = format!("updater check HTTP {}", resp.status().as_u16());
            let mut st = self.status.write().await;
            st.phase = DesktopUpdaterPhase::Error;
            st.error = Some(msg.clone());
            let snap = st.clone();
            drop(st);
            self.emit_status(&snap);
            return Err(("UPDATER_CHECK_FAILED", msg));
        }

        let bytes = read_reqwest_body_bounded(resp, MAX_UPDATER_JSON_BYTES)
            .await
            .map_err(|e| ("UPDATER_CHECK_FAILED", e.to_string()))?;
        let body: Value = serde_json::from_slice(&bytes)
            .map_err(|e| ("UPDATER_INVALID_RESPONSE", e.to_string()))?;

        let update_available = body
            .get("update_available")
            .or_else(|| body.get("updateAvailable"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let latest_version = body
            .get("latest_version")
            .or_else(|| body.get("latestVersion"))
            .and_then(|v| v.as_str())
            .map(ToString::to_string);
        let notes_md = body
            .get("notes_md")
            .or_else(|| body.get("notesMd"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let channel = body
            .get("channel")
            .and_then(|v| v.as_str())
            .map(ToString::to_string);
        let published_at = body
            .get("published_at")
            .or_else(|| body.get("publishedAt"))
            .and_then(|v| v.as_str())
            .map(ToString::to_string);

        // Best-effort lookup of artifact URL + SHA-256 from `/api/v1/updater/releases?limit=1`
        let (mut artifact_url, mut expected_sha256) = (None, None);
        if update_available {
            let rel_url = format!("{server_url}/api/v1/updater/releases?limit=1");
            if let Ok(rel_resp) = attach_server_auth_and_origin(
                client
                    .get(&rel_url)
                    .header(reqwest::header::ACCEPT, "application/json"),
                &server_url,
                bearer.as_deref(),
                None,
                true,
            )
            .send()
            .await
                && rel_resp.status().is_success()
                && let Ok(rel_bytes) =
                    read_reqwest_body_bounded(rel_resp, MAX_UPDATER_JSON_BYTES).await
                && let Ok(Value::Array(releases)) = serde_json::from_slice::<Value>(&rel_bytes)
                && let Some(first) = releases.first()
            {
                let (u, s) = extract_release_artifact(first, &server_url);
                artifact_url = u;
                expected_sha256 = s;
            }
        }

        let snap = {
            let mut st = self.status.write().await;
            st.phase = if update_available {
                DesktopUpdaterPhase::Available
            } else {
                DesktopUpdaterPhase::UpToDate
            };
            st.latest_version = latest_version;
            st.update_available = update_available;
            st.channel = channel;
            st.notes_md = notes_md;
            st.published_at = published_at;
            st.artifact_url = artifact_url;
            st.expected_sha256 = expected_sha256;
            st.last_checked_at = Some(Utc::now().to_rfc3339());
            st.error = None;
            st.clone()
        };
        self.emit_status(&snap);
        Ok(snap)
    }

    /// Downloads the update artifact to `<cache_dir>/updates/<version>/`, verifies its SHA-256
    /// digest (fail-closed on mismatch), and transitions state to `ready_to_restart`.
    pub async fn download_and_verify(
        &self,
        state: &Arc<IpcAppState>,
        req: UpdaterDownloadRequest,
    ) -> Result<DesktopUpdaterStatus, (&'static str, String)> {
        let current = self.status().await;
        let version = req
            .version
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or(current.latest_version)
            .ok_or_else(|| {
                (
                    "UPDATER_NO_VERSION",
                    "no target update version available; run updater_check first".to_string(),
                )
            })?;
        let artifact_url = req
            .artifact_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or(current.artifact_url)
            .ok_or_else(|| {
                (
                    "UPDATER_NO_ARTIFACT_URL",
                    "artifactUrl is required for update download".to_string(),
                )
            })?;
        let expected_sha = req
            .expected_sha256
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_ascii_lowercase())
            .or_else(|| current.expected_sha256.map(|s| s.to_ascii_lowercase()))
            .ok_or_else(|| {
                (
                    "UPDATER_NO_CHECKSUM",
                    "expectedSha256 is required for fail-closed update verification".to_string(),
                )
            })?;

        validate_artifact_download_url(&artifact_url)?;

        let (_srv_url, bearer, pinned_spki) = match resolve_updater_server(
            state,
            req.server_id.as_deref(),
            Some(&artifact_url),
            req.bearer_token.as_deref(),
        )
        .await
        {
            Ok(v) => v,
            Err(_) => (artifact_url.clone(), req.bearer_token.clone(), None),
        };

        {
            let mut st = self.status.write().await;
            st.phase = DesktopUpdaterPhase::Downloading;
            st.latest_version = Some(version.clone());
            st.artifact_url = Some(artifact_url.clone());
            st.expected_sha256 = Some(expected_sha.clone());
            st.error = None;
        }
        self.emit_status(&self.status().await);

        let client = build_same_origin_http_client(
            &artifact_url,
            pinned_spki.as_deref(),
            Duration::from_secs(120),
        )
        .map_err(|e| ("UPDATER_HTTP_ERROR", e.to_string()))?;

        let resp = attach_server_auth_and_origin(
            client.get(&artifact_url),
            &artifact_url,
            bearer.as_deref(),
            None,
            false,
        )
        .send()
        .await
        .map_err(|e| ("UPDATER_DOWNLOAD_FAILED", e.to_string()))?;

        if !resp.status().is_success() {
            let msg = format!("artifact download HTTP {}", resp.status().as_u16());
            let mut st = self.status.write().await;
            st.phase = DesktopUpdaterPhase::Error;
            st.error = Some(msg.clone());
            let snap = st.clone();
            drop(st);
            self.emit_status(&snap);
            return Err(("UPDATER_DOWNLOAD_FAILED", msg));
        }

        let bytes = read_reqwest_body_bounded(resp, MAX_UPDATE_ARTIFACT_BYTES)
            .await
            .map_err(|e| ("UPDATER_DOWNLOAD_FAILED", e.to_string()))?;

        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        let actual_sha = hex::encode(hasher.finalize());
        if actual_sha != expected_sha {
            let msg = format!(
                "update artifact SHA-256 mismatch (expected {expected_sha}, got {actual_sha})"
            );
            let mut st = self.status.write().await;
            st.phase = DesktopUpdaterPhase::Error;
            st.error = Some(msg.clone());
            let snap = st.clone();
            drop(st);
            self.emit_status(&snap);
            return Err(("UPDATER_CHECKSUM_MISMATCH", msg));
        }

        let safe_ver: String = version
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
            .collect();
        let stage_dir = self.cache_dir.join("updates").join(if safe_ver.is_empty() {
            "staged"
        } else {
            &safe_ver
        });
        ensure_private_dir(&stage_dir)
            .map_err(|e| ("UPDATER_STAGE_FAILED", format!("create stage dir: {e}")))?;
        let artifact_path = stage_dir.join("update.pkg");
        tokio::fs::write(&artifact_path, &bytes)
            .await
            .map_err(|e| {
                (
                    "UPDATER_STAGE_FAILED",
                    format!("write staged artifact: {e}"),
                )
            })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ =
                std::fs::set_permissions(&artifact_path, std::fs::Permissions::from_mode(0o600));
        }

        let snap = {
            let mut st = self.status.write().await;
            st.phase = DesktopUpdaterPhase::ReadyToRestart;
            st.downloaded_path = Some(artifact_path.to_string_lossy().to_string());
            st.verified_sha256 = Some(actual_sha);
            st.error = None;
            st.clone()
        };
        self.emit_status(&snap);
        Ok(snap)
    }

    /// Re-verifies the staged artifact on disk, writes `<data_dir>/pending-update.json` (`0600`),
    /// and emits `updater_restart_requested` so the NSH shell can apply the update and relaunch.
    pub async fn trigger_restart(
        &self,
        req: UpdaterRestartRequest,
    ) -> Result<UpdaterRestartResult, (&'static str, String)> {
        let st = self.status().await;
        if st.phase != DesktopUpdaterPhase::ReadyToRestart
            && st.phase != DesktopUpdaterPhase::Verified
        {
            return Err((
                "UPDATER_NOT_READY",
                "no verified update artifact is staged for restart".to_string(),
            ));
        }
        let target_version = st
            .latest_version
            .clone()
            .unwrap_or_else(|| "unknown".to_string());
        let artifact_path = st.downloaded_path.clone().ok_or_else(|| {
            (
                "UPDATER_NOT_READY",
                "missing staged artifact path".to_string(),
            )
        })?;
        let expected_sha = st.verified_sha256.clone().ok_or_else(|| {
            (
                "UPDATER_NOT_READY",
                "missing verified SHA-256 digest".to_string(),
            )
        })?;

        let bytes = tokio::fs::read(&artifact_path)
            .await
            .map_err(|e| ("UPDATER_STAGE_MISSING", e.to_string()))?;
        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        let actual_sha = hex::encode(hasher.finalize());
        if actual_sha != expected_sha {
            return Err((
                "UPDATER_CHECKSUM_MISMATCH",
                "staged artifact failed pre-restart SHA-256 re-verification".to_string(),
            ));
        }

        ensure_private_dir(&self.data_dir)
            .map_err(|e| ("UPDATER_HANDOFF_FAILED", e.to_string()))?;
        let marker_path = self.data_dir.join("pending-update.json");
        let handoff_doc = serde_json::json!({
            "targetVersion": target_version,
            "artifactPath": artifact_path,
            "sha256": actual_sha,
            "requestedAt": Utc::now().to_rfc3339(),
            "dryRun": req.dry_run,
        });
        let encoded = serde_json::to_vec_pretty(&handoff_doc)
            .map_err(|e| ("UPDATER_HANDOFF_FAILED", e.to_string()))?;
        tokio::fs::write(&marker_path, &encoded)
            .await
            .map_err(|e| ("UPDATER_HANDOFF_FAILED", e.to_string()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&marker_path, std::fs::Permissions::from_mode(0o600));
        }

        let res = UpdaterRestartResult {
            scheduled: true,
            dry_run: req.dry_run,
            target_version,
            artifact_path,
            verified_sha256: actual_sha,
            handoff_marker_path: marker_path.to_string_lossy().to_string(),
        };
        if let Ok(val) = serde_json::to_value(&res) {
            self.event_replay
                .emit(&self.events_tx, "updater_restart_requested", val);
        }
        Ok(res)
    }
}

fn validate_artifact_download_url(raw: &str) -> Result<(), (&'static str, String)> {
    let parsed =
        Url::parse(raw).map_err(|e| ("INVALID_INPUT", format!("invalid artifact URL: {e}")))?;
    match parsed.scheme() {
        "https" => Ok(()),
        "http" => {
            assert_loopback_url(raw).map_err(|_| {
                (
                    "INSECURE_ORIGIN",
                    "update artifact download requires HTTPS for non-loopback hosts".to_string(),
                )
            })?;
            Ok(())
        }
        other => Err((
            "INVALID_INPUT",
            format!("unsupported artifact URL scheme '{other}'"),
        )),
    }
}

fn resolve_artifact_url(raw: &str, server_url: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with('/') {
        format!("{}{trimmed}", server_url.trim_end_matches('/'))
    } else {
        trimmed.to_string()
    }
}

fn matches_host_platform(artifact: &Value) -> bool {
    let Some(os) = artifact.get("os").and_then(|v| v.as_str()) else {
        return false;
    };
    let Some(arch) = artifact.get("arch").and_then(|v| v.as_str()) else {
        return false;
    };
    let os_ok = match std::env::consts::OS {
        "macos" => os.eq_ignore_ascii_case("darwin") || os.eq_ignore_ascii_case("macos"),
        other => os.eq_ignore_ascii_case(other),
    };
    let arch_ok = match std::env::consts::ARCH {
        "aarch64" => arch.eq_ignore_ascii_case("arm64") || arch.eq_ignore_ascii_case("aarch64"),
        "x86_64" => arch.eq_ignore_ascii_case("amd64") || arch.eq_ignore_ascii_case("x86_64"),
        other => arch.eq_ignore_ascii_case(other),
    };
    os_ok && arch_ok
}

fn extract_release_artifact(release: &Value, server_url: &str) -> (Option<String>, Option<String>) {
    let artifacts = release
        .get("artifacts")
        .or_else(|| release.get("manifest").and_then(|m| m.get("artifacts")))
        .and_then(|v| v.as_array());
    if let Some(arr) = artifacts
        && let Some(chosen) = arr
            .iter()
            .find(|a| matches_host_platform(a))
            .or_else(|| arr.first())
    {
        let url = chosen
            .get("url")
            .and_then(|v| v.as_str())
            .map(|u| resolve_artifact_url(u, server_url));
        let sha = chosen
            .get("sha256")
            .and_then(|v| v.as_str())
            .map(ToString::to_string);
        return (url, sha);
    }
    (
        release
            .get("artifact_url")
            .or_else(|| release.get("artifactUrl"))
            .and_then(|v| v.as_str())
            .map(|u| resolve_artifact_url(u, server_url)),
        release
            .get("sha256")
            .or_else(|| release.get("expectedSha256"))
            .and_then(|v| v.as_str())
            .map(ToString::to_string),
    )
}

async fn resolve_updater_server(
    state: &Arc<IpcAppState>,
    server_id: Option<&str>,
    server_url_override: Option<&str>,
    bearer_override: Option<&str>,
) -> Result<(String, Option<String>, Option<String>), (&'static str, String)> {
    if let Some(raw_url) = server_url_override.map(str::trim).filter(|s| !s.is_empty()) {
        let base = raw_url.trim_end_matches('/').to_string();
        return Ok((base, bearer_override.map(ToString::to_string), None));
    }

    let servers = state.servers.read().await.clone();
    let target = if let Some(sid) = server_id.map(str::trim).filter(|s| !s.is_empty()) {
        servers.into_iter().find(|s| s.id == sid)
    } else {
        servers
            .iter()
            .find(|s| s.id == "local")
            .cloned()
            .or_else(|| servers.into_iter().next())
    };

    let srv = target.ok_or_else(|| {
        (
            "SERVER_NOT_FOUND",
            "no configured FDBase server found for updater check".to_string(),
        )
    })?;

    let bearer = match bearer_override.map(str::trim).filter(|s| !s.is_empty()) {
        Some(t) => Some(t.to_string()),
        None => lookup_server_bearer_async(&state.credentials, &srv.id).await,
    };

    Ok((
        srv.url.trim_end_matches('/').to_string(),
        bearer,
        srv.pinned_cert_spki_sha256,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::{InitEdgeOptions, LiveEdgeContext};
    use tempfile::tempdir;

    #[tokio::test]
    async fn updater_check_download_verify_and_dry_run_restart_roundtrip() {
        let dir = tempdir().expect("tempdir");
        let ctx = LiveEdgeContext::start(InitEdgeOptions {
            data_dir: Some(dir.path().to_string_lossy().to_string()),
            file_cache_dir: None,
            resources_dir: None,
            app_version: Some("0.3.0".to_string()),
            file_keystore: true,
        })
        .await
        .expect("start ctx");

        let artifact_bytes = b"FDBase-macOS-incremental-update-payload-v0.4.0".to_vec();
        let mut hasher = Sha256::new();
        hasher.update(&artifact_bytes);
        let artifact_sha = hex::encode(hasher.finalize());

        let sha_for_rel = artifact_sha.clone();
        let payload_for_dl = artifact_bytes.clone();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let origin = format!("{}://127.0.0.1:{port}", "http");
        let dl_url = format!("{origin}/downloads/fdbase-0.4.0.pkg");
        let dl_url_for_rel = dl_url.clone();

        let mock_app = axum::Router::new()
            .route(
                "/api/v1/updater/check",
                axum::routing::get(|| async {
                    axum::Json(serde_json::json!({
                        "current_version": "0.3.0",
                        "latest_version": "0.4.0",
                        "update_available": true,
                        "notes_md": "## What's New\n- Faster local PG17",
                        "published_at": "2027-01-01T00:00:00Z",
                        "channel": "stable"
                    }))
                }),
            )
            .route(
                "/api/v1/updater/releases",
                axum::routing::get(move || {
                    let u = dl_url_for_rel.clone();
                    let s = sha_for_rel.clone();
                    async move {
                        axum::Json(serde_json::json!([{
                            "version": "0.4.0",
                            "artifacts": [{ "url": u, "sha256": s }]
                        }]))
                    }
                }),
            )
            .route(
                "/downloads/fdbase-0.4.0.pkg",
                axum::routing::get(move || {
                    let body = payload_for_dl.clone();
                    async move { body }
                }),
            );
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, mock_app).await;
        });

        let checked = ctx
            .updater
            .check_updates(
                &ctx.state,
                UpdaterCheckRequest {
                    server_id: None,
                    server_url: Some(origin.clone()),
                    bearer_token: Some("tok_admin".to_string()),
                },
            )
            .await
            .expect("check updates");
        assert_eq!(checked.phase, DesktopUpdaterPhase::Available);
        assert!(checked.update_available);
        assert_eq!(checked.latest_version.as_deref(), Some("0.4.0"));
        assert_eq!(
            checked.expected_sha256.as_deref(),
            Some(artifact_sha.as_str())
        );

        // Mismatched checksum MUST fail closed
        let bad_dl = ctx
            .updater
            .download_and_verify(
                &ctx.state,
                UpdaterDownloadRequest {
                    server_id: None,
                    version: Some("0.4.0".to_string()),
                    artifact_url: Some(dl_url.clone()),
                    expected_sha256: Some("0000000000000000".to_string()),
                    bearer_token: None,
                },
            )
            .await;
        assert!(bad_dl.is_err());

        // Valid checksum succeeds & transitions to ReadyToRestart
        let good_dl = ctx
            .updater
            .download_and_verify(
                &ctx.state,
                UpdaterDownloadRequest {
                    server_id: None,
                    version: Some("0.4.0".to_string()),
                    artifact_url: Some(dl_url),
                    expected_sha256: Some(artifact_sha.clone()),
                    bearer_token: None,
                },
            )
            .await
            .expect("download and verify");
        assert_eq!(good_dl.phase, DesktopUpdaterPhase::ReadyToRestart);
        assert_eq!(
            good_dl.verified_sha256.as_deref(),
            Some(artifact_sha.as_str())
        );

        // Trigger dry-run restart writes pending-update.json handoff marker
        let restarted = ctx
            .updater
            .trigger_restart(UpdaterRestartRequest { dry_run: true })
            .await
            .expect("trigger restart");
        assert!(restarted.scheduled);
        assert!(restarted.dry_run);
        assert!(std::path::Path::new(&restarted.handoff_marker_path).is_file());

        handle.abort();
        ctx.shutdown().await;
    }
}
