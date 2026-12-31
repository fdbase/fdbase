//! Built-in Collab and Refinery read-only agent tools wired in `fdbase-server`.

use std::sync::Arc;

use fdbase_ext::{BoxFuture, FdbUri, ToolHandler};
use fdbase_mod_collab::CollabService;
use fdbase_mod_refinery::RefineryService;
use fdbase_proto::{
    AppError, CollabThreadStatus, Principal, SpaceId, ToolDescriptor, ToolExecutionOutput,
    ToolRiskLevel,
};
use serde_json::{Value, json};

use super::DEFAULT_TOOL_LIMIT;

const DEFAULT_COLLAB_TOOL_LIMIT: usize = 50;
const MAX_COLLAB_TOOL_LIMIT: usize = 200;

fn parse_optional_thread_status(args: &Value) -> Result<Option<CollabThreadStatus>, AppError> {
    match args.get("status") {
        Some(v) if !v.is_null() => {
            let parsed = serde_json::from_value::<CollabThreadStatus>(v.clone())
                .map_err(|err| AppError::BadRequest(format!("invalid 'status': {err}")))?;
            Ok(Some(parsed))
        }
        _ => Ok(None),
    }
}

// ============================================================================
// 13. collab_list_threads (ReadOnly)
// ============================================================================

pub(super) struct CollabListThreadsTool {
    collab: Arc<CollabService>,
}

impl CollabListThreadsTool {
    pub(super) const fn new(collab: Arc<CollabService>) -> Self {
        Self { collab }
    }
}

impl ToolHandler for CollabListThreadsTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "collab_list_threads".to_string(),
            module_id: "collab".to_string(),
            description: "List anchored collaboration annotation threads within the current space."
                .to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "target_uri": { "type": "string", "description": "Optional fdb:// resource URI filter" },
                    "status": { "type": "string", "enum": ["open", "resolved"] },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200 }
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
        let collab = Arc::clone(&self.collab);
        Box::pin(async move {
            let target_uri = args
                .get("target_uri")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let status = parse_optional_thread_status(&args)?;
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(DEFAULT_COLLAB_TOOL_LIMIT)
                .clamp(1, MAX_COLLAB_TOOL_LIMIT);

            let threads = collab
                .list_threads(principal, space_id, target_uri.as_deref(), status)
                .await?;
            let mut items = Vec::with_capacity(threads.len().min(limit));
            for thread in threads.into_iter().take(limit) {
                let uri = FdbUri::new(
                    thread.space_id,
                    "collab",
                    "thread",
                    thread.id.to_string(),
                    None,
                )?
                .to_string();
                items.push(json!({
                    "uri": uri,
                    "thread_id": thread.id,
                    "target_uri": thread.target_uri,
                    "status": thread.status,
                    "anchor": thread.anchor,
                    "created_by_name": thread.created_by_name,
                    "comment_count": thread.comment_count,
                    "comments": thread.comments,
                    "updated_at": thread.updated_at,
                }));
            }

            Ok(ToolExecutionOutput {
                tool_name: "collab_list_threads".to_string(),
                ok: true,
                summary: format!("Found {} collaboration thread(s)", items.len()),
                result_json: json!({
                    "space_id": space_id,
                    "threads": items,
                }),
            })
        })
    }
}

// ============================================================================
// 14. refinery_search_chunks (ReadOnly)
// ============================================================================

pub(super) struct RefinerySearchChunksTool {
    refinery: Arc<RefineryService>,
}

impl RefinerySearchChunksTool {
    pub(super) const fn new(refinery: Arc<RefineryService>) -> Self {
        Self { refinery }
    }
}

impl ToolHandler for RefinerySearchChunksTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "refinery_search_chunks".to_string(),
            module_id: "refinery".to_string(),
            description:
                "Search layout-aware refined document chunks with page and bounding-box provenance within the current space."
                    .to_string(),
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
        let refinery = Arc::clone(&self.refinery);
        Box::pin(async move {
            let query = args
                .get("query")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "refinery_search_chunks requires a non-empty 'query' string".into(),
                    )
                })?;
            let limit = args
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(DEFAULT_TOOL_LIMIT);

            let hits = refinery
                .search_chunks(principal, Some(space_id), query, limit)
                .await?;
            let mut items = Vec::with_capacity(hits.len());
            for hit in &hits {
                let uri = FdbUri::new(
                    hit.chunk.space_id,
                    "refinery",
                    "chunk",
                    hit.chunk.id.to_string(),
                    None,
                )?
                .to_string();
                items.push(json!({
                    "uri": uri,
                    "chunk_id": hit.chunk.id,
                    "refinery_doc_id": hit.chunk.refinery_doc_id,
                    "source_uri": hit.chunk.source_uri,
                    "document_title": hit.document_title,
                    "page_no": hit.chunk.page_no,
                    "heading_path": hit.chunk.heading_path,
                    "bbox": hit.chunk.bbox,
                    "snippet": hit.snippet,
                    "rank": hit.rank,
                }));
            }

            Ok(ToolExecutionOutput {
                tool_name: "refinery_search_chunks".to_string(),
                ok: true,
                summary: format!("Found {} refined document chunk(s)", items.len()),
                result_json: json!({
                    "query": query,
                    "hits": items,
                }),
            })
        })
    }
}
