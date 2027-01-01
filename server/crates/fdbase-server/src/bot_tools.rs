//! Bot-scoped ReAct tool assembly, RBAC permission gating, L1 HITL approval interception,
//! and Chinese sentence-level summaries for `core.bots`.
//!
//! All cross-module calls (`core.workspace`, `core.tables`, `core.approvals`) live
//! exclusively here in `fdbase-server` (L1) so `fdbase-mod-bots` maintains strict `no-cross-mod-dep`.

use std::str::FromStr;
use std::sync::Arc;

use fdbase_core::CoreServices;
use fdbase_mod_kb::KbService;
use fdbase_mod_tables::TablesService;
use fdbase_proto::dto::approvals::TrustCeiling;
use fdbase_proto::dto::bots::{BotPluginBindingDto, BotSummary};
use fdbase_proto::dto::plugins::{CORE_PLUGIN_TABLES, CORE_PLUGIN_WORKSPACE};
use fdbase_proto::{
    AppError, DocumentId, Principal, SpaceId, ToolDescriptor, ToolExecutionOutput, ToolRiskLevel,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::bot_tools_tables::{
    exec_tables_aggregate, exec_tables_create_row, exec_tables_create_table,
    exec_tables_delete_row, exec_tables_get_schema, exec_tables_list, exec_tables_query_rows,
    exec_tables_update_row,
};
pub use crate::tools::node_dispatch::TOOL_NODE_RUN_TASK;
use crate::tools::tables::{aggregate_tool_parameters_schema, query_tool_parameters_schema};

/// Maximum Markdown characters returned from `kb_read_document` to keep LLM context bounded.
pub const MAX_KB_READ_CHARS: usize = 8_000;
const DEFAULT_KB_SEARCH_LIMIT: i64 = 10;
const MAX_KB_SEARCH_LIMIT: i64 = 50;
const MAX_TABLES_QUERY_LIMIT: i64 = 100;

/// Canonical tool names exposed to bots according to their plugin RBAC bindings.
pub const TOOL_KB_SEARCH_DOCUMENTS: &str = "kb_search_documents";
pub const TOOL_KB_READ_DOCUMENT: &str = "kb_read_document";
pub const TOOL_TABLES_LIST: &str = "tables_list";
pub const TOOL_TABLES_GET_SCHEMA: &str = "tables_get_schema";
pub const TOOL_TABLES_QUERY_ROWS: &str = "tables_query_rows";
pub const TOOL_TABLES_AGGREGATE: &str = "tables_aggregate";
pub const TOOL_TABLES_CREATE_ROW: &str = "tables_create_row";
pub const TOOL_TABLES_UPDATE_ROW: &str = "tables_update_row";
pub const TOOL_TABLES_DELETE_ROW: &str = "tables_delete_row";
pub const TOOL_TABLES_CREATE_TABLE: &str = "tables_create_table";

/// Lightweight bundle of L3 module service references injected into `GatewayBotReplyExecutor`.
#[derive(Clone)]
pub struct BotToolServices {
    pub kb: Arc<KbService>,
    pub tables: Arc<TablesService>,
}

impl std::fmt::Debug for BotToolServices {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BotToolServices").finish_non_exhaustive()
    }
}

impl BotToolServices {
    #[must_use]
    pub const fn new(kb: Arc<KbService>, tables: Arc<TablesService>) -> Self {
        Self { kb, tables }
    }
}

/// Structured trace item embedded in the final bot reply's ```tool_trace``` fenced block.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotToolTraceEntry {
    pub tool: String,
    pub summary: String,
    pub status: String,
    pub approval_id: Option<Uuid>,
}

/// Execution outcome of a single bot tool call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotToolOutcome {
    pub status: &'static str,
    pub summary: String,
    pub approval_id: Option<Uuid>,
    pub result_json: Value,
}

/// Policy decision for a write tool under a bot's plugin binding.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WritePolicyDecision {
    Denied,
    RequireHitl,
    DirectWrite,
}

/// Applies an optional cross-trust-domain [`TrustCeiling`] to a bot's [`WritePolicyDecision`].
///
/// Returns `(effective_decision, allow_always_stripped)`:
/// - `Deny | Read` blocks all writes (`Denied`, `allow_always_stripped = true`).
/// - `Ask` caps even `DirectWrite` bindings down to `RequireHitl` and sets `allow_always_stripped = true`.
/// - `Auto | Allow` preserves the bot's configured write policy without stripping `allow_always`.
#[must_use]
pub fn apply_trust_ceiling_to_write_policy(
    policy: WritePolicyDecision,
    ceiling: Option<TrustCeiling>,
) -> (WritePolicyDecision, bool) {
    let Some(c) = ceiling else {
        return (policy, false);
    };
    if !c.allows_write_requests() {
        return (WritePolicyDecision::Denied, true);
    }
    if !c.allows_direct_write() {
        let effective = match policy {
            WritePolicyDecision::Denied => WritePolicyDecision::Denied,
            WritePolicyDecision::RequireHitl | WritePolicyDecision::DirectWrite => {
                WritePolicyDecision::RequireHitl
            }
        };
        return (effective, true);
    }
    (policy, false)
}

