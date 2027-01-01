//! Approval execution helpers for `bot.tables_*` and `tool.table_*` HITL mutations.

use std::sync::Arc;

use fdbase_proto::dto::approvals::ApprovalSummary;
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::tables::{CreateRecordRequest, UpdateRecordRequest};
use fdbase_proto::{AppError, Principal, RecordId, SpaceId, TableId};
use serde_json::{Value, json};

use crate::bot_trigger_scheduler::fire_bot_event_triggers_async;
use crate::state::RuntimeServices;
use crate::tools::tables::{
    parse_create_record_args, parse_create_table_args, parse_record_id_arg, parse_table_id_arg,
    parse_update_record_args,
};

pub(super) async fn execute_approved_bot_table_action(
    services: &Arc<RuntimeServices>,
    principal: &Principal,
    approval: &ApprovalSummary,
) -> Value {
    let payload = &approval.payload_json;
    let res: Result<Value, AppError> = match approval.action_kind.as_str() {
        "bot.tables_create_row" => {
            async {
                let (table_id, data, body_markdown) =
                    parse_create_record_args(payload, "bot.tables_create_row")?;
                let summary = services
                    .tables
                    .get_table_summary(principal, table_id)
                    .await?;
                if summary.space_id != approval.space_id {
                    return Err(AppError::Forbidden(format!(
                        "table '{table_id}' does not belong to approval space '{}'",
                        approval.space_id
                    )));
                }
                let record = services
                    .tables
                    .create_record(
                        principal,
                        table_id,
                        CreateRecordRequest {
                            data,
                            body_markdown,
                            parent_record_id: None,
                        },
                    )
                    .await?;
                services.core.events.publish(SystemEvent::TableUpdated {
                    org_id: principal.org_id,
                    space_id: approval.space_id,
                    table_id,
                    action: "record_created".to_string(),
                    record_id: Some(record.id),
                    field_id: None,
                });
                fire_bot_event_triggers_async(
                    Arc::clone(services),
                    principal.clone(),
                    approval.space_id,
                    "table.row_created",
                    format!(
                        "Approved bot row creation in table '{}' ({}): {}",
                        summary.name, table_id, record.id
                    ),
                );
                Ok(json!({
                    "ok": true,
                    "action_kind": "bot.tables_create_row",
                    "table_id": table_id,
                    "record_id": record.id,
                    "record": record,
                }))
            }
            .await
        }
        "bot.tables_update_row" => {
            async {
                let (table_id, record_id, data, body_markdown) =
                    parse_update_record_args(payload, "bot.tables_update_row")?;
                let summary = services
                    .tables
                    .get_table_summary(principal, table_id)
                    .await?;
                if summary.space_id != approval.space_id {
                    return Err(AppError::Forbidden(format!(
                        "table '{table_id}' does not belong to approval space '{}'",
                        approval.space_id
                    )));
                }
                let record = services
                    .tables
                    .update_record(
                        principal,
                        table_id,
                        record_id,
                        UpdateRecordRequest {
                            data,
                            body_markdown,
                            expected_version: None,
                            parent_record_id: None,
                            clear_parent: None,
                        },
                    )
                    .await?;
                services.core.events.publish(SystemEvent::TableUpdated {
                    org_id: principal.org_id,
                    space_id: approval.space_id,
                    table_id,
                    action: "record_updated".to_string(),
                    record_id: Some(record.id),
                    field_id: None,
                });
                fire_bot_event_triggers_async(
                    Arc::clone(services),
                    principal.clone(),
                    approval.space_id,
                    "table.row_updated",
                    format!(
                        "Approved bot row update in table '{}' ({}): {}",
                        summary.name, table_id, record.id
                    ),
                );
                Ok(json!({
                    "ok": true,
                    "action_kind": "bot.tables_update_row",
                    "table_id": table_id,
                    "record_id": record.id,
                    "record": record,
                }))
            }
            .await
        }
        "bot.tables_delete_row" => {
            async {
                let table_id = parse_table_id_arg(payload, "bot.tables_delete_row")?;
                let record_id = parse_record_id_arg(payload, "bot.tables_delete_row")?;
                let summary = services
                    .tables
                    .get_table_summary(principal, table_id)
                    .await?;
                if summary.space_id != approval.space_id {
                    return Err(AppError::Forbidden(format!(
                        "table '{table_id}' does not belong to approval space '{}'",
                        approval.space_id
                    )));
                }
                services
                    .tables
                    .delete_record(principal, table_id, record_id)
                    .await?;
                services.core.events.publish(SystemEvent::TableUpdated {
                    org_id: principal.org_id,
                    space_id: approval.space_id,
                    table_id,
                    action: "record_deleted".to_string(),
                    record_id: Some(record_id),
                    field_id: None,
                });
                fire_bot_event_triggers_async(
                    Arc::clone(services),
                    principal.clone(),
                    approval.space_id,
                    "table.row_deleted",
                    format!(
                        "Approved bot row deletion in table '{}' ({}): {}",
                        summary.name, table_id, record_id
                    ),
                );
                Ok(json!({
                    "ok": true,
                    "action_kind": "bot.tables_delete_row",
                    "table_id": table_id,
                    "record_id": record_id,
                    "deleted": true,
                }))
            }
            .await
        }
        "bot.tables_create_table" => {
            async {
                let req =
                    parse_create_table_args(approval.space_id, payload, "bot.tables_create_table")?;
                let detail = services.tables.create_table(principal, req).await?;
                services.core.events.publish(SystemEvent::TableUpdated {
                    org_id: principal.org_id,
                    space_id: approval.space_id,
                    table_id: detail.table.id,
                    action: "table_created".to_string(),
                    record_id: None,
                    field_id: None,
                });
                Ok(json!({
                    "ok": true,
                    "action_kind": "bot.tables_create_table",
                    "table_id": detail.table.id,
                    "table": detail.table,
                    "fields": detail.fields,
                }))
            }
            .await
        }
        other => Err(AppError::BadRequest(format!(
            "unsupported bot table approval action_kind '{other}'"
        ))),
    };

    match res {
        Ok(val) => val,
        Err(err) => {
            tracing::warn!(
                approval_id = %approval.id,
                action_kind = %approval.action_kind,
                error = %err,
                "approved bot table action execution failed"
            );
            json!({
                "ok": false,
                "action_kind": approval.action_kind,
                "error": err.to_string(),
            })
        }
    }
}

