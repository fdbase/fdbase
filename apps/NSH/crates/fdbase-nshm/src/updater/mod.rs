//! In-app incremental updater bridge for FDBase NSH Desktop.
//!
//! Supports:
//! - Desktop-first release manifest resolution (`FDBASE_DESKTOP_UPDATE_MANIFEST_URL` ->
//!   default `https://fdbase.com/releases/desktop-manifest.json`, skipped when `FDBASE_OFFLINE=1`
//!   or when an explicit `server_url` override is supplied).
//! - Fail-closed Ed25519 manifest signature verification (raw 32-byte base64 or RFC 8410 SPKI PEM)
//!   and fail-closed SHA-256 artifact verification.
//! - Honest `Unconfigured` phase (never marks `UpToDate` unless a release manifest was actually
//!   verified with a concrete `latest_version`).
//! - Server update metadata awareness (`server_version`, `server_update_available`) cleanly
//!   decoupled from macOS `.app` bundles.
//! - Persistent status metadata (`<data_dir>/updater-state.json`, `0600`) across app restarts.
//! - Safe macOS `.app` atomic swap + rollback + relaunch handoff script (`apply-update.sh`, `0700`)
//!   with `dry_run: true` test-safe mode.

mod crypto;
mod macos_handoff;
mod server_check;
mod types;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::{RwLock, broadcast};

use edge_core::compute_node::read_reqwest_body_bounded;
use edge_core::credentials::ensure_private_dir;
use edge_core::desktop_ops::{
    attach_server_auth_and_origin, build_same_origin_http_client, is_same_server_origin,
};
use edge_core::ipc::{EdgeEvent, EdgeEventReplayRing, IpcAppState};

pub use crypto::{is_newer_semver, parse_ed25519_public_key, verify_ed25519_signature};
pub use types::{
    DesktopUpdaterPhase, DesktopUpdaterStatus, UpdaterCheckRequest, UpdaterDownloadRequest,
    UpdaterRestartRequest, UpdaterRestartResult,
};

use crypto::{
    DesktopManifestSource, extract_release_artifact, fetch_detached_signature,
    load_persisted_state, origin_from_url, probe_connected_server_meta,
    resolve_desktop_manifest_source, resolve_desktop_public_key, resolve_updater_server,
    sanitize_version_segment, save_persisted_state, staged_artifact_filename,
    validate_artifact_download_url,
};
#[cfg(target_os = "macos")]
use macos_handoff::{prepare_macos_app_update_handoff, spawn_detached_shell_script};

/// Default public manifest URL for FDBase desktop app releases (decoupled from server binaries).
pub const DEFAULT_DESKTOP_UPDATE_MANIFEST_URL: &str =
    "https://fdbase.com/releases/desktop-manifest.json";

pub(crate) const MAX_UPDATER_JSON_BYTES: usize = 512 * 1024;
pub(crate) const MAX_SIGNATURE_BYTES: usize = 4096;
const MAX_UPDATE_ARTIFACT_BYTES: usize = 512 * 1024 * 1024; // 512 MiB ceiling for macOS .app archives

/// Stateful in-process manager for desktop update checks, verified downloads, and restart handoff.
pub struct DesktopUpdaterManager {
    data_dir: PathBuf,
    cache_dir: PathBuf,
    events_tx: broadcast::Sender<EdgeEvent>,
    event_replay: Arc<EdgeEventReplayRing>,
    pub(super) status: RwLock<DesktopUpdaterStatus>,
}

