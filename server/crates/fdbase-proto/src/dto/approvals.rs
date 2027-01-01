//! Human-in-the-loop (HITL) approval workflow, trust-ceiling, and Stored Actions DTOs.

use std::str::FromStr;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    AppError, ApprovalDecision, ApprovalId, ApprovalRiskLevel, ApprovalStatus, ConversationId,
    OrgId, SpaceId, UserId,
};

/// Unified local tool execution timeout (`270s`), intentionally below the `300s` upstream MCP limit.
pub const LOCAL_TOOL_TIMEOUT_SECS: u64 = 270;

/// Upstream MCP tool timeout ceiling (`300s`).
pub const UPSTREAM_MCP_TIMEOUT_SECS: u64 = 300;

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

/// Provenance trust tier persisted on messages and approvals to bound turn permissions.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, ToSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum TrustLevel {
    /// Anonymous or unverified external payload (read-only ceiling).
    Untrusted,
    /// Low-trust webhook, external IM, external MCP, or tainted cross-Bot trigger.
    Low,
    /// Regular workspace member turn.
    Standard,
    /// Verified automation or elevated operator.
    Elevated,
    /// Explicit local owner session.
    Owner,
}

impl TrustLevel {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Untrusted => "untrusted",
            Self::Low => "low",
            Self::Standard => "standard",
            Self::Elevated => "elevated",
            Self::Owner => "owner",
        }
    }

    /// Maps message provenance trust into its maximum permissible [`PermissionCeiling`].
    #[must_use]
    pub const fn to_ceiling(self) -> PermissionCeiling {
        match self {
            Self::Untrusted => PermissionCeiling::ReadOnly,
            Self::Low | Self::Standard => PermissionCeiling::Ask,
            Self::Elevated => PermissionCeiling::Auto,
            Self::Owner => PermissionCeiling::Full,
        }
    }
}

impl FromStr for TrustLevel {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "untrusted" => Ok(Self::Untrusted),
            "low" => Ok(Self::Low),
            "standard" => Ok(Self::Standard),
            "elevated" => Ok(Self::Elevated),
            "owner" => Ok(Self::Owner),
            other => Err(AppError::BadRequest(format!(
                "invalid trust_level '{other}'"
            ))),
        }
    }
}

/// Orthogonal permission ceiling ordered from most restrictive to most permissive.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, ToSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum PermissionCeiling {
    /// Read-only inspection tools only; all writes are blocked.
    ReadOnly,
    /// Mutating actions require explicit HITL approval and cannot offer `allow_always`.
    Ask,
    /// Workspace writes may auto-approve when not tainted or replayed after restart.
    Auto,
    /// Full execution within active OS sandbox and space policy.
    Full,
}

impl PermissionCeiling {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::Ask => "ask",
            Self::Auto => "auto",
            Self::Full => "full",
        }
    }

    /// Returns `true` when this ceiling forces HITL approval cards and disables `allow_always`.
    #[must_use]
    pub const fn forces_disable_allow_always(self) -> bool {
        matches!(self, Self::ReadOnly | Self::Ask)
    }
}

impl FromStr for PermissionCeiling {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "read_only" => Ok(Self::ReadOnly),
            "ask" => Ok(Self::Ask),
            "auto" => Ok(Self::Auto),
            "full" => Ok(Self::Full),
            other => Err(AppError::BadRequest(format!(
                "invalid held_ceiling '{other}'"
            ))),
        }
    }
}

/// Full Stored Actions lifecycle status (`pending -> approved -> executing -> done|failed|expired`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum StoredActionStatus {
    Pending,
    Approved,
    Rejected,
    Executing,
    Done,
    Failed,
    Expired,
}

impl StoredActionStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Approved => "approved",
            Self::Rejected => "rejected",
            Self::Executing => "executing",
            Self::Done => "done",
            Self::Failed => "failed",
            Self::Expired => "expired",
        }
    }

    /// Returns `true` once the stored action has reached a terminal state.
    #[must_use]
    pub const fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Rejected | Self::Done | Self::Failed | Self::Expired
        )
    }
}

