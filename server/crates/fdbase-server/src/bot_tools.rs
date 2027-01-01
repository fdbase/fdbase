//! Bot-scoped ReAct tool assembly, RBAC permission gating, L1 HITL approval interception,
//! and Chinese sentence-level summaries for `core.bots`.
//!
//! All cross-module calls (`core.kb`, `core.tables`, `core.projects`, `core.approvals`) live
//! exclusively here in `fdbase-server` (L1) so `fdbase-mod-bots` maintains strict `no-cross-mod-dep`.

use std::str::FromStr;
use std::sync::Arc;

use fdbase_core::CoreServices;
use fdbase_mod_kb::KbService;
use fdbase_mod_projects::{ListTasksFilter, ProjectsService, TaskSortOrder};
use fdbase_mod_tables::TablesService;
use fdbase_proto::dto::approvals::CreateApprovalRequest;
use fdbase_proto::dto::bots::{BotPluginBindingDto, BotSummary, LocalHarnessBinding};
use fdbase_proto::dto::plugins::{CORE_PLUGIN_KB, CORE_PLUGIN_PROJECTS, CORE_PLUGIN_TABLES};
use fdbase_proto::dto::tables::{CreateRecordRequest, QueryRecordsRequest};
use fdbase_proto::{
    AppError, ApprovalRiskLevel, DocumentId, Principal, ProjectId, SpaceId, SpaceRole, TableId,
    TaskPriority, TaskStatus, ToolDescriptor, ToolRiskLevel,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::compat_state::{MAX_NODE_DISPATCH_TIMEOUT_SECS, validate_compute_node_slug};
pub use crate::tools::node_dispatch::TOOL_NODE_RUN_TASK;

/// Maximum Markdown characters returned from `kb_read_document` to keep LLM context bounded.
pub const MAX_KB_READ_CHARS: usize = 8_000;
const DEFAULT_KB_SEARCH_LIMIT: i64 = 10;
const MAX_KB_SEARCH_LIMIT: i64 = 50;
const DEFAULT_TABLES_QUERY_LIMIT: i64 = 20;
const MAX_TABLES_QUERY_LIMIT: i64 = 100;
const DEFAULT_PROJECTS_LIST_LIMIT: usize = 20;
const MAX_PROJECTS_LIST_LIMIT: usize = 100;

/// Canonical tool names exposed to bots according to their plugin RBAC bindings.
pub const TOOL_KB_SEARCH_DOCUMENTS: &str = "kb_search_documents";
pub const TOOL_KB_READ_DOCUMENT: &str = "kb_read_document";
pub const TOOL_TABLES_LIST: &str = "tables_list";
pub const TOOL_TABLES_QUERY_ROWS: &str = "tables_query_rows";
pub const TOOL_TABLES_CREATE_ROW: &str = "tables_create_row";
pub const TOOL_PROJECTS_LIST_TASKS: &str = "projects_list_tasks";

/// Lightweight bundle of L3 module service references injected into `GatewayBotReplyExecutor`.
#[derive(Clone)]
pub struct BotToolServices {
    pub kb: Arc<KbService>,
    pub tables: Arc<TablesService>,
    pub projects: Arc<ProjectsService>,
}

impl std::fmt::Debug for BotToolServices {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BotToolServices").finish_non_exhaustive()
    }
}

