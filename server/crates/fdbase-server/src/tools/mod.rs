//! Built-in agent tools wired in `fdbase-server` implementing `fdbase_ext::ToolHandler`.
//!
//! All built-in tools enforce strict `(principal.org_id, space_id)` isolation while keeping L3 modules
//! (`fdbase-mod-kb`, `fdbase-mod-tables`, `fdbase-mod-chat`, `fdbase-mod-calendar`,
//! `fdbase-mod-meetings`, `fdbase-mod-workflows`, `fdbase-mod-bots`) completely decoupled from each other.

pub mod bots;
pub mod bots_c12;
mod calendar;
mod calendar_meetings;
mod canvas;
mod meetings_extra;
mod memory;
pub mod node_dispatch;
mod workflows;
mod workspace;

use std::str::FromStr;
use std::sync::Arc;

use fdbase_core::CoreServices;
use fdbase_ext::{BoxFuture, FdbUri, MemoryHub, ToolHandler, ToolRegistry};
use fdbase_mod_bots::BotsService;
use fdbase_mod_calendar::CalendarService;
use fdbase_mod_kb::KbService;
use fdbase_mod_meetings::MeetingsService;
use fdbase_mod_tables::TablesService;
use fdbase_mod_workflows::WorkflowService;
use fdbase_proto::dto::tables::{CreateRecordRequest, QueryRecordsRequest};
use fdbase_proto::{
    AppError, DocumentId, Principal, SpaceId, TableId, ToolDescriptor, ToolExecutionOutput,
    ToolRiskLevel,
};
use serde_json::{Value, json};

use self::bots::{
    ChatRequestDecisionTool, TeamDelegateTaskTool, TeamListBotsTool, TeamListTasksTool,
};
use self::calendar::{
    CalendarCreateEventTool, CalendarDeleteEventTool, CalendarFindFreeSlotsTool,
    CalendarListCalendarsTool, CalendarListEventsTool, CalendarSearchEventsTool,
    CalendarUpdateEventTool,
};
use self::calendar_meetings::{MeetingsCreateActionItemTool, MeetingsSearchTool};
use self::meetings_extra::{MeetingsCreateTool, MeetingsGenerateMinutesTool, MeetingsGetTool};
use self::memory::{MemoryForgetTool, MemoryIngestTool, MemoryRecallTool};
use self::workflows::{
    WorkflowGetTool, WorkflowListTool, WorkflowRunStatusTool, WorkflowTriggerTool,
};
use self::workspace::{WorkspaceCreatePageTool, WorkspaceListTool, WorkspaceUpdatePageTool};

pub(super) const DEFAULT_TOOL_LIMIT: i64 = 20;