/// Stamps cross-trust-domain ceiling metadata onto a HITL approval card's `payload_json`.
///
/// Whenever `ceiling` is `Some(c)` with `c <= TrustCeiling::Ask`, sets
/// `"allow_always_stripped": true`, `"trust_ceiling_held": true`, and `"held_ceiling": c.as_str()`.
pub fn stamp_trust_ceiling_on_approval_payload(payload: &mut Value, ceiling: Option<TrustCeiling>) {
    let Some(c) = ceiling else {
        return;
    };
    let Some(obj) = payload.as_object_mut() else {
        return;
    };
    let stripped = c.strips_allow_always();
    obj.insert("trust_ceiling".to_string(), json!(c.as_str()));
    obj.insert("held_ceiling".to_string(), json!(c.as_str()));
    obj.insert("allow_always_stripped".to_string(), json!(stripped));
    if stripped {
        obj.insert("trust_ceiling_held".to_string(), json!(true));
    }
}

fn capability_verb(raw: &str) -> String {
    let trimmed = raw.trim().to_ascii_lowercase();
    trimmed
        .rsplit(['.', ':'])
        .next()
        .unwrap_or(&trimmed)
        .to_string()
}

fn is_write_capability(raw: &str) -> bool {
    let trimmed = raw.trim().to_ascii_lowercase();
    matches!(
        trimmed.as_str(),
        "workspace_create_page"
            | "workspace_update_page"
            | "table_create_record"
            | "table_update_record"
            | "table_delete_record"
            | "table_create"
            | "tables_create_row"
            | "tables_update_row"
            | "tables_delete_row"
            | "tables_create_table"
            | "calendar_create_event"
            | "meetings_create_action_item"
    ) || matches!(
        capability_verb(&trimmed).as_str(),
        "*" | "write"
            | "create"
            | "insert"
            | "append"
            | "edit"
            | "update"
            | "patch"
            | "delete"
            | "remove"
            | "mutate"
    )
}

fn is_read_capability(raw: &str) -> bool {
    let trimmed = raw.trim().to_ascii_lowercase();
    matches!(
        trimmed.as_str(),
        "workspace_list"
            | "kb_search"
            | "kb_read"
            | "kb_search_documents"
            | "kb_read_document"
            | "table_list"
            | "table_get_schema"
            | "table_query"
            | "table_aggregate"
            | "tables_list"
            | "tables_get_schema"
            | "tables_query_rows"
            | "tables_aggregate"
            | "calendar_list_events"
            | "meetings_search"
    ) || matches!(
        capability_verb(&trimmed).as_str(),
        "*" | "read" | "search" | "list" | "query" | "get" | "view" | "aggregate" | "schema"
    ) || is_write_capability(&trimmed)
}

/// Returns whether a plugin binding grants read-level access (`enabled` + short, dotted, or registered tool cap).
#[must_use]
pub fn binding_allows_read(binding: &BotPluginBindingDto) -> bool {
    if !binding.enabled {
        return false;
    }
    binding
        .allowed_capabilities
        .iter()
        .any(|cap| is_read_capability(cap))
}

/// Returns whether a plugin binding grants write-level access (`enabled` + short, dotted, or registered write tool cap).
#[must_use]
pub fn binding_allows_write(binding: &BotPluginBindingDto) -> bool {
    if !binding.enabled {
        return false;
    }
    binding
        .allowed_capabilities
        .iter()
        .any(|cap| is_write_capability(cap))
}

/// Resolves the write policy for `plugin_id` from a bot's allowed plugin bindings.
#[must_use]
pub fn evaluate_write_policy(
    allowed_plugins: &[BotPluginBindingDto],
    plugin_id: &str,
) -> WritePolicyDecision {
    let Some(binding) = allowed_plugins
        .iter()
        .find(|b| b.plugin_id == plugin_id && binding_allows_write(b))
    else {
        return WritePolicyDecision::Denied;
    };
    if binding.hitl_required {
        WritePolicyDecision::RequireHitl
    } else {
        WritePolicyDecision::DirectWrite
    }
}

pub(crate) fn has_plugin_read(allowed_plugins: &[BotPluginBindingDto], plugin_id: &str) -> bool {
    allowed_plugins
        .iter()
        .any(|b| b.plugin_id == plugin_id && binding_allows_read(b))
}

