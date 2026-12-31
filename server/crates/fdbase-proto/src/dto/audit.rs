//! Append-only audit log DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{OrgId, SpaceId, UserId};

/// Immutable audit log entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AuditLogEntry {
    pub id: i64,
    pub org_id: OrgId,
    pub space_id: Option<SpaceId>,
    pub actor_user_id: Option<UserId>,
    pub action: String,
    pub target_type: String,
    pub target_id: Option<String>,
    pub detail_json: serde_json::Value,
    pub ip_addr: Option<String>,
    pub created_at: DateTime<Utc>,
}
