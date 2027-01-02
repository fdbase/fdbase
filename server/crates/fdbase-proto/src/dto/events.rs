//! Realtime server-sent system events DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::approvals::ApprovalSummary;
use super::chat::ConversationSummary;
use crate::{FieldId, OrgId, RecordId, SpaceId, TableId, WorkspaceNodeId};

/// Canonical read-only updater lifecycle event names (ADR-0010 §2.2).
pub const EVENT_UPDATER_AVAILABLE: &str = "updater.available";
pub const EVENT_UPDATER_DOWNLOADING: &str = "updater.downloading";
pub const EVENT_UPDATER_VERIFIED: &str = "updater.verified";
pub const EVENT_UPDATER_COMPLETED: &str = "updater.completed";
pub const EVENT_UPDATER_ROLLED_BACK: &str = "updater.rolled_back";
pub const EVENT_UPDATER_FAILED: &str = "updater.failed";

/// All 6 canonical read-only `updater.*` lifecycle event names.
pub const UPDATER_LIFECYCLE_EVENTS: &[&str] = &[
    EVENT_UPDATER_AVAILABLE,
    EVENT_UPDATER_DOWNLOADING,
    EVENT_UPDATER_VERIFIED,
    EVENT_UPDATER_COMPLETED,
    EVENT_UPDATER_ROLLED_BACK,
    EVENT_UPDATER_FAILED,
];

/// Canonical `updater.available` target value for server binary/host releases.
pub const UPDATER_TARGET_SERVER: &str = "server";
/// Canonical `updater.available` target value for desktop client releases.
pub const UPDATER_TARGET_DESKTOP: &str = "desktop";

/// Visual attention indicator attached to realtime events for notification dots.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum AttentionDot {
    #[default]
    None,
    Unread,
    PendingApproval,
    Failed,
}

/// Realtime system event pushed over the SSE event stream.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SystemEvent {
    ApprovalCreated {
        approval: ApprovalSummary,
        #[serde(default)]
        attention_dot: AttentionDot,
    },
    ApprovalDecided {
        approval: ApprovalSummary,
        #[serde(default)]
        attention_dot: AttentionDot,
    },
    ConversationUpdated {
        conversation: ConversationSummary,
        #[serde(default)]
        attention_dot: AttentionDot,
    },
    WorkspaceTreeUpdated {
        org_id: OrgId,
        space_id: SpaceId,
        action: String,
        #[serde(default)]
        node_id: Option<WorkspaceNodeId>,
    },
    TableUpdated {
        org_id: OrgId,
        space_id: SpaceId,
        table_id: TableId,
        action: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        record_id: Option<RecordId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        field_id: Option<FieldId>,
    },
    Removed {
        org_id: OrgId,
        space_id: Option<SpaceId>,
        resource_kind: String,
        resource_id: String,
    },
    Hello {
        boot_id: uuid::Uuid,
        current_rev: u64,
        oldest_available_rev: u64,
        catch_up_count: u64,
    },
    ResyncRequired {
        requested_since: u64,
        oldest_available_rev: u64,
        current_rev: u64,
    },
    UpdateAvailable {
        version: String,
    },
    /// Read-only ADR-0010 lifecycle event emitted when a verified newer release is discovered.
    #[serde(rename = "updater.available")]
    UpdaterAvailable {
        target: String,
        channel: String,
        current_version: String,
        latest_version: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        published_at: Option<DateTime<Utc>>,
        notes_summary: String,
    },
    /// Read-only ADR-0010 lifecycle event emitted when artifact download begins.
    #[serde(rename = "updater.downloading")]
    UpdaterDownloading {
        job_id: String,
        target_version: String,
        source_url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        size_bytes: Option<u64>,
    },
    /// Read-only ADR-0010 lifecycle event emitted after SHA-256 and Ed25519 verification pass.
    #[serde(rename = "updater.verified")]
    UpdaterVerified {
        job_id: String,
        target_version: String,
        verified_sha256: String,
    },
    /// Read-only ADR-0010 lifecycle event emitted after atomic swap and health probe succeed.
    #[serde(rename = "updater.completed")]
    UpdaterCompleted {
        job_id: String,
        from_version: String,
        to_version: String,
        duration_ms: u64,
    },
    /// Read-only ADR-0010 lifecycle event emitted when post-swap probe fails and rollback succeeds.
    #[serde(rename = "updater.rolled_back")]
    UpdaterRolledBack {
        job_id: String,
        from_version: String,
        to_version: String,
        reason: String,
        backup_ref: String,
    },
    /// Read-only ADR-0010 lifecycle event emitted on check, preflight, verification, or apply error.
    #[serde(rename = "updater.failed")]
    UpdaterFailed {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        job_id: Option<String>,
        phase: String,
        error_code: String,
        sanitized_message: String,
    },
    Heartbeat {
        timestamp: DateTime<Utc>,
    },
    BotReplyDelta {
        org_id: OrgId,
        space_id: SpaceId,
        thread_id: uuid::Uuid,
        bot_id: uuid::Uuid,
        bot_slug: String,
        bot_name: String,
        delta: String,
        done: bool,
    },
    BotThinkingDelta {
        org_id: OrgId,
        space_id: SpaceId,
        room_id: uuid::Uuid,
        bot_id: uuid::Uuid,
        message_id: uuid::Uuid,
        delta: String,
        done: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thread_id: Option<uuid::Uuid>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bot_slug: Option<String>,
    },
    BotToolStep {
        org_id: OrgId,
        space_id: SpaceId,
        thread_id: uuid::Uuid,
        bot_id: uuid::Uuid,
        bot_slug: String,
        tool_name: String,
        summary: String,
        status: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        approval_id: Option<uuid::Uuid>,
    },
    BotActivity {
        org_id: OrgId,
        space_id: SpaceId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thread_id: Option<uuid::Uuid>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bot_id: Option<uuid::Uuid>,
        action: String,
        summary: String,
        #[serde(default)]
        attention_dot: AttentionDot,
    },
}