impl DesktopUpdaterManager {
    pub fn new(
        current_version: String,
        data_dir: PathBuf,
        cache_dir: PathBuf,
        events_tx: broadcast::Sender<EdgeEvent>,
        event_replay: Arc<EdgeEventReplayRing>,
    ) -> Self {
        let mut initial = DesktopUpdaterStatus {
            phase: DesktopUpdaterPhase::Idle,
            current_version: current_version.clone(),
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
            source_url: None,
            server_version: None,
            server_update_available: false,
            message: None,
        };

        if let Some(persisted) = load_persisted_state(&data_dir) {
            initial.last_checked_at = persisted.last_checked_at;
            initial.channel = persisted.channel;
            initial.source_url = persisted.source_url;
            initial.server_version = persisted.server_version;
            initial.server_update_available = persisted.server_update_available;
            let same_version = persisted.current_version.as_deref() == Some(&current_version);
            if same_version {
                match persisted.phase {
                    DesktopUpdaterPhase::UpToDate if persisted.latest_version.is_some() => {
                        initial.phase = DesktopUpdaterPhase::UpToDate;
                        initial.latest_version = persisted.latest_version;
                        initial.message = persisted.message;
                    }
                    DesktopUpdaterPhase::Unconfigured => {
                        initial.phase = DesktopUpdaterPhase::Unconfigured;
                        initial.latest_version = None;
                        initial.message = persisted.message;
                    }
                    _ => {}
                }
            }
        }

        Self {
            data_dir,
            cache_dir,
            events_tx,
            event_replay,
            status: RwLock::new(initial),
        }
    }

    pub async fn status(&self) -> DesktopUpdaterStatus {
        self.status.read().await.clone()
    }

    pub(super) fn emit_status(&self, snap: &DesktopUpdaterStatus) {
        if let Ok(val) = serde_json::to_value(snap) {
            self.event_replay
                .emit(&self.events_tx, "updater_state", val);
        }
    }

    pub(super) fn persist_status(&self, snap: &DesktopUpdaterStatus) {
        if let Err(err) = save_persisted_state(&self.data_dir, snap) {
            tracing::warn!(error = %err, "failed to persist desktop updater state");
        }
    }

    /// Checks for desktop updates using desktop-first manifest resolution (decoupled from server
    /// binary updates), falling back to an explicit or connected FDBase server `/api/v1/updater/check`
    /// when desktop manifest is skipped/disabled. Never reports `UpToDate` without a verified release.
    pub async fn check_updates(
        &self,
        state: &Arc<IpcAppState>,
        req: UpdaterCheckRequest,
    ) -> Result<DesktopUpdaterStatus, (&'static str, String)> {
        {
            let mut st = self.status.write().await;
            st.phase = DesktopUpdaterPhase::Checking;
            st.error = None;
            st.message = None;
        }
        self.emit_status(&self.status().await);

        match resolve_desktop_manifest_source(&req) {
            DesktopManifestSource::Explicit(manifest_url) => {
                self.check_desktop_manifest(state, &req, manifest_url, false)
                    .await
            }
            DesktopManifestSource::DefaultRemote(manifest_url) => {
                self.check_desktop_manifest(state, &req, manifest_url, true)
                    .await
            }
            DesktopManifestSource::None => self.check_server_updater_endpoint(state, &req).await,
        }
    }

    pub(super) async fn fail_check(
        &self,
        source_url: Option<String>,
        code: &'static str,
        msg: String,
    ) -> Result<DesktopUpdaterStatus, (&'static str, String)> {
        let snap = {
            let mut st = self.status.write().await;
            st.phase = DesktopUpdaterPhase::Error;
            st.error = Some(msg.clone());
            st.message = Some(msg.clone());
            if source_url.is_some() {
                st.source_url = source_url;
            }
            st.last_checked_at = Some(Utc::now().to_rfc3339());
            st.clone()
        };
        self.persist_status(&snap);
        self.emit_status(&snap);
        Err((code, msg))
    }