/// Builds the default [`ToolRegistry`] containing all built-in Workspace/KB, Tables, Calendar,
/// Meetings, Workflows, Bots, and MemoryHub tools.
// reason: wires all L3 module services into the single server tool registry
#[allow(clippy::too_many_arguments)]
pub fn build_default_tool_registry(
    core: Arc<CoreServices>,
    kb: Arc<KbService>,
    tables: Arc<TablesService>,
    calendar: Arc<CalendarService>,
    meetings: Arc<MeetingsService>,
    workflows: Arc<WorkflowService>,
    bots: Arc<BotsService>,
    memory: Arc<MemoryHub>,
) -> Result<Arc<ToolRegistry>, AppError> {
    let registry = ToolRegistry::new();
    registry.register(Arc::new(KbSearchTool {
        kb: Arc::clone(&kb),
    }))?;
    registry.register(Arc::new(KbReadTool {
        kb: Arc::clone(&kb),
    }))?;
    registry.register(Arc::new(WorkspaceListTool::new(Arc::clone(&core))))?;
    registry.register(Arc::new(WorkspaceCreatePageTool::new(
        Arc::clone(&core),
        Arc::clone(&kb),
    )))?;
    registry.register(Arc::new(WorkspaceUpdatePageTool::new(
        Arc::clone(&core),
        kb,
    )))?;
    registry.register(Arc::new(TableListTool {
        tables: Arc::clone(&tables),
    }))?;
    registry.register(Arc::new(TableQueryTool {
        tables: Arc::clone(&tables),
    }))?;
    registry.register(Arc::new(TableCreateRecordTool {
        tables: Arc::clone(&tables),
    }))?;
    registry.register(Arc::new(CalendarListEventsTool::new(Arc::clone(&calendar))))?;
    registry.register(Arc::new(CalendarListCalendarsTool::new(Arc::clone(
        &calendar,
    ))))?;
    registry.register(Arc::new(CalendarSearchEventsTool::new(Arc::clone(
        &calendar,
    ))))?;
    registry.register(Arc::new(CalendarFindFreeSlotsTool::new(Arc::clone(
        &calendar,
    ))))?;
    registry.register(Arc::new(CalendarCreateEventTool::new(Arc::clone(
        &calendar,
    ))))?;
    registry.register(Arc::new(CalendarUpdateEventTool::new(Arc::clone(
        &calendar,
    ))))?;
    registry.register(Arc::new(CalendarDeleteEventTool::new(calendar)))?;
    registry.register(Arc::new(MeetingsSearchTool::new(Arc::clone(&meetings))))?;
    registry.register(Arc::new(MeetingsGetTool::new(Arc::clone(&meetings))))?;
    registry.register(Arc::new(MeetingsCreateTool::new(Arc::clone(&meetings))))?;
    registry.register(Arc::new(MeetingsGenerateMinutesTool::new(
        Arc::clone(&core),
        Arc::clone(&meetings),
        Arc::clone(&memory),
    )))?;
    registry.register(Arc::new(MeetingsCreateActionItemTool::new(meetings)))?;
    registry.register(Arc::new(WorkflowTriggerTool::new(
        Arc::clone(&core),
        Arc::clone(&workflows),
    )))?;
    registry.register(Arc::new(WorkflowListTool::new(
        Arc::clone(&core),
        Arc::clone(&workflows),
    )))?;
    registry.register(Arc::new(WorkflowGetTool::new(
        Arc::clone(&core),
        Arc::clone(&workflows),
    )))?;
    registry.register(Arc::new(WorkflowRunStatusTool::new(core, workflows)))?;
    registry.register(Arc::new(TeamListBotsTool::new(Arc::clone(&bots))))?;
    registry.register(Arc::new(TeamDelegateTaskTool::new(Arc::clone(&bots))))?;
    registry.register(Arc::new(TeamListTasksTool::new(bots)))?;
    registry.register(Arc::new(ChatRequestDecisionTool::new()))?;
    registry.register(Arc::new(MemoryRecallTool::new(Arc::clone(&memory))))?;
    registry.register(Arc::new(MemoryIngestTool::new(Arc::clone(&memory))))?;
    registry.register(Arc::new(MemoryForgetTool::new(memory)))?;
    Ok(Arc::new(registry))
}

/// Registers the 3 ADR-0004 built-in widget canvas tools (`canvas.list_sources`,
/// `canvas.get_layout`, `canvas.apply_layout`) onto an existing [`ToolRegistry`].
pub fn register_canvas_tools(
    registry: &ToolRegistry,
    canvases: Arc<crate::canvas_service::CanvasService>,
) -> Result<(), AppError> {
    registry.register(Arc::new(self::canvas::CanvasListSourcesTool::new(
        Arc::clone(&canvases),
    )))?;
    registry.register(Arc::new(self::canvas::CanvasGetLayoutTool::new(
        Arc::clone(&canvases),
    )))?;
    registry.register(Arc::new(self::canvas::CanvasApplyLayoutTool::new(canvases)))?;
    Ok(())
}

/// Registers the ADR-0007 Z-04 `node_run_task` compute-node delegation tool onto an existing
/// [`ToolRegistry`].
pub use self::node_dispatch::register_node_dispatch_tools;

// ============================================================================
// 1. kb_search (ReadOnly)
// ============================================================================