impl BotToolServices {
    #[must_use]
    pub const fn new(
        kb: Arc<KbService>,
        tables: Arc<TablesService>,
        projects: Arc<ProjectsService>,
    ) -> Self {
        Self {
            kb,
            tables,
            projects,
        }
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

/// Returns whether a plugin binding grants read-level access (`enabled` + read/write/wildcard cap).
#[must_use]
pub fn binding_allows_read(binding: &BotPluginBindingDto) -> bool {
    if !binding.enabled {
        return false;
    }
    binding.allowed_capabilities.iter().any(|cap| {
        matches!(
            cap.trim().to_ascii_lowercase().as_str(),
            "*" | "read" | "search" | "list" | "query" | "get" | "write" | "create"
        )
    })
}

/// Returns whether a plugin binding grants write-level access (`enabled` + write/create/wildcard cap).
#[must_use]
pub fn binding_allows_write(binding: &BotPluginBindingDto) -> bool {
    if !binding.enabled {
        return false;
    }
    binding.allowed_capabilities.iter().any(|cap| {
        matches!(
            cap.trim().to_ascii_lowercase().as_str(),
            "*" | "write" | "create" | "insert" | "append" | "edit" | "mutate"
        )
    })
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

fn has_plugin_read(allowed_plugins: &[BotPluginBindingDto], plugin_id: &str) -> bool {
    allowed_plugins
        .iter()
        .any(|b| b.plugin_id == plugin_id && binding_allows_read(b))
}

/// Dynamically assembles the OpenAI/Anthropic-compatible tool descriptors permitted by the bot's
/// `allowed_plugins` RBAC matrix (never includes Memory tools).
#[must_use]
pub fn build_bot_tool_descriptors(allowed_plugins: &[BotPluginBindingDto]) -> Vec<ToolDescriptor> {
    let mut tools = Vec::new();

    if has_plugin_read(allowed_plugins, CORE_PLUGIN_KB) {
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
            name: TOOL_TABLES_QUERY_ROWS.to_string(),
            module_id: "tables".to_string(),
            description: "查询当前空间指定多维表的前 N 条记录，支持关键词筛选。".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "required": ["table_id"],
                "properties": {
                    "table_id": { "type": "string", "format": "uuid", "description": "多维表 UUID" },
                    "q": { "type": "string", "description": "可选全文子串筛选关键词" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "返回记录数上限（默认 20）" }
                }
            }),
        });
    }

    if evaluate_write_policy(allowed_plugins, CORE_PLUGIN_TABLES) != WritePolicyDecision::Denied {
        tools.push(ToolDescriptor {
            name: TOOL_TABLES_CREATE_ROW.to_string(),
            module_id: "tables".to_string(),
            description:
                "向当前空间指定多维表新增一行记录（若启用 HITL 审批则提交人工审批单等待确认）。"
                    .to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["table_id", "data"],
                "properties": {
                    "table_id": { "type": "string", "format": "uuid", "description": "目标多维表 UUID" },
                    "data": { "type": "object", "description": "新记录的字段键值对 JSON 对象" }
                }
            }),
        });
    }

    if has_plugin_read(allowed_plugins, CORE_PLUGIN_PROJECTS) {
        tools.push(ToolDescriptor {
            name: TOOL_PROJECTS_LIST_TASKS.to_string(),
            module_id: "projects".to_string(),
            description: "列出当前空间内的项目任务，可按项目、状态、优先级或关键词筛选。"
                .to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "project_id": { "type": "string", "format": "uuid", "description": "可选项目 UUID" },
                    "status": { "type": "string", "enum": ["backlog", "todo", "in_progress", "in_review", "done", "cancelled"] },
                    "priority": { "type": "string", "enum": ["low", "medium", "high", "urgent"] },
                    "q": { "type": "string", "description": "可选标题/描述搜索关键词" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "返回任务数量上限（默认 20）" }
                }
            }),
        });
    }

    tools
}

/// Builds the `node_run_task` tool descriptor customized with a bot's [`LocalHarnessBinding`]
/// defaults (always `WriteRequiresApproval` so L1 HITL is never bypassed).
#[must_use]
pub fn build_node_run_task_descriptor_for_bot(binding: &LocalHarnessBinding) -> ToolDescriptor {
    let mut description = format!(
        "向已授权在线本地算力节点下发沙箱任务（默认执行引擎：{}），严格经过 Space RBAC 与 L1 HITL 人工审批。",
        binding.harness.as_str()
    );
    if let Some(node_slug) = binding.compute_node_id.as_deref() {
        description.push_str(&format!(" 默认目标节点：'{node_slug}'。"));
    }
    if let Some(workspace_dir) = binding.workspace_dir.as_deref() {
        description.push_str(&format!(" 默认工作目录：'{workspace_dir}'。"));
    }

    let required = if binding.compute_node_id.is_some() {
        json!(["task_prompt"])
    } else {
        json!(["node_slug", "task_prompt"])
    };

    ToolDescriptor {
        name: TOOL_NODE_RUN_TASK.to_string(),
        module_id: "compute_nodes".to_string(),
        description,
        risk_level: ToolRiskLevel::WriteRequiresApproval,
        parameters_schema: json!({
            "type": "object",
            "required": required,
            "properties": {
                "node_slug": {
                    "type": "string",
                    "description": "目标在线算力节点 slug（若 Bot 已绑定默认 compute_node_id 可省略）"
                },
                "task_prompt": {
                    "type": "string",
                    "description": "需要在本地算力节点执行的清晰任务说明"
                },
                "working_dir": {
                    "type": "string",
                    "description": "可选工作目录（须位于节点授权目录内；省略时继承 Bot 绑定的 workspace_dir）"
                },
                "harness": {
                    "type": "string",
                    "enum": ["zeroclaw", "claude", "codex", "pi", "acp"],
                    "description": "可选本地 Harness 引擎（省略时继承 Bot 绑定的 harness）"
                },
                "timeout_secs": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": MAX_NODE_DISPATCH_TIMEOUT_SECS,
                    "description": "可选执行超时秒数（默认 60，最大 300）"
                }
            }
        }),
    }
}