impl SystemEvent {
    /// Returns the canonical serialized wire `type` name for this system event.
    #[must_use]
    pub const fn event_type_name(&self) -> &'static str {
        match self {
            Self::ApprovalCreated { .. } => "approval_created",
            Self::ApprovalDecided { .. } => "approval_decided",
            Self::ConversationUpdated { .. } => "conversation_updated",
            Self::WorkspaceTreeUpdated { .. } => "workspace_tree_updated",
            Self::TableUpdated { .. } => "table_updated",
            Self::Removed { .. } => "removed",
            Self::Hello { .. } => "hello",
            Self::ResyncRequired { .. } => "resync_required",
            Self::UpdateAvailable { .. } => "update_available",
            Self::UpdaterAvailable { .. } => EVENT_UPDATER_AVAILABLE,
            Self::UpdaterDownloading { .. } => EVENT_UPDATER_DOWNLOADING,
            Self::UpdaterVerified { .. } => EVENT_UPDATER_VERIFIED,
            Self::UpdaterCompleted { .. } => EVENT_UPDATER_COMPLETED,
            Self::UpdaterRolledBack { .. } => EVENT_UPDATER_ROLLED_BACK,
            Self::UpdaterFailed { .. } => EVENT_UPDATER_FAILED,
            Self::Heartbeat { .. } => "heartbeat",
            Self::BotReplyDelta { .. } => "bot_reply_delta",
            Self::BotThinkingDelta { .. } => "bot_thinking_delta",
            Self::BotToolStep { .. } => "bot_tool_step",
            Self::BotActivity { .. } => "bot_activity",
        }
    }

    /// Returns `true` when this event is one of the 6 read-only ADR-0010 `updater.*` events.
    #[must_use]
    pub const fn is_updater_event(&self) -> bool {
        matches!(
            self,
            Self::UpdaterAvailable { .. }
                | Self::UpdaterDownloading { .. }
                | Self::UpdaterVerified { .. }
                | Self::UpdaterCompleted { .. }
                | Self::UpdaterRolledBack { .. }
                | Self::UpdaterFailed { .. }
        )
    }
}

