//! Core Plugin `core.bots` HITL approval callback execution helpers split from `routes/approvals.rs`.
//!
//! Handles:
//! - Thread callback messages and `SystemEvent::BotActivity` for approved `bot.tables_*` actions,
//! - Non-blocking background execution of approved `tool.node_run_task` bot approvals,
//! - Thread callback messages and `SystemEvent::BotActivity` publishing for approved & rejected bot actions.

use std::sync::Arc;
use std::time::Duration;

use fdbase_ext::ToolScopeCeiling;
use fdbase_proto::dto::approvals::{ApprovalSummary, LOCAL_TOOL_TIMEOUT_SECS, TrustCeiling};
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::{Principal, ToolExecutionOutput};
use serde_json::Value;
use uuid::Uuid;

/// Extracts an optional held [`TrustCeiling`] recorded on a HITL approval payload.
#[must_use]
pub fn extract_approval_held_ceiling(payload_json: &Value) -> Option<TrustCeiling> {
    payload_json
        .get("held_ceiling")
        .or_else(|| payload_json.get("trust_ceiling"))
        .and_then(Value::as_str)
        .and_then(|raw| raw.parse::<TrustCeiling>().ok())
}

/// Returns `true` when the approval card was created under a held [`TrustCeiling`] and MUST
/// strip `allow_always` from approval UX (`allow_always_stripped: true`, ADR-0008 §4.3).
#[must_use]
pub fn approval_strips_allow_always(payload_json: &Value) -> bool {
    if payload_json
        .get("allow_always_stripped")
        .and_then(Value::as_bool)
        == Some(true)
    {
        return true;
    }
    if payload_json
        .get("trust_ceiling_held")
        .and_then(Value::as_bool)
        == Some(true)
    {
        return true;
    }
    extract_approval_held_ceiling(payload_json).is_some_and(TrustCeiling::strips_allow_always)
}

use crate::bot_tools::{
    format_bot_approval_rejection_notice, format_bot_node_task_approval_result,
    format_bot_tool_approval_result,
};
use crate::state::{AppState, RuntimeServices};

/// Appends the result of an executed `bot.tables_*` approval to its originating bot thread and
/// publishes `SystemEvent::BotActivity`.
pub(super) async fn append_bot_table_action_callback(
    services: &RuntimeServices,
    principal: &Principal,
    approval: &ApprovalSummary,
    exec_result: &Value,
    thread_id: Uuid,
    bot_sender_id: Option<Uuid>,
) {
    let ok = exec_result
        .get("ok")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let action_label = match approval.action_kind.as_str() {
        "bot.tables_create_row" => "新增记录",
        "bot.tables_update_row" => "更新记录",
        "bot.tables_delete_row" => "删除记录",
        "bot.tables_create_table" => "创建多维表",
        other => other,
    };
    let thread_msg = if ok {
        let id_hint = exec_result
            .get("record_id")
            .or_else(|| exec_result.get("table_id"))
            .and_then(Value::as_str)
            .map(|id| format!("（ID: `{id}`）"))
            .unwrap_or_default();
        format!("✅ 审批已通过，多维表「{action_label}」已执行{id_hint}。")
    } else {
        let err_msg = exec_result
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("未知错误");
        format!("⚠️ 审批已通过，但多维表「{action_label}」执行失败：{err_msg}")
    };

    if let Err(err) = services
        .bots
        .append_thread_message(
            principal.org_id,
            approval.space_id,
            thread_id,
            "bot",
            None,
            bot_sender_id,
            thread_msg,
            false,
        )
        .await
    {
        tracing::warn!(
            approval_id = %approval.id,
            %thread_id,
            error = format!("{err:#}"),
            "failed appending bot.tables_* approval callback to thread"
        );
    }
    services.core.events.publish(SystemEvent::BotActivity {
        org_id: principal.org_id,
        space_id: approval.space_id,
        thread_id: Some(thread_id),
        bot_id: bot_sender_id,
        action: if ok {
            "approval_completed".to_string()
        } else {
            "approval_failed".to_string()
        },
        summary: if ok {
            format!("多维表「{action_label}」审批已执行")
        } else {
            format!("多维表「{action_label}」执行失败")
        },
        attention_dot: if ok {
            AttentionDot::Unread
        } else {
            AttentionDot::Failed
        },
    });
}