/// Dynamically assembles the OpenAI/Anthropic-compatible tool descriptors permitted by the bot's
/// `allowed_plugins` RBAC matrix (never includes Memory tools).
#[must_use]
pub fn build_bot_tool_descriptors(allowed_plugins: &[BotPluginBindingDto]) -> Vec<ToolDescriptor> {
    let mut tools = Vec::new();

    if has_plugin_read(allowed_plugins, CORE_PLUGIN_WORKSPACE) {
        tools.push(ToolDescriptor {
            name: TOOL_KB_SEARCH_DOCUMENTS.to_string(),
            module_id: "kb".to_string(),
            description: "检索当前空间知识库文档，返回匹配的文档 ID、标题与摘要片段。".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "required": ["query"],
                "properties": {
                    "query": { "type": "string", "description": "搜索关键词" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50, "description": "返回文档数量上限（默认 10）" }
                }
            }),
        });
        tools.push(ToolDescriptor {
            name: TOOL_KB_READ_DOCUMENT.to_string(),
            module_id: "kb".to_string(),
            description: "读取当前空间内指定知识库文档的 Markdown 正文（超长自动截断）。"
                .to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "required": ["document_id"],
                "properties": {
                    "document_id": { "type": "string", "format": "uuid", "description": "知识库文档 UUID" }
                }
            }),
        });
    }

    if has_plugin_read(allowed_plugins, CORE_PLUGIN_TABLES) {
        tools.push(ToolDescriptor {
            name: TOOL_TABLES_LIST.to_string(),
            module_id: "tables".to_string(),
            description: "列出当前空间内的所有多维表及其字段数与记录数。".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {}
            }),
        });
        tools.push(ToolDescriptor {
            name: TOOL_TABLES_GET_SCHEMA.to_string(),
            module_id: "tables".to_string(),
            description: "获取指定多维表的完整字段定义、枚举选项、计算列与已保存视图配置。"
                .to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "required": ["table_id"],
                "properties": {
                    "table_id": { "type": "string", "format": "uuid", "description": "多维表 UUID" }
                }
            }),
        });
        tools.push(ToolDescriptor {
            name: TOOL_TABLES_QUERY_ROWS.to_string(),
            module_id: "tables".to_string(),
            description:
                "查询当前空间指定多维表记录，支持 view_id、filter_group、sorts、fields 投影与分页（自动预算截断）。"
                    .to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: query_tool_parameters_schema(MAX_TABLES_QUERY_LIMIT),
        });
        tools.push(ToolDescriptor {
            name: TOOL_TABLES_AGGREGATE.to_string(),
            module_id: "tables".to_string(),
            description:
                "对当前空间指定多维表执行 PostgreSQL 分组聚合统计（count/sum/avg/min/max）。"
                    .to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: aggregate_tool_parameters_schema(),
        });
    }

    if evaluate_write_policy(allowed_plugins, CORE_PLUGIN_TABLES) != WritePolicyDecision::Denied {
        tools.push(ToolDescriptor {
            name: TOOL_TABLES_CREATE_ROW.to_string(),
            module_id: "tables".to_string(),
            description:
                "向当前空间指定多维表新增一行记录（支持可选 body_markdown；启用 HITL 时提交人工审批）。"
                    .to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["table_id", "data"],
                "properties": {
                    "table_id": { "type": "string", "format": "uuid", "description": "目标多维表 UUID" },
                    "data": { "type": "object", "description": "新记录的字段键值对 JSON 对象" },
                    "body_markdown": { "type": "string", "description": "可选行级详情 Markdown 正文" }
                }
            }),
        });
        tools.push(ToolDescriptor {
            name: TOOL_TABLES_UPDATE_ROW.to_string(),
            module_id: "tables".to_string(),
            description:
                "局部更新多维表已有记录的字段值或 body_markdown（启用 HITL 时提交人工审批）。"
                    .to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["table_id", "record_id"],
                "properties": {
                    "table_id": { "type": "string", "format": "uuid" },
                    "record_id": { "type": "string", "format": "uuid" },
                    "data": { "type": "object", "description": "待更新字段键值对" },
                    "body_markdown": { "type": "string", "description": "可选替换的 Markdown 正文" }
                }
            }),
        });
        tools.push(ToolDescriptor {
            name: TOOL_TABLES_DELETE_ROW.to_string(),
            module_id: "tables".to_string(),
            description: "删除多维表中的指定记录（启用 HITL 时提交人工审批）。".to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["table_id", "record_id"],
                "properties": {
                    "table_id": { "type": "string", "format": "uuid" },
                    "record_id": { "type": "string", "format": "uuid" }
                }
            }),
        });
        tools.push(ToolDescriptor {
            name: TOOL_TABLES_CREATE_TABLE.to_string(),
            module_id: "tables".to_string(),
            description: "在当前空间新建多维表及其初始字段定义（启用 HITL 时提交人工审批）。"
                .to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["name"],
                "properties": {
                    "name": { "type": "string", "description": "多维表名称" },
                    "description": { "type": "string" },
                    "icon": { "type": "string" },
                    "fields": { "type": "array", "description": "可选初始字段数组" }
                }
            }),
        });
    }

    tools
}

use crate::bot_tools_node::exec_node_run_task_hitl;
pub use crate::bot_tools_node::{
    apply_local_harness_defaults, build_bot_tool_descriptors_for_bot,
    build_node_run_task_descriptor_for_bot,
};

