//! Connectors (`core.connectors`) DTOs: connector configuration summaries, inbound sync,
//! outbound writeback, cursor state, and sync run records.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    ApprovalId, ConnectorDirection, ConnectorId, ConnectorStatus, ConnectorSyncRunId,
    ConnectorSyncStatus, OrgId, SpaceId,
};

/// Public summary of a space-scoped external connector.
///
/// Plaintext credentials or secret tokens are never serialized into this DTO.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ConnectorSummary {
    pub id: ConnectorId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub name: String,
    pub connector_kind: String,
    pub plugin_id: String,
    pub status: ConnectorStatus,
    pub rate_limit_rpm: i32,
    pub require_writeback_approval: bool,
    pub cursor_json: serde_json::Value,
    pub last_sync_status: Option<ConnectorSyncStatus>,
    pub last_synced_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to create a new connector in a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateConnectorRequest {
    pub space_id: SpaceId,
    pub name: String,
    pub connector_kind: String,
    pub plugin_id: String,
    pub rate_limit_rpm: Option<i32>,
    pub require_writeback_approval: Option<bool>,
    pub config_json: Option<serde_json::Value>,
}

/// Request payload to update an existing connector's metadata, status, or cursor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateConnectorRequest {
    pub name: Option<String>,
    pub status: Option<ConnectorStatus>,
    pub rate_limit_rpm: Option<i32>,
    pub require_writeback_approval: Option<bool>,
    pub cursor_json: Option<serde_json::Value>,
}

/// Request payload to ingest an inbound sync batch from an external connector.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ConnectorInboundSyncRequest {
    pub idempotency_key: String,
    pub origin_echo: Option<String>,
    pub next_cursor_json: Option<serde_json::Value>,
    #[serde(default)]
    pub records_json: Vec<serde_json::Value>,
}

/// Request payload to dispatch an outbound writeback through a connector.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ConnectorWritebackRequest {
    pub idempotency_key: String,
    pub target_external_id: String,
    pub payload_json: serde_json::Value,
    pub note: Option<String>,
}

/// Persisted audit summary of a single connector sync or writeback execution run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ConnectorSyncRunSummary {
    pub id: ConnectorSyncRunId,
    pub connector_id: ConnectorId,
    pub space_id: SpaceId,
    pub direction: ConnectorDirection,
    pub status: ConnectorSyncStatus,
    pub idempotency_key: String,
    pub origin_echo: Option<String>,
    pub records_processed: i32,
    pub cursor_after_json: serde_json::Value,
    pub approval_id: Option<ApprovalId>,
    pub message: Option<String>,
    pub created_at: DateTime<Utc>,
}

/// Composite result returned by inbound sync or outbound writeback endpoints.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ConnectorSyncResult {
    pub run: ConnectorSyncRunSummary,
    pub connector: ConnectorSummary,
    pub antiloop_blocked: bool,
    pub rate_limited: bool,
    pub requires_approval: bool,
    pub approval_id: Option<ApprovalId>,
    pub outbound_echo_token: Option<String>,
}
