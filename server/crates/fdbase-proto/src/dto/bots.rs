//! DTOs for Core Plugin `core.bots` (`fdbase-mod-bots`): Named Bots, Phase 3 Bot x Plugin
//! RBAC matrix bindings, Persistent Threads & Messages (`?since_rev=`), and `team` MCP tasks.

use std::fmt;
use std::str::FromStr;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{AppError, OrgId, SpaceId, UserId};

/// Supported local compute-node harness executors bindable to a named bot (ROADMAP §7 P1-1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum LocalHarnessKind {
    Zeroclaw,
    Claude,
    Codex,
    Pi,
    Acp,
}

impl LocalHarnessKind {
    /// Returns the canonical lowercase harness identifier.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Zeroclaw => "zeroclaw",
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Pi => "pi",
            Self::Acp => "acp",
        }
    }
}

impl fmt::Display for LocalHarnessKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for LocalHarnessKind {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "zeroclaw" | "builtin" => Ok(Self::Zeroclaw),
            "claude" => Ok(Self::Claude),
            "codex" => Ok(Self::Codex),
            "pi" => Ok(Self::Pi),
            "acp" => Ok(Self::Acp),
            other => Err(AppError::BadRequest(format!(
                "unsupported local harness kind '{other}'; allowed: zeroclaw, claude, codex, pi, acp"
            ))),
        }
    }
}

const fn default_fallback_to_cloud() -> bool {
    true
}

/// Strongly-typed local compute-node harness binding attached to a named bot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct LocalHarnessBinding {
    /// Preferred local harness executor on the bound compute node.
    pub harness: LocalHarnessKind,
    /// Optional target compute node slug/identifier (e.g. `desktop-mac-studio`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compute_node_id: Option<String>,
    /// Optional preferred workspace directory inside the node's authorized roots.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_dir: Option<String>,
    /// When `true` (default), gracefully fall back to cloud execution if the target node is offline.
    #[serde(default = "default_fallback_to_cloud")]
    pub fallback_to_cloud: bool,
    /// Optional Git worktree isolation strategy (`side_by_side` | `always` | `off`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_mode: Option<String>,
    /// Optional maximum concurrent local tasks on the bound compute node (`1..=16`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_concurrent_tasks: Option<u8>,
}

/// Request payload for setting or clearing a bot's local harness binding.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateBotHarnessBindingRequest {
    /// Pass `Some(binding)` to bind/update local harness routing, or `None` to revert to cloud-only.
    #[serde(default)]
    pub local_harness_binding: Option<LocalHarnessBinding>,
}

/// Selectable org compute node surfaced in [`BotHarnessStatusDto::available_nodes`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BotComputeNodeOptionDto {
    pub slug: String,
    pub name: String,
    pub online: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub capabilities: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowed_roots: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub installed_harnesses: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<DateTime<Utc>>,
}

/// Runtime routing status for a bot's local harness binding and target compute node presence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BotHarnessStatusDto {
    pub bot_id: Uuid,
    pub bot_slug: String,
    pub harness_engine: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_harness_binding: Option<LocalHarnessBinding>,
    pub node_online: bool,
    pub routing_mode: String,
    pub status_message: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub node_capabilities: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_protocol_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_last_seen_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub available_nodes: Vec<BotComputeNodeOptionDto>,
}

/// Summary view of a named bot within a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BotSummary {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub avatar_emoji: Option<String>,
    pub system_prompt: String,
    pub harness_engine: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_harness_binding: Option<LocalHarnessBinding>,
    pub model: Option<String>,
    pub enabled: bool,
    pub created_by: UserId,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request to create a named bot inside a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateBotRequest {
    pub slug: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub avatar_emoji: Option<String>,
    #[serde(default)]
    pub system_prompt: Option<String>,
    #[serde(default)]
    pub harness_engine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_harness_binding: Option<LocalHarnessBinding>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

/// Request to partially update an existing named bot.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateBotRequest {
    pub name: Option<String>,
    pub description: Option<String>,
    pub avatar_emoji: Option<String>,
    pub system_prompt: Option<String>,
    pub harness_engine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_harness_binding: Option<LocalHarnessBinding>,
    pub model: Option<String>,
    pub enabled: Option<bool>,
}