/// Assembles tool descriptors for a bot, including `node_run_task` when a [`LocalHarnessBinding`]
/// is configured on the bot.
#[must_use]
pub fn build_bot_tool_descriptors_for_bot(
    allowed_plugins: &[BotPluginBindingDto],
    local_harness_binding: Option<&LocalHarnessBinding>,
) -> Vec<ToolDescriptor> {
    let mut tools = build_bot_tool_descriptors(allowed_plugins);
    if let Some(binding) = local_harness_binding {
        tools.push(build_node_run_task_descriptor_for_bot(binding));
    }
    tools
}

/// Injects a bot's [`LocalHarnessBinding`] defaults (`node_slug`, `harness`, `working_dir`) into
/// `node_run_task` arguments whenever the caller omitted or left them blank.
#[must_use]
pub fn apply_local_harness_defaults(args: &Value, binding: Option<&LocalHarnessBinding>) -> Value {
    let Some(binding) = binding else {
        return args.clone();
    };
    let Some(obj) = args.as_object() else {
        return args.clone();
    };

    let mut enriched = obj.clone();
    let missing_node_slug = enriched
        .get("node_slug")
        .and_then(Value::as_str)
        .map(str::trim)
        .is_none_or(str::is_empty);
    if missing_node_slug && let Some(node_id) = binding.compute_node_id.as_deref() {
        enriched.insert("node_slug".to_string(), json!(node_id));
    }

    let missing_harness = enriched
        .get("harness")
        .and_then(Value::as_str)
        .map(str::trim)
        .is_none_or(str::is_empty);
    if missing_harness {
        enriched.insert("harness".to_string(), json!(binding.harness.as_str()));
    }

    let missing_working_dir = enriched
        .get("working_dir")
        .and_then(Value::as_str)
        .map(str::trim)
        .is_none_or(str::is_empty);
    if missing_working_dir && let Some(dir) = binding.workspace_dir.as_deref() {
        enriched.insert("working_dir".to_string(), json!(dir));
    }

    Value::Object(enriched)
}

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
        TOOL_TABLES_QUERY_ROWS => "正在查询多维表记录".to_string(),
        TOOL_TABLES_CREATE_ROW => "正在准备向多维表新增记录".to_string(),
        TOOL_PROJECTS_LIST_TASKS => "正在获取当前空间项目任务列表".to_string(),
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
    let result = match tool_name {
        TOOL_KB_SEARCH_DOCUMENTS => {
            exec_kb_search(services, principal, space_id, allowed_plugins, args).await
        }
        TOOL_KB_READ_DOCUMENT => {
            exec_kb_read(services, principal, space_id, allowed_plugins, args).await
        }
        TOOL_TABLES_LIST => exec_tables_list(services, principal, space_id, allowed_plugins).await,
        TOOL_TABLES_QUERY_ROWS => {
            exec_tables_query_rows(services, principal, space_id, allowed_plugins, args).await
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
            )
            .await
        }
        TOOL_PROJECTS_LIST_TASKS => {
            exec_projects_list_tasks(services, principal, space_id, allowed_plugins, args).await
        }
        TOOL_NODE_RUN_TASK => {
            exec_node_run_task_hitl(core, principal, space_id, thread_id, bot, args).await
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
    if !has_plugin_read(allowed_plugins, CORE_PLUGIN_KB) {
        return Err(AppError::Forbidden(
            "bot does not have read permission for core.kb".into(),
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
    if !has_plugin_read(allowed_plugins, CORE_PLUGIN_KB) {
        return Err(AppError::Forbidden(
            "bot does not have read permission for core.kb".into(),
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

async fn exec_tables_list(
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
        result_json: json!({
            "count": count,
            "tables": items,
        }),
    })
}

async fn exec_tables_query_rows(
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
    let table_id_raw = args
        .get("table_id")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::BadRequest("tables_query_rows requires 'table_id'".into()))?;
    let table_id = TableId::from_str(table_id_raw)
        .map_err(|err| AppError::BadRequest(format!("invalid table_id: {err}")))?;

    let summary = services
        .tables
        .get_table_summary(principal, table_id)
        .await?;
    if summary.space_id != space_id {
        return Err(AppError::Forbidden(format!(
            "table '{table_id}' does not belong to current space"
        )));
    }

    let q = args
        .get("q")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let limit = args
        .get("limit")
        .and_then(Value::as_i64)
        .unwrap_or(DEFAULT_TABLES_QUERY_LIMIT)
        .clamp(1, MAX_TABLES_QUERY_LIMIT);

    let res = services
        .tables
        .query_records(
            principal,
            table_id,
            QueryRecordsRequest {
                q,
                limit: Some(limit),
                ..Default::default()
            },
        )
        .await?;

    Ok(BotToolOutcome {
        status: "succeeded",
        summary: format!(
            "已查询多维表「{}」，返回 {}/{} 条记录",
            truncate_chars(&summary.name, 32),
            res.records.len(),
            res.total
        ),
        approval_id: None,
        result_json: json!({
            "table_id": table_id,
            "table_name": summary.name,
            "total": res.total,
            "records": res.records,
        }),
    })
}

#[allow(clippy::too_many_arguments)]
// reason: requires core approval service, tables service, principal, space/thread/bot identity, bindings, and args
async fn exec_tables_create_row(
    core: &CoreServices,
    services: &BotToolServices,
    principal: &Principal,
    space_id: SpaceId,
    thread_id: Uuid,
    bot: &BotSummary,
    allowed_plugins: &[BotPluginBindingDto],
    args: &Value,
) -> Result<BotToolOutcome, AppError> {
    let policy = evaluate_write_policy(allowed_plugins, CORE_PLUGIN_TABLES);
    if policy == WritePolicyDecision::Denied {
        return Err(AppError::Forbidden(
            "bot does not have write permission for core.tables".into(),
        ));
    }

    let table_id_raw = args
        .get("table_id")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::BadRequest("tables_create_row requires 'table_id'".into()))?;
    let table_id = TableId::from_str(table_id_raw)
        .map_err(|err| AppError::BadRequest(format!("invalid table_id: {err}")))?;
    let data = args
        .get("data")
        .filter(|v| v.is_object())
        .cloned()
        .ok_or_else(|| {
            AppError::BadRequest("tables_create_row requires a JSON object 'data'".into())
        })?;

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
        // L1 HITL interception: never write directly to DB; create a real pending approval
        // (which also publishes SystemEvent::ApprovalCreated with AttentionDot::PendingApproval).
        let approval = core
            .approvals
            .create_approval(
                principal,
                CreateApprovalRequest {
                    space_id,
                    conversation_id: None,
                    action_kind: "bot.tables_create_row".to_string(),
                    title: format!(
                        "Bot @{} 请求向多维表「{}」新增记录",
                        bot.slug,
                        truncate_chars(&summary.name, 32)
                    ),
                    summary: format!(
                        "Bot @{} ({}) 申请在多维表「{}」新增 1 条记录，等待人工确认后执行。",
                        bot.slug, bot.name, summary.name
                    ),
                    payload_json: Some(json!({
                        "bot_id": bot.id,
                        "bot_slug": bot.slug,
                        "thread_id": thread_id,
                        "table_id": table_id,
                        "table_name": summary.name,
                        "data": data,
                    })),
                    risk_level: Some(ApprovalRiskLevel::Medium),
                    expires_at: None,
                },
            )
            .await?;

        let approval_uuid = approval.id.as_uuid();
        return Ok(BotToolOutcome {
            status: "pending_approval",
            summary: format!(
                "创建多维表「{}」记录已提交人工审批",
                truncate_chars(&summary.name, 32)
            ),
            approval_id: Some(approval_uuid),
            result_json: json!({
                "status": "pending_approval",
                "approval_id": approval_uuid,
                "message": "已提交人工审批，等待用户确认后执行",
            }),
        });
    }

    // HITL disabled for this bot's core.tables binding: write directly.
    let record = services
        .tables
        .create_record(
            principal,
            table_id,
            CreateRecordRequest {
                data,
                body_markdown: None,
            },
        )
        .await?;

    Ok(BotToolOutcome {
        status: "succeeded",
        summary: format!(
            "已向多维表「{}」新增 1 条记录",
            truncate_chars(&summary.name, 32)
        ),
        approval_id: None,
        result_json: json!({
            "status": "succeeded",
            "table_id": table_id,
            "table_name": summary.name,
            "record_id": record.id,
            "record": record,
        }),
    })
}

async fn exec_projects_list_tasks(
    services: &BotToolServices,
    principal: &Principal,
    space_id: SpaceId,
    allowed_plugins: &[BotPluginBindingDto],
    args: &Value,
) -> Result<BotToolOutcome, AppError> {
    if !has_plugin_read(allowed_plugins, CORE_PLUGIN_PROJECTS) {
        return Err(AppError::Forbidden(
            "bot does not have read permission for core.projects".into(),
        ));
    }

    let status = parse_optional_enum::<TaskStatus>(args, "status")?;
    let priority = parse_optional_enum::<TaskPriority>(args, "priority")?;
    let query = args
        .get("q")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .unwrap_or(DEFAULT_PROJECTS_LIST_LIMIT)
        .clamp(1, MAX_PROJECTS_LIST_LIMIT);

    let filter = ListTasksFilter {
        status,
        priority,
        milestone_id: None,
        assignee: None,
        query,
        sort: TaskSortOrder::default(),
    };

    let tasks = match args.get("project_id").and_then(Value::as_str) {
        Some(raw_id) => {
            let project_id = ProjectId::from_str(raw_id)
                .map_err(|err| AppError::BadRequest(format!("invalid project_id: {err}")))?;
            let project = services.projects.get_project(principal, project_id).await?;
            if project.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "project '{project_id}' does not belong to current space"
                )));
            }
            services
                .projects
                .list_tasks(principal, project_id, filter)
                .await?
                .into_iter()
                .take(limit)
                .collect::<Vec<_>>()
        }
        None => {
            let space_projects = services
                .projects
                .list_projects(principal, Some(space_id), None)
                .await?;
            let mut collected = Vec::new();
            for proj in space_projects {
                if collected.len() >= limit {
                    break;
                }
                let mut proj_tasks = services
                    .projects
                    .list_tasks(principal, proj.id, filter.clone())
                    .await?;
                let remaining = limit - collected.len();
                proj_tasks.truncate(remaining);
                collected.extend(proj_tasks);
            }
            collected
        }
    };

    let items: Vec<Value> = tasks
        .iter()
        .map(|t| {
            json!({
                "task_id": t.id,
                "project_id": t.project_id,
                "sequence_no": t.sequence_no,
                "title": t.title,
                "status": t.status,
                "priority": t.priority,
                "assignee_name": t.assignee_name,
                "due_at": t.due_at,
            })
        })
        .collect();
    let count = items.len();

    Ok(BotToolOutcome {
        status: "succeeded",
        summary: format!("已获取空间项目任务，共 {count} 条"),
        approval_id: None,
        result_json: json!({
            "count": count,
            "tasks": items,
        }),
    })
}