/// Generates a Chinese sentence-level progress summary emitted before a tool starts running.
#[must_use]
pub fn running_summary_for_tool(tool_name: &str, args: &Value) -> String {
    match tool_name {
        TOOL_KB_SEARCH_DOCUMENTS => {
            let q = args
                .get("query")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("相关内容");
            format!("正在检索空间知识库「{}」", truncate_chars(q, 40))
        }
        TOOL_KB_READ_DOCUMENT => {
            let doc_id = args
                .get("document_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("指定文档");
            format!("正在读取知识库文档「{}」", truncate_chars(doc_id, 24))
        }
        TOOL_TABLES_LIST => "正在列出当前空间多维表".to_string(),
        TOOL_TABLES_GET_SCHEMA => "正在读取多维表结构定义".to_string(),
        TOOL_TABLES_QUERY_ROWS => "正在查询多维表记录".to_string(),
        TOOL_TABLES_AGGREGATE => "正在聚合统计多维表数据".to_string(),
        TOOL_TABLES_CREATE_ROW => "正在准备向多维表新增记录".to_string(),
        TOOL_TABLES_UPDATE_ROW => "正在准备更新多维表记录".to_string(),
        TOOL_TABLES_DELETE_ROW => "正在准备删除多维表记录".to_string(),
        TOOL_TABLES_CREATE_TABLE => "正在准备新建多维表".to_string(),
        TOOL_NODE_RUN_TASK => {
            let node = args
                .get("node_slug")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("已绑定节点");
            let harness = args
                .get("harness")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("local");
            format!(
                "正在准备向本地算力节点「{}」下发 {} 任务",
                truncate_chars(node, 32),
                truncate_chars(harness, 16)
            )
        }
        other => format!("正在调用工具「{other}」"),
    }
}

/// Executes a single bot tool call with strict RBAC re-verification and L1 HITL interception.
#[allow(clippy::too_many_arguments)]
// reason: carries core services, L3 tool services, bot identity, thread context, RBAC bindings, and tool arguments
pub async fn execute_bot_tool(
    core: &CoreServices,
    services: &BotToolServices,
    principal: &Principal,
    space_id: SpaceId,
    thread_id: Uuid,
    bot: &BotSummary,
    allowed_plugins: &[BotPluginBindingDto],
    tool_name: &str,
    args: &Value,
) -> BotToolOutcome {
    execute_bot_tool_with_ceiling(
        core,
        services,
        principal,
        space_id,
        thread_id,
        bot,
        allowed_plugins,
        tool_name,
        args,
        None,
    )
    .await
}

/// Variant of [`execute_bot_tool`] that enforces a cross-trust-domain [`TrustCeiling`]
/// (capping held turns to `Ask` and setting `allow_always_stripped: true` on approval cards).
#[allow(clippy::too_many_arguments)]
// reason: carries core services, L3 tool services, bot identity, thread context, RBAC bindings, tool arguments, and trust ceiling
pub async fn execute_bot_tool_with_ceiling(
    core: &CoreServices,
    services: &BotToolServices,
    principal: &Principal,
    space_id: SpaceId,
    thread_id: Uuid,
    bot: &BotSummary,
    allowed_plugins: &[BotPluginBindingDto],
    tool_name: &str,
    args: &Value,
    trust_ceiling: Option<TrustCeiling>,
) -> BotToolOutcome {
    if trust_ceiling == Some(TrustCeiling::Deny) {
        return BotToolOutcome {
            status: "failed",
            summary: format!("受跨信任域权限天花板（deny）限制，禁止执行工具 `{tool_name}`"),
            approval_id: None,
            result_json: json!({
                "status": "failed",
                "error": "trust_ceiling_denied",
                "trust_ceiling": "deny",
            }),
        };
    }

    let result = match tool_name {
        TOOL_KB_SEARCH_DOCUMENTS => {
            exec_kb_search(services, principal, space_id, allowed_plugins, args).await
        }
        TOOL_KB_READ_DOCUMENT => {
            exec_kb_read(services, principal, space_id, allowed_plugins, args).await
        }
        TOOL_TABLES_LIST => {
            exec_tables_list(core, services, principal, space_id, allowed_plugins).await
        }
        TOOL_TABLES_GET_SCHEMA => {
            exec_tables_get_schema(core, services, principal, space_id, allowed_plugins, args).await
        }
        TOOL_TABLES_QUERY_ROWS => {
            exec_tables_query_rows(core, services, principal, space_id, allowed_plugins, args).await
        }
        TOOL_TABLES_AGGREGATE => {
            exec_tables_aggregate(core, services, principal, space_id, allowed_plugins, args).await
        }
        TOOL_TABLES_CREATE_ROW => {
            exec_tables_create_row(
                core,
                services,
                principal,
                space_id,
                thread_id,
                bot,
                allowed_plugins,
                args,
                trust_ceiling,
            )
            .await
        }
        TOOL_TABLES_UPDATE_ROW => {
            exec_tables_update_row(
                core,
                services,
                principal,
                space_id,
                thread_id,
                bot,
                allowed_plugins,
                args,
                trust_ceiling,
            )
            .await
        }
        TOOL_TABLES_DELETE_ROW => {
            exec_tables_delete_row(
                core,
                services,
                principal,
                space_id,
                thread_id,
                bot,
                allowed_plugins,
                args,
                trust_ceiling,
            )
            .await
        }
        TOOL_TABLES_CREATE_TABLE => {
            exec_tables_create_table(
                core,
                services,
                principal,
                space_id,
                thread_id,
                bot,
                allowed_plugins,
                args,
                trust_ceiling,
            )
            .await
        }
        TOOL_NODE_RUN_TASK => {
            exec_node_run_task_hitl(
                core,
                principal,
                space_id,
                thread_id,
                bot,
                args,
                trust_ceiling,
            )
            .await
        }
        other => Err(AppError::BadRequest(format!(
            "unsupported or unauthorized bot tool '{other}'"
        ))),
    };

    match result {
        Ok(outcome) => outcome,
        Err(err) => BotToolOutcome {
            status: "failed",
            summary: format!("执行工具 {tool_name} 失败：{err}"),
            approval_id: None,
            result_json: json!({
                "status": "failed",
                "error": err.to_string(),
            }),
        },
    }
}

async fn exec_kb_search(
    services: &BotToolServices,
    principal: &Principal,
    space_id: SpaceId,
    allowed_plugins: &[BotPluginBindingDto],
    args: &Value,
) -> Result<BotToolOutcome, AppError> {
    if !has_plugin_read(allowed_plugins, CORE_PLUGIN_WORKSPACE) {
        return Err(AppError::Forbidden(
            "bot does not have read permission for core.workspace".into(),
        ));
    }
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::BadRequest("kb_search_documents requires 'query'".into()))?;
    let limit = args
        .get("limit")
        .and_then(Value::as_i64)
        .unwrap_or(DEFAULT_KB_SEARCH_LIMIT)
        .clamp(1, MAX_KB_SEARCH_LIMIT);

    let hits = services
        .kb
        .search(principal, Some(space_id), query, limit)
        .await?;
    let items: Vec<Value> = hits
        .iter()
        .map(|h| {
            json!({
                "document_id": h.document.id,
                "title": h.document.title,
                "snippet": h.snippet,
                "rank": h.rank,
            })
        })
        .collect();
    let count = items.len();

    Ok(BotToolOutcome {
        status: "succeeded",
        summary: format!(
            "检索空间知识库「{}」，命中 {} 篇文档",
            truncate_chars(query, 32),
            count
        ),
        approval_id: None,
        result_json: json!({
            "query": query,
            "count": count,
            "documents": items,
        }),
    })
}