/// Monotonically sequenced realtime event envelope with flattened [`SystemEvent`] fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SequencedEvent {
    pub rev: u64,
    #[serde(flatten)]
    pub event: SystemEvent,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bot_system_events_serialize_with_expected_tags_and_optional_fields()
    -> Result<(), Box<dyn std::error::Error>> {
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let thread_id = uuid::Uuid::new_v4();
        let bot_id = uuid::Uuid::new_v4();
        let approval_id = uuid::Uuid::new_v4();

        let delta = SystemEvent::BotReplyDelta {
            org_id,
            space_id,
            thread_id,
            bot_id,
            bot_slug: "analyst".to_string(),
            bot_name: "数据分析师".to_string(),
            delta: "你好".to_string(),
            done: false,
        };
        let delta_json = serde_json::to_value(&delta)?;
        assert_eq!(delta_json["type"], "bot_reply_delta");
        assert_eq!(delta_json["bot_slug"], "analyst");
        assert_eq!(delta_json["bot_name"], "数据分析师");
        assert_eq!(delta_json["delta"], "你好");
        assert_eq!(delta_json["done"], false);
        assert_eq!(serde_json::from_value::<SystemEvent>(delta_json)?, delta);

        let step_running = SystemEvent::BotToolStep {
            org_id,
            space_id,
            thread_id,
            bot_id,
            bot_slug: "analyst".to_string(),
            tool_name: "kb_search_documents".to_string(),
            summary: "正在检索空间知识库「季度复盘」".to_string(),
            status: "running".to_string(),
            approval_id: None,
        };
        let step_running_json = serde_json::to_value(&step_running)?;
        assert_eq!(step_running_json["type"], "bot_tool_step");
        assert!(step_running_json.get("approval_id").is_none());
        assert_eq!(
            serde_json::from_value::<SystemEvent>(step_running_json)?,
            step_running
        );

        let step_pending = SystemEvent::BotToolStep {
            org_id,
            space_id,
            thread_id,
            bot_id,
            bot_slug: "analyst".to_string(),
            tool_name: "tables_create_row".to_string(),
            summary: "创建多维表记录已提交人工审批".to_string(),
            status: "pending_approval".to_string(),
            approval_id: Some(approval_id),
        };
        let step_pending_json = serde_json::to_value(&step_pending)?;
        assert_eq!(step_pending_json["type"], "bot_tool_step");
        assert_eq!(step_pending_json["status"], "pending_approval");
        assert_eq!(step_pending_json["approval_id"], approval_id.to_string());
        assert_eq!(
            serde_json::from_value::<SystemEvent>(step_pending_json)?,
            step_pending
        );

        let activity = SystemEvent::BotActivity {
            org_id,
            space_id,
            thread_id: Some(thread_id),
            bot_id: None,
            action: "trigger_completed".to_string(),
            summary: "定时值班任务已完成".to_string(),
            attention_dot: AttentionDot::Unread,
        };
        let activity_json = serde_json::to_value(&activity)?;
        assert_eq!(activity_json["type"], "bot_activity");
        assert_eq!(activity_json["action"], "trigger_completed");
        assert_eq!(activity_json["attention_dot"], "unread");
        assert!(activity_json.get("bot_id").is_none());
        assert_eq!(
            serde_json::from_value::<SystemEvent>(activity_json)?,
            activity
        );

        let message_id = uuid::Uuid::new_v4();
        let thinking = SystemEvent::BotThinkingDelta {
            org_id,
            space_id,
            room_id: thread_id,
            bot_id,
            message_id,
            delta: "先检索空间知识库...".to_string(),
            done: false,
            thread_id: Some(thread_id),
            bot_slug: Some("analyst".to_string()),
        };
        let thinking_json = serde_json::to_value(&thinking)?;
        assert_eq!(thinking_json["type"], "bot_thinking_delta");
        assert_eq!(thinking_json["room_id"], thread_id.to_string());
        assert_eq!(thinking_json["message_id"], message_id.to_string());
        assert_eq!(thinking_json["delta"], "先检索空间知识库...");
        assert_eq!(thinking_json["done"], false);
        assert_eq!(
            serde_json::from_value::<SystemEvent>(thinking_json)?,
            thinking
        );

        let boot_id = uuid::Uuid::new_v4();
        let hello = SystemEvent::Hello {
            boot_id,
            current_rev: 42,
            oldest_available_rev: 1,
            catch_up_count: 5,
        };
        let hello_json = serde_json::to_value(&hello)?;
        assert_eq!(hello_json["type"], "hello");
        assert_eq!(hello_json["boot_id"], boot_id.to_string());
        assert_eq!(hello_json["current_rev"], 42);
        assert_eq!(hello_json["oldest_available_rev"], 1);
        assert_eq!(hello_json["catch_up_count"], 5);
        assert_eq!(serde_json::from_value::<SystemEvent>(hello_json)?, hello);

        let table_id = TableId::new();
        let record_id = RecordId::new();
        let table_ev = SystemEvent::TableUpdated {
            org_id,
            space_id,
            table_id,
            action: "record_updated".to_string(),
            record_id: Some(record_id),
            field_id: None,
        };
        let table_json = serde_json::to_value(&table_ev)?;
        assert_eq!(table_json["type"], "table_updated");
        assert_eq!(table_json["table_id"], table_id.to_string());
        assert_eq!(table_json["record_id"], record_id.to_string());
        assert!(table_json.get("field_id").is_none());
        assert_eq!(serde_json::from_value::<SystemEvent>(table_json)?, table_ev);

        Ok(())
    }

    #[test]
    fn updater_lifecycle_events_serialize_with_canonical_dot_names_and_roundtrip()
    -> Result<(), Box<dyn std::error::Error>> {
        let published_at =
            DateTime::parse_from_rfc3339("2027-01-02T03:04:05Z")?.with_timezone(&Utc);
        let available = SystemEvent::UpdaterAvailable {
            target: UPDATER_TARGET_SERVER.to_string(),
            channel: "stable".to_string(),
            current_version: "1.0.0".to_string(),
            latest_version: "1.1.0".to_string(),
            published_at: Some(published_at),
            notes_summary: "Security hardening and faster startup".to_string(),
        };
        let available_json = serde_json::to_value(&available)?;
        assert_eq!(available_json["type"], EVENT_UPDATER_AVAILABLE);
        assert_eq!(available.event_type_name(), EVENT_UPDATER_AVAILABLE);
        assert!(available.is_updater_event());
        assert_eq!(available_json["target"], "server");
        assert_eq!(available_json["channel"], "stable");
        assert_eq!(available_json["current_version"], "1.0.0");
        assert_eq!(available_json["latest_version"], "1.1.0");
        assert_eq!(available_json["published_at"], "2027-01-02T03:04:05Z");
        assert_eq!(
            available_json["notes_summary"],
            "Security hardening and faster startup"
        );
        assert_eq!(
            serde_json::from_value::<SystemEvent>(available_json)?,
            available
        );

        let downloading = SystemEvent::UpdaterDownloading {
            job_id: "job-001".to_string(),
            target_version: "1.1.0".to_string(),
            source_url: "https://fdbase.com/releases/v1.1.0/fdbase.tar.gz".to_string(),
            size_bytes: Some(12_345_678),
        };
        let downloading_json = serde_json::to_value(&downloading)?;
        assert_eq!(downloading_json["type"], EVENT_UPDATER_DOWNLOADING);
        assert_eq!(downloading.event_type_name(), EVENT_UPDATER_DOWNLOADING);
        assert_eq!(downloading_json["job_id"], "job-001");
        assert_eq!(downloading_json["target_version"], "1.1.0");
        assert_eq!(
            downloading_json["source_url"],
            "https://fdbase.com/releases/v1.1.0/fdbase.tar.gz"
        );
        assert_eq!(downloading_json["size_bytes"], 12_345_678);
        assert_eq!(
            serde_json::from_value::<SystemEvent>(downloading_json)?,
            downloading
        );

        let verified = SystemEvent::UpdaterVerified {
            job_id: "job-001".to_string(),
            target_version: "1.1.0".to_string(),
            verified_sha256: "a".repeat(64),
        };
        let verified_json = serde_json::to_value(&verified)?;
        assert_eq!(verified_json["type"], EVENT_UPDATER_VERIFIED);
        assert_eq!(verified.event_type_name(), EVENT_UPDATER_VERIFIED);
        assert_eq!(verified_json["verified_sha256"], "a".repeat(64));
        assert_eq!(
            serde_json::from_value::<SystemEvent>(verified_json)?,
            verified
        );

        let completed = SystemEvent::UpdaterCompleted {
            job_id: "job-001".to_string(),
            from_version: "1.0.0".to_string(),
            to_version: "1.1.0".to_string(),
            duration_ms: 4_250,
        };
        let completed_json = serde_json::to_value(&completed)?;
        assert_eq!(completed_json["type"], EVENT_UPDATER_COMPLETED);
        assert_eq!(completed.event_type_name(), EVENT_UPDATER_COMPLETED);
        assert_eq!(completed_json["from_version"], "1.0.0");
        assert_eq!(completed_json["to_version"], "1.1.0");
        assert_eq!(completed_json["duration_ms"], 4_250);
        assert_eq!(
            serde_json::from_value::<SystemEvent>(completed_json)?,
            completed
        );

        let rolled_back = SystemEvent::UpdaterRolledBack {
            job_id: "job-002".to_string(),
            from_version: "1.1.0".to_string(),
            to_version: "1.0.0".to_string(),
            reason: "health probe timed out".to_string(),
            backup_ref: "fdbased.bak".to_string(),
        };
        let rolled_back_json = serde_json::to_value(&rolled_back)?;
        assert_eq!(rolled_back_json["type"], EVENT_UPDATER_ROLLED_BACK);
        assert_eq!(rolled_back.event_type_name(), EVENT_UPDATER_ROLLED_BACK);
        assert_eq!(rolled_back_json["from_version"], "1.1.0");
        assert_eq!(rolled_back_json["to_version"], "1.0.0");
        assert_eq!(rolled_back_json["reason"], "health probe timed out");
        assert_eq!(rolled_back_json["backup_ref"], "fdbased.bak");
        assert_eq!(
            serde_json::from_value::<SystemEvent>(rolled_back_json)?,
            rolled_back
        );

        let failed_no_job = SystemEvent::UpdaterFailed {
            job_id: None,
            phase: "checking".to_string(),
            error_code: "signature_invalid".to_string(),
            sanitized_message: "detached manifest signature rejected".to_string(),
        };
        let failed_json = serde_json::to_value(&failed_no_job)?;
        assert_eq!(failed_json["type"], EVENT_UPDATER_FAILED);
        assert_eq!(failed_no_job.event_type_name(), EVENT_UPDATER_FAILED);
        assert!(failed_json.get("job_id").is_none());
        assert_eq!(failed_json["phase"], "checking");
        assert_eq!(failed_json["error_code"], "signature_invalid");
        assert_eq!(
            failed_json["sanitized_message"],
            "detached manifest signature rejected"
        );
        assert_eq!(
            serde_json::from_value::<SystemEvent>(failed_json)?,
            failed_no_job
        );

        let seq = SequencedEvent {
            rev: 99,
            event: available,
        };
        let seq_json = serde_json::to_value(&seq)?;
        assert_eq!(seq_json["rev"], 99);
        assert_eq!(seq_json["type"], EVENT_UPDATER_AVAILABLE);
        assert_eq!(serde_json::from_value::<SequencedEvent>(seq_json)?, seq);

        Ok(())
    }
}