impl FromStr for StoredActionStatus {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "pending" => Ok(Self::Pending),
            "approved" => Ok(Self::Approved),
            "rejected" => Ok(Self::Rejected),
            "executing" => Ok(Self::Executing),
            "done" => Ok(Self::Done),
            "failed" => Ok(Self::Failed),
            "expired" => Ok(Self::Expired),
            other => Err(AppError::BadRequest(format!(
                "invalid stored action status '{other}'"
            ))),
        }
    }
}

/// Evaluated effective turn ceiling (`min(caller, message, bot, upstream_taint)`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct EffectiveCeilingPolicy {
    pub caller_ceiling: PermissionCeiling,
    pub message_trust: TrustLevel,
    pub message_ceiling: PermissionCeiling,
    pub bot_ceiling: PermissionCeiling,
    pub effective_ceiling: PermissionCeiling,
    pub disable_allow_always: bool,
    pub read_only_tools_only: bool,
    pub forbid_batch_merge_with_looser_turn: bool,
    pub taint_propagated: bool,
}

impl EffectiveCeilingPolicy {
    /// Computes `effective_ceiling = min(caller, message, bot, upstream_taint)`.
    /// When `<= Ask`, forces `disable_allow_always = true` and blocks merging with looser turns.
    #[must_use]
    pub fn evaluate(
        caller: PermissionCeiling,
        message_trust: TrustLevel,
        bot: PermissionCeiling,
        upstream_taint: Option<PermissionCeiling>,
    ) -> Self {
        let message_ceiling = message_trust.to_ceiling();
        let base = caller.min(message_ceiling).min(bot);
        let (effective_ceiling, taint_propagated) = match upstream_taint {
            Some(taint) => (
                base.min(taint),
                taint < bot || taint <= PermissionCeiling::Ask,
            ),
            None => (base, message_ceiling < bot),
        };
        let restricted = effective_ceiling.forces_disable_allow_always();
        Self {
            caller_ceiling: caller,
            message_trust,
            message_ceiling,
            bot_ceiling: bot,
            effective_ceiling,
            disable_allow_always: restricted,
            read_only_tools_only: effective_ceiling == PermissionCeiling::ReadOnly,
            forbid_batch_merge_with_looser_turn: restricted,
            taint_propagated,
        }
    }

    /// Propagates this turn's effective ceiling taint into a downstream Bot call.
    #[must_use]
    pub fn propagate_to_bot(&self, target_bot_ceiling: PermissionCeiling) -> Self {
        Self::evaluate(
            self.caller_ceiling,
            self.message_trust,
            target_bot_ceiling,
            Some(self.effective_ceiling),
        )
    }

    /// Filters `(tool_name, is_read_only)` according to the active ceiling.
    #[must_use]
    pub fn filter_tools<'a>(&self, tools: &'a [(&'a str, bool)]) -> Vec<&'a str> {
        tools
            .iter()
            .filter(|(_, is_read_only)| !self.read_only_tools_only || *is_read_only)
            .map(|(name, _)| *name)
            .collect()
    }

    /// Returns whether an action may auto-approve; restart-replayed cards NEVER auto-approve.
    #[must_use]
    pub const fn can_auto_approve(&self, replayed_after_restart: bool) -> bool {
        !replayed_after_restart
            && matches!(
                self.effective_ceiling,
                PermissionCeiling::Auto | PermissionCeiling::Full
            )
    }
}

/// Full Stored Actions approval record backed by PG17 `approvals` (migration `0033`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct StoredActionApproval {
    pub id: ApprovalId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub conversation_id: Option<ConversationId>,
    pub requested_by: Option<UserId>,
    pub call_id: Option<String>,
    pub base_revision: i64,
    pub action_kind: String,
    pub title: String,
    pub summary: String,
    pub payload_json: serde_json::Value,
    pub result_json: Option<serde_json::Value>,
    pub risk_level: ApprovalRiskLevel,
    pub status: StoredActionStatus,
    pub trust_level: TrustLevel,
    pub held_ceiling: PermissionCeiling,
    pub disable_allow_always: bool,
    pub replayed_after_restart: bool,
    pub decided_by: Option<UserId>,
    pub decision_note: Option<String>,
    pub decided_at: Option<DateTime<Utc>>,
    pub execution_started_at: Option<DateTime<Utc>>,
    pub completed_at: Option<DateTime<Utc>>,
    pub expires_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

/// Idempotent submission request for a Stored Action keyed by unique `call_id`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SubmitStoredActionRequest {
    pub call_id: String,
    pub space_id: SpaceId,
    pub conversation_id: Option<ConversationId>,
    pub action_kind: String,
    pub title: String,
    pub summary: String,
    pub payload_json: Option<serde_json::Value>,
    pub risk_level: Option<ApprovalRiskLevel>,
    pub expires_at: Option<DateTime<Utc>>,
    pub caller_ceiling: PermissionCeiling,
    pub message_trust_level: TrustLevel,
    pub bot_ceiling: PermissionCeiling,
    pub upstream_taint_ceiling: Option<PermissionCeiling>,
}

/// Optimistic-lock (CAS) decision request guarded by `expected_revision`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CasDecideApprovalRequest {
    pub decision: ApprovalDecision,
    pub expected_revision: i64,
    pub note: Option<String>,
    #[serde(default)]
    pub allow_always: bool,
}