async fn exec_kb_read(
    services: &BotToolServices,
    principal: &Principal,
    space_id: SpaceId,
    allowed_plugins: &[BotPluginBindingDto],
    args: &Value,
) -> Result<BotToolOutcome, AppError> {
    if !has_plugin_read(allowed_plugins, CORE_PLUGIN_WORKSPACE) {
        return Err(AppError::Forbidden(
            "bot does not have read permission for core.workspace".into(),
        ));
    }
    let doc_id_raw = args
        .get("document_id")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::BadRequest("kb_read_document requires 'document_id'".into()))?;
    let doc_id = DocumentId::from_str(doc_id_raw)
        .map_err(|err| AppError::BadRequest(format!("invalid document_id: {err}")))?;

    let doc = services.kb.get_document(principal, doc_id).await?;
    if doc.space_id != space_id {
        return Err(AppError::Forbidden(format!(
            "document '{doc_id}' does not belong to current space"
        )));
    }

    let (content_md, truncated) = truncate_markdown(&doc.content_md, MAX_KB_READ_CHARS);
    Ok(BotToolOutcome {
        status: "succeeded",
        summary: format!("已读取文档「{}」", truncate_chars(&doc.title, 40)),
        approval_id: None,
        result_json: json!({
            "document_id": doc.id,
            "title": doc.title,
            "truncated": truncated,
            "content_md": content_md,
        }),
    })
}

/// Truncates a Markdown body to `max_chars` characters, appending a Chinese truncation marker.
#[must_use]
pub fn truncate_markdown(content: &str, max_chars: usize) -> (String, bool) {
    if content.chars().count() <= max_chars {
        return (content.to_string(), false);
    }
    let prefix: String = content.chars().take(max_chars).collect();
    (format!("{prefix}\n\n...(正文过长已截断)"), true)
}

pub(crate) fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let prefix: String = text.chars().take(max_chars).collect();
    format!("{prefix}…")
}

