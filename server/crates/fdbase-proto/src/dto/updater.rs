//! Continuous updater check, job ledger, and trigger DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{UpdateJobId, UpdateJobStatus, UpdateMode, UserId};

/// Result of checking the configured update channel for a newer release.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateCheckResponse {
    pub current_version: String,
    pub latest_version: Option<String>,
    pub update_available: bool,
    pub notes_md: String,
    pub published_at: Option<DateTime<Utc>>,
    pub channel: String,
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