/// Strictly enforces Space RBAC (`role != Viewer`) + unconditional L1 HITL approval creation
/// for `node_run_task` invocations from bots (cloud `fdbased` never runs host shell commands).
async fn exec_node_run_task_hitl(
    core: &CoreServices,
    principal: &Principal,
    space_id: SpaceId,
    thread_id: Uuid,
    bot: &BotSummary,
    args: &Value,
) -> Result<BotToolOutcome, AppError> {
    let Some(binding) = bot.local_harness_binding.as_ref() else {
        return Err(AppError::Forbidden(
            "bot has no local_harness_binding configured for node_run_task".into(),
        ));
    };

    let role = core
        .spaces
        .effective_space_role(principal, space_id)
        .await?;
    if role == SpaceRole::Viewer {
        return Err(AppError::Forbidden(format!(
            "space viewer role cannot dispatch local compute-node tasks in space '{space_id}'"
        )));
    }

    let enriched = apply_local_harness_defaults(args, Some(binding));
    let raw_slug = enriched
        .get("node_slug")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            AppError::BadRequest(
                "node_run_task requires 'node_slug' (or a default compute_node_id on the bot)"
                    .into(),
            )
        })?;
    let node_slug = validate_compute_node_slug(raw_slug)?;
    let task_prompt = enriched
        .get("task_prompt")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest("node_run_task requires a non-empty 'task_prompt'".into())
        })?;
    let harness = enriched
        .get("harness")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(binding.harness.as_str());

    let approval = core
        .approvals
        .create_approval(
            principal,
            CreateApprovalRequest {
                space_id,
                conversation_id: None,
                action_kind: format!("tool.{TOOL_NODE_RUN_TASK}"),
                title: format!(
                    "Bot @{} 请求在本地节点「{}」执行 {} 任务",
                    bot.slug,
                    truncate_chars(&node_slug, 24),
                    truncate_chars(harness, 16)
                ),
                summary: format!(
                    "Bot @{} ({}) 申请通过本地算力节点「{}」({harness}) 执行任务：{}（严格需人工审批确认）",
                    bot.slug,
                    bot.name,
                    node_slug,
                    truncate_chars(task_prompt, 80)
                ),
                payload_json: Some(json!({
                    "tool_name": TOOL_NODE_RUN_TASK,
                    "arguments": enriched,
                    "bot_id": bot.id,
                    "bot_slug": bot.slug,
                    "thread_id": thread_id,
                    "space_id": space_id,
                    "compute_node_id": node_slug,
                    "harness": harness,
                })),
                risk_level: Some(ApprovalRiskLevel::High),
                expires_at: None,
            },
        )
        .await?;

    let approval_uuid = approval.id.as_uuid();
    Ok(BotToolOutcome {
        status: "pending_approval",
        summary: format!(
            "本地节点「{}」({}) 任务已提交人工审批",
            truncate_chars(&node_slug, 24),
            truncate_chars(harness, 16)
        ),
        approval_id: Some(approval_uuid),
        result_json: json!({
            "status": "pending_approval",
            "approval_id": approval_uuid,
            "node_slug": node_slug,
            "harness": harness,
            "message": "本地算力节点任务已提交 L1 人工审批，等待用户确认后执行",
        }),
    })
}

