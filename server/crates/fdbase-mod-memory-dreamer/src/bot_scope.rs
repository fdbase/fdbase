//! Multi-Bot memory scope separation & write-permission gating (ADR-0006 E6, zero I/O).
//!
//! Separates shared Space public facts (`space_public`) from per-Bot operational memory
//! (`bot_role`) and prevents reverse-pollution from low-trust external group chats or
//! unattended scheduled Cron jobs by defaulting them to read-only or mandatory HITL proposals.

use std::fmt;
use std::str::FromStr;

use fdbase_proto::AppError;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

/// Ownership scope of a memory entry (`memory_entries.memory_scope`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MemoryScope {
    #[default]
    SpacePublic,
    BotRole,
}

impl MemoryScope {
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::SpacePublic => "space_public",
            Self::BotRole => "bot_role",
        }
    }
}

impl fmt::Display for MemoryScope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for MemoryScope {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "space_public" => Ok(Self::SpacePublic),
            "bot_role" => Ok(Self::BotRole),
            other => Err(AppError::BadRequest(format!(
                "invalid memory_scope '{other}' (expected 'space_public' or 'bot_role')"
            ))),
        }
    }
}

/// Origin channel / trigger that initiated a Bot memory write attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum BotTriggerSource {
    /// Authenticated 1:1 human direct message with the Bot.
    DirectMessage,
    /// Authenticated internal organization group chat.
    InternalGroup,
    /// Low-trust external / cross-org group chat.
    ExternalGroup,
    /// Unattended scheduled Cron / background timer trigger.
    UnattendedCron,
    /// Inbound external webhook event.
    Webhook,
}

/// Trust tier assigned to the Bot trigger context.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum BotTrustLevel {
    High,
    #[default]
    Standard,
    Low,
}

/// Input evaluated by [`evaluate_bot_memory_write`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotWriteRequest {
    pub bot_id: Uuid,
    pub target_scope: MemoryScope,
    pub trigger_source: BotTriggerSource,
    pub trust_level: BotTrustLevel,
    /// Whether the Space allows routing restricted Bot writes into the HITL proposal queue
    /// instead of denying writes completely (read-only mode).
    pub allow_hitl_queue: bool,
}

/// Enforcement decision returned by [`evaluate_bot_memory_write`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum BotWritePermission {
    /// Write may proceed directly (still subject to Space `MemoryPolicy` & 4 audit gates).
    AllowDirectWrite,
    /// Write MUST be routed into the Space HITL proposal queue for human approval.
    ForceHitlProposal,
    /// Trigger is strictly read-only; no memory mutations or proposals are accepted.
    ReadOnlyDeny,
}

/// Full scope-and-permission decision for a Bot memory write attempt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotWriteDecision {
    pub permission: BotWritePermission,
    pub effective_scope: MemoryScope,
    pub owner_bot_id: Option<Uuid>,
    pub reason: String,
}