/// Declarative Bot x Plugin RBAC binding entry (Phase 3 capability matrix).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BotPluginBindingDto {
    pub id: Uuid,
    pub org_id: OrgId,
    pub bot_id: Uuid,
    pub plugin_id: String,
    pub plugin_driver: String,
    pub allowed_capabilities: Vec<String>,
    pub required_role: String,
    pub hitl_required: bool,
    pub enabled: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Input item for replacing a bot's declarative plugin capability bindings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BotPluginBindingInput {
    pub plugin_id: String,
    pub plugin_driver: String,
    #[serde(default)]
    pub allowed_capabilities: Vec<String>,
    #[serde(default)]
    pub required_role: Option<String>,
    #[serde(default)]
    pub hitl_required: Option<bool>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

/// Request to atomically replace all plugin capability bindings for a bot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SetBotPluginBindingsRequest {
    pub bindings: Vec<BotPluginBindingInput>,
}

/// Request to evaluate whether a principal can invoke a plugin capability through a bot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct EvaluateBotPluginAccessRequest {
    pub plugin_id: String,
    pub capability: String,
}

/// Result of evaluating a Bot x Plugin RBAC matrix rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BotPluginAccessDecision {
    pub allowed: bool,
    pub hitl_required: bool,
    pub reason: String,
}

/// Summary view of a persistent multi-bot collaboration thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BotThreadSummary {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub title: String,
    pub participant_bot_ids: Vec<Uuid>,
    pub summarizer_bot_id: Option<Uuid>,
    pub rev: i64,
    pub created_by: UserId,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request to create a persistent multi-bot thread inside a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateBotThreadRequest {
    pub title: String,
    #[serde(default)]
    pub participant_bot_ids: Vec<Uuid>,
    #[serde(default)]
    pub summarizer_bot_id: Option<Uuid>,
}

/// Persisted message inside a bot collaboration thread, ordered by monotonic `rev`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BotThreadMessageDto {
    pub id: Uuid,
    pub org_id: OrgId,
    pub thread_id: Uuid,
    pub sender_type: String,
    pub sender_user_id: Option<UserId>,
    pub sender_bot_id: Option<Uuid>,
    pub content: String,
    pub mentioned_bot_slugs: Vec<String>,
    pub is_summary: bool,
    pub rev: i64,
    pub created_at: DateTime<Utc>,
}

/// File or text excerpt attached to a user message in a bot collaboration thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BotMessageAttachmentDto {
    pub name: String,
    #[serde(default)]
    pub mime_type: String,
    #[serde(default)]
    pub size_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub excerpt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blob_id: Option<String>,
}

/// Request to post a user message into a bot thread (triggering `@mention`/`@all` routing).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PostBotThreadMessageRequest {
    pub content: String,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<BotMessageAttachmentDto>,
}

/// Response returned when requesting cancellation of an active bot thread run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CancelBotThreadRunResponse {
    pub cancelled: bool,
    pub thread_id: Uuid,
}

/// Response returned after posting a message to a bot thread, including concurrent bot replies
/// and any deterministic final summarizer message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PostBotThreadMessageResponse {
    pub user_message: BotThreadMessageDto,
    pub dispatched_bot_replies: Vec<BotThreadMessageDto>,
    pub summary_message: Option<BotThreadMessageDto>,
    pub rev: i64,
}

/// Collaborative task delegated between bots via the built-in `team` MCP toolset.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BotTeamTaskDto {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub thread_id: Option<Uuid>,
    pub from_bot_id: Option<Uuid>,
    pub to_bot_id: Uuid,
    pub title: String,
    pub payload: Value,
    pub status: String,
    pub result_text: Option<String>,
    pub created_by: UserId,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request to delegate a new collaborative team task to a target bot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateBotTeamTaskRequest {
    #[serde(default)]
    pub thread_id: Option<Uuid>,
    #[serde(default)]
    pub from_bot_id: Option<Uuid>,
    pub to_bot_id: Uuid,
    pub title: String,
    #[serde(default)]
    pub payload: Option<Value>,
}

/// Request to update the status or result of a collaborative team task.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateBotTeamTaskRequest {
    pub status: Option<String>,
    pub result_text: Option<String>,
}

