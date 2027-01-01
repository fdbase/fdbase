//! Built-in Unified Knowledge Workspace (`core.workspace`) agent tools wired in `fdbase-server`.
//!
//! Exposes `workspace_list` (`ReadOnly`), `workspace_create_page` (`WriteRequiresApproval`),
//! and `workspace_update_page` (`WriteRequiresApproval`) under `module_id: "workspace"`.

use std::str::FromStr;
use std::sync::Arc;

use fdbase_core::CoreServices;
use fdbase_ext::{BoxFuture, ToolHandler};
use fdbase_mod_kb::KbService;
use fdbase_proto::dto::kb::{CreateDocumentRequest, UpdateDocumentRequest};
use fdbase_proto::dto::plugins::CORE_PLUGIN_WORKSPACE;
use fdbase_proto::{
    AppError, DocumentId, Principal, SpaceId, SpaceRole, ToolDescriptor, ToolExecutionOutput,
    ToolRiskLevel, WorkspaceNodeId,
};
use serde_json::{Value, json};

fn parse_optional_node_id(args: &Value, key: &str) -> Result<Option<WorkspaceNodeId>, AppError> {
    match args.get(key).and_then(Value::as_str) {
        Some(raw) if !raw.trim().is_empty() => WorkspaceNodeId::from_str(raw.trim())
            .map(Some)
            .map_err(|err| AppError::BadRequest(format!("invalid {key}: {err}"))),
        _ => Ok(None),
    }
}

async fn require_workspace_editor(
    core: &CoreServices,
    principal: &Principal,
    space_id: SpaceId,
) -> Result<(), AppError> {
    core.plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_WORKSPACE)
        .await?;
    core.spaces
        .require_space_access(principal, space_id, SpaceRole::Editor)
        .await
}

// ============================================================================
// 1. workspace_list (ReadOnly)
// ============================================================================

pub(super) struct WorkspaceListTool {
    core: Arc<CoreServices>,
}

impl WorkspaceListTool {
    pub(super) const fn new(core: Arc<CoreServices>) -> Self {
        Self { core }
    }
}

impl ToolHandler for WorkspaceListTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "workspace_list".to_string(),
            module_id: "workspace".to_string(),
            description: "List active workspace tree nodes with URIs, kinds, and titles in the current space.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "node_kind": { "type": "string", "description": "Optional node_kind filter (page, file, table, folder)" },
                    "parent_id": { "type": "string", "format": "uuid", "description": "Optional parent workspace node UUID filter" }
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
        let core = Arc::clone(&self.core);
        Box::pin(async move {
            let kind_filter = args
                .get("node_kind")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let parent_filter = parse_optional_node_id(&args, "parent_id")?;

            let resp = core.workspace.list_nodes(principal, space_id).await?;
            let items: Vec<Value> = resp
                .nodes
                .into_iter()
                .filter(|n| {
                    kind_filter
                        .as_deref()
                        .is_none_or(|k| n.node_kind.eq_ignore_ascii_case(k))
                        && parent_filter.is_none_or(|pid| n.parent_id == Some(pid))
                })
                .map(|n| {
                    json!({
                        "id": n.id,
                        "parent_id": n.parent_id,
                        "position": n.position,
                        "provider_plugin": n.provider_plugin,
                        "node_kind": n.node_kind,
                        "target_uri": n.target_uri,
                        "title": n.title_cache,
                        "icon": n.icon,
                        "is_pinned": n.is_pinned,
                    })
                })
                .collect();

            Ok(ToolExecutionOutput {
                tool_name: "workspace_list".to_string(),
                ok: true,
                summary: format!("Listed {} active workspace node(s)", items.len()),
                result_json: json!({ "space_id": space_id, "nodes": items }),
            })
        })
    }
}

// ============================================================================
// 2. workspace_create_page (WriteRequiresApproval)
// ============================================================================

pub(super) struct WorkspaceCreatePageTool {
    core: Arc<CoreServices>,
    kb: Arc<KbService>,
}

impl WorkspaceCreatePageTool {
    pub(super) const fn new(core: Arc<CoreServices>, kb: Arc<KbService>) -> Self {
        Self { core, kb }
    }
}

