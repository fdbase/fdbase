//! `ToolHandler` implementations for AI-native structured table tools (`ToolRegistry`).

use std::sync::Arc;

use fdbase_ext::{BoxFuture, FdbUri, ToolHandler, ToolRegistry};
use fdbase_mod_tables::TablesService;
use fdbase_proto::dto::tables::{CreateRecordRequest, UpdateRecordRequest};
use fdbase_proto::{
    AppError, Principal, SpaceId, ToolDescriptor, ToolExecutionOutput, ToolRiskLevel,
};
use serde_json::{Value, json};

use super::tables::{
    aggregate_tool_parameters_schema, exec_table_aggregate_shared, exec_table_get_schema_shared,
    exec_table_query_shared, parse_create_record_args, parse_create_table_args,
    parse_record_id_arg, parse_table_id_arg, parse_update_record_args,
    query_tool_parameters_schema,
};

const DEFAULT_AI_QUERY_LIMIT: i64 = 50;
const MAX_AI_QUERY_LIMIT: i64 = 500;

/// Registers all 8 AI-native structured table tools onto `registry`.
pub fn register_table_tools(
    registry: &ToolRegistry,
    tables: Arc<TablesService>,
) -> Result<(), AppError> {
    registry.register(Arc::new(TableListTool {
        tables: Arc::clone(&tables),
    }))?;
    registry.register(Arc::new(TableGetSchemaTool {
        tables: Arc::clone(&tables),
    }))?;
    registry.register(Arc::new(TableQueryTool {
        tables: Arc::clone(&tables),
    }))?;
    registry.register(Arc::new(TableAggregateTool {
        tables: Arc::clone(&tables),
    }))?;
    registry.register(Arc::new(TableCreateRecordTool {
        tables: Arc::clone(&tables),
    }))?;
    registry.register(Arc::new(TableUpdateRecordTool {
        tables: Arc::clone(&tables),
    }))?;
    registry.register(Arc::new(TableDeleteRecordTool {
        tables: Arc::clone(&tables),
    }))?;
    registry.register(Arc::new(TableCreateTool { tables }))?;
    Ok(())
}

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
            parameters_schema: json!({ "type": "object", "properties": {} }),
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
                result_json: json!({ "tables": items }),
            })
        })
    }
}

struct TableGetSchemaTool {
    tables: Arc<TablesService>,
}

impl ToolHandler for TableGetSchemaTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "table_get_schema".to_string(),
            module_id: "tables".to_string(),
            description: "Inspect a structured table's metadata, full typed field schema, options/choices, and saved views.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "required": ["table_id"],
                "properties": { "table_id": { "type": "string", "format": "uuid" } }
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
            let (summary, result_json) = exec_table_get_schema_shared(
                &tables,
                principal,
                space_id,
                &args,
                "table_get_schema",
            )
            .await?;
            Ok(ToolExecutionOutput {
                tool_name: "table_get_schema".to_string(),
                ok: true,
                summary,
                result_json,
            })
        })
    }
}

struct TableQueryTool {
    tables: Arc<TablesService>,
}

impl ToolHandler for TableQueryTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "table_query".to_string(),
            module_id: "tables".to_string(),
            description: "Query records from a structured data table with optional view, filter_group, sorts, pagination, and field projection (context-budget safe).".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: query_tool_parameters_schema(MAX_AI_QUERY_LIMIT),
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
            let (summary, result_json) = exec_table_query_shared(
                &tables,
                principal,
                space_id,
                &args,
                "table_query",
                DEFAULT_AI_QUERY_LIMIT,
                MAX_AI_QUERY_LIMIT,
            )
            .await?;
            Ok(ToolExecutionOutput {
                tool_name: "table_query".to_string(),
                ok: true,
                summary,
                result_json,
            })
        })
    }
}

struct TableAggregateTool {
    tables: Arc<TablesService>,
}

impl ToolHandler for TableAggregateTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "table_aggregate".to_string(),
            module_id: "tables".to_string(),
            description: "Run multi-dimensional PostgreSQL aggregations (count/sum/avg/min/max with group_by and filters) on a structured table.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: aggregate_tool_parameters_schema(),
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
            let (summary, result_json) =
                exec_table_aggregate_shared(&tables, principal, space_id, &args, "table_aggregate")
                    .await?;
            Ok(ToolExecutionOutput {
                tool_name: "table_aggregate".to_string(),
                ok: true,
                summary,
                result_json,
            })
        })
    }
}

struct TableCreateRecordTool {
    tables: Arc<TablesService>,
}