/// Autonomous duty trigger attached to a named bot (cron schedule, domain event, or manual run).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BotTriggerDto {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub bot_id: Uuid,
    pub thread_id: Option<Uuid>,
    pub name: String,
    pub kind: String,
    pub cron_expr: Option<String>,
    pub event_type: Option<String>,
    pub prompt_template: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sop_graph_json: Option<Value>,
    pub enabled: bool,
    pub require_hitl: bool,
    #[serde(default)]
    pub time_zone: String,
    #[serde(default)]
    pub schedule_summary: String,
    #[serde(default)]
    pub quiet_pass_enabled: bool,
    #[serde(default)]
    pub progress_note: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_wait_reason: Option<String>,
    #[serde(default)]
    pub retry_attempt: i16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_not_before: Option<DateTime<Utc>>,
    pub last_run_at: Option<DateTime<Utc>>,
    pub next_run_at: Option<DateTime<Utc>>,
    pub last_status: String,
    pub created_by: UserId,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request to create an autonomous duty trigger for a named bot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateBotTriggerRequest {
    pub name: String,
    pub kind: String,
    #[serde(default)]
    pub cron_expr: Option<String>,
    #[serde(default)]
    pub event_type: Option<String>,
    #[serde(default)]
    pub thread_id: Option<Uuid>,
    pub prompt_template: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sop_graph_json: Option<Value>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub require_hitl: Option<bool>,
    #[serde(default)]
    pub time_zone: Option<String>,
    #[serde(default)]
    pub quiet_pass_enabled: Option<bool>,
    #[serde(default)]
    pub progress_note: Option<String>,
}

/// Request to partially update an existing bot trigger.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateBotTriggerRequest {
    pub name: Option<String>,
    pub cron_expr: Option<String>,
    pub event_type: Option<String>,
    pub thread_id: Option<Uuid>,
    pub prompt_template: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sop_graph_json: Option<Value>,
    pub enabled: Option<bool>,
    pub require_hitl: Option<bool>,
    #[serde(default)]
    pub time_zone: Option<String>,
    #[serde(default)]
    pub quiet_pass_enabled: Option<bool>,
    #[serde(default)]
    pub progress_note: Option<String>,
}

/// Execution history record for a bot trigger invocation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BotTriggerRunDto {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub trigger_id: Uuid,
    pub bot_id: Uuid,
    pub thread_id: Option<Uuid>,
    pub status: String,
    pub trigger_source: String,
    pub summary: String,
    pub output_message_id: Option<Uuid>,
    pub error_message: Option<String>,
    #[serde(default)]
    pub acted: bool,
    pub started_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
}

/// Optional request body when manually or programmatically executing a bot trigger.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default)]
pub struct RunBotTriggerRequest {
    pub input_context: Option<String>,
    pub source: Option<String>,
}

/// Response returned after executing a bot trigger, including updated trigger metadata,
/// the recorded run entry, and all messages persisted to the duty thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RunBotTriggerResponse {
    pub trigger: BotTriggerDto,
    pub run: BotTriggerRunDto,
    pub posted_messages: Vec<BotThreadMessageDto>,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn bots_dtos_support_new_optional_fields_with_legacy_defaults() {
        let legacy_binding: Result<LocalHarnessBinding, _> = serde_json::from_value(json!({
            "harness": "claude",
            "compute_node_id": "mac-studio"
        }));
        assert!(legacy_binding.is_ok());
        if let Ok(binding) = legacy_binding {
            assert_eq!(binding.worktree_mode, None);
            assert_eq!(binding.max_concurrent_tasks, None);
            assert!(binding.fallback_to_cloud);
        }

        let extended_binding: Result<LocalHarnessBinding, _> = serde_json::from_value(json!({
            "harness": "codex",
            "compute_node_id": "mac-studio",
            "workspace_dir": "repo",
            "fallback_to_cloud": false,
            "worktree_mode": "side_by_side",
            "max_concurrent_tasks": 4
        }));
        assert!(extended_binding.is_ok());
        if let Ok(binding) = extended_binding {
            assert_eq!(binding.worktree_mode.as_deref(), Some("side_by_side"));
            assert_eq!(binding.max_concurrent_tasks, Some(4));
        }

        let req: Result<PostBotThreadMessageRequest, _> = serde_json::from_value(json!({
            "content": "hello @bot",
            "model": "gpt-4.1",
            "attachments": [
                {
                    "name": "spec.md",
                    "mime_type": "text/markdown",
                    "size_bytes": 128,
                    "excerpt": "# Spec"
                }
            ]
        }));
        assert!(req.is_ok());
        if let Ok(parsed) = req {
            assert_eq!(parsed.model.as_deref(), Some("gpt-4.1"));
            assert_eq!(parsed.attachments.len(), 1);
            assert_eq!(parsed.attachments[0].blob_id, None);
        }

        let cancel = CancelBotThreadRunResponse {
            cancelled: true,
            thread_id: Uuid::new_v4(),
        };
        let encoded = serde_json::to_value(&cancel);
        assert!(encoded.is_ok());
    }
}
