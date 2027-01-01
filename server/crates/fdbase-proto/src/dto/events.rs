//! Realtime server-sent system events DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::approvals::ApprovalSummary;
use super::chat::ConversationSummary;
use crate::{FieldId, OrgId, RecordId, SpaceId, TableId, WorkspaceNodeId};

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
}