pub(super) async fn persist_approval_execution_result(
    services: &RuntimeServices,
    principal: &Principal,
    approval: &mut ApprovalSummary,
    exec_result: &Value,
) -> Result<(), AppError> {
    if let Some(obj) = approval.payload_json.as_object_mut() {
        obj.insert("execution_result".to_string(), exec_result.clone());
    } else {
        approval.payload_json = json!({ "execution_result": exec_result });
    }
    sqlx::query(
        "UPDATE approvals \
         SET result_json = $1, payload_json = $2, completed_at = now() \
         WHERE id = $3 AND org_id = $4",
    )
    .bind(exec_result)
    .bind(&approval.payload_json)
    .bind(approval.id.as_uuid())
    .bind(principal.org_id.as_uuid())
    .execute(services.core.db.pool())
    .await
    .map_err(|err| {
        AppError::Internal(format!(
            "failed persisting execution result on approval '{}': {err}",
            approval.id
        ))
    })?;
    Ok(())
}

pub(super) fn emit_approved_table_tool_events(
    services: &Arc<RuntimeServices>,
    principal: &Principal,
    space_id: SpaceId,
    tool_name: &str,
    result_json: &Value,
) {
    let parse_tid = |v: Option<&Value>| {
        v.and_then(Value::as_str)
            .and_then(|s| s.parse::<TableId>().ok())
    };
    let parse_rid = |v: Option<&Value>| {
        v.and_then(Value::as_str)
            .and_then(|s| s.parse::<RecordId>().ok())
    };
    match tool_name {
        "table_create_record" => {
            let tid = parse_tid(result_json.get("table_id"))
                .or_else(|| parse_tid(result_json.pointer("/record/table_id")));
            let rid = parse_rid(result_json.pointer("/record/id"));
            if let Some(table_id) = tid {
                services.core.events.publish(SystemEvent::TableUpdated {
                    org_id: principal.org_id,
                    space_id,
                    table_id,
                    action: "record_created".to_string(),
                    record_id: rid,
                    field_id: None,
                });
                fire_bot_event_triggers_async(
                    Arc::clone(services),
                    principal.clone(),
                    space_id,
                    "table.row_created",
                    format!("Approved tool table_create_record in table '{table_id}'"),
                );
            }
        }
        "table_update_record" => {
            let tid = parse_tid(result_json.get("table_id"))
                .or_else(|| parse_tid(result_json.pointer("/record/table_id")));
            let rid = parse_rid(result_json.pointer("/record/id"));
            if let Some(table_id) = tid {
                services.core.events.publish(SystemEvent::TableUpdated {
                    org_id: principal.org_id,
                    space_id,
                    table_id,
                    action: "record_updated".to_string(),
                    record_id: rid,
                    field_id: None,
                });
                fire_bot_event_triggers_async(
                    Arc::clone(services),
                    principal.clone(),
                    space_id,
                    "table.row_updated",
                    format!("Approved tool table_update_record in table '{table_id}'"),
                );
            }
        }
        "table_delete_record" => {
            let tid = parse_tid(result_json.get("table_id"));
            let rid = parse_rid(result_json.get("record_id"));
            if let Some(table_id) = tid {
                services.core.events.publish(SystemEvent::TableUpdated {
                    org_id: principal.org_id,
                    space_id,
                    table_id,
                    action: "record_deleted".to_string(),
                    record_id: rid,
                    field_id: None,
                });
                fire_bot_event_triggers_async(
                    Arc::clone(services),
                    principal.clone(),
                    space_id,
                    "table.row_deleted",
                    format!("Approved tool table_delete_record in table '{table_id}'"),
                );
            }
        }
        "table_create" => {
            if let Some(table_id) = parse_tid(result_json.pointer("/table/id")) {
                services.core.events.publish(SystemEvent::TableUpdated {
                    org_id: principal.org_id,
                    space_id,
                    table_id,
                    action: "table_created".to_string(),
                    record_id: None,
                    field_id: None,
                });
            }
        }
        _ => {}
    }
}