/// Formats the structured result message appended to a bot thread after an approved
/// `tool.node_run_task` completes (including bounded stdout and fenced `diff_patch` JSON).
#[must_use]
pub fn format_bot_node_task_approval_result(
    node_slug: &str,
    harness: &str,
    output: &ToolExecutionOutput,
) -> String {
    const MAX_STDOUT_CHARS: usize = 2_000;
    const MAX_THREAD_MSG_CHARS: usize = 30_000;

    let icon = if output.ok { "✅" } else { "⚠️" };
    let status_label = if output.ok {
        "任务执行完成"
    } else {
        "任务执行失败"
    };
    let summary_detail = output
        .result_json
        .get("summary")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&output.summary);

    let mut sections = vec![
        format!("{icon} 本机节点「{node_slug}」（{harness}）{status_label}"),
        format!("摘要：{}", truncate_chars(summary_detail, 600)),
    ];

    if let Some(stdout) = output
        .result_json
        .get("stdout")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let bounded = truncate_chars(stdout, MAX_STDOUT_CHARS);
        sections.push(format!("```text\n{bounded}\n```"));
    }

    if let Some(patches) = output
        .result_json
        .get("diff_patches")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
    {
        let payload = json!({
            "node_slug": node_slug,
            "harness": harness,
            "summary": summary_detail,
            "diff_patches": patches,
        });
        if let Ok(serialized) = serde_json::to_string(&payload) {
            let candidate = format!("```diff_patch\n{serialized}\n```");
            let current_len: usize = sections.iter().map(|s| s.chars().count() + 2).sum();
            if current_len + candidate.chars().count() <= MAX_THREAD_MSG_CHARS {
                sections.push(candidate);
            } else {
                sections.push(format!(
                    "（已生成 {} 个文件变更补丁，因消息长度限制已省略完整 diff）",
                    patches.len()
                ));
            }
        }
    }

    let joined = sections.join("\n\n");
    truncate_chars(&joined, MAX_THREAD_MSG_CHARS)
}

/// Formats a concise thread result message for non-node bot `tool.*` approvals.
#[must_use]
pub fn format_bot_tool_approval_result(tool_name: &str, output: &ToolExecutionOutput) -> String {
    let icon = if output.ok { "✅" } else { "⚠️" };
    let status = if output.ok {
        "已执行"
    } else {
        "执行失败"
    };
    format!(
        "{icon} 审批已通过，工具 `{tool_name}` {status}：{}",
        truncate_chars(&output.summary, 1_000)
    )
}