struct KbSearchTool {
    kb: Arc<KbService>,
}

impl ToolHandler for KbSearchTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "kb_search".to_string(),
            module_id: "kb".to_string(),
            description: "Search knowledge base documents within the current space.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "required": ["query"],
                "properties": {
                    "query": { "type": "string", "description": "Search query string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100 }
                }
            }),
        }
    }

    fn execute<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let kb = Arc::clone(&self.kb);
        Box::pin(async move {
            let query = args
                .get("query")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest("kb_search requires a non-empty 'query' string".into())
                })?;
            let limit = args
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(DEFAULT_TOOL_LIMIT);

            let hits = kb.search(principal, Some(space_id), query, limit).await?;
            let mut items = Vec::with_capacity(hits.len());
            for hit in &hits {
                let uri = FdbUri::new(
                    hit.document.space_id,
                    "kb",
                    "doc",
                    hit.document.id.to_string(),
                    None,
                )?
                .to_string();
                items.push(json!({
                    "uri": uri,
                    "document_id": hit.document.id,
                    "title": hit.document.title,
                    "snippet": hit.snippet,
                    "rank": hit.rank,
                }));
            }

            Ok(ToolExecutionOutput {
                tool_name: "kb_search".to_string(),
                ok: true,
                summary: format!("Found {} knowledge base document(s)", items.len()),
                result_json: json!({
                    "query": query,
                    "hits": items,
                }),
            })
        })
    }
}

// ============================================================================
// 2. kb_read (ReadOnly)
// ============================================================================

struct KbReadTool {
    kb: Arc<KbService>,
}

impl ToolHandler for KbReadTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "kb_read".to_string(),
            module_id: "kb".to_string(),
            description: "Read a knowledge base document by ID within the current space."
                .to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "required": ["document_id"],
                "properties": {
                    "document_id": { "type": "string", "format": "uuid" }
                }
            }),
        }
    }

    fn execute<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let kb = Arc::clone(&self.kb);
        Box::pin(async move {
            let doc_id_raw = args
                .get("document_id")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AppError::BadRequest("kb_read requires a 'document_id' UUID string".into())
                })?;
            let doc_id = DocumentId::from_str(doc_id_raw)
                .map_err(|err| AppError::BadRequest(format!("invalid document_id: {err}")))?;

            let doc = kb.get_document(principal, doc_id).await?;
            if doc.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "document '{doc_id}' does not belong to space '{space_id}'"
                )));
            }

            let uri = FdbUri::new(doc.space_id, "kb", "doc", doc.id.to_string(), None)?.to_string();
            Ok(ToolExecutionOutput {
                tool_name: "kb_read".to_string(),
                ok: true,
                summary: format!("Read document '{}'", doc.title),
                result_json: json!({
                    "uri": uri,
                    "document_id": doc.id,
                    "title": doc.title,
                    "kind": doc.kind,
                    "version": doc.version,
                    "content_md": doc.content_md,
                }),
            })
        })
    }
}

// ============================================================================
// 3. table_list (ReadOnly)
// ============================================================================

struct TableListTool {
    tables: Arc<TablesService>,
}

impl ToolHandler for TableListTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "table_list".to_string(),
            module_id: "tables".to_string(),
            description: "List structured data tables within the current space.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {}
            }),
        }
    }

    fn execute<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        _args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let tables = Arc::clone(&self.tables);
        Box::pin(async move {
            let list = tables.list_tables(principal, Some(space_id)).await?;
            let mut items = Vec::with_capacity(list.len());
            for tbl in &list {
                let uri = FdbUri::new(tbl.space_id, "tables", "table", tbl.id.to_string(), None)?
                    .to_string();
                items.push(json!({
                    "uri": uri,
                    "table_id": tbl.id,
                    "name": tbl.name,
                    "slug": tbl.slug,
                    "description": tbl.description,
                    "record_count": tbl.record_count,
                    "field_count": tbl.field_count,
                }));
            }

            Ok(ToolExecutionOutput {
                tool_name: "table_list".to_string(),
                ok: true,
                summary: format!("Found {} table(s) in space", items.len()),
                result_json: json!({
                    "tables": items,
                }),
            })
        })
    }
}