fn parse_optional_enum<T: serde::de::DeserializeOwned>(
    args: &Value,
    key: &str,
) -> Result<Option<T>, AppError> {
    match args.get(key) {
        Some(v) if !v.is_null() => {
            let parsed = serde_json::from_value::<T>(v.clone())
                .map_err(|err| AppError::BadRequest(format!("invalid '{key}': {err}")))?;
            Ok(Some(parsed))
        }
        _ => Ok(None),
    }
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

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let prefix: String = text.chars().take(max_chars).collect();
    format!("{prefix}…")
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::OrgId;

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

        // Read-only core.tables must NOT expose tables_create_row; disabled core.kb excluded.
        let read_only = vec![
            binding(CORE_PLUGIN_KB, &["read"], false, false),
            binding(CORE_PLUGIN_TABLES, &["read"], true, true),
            binding(CORE_PLUGIN_PROJECTS, &["read"], false, true),
        ];
        let names: Vec<String> = build_bot_tool_descriptors(&read_only)
            .into_iter()
            .map(|t| t.name)
            .collect();
        assert_eq!(
            names,
            vec![
                TOOL_TABLES_LIST,
                TOOL_TABLES_QUERY_ROWS,
                TOOL_PROJECTS_LIST_TASKS
            ]
        );
        assert!(!names.contains(&TOOL_TABLES_CREATE_ROW.to_string()));
        assert!(!names.contains(&TOOL_KB_SEARCH_DOCUMENTS.to_string()));

        // Full read+write bindings expose all 6 tools (and never any memory tool).
        let full = vec![
            binding(CORE_PLUGIN_KB, &["read"], false, true),
            binding(CORE_PLUGIN_TABLES, &["read", "write"], true, true),
            binding(CORE_PLUGIN_PROJECTS, &["*"], false, true),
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
                TOOL_TABLES_QUERY_ROWS,
                TOOL_TABLES_CREATE_ROW,
                TOOL_PROJECTS_LIST_TASKS,
            ]
        );
        assert!(full_names.iter().all(|n| !n.contains("memory")));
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
        assert_eq!(
            running_summary_for_tool(TOOL_PROJECTS_LIST_TASKS, &json!({})),
            "正在获取当前空间项目任务列表"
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
}