/// Immediately appends a status notice and spawns non-blocking execution of an approved
/// `tool.node_run_task` bot approval on `state.tracker` linked to `state.shutdown`.
#[allow(clippy::too_many_arguments)]
// reason: carries state, services, principal, approval, tool arguments/ceiling, and thread/bot IDs
pub(super) async fn spawn_bot_node_run_task_approval(
    state: &AppState,
    services: &Arc<RuntimeServices>,
    principal: &Principal,
    approval: &ApprovalSummary,
    tool_name: String,
    arguments: Value,
    ceiling: ToolScopeCeiling,
    thread_id: Uuid,
    bot_sender_id: Option<Uuid>,
) {
    let node_slug = approval
        .payload_json
        .get("compute_node_id")
        .and_then(Value::as_str)
        .or_else(|| arguments.get("node_slug").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("默认节点")
        .to_string();
    let harness = approval
        .payload_json
        .get("harness")
        .and_then(Value::as_str)
        .or_else(|| arguments.get("harness").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("local")
        .to_string();

    let status_notice = format!("✅ 已批准，正在本机节点「{node_slug}」（{harness}）执行任务…");
    if let Err(err) = services
        .bots
        .append_thread_message(
            principal.org_id,
            approval.space_id,
            thread_id,
            "system",
            None,
            bot_sender_id,
            status_notice,
            false,
        )
        .await
    {
        tracing::warn!(
            approval_id = %approval.id,
            %thread_id,
            error = format!("{err:#}"),
            "failed appending executing status message for approved node_run_task"
        );
    }
    services.core.events.publish(SystemEvent::BotActivity {
        org_id: principal.org_id,
        space_id: approval.space_id,
        thread_id: Some(thread_id),
        bot_id: bot_sender_id,
        action: "approval_executing".to_string(),
        summary: format!("已批准，正在本机节点「{node_slug}」执行任务"),
        attention_dot: AttentionDot::Unread,
    });

    let bg_services = Arc::clone(services);
    let bg_principal = principal.clone();
    let bg_approval = approval.clone();
    let bg_shutdown = state.shutdown.clone();
    state.tracker.spawn(async move {
        let timeout = Duration::from_secs(LOCAL_TOOL_TIMEOUT_SECS);
        let output = tokio::select! {
            biased;
            () = bg_shutdown.cancelled() => ToolExecutionOutput {
                tool_name: tool_name.clone(),
                ok: false,
                summary: format!("服务器正在关闭，工具 `{tool_name}` 执行已中止"),
                result_json: serde_json::json!({ "error": "server_shutdown" }),
            },
            res = tokio::time::timeout(
                timeout,
                bg_services.tools.execute_with_ceiling(
                    &tool_name,
                    &bg_principal,
                    bg_approval.space_id,
                    arguments,
                    ceiling,
                    true,
                ),
            ) => match res {
                Ok(Ok(out)) => out,
                Ok(Err(err)) => {
                    tracing::warn!(
                        approval_id = %bg_approval.id,
                        tool_name = %tool_name,
                        error = format!("{err:#}"),
                        "approved background node_run_task failed"
                    );
                    ToolExecutionOutput {
                        tool_name: tool_name.clone(),
                        ok: false,
                        summary: format!("工具 `{tool_name}` 执行失败：{err}"),
                        result_json: serde_json::json!({ "error": err.to_string() }),
                    }
                }
                Err(_) => {
                    tracing::warn!(
                        approval_id = %bg_approval.id,
                        tool_name = %tool_name,
                        timeout_secs = LOCAL_TOOL_TIMEOUT_SECS,
                        "approved background node_run_task exceeded 270s timeout"
                    );
                    ToolExecutionOutput {
                        tool_name: tool_name.clone(),
                        ok: false,
                        summary: format!(
                            "工具 `{tool_name}` 执行超时（>{LOCAL_TOOL_TIMEOUT_SECS}s）"
                        ),
                        result_json: serde_json::json!({
                            "error": "local_tool_timeout",
                            "timeout_secs": LOCAL_TOOL_TIMEOUT_SECS,
                        }),
                    }
                }
            }
        };

        let approval_id_str = bg_approval.id.to_string();
        let allow_always_stripped = approval_strips_allow_always(&bg_approval.payload_json);
        let held_ceiling = extract_approval_held_ceiling(&bg_approval.payload_json);
        if let Err(err) = bg_services
            .core
            .audit
            .record(
                bg_principal.org_id,
                Some(bg_approval.space_id),
                Some(bg_principal.user_id),
                "tool.executed_after_approval",
                "approval",
                Some(&approval_id_str),
                serde_json::json!({
                    "approval_id": bg_approval.id,
                    "tool_name": tool_name,
                    "allow_always_stripped": allow_always_stripped,
                    "held_ceiling": held_ceiling.map(TrustCeiling::as_str),
                    "output": output,
                }),
                None,
            )
            .await
        {
            tracing::warn!(
                approval_id = %bg_approval.id,
                error = format!("{err:#}"),
                "failed recording audit log after background node_run_task"
            );
        }

        let final_msg = format_bot_node_task_approval_result(&node_slug, &harness, &output);
        if let Err(err) = bg_services
            .bots
            .append_thread_message(
                bg_principal.org_id,
                bg_approval.space_id,
                thread_id,
                "bot",
                None,
                bot_sender_id,
                final_msg,
                false,
            )
            .await
        {
            tracing::warn!(
                approval_id = %bg_approval.id,
                %thread_id,
                error = format!("{err:#}"),
                "failed appending node_run_task final result to bot thread"
            );
        }

        bg_services.core.events.publish(SystemEvent::BotActivity {
            org_id: bg_principal.org_id,
            space_id: bg_approval.space_id,
            thread_id: Some(thread_id),
            bot_id: bot_sender_id,
            action: if output.ok {
                "approval_completed".to_string()
            } else {
                "approval_failed".to_string()
            },
            summary: if output.ok {
                format!("本机节点「{node_slug}」任务执行完成")
            } else {
                format!("本机节点「{node_slug}」任务执行失败")
            },
            attention_dot: if output.ok {
                AttentionDot::Unread
            } else {
                AttentionDot::Failed
            },
        });
    });
}

/// Appends the result of a synchronously executed bot `tool.*` approval to its thread and
/// publishes `SystemEvent::BotActivity`.
pub(super) async fn append_bot_tool_approval_callback(
    services: &RuntimeServices,
    principal: &Principal,
    approval: &ApprovalSummary,
    tool_name: &str,
    output: &ToolExecutionOutput,
    thread_id: Uuid,
    bot_sender_id: Option<Uuid>,
) {
    let result_msg = format_bot_tool_approval_result(tool_name, output);
    if let Err(err) = services
        .bots
        .append_thread_message(
            principal.org_id,
            approval.space_id,
            thread_id,
            "bot",
            None,
            bot_sender_id,
            result_msg,
            false,
        )
        .await
    {
        tracing::warn!(
            approval_id = %approval.id,
            %thread_id,
            error = format!("{err:#}"),
            "failed appending approved tool result to bot thread"
        );
    }
    services.core.events.publish(SystemEvent::BotActivity {
        org_id: principal.org_id,
        space_id: approval.space_id,
        thread_id: Some(thread_id),
        bot_id: bot_sender_id,
        action: if output.ok {
            "approval_completed".to_string()
        } else {
            "approval_failed".to_string()
        },
        summary: if output.ok {
            format!("工具 `{tool_name}` 审批已执行")
        } else {
            format!("工具 `{tool_name}` 执行失败")
        },
        attention_dot: if output.ok {
            AttentionDot::Unread
        } else {
            AttentionDot::Failed
        },
    });
}

/// Appends a rejection notice to the originating bot thread and publishes `SystemEvent::BotActivity`.
pub(super) async fn append_bot_rejection_callback(
    services: &RuntimeServices,
    principal: &Principal,
    approval: &ApprovalSummary,
    thread_id: Uuid,
    bot_sender_id: Option<Uuid>,
) {
    let notice =
        format_bot_approval_rejection_notice(&approval.title, approval.decision_note.as_deref());
    if let Err(err) = services
        .bots
        .append_thread_message(
            principal.org_id,
            approval.space_id,
            thread_id,
            "system",
            None,
            bot_sender_id,
            notice,
            false,
        )
        .await
    {
        tracing::warn!(
            approval_id = %approval.id,
            %thread_id,
            error = format!("{err:#}"),
            "failed appending rejection notice to bot thread"
        );
    }
    services.core.events.publish(SystemEvent::BotActivity {
        org_id: principal.org_id,
        space_id: approval.space_id,
        thread_id: Some(thread_id),
        bot_id: bot_sender_id,
        action: "approval_rejected".to_string(),
        summary: format!("审批已拒绝：{}", approval.title),
        attention_dot: AttentionDot::Unread,
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn approval_strips_allow_always_respects_flag_and_held_ceiling() {
        assert!(approval_strips_allow_always(&json!({
            "allow_always_stripped": true
        })));
        assert!(approval_strips_allow_always(&json!({
            "held_ceiling": "ask"
        })));
        assert!(approval_strips_allow_always(&json!({
            "trust_ceiling": "read"
        })));
        assert!(!approval_strips_allow_always(&json!({
            "held_ceiling": "auto"
        })));
        assert!(!approval_strips_allow_always(&json!({})));
        assert_eq!(
            extract_approval_held_ceiling(&json!({ "held_ceiling": "ask" })),
            Some(TrustCeiling::Ask)
        );
    }
}
