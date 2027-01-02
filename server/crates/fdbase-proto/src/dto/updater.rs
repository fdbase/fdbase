//! Continuous updater check, job ledger, and trigger DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{UpdateJobId, UpdateJobStatus, UpdateMode, UserId};

/// Canonical `UpdateCheckResponse::status` value when a release manifest was verified and
/// the running instance is already on the latest (or newer) version.
pub const UPDATE_STATUS_UP_TO_DATE: &str = "up_to_date";

/// Canonical `UpdateCheckResponse::status` value when a newer release version is available.
pub const UPDATE_STATUS_AVAILABLE: &str = "available";

/// Canonical `UpdateCheckResponse::status` value when no update manifest source is configured
/// and no cached release exists.
pub const UPDATE_STATUS_UNCONFIGURED: &str = "unconfigured";

/// Canonical `UpdateCheckResponse::status` value when checking the configured manifest source
/// failed and no cached release exists.
pub const UPDATE_STATUS_CHECK_FAILED: &str = "check_failed";

/// Canonical `UpdateCheckResponse::deployment_mode` value for standalone binary deployments.
pub const DEPLOYMENT_MODE_BINARY: &str = "binary";

/// Canonical `UpdateCheckResponse::deployment_mode` value for Docker/container deployments.
pub const DEPLOYMENT_MODE_DOCKER: &str = "docker";

fn default_update_check_status() -> String {
    UPDATE_STATUS_UNCONFIGURED.to_string()
}

fn default_deployment_mode() -> String {
    DEPLOYMENT_MODE_BINARY.to_string()
}

/// Result of checking the configured update channel for a newer release.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateCheckResponse {
    pub current_version: String,
    pub latest_version: Option<String>,
    pub update_available: bool,
    pub notes_md: String,
    pub published_at: Option<DateTime<Utc>>,
    pub channel: String,
    /// Honest check outcome: `"up_to_date"`, `"available"`, `"unconfigured"`, or `"check_failed"`.
    #[serde(default = "default_update_check_status")]
    pub status: String,
    /// RFC3339 timestamp of when this update check completed.
    #[serde(default)]
    pub checked_at: Option<DateTime<Utc>>,
    /// Effective manifest URL checked, or `None` when unconfigured.
    #[serde(default)]
    pub source_url: Option<String>,
    /// Human-readable diagnostic when `status` is `"unconfigured"` or `"check_failed"`.
    #[serde(default)]
    pub message: Option<String>,
    /// Deployment runtime mode (`"binary"` or `"docker"`).
    #[serde(default = "default_deployment_mode")]
    pub deployment_mode: String,
}

/// Persisted record of a single upgrade execution and rollback anchor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateJobSummary {
    pub id: UpdateJobId,
    pub from_version: String,
    pub to_version: String,
    pub mode: UpdateMode,
    pub status: UpdateJobStatus,
    pub backup_ref: Option<String>,
    pub error_message: Option<String>,
    pub started_by: Option<UserId>,
    pub started_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
}

/// Request payload to initiate an instance update.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TriggerUpdateRequest {
    pub target_version: Option<String>,
    pub mode: Option<UpdateMode>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_check_response_deserializes_legacy_payload_with_safe_defaults()
    -> Result<(), Box<dyn std::error::Error>> {
        let legacy = serde_json::json!({
            "current_version": "1.0.0",
            "latest_version": null,
            "update_available": false,
            "notes_md": "",
            "published_at": null,
            "channel": "stable"
        });
        let parsed: UpdateCheckResponse = serde_json::from_value(legacy)?;
        assert_eq!(parsed.status, UPDATE_STATUS_UNCONFIGURED);
        assert_eq!(parsed.checked_at, None);
        assert_eq!(parsed.source_url, None);
        assert_eq!(parsed.message, None);
        assert_eq!(parsed.deployment_mode, DEPLOYMENT_MODE_BINARY);
        Ok(())
    }

    #[test]
    fn update_check_response_roundtrips_all_new_fields() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let resp = UpdateCheckResponse {
            current_version: "1.0.0".to_string(),
            latest_version: Some("1.1.0".to_string()),
            update_available: true,
            notes_md: "## Notes".to_string(),
            published_at: Some(now),
            channel: "beta".to_string(),
            status: UPDATE_STATUS_AVAILABLE.to_string(),
            checked_at: Some(now),
            source_url: Some("https://fdbase.com/releases/manifest.json".to_string()),
            message: None,
            deployment_mode: DEPLOYMENT_MODE_DOCKER.to_string(),
        };
        let encoded = serde_json::to_string(&resp)?;
        let decoded: UpdateCheckResponse = serde_json::from_str(&encoded)?;
        assert_eq!(decoded, resp);
        Ok(())
    }
}
