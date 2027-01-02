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

mod config;
mod crypto;
mod events;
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
use uuid::Uuid;

use edge_core::compute_node::read_reqwest_body_bounded;
use edge_core::credentials::ensure_private_dir;
use edge_core::desktop_ops::{
    attach_server_auth_and_origin, build_same_origin_http_client, is_same_server_origin,
};
use edge_core::ipc::{EdgeEvent, EdgeEventReplayRing, IpcAppState};

pub(crate) use config::{
    bridge_check, bridge_config_set, bridge_download_and_verify, bridge_trigger_restart,
};
pub use crypto::{is_newer_semver, parse_ed25519_public_key, verify_ed25519_signature};
pub use events::{
    EVENT_UPDATER_AVAILABLE, EVENT_UPDATER_COMPLETED, EVENT_UPDATER_DOWNLOADING,
    EVENT_UPDATER_FAILED, EVENT_UPDATER_ROLLED_BACK, EVENT_UPDATER_VERIFIED,
};
pub use types::{
    DesktopUpdaterPhase, DesktopUpdaterStatus, UpdaterCheckRequest, UpdaterConfigRequest,
    UpdaterDownloadRequest, UpdaterRestartRequest, UpdaterRestartResult,
};

use crypto::{
    DesktopManifestSource, compute_effective_source_url, compute_has_public_key,
    extract_release_artifact, fetch_detached_signature, load_persisted_state, origin_from_url,
    probe_connected_server_meta, resolve_desktop_manifest_source, resolve_desktop_public_key,
    resolve_updater_server, sanitize_version_segment, save_persisted_state,
    staged_artifact_filename, validate_artifact_download_url,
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
    pub(super) data_dir: PathBuf,
    cache_dir: PathBuf,
    pub(super) events_tx: broadcast::Sender<EdgeEvent>,
    pub(super) event_replay: Arc<EdgeEventReplayRing>,
    pub(super) status: RwLock<DesktopUpdaterStatus>,
    active_job_id: RwLock<Option<String>>,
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
            default_source_url: DEFAULT_DESKTOP_UPDATE_MANIFEST_URL.to_string(),
            custom_manifest_url: None,
            custom_manifest_public_key: None,
            effective_source_url: compute_effective_source_url(None),
            has_public_key: compute_has_public_key(None),
        };

        if let Some(persisted) = load_persisted_state(&data_dir) {
            initial.last_checked_at = persisted.last_checked_at;
            initial.channel = persisted.channel;
            initial.source_url = persisted.source_url;
            initial.server_version = persisted.server_version;
            initial.server_update_available = persisted.server_update_available;
            initial.custom_manifest_url = persisted
                .custom_manifest_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            initial.custom_manifest_public_key = persisted
                .custom_manifest_public_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            initial.effective_source_url =
                compute_effective_source_url(initial.custom_manifest_url.as_deref());
            initial.has_public_key =
                compute_has_public_key(initial.custom_manifest_public_key.as_deref());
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
                    DesktopUpdaterPhase::NotPublished => {
                        initial.phase = DesktopUpdaterPhase::NotPublished;
                        initial.latest_version = None;
                        initial.message = persisted.message;
                    }
                    _ => {}
                }
            }
        }

        let mgr = Self {
            data_dir,
            cache_dir,
            events_tx,
            event_replay,
            status: RwLock::new(initial),
            active_job_id: RwLock::new(None),
        };
        mgr.reconcile_pending_update_on_boot(&current_version);
        mgr
    }

    pub async fn status(&self) -> DesktopUpdaterStatus {
        let mut snap = self.status.read().await.clone();
        snap.default_source_url = DEFAULT_DESKTOP_UPDATE_MANIFEST_URL.to_string();
        snap.effective_source_url =
            compute_effective_source_url(snap.custom_manifest_url.as_deref());
        snap.has_public_key = compute_has_public_key(snap.custom_manifest_public_key.as_deref());
        snap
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
        let custom_manifest_url = {
            let mut st = self.status.write().await;
            st.phase = DesktopUpdaterPhase::Checking;
            st.error = None;
            st.message = None;
            st.custom_manifest_url.clone()
        };
        self.emit_status(&self.status().await);

        match resolve_desktop_manifest_source(&req, custom_manifest_url.as_deref()) {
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
        self.emit_failed_event(None, DesktopUpdaterPhase::Checking, code, &msg);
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
                st.phase = DesktopUpdaterPhase::NotPublished;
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
        let custom_public_key = self.status.read().await.custom_manifest_public_key.clone();
        if let Some(public_key) = resolve_desktop_public_key(req, custom_public_key.as_deref()) {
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
        if snap.update_available {
            self.emit_available_event(&snap);
        }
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

        let job_id = format!("desktop-{}", Uuid::new_v4());
        *self.active_job_id.write().await = Some(job_id.clone());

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
        .map_err(|e| {
            let msg = e.to_string();
            self.emit_failed_event(
                Some(&job_id),
                DesktopUpdaterPhase::Downloading,
                "UPDATER_HTTP_ERROR",
                &msg,
            );
            ("UPDATER_HTTP_ERROR", msg)
        })?;

        let resp = attach_server_auth_and_origin(
            client.get(&artifact_url),
            &artifact_url,
            bearer.as_deref(),
            None,
            false,
        )
        .send()
        .await
        .map_err(|e| {
            let msg = e.to_string();
            self.emit_failed_event(
                Some(&job_id),
                DesktopUpdaterPhase::Downloading,
                "UPDATER_DOWNLOAD_FAILED",
                &msg,
            );
            ("UPDATER_DOWNLOAD_FAILED", msg)
        })?;

        if !resp.status().is_success() {
            let msg = format!("artifact download HTTP {}", resp.status().as_u16());
            let mut st = self.status.write().await;
            st.phase = DesktopUpdaterPhase::Error;
            st.error = Some(msg.clone());
            let snap = st.clone();
            drop(st);
            self.emit_status(&snap);
            self.emit_failed_event(
                Some(&job_id),
                DesktopUpdaterPhase::Downloading,
                "UPDATER_DOWNLOAD_FAILED",
                &msg,
            );
            return Err(("UPDATER_DOWNLOAD_FAILED", msg));
        }

        let size_bytes = resp.content_length();
        self.emit_downloading_event(&job_id, &version, &artifact_url, size_bytes);

        let bytes = read_reqwest_body_bounded(resp, MAX_UPDATE_ARTIFACT_BYTES)
            .await
            .map_err(|e| {
                let msg = e.to_string();
                self.emit_failed_event(
                    Some(&job_id),
                    DesktopUpdaterPhase::Downloading,
                    "UPDATER_DOWNLOAD_FAILED",
                    &msg,
                );
                ("UPDATER_DOWNLOAD_FAILED", msg)
            })?;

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
            self.emit_failed_event(
                Some(&job_id),
                DesktopUpdaterPhase::Downloading,
                "UPDATER_CHECKSUM_MISMATCH",
                &msg,
            );
            return Err(("UPDATER_CHECKSUM_MISMATCH", msg));
        }

        let safe_ver = sanitize_version_segment(&version);
        let stage_dir = self.cache_dir.join("updates").join(&safe_ver);
        ensure_private_dir(&stage_dir).map_err(|e| {
            let msg = format!("create stage dir: {e}");
            self.emit_failed_event(
                Some(&job_id),
                DesktopUpdaterPhase::Downloading,
                "UPDATER_STAGE_FAILED",
                &msg,
            );
            ("UPDATER_STAGE_FAILED", msg)
        })?;
        let filename = staged_artifact_filename(&artifact_url, &bytes);
        let artifact_path = stage_dir.join(filename);
        tokio::fs::write(&artifact_path, &bytes)
            .await
            .map_err(|e| {
                let msg = format!("write staged artifact: {e}");
                self.emit_failed_event(
                    Some(&job_id),
                    DesktopUpdaterPhase::Downloading,
                    "UPDATER_STAGE_FAILED",
                    &msg,
                );
                ("UPDATER_STAGE_FAILED", msg)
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
            st.verified_sha256 = Some(actual_sha.clone());
            st.error = None;
            st.clone()
        };
        self.emit_status(&snap);
        self.emit_verified_event(&job_id, &version, &actual_sha);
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
        let job_id = self
            .active_job_id
            .read()
            .await
            .clone()
            .unwrap_or_else(|| format!("desktop-{}", Uuid::new_v4()));
        if st.phase != DesktopUpdaterPhase::ReadyToRestart
            && st.phase != DesktopUpdaterPhase::Verified
        {
            let msg = "no verified update artifact is staged for restart".to_string();
            self.emit_failed_event(Some(&job_id), st.phase, "UPDATER_NOT_READY", &msg);
            return Err(("UPDATER_NOT_READY", msg));
        }
        let from_version = st.current_version.clone();
        let target_version = st
            .latest_version
            .clone()
            .unwrap_or_else(|| "unknown".to_string());
        let artifact_path = st.downloaded_path.clone().ok_or_else(|| {
            let msg = "missing staged artifact path".to_string();
            self.emit_failed_event(Some(&job_id), st.phase, "UPDATER_NOT_READY", &msg);
            ("UPDATER_NOT_READY", msg)
        })?;
        let expected_sha = st.verified_sha256.clone().ok_or_else(|| {
            let msg = "missing verified SHA-256 digest".to_string();
            self.emit_failed_event(Some(&job_id), st.phase, "UPDATER_NOT_READY", &msg);
            ("UPDATER_NOT_READY", msg)
        })?;

        let artifact_pb = PathBuf::from(&artifact_path);
        let bytes = tokio::fs::read(&artifact_pb).await.map_err(|e| {
            let msg = e.to_string();
            self.emit_failed_event(Some(&job_id), st.phase, "UPDATER_STAGE_MISSING", &msg);
            ("UPDATER_STAGE_MISSING", msg)
        })?;
        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        let actual_sha = hex::encode(hasher.finalize());
        if actual_sha != expected_sha {
            let msg = "staged artifact failed pre-restart SHA-256 re-verification".to_string();
            self.emit_failed_event(Some(&job_id), st.phase, "UPDATER_CHECKSUM_MISMATCH", &msg);
            return Err(("UPDATER_CHECKSUM_MISMATCH", msg));
        }

        let (helper_script_path, app_bundle_path) = if req.dry_run {
            (None, None)
        } else {
            #[cfg(target_os = "macos")]
            {
                let current_exe = std::env::current_exe().map_err(|e| {
                    let msg = format!("failed to determine current executable path: {e}");
                    self.emit_failed_event(
                        Some(&job_id),
                        st.phase,
                        "UPDATER_UNSUPPORTED_RUNTIME",
                        &msg,
                    );
                    ("UPDATER_UNSUPPORTED_RUNTIME", msg)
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
                    let msg = format!("handoff task failed: {e}");
                    self.emit_failed_event(Some(&job_id), st.phase, "UPDATER_HANDOFF_FAILED", &msg);
                    ("UPDATER_HANDOFF_FAILED", msg)
                })?
                .map_err(|(code, msg)| {
                    self.emit_failed_event(Some(&job_id), st.phase, code, &msg);
                    (code, msg)
                })?;

                spawn_detached_shell_script(&prepared.script_path).map_err(|(code, msg)| {
                    self.emit_failed_event(Some(&job_id), st.phase, code, &msg);
                    (code, msg)
                })?;
                (
                    Some(prepared.script_path.to_string_lossy().to_string()),
                    Some(prepared.target_app_bundle.to_string_lossy().to_string()),
                )
            }
            #[cfg(not(target_os = "macos"))]
            {
                let msg = "In-place desktop bundle replacement is currently supported on macOS .app bundles only".to_string();
                self.emit_failed_event(
                    Some(&job_id),
                    st.phase,
                    "UPDATER_UNSUPPORTED_PLATFORM",
                    &msg,
                );
                return Err(("UPDATER_UNSUPPORTED_PLATFORM", msg));
            }
        };

        ensure_private_dir(&self.data_dir)
            .map_err(|e| ("UPDATER_HANDOFF_FAILED", e.to_string()))?;
        let marker_path = self.data_dir.join("pending-update.json");
        let handoff_doc = serde_json::json!({
            "jobId": job_id,
            "fromVersion": from_version,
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

    #[tokio::test]
    async fn default_remote_404_sets_not_published_phase_and_persists_across_restart() {
        let dir = tempdir().expect("tempdir");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let origin = format!("{}://127.0.0.1:{port}", "http");

        let mock_app = axum::Router::new().route(
            "/releases/desktop-manifest.json",
            axum::routing::get(|| async { axum::http::StatusCode::NOT_FOUND }),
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

        let manifest_url = format!("{origin}/releases/desktop-manifest.json");
        let res = ctx
            .updater
            .check_desktop_manifest(
                &ctx.state,
                &UpdaterCheckRequest::default(),
                manifest_url.clone(),
                true,
            )
            .await
            .expect("default remote 404 returns NotPublished cleanly");
        assert_eq!(res.phase, DesktopUpdaterPhase::NotPublished);
        assert!(!res.update_available);
        assert!(res.latest_version.is_none());
        assert!(res.error.is_none());
        assert_eq!(
            serde_json::to_value(res.phase).expect("serialize phase"),
            serde_json::json!("not_published")
        );

        // Custom explicit source returning 404 must fail honestly (not NotPublished).
        let custom_err = ctx
            .updater
            .check_desktop_manifest(
                &ctx.state,
                &UpdaterCheckRequest::default(),
                manifest_url,
                false,
            )
            .await;
        assert!(custom_err.is_err());

        // Restore NotPublished via default remote 404, then verify restart persistence.
        let _ = ctx
            .updater
            .check_desktop_manifest(
                &ctx.state,
                &UpdaterCheckRequest::default(),
                format!("{origin}/releases/desktop-manifest.json"),
                true,
            )
            .await
            .expect("not published");
        ctx.shutdown().await;
        handle.abort();

        let ctx2 = LiveEdgeContext::start(InitEdgeOptions {
            data_dir: Some(dir.path().to_string_lossy().to_string()),
            file_cache_dir: None,
            resources_dir: None,
            app_version: Some("1.0.0".to_string()),
            file_keystore: true,
        })
        .await
        .expect("restart ctx");
        let restored = ctx2.updater.status().await;
        assert_eq!(restored.phase, DesktopUpdaterPhase::NotPublished);
        ctx2.shutdown().await;
    }

    #[tokio::test]
    async fn custom_config_set_validates_persists_drives_check_and_resets_to_default() {
        let dir = tempdir().expect("tempdir");
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).expect("keygen");
        let key_pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).expect("from pkcs8");
        let pub_b64 = BASE64.encode(key_pair.public_key().as_ref());

        let manifest_json = serde_json::json!({
            "version": "1.3.0",
            "channel": "stable",
            "published_at": "2027-01-02T05:00:00Z",
            "expires_at": "2099-01-01T00:00:00Z",
            "notes_md": "Custom mirror release",
            "artifacts": []
        });
        let manifest_bytes = serde_json::to_vec(&manifest_json).expect("serialize");
        let sig_b64 = BASE64.encode(key_pair.sign(&manifest_bytes).as_ref());

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let origin = format!("{}://127.0.0.1:{port}", "http");
        let custom_url = format!("{origin}/mirror/desktop-manifest.json");

        let m_bytes = manifest_bytes.clone();
        let s_str = sig_b64.clone();
        let mock_app = axum::Router::new()
            .route(
                "/mirror/desktop-manifest.json",
                axum::routing::get(move || {
                    let b = m_bytes.clone();
                    async move { b }
                }),
            )
            .route(
                "/mirror/desktop-manifest.json.sig",
                axum::routing::get(move || {
                    let s = s_str.clone();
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

        // Reject invalid non-loopback HTTP URL and invalid Ed25519 key fail-closed.
        let insecure_url = format!("{}://198.51.100.10/manifest.json", "http");
        assert!(
            ctx.updater
                .set_config(UpdaterConfigRequest {
                    manifest_url: Some(insecure_url),
                    manifest_public_key: None,
                    reset_to_default: false,
                })
                .await
                .is_err()
        );
        assert!(
            ctx.updater
                .set_config(UpdaterConfigRequest {
                    manifest_url: None,
                    manifest_public_key: Some("not-valid-base64!!!".to_string()),
                    reset_to_default: false,
                })
                .await
                .is_err()
        );

        // Save valid custom mirror URL + Ed25519 public key.
        let saved = ctx
            .updater
            .set_config(UpdaterConfigRequest {
                manifest_url: Some(custom_url.clone()),
                manifest_public_key: Some(pub_b64.clone()),
                reset_to_default: false,
            })
            .await
            .expect("save custom config");
        assert_eq!(
            saved.default_source_url,
            DEFAULT_DESKTOP_UPDATE_MANIFEST_URL
        );
        assert_eq!(
            saved.custom_manifest_url.as_deref(),
            Some(custom_url.as_str())
        );
        assert_eq!(
            saved.custom_manifest_public_key.as_deref(),
            Some(pub_b64.as_str())
        );
        assert_eq!(
            saved.effective_source_url.as_deref(),
            Some(custom_url.as_str())
        );
        assert!(saved.has_public_key);

        // Verify persistence file mode 0600 on Unix.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let state_file = dir.path().join("updater-state.json");
            let mode = std::fs::metadata(&state_file)
                .expect("meta")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Restart context and verify persisted config drives check_updates without request args.
        ctx.shutdown().await;
        let ctx2 = LiveEdgeContext::start(InitEdgeOptions {
            data_dir: Some(dir.path().to_string_lossy().to_string()),
            file_cache_dir: None,
            resources_dir: None,
            app_version: Some("1.0.0".to_string()),
            file_keystore: true,
        })
        .await
        .expect("restart ctx");
        let restored = ctx2.updater.status().await;
        assert_eq!(
            restored.custom_manifest_url.as_deref(),
            Some(custom_url.as_str())
        );
        assert_eq!(
            restored.custom_manifest_public_key.as_deref(),
            Some(pub_b64.as_str())
        );

        let checked = ctx2
            .updater
            .check_updates(&ctx2.state, UpdaterCheckRequest::default())
            .await
            .expect("check via persisted custom mirror");
        assert_eq!(checked.phase, DesktopUpdaterPhase::Available);
        assert_eq!(checked.latest_version.as_deref(), Some("1.3.0"));

        // 1-click reset restores default official source.
        let reset = ctx2
            .updater
            .set_config(UpdaterConfigRequest {
                reset_to_default: true,
                ..Default::default()
            })
            .await
            .expect("reset config");
        assert!(reset.custom_manifest_url.is_none());
        assert!(reset.custom_manifest_public_key.is_none());
        assert_eq!(
            reset.effective_source_url.as_deref(),
            Some(DEFAULT_DESKTOP_UPDATE_MANIFEST_URL)
        );
        assert_eq!(reset.phase, DesktopUpdaterPhase::Idle);

        handle.abort();
        ctx2.shutdown().await;
    }

    #[tokio::test]
    async fn canonical_updater_edge_events_are_emitted_and_sanitized_zero_secrets_or_local_paths() {
        let dir = tempdir().expect("tempdir");
        let artifact_bytes = b"FDBase-signed-archive-v2.0.0".to_vec();
        let mut hasher = Sha256::new();
        hasher.update(&artifact_bytes);
        let artifact_sha = hex::encode(hasher.finalize());

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let origin = format!("{}://127.0.0.1:{port}", "http");
        let dl_url = format!("{origin}/downloads/fdbase-2.0.0.tar.gz");
        let dl_for_manifest = dl_url.clone();
        let sha_for_manifest = artifact_sha.clone();
        let payload_for_dl = artifact_bytes.clone();

        let mock_app = axum::Router::new()
            .route(
                "/desktop-manifest.json",
                axum::routing::get(move || {
                    let u = dl_for_manifest.clone();
                    let s = sha_for_manifest.clone();
                    async move {
                        axum::Json(serde_json::json!({
                            "version": "2.0.0",
                            "channel": "stable",
                            "published_at": "2027-01-02T05:30:00Z",
                            "notes_md": "Fix path /Users/alice/secret/repo and Bearer tok_secret123",
                            "artifacts": [{ "url": u, "sha256": s }]
                        }))
                    }
                }),
            )
            .route(
                "/downloads/fdbase-2.0.0.tar.gz",
                axum::routing::get(move || {
                    let body = payload_for_dl.clone();
                    async move { body }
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

        let mut rx = ctx.state.events_tx.subscribe();

        // 1. Check -> updater.available
        let checked = ctx
            .updater
            .check_updates(
                &ctx.state,
                UpdaterCheckRequest {
                    manifest_url: Some(format!("{origin}/desktop-manifest.json")),
                    ..Default::default()
                },
            )
            .await
            .expect("check");
        assert_eq!(checked.phase, DesktopUpdaterPhase::Available);

        // 2. Bad checksum download -> updater.downloading + updater.failed
        let bad_dl = ctx
            .updater
            .download_and_verify(
                &ctx.state,
                UpdaterDownloadRequest {
                    version: Some("2.0.0".to_string()),
                    artifact_url: Some(dl_url.clone()),
                    expected_sha256: Some("deadbeef".to_string()),
                    ..Default::default()
                },
            )
            .await;
        assert!(bad_dl.is_err());

        // 3. Valid download -> updater.downloading + updater.verified
        let good_dl = ctx
            .updater
            .download_and_verify(
                &ctx.state,
                UpdaterDownloadRequest {
                    version: Some("2.0.0".to_string()),
                    artifact_url: Some(dl_url),
                    expected_sha256: Some(artifact_sha.clone()),
                    ..Default::default()
                },
            )
            .await
            .expect("good dl");
        assert_eq!(good_dl.phase, DesktopUpdaterPhase::ReadyToRestart);

        // Drain live events from broadcast channel.
        let mut live_events = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            live_events.push(ev);
        }

        let avail = live_events
            .iter()
            .find(|e| e.kind == EVENT_UPDATER_AVAILABLE)
            .expect("updater.available emitted");
        assert_eq!(avail.payload["target"], "desktop");
        assert_eq!(avail.payload["current_version"], "1.0.0");
        assert_eq!(avail.payload["latest_version"], "2.0.0");
        let notes_summary = avail.payload["notes_summary"].as_str().unwrap_or("");
        assert!(!notes_summary.contains("/Users/alice"));
        assert!(!notes_summary.contains("tok_secret123"));

        let dl_ev = live_events
            .iter()
            .find(|e| e.kind == EVENT_UPDATER_DOWNLOADING)
            .expect("updater.downloading emitted");
        assert_eq!(dl_ev.payload["target"], "desktop");
        assert_eq!(dl_ev.payload["target_version"], "2.0.0");
        let source_url = dl_ev.payload["source_url"].as_str().unwrap_or("");
        assert!(!source_url.contains("super_secret_query_tok"));
        assert!(!source_url.contains("sk-live-999"));
        assert!(source_url.ends_with("/downloads/fdbase-2.0.0.tar.gz"));

        let ver_ev = live_events
            .iter()
            .find(|e| e.kind == EVENT_UPDATER_VERIFIED)
            .expect("updater.verified emitted");
        assert_eq!(ver_ev.payload["target"], "desktop");
        assert_eq!(ver_ev.payload["target_version"], "2.0.0");
        assert_eq!(ver_ev.payload["verified_sha256"], artifact_sha);
        assert!(ver_ev.payload.get("downloaded_path").is_none());

        let fail_ev = live_events
            .iter()
            .find(|e| e.kind == EVENT_UPDATER_FAILED)
            .expect("updater.failed emitted");
        assert_eq!(fail_ev.payload["target"], "desktop");
        assert_eq!(fail_ev.payload["error_code"], "UPDATER_CHECKSUM_MISMATCH");

        // 4. Test boot reconciliation for updater.completed (current_version == targetVersion)
        let marker = dir.path().join("pending-update.json");
        std::fs::write(
            &marker,
            serde_json::to_vec(&serde_json::json!({
                "jobId": "job-complete-1",
                "fromVersion": "1.0.0",
                "targetVersion": "2.0.0",
                "requestedAt": Utc::now().to_rfc3339(),
                "dryRun": false,
            }))
            .expect("json"),
        )
        .expect("write marker");
        ctx.shutdown().await;

        let ctx_done = LiveEdgeContext::start(InitEdgeOptions {
            data_dir: Some(dir.path().to_string_lossy().to_string()),
            file_cache_dir: None,
            resources_dir: None,
            app_version: Some("2.0.0".to_string()),
            file_keystore: true,
        })
        .await
        .expect("start completed ctx");
        let done_replayed = ctx_done.state.event_replay.events_after(0);
        let completed_ev = done_replayed
            .iter()
            .find(|e| e.kind == EVENT_UPDATER_COMPLETED)
            .expect("updater.completed emitted on boot");
        assert_eq!(completed_ev.payload["target"], "desktop");
        assert_eq!(completed_ev.payload["job_id"], "job-complete-1");
        assert_eq!(completed_ev.payload["from_version"], "1.0.0");
        assert_eq!(completed_ev.payload["to_version"], "2.0.0");
        assert!(!marker.exists());
        ctx_done.shutdown().await;

        // 5. Test boot reconciliation for updater.rolled_back (current_version != targetVersion)
        std::fs::write(
            &marker,
            serde_json::to_vec(&serde_json::json!({
                "jobId": "job-rollback-1",
                "fromVersion": "1.0.0",
                "targetVersion": "2.0.0",
                "requestedAt": Utc::now().to_rfc3339(),
                "dryRun": false,
            }))
            .expect("json"),
        )
        .expect("write rollback marker");

        let ctx_rb = LiveEdgeContext::start(InitEdgeOptions {
            data_dir: Some(dir.path().to_string_lossy().to_string()),
            file_cache_dir: None,
            resources_dir: None,
            app_version: Some("1.0.0".to_string()),
            file_keystore: true,
        })
        .await
        .expect("start rollback ctx");
        let rb_replayed = ctx_rb.state.event_replay.events_after(0);
        let rb_ev = rb_replayed
            .iter()
            .find(|e| e.kind == EVENT_UPDATER_ROLLED_BACK)
            .expect("updater.rolled_back emitted on boot");
        assert_eq!(rb_ev.payload["target"], "desktop");
        assert_eq!(rb_ev.payload["job_id"], "job-rollback-1");
        assert_eq!(rb_ev.payload["from_version"], "1.0.0");
        assert_eq!(rb_ev.payload["to_version"], "2.0.0");
        assert_eq!(rb_ev.payload["backup_ref"], "app_bundle_backup");
        assert!(!marker.exists());

        // 6. Direct sanitizer unit checks: zero secrets, query tokens, userinfo, or raw local paths ever leak.
        let clean_https = events::sanitize_url_for_event(
            "https://user:pass@cdn.example.com/downloads/fdbase-2.0.0.tar.gz?token=super_secret_query_tok&api_key=sk-live-999#frag",
        );
        assert_eq!(
            clean_https,
            "https://cdn.example.com/downloads/fdbase-2.0.0.tar.gz"
        );
        let dirty = "Failed opening /Users/bob/.fdbase/secret.key with Bearer sk-ant-12345 and https://user:pass@cdn.example.com/pkg.tar.gz?token=abc#frag and /private/var/folders/xx/foo";
        let sanitized = events::sanitize_event_message(dirty);
        assert!(!sanitized.contains("/Users/bob"));
        assert!(!sanitized.contains("/private/var"));
        assert!(!sanitized.contains("sk-ant-12345"));
        assert!(!sanitized.contains("user:pass"));
        assert!(!sanitized.contains("token=abc"));
        assert!(sanitized.contains("https://cdn.example.com/pkg.tar.gz"));
        assert!(sanitized.contains("<redacted-path>"));

        handle.abort();
        ctx_rb.shutdown().await;
    }
}