impl ToolHandler for TableCreateRecordTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "table_create_record".to_string(),
            module_id: "tables".to_string(),
            description: "Insert a new validated record (with optional body_markdown) into a structured table (requires HITL approval).".to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["table_id", "data"],
                "properties": {
                    "table_id": { "type": "string", "format": "uuid" },
                    "data": { "type": "object", "description": "Field key/value map for the new row" },
                    "body_markdown": { "type": "string", "description": "Optional Row-as-Page Markdown body" }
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
            let (table_id, data, body_markdown) =
                parse_create_record_args(&args, "table_create_record")?;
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
                        body_markdown,
                        parent_record_id: None,
                    },
                )
                .await?;
            let uri = FdbUri::new(
                record.space_id,
                "tables",
                "record",
                record.id.to_string(),
                Some(table_id.to_string()),
            )?
            .to_string();
            Ok(ToolExecutionOutput {
                tool_name: "table_create_record".to_string(),
                ok: true,
                summary: format!("Created record '{}' in table '{}'", record.id, summary.name),
                result_json: json!({ "uri": uri, "table_id": table_id, "record": record }),
            })
        })
    }
}

struct TableUpdateRecordTool {
    tables: Arc<TablesService>,
}

impl ToolHandler for TableUpdateRecordTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "table_update_record".to_string(),
            module_id: "tables".to_string(),
            description: "Patch-merge validated cell values or body_markdown onto an existing table record (requires HITL approval).".to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["table_id", "record_id"],
                "properties": {
                    "table_id": { "type": "string", "format": "uuid" },
                    "record_id": { "type": "string", "format": "uuid" },
                    "data": { "type": "object", "description": "Partial field key/value patch" },
                    "body_markdown": { "type": "string", "description": "Optional replacement Markdown body" }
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
            let (table_id, record_id, data, body_markdown) =
                parse_update_record_args(&args, "table_update_record")?;
            let summary = tables.get_table_summary(principal, table_id).await?;
            if summary.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "table '{table_id}' does not belong to space '{space_id}'"
                )));
            }
            let record = tables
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
            Ok(ToolExecutionOutput {
                tool_name: "table_update_record".to_string(),
                ok: true,
                summary: format!("Updated record '{}' in table '{}'", record.id, summary.name),
                result_json: json!({ "table_id": table_id, "record": record }),
            })
        })
    }
}

struct TableDeleteRecordTool {
    tables: Arc<TablesService>,
}

impl ToolHandler for TableDeleteRecordTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "table_delete_record".to_string(),
            module_id: "tables".to_string(),
            description: "Delete a single record from a structured table (requires HITL approval)."
                .to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["table_id", "record_id"],
                "properties": {
                    "table_id": { "type": "string", "format": "uuid" },
                    "record_id": { "type": "string", "format": "uuid" }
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
            let table_id = parse_table_id_arg(&args, "table_delete_record")?;
            let record_id = parse_record_id_arg(&args, "table_delete_record")?;
            let summary = tables.get_table_summary(principal, table_id).await?;
            if summary.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "table '{table_id}' does not belong to space '{space_id}'"
                )));
            }
            tables.delete_record(principal, table_id, record_id).await?;
            Ok(ToolExecutionOutput {
                tool_name: "table_delete_record".to_string(),
                ok: true,
                summary: format!("Deleted record '{record_id}' from table '{}'", summary.name),
                result_json: json!({
                    "table_id": table_id,
                    "record_id": record_id,
                    "deleted": true,
                }),
            })
        })
    }
}

struct TableCreateTool {
    tables: Arc<TablesService>,
}

impl ToolHandler for TableCreateTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "table_create".to_string(),
            module_id: "tables".to_string(),
            description: "Create a new structured data table with optional initial typed fields (requires HITL approval).".to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["name"],
                "properties": {
                    "name": { "type": "string", "description": "Display name of the new table" },
                    "description": { "type": "string" },
                    "icon": { "type": "string" },
                    "fields": { "type": "array", "description": "Optional initial field definitions" }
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
            let req = parse_create_table_args(space_id, &args, "table_create")?;
            let detail = tables.create_table(principal, req).await?;
            let uri = FdbUri::new(
                detail.table.space_id,
                "tables",
                "table",
                detail.table.id.to_string(),
                None,
            )?
            .to_string();
            Ok(ToolExecutionOutput {
                tool_name: "table_create".to_string(),
                ok: true,
                summary: format!(
                    "Created table '{}' ({} field(s))",
                    detail.table.name,
                    detail.fields.len()
                ),
                result_json: json!({
                    "uri": uri,
                    "table": detail.table,
                    "fields": detail.fields,
                }),
            })
        })
    }
}