impl ToolHandler for WorkspaceCreatePageTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "workspace_create_page".to_string(),
            module_id: "workspace".to_string(),
            description: "Create a Markdown page in the current workspace and register its tree node (requires HITL approval).".to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["title"],
                "properties": {
                    "title": { "type": "string" },
                    "content_md": { "type": "string" },
                    "parent_id": { "type": "string", "format": "uuid" },
                    "icon": { "type": "string" }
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
        let core = Arc::clone(&self.core);
        let kb = Arc::clone(&self.kb);
        Box::pin(async move {
            let title = args
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "workspace_create_page requires a non-empty 'title' string".into(),
                    )
                })?
                .to_string();
            let content_md = args
                .get("content_md")
                .and_then(Value::as_str)
                .map(str::to_string);
            let parent_id = parse_optional_node_id(&args, "parent_id")?;
            let icon = args
                .get("icon")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);

            require_workspace_editor(&core, principal, space_id).await?;
            let doc = kb
                .create_document(
                    principal,
                    CreateDocumentRequest {
                        space_id,
                        folder_id: None,
                        title,
                        content_md,
                    },
                )
                .await?;

            let node = match core
                .workspace
                .ensure_document_node(
                    principal,
                    space_id,
                    doc.id,
                    "page",
                    &doc.title,
                    icon.as_deref(),
                    parent_id,
                )
                .await
            {
                Ok(n) => n,
                Err(err) => {
                    let _ = kb.delete_document(principal, doc.id).await;
                    return Err(err);
                }
            };

            Ok(ToolExecutionOutput {
                tool_name: "workspace_create_page".to_string(),
                ok: true,
                summary: format!("Created workspace page '{}'", doc.title),
                result_json: json!({
                    "uri": node.target_uri,
                    "node_id": node.id,
                    "parent_id": node.parent_id,
                    "document_id": doc.id,
                    "title": doc.title,
                    "version": doc.version,
                }),
            })
        })
    }
}

// ============================================================================
// 3. workspace_update_page (WriteRequiresApproval)
// ============================================================================

pub(super) struct WorkspaceUpdatePageTool {
    core: Arc<CoreServices>,
    kb: Arc<KbService>,
}

impl WorkspaceUpdatePageTool {
    pub(super) const fn new(core: Arc<CoreServices>, kb: Arc<KbService>) -> Self {
        Self { core, kb }
    }
}

impl ToolHandler for WorkspaceUpdatePageTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "workspace_update_page".to_string(),
            module_id: "workspace".to_string(),
            description: "Update a workspace page's title and/or Markdown content with optional optimistic version check (requires HITL approval).".to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["document_id"],
                "properties": {
                    "document_id": { "type": "string", "format": "uuid" },
                    "title": { "type": "string" },
                    "content_md": { "type": "string" },
                    "expected_version": { "type": "integer", "minimum": 1 }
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
        let core = Arc::clone(&self.core);
        let kb = Arc::clone(&self.kb);
        Box::pin(async move {
            let doc_id_raw = args
                .get("document_id")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "workspace_update_page requires a 'document_id' UUID string".into(),
                    )
                })?;
            let doc_id = DocumentId::from_str(doc_id_raw.trim())
                .map_err(|err| AppError::BadRequest(format!("invalid document_id: {err}")))?;

            let title = args
                .get("title")
                .and_then(Value::as_str)
                .map(str::to_string);
            let content_md = args
                .get("content_md")
                .and_then(Value::as_str)
                .map(str::to_string);
            if title.is_none() && content_md.is_none() {
                return Err(AppError::BadRequest(
                    "workspace_update_page requires at least one of 'title' or 'content_md'".into(),
                ));
            }

            let expected_version = match args.get("expected_version") {
                Some(v) if !v.is_null() => {
                    let raw = v.as_i64().ok_or_else(|| {
                        AppError::BadRequest("'expected_version' must be a positive integer".into())
                    })?;
                    let parsed = i32::try_from(raw).ok().filter(|&n| n > 0).ok_or_else(|| {
                        AppError::BadRequest("'expected_version' must be a positive integer".into())
                    })?;
                    Some(parsed)
                }
                _ => None,
            };

            require_workspace_editor(&core, principal, space_id).await?;
            let existing = kb.get_document(principal, doc_id).await?;
            if existing.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "document '{doc_id}' does not belong to space '{space_id}'"
                )));
            }

            let updated = kb
                .update_document(
                    principal,
                    doc_id,
                    UpdateDocumentRequest {
                        title,
                        folder_id: None,
                        content_md,
                        expected_version,
                    },
                )
                .await?;
            core.workspace
                .sync_title_cache_for_document(
                    principal.org_id,
                    updated.space_id,
                    updated.id,
                    &updated.title,
                )
                .await?;

            Ok(ToolExecutionOutput {
                tool_name: "workspace_update_page".to_string(),
                ok: true,
                summary: format!(
                    "Updated workspace page '{}' (v{})",
                    updated.title, updated.version
                ),
                result_json: json!({
                    "uri": format!("fdb://{}/page/{}", updated.space_id, updated.id),
                    "document_id": updated.id,
                    "title": updated.title,
                    "version": updated.version,
                    "size_bytes": updated.size_bytes,
                }),
            })
        })
    }
}
