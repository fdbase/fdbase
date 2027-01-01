//! Structured Multi-Dimensional Tables (`core.tables`) bot tool executors with strict
//! plugin-toggle + Space RBAC enforcement and HITL interception.

use fdbase_core::CoreServices;
use fdbase_proto::dto::approvals::{CreateApprovalRequest, TrustCeiling};
use fdbase_proto::dto::bots::{BotPluginBindingDto, BotSummary};
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::plugins::CORE_PLUGIN_TABLES;
use fdbase_proto::dto::tables::{CreateRecordRequest, UpdateRecordRequest};
use fdbase_proto::{AppError, ApprovalRiskLevel, Principal, SpaceId, SpaceRole};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::bot_tools::{
    BotToolOutcome, BotToolServices, TOOL_TABLES_AGGREGATE, TOOL_TABLES_CREATE_ROW,
    TOOL_TABLES_CREATE_TABLE, TOOL_TABLES_DELETE_ROW, TOOL_TABLES_GET_SCHEMA,
    TOOL_TABLES_QUERY_ROWS, TOOL_TABLES_UPDATE_ROW, WritePolicyDecision,
    apply_trust_ceiling_to_write_policy, evaluate_write_policy, has_plugin_read,
    stamp_trust_ceiling_on_approval_payload, truncate_chars,
};
use crate::tools::tables::{
    exec_table_aggregate_shared, exec_table_get_schema_shared, exec_table_query_shared,
    parse_create_record_args, parse_create_table_args, parse_record_id_arg, parse_table_id_arg,
    parse_update_record_args,
};

const DEFAULT_TABLES_QUERY_LIMIT: i64 = 20;
const MAX_TABLES_QUERY_LIMIT: i64 = 100;

const fn bot_space_role_rank(role: SpaceRole) -> u8 {
    match role {
        SpaceRole::Viewer => 1,
        SpaceRole::Editor => 2,
        SpaceRole::Admin => 3,
    }
}

/// Enforces BOTH `CORE_PLUGIN_TABLES` plugin toggle AND Space RBAC membership/role on every
/// tables bot tool invocation so `CANONICAL_BOT_TOOLS` can never bypass security ceilings.
pub(crate) async fn require_tables_bot_access(
    core: &CoreServices,
    principal: &Principal,
    space_id: SpaceId,
    min_role: SpaceRole,
) -> Result<(), AppError> {
    let enabled = core
        .plugins
        .is_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_TABLES)
        .await?;
    if !enabled {
        return Err(AppError::Forbidden(format!(
            "plugin '{CORE_PLUGIN_TABLES}' is disabled in space '{space_id}'"
        )));
    }
    let role = core
        .spaces
        .effective_space_role(principal, space_id)
        .await?;
    if bot_space_role_rank(role) < bot_space_role_rank(min_role) {
        return Err(AppError::Forbidden(format!(
            "space role '{}' is required for core.tables (current role: '{}')",
            min_role.as_str(),
            role.as_str()
        )));
    }
    Ok(())
}

pub(crate) async fn exec_tables_list(
    core: &CoreServices,
    services: &BotToolServices,
    principal: &Principal,
    space_id: SpaceId,
    allowed_plugins: &[BotPluginBindingDto],
) -> Result<BotToolOutcome, AppError> {
    if !has_plugin_read(allowed_plugins, CORE_PLUGIN_TABLES) {
        return Err(AppError::Forbidden(
            "bot does not have read permission for core.tables".into(),
        ));
    }
    require_tables_bot_access(core, principal, space_id, SpaceRole::Viewer).await?;
    let list = services
        .tables
        .list_tables(principal, Some(space_id))
        .await?;
    let items: Vec<Value> = list
        .iter()
        .map(|tbl| {
            json!({
                "table_id": tbl.id,
                "name": tbl.name,
                "slug": tbl.slug,
                "description": tbl.description,
                "field_count": tbl.field_count,
                "record_count": tbl.record_count,
            })
        })
        .collect();
    let count = items.len();
    Ok(BotToolOutcome {
        status: "succeeded",
        summary: format!("已列出当前空间 {count} 张多维表"),
        approval_id: None,
        result_json: json!({ "count": count, "tables": items }),
    })
}