// ============================================================================
// 4. table_query (ReadOnly)
// ============================================================================

struct TableQueryTool {
    tables: Arc<TablesService>,
}

impl ToolHandler for TableQueryTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "table_query".to_string(),
            module_id: "tables".to_string(),
            description: "Query records from a structured data table within the current space."
                .to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "required": ["table_id"],
                "properties": {
                    "table_id": { "type": "string", "format": "uuid" },
                    "q": { "type": "string", "description": "Optional full-row substring filter" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 500 }
                }
            }),
        }
    }

    fn execute<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let tables = Arc::clone(&self.tables);
        Box::pin(async move {
            let table_id_raw = args
                .get("table_id")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AppError::BadRequest("table_query requires a 'table_id' UUID string".into())
                })?;
            let table_id = TableId::from_str(table_id_raw)
                .map_err(|err| AppError::BadRequest(format!("invalid table_id: {err}")))?;

            let summary = tables.get_table_summary(principal, table_id).await?;
            if summary.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "table '{table_id}' does not belong to space '{space_id}'"
                )));
            }

            let q = args.get("q").and_then(Value::as_str).map(str::to_string);
            let limit = args.get("limit").and_then(Value::as_i64);

            let res = tables
                .query_records(
                    principal,
                    table_id,
                    QueryRecordsRequest {
                        q,
                        limit,
                        ..Default::default()
                    },
                )
                .await?;

            Ok(ToolExecutionOutput {
                tool_name: "table_query".to_string(),
                ok: true,
                summary: format!(
                    "Returned {} of {} record(s) from '{}'",
                    res.records.len(),
                    res.total,
                    summary.name
                ),
                result_json: json!({
                    "table_id": table_id,
                    "table_name": summary.name,
                    "total": res.total,
                    "records": res.records,
                }),
            })
        })
    }
}

// ============================================================================
// 5. table_create_record (WriteRequiresApproval)
// ============================================================================

struct TableCreateRecordTool {
    tables: Arc<TablesService>,
}

impl ToolHandler for TableCreateRecordTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "table_create_record".to_string(),
            module_id: "tables".to_string(),
            description:
                "Insert a new validated record into a structured table (requires HITL approval)."
                    .to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["table_id", "data"],
                "properties": {
                    "table_id": { "type": "string", "format": "uuid" },
                    "data": { "type": "object", "description": "Field key/value map for the new row" }
                }
            }),
        }
    }

    fn execute<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let tables = Arc::clone(&self.tables);
        Box::pin(async move {
            let table_id_raw = args
                .get("table_id")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "table_create_record requires a 'table_id' UUID string".into(),
                    )
                })?;
            let table_id = TableId::from_str(table_id_raw)
                .map_err(|err| AppError::BadRequest(format!("invalid table_id: {err}")))?;

            let data = args
                .get("data")
                .filter(|v| v.is_object())
                .cloned()
                .ok_or_else(|| {
                    AppError::BadRequest("table_create_record requires a 'data' JSON object".into())
                })?;

            let summary = tables.get_table_summary(principal, table_id).await?;
            if summary.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "table '{table_id}' does not belong to space '{space_id}'"
                )));
            }

            let record = tables
                .create_record(
                    principal,
                    table_id,
                    CreateRecordRequest {
                        data,
                        body_markdown: None,
                    },
                )
                .await?;
            let uri = FdbUri::new(
                record.space_id,
                "tables",
                "record",
                record.id.to_string(),
                None,
            )?
            .to_string();

            Ok(ToolExecutionOutput {
                tool_name: "table_create_record".to_string(),
                ok: true,
                summary: format!("Created record '{}' in table '{}'", record.id, summary.name),
                result_json: json!({
                    "uri": uri,
                    "record": record,
                }),
            })
        })
    }
}