/// Response returned by read-only `GET /api/v1/approvals/by-call/{call_id}/await`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AwaitApprovalResponse {
    pub approval: StoredActionApproval,
    pub terminal: bool,
    pub timed_out: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trust_ceiling_and_status_strings_round_trip() {
        for trust in [
            TrustLevel::Untrusted,
            TrustLevel::Low,
            TrustLevel::Standard,
            TrustLevel::Elevated,
            TrustLevel::Owner,
        ] {
            assert_eq!(trust.as_str().parse::<TrustLevel>().ok(), Some(trust));
        }
        assert!("bogus".parse::<TrustLevel>().is_err());

        for ceiling in [
            PermissionCeiling::ReadOnly,
            PermissionCeiling::Ask,
            PermissionCeiling::Auto,
            PermissionCeiling::Full,
        ] {
            assert_eq!(
                ceiling.as_str().parse::<PermissionCeiling>().ok(),
                Some(ceiling)
            );
        }
        assert!("bogus".parse::<PermissionCeiling>().is_err());

        for status in [
            StoredActionStatus::Pending,
            StoredActionStatus::Approved,
            StoredActionStatus::Rejected,
            StoredActionStatus::Executing,
            StoredActionStatus::Done,
            StoredActionStatus::Failed,
            StoredActionStatus::Expired,
        ] {
            assert_eq!(
                status.as_str().parse::<StoredActionStatus>().ok(),
                Some(status)
            );
        }
        assert!(!StoredActionStatus::Pending.is_terminal());
        assert!(!StoredActionStatus::Approved.is_terminal());
        assert!(!StoredActionStatus::Executing.is_terminal());
        assert!(StoredActionStatus::Rejected.is_terminal());
        assert!(StoredActionStatus::Done.is_terminal());
        assert!(StoredActionStatus::Failed.is_terminal());
        assert!(StoredActionStatus::Expired.is_terminal());
    }

    #[test]
    fn effective_ceiling_evaluates_min_propagates_taint_and_blocks_restart_auto_approve() {
        let webhook_to_auto = EffectiveCeilingPolicy::evaluate(
            PermissionCeiling::Full,
            TrustLevel::Low,
            PermissionCeiling::Auto,
            None,
        );
        assert_eq!(webhook_to_auto.effective_ceiling, PermissionCeiling::Ask);
        assert!(webhook_to_auto.disable_allow_always);
        assert!(webhook_to_auto.forbid_batch_merge_with_looser_turn);
        assert!(!webhook_to_auto.can_auto_approve(false));

        let propagated = webhook_to_auto.propagate_to_bot(PermissionCeiling::Full);
        assert_eq!(propagated.effective_ceiling, PermissionCeiling::Ask);
        assert!(propagated.disable_allow_always && propagated.taint_propagated);

        let owner_auto = EffectiveCeilingPolicy::evaluate(
            PermissionCeiling::Full,
            TrustLevel::Owner,
            PermissionCeiling::Auto,
            None,
        );
        assert!(owner_auto.can_auto_approve(false));
        assert!(!owner_auto.can_auto_approve(true));

        let ro = EffectiveCeilingPolicy::evaluate(
            PermissionCeiling::Full,
            TrustLevel::Untrusted,
            PermissionCeiling::Full,
            None,
        );
        assert_eq!(
            ro.filter_tools(&[("kb_search", true), ("table_create", false)]),
            vec!["kb_search"]
        );
    }
}
