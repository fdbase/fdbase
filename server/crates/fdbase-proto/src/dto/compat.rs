//! Multi-client compatibility handshake, shell bootstrap, single-use pairing/web-ticket,
//! and compute-node heartbeat DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::dto::auth::{OrgSummary, UserSummary};
use crate::dto::plugins::PluginSummary;
use crate::dto::spaces::SpaceSummary;
use crate::{OrgId, SpaceId};

/// Minimum supported client versions per native platform.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MinClientVersion {
    pub desktop: String,
    pub ios: String,
    pub android: String,
}

/// Server capability and client version handshake response (`GET /api/v1/capabilities`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ClientCapabilitiesResponse {
    pub server_version: String,
    pub api_version: String,
    pub min_client_version: MinClientVersion,
    pub space_id: Option<SpaceId>,
    pub enabled_plugins: Vec<String>,
    pub features: Vec<String>,
    pub client_compatible: bool,
    pub update_required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required_min_version: Option<String>,
}

/// Unified authenticated shell bootstrap response (`GET /api/v1/shell/bootstrap`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ShellBootstrapResponse {
    pub user: UserSummary,
    pub org: OrgSummary,
    pub spaces: Vec<SpaceSummary>,
    pub default_space_id: Option<SpaceId>,
    pub capabilities: ClientCapabilitiesResponse,
    pub enabled_plugins: Vec<PluginSummary>,
    pub current_rev: u64,
}

/// One-time device pairing code returned by `POST /api/v1/auth/pair-codes`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PairCodeCreateResponse {
    pub code: String,
    pub expires_at: DateTime<Utc>,
    pub ttl_seconds: u64,
}

/// Request payload to preview a single-use pairing code without consuming it
/// (`POST /api/v1/auth/pair-codes/preview`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PairCodePreviewRequest {
    pub code: String,
}

/// Non-consuming preview metadata returned by `POST /api/v1/auth/pair-codes/preview`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PairCodePreviewResponse {
    pub org_name: String,
    pub instance_name: String,
    pub origin: String,
    pub username: String,
    pub display_name: String,
    pub expires_at: DateTime<Utc>,
    pub ttl_seconds: u64,
    pub verification_fingerprint: String,
}

/// Request payload to redeem a single-use pairing code (`POST /api/v1/auth/pair-codes/redeem`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PairCodeRedeemRequest {
    pub code: String,
    #[serde(default)]
    pub device_name: Option<String>,
    #[serde(default)]
    pub platform: Option<String>,
}

/// Authenticated session issued upon redeeming a valid single-use pairing code.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PairCodeRedeemResponse {
    pub token: String,
    pub expires_at: DateTime<Utc>,
    pub user: UserSummary,
    pub org: OrgSummary,
}

/// One-time web handoff ticket returned by `POST /api/v1/auth/web-ticket`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WebTicketCreateResponse {
    pub ticket: String,
    pub expires_at: DateTime<Utc>,
    pub ttl_seconds: u64,
}

/// Request payload to redeem a single-use web ticket (`POST /api/v1/auth/web-ticket/redeem`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WebTicketRedeemRequest {
    pub ticket: String,
}

/// Authenticated session issued upon redeeming a valid single-use web ticket.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WebTicketRedeemResponse {
    pub token: String,
    pub expires_at: DateTime<Utc>,
    pub user: UserSummary,
    pub org: OrgSummary,
}

/// Heartbeat payload submitted by a local/remote compute node (`POST /api/v1/compute-nodes/heartbeat`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ComputeNodeHeartbeatRequest {
    pub slug: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub protocol_version: Option<String>,
    #[serde(default)]
    pub max_slots: u32,
    #[serde(default)]
    pub active_slots: u32,
    #[serde(default)]
    pub capabilities: Vec<String>,
}

/// Server acknowledgement returned for a compute node heartbeat.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ComputeNodeHeartbeatResponse {
    pub slug: String,
    pub org_id: OrgId,
    pub status: String,
    pub protocol_version: String,
    pub server_time: DateTime<Utc>,
    pub heartbeat_interval_secs: u64,
}
