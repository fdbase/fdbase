//! Built-in `MemoryHub` agent tools (`memory_recall`, `memory_ingest`, `memory_forget`).

use std::sync::Arc;

use fdbase_ext::{BoxFuture, MemoryHub, ToolHandler};
use fdbase_proto::dto::memory::{
    MemoryAuthorKind, MemoryIngestRequest, MemoryKind, MemoryRecallRequest, MemoryTier,
};
use fdbase_proto::{
    AppError, Principal, SpaceId, ToolDescriptor, ToolExecutionOutput, ToolRiskLevel,
};
use serde_json::{Value, json};
use uuid::Uuid;

// ============================================================================
// memory_recall (ReadOnly)
// ============================================================================

pub(super) struct MemoryRecallTool {
    memory: Arc<MemoryHub>,
}

impl MemoryRecallTool {
    pub(super) const fn new(memory: Arc<MemoryHub>) -> Self {
        Self { memory }
    }
}

impl ToolHandler for MemoryRecallTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "memory_recall".to_string(),
            module_id: "memory".to_string(),
            description:
                "Recall relevant provenance-tracked memories strictly scoped to the current space."
                    .to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "required": ["query"],
                "properties": {
                    "query": { "type": "string", "description": "Search query for memory recall" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200 },
                    "kind": {
                        "type": "string",
                        "enum": ["fact", "preference", "decision", "procedure", "episode"]
                    },
                    "include_external_mcp": { "type": "boolean" }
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
        let memory = Arc::clone(&self.memory);
        Box::pin(async move {
            let query = args
                .get("query")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest("memory_recall requires a non-empty 'query' string".into())
                })?
                .to_string();
            let limit = args.get("limit").and_then(Value::as_i64);
            let kind = match args.get("kind").and_then(Value::as_str) {
                Some(raw) => Some(MemoryKind::parse(raw)?),
                None => None,
            };
            let include_external_mcp = args.get("include_external_mcp").and_then(Value::as_bool);

            let response = memory
                .recall(
                    principal.org_id,
                    space_id,
                    MemoryRecallRequest {
                        query,
                        limit,
                        kind,
                        include_external_mcp,
                    },
                )
                .await?;

            Ok(ToolExecutionOutput {
                tool_name: "memory_recall".to_string(),
                ok: true,
                summary: format!("Recalled {} memory hit(s)", response.hits.len()),
                result_json: serde_json::to_value(&response).map_err(|err| {
                    AppError::Internal(format!("failed serializing memory_recall output: {err}"))
                })?,
            })
        })
    }
}

// ============================================================================
// memory_ingest (WriteRequiresApproval)
// ============================================================================

pub(super) struct MemoryIngestTool {
    memory: Arc<MemoryHub>,
}

impl MemoryIngestTool {
    pub(super) const fn new(memory: Arc<MemoryHub>) -> Self {
        Self { memory }
    }
}

impl ToolHandler for MemoryIngestTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "memory_ingest".to_string(),
            module_id: "memory".to_string(),
            description: "Persist a new provenance-tracked memory entry into the current space (requires HITL approval)."
                .to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["content", "source_uri"],
                "properties": {
                    "content": { "type": "string", "description": "Memory content to store" },
                    "source_uri": {
                        "type": "string",
                        "description": "Mandatory provenance URI (fdb://, mcp://, https://, http://, or external://)"
                    },
                    "kind": {
                        "type": "string",
                        "enum": ["fact", "preference", "decision", "procedure", "episode"]
                    },
                    "tier": {
                        "type": "string",
                        "enum": ["hot_index", "cold_note"],
                        "description": "Optional storage tier (default: cold_note)"
                    },
                    "topic_path": {
                        "type": "string",
                        "description": "Optional hierarchical topic path (e.g. decisions/storage)"
                    },
                    "summary_line": {
                        "type": "string",
                        "description": "Optional concise single-line summary for cold index"
                    },
                    "source_label": { "type": "string" },
                    "tags": {
                        "type": "array",
                        "items": { "type": "string" }
                    },
                    "strategy_skill_slug": { "type": "string" }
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
        let memory = Arc::clone(&self.memory);
        Box::pin(async move {
            let content = args
                .get("content")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AppError::BadRequest("memory_ingest requires a 'content' string".into())
                })?
                .to_string();
            let source_uri = args
                .get("source_uri")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AppError::BadRequest("memory_ingest requires a 'source_uri' string".into())
                })?
                .to_string();
            let kind = match args.get("kind").and_then(Value::as_str) {
                Some(raw) => MemoryKind::parse(raw)?,
                None => MemoryKind::Fact,
            };
            let tier = match args.get("tier").and_then(Value::as_str) {
                Some(raw) => Some(MemoryTier::parse(raw)?),
                None => None,
            };
            let topic_path = args
                .get("topic_path")
                .and_then(Value::as_str)
                .map(str::to_string);
            let summary_line = args
                .get("summary_line")
                .and_then(Value::as_str)
                .map(str::to_string);
            let source_label = args
                .get("source_label")
                .and_then(Value::as_str)
                .map(str::to_string);
            let tags = args
                .get("tags")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let strategy_skill_slug = args
                .get("strategy_skill_slug")
                .and_then(Value::as_str)
                .map(str::to_string);

            let entry = memory
                .ingest(
                    principal.org_id,
                    space_id,
                    Some(principal.user_id),
                    MemoryIngestRequest {
                        kind,
                        content,
                        source_uri,
                        source_label,
                        tags,
                        strategy_skill_slug,
                        tier,
                        topic_path,
                        summary_line,
                        author_kind: Some(MemoryAuthorKind::AgentHitl),
                    },
                )
                .await?;

            Ok(ToolExecutionOutput {
                tool_name: "memory_ingest".to_string(),
                ok: true,
                summary: format!("Ingested {} memory entry '{}'", entry.kind, entry.id),
                result_json: serde_json::to_value(&entry).map_err(|err| {
                    AppError::Internal(format!("failed serializing memory_ingest output: {err}"))
                })?,
            })
        })
    }
}

// ============================================================================
// memory_forget (WriteRequiresApproval)
// ============================================================================

pub(super) struct MemoryForgetTool {
    memory: Arc<MemoryHub>,
}

impl MemoryForgetTool {
    pub(super) const fn new(memory: Arc<MemoryHub>) -> Self {
        Self { memory }
    }
}

impl ToolHandler for MemoryForgetTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "memory_forget".to_string(),
            module_id: "memory".to_string(),
            description:
                "Soft-forget a memory entry in the current space (requires HITL approval)."
                    .to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["entry_id"],
                "properties": {
                    "entry_id": { "type": "string", "format": "uuid" }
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
        let memory = Arc::clone(&self.memory);
        Box::pin(async move {
            let entry_id_raw = args
                .get("entry_id")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AppError::BadRequest("memory_forget requires an 'entry_id' UUID string".into())
                })?;
            let entry_id = Uuid::parse_str(entry_id_raw)
                .map_err(|err| AppError::BadRequest(format!("invalid entry_id: {err}")))?;

            let res = memory
                .forget_entry_with_actor(
                    principal.org_id,
                    space_id,
                    entry_id,
                    Some(principal.user_id),
                )
                .await?;

            Ok(ToolExecutionOutput {
                tool_name: "memory_forget".to_string(),
                ok: res.forgotten,
                summary: format!("Forgot memory entry '{}'", res.entry_id),
                result_json: serde_json::to_value(&res).map_err(|err| {
                    AppError::Internal(format!("failed serializing memory_forget output: {err}"))
                })?,
            })
        })
    }
}
