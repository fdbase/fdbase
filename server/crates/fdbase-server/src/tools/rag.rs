//! Built-in Hybrid Semantic Retrieval (RAG) read-only agent tool wired in `fdbase-server`.

use std::sync::Arc;

use fdbase_ext::{BoxFuture, FdbUri, ToolHandler};
use fdbase_mod_rag::{RagService, sanitize_rag_text};
use fdbase_proto::dto::rag::RagSearchRequest;
use fdbase_proto::{
    AppError, Principal, RagSearchStrategy, SpaceId, ToolDescriptor, ToolExecutionOutput,
    ToolRiskLevel,
};
use serde_json::{Value, json};

fn parse_optional_strategy(args: &Value) -> Result<Option<RagSearchStrategy>, AppError> {
    match args.get("strategy") {
        Some(v) if !v.is_null() => {
            let parsed = serde_json::from_value::<RagSearchStrategy>(v.clone())
                .map_err(|err| AppError::BadRequest(format!("invalid 'strategy': {err}")))?;
            Ok(Some(parsed))
        }
        _ => Ok(None),
    }
}

// ============================================================================
// 15. rag_search (ReadOnly)
// ============================================================================

pub(super) struct RagSearchTool {
    rag: Arc<RagService>,
}

impl RagSearchTool {
    pub(super) const fn new(rag: Arc<RagService>) -> Self {
        Self { rag }
    }
}

impl ToolHandler for RagSearchTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "rag_search".to_string(),
            module_id: "rag".to_string(),
            description: "Run hybrid semantic + lexical (RRF) retrieval across indexed RAG document chunks within the current space."
                .to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "required": ["query"],
                "properties": {
                    "query": { "type": "string", "description": "Search query string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100 },
                    "strategy": { "type": "string", "enum": ["hybrid", "lexical", "vector"] }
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
        let rag = Arc::clone(&self.rag);
        Box::pin(async move {
            let query = args
                .get("query")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest("rag_search requires a non-empty 'query' string".into())
                })?;
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok());
            let strategy = parse_optional_strategy(&args)?;

            let response = rag
                .search(
                    principal,
                    RagSearchRequest {
                        space_id: Some(space_id),
                        query: query.to_string(),
                        query_vector: None,
                        limit,
                        strategy,
                    },
                )
                .await?;

            let mut items = Vec::with_capacity(response.hits.len());
            for hit in &response.hits {
                let uri = FdbUri::new(
                    hit.space_id,
                    "rag",
                    "rag_chunk",
                    hit.chunk_id.to_string(),
                    None,
                )?
                .to_string();
                let safe_heading_path: Vec<String> = hit
                    .heading_path
                    .iter()
                    .map(|h| sanitize_rag_text(h))
                    .collect();
                items.push(json!({
                    "uri": uri,
                    "chunk_id": hit.chunk_id,
                    "rag_doc_id": hit.rag_doc_id,
                    "source_uri": sanitize_rag_text(&hit.source_uri),
                    "document_title": sanitize_rag_text(&hit.document_title),
                    "heading_path": safe_heading_path,
                    "page_no": hit.page_no,
                    "rrf_score": hit.rrf_score,
                    "lexical_score": hit.lexical_score,
                    "vector_score": hit.vector_score,
                    "snippet": sanitize_rag_text(&hit.snippet),
                }));
            }

            Ok(ToolExecutionOutput {
                tool_name: "rag_search".to_string(),
                ok: true,
                summary: format!("Found {} RAG chunk hit(s)", items.len()),
                result_json: json!({
                    "mode": response.mode,
                    "strategy": response.strategy,
                    "query": response.query,
                    "hits": items,
                }),
            })
        })
    }
}