pub(crate) async fn exec_tables_get_schema(
    core: &CoreServices,
    services: &BotToolServices,
    principal: &Principal,
    space_id: SpaceId,
    allowed_plugins: &[BotPluginBindingDto],
    args: &Value,
) -> Result<BotToolOutcome, AppError> {
    if !has_plugin_read(allowed_plugins, CORE_PLUGIN_TABLES) {
        return Err(AppError::Forbidden(
            "bot does not have read permission for core.tables".into(),
        ));
    }
    require_tables_bot_access(core, principal, space_id, SpaceRole::Viewer).await?;
    let (_en, payload) = exec_table_get_schema_shared(
        &services.tables,
        principal,
        space_id,
        args,
        TOOL_TABLES_GET_SCHEMA,
    )
    .await?;
    let name = payload["name"].as_str().unwrap_or("多维表");
    let field_count = payload["field_count"].as_i64().unwrap_or(0);
    Ok(BotToolOutcome {
        status: "succeeded",
        summary: format!(
            "已读取多维表「{}」结构（{} 个字段）",
            truncate_chars(name, 32),
            field_count
        ),
        approval_id: None,
        result_json: payload,
    })
}

pub(crate) async fn exec_tables_query_rows(
    core: &CoreServices,
    services: &BotToolServices,
    principal: &Principal,
    space_id: SpaceId,
    allowed_plugins: &[BotPluginBindingDto],
    args: &Value,
) -> Result<BotToolOutcome, AppError> {
    if !has_plugin_read(allowed_plugins, CORE_PLUGIN_TABLES) {
        return Err(AppError::Forbidden(
            "bot does not have read permission for core.tables".into(),
        ));
    }
    require_tables_bot_access(core, principal, space_id, SpaceRole::Viewer).await?;
    let (_en, payload) = exec_table_query_shared(
        &services.tables,
        principal,
        space_id,
        args,
        TOOL_TABLES_QUERY_ROWS,
        DEFAULT_TABLES_QUERY_LIMIT,
        MAX_TABLES_QUERY_LIMIT,
    )
    .await?;
    let name = payload["table_name"].as_str().unwrap_or("多维表");
    let returned = payload["returned"].as_u64().unwrap_or(0);
    let total = payload["total"].as_i64().unwrap_or(0);
    Ok(BotToolOutcome {
        status: "succeeded",
        summary: format!(
            "已查询多维表「{}」，返回 {returned}/{total} 条记录",
            truncate_chars(name, 32),
        ),
        approval_id: None,
        result_json: payload,
    })
}

pub(crate) async fn exec_tables_aggregate(
    core: &CoreServices,
    services: &BotToolServices,
    principal: &Principal,
    space_id: SpaceId,
    allowed_plugins: &[BotPluginBindingDto],
    args: &Value,
) -> Result<BotToolOutcome, AppError> {
    if !has_plugin_read(allowed_plugins, CORE_PLUGIN_TABLES) {
        return Err(AppError::Forbidden(
            "bot does not have read permission for core.tables".into(),
        ));
    }
    require_tables_bot_access(core, principal, space_id, SpaceRole::Viewer).await?;
    let (_en, payload) = exec_table_aggregate_shared(
        &services.tables,
        principal,
        space_id,
        args,
        TOOL_TABLES_AGGREGATE,
    )
    .await?;
    let name = payload["table_name"].as_str().unwrap_or("多维表");
    let groups = payload["total_groups"].as_i64().unwrap_or(0);
    Ok(BotToolOutcome {
        status: "succeeded",
        summary: format!(
            "已聚合统计多维表「{}」，共 {groups} 个分组",
            truncate_chars(name, 32)
        ),
        approval_id: None,
        result_json: payload,
    })
}

