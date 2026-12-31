//! Human-in-the-loop (HITL) approval workflow DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    ApprovalDecision, ApprovalId, ApprovalRiskLevel, ApprovalStatus, ConversationId, OrgId,
    SpaceId, UserId,
};

/// Full summary of a HITL approval record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ApprovalSummary {
    pub id: ApprovalId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub conversation_id: Option<ConversationId>,
    pub requested_by: Option<UserId>,
    pub action_kind: String,
    pub title: String,
    pub summary: String,
    pub payload_json: serde_json::Value,
    pub risk_level: ApprovalRiskLevel,
    pub status: ApprovalStatus,
    pub decided_by: Option<UserId>,
    pub decision_note: Option<String>,
    pub decided_at: Option<DateTime<Utc>>,
    pub expires_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

/// Request payload to create a pending HITL approval gate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateApprovalRequest {
    pub space_id: SpaceId,
    pub conversation_id: Option<ConversationId>,
    pub action_kind: String,
    pub title: String,
    pub summary: String,
    pub payload_json: Option<serde_json::Value>,
    pub risk_level: Option<ApprovalRiskLevel>,
    pub expires_at: Option<DateTime<Utc>>,
}

/// Request payload to approve or reject a pending HITL approval.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DecideApprovalRequest {
    pub decision: ApprovalDecision,
    pub note: Option<String>,
}
