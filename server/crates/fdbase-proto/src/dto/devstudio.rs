//! DevStudio (`core.devstudio`) DTOs: diagnostic probe requests and execution summaries.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{DevStudioProbeId, OrgId, SpaceId, UserId};

/// Public summary of a recorded DevStudio diagnostic probe run.
///
/// Plaintext test secrets are never serialized into this DTO.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DevStudioProbeSummary {
    pub id: DevStudioProbeId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub probe_kind: String,
    pub ok: bool,
    pub summary: String,
    pub diagnostics: Vec<String>,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
}

/// Request payload to execute a DevStudio diagnostic probe (webhook signature, manifest, etc.).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RunDevStudioProbeRequest {
    pub space_id: SpaceId,
    pub probe_kind: String,
    pub payload_json: serde_json::Value,
    pub signature_header: Option<String>,
    pub test_secret: Option<String>,
}