/// Evaluates whether a Bot trigger is permitted to write to `space_public` or `bot_role`.
///
/// Red-line guarantees (E6):
/// - Low-trust external group chats (`ExternalGroup` or `BotTrustLevel::Low`) and unattended
///   scheduled Cron jobs (`UnattendedCron`) NEVER receive `AllowDirectWrite`; they either
///   degrade to `ReadOnlyDeny` or `ForceHitlProposal` when `allow_hitl_queue == true`.
/// - `MemoryScope::BotRole` always tags `owner_bot_id = Some(bot_id)` to prevent operational
///   state from leaking into `space_public`.
#[must_use]
pub fn evaluate_bot_memory_write(req: &BotWriteRequest) -> BotWriteDecision {
    let owner_bot_id = match req.target_scope {
        MemoryScope::SpacePublic => None,
        MemoryScope::BotRole => Some(req.bot_id),
    };

    // Low-trust external groups, explicit Low trust, and unattended Cron jobs are strictly
    // prevented from directly mutating memory.
    let is_untrusted_or_unattended = matches!(
        req.trigger_source,
        BotTriggerSource::ExternalGroup | BotTriggerSource::UnattendedCron
    ) || req.trust_level == BotTrustLevel::Low;

    if is_untrusted_or_unattended {
        let permission = if req.allow_hitl_queue {
            BotWritePermission::ForceHitlProposal
        } else {
            BotWritePermission::ReadOnlyDeny
        };
        let reason = match permission {
            BotWritePermission::ForceHitlProposal => format!(
                "trigger {:?} (trust={:?}) cannot direct-write {:?}; forced into HITL proposal queue",
                req.trigger_source, req.trust_level, req.target_scope
            ),
            BotWritePermission::ReadOnlyDeny => format!(
                "trigger {:?} (trust={:?}) is read-only for {:?} when HITL queueing is disabled",
                req.trigger_source, req.trust_level, req.target_scope
            ),
            BotWritePermission::AllowDirectWrite => String::new(),
        };
        return BotWriteDecision {
            permission,
            effective_scope: req.target_scope,
            owner_bot_id,
            reason,
        };
    }

    match (req.target_scope, req.trigger_source) {
        (MemoryScope::SpacePublic, BotTriggerSource::DirectMessage) => BotWriteDecision {
            permission: BotWritePermission::AllowDirectWrite,
            effective_scope: MemoryScope::SpacePublic,
            owner_bot_id: None,
            reason: "trusted human DM allowed to write space_public subject to Space policy"
                .to_string(),
        },
        (MemoryScope::SpacePublic, BotTriggerSource::InternalGroup | BotTriggerSource::Webhook) => {
            let permission = if req.allow_hitl_queue {
                BotWritePermission::ForceHitlProposal
            } else {
                BotWritePermission::ReadOnlyDeny
            };
            BotWriteDecision {
                permission,
                effective_scope: MemoryScope::SpacePublic,
                owner_bot_id: None,
                reason: format!(
                    "shared space_public writes from {:?} require HITL review",
                    req.trigger_source
                ),
            }
        }
        (
            MemoryScope::BotRole,
            BotTriggerSource::DirectMessage | BotTriggerSource::InternalGroup,
        ) => BotWriteDecision {
            permission: BotWritePermission::AllowDirectWrite,
            effective_scope: MemoryScope::BotRole,
            owner_bot_id,
            reason: "trusted trigger allowed to update isolated bot_role memory".to_string(),
        },
        (MemoryScope::BotRole, BotTriggerSource::Webhook) => {
            let permission = if req.allow_hitl_queue {
                BotWritePermission::ForceHitlProposal
            } else {
                BotWritePermission::ReadOnlyDeny
            };
            BotWriteDecision {
                permission,
                effective_scope: MemoryScope::BotRole,
                owner_bot_id,
                reason: "external webhook trigger requires HITL review for bot_role memory"
                    .to_string(),
            }
        }
        (_, BotTriggerSource::ExternalGroup | BotTriggerSource::UnattendedCron) => {
            BotWriteDecision {
                permission: BotWritePermission::ReadOnlyDeny,
                effective_scope: req.target_scope,
                owner_bot_id,
                reason: "untrusted or unattended trigger denied direct write".to_string(),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn external_group_and_cron_never_get_direct_write() {
        let bot_id = Uuid::new_v4();

        let ext_readonly = evaluate_bot_memory_write(&BotWriteRequest {
            bot_id,
            target_scope: MemoryScope::SpacePublic,
            trigger_source: BotTriggerSource::ExternalGroup,
            trust_level: BotTrustLevel::Standard,
            allow_hitl_queue: false,
        });
        assert_eq!(ext_readonly.permission, BotWritePermission::ReadOnlyDeny);
        assert_eq!(ext_readonly.owner_bot_id, None);

        let ext_hitl = evaluate_bot_memory_write(&BotWriteRequest {
            bot_id,
            target_scope: MemoryScope::SpacePublic,
            trigger_source: BotTriggerSource::ExternalGroup,
            trust_level: BotTrustLevel::Low,
            allow_hitl_queue: true,
        });
        assert_eq!(ext_hitl.permission, BotWritePermission::ForceHitlProposal);

        let cron_hitl = evaluate_bot_memory_write(&BotWriteRequest {
            bot_id,
            target_scope: MemoryScope::BotRole,
            trigger_source: BotTriggerSource::UnattendedCron,
            trust_level: BotTrustLevel::High,
            allow_hitl_queue: true,
        });
        assert_eq!(cron_hitl.permission, BotWritePermission::ForceHitlProposal);
        assert_eq!(cron_hitl.owner_bot_id, Some(bot_id));
    }

    #[test]
    fn distinguishes_space_public_and_bot_role_for_trusted_triggers() {
        let bot_id = Uuid::new_v4();

        let dm_public = evaluate_bot_memory_write(&BotWriteRequest {
            bot_id,
            target_scope: MemoryScope::SpacePublic,
            trigger_source: BotTriggerSource::DirectMessage,
            trust_level: BotTrustLevel::High,
            allow_hitl_queue: true,
        });
        assert_eq!(dm_public.permission, BotWritePermission::AllowDirectWrite);
        assert_eq!(dm_public.effective_scope, MemoryScope::SpacePublic);
        assert_eq!(dm_public.owner_bot_id, None);

        let internal_group_public = evaluate_bot_memory_write(&BotWriteRequest {
            bot_id,
            target_scope: MemoryScope::SpacePublic,
            trigger_source: BotTriggerSource::InternalGroup,
            trust_level: BotTrustLevel::Standard,
            allow_hitl_queue: true,
        });
        assert_eq!(
            internal_group_public.permission,
            BotWritePermission::ForceHitlProposal
        );

        let internal_group_role = evaluate_bot_memory_write(&BotWriteRequest {
            bot_id,
            target_scope: MemoryScope::BotRole,
            trigger_source: BotTriggerSource::InternalGroup,
            trust_level: BotTrustLevel::Standard,
            allow_hitl_queue: true,
        });
        assert_eq!(
            internal_group_role.permission,
            BotWritePermission::AllowDirectWrite
        );
        assert_eq!(internal_group_role.effective_scope, MemoryScope::BotRole);
        assert_eq!(internal_group_role.owner_bot_id, Some(bot_id));
    }
}
