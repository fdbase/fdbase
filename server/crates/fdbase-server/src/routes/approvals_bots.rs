//! Core Plugin `core.bots` HITL approval callback execution helpers split from `routes/approvals.rs`.
//!
//! Handles:
//! - Pre-validation & execution of `bot.tables_create_row` approvals,
//! - Non-blocking background execution of approved `tool.node_run_task` bot approvals,
//! - Thread callback messages and `SystemEvent::BotActivity` publishing for approved & rejected bot actions.

use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use fdbase_ext::ToolScopeCeiling;
use fdbase_proto::dto::approvals::{ApprovalSummary, LOCAL_TOOL_TIMEOUT_SECS};
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::dto::plugins::CORE_PLUGIN_TABLES;
use fdbase_proto::dto::tables::CreateRecordRequest;
use fdbase_proto::{AppError, Principal, TableId, ToolExecutionOutput};
use serde_json::Value;
use uuid::Uuid;

use crate::bot_tools::{
    format_bot_approval_rejection_notice, format_bot_node_task_approval_result,
    format_bot_tool_approval_result,
};
use crate::state::{AppState, RuntimeServices};

/// Validated `bot.tables_create_row` execution payload prepared prior to committing `Approved`.
pub(super) struct PreparedBotTableCreate {
    pub table_id: TableId,
    pub table_name: String,
    pub data: Value,
}

/// Pre-validates `bot.tables_create_row` plugin enablement, payload schema, and space ownership
/// before the approval transitions from `pending` to `approved`.
pub(super) async fn prepare_bot_table_create(
    services: &RuntimeServices,
    principal: &Principal,
    existing: &ApprovalSummary,
) -> Result<PreparedBotTableCreate, AppError> {
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_TABLES,
        )
        .await?;
    let table_id_raw = existing
        .payload_json
        .get("table_id")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            AppError::BadRequest(format!(
                "approval '{}' is missing table_id for bot.tables_create_row",
                existing.id
            ))
        })?;
    let table_id = TableId::from_str(table_id_raw)
        .map_err(|err| AppError::BadRequest(format!("invalid table_id in approval: {err}")))?;
    let data = existing
        .payload_json
        .get("data")
        .filter(|v| v.is_object())
        .cloned()
        .ok_or_else(|| {
            AppError::BadRequest(format!(
                "approval '{}' is missing JSON object 'data' for bot.tables_create_row",
                existing.id
            ))
        })?;
    let table_summary = services
        .tables
        .get_table_summary(principal, table_id)
        .await?;
    if table_summary.space_id != existing.space_id {
        return Err(AppError::Forbidden(format!(
            "table '{table_id}' does not belong to approval space '{}'",
            existing.space_id
        )));
    }
    Ok(PreparedBotTableCreate {
        table_id,
        table_name: table_summary.name,
        data,
    })
}

/// Executes an approved `bot.tables_create_row` action, records audit, appends thread result,
/// and publishes `SystemEvent::BotActivity`.
pub(super) async fn execute_bot_table_create_approval(
    services: &RuntimeServices,
    principal: &Principal,
    approval: &ApprovalSummary,
    prepared: PreparedBotTableCreate,
    bot_thread_id: Option<Uuid>,
    bot_sender_id: Option<Uuid>,
) {
    let PreparedBotTableCreate {
        table_id,
        table_name,
        data,
    } = prepared;
    let (ok, thread_msg, audit_payload) = match services
        .tables
        .create_record(
            principal,
            table_id,
            CreateRecordRequest {
                data,
                body_markdown: None,
            },
        )
        .await
    {
        Ok(record) => (
            true,
            format!(
                "✅ 审批已通过，已向多维表「{table_name}」新增记录（ID: `{}`）。",
                record.id
            ),
            serde_json::json!({
                "approval_id": approval.id,
                "table_id": table_id,
                "record_id": record.id,
                "ok": true,
            }),
        ),
        Err(err) => (
            false,
            format!("⚠️ 审批已通过，但向多维表「{table_name}」新增记录失败：{err}"),
            serde_json::json!({
                "approval_id": approval.id,
                "table_id": table_id,
                "ok": false,
                "error": err.to_string(),
            }),
        ),
    };

    let approval_id_str = approval.id.to_string();
    if let Err(err) = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(approval.space_id),
            Some(principal.user_id),
            "bot.tables_create_row.executed_after_approval",
            "approval",
            Some(&approval_id_str),
            audit_payload,
            None,
        )
        .await
    {
        tracing::warn!(
            approval_id = %approval.id,
            error = format!("{err:#}"),
            "failed recording audit log after approved bot.tables_create_row"
        );
    }

    if let Some(thread_id) = bot_thread_id {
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
                "failed appending bot.tables_create_row approval callback to thread"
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
                format!("多维表「{table_name}」新增记录审批已执行")
            } else {
                format!("多维表「{table_name}」新增记录执行失败")
            },
            attention_dot: if ok {
                AttentionDot::Unread
            } else {
                AttentionDot::Failed
            },
        });
    }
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