/// Formats a concise thread rejection notice when a user rejects any bot approval.
#[must_use]
pub fn format_bot_approval_rejection_notice(title: &str, note: Option<&str>) -> String {
    let clean_title = truncate_chars(title.trim(), 200);
    match note.map(str::trim).filter(|s| !s.is_empty()) {
        Some(reason) => format!(
            "❌ 审批已拒绝：{clean_title}（备注：{}）",
            truncate_chars(reason, 300)
        ),
        None => format!("❌ 审批已拒绝：{clean_title}"),
    }
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::OrgId;
    use fdbase_proto::dto::bots::LocalHarnessBinding;

    use super::*;

    fn binding(
        plugin_id: &str,
        caps: &[&str],
        hitl_required: bool,
        enabled: bool,
    ) -> BotPluginBindingDto {
        let now = Utc::now();
        BotPluginBindingDto {
            id: Uuid::new_v4(),
            org_id: OrgId::new(),
            bot_id: Uuid::new_v4(),
            plugin_id: plugin_id.to_string(),
            plugin_driver: "core".to_string(),
            allowed_capabilities: caps.iter().map(|s| (*s).to_string()).collect(),
            required_role: "member".to_string(),
            hitl_required,
            enabled,
            created_at: now,
            updated_at: now,
        }
    }

    #[test]
    fn rbac_tool_assembly_filters_read_write_and_disabled_bindings() {
        // Empty bindings -> no tools exposed.
        assert!(build_bot_tool_descriptors(&[]).is_empty());

        // Read-only core.tables must NOT expose tables_create_row; disabled core.workspace excluded.
        let read_only = vec![
            binding(CORE_PLUGIN_WORKSPACE, &["read"], false, false),
            binding(CORE_PLUGIN_TABLES, &["read"], true, true),
        ];
        let names: Vec<String> = build_bot_tool_descriptors(&read_only)
            .into_iter()
            .map(|t| t.name)
            .collect();
        assert_eq!(
            names,
            vec![
                TOOL_TABLES_LIST,
                TOOL_TABLES_GET_SCHEMA,
                TOOL_TABLES_QUERY_ROWS,
                TOOL_TABLES_AGGREGATE,
            ]
        );
        assert!(!names.contains(&TOOL_TABLES_CREATE_ROW.to_string()));
        assert!(!names.contains(&TOOL_KB_SEARCH_DOCUMENTS.to_string()));

        // Full read+write bindings expose all 10 tools (and never any memory tool).
        let full = vec![
            binding(CORE_PLUGIN_WORKSPACE, &["read"], false, true),
            binding(CORE_PLUGIN_TABLES, &["read", "write"], true, true),
        ];
        let full_names: Vec<String> = build_bot_tool_descriptors(&full)
            .into_iter()
            .map(|t| t.name)
            .collect();
        assert_eq!(
            full_names,
            vec![
                TOOL_KB_SEARCH_DOCUMENTS,
                TOOL_KB_READ_DOCUMENT,
                TOOL_TABLES_LIST,
                TOOL_TABLES_GET_SCHEMA,
                TOOL_TABLES_QUERY_ROWS,
                TOOL_TABLES_AGGREGATE,
                TOOL_TABLES_CREATE_ROW,
                TOOL_TABLES_UPDATE_ROW,
                TOOL_TABLES_DELETE_ROW,
                TOOL_TABLES_CREATE_TABLE,
            ]
        );
        assert!(full_names.iter().all(|n| !n.contains("memory")));
    }

    #[test]
    fn dotted_capabilities_from_setup_templates_match_read_and_write_policies() {
        let ro_dotted = vec![
            binding(
                CORE_PLUGIN_WORKSPACE,
                &["kb.documents.list", "kb.documents.search"],
                false,
                true,
            ),
            binding(
                CORE_PLUGIN_TABLES,
                &[
                    "tables.records.list",
                    "tables.records.query",
                    "tables.schema.read",
                ],
                false,
                true,
            ),
            binding("core.calendar", &["calendar.events.list"], false, true),
        ];
        assert!(binding_allows_read(&ro_dotted[0]));
        assert!(!binding_allows_write(&ro_dotted[0]));
        assert!(binding_allows_read(&ro_dotted[1]));
        assert!(!binding_allows_write(&ro_dotted[1]));
        assert!(binding_allows_read(&ro_dotted[2]));
        assert!(!binding_allows_write(&ro_dotted[2]));
        assert_eq!(
            evaluate_write_policy(&ro_dotted, CORE_PLUGIN_TABLES),
            WritePolicyDecision::Denied
        );

        let rw_dotted = vec![binding(
            CORE_PLUGIN_TABLES,
            &["tables.records.list", "tables.records.update"],
            true,
            true,
        )];
        assert!(binding_allows_read(&rw_dotted[0]));
        assert!(binding_allows_write(&rw_dotted[0]));
        assert_eq!(
            evaluate_write_policy(&rw_dotted, CORE_PLUGIN_TABLES),
            WritePolicyDecision::RequireHitl
        );

        let del_dotted = binding(CORE_PLUGIN_TABLES, &["tables.records.delete"], false, true);
        assert!(binding_allows_write(&del_dotted));
        let create_dotted = binding(CORE_PLUGIN_TABLES, &["tables.records.create"], false, true);
        assert!(binding_allows_write(&create_dotted));
        let invalid_dotted = binding(CORE_PLUGIN_TABLES, &["tables.records.noop"], false, true);
        assert!(!binding_allows_read(&invalid_dotted));
        assert!(!binding_allows_write(&invalid_dotted));
    }

    #[test]
    fn write_policy_enforces_hitl_vs_direct_write_vs_denied() {
        let read_only = vec![binding(CORE_PLUGIN_TABLES, &["read"], false, true)];
        assert_eq!(
            evaluate_write_policy(&read_only, CORE_PLUGIN_TABLES),
            WritePolicyDecision::Denied
        );

        let hitl_write = vec![binding(CORE_PLUGIN_TABLES, &["read", "write"], true, true)];
        assert_eq!(
            evaluate_write_policy(&hitl_write, CORE_PLUGIN_TABLES),
            WritePolicyDecision::RequireHitl
        );

        let auto_write = vec![binding(CORE_PLUGIN_TABLES, &["write"], false, true)];
        assert_eq!(
            evaluate_write_policy(&auto_write, CORE_PLUGIN_TABLES),
            WritePolicyDecision::DirectWrite
        );

        let disabled_write = vec![binding(CORE_PLUGIN_TABLES, &["*"], false, false)];
        assert_eq!(
            evaluate_write_policy(&disabled_write, CORE_PLUGIN_TABLES),
            WritePolicyDecision::Denied
        );
    }

    #[test]
    fn running_summaries_and_markdown_truncation_are_chinese_and_bounded() {
        assert_eq!(
            running_summary_for_tool(TOOL_KB_SEARCH_DOCUMENTS, &json!({ "query": "季度复盘" })),
            "正在检索空间知识库「季度复盘」"
        );
        assert_eq!(
            running_summary_for_tool(TOOL_TABLES_LIST, &json!({})),
            "正在列出当前空间多维表"
        );
        assert_eq!(
            running_summary_for_tool(TOOL_TABLES_CREATE_ROW, &json!({})),
            "正在准备向多维表新增记录"
        );

        let (short, trunc_short) = truncate_markdown("短文", 10);
        assert_eq!(short, "短文");
        assert!(!trunc_short);

        let (long, trunc_long) = truncate_markdown("一二三四五六七八九十", 5);
        assert!(trunc_long);
        assert!(long.starts_with("一二三四五"));
        assert!(long.contains("已截断"));
    }

    #[test]
    fn local_harness_binding_exposes_node_run_task_with_write_approval_and_defaults() {
        use fdbase_proto::dto::bots::LocalHarnessKind;

        let binding = LocalHarnessBinding {
            harness: LocalHarnessKind::Claude,
            compute_node_id: Some("mac-studio".to_string()),
            workspace_dir: Some("repo/app".to_string()),
            fallback_to_cloud: true,
            worktree_mode: Some("side_by_side".to_string()),
            max_concurrent_tasks: Some(4),
        };

        // Without binding -> node_run_task not advertised
        let without = build_bot_tool_descriptors_for_bot(&[], None);
        assert!(without.is_empty());

        // With binding -> node_run_task advertised strictly as WriteRequiresApproval
        let with = build_bot_tool_descriptors_for_bot(&[], Some(&binding));
        assert_eq!(with.len(), 1);
        assert_eq!(with[0].name, TOOL_NODE_RUN_TASK);
        assert_eq!(with[0].risk_level, ToolRiskLevel::WriteRequiresApproval);

        // Defaults inject missing node_slug, harness, and working_dir without overriding explicit args
        let enriched = apply_local_harness_defaults(
            &json!({ "task_prompt": "run cargo test" }),
            Some(&binding),
        );
        assert_eq!(enriched["node_slug"], "mac-studio");
        assert_eq!(enriched["harness"], "claude");
        assert_eq!(enriched["working_dir"], "repo/app");

        let overridden = apply_local_harness_defaults(
            &json!({
                "node_slug": "linux-box",
                "harness": "codex",
                "working_dir": "custom/dir",
                "task_prompt": "build"
            }),
            Some(&binding),
        );
        assert_eq!(overridden["node_slug"], "linux-box");
        assert_eq!(overridden["harness"], "codex");
        assert_eq!(overridden["working_dir"], "custom/dir");
    }

    #[test]
    fn approval_result_formatters_embed_diff_patch_and_rejection_notice() {
        let output = ToolExecutionOutput {
            tool_name: TOOL_NODE_RUN_TASK.to_string(),
            ok: true,
            summary: "Node 'mac-studio' (claude) completed".to_string(),
            result_json: json!({
                "summary": "Updated handler tests",
                "stdout": "running 3 tests\ntest result: ok",
                "diff_patches": [
                    {
                        "path": "src/lib.rs",
                        "diff": "@@ -1 +1 @@\n-old\n+new",
                        "language": "rust"
                    }
                ]
            }),
        };
        let rendered = format_bot_node_task_approval_result("mac-studio", "claude", &output);
        assert!(rendered.contains("✅ 本机节点「mac-studio」（claude）任务执行完成"));
        assert!(rendered.contains("Updated handler tests"));
        assert!(rendered.contains("```text\nrunning 3 tests"));
        assert!(rendered.contains("```diff_patch\n"));
        assert!(rendered.contains("\"path\":\"src/lib.rs\""));

        let rejected_with_note =
            format_bot_approval_rejection_notice("新增记录", Some("数据字段不完整"));
        assert_eq!(
            rejected_with_note,
            "❌ 审批已拒绝：新增记录（备注：数据字段不完整）"
        );
        let rejected_plain = format_bot_approval_rejection_notice("新增记录", None);
        assert_eq!(rejected_plain, "❌ 审批已拒绝：新增记录");
    }

    #[test]
    fn dotted_capabilities_match_read_and_write_and_grant_calendar_tools_to_briefing_bot() {
        use fdbase_proto::dto::plugins::CORE_PLUGIN_CALENDAR;

        let cal_list = binding(CORE_PLUGIN_CALENDAR, &["calendar.events.list"], false, true);
        assert!(binding_allows_read(&cal_list));
        assert!(!binding_allows_write(&cal_list));

        let tables_list = binding(CORE_PLUGIN_TABLES, &["tables.records.list"], false, true);
        assert!(binding_allows_read(&tables_list));
        assert!(!binding_allows_write(&tables_list));

        let kb_search = binding(
            CORE_PLUGIN_WORKSPACE,
            &["kb.documents.list", "kb.documents.search"],
            false,
            true,
        );
        assert!(binding_allows_read(&kb_search));
        assert!(!binding_allows_write(&kb_search));

        let tables_update = binding(
            CORE_PLUGIN_TABLES,
            &["tables.records.list", "tables.records.update"],
            true,
            true,
        );
        assert!(binding_allows_read(&tables_update));
        assert!(binding_allows_write(&tables_update));
        assert_eq!(
            evaluate_write_policy(&[tables_update], CORE_PLUGIN_TABLES),
            WritePolicyDecision::RequireHitl
        );

        // Built-in "每日工作区简报 Bot" bindings must expose KB + Tables read tools
        let briefing_bindings = vec![cal_list, tables_list, kb_search];
        let tool_names: Vec<String> = build_bot_tool_descriptors(&briefing_bindings)
            .into_iter()
            .map(|t| t.name)
            .collect();
        assert!(tool_names.contains(&TOOL_KB_SEARCH_DOCUMENTS.to_string()));
        assert!(tool_names.contains(&TOOL_TABLES_LIST.to_string()));
        assert!(!tool_names.contains(&TOOL_TABLES_CREATE_ROW.to_string()));
    }
}