    async fn check_desktop_manifest(
        &self,
        state: &Arc<IpcAppState>,
        req: &UpdaterCheckRequest,
        manifest_url: String,
        is_default_remote: bool,
    ) -> Result<DesktopUpdaterStatus, (&'static str, String)> {
        validate_artifact_download_url(&manifest_url)?;

        let client = build_same_origin_http_client(&manifest_url, None, Duration::from_secs(15))
            .map_err(|e| ("UPDATER_HTTP_ERROR", e.to_string()))?;

        let resp = match client
            .get(&manifest_url)
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
        {
            Ok(r) => r,
            Err(err) => {
                return self
                    .fail_check(
                        Some(manifest_url),
                        "UPDATER_CHECK_FAILED",
                        format!("failed to fetch desktop release manifest: {err}"),
                    )
                    .await;
            }
        };

        if !is_same_server_origin(resp.url().as_str(), &manifest_url) {
            return self
                .fail_check(
                    Some(manifest_url),
                    "ORIGIN_MISMATCH",
                    "desktop manifest redirect escaped source origin".to_string(),
                )
                .await;
        }

        if resp.status() == reqwest::StatusCode::NOT_FOUND && is_default_remote {
            let (server_version, server_update_available) = probe_connected_server_meta(
                state,
                req.server_id.as_deref(),
                req.bearer_token.as_deref(),
            )
            .await;
            let snap = {
                let mut st = self.status.write().await;
                st.phase = DesktopUpdaterPhase::Unconfigured;
                st.latest_version = None;
                st.update_available = false;
                st.artifact_url = None;
                st.expected_sha256 = None;
                st.notes_md.clear();
                st.published_at = None;
                st.source_url = Some(manifest_url);
                st.server_version = server_version;
                st.server_update_available = server_update_available;
                st.message = Some("Desktop release channel is not published yet".to_string());
                st.last_checked_at = Some(Utc::now().to_rfc3339());
                st.error = None;
                st.clone()
            };
            self.persist_status(&snap);
            self.emit_status(&snap);
            return Ok(snap);
        }

        if !resp.status().is_success() {
            return self
                .fail_check(
                    Some(manifest_url),
                    "UPDATER_CHECK_FAILED",
                    format!("desktop manifest check HTTP {}", resp.status().as_u16()),
                )
                .await;
        }

        let header_sig = resp
            .headers()
            .get("x-fdbase-signature")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        let bytes = match read_reqwest_body_bounded(resp, MAX_UPDATER_JSON_BYTES).await {
            Ok(b) => b,
            Err(err) => {
                return self
                    .fail_check(
                        Some(manifest_url),
                        "UPDATER_CHECK_FAILED",
                        format!("failed reading desktop manifest body: {err}"),
                    )
                    .await;
            }
        };

        // Fail-closed Ed25519 signature verification before parsing manifest JSON when public key is configured.
        if let Some(public_key) = resolve_desktop_public_key(req) {
            let sig_b64 = match fetch_detached_signature(&client, &manifest_url, header_sig).await {
                Ok(sig) => sig,
                Err(err) => {
                    return self
                        .fail_check(Some(manifest_url), "UPDATER_SIGNATURE_MISSING", err)
                        .await;
                }
            };
            if let Err(err) = verify_ed25519_signature(&public_key, &bytes, &sig_b64) {
                return self
                    .fail_check(Some(manifest_url), "UPDATER_SIGNATURE_INVALID", err)
                    .await;
            }
        }

        let body: Value = match serde_json::from_slice(&bytes) {
            Ok(v) => v,
            Err(err) => {
                return self
                    .fail_check(
                        Some(manifest_url),
                        "UPDATER_INVALID_RESPONSE",
                        format!("invalid desktop manifest JSON: {err}"),
                    )
                    .await;
            }
        };

        // Reject expired manifests fail-closed.
        if let Some(expires_raw) = body
            .get("expires_at")
            .or_else(|| body.get("expiresAt"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            match DateTime::parse_from_rfc3339(expires_raw) {
                Ok(exp) if exp.with_timezone(&Utc) < Utc::now() => {
                    return self
                        .fail_check(
                            Some(manifest_url),
                            "UPDATER_MANIFEST_EXPIRED",
                            format!("desktop release manifest expired at {expires_raw}"),
                        )
                        .await;
                }
                Ok(_) => {}
                Err(err) => {
                    return self
                        .fail_check(
                            Some(manifest_url),
                            "UPDATER_INVALID_RESPONSE",
                            format!("invalid manifest expires_at timestamp: {err}"),
                        )
                        .await;
                }
            }
        }

        let Some(latest_ver) = body
            .get("version")
            .or_else(|| body.get("latest_version"))
            .or_else(|| body.get("latestVersion"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
        else {
            return self
                .fail_check(
                    Some(manifest_url),
                    "UPDATER_INVALID_RESPONSE",
                    "desktop release manifest is missing a valid version".to_string(),
                )
                .await;
        };

        let current_ver = self.status.read().await.current_version.clone();
        let update_available = match is_newer_semver(&current_ver, &latest_ver) {
            Ok(newer) => newer,
            Err(err) => {
                return self
                    .fail_check(Some(manifest_url), "UPDATER_INVALID_RESPONSE", err)
                    .await;
            }
        };

        let channel = body
            .get("channel")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| req.channel.clone());
        let notes_md = body
            .get("notes_md")
            .or_else(|| body.get("notesMd"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let published_at = body
            .get("published_at")
            .or_else(|| body.get("publishedAt"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        let base_origin = origin_from_url(&manifest_url);
        let (artifact_url, expected_sha256) = if update_available {
            extract_release_artifact(&body, &base_origin)
        } else {
            (None, None)
        };

        let (server_version, server_update_available) = probe_connected_server_meta(
            state,
            req.server_id.as_deref(),
            req.bearer_token.as_deref(),
        )
        .await;

        let snap = {
            let mut st = self.status.write().await;
            st.phase = if update_available {
                DesktopUpdaterPhase::Available
            } else {
                DesktopUpdaterPhase::UpToDate
            };
            st.latest_version = Some(latest_ver);
            st.update_available = update_available;
            st.channel = channel;
            st.notes_md = notes_md;
            st.published_at = published_at;
            st.artifact_url = artifact_url;
            st.expected_sha256 = expected_sha256;
            st.source_url = Some(manifest_url);
            st.server_version = server_version;
            st.server_update_available = server_update_available;
            st.message = None;
            st.last_checked_at = Some(Utc::now().to_rfc3339());
            st.error = None;
            st.clone()
        };
        self.persist_status(&snap);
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

        let safe_ver = sanitize_version_segment(&version);
        let stage_dir = self.cache_dir.join("updates").join(&safe_ver);
        ensure_private_dir(&stage_dir)
            .map_err(|e| ("UPDATER_STAGE_FAILED", format!("create stage dir: {e}")))?;
        let filename = staged_artifact_filename(&artifact_url, &bytes);
        let artifact_path = stage_dir.join(filename);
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
    /// and when `dry_run == false` on macOS extracts the verified `.app` bundle, writes and spawns
    /// a detached atomic swap & rollback script (`<cache_dir>/updates/apply-update.sh`, `0700`).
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

        let artifact_pb = PathBuf::from(&artifact_path);
        let bytes = tokio::fs::read(&artifact_pb)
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

        let (helper_script_path, app_bundle_path) = if req.dry_run {
            (None, None)
        } else {
            #[cfg(target_os = "macos")]
            {
                let current_exe = std::env::current_exe().map_err(|e| {
                    (
                        "UPDATER_UNSUPPORTED_RUNTIME",
                        format!("failed to determine current executable path: {e}"),
                    )
                })?;
                let cache_dir = self.cache_dir.clone();
                let artifact_clone = artifact_pb.clone();
                let version_clone = target_version.clone();
                let parent_pid = std::process::id();

                let prepared = tokio::task::spawn_blocking(move || {
                    prepare_macos_app_update_handoff(
                        &current_exe,
                        parent_pid,
                        &artifact_clone,
                        &version_clone,
                        &cache_dir,
                    )
                })
                .await
                .map_err(|e| {
                    (
                        "UPDATER_HANDOFF_FAILED",
                        format!("handoff task failed: {e}"),
                    )
                })??;

                spawn_detached_shell_script(&prepared.script_path)?;
                (
                    Some(prepared.script_path.to_string_lossy().to_string()),
                    Some(prepared.target_app_bundle.to_string_lossy().to_string()),
                )
            }
            #[cfg(not(target_os = "macos"))]
            {
                return Err((
                    "UPDATER_UNSUPPORTED_PLATFORM",
                    "In-place desktop bundle replacement is currently supported on macOS .app bundles only".to_string(),
                ));
            }
        };

        ensure_private_dir(&self.data_dir)
            .map_err(|e| ("UPDATER_HANDOFF_FAILED", e.to_string()))?;
        let marker_path = self.data_dir.join("pending-update.json");
        let handoff_doc = serde_json::json!({
            "targetVersion": target_version,
            "artifactPath": artifact_path,
            "sha256": actual_sha,
            "requestedAt": Utc::now().to_rfc3339(),
            "dryRun": req.dry_run,
            "helperScriptPath": helper_script_path,
            "appBundlePath": app_bundle_path,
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
            helper_script_path,
            app_bundle_path,
        };
        if let Ok(val) = serde_json::to_value(&res) {
            self.event_replay
                .emit(&self.events_tx, "updater_restart_requested", val);
        }
        Ok(res)
    }
}

#[cfg(test)]
mod tests {
    use std::fs::File;
    use std::path::Path;

    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD as BASE64;
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use tar::EntryType;
    use tempfile::tempdir;

    use super::crypto::{ED25519_SPKI_DER_PREFIX, PEM_PUBLIC_KEY_FOOTER, PEM_PUBLIC_KEY_HEADER};
    use super::macos_handoff::{
        detect_enclosing_app_bundle, extract_tar_gz_safely, prepare_macos_app_update_handoff,
        validate_writable_app_bundle,
    };
    use super::*;
    use crate::runtime::{InitEdgeOptions, LiveEdgeContext};

    fn make_tar_gz_with_app(out_path: &Path, bundle_name: &str, binary_content: &[u8]) {
        let file = File::create(out_path).expect("create tar.gz");
        let enc = flate2::write::GzEncoder::new(file, flate2::Compression::default());
        let mut builder = tar::Builder::new(enc);

        let mut dir_hdr = tar::Header::new_gnu();
        dir_hdr.set_entry_type(EntryType::Directory);
        dir_hdr.set_size(0);
        dir_hdr.set_mode(0o755);
        dir_hdr.set_cksum();
        builder
            .append_data(
                &mut dir_hdr,
                format!("{bundle_name}/Contents/MacOS"),
                std::io::empty(),
            )
            .expect("append dir");

        let mut bin_hdr = tar::Header::new_gnu();
        bin_hdr.set_entry_type(EntryType::Regular);
        bin_hdr.set_size(binary_content.len() as u64);
        bin_hdr.set_mode(0o755);
        bin_hdr.set_cksum();
        builder
            .append_data(
                &mut bin_hdr,
                format!("{bundle_name}/Contents/MacOS/FDBase"),
                binary_content,
            )
            .expect("append binary");

        let enc = builder.into_inner().expect("finish tar");
        enc.finish().expect("finish gzip");
    }

    #[tokio::test]
    async fn updater_check_download_verify_and_dry_run_restart_roundtrip() {
        let dir = tempdir().expect("tempdir");
        let ctx = LiveEdgeContext::start(InitEdgeOptions {
            data_dir: Some(dir.path().to_string_lossy().to_string()),
            file_cache_dir: None,
            resources_dir: None,
            app_version: Some("1.0.0".to_string()),
            file_keystore: true,
        })
        .await
        .expect("start ctx");

        let artifact_bytes = b"FDBase-macOS-incremental-update-payload-v1.1.0".to_vec();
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
        let dl_url = format!("{origin}/downloads/fdbase-1.1.0.pkg");
        let dl_url_for_rel = dl_url.clone();

        let mock_app = axum::Router::new()
            .route(
                "/api/v1/updater/check",
                axum::routing::get(|| async {
                    axum::Json(serde_json::json!({
                        "status": "available",
                        "current_version": "1.0.0",
                        "latest_version": "1.1.0",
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
                            "version": "1.1.0",
                            "artifacts": [{ "url": u, "sha256": s }]
                        }]))
                    }
                }),
            )
            .route(
                "/downloads/fdbase-1.1.0.pkg",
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
                    ..Default::default()
                },
            )
            .await
            .expect("check updates");
        assert_eq!(checked.phase, DesktopUpdaterPhase::Available);
        assert!(checked.update_available);
        assert_eq!(checked.latest_version.as_deref(), Some("1.1.0"));
        assert_eq!(
            checked.expected_sha256.as_deref(),
            Some(artifact_sha.as_str())
        );

        let bad_dl = ctx
            .updater
            .download_and_verify(
                &ctx.state,
                UpdaterDownloadRequest {
                    server_id: None,
                    version: Some("1.1.0".to_string()),
                    artifact_url: Some(dl_url.clone()),
                    expected_sha256: Some("0000000000000000".to_string()),
                    bearer_token: None,
                },
            )
            .await;
        assert!(bad_dl.is_err());

        let good_dl = ctx
            .updater
            .download_and_verify(
                &ctx.state,
                UpdaterDownloadRequest {
                    server_id: None,
                    version: Some("1.1.0".to_string()),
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

        let restarted = ctx
            .updater
            .trigger_restart(UpdaterRestartRequest { dry_run: true })
            .await
            .expect("trigger restart");
        assert!(restarted.scheduled);
        assert!(restarted.dry_run);
        assert!(Path::new(&restarted.handoff_marker_path).is_file());

        handle.abort();
        ctx.shutdown().await;
    }

    #[tokio::test]
    async fn updater_never_fakes_up_to_date_when_server_unconfigured_and_persists_state() {
        let dir = tempdir().expect("tempdir");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let origin = format!("{}://127.0.0.1:{port}", "http");

        let mock_app = axum::Router::new().route(
            "/api/v1/updater/check",
            axum::routing::get(|| async {
                axum::Json(serde_json::json!({
                    "status": "unconfigured",
                    "current_version": "1.0.0",
                    "latest_version": null,
                    "update_available": false,
                    "message": "No update manifest URL configured"
                }))
            }),
        );
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, mock_app).await;
        });

        let ctx = LiveEdgeContext::start(InitEdgeOptions {
            data_dir: Some(dir.path().to_string_lossy().to_string()),
            file_cache_dir: None,
            resources_dir: None,
            app_version: None,
            file_keystore: true,
        })
        .await
        .expect("start ctx");

        let checked = ctx
            .updater
            .check_updates(
                &ctx.state,
                UpdaterCheckRequest {
                    server_url: Some(origin),
                    ..Default::default()
                },
            )
            .await
            .expect("unconfigured check succeeds honestly");
        assert_eq!(checked.current_version, "1.0.0");
        assert_eq!(checked.phase, DesktopUpdaterPhase::Unconfigured);
        assert!(!checked.update_available);
        assert!(checked.latest_version.is_none());
        assert!(checked.last_checked_at.is_some());
        assert!(checked.message.is_some());
        let saved_checked_at = checked.last_checked_at.clone();

        ctx.shutdown().await;
        handle.abort();

        let ctx2 = LiveEdgeContext::start(InitEdgeOptions {
            data_dir: Some(dir.path().to_string_lossy().to_string()),
            file_cache_dir: None,
            resources_dir: None,
            app_version: None,
            file_keystore: true,
        })
        .await
        .expect("restart ctx");
        let restored = ctx2.updater.status().await;
        assert_eq!(restored.phase, DesktopUpdaterPhase::Unconfigured);
        assert_eq!(restored.last_checked_at, saved_checked_at);
        ctx2.shutdown().await;
    }

    #[tokio::test]
    async fn desktop_manifest_ed25519_verification_is_fail_closed_and_selects_macos_archive() {
        let dir = tempdir().expect("tempdir");
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).expect("keygen");
        let key_pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).expect("from pkcs8");
        let pub_b64 = BASE64.encode(key_pair.public_key().as_ref());

        let manifest_json = serde_json::json!({
            "version": "1.2.0",
            "channel": "stable",
            "min_compatible_version": "1.0.0",
            "published_at": "2027-01-02T03:40:07Z",
            "expires_at": "2099-01-01T00:00:00Z",
            "seq": 2,
            "notes_md": "## 1.2.0\n- Real macOS self-update",
            "artifacts": [
                {
                    "os": "darwin",
                    "arch": "arm64",
                    "url": "/releases/FDBase-v1.2.0-darwin-arm64.dmg",
                    "sha256": "dmgsha",
                    "signature_b64": "",
                    "size_bytes": 100
                },
                {
                    "os": "darwin",
                    "arch": "arm64",
                    "url": "/releases/FDBase-v1.2.0-darwin-arm64.tar.gz",
                    "sha256": "tarsha",
                    "signature_b64": "",
                    "size_bytes": 90
                }
            ]
        });
        let manifest_bytes = serde_json::to_vec(&manifest_json).expect("serialize");
        let good_sig = BASE64.encode(key_pair.sign(&manifest_bytes).as_ref());
        let bad_sig = BASE64.encode([0x42u8; 64]);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let origin = format!("{}://127.0.0.1:{port}", "http");

        let m_good = manifest_bytes.clone();
        let s_good = good_sig.clone();
        let m_bad = manifest_bytes.clone();
        let s_bad = bad_sig.clone();

        let mock_app = axum::Router::new()
            .route(
                "/good/desktop-manifest.json",
                axum::routing::get(move || {
                    let b = m_good.clone();
                    async move { b }
                }),
            )
            .route(
                "/good/desktop-manifest.json.sig",
                axum::routing::get(move || {
                    let s = s_good.clone();
                    async move { s }
                }),
            )
            .route(
                "/bad/desktop-manifest.json",
                axum::routing::get(move || {
                    let b = m_bad.clone();
                    async move { b }
                }),
            )
            .route(
                "/bad/desktop-manifest.json.sig",
                axum::routing::get(move || {
                    let s = s_bad.clone();
                    async move { s }
                }),
            );
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, mock_app).await;
        });

        let ctx = LiveEdgeContext::start(InitEdgeOptions {
            data_dir: Some(dir.path().to_string_lossy().to_string()),
            file_cache_dir: None,
            resources_dir: None,
            app_version: Some("1.0.0".to_string()),
            file_keystore: true,
        })
        .await
        .expect("start ctx");

        let bad = ctx
            .updater
            .check_updates(
                &ctx.state,
                UpdaterCheckRequest {
                    manifest_url: Some(format!("{origin}/bad/desktop-manifest.json")),
                    manifest_public_key: Some(pub_b64.clone()),
                    ..Default::default()
                },
            )
            .await;
        assert!(bad.is_err());

        let good = ctx
            .updater
            .check_updates(
                &ctx.state,
                UpdaterCheckRequest {
                    manifest_url: Some(format!("{origin}/good/desktop-manifest.json")),
                    manifest_public_key: Some(pub_b64),
                    ..Default::default()
                },
            )
            .await
            .expect("valid signed desktop manifest");
        assert_eq!(good.phase, DesktopUpdaterPhase::Available);
        assert_eq!(good.latest_version.as_deref(), Some("1.2.0"));
        assert!(good.update_available);
        assert_eq!(
            good.source_url.as_deref(),
            Some(format!("{origin}/good/desktop-manifest.json").as_str())
        );
        if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
            assert_eq!(
                good.artifact_url.as_deref(),
                Some(format!("{origin}/releases/FDBase-v1.2.0-darwin-arm64.tar.gz").as_str())
            );
            assert_eq!(good.expected_sha256.as_deref(), Some("tarsha"));
        }

        handle.abort();
        ctx.shutdown().await;
    }

    #[test]
    fn macos_app_bundle_detection_and_handoff_script_generation() {
        let dir = tempdir().expect("tempdir");
        let apps_dir = dir.path().join("Applications With Space");
        let fake_app = apps_dir.join("FDBase.app");
        let fake_exe = fake_app.join("Contents/MacOS/FDBase");
        std::fs::create_dir_all(fake_exe.parent().expect("parent")).expect("mkdir");
        std::fs::write(&fake_exe, b"old-binary").expect("write old");

        assert_eq!(
            detect_enclosing_app_bundle(&fake_exe),
            Some(fake_app.clone())
        );
        assert_eq!(
            detect_enclosing_app_bundle(Path::new("/usr/local/bin/fdbase")),
            None
        );
        assert!(
            validate_writable_app_bundle(Path::new(
                "/private/var/folders/xx/AppTranslocation/ABC/d/FDBase.app"
            ))
            .is_err()
        );

        let archive_path = dir.path().join("FDBase-v1.2.0-darwin-arm64.tar.gz");
        make_tar_gz_with_app(&archive_path, "FDBase.app", b"new-binary-1.2.0");

        let cache_dir = dir.path().join("cache");
        let prepared = prepare_macos_app_update_handoff(
            &fake_exe,
            999_999,
            &archive_path,
            "1.2.0",
            &cache_dir,
        )
        .expect("prepare handoff");

        assert_eq!(prepared.target_app_bundle, fake_app);
        assert!(
            cache_dir
                .join("updates/extract-1.2.0-999999/FDBase.app/Contents/MacOS/FDBase")
                .is_file()
        );
        assert!(prepared.script_path.is_file());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&prepared.script_path)
                .expect("meta")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o700);
        }

        let syntax_check = std::process::Command::new("/bin/sh")
            .arg("-n")
            .arg(&prepared.script_path)
            .status()
            .expect("sh -n");
        assert!(syntax_check.success());
    }

    #[test]
    fn tar_extraction_rejects_path_traversal() {
        let dir = tempdir().expect("tempdir");
        let bad_tar = dir.path().join("evil.tar.gz");
        let file = File::create(&bad_tar).expect("create");
        let enc = flate2::write::GzEncoder::new(file, flate2::Compression::default());
        let mut builder = tar::Builder::new(enc);
        let mut hdr = tar::Header::new_gnu();
        hdr.set_entry_type(EntryType::Regular);
        hdr.set_size(4);
        hdr.set_mode(0o644);
        let path_bytes = b"../escape.txt";
        hdr.as_gnu_mut().expect("gnu").name[..path_bytes.len()].copy_from_slice(path_bytes);
        hdr.set_cksum();
        builder
            .append(&hdr, &b"evil"[..])
            .expect("append traversal");
        builder.into_inner().expect("inner").finish().expect("fin");

        let out = dir.path().join("extract");
        std::fs::create_dir_all(&out).expect("mkdir");
        let res = extract_tar_gz_safely(&bad_tar, &out);
        assert!(res.is_err());
    }

    #[test]
    fn semver_and_ed25519_spki_pem_helpers_work() {
        assert!(is_newer_semver("1.0.0", "1.0.1").expect("cmp"));
        assert!(is_newer_semver("1.0.0-beta.1", "1.0.0").expect("cmp"));
        assert!(!is_newer_semver("1.0.0", "1.0.0").expect("cmp"));
        assert!(!is_newer_semver("1.2.0", "1.1.9").expect("cmp"));

        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).expect("keygen");
        let kp = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).expect("kp");
        let mut der = [0u8; 44];
        der[..12].copy_from_slice(&ED25519_SPKI_DER_PREFIX);
        der[12..].copy_from_slice(kp.public_key().as_ref());
        let pem = format!(
            "{PEM_PUBLIC_KEY_HEADER}\n{}\n{PEM_PUBLIC_KEY_FOOTER}\n",
            BASE64.encode(der)
        );
        let msg = b"desktop-manifest-bytes";
        let sig = BASE64.encode(kp.sign(msg).as_ref());
        assert!(verify_ed25519_signature(&pem, msg, &sig).is_ok());
        assert!(verify_ed25519_signature(&pem, b"tampered", &sig).is_err());
    }
}
