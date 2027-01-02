//! Public DTO types for the FDBase NSH desktop incremental updater.

use serde::{Deserialize, Serialize};

/// Lifecycle phase of the desktop in-app incremental updater.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopUpdaterPhase {
    Idle,
    Checking,
    Unconfigured,
    NotPublished,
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
    #[serde(default)]
    pub source_url: Option<String>,
    #[serde(default)]
    pub server_version: Option<String>,
    #[serde(default)]
    pub server_update_available: bool,
    #[serde(default)]
    pub message: Option<String>,
    /// Official default desktop release manifest URL.
    #[serde(default)]
    pub default_source_url: String,
    /// Optional persisted custom desktop update manifest URL override (ADR-0010 10% config layer).
    #[serde(default)]
    pub custom_manifest_url: Option<String>,
    /// Optional persisted Ed25519 public key override (raw Base64 or RFC 8410 SPKI PEM).
    #[serde(default)]
    pub custom_manifest_public_key: Option<String>,
    /// Effective desktop manifest URL resolved from custom override, environment, or official default.
    #[serde(default)]
    pub effective_source_url: Option<String>,
    /// Whether an Ed25519 verification public key is currently active (custom override or env).
    #[serde(default)]
    pub has_public_key: bool,
}

/// Request to persist or reset optional custom desktop update source and Ed25519 public key overrides.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterConfigRequest {
    /// Optional custom desktop manifest URL (`https://...` or loopback `http://...`). Empty clears override.
    #[serde(default)]
    pub manifest_url: Option<String>,
    /// Optional Ed25519 public key (raw 32-byte Base64 or RFC 8410 SPKI PEM). Empty clears override.
    #[serde(default)]
    pub manifest_public_key: Option<String>,
    /// When `true`, resets both custom URL and custom Ed25519 public key back to official defaults.
    #[serde(default)]
    pub reset_to_default: bool,
}

/// Request options for checking updates against desktop manifest and/or FDBase server.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterCheckRequest {
    pub server_id: Option<String>,
    pub server_url: Option<String>,
    pub bearer_token: Option<String>,
    #[serde(default)]
    pub manifest_url: Option<String>,
    #[serde(default)]
    pub manifest_public_key: Option<String>,
    #[serde(default)]
    pub channel: Option<String>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub helper_script_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_bundle_path: Option<String>,
}