#[allow(clippy::too_many_arguments)]
// reason: requires core services, tool services, principal, space/thread/bot context, bindings, and args
pub(crate) async fn exec_tables_create_row(
    core: &CoreServices,
    services: &BotToolServices,
    principal: &Principal,
    space_id: SpaceId,
    thread_id: Uuid,
    bot: &BotSummary,
    allowed_plugins: &[BotPluginBindingDto],
    args: &Value,
    trust_ceiling: Option<TrustCeiling>,
) -> Result<BotToolOutcome, AppError> {
    let base_policy = evaluate_write_policy(allowed_plugins, CORE_PLUGIN_TABLES);
    let (policy, _) = apply_trust_ceiling_to_write_policy(base_policy, trust_ceiling);
    if policy == WritePolicyDecision::Denied {
        return Err(AppError::Forbidden(
            "bot does not have write permission for core.tables (or capped by trust ceiling)"
                .into(),
        ));
    }
    require_tables_bot_access(core, principal, space_id, SpaceRole::Editor).await?;

    let (table_id, data, body_markdown) = parse_create_record_args(args, TOOL_TABLES_CREATE_ROW)?;
    let summary = services
        .tables
        .get_table_summary(principal, table_id)
        .await?;
    if summary.space_id != space_id {
        return Err(AppError::Forbidden(format!(
            "table '{table_id}' does not belong to current space"
        )));
    }

    if policy == WritePolicyDecision::RequireHitl {
        return submit_bot_table_approval(
            core,
            principal,
            space_id,
            "bot.tables_create_row",
            format!(
                "Bot @{} 请求向多维表「{}」新增记录",
                bot.slug,
                truncate_chars(&summary.name, 32)
            ),
            format!(
                "Bot @{} ({}) 申请在多维表「{}」新增 1 条记录，等待人工确认后执行。",
                bot.slug, bot.name, summary.name
            ),
            format!(
                "创建多维表「{}」记录已提交人工审批",
                truncate_chars(&summary.name, 32)
            ),
            ApprovalRiskLevel::Medium,
            json!({
                "bot_id": bot.id, "bot_slug": bot.slug, "thread_id": thread_id,
                "table_id": table_id, "table_name": summary.name,
                "data": data, "body_markdown": body_markdown,
            }),
            trust_ceiling,
        )
        .await;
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
    core.events.publish(SystemEvent::TableUpdated {
        org_id: principal.org_id,
        space_id,
        table_id,
        action: "record_created".to_string(),
        record_id: Some(record.id),
        field_id: None,
    });
    Ok(BotToolOutcome {
        status: "succeeded",
        summary: format!(
            "已向多维表「{}」新增 1 条记录",
            truncate_chars(&summary.name, 32)
        ),
        approval_id: None,
        result_json: json!({
            "status": "succeeded", "table_id": table_id, "table_name": summary.name,
            "record_id": record.id, "record": record,
        }),
    })
}

#[allow(clippy::too_many_arguments)]
// reason: requires core services, tool services, principal, space/thread/bot context, bindings, and args
pub(crate) async fn exec_tables_update_row(
    core: &CoreServices,
    services: &BotToolServices,
    principal: &Principal,
    space_id: SpaceId,
    thread_id: Uuid,
    bot: &BotSummary,
    allowed_plugins: &[BotPluginBindingDto],
    args: &Value,
    trust_ceiling: Option<TrustCeiling>,
) -> Result<BotToolOutcome, AppError> {
    let base_policy = evaluate_write_policy(allowed_plugins, CORE_PLUGIN_TABLES);
    let (policy, _) = apply_trust_ceiling_to_write_policy(base_policy, trust_ceiling);
    if policy == WritePolicyDecision::Denied {
        return Err(AppError::Forbidden(
            "bot does not have write permission for core.tables (or capped by trust ceiling)"
                .into(),
        ));
    }
    require_tables_bot_access(core, principal, space_id, SpaceRole::Editor).await?;

    let (table_id, record_id, data, body_markdown) =
        parse_update_record_args(args, TOOL_TABLES_UPDATE_ROW)?;
    let summary = services
        .tables
        .get_table_summary(principal, table_id)
        .await?;
    if summary.space_id != space_id {
        return Err(AppError::Forbidden(format!(
            "table '{table_id}' does not belong to current space"
        )));
    }

    if policy == WritePolicyDecision::RequireHitl {
        return submit_bot_table_approval(
            core,
            principal,
            space_id,
            "bot.tables_update_row",
            format!(
                "Bot @{} 请求更新多维表「{}」记录",
                bot.slug,
                truncate_chars(&summary.name, 32)
            ),
            format!(
                "Bot @{} ({}) 申请更新多维表「{}」记录 {}，等待人工确认后执行。",
                bot.slug, bot.name, summary.name, record_id
            ),
            format!(
                "更新多维表「{}」记录已提交人工审批",
                truncate_chars(&summary.name, 32)
            ),
            ApprovalRiskLevel::Medium,
            json!({
                "bot_id": bot.id, "bot_slug": bot.slug, "thread_id": thread_id,
                "table_id": table_id, "table_name": summary.name, "record_id": record_id,
                "data": data, "body_markdown": body_markdown,
            }),
            trust_ceiling,
        )
        .await;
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
    core.events.publish(SystemEvent::TableUpdated {
        org_id: principal.org_id,
        space_id,
        table_id,
        action: "record_updated".to_string(),
        record_id: Some(record.id),
        field_id: None,
    });
    Ok(BotToolOutcome {
        status: "succeeded",
        summary: format!("已更新多维表「{}」记录", truncate_chars(&summary.name, 32)),
        approval_id: None,
        result_json: json!({
            "status": "succeeded", "table_id": table_id, "table_name": summary.name,
            "record_id": record.id, "record": record,
        }),
    })
}

#[allow(clippy::too_many_arguments)]
// reason: requires core services, tool services, principal, space/thread/bot context, bindings, and args
pub(crate) async fn exec_tables_delete_row(
    core: &CoreServices,
    services: &BotToolServices,
    principal: &Principal,
    space_id: SpaceId,
    thread_id: Uuid,
    bot: &BotSummary,
    allowed_plugins: &[BotPluginBindingDto],
    args: &Value,
    trust_ceiling: Option<TrustCeiling>,
) -> Result<BotToolOutcome, AppError> {
    let base_policy = evaluate_write_policy(allowed_plugins, CORE_PLUGIN_TABLES);
    let (policy, _) = apply_trust_ceiling_to_write_policy(base_policy, trust_ceiling);
    if policy == WritePolicyDecision::Denied {
        return Err(AppError::Forbidden(
            "bot does not have write permission for core.tables (or capped by trust ceiling)"
                .into(),
        ));
    }
    require_tables_bot_access(core, principal, space_id, SpaceRole::Editor).await?;

    let table_id = parse_table_id_arg(args, TOOL_TABLES_DELETE_ROW)?;
    let record_id = parse_record_id_arg(args, TOOL_TABLES_DELETE_ROW)?;
    let summary = services
        .tables
        .get_table_summary(principal, table_id)
        .await?;
    if summary.space_id != space_id {
        return Err(AppError::Forbidden(format!(
            "table '{table_id}' does not belong to current space"
        )));
    }

    if policy == WritePolicyDecision::RequireHitl {
        return submit_bot_table_approval(
            core,
            principal,
            space_id,
            "bot.tables_delete_row",
            format!(
                "Bot @{} 请求删除多维表「{}」记录",
                bot.slug,
                truncate_chars(&summary.name, 32)
            ),
            format!(
                "Bot @{} ({}) 申请删除多维表「{}」记录 {}，等待人工确认后执行。",
                bot.slug, bot.name, summary.name, record_id
            ),
            format!(
                "删除多维表「{}」记录已提交人工审批",
                truncate_chars(&summary.name, 32)
            ),
            ApprovalRiskLevel::High,
            json!({
                "bot_id": bot.id, "bot_slug": bot.slug, "thread_id": thread_id,
                "table_id": table_id, "table_name": summary.name, "record_id": record_id,
            }),
            trust_ceiling,
        )
        .await;
    }

    services
        .tables
        .delete_record(principal, table_id, record_id)
        .await?;
    core.events.publish(SystemEvent::TableUpdated {
        org_id: principal.org_id,
        space_id,
        table_id,
        action: "record_deleted".to_string(),
        record_id: Some(record_id),
        field_id: None,
    });
    Ok(BotToolOutcome {
        status: "succeeded",
        summary: format!(
            "已删除多维表「{}」中的记录",
            truncate_chars(&summary.name, 32)
        ),
        approval_id: None,
        result_json: json!({
            "status": "succeeded", "table_id": table_id, "table_name": summary.name,
            "record_id": record_id, "deleted": true,
        }),
    })
}

#[allow(clippy::too_many_arguments)]
// reason: requires core services, tool services, principal, space/thread/bot context, bindings, and args
pub(crate) async fn exec_tables_create_table(
    core: &CoreServices,
    services: &BotToolServices,
    principal: &Principal,
    space_id: SpaceId,
    thread_id: Uuid,
    bot: &BotSummary,
    allowed_plugins: &[BotPluginBindingDto],
    args: &Value,
    trust_ceiling: Option<TrustCeiling>,
) -> Result<BotToolOutcome, AppError> {
    let base_policy = evaluate_write_policy(allowed_plugins, CORE_PLUGIN_TABLES);
    let (policy, _) = apply_trust_ceiling_to_write_policy(base_policy, trust_ceiling);
    if policy == WritePolicyDecision::Denied {
        return Err(AppError::Forbidden(
            "bot does not have write permission for core.tables (or capped by trust ceiling)"
                .into(),
        ));
    }
    require_tables_bot_access(core, principal, space_id, SpaceRole::Editor).await?;

    let create_req = parse_create_table_args(space_id, args, TOOL_TABLES_CREATE_TABLE)?;
    if policy == WritePolicyDecision::RequireHitl {
        return submit_bot_table_approval(
            core,
            principal,
            space_id,
            "bot.tables_create_table",
            format!(
                "Bot @{} 请求新建多维表「{}」",
                bot.slug,
                truncate_chars(&create_req.name, 32)
            ),
            format!(
                "Bot @{} ({}) 申请在当前空间新建多维表「{}」，等待人工确认后执行。",
                bot.slug, bot.name, create_req.name
            ),
            format!(
                "新建多维表「{}」已提交人工审批",
                truncate_chars(&create_req.name, 32)
            ),
            ApprovalRiskLevel::Medium,
            json!({
                "bot_id": bot.id, "bot_slug": bot.slug, "thread_id": thread_id,
                "name": create_req.name, "description": create_req.description,
                "icon": create_req.icon, "fields": create_req.fields,
            }),
            trust_ceiling,
        )
        .await;
    }

    let detail = services.tables.create_table(principal, create_req).await?;
    core.events.publish(SystemEvent::TableUpdated {
        org_id: principal.org_id,
        space_id,
        table_id: detail.table.id,
        action: "table_created".to_string(),
        record_id: None,
        field_id: None,
    });
    Ok(BotToolOutcome {
        status: "succeeded",
        summary: format!(
            "已新建多维表「{}」（{} 个字段）",
            truncate_chars(&detail.table.name, 32),
            detail.fields.len()
        ),
        approval_id: None,
        result_json: json!({
            "status": "succeeded", "table_id": detail.table.id,
            "table": detail.table, "fields": detail.fields,
        }),
    })
}

#[allow(clippy::too_many_arguments)]
// reason: shared HITL approval creator for bot table write operations
async fn submit_bot_table_approval(
    core: &CoreServices,
    principal: &Principal,
    space_id: SpaceId,
    action_kind: &str,
    title: String,
    summary: String,
    outcome_summary: String,
    risk_level: ApprovalRiskLevel,
    mut payload: Value,
    trust_ceiling: Option<TrustCeiling>,
) -> Result<BotToolOutcome, AppError> {
    stamp_trust_ceiling_on_approval_payload(&mut payload, trust_ceiling);
    let allow_always_stripped = trust_ceiling.is_some_and(TrustCeiling::strips_allow_always);
    let approval = core
        .approvals
        .create_approval(
            principal,
            CreateApprovalRequest {
                space_id,
                conversation_id: None,
                action_kind: action_kind.to_string(),
                title,
                summary,
                payload_json: Some(payload),
                risk_level: Some(risk_level),
                expires_at: None,
            },
        )
        .await?;
    let approval_uuid = approval.id.as_uuid();
    Ok(BotToolOutcome {
        status: "pending_approval",
        summary: outcome_summary,
        approval_id: Some(approval_uuid),
        result_json: json!({
            "status": "pending_approval",
            "approval_id": approval_uuid,
            "allow_always_stripped": allow_always_stripped,
            "message": "已提交人工审批，等待用户确认后执行",
        }),
    })
}
