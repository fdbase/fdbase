//! W28 Controlled Workspace Knowledge Flow Pipeline
//! (`POST /api/v1/spaces/{space_id}/workspace/knowledge-flow`).

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::routing::post;
use axum::{Json, Router};
use fdbase_mod_tables::StrongFieldType;
use fdbase_proto::dto::canvases::{
    CanvasLayout, CanvasScopeType, CanvasWidget, UpdateCanvasRequest, WidgetAppearance,
    WidgetPosition, WidgetSize,
};
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::kb::CreateDocumentRequest;
use fdbase_proto::dto::plugins::{CORE_PLUGIN_TABLES, CORE_PLUGIN_WORKSPACE};
use fdbase_proto::dto::tables::{CreateRecordRequest, QueryRecordsRequest, TableFieldView};
use fdbase_proto::dto::workspace::{CreateWorkspaceNodeRequest, WorkspaceNode};
use fdbase_proto::{
    AppError, DocumentId, ErrorBody, FieldType, Principal, RecordId, SpaceId, SpaceRole, TableId,
    WorkspaceNodeId,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::bot_trigger_scheduler::fire_bot_event_triggers_async;
use crate::error::ApiResult;
use crate::state::{AppState, RuntimeServices};

const MAX_EXCERPT_CHARS: usize = 280;
const MAX_HIGHLIGHTS: usize = 5;
const fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceKnowledgeFlowRequest {
    pub source_node_id: WorkspaceNodeId,
    #[serde(default)]
    pub target_table_id: Option<TableId>,
    #[serde(default = "default_true")]
    pub create_summary_page: bool,
    #[serde(default)]
    pub pin_to_home: bool,
    #[serde(default)]
    pub hitl_approved: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum KnowledgeFlowStatus {
    PendingApproval,
    Completed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SourceExtractionSummary {
    pub source_node_id: WorkspaceNodeId,
    pub node_kind: String,
    pub title: String,
    pub target_uri: String,
    pub chunk_count: usize,
    pub excerpt: String,
    pub highlights: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SummaryPageProposal {
    pub title: String,
    pub embed_block: String,
    pub outline_markdown: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct HomeBentoWidgetProposal {
    pub widget: CanvasWidget,
    pub pinned: bool,
    pub canvas_id: Option<Uuid>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct KnowledgeFlowPlan {
    pub extraction: SourceExtractionSummary,
    pub proposed_table_id: Option<TableId>,
    pub proposed_rows: Vec<Value>,
    pub summary_page: Option<SummaryPageProposal>,
    pub home_widget: Option<HomeBentoWidgetProposal>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct KnowledgeFlowExecutionResult {
    pub inserted_record_ids: Vec<RecordId>,
    pub created_page_id: Option<DocumentId>,
    pub created_page_node_id: Option<WorkspaceNodeId>,
    pub pinned_canvas_id: Option<Uuid>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceKnowledgeFlowResponse {
    pub status: KnowledgeFlowStatus,
    pub space_id: SpaceId,
    pub plan: KnowledgeFlowPlan,
    pub execution: Option<KnowledgeFlowExecutionResult>,
}

/// Mounts `POST /api/v1/spaces/{space_id}/workspace/knowledge-flow`.
pub fn router() -> Router<AppState> {
    Router::new().route(
        "/api/v1/spaces/{space_id}/workspace/knowledge-flow",
        post(run_workspace_knowledge_flow),
    )
}

#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/workspace/knowledge-flow",
    tag = "Workspace",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = WorkspaceKnowledgeFlowRequest,
    responses(
        (status = 200, description = "HITL preview or completed receipt", body = WorkspaceKnowledgeFlowResponse),
        (status = 400, description = "Invalid request", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Not found", body = ErrorBody)
    )
)]
pub async fn run_workspace_knowledge_flow(
    State(state): State<AppState>,
    AuthPrincipal(p): AuthPrincipal,
    Path(sid): Path<SpaceId>,
    Json(req): Json<WorkspaceKnowledgeFlowRequest>,
) -> ApiResult<Json<WorkspaceKnowledgeFlowResponse>> {
    let svc = state.require_services()?;
    svc.core
        .plugins
        .require_plugin_enabled(p.org_id, Some(sid), CORE_PLUGIN_WORKSPACE)
        .await?;
    let role = if req.hitl_approved {
        SpaceRole::Editor
    } else {
        SpaceRole::Viewer
    };
    svc.core.spaces.require_space_access(&p, sid, role).await?;
    let nodes = svc.core.workspace.list_nodes(&p, sid).await?.nodes;
    let src = nodes
        .into_iter()
        .find(|n| n.id == req.source_node_id)
        .ok_or_else(|| {
            AppError::NotFound(format!("node '{}' not in '{sid}'", req.source_node_id))
        })?;

    let ext = inspect_source(svc, &p, &src).await?;
    let fields = match req.target_table_id {
        Some(tid) => {
            svc.core
                .plugins
                .require_plugin_enabled(p.org_id, Some(sid), CORE_PLUGIN_TABLES)
                .await?;
            let d = svc.tables.get_table(&p, tid).await?;
            if d.table.space_id != sid {
                return Err(AppError::BadRequest(format!("table '{tid}' outside '{sid}'")).into());
            }
            Some(d.fields)
        }
        None => None,
    };
    let mut plan = assemble_plan(sid, &req, ext, fields.as_deref());

    let (status, execution) = if !req.hitl_approved {
        (KnowledgeFlowStatus::PendingApproval, None)
    } else {
        let exec = execute_plan(svc, &p, sid, &src, &mut plan).await?;
        let tid = req.source_node_id.to_string();
        let meta = json!({
            "source_node_id": req.source_node_id,
            "target_table_id": req.target_table_id,
            "inserted_records": exec.inserted_record_ids.len(),
            "created_page_id": exec.created_page_id,
            "pinned_canvas_id": exec.pinned_canvas_id,
        });
        let _ = svc
            .core
            .audit
            .record(
                p.org_id,
                Some(sid),
                Some(p.user_id),
                "workspace.knowledge_flow.execute",
                "workspace_node",
                Some(&tid),
                meta,
                None,
            )
            .await;
        (KnowledgeFlowStatus::Completed, Some(exec))
    };
    Ok(Json(WorkspaceKnowledgeFlowResponse {
        status,
        space_id: sid,
        plan,
        execution,
    }))
}

async fn execute_plan(
    svc: &Arc<RuntimeServices>,
    p: &Principal,
    sid: SpaceId,
    src: &WorkspaceNode,
    plan: &mut KnowledgeFlowPlan,
) -> Result<KnowledgeFlowExecutionResult, AppError> {
    let mut inserted_record_ids = Vec::new();
    if let Some(tid) = plan.proposed_table_id {
        svc.core
            .plugins
            .require_plugin_enabled(p.org_id, Some(sid), CORE_PLUGIN_TABLES)
            .await?;
        for row in &plan.proposed_rows {
            let r = CreateRecordRequest {
                data: row.clone(),
                body_markdown: Some(plan.extraction.excerpt.clone()),
                parent_record_id: None,
            };
            let created = svc.tables.create_record(p, tid, r).await?;
            svc.core.events.publish(SystemEvent::TableUpdated {
                org_id: p.org_id,
                space_id: sid,
                table_id: tid,
                action: "record_created".to_string(),
                record_id: Some(created.id),
                field_id: None,
            });
            inserted_record_ids.push(created.id);
        }
        if !inserted_record_ids.is_empty() {
            fire_bot_event_triggers_async(
                Arc::clone(svc),
                p.clone(),
                sid,
                "table.row_created",
                format!(
                    "Workspace knowledge flow inserted {} row(s) into table '{}'",
                    inserted_record_ids.len(),
                    tid
                ),
            );
        }
    }

    let (mut created_page_id, mut created_page_node_id) = (None, None);
    if let Some(ref pg) = plan.summary_page {
        svc.core
            .plugins
            .require_plugin_enabled(p.org_id, Some(sid), CORE_PLUGIN_WORKSPACE)
            .await?;
        let d = CreateDocumentRequest {
            space_id: sid,
            folder_id: None,
            title: pg.title.clone(),
            content_md: Some(pg.outline_markdown.clone()),
        };
        let doc = svc.kb.create_document(p, d).await?;
        created_page_id = Some(doc.id);
        let n = CreateWorkspaceNodeRequest {
            parent_id: src.parent_id,
            position: Some(src.position + 0.5),
            provider_plugin: CORE_PLUGIN_WORKSPACE.to_string(),
            node_kind: "page".to_string(),
            target_uri: format!("fdb://{sid}/page/{}", doc.id),
            title_cache: Some(doc.title),
            icon: Some("file-text".to_string()),
            cover_url: None,
            cover_position: None,
        };
        created_page_node_id = svc
            .core
            .workspace
            .create_node(p, sid, n)
            .await
            .ok()
            .map(|x| x.id);
    }

    let mut pinned_canvas_id = None;
    if let Some(ref mut hw) = plan.home_widget
        && let Some((cid, placed)) = try_pin_home(svc, p, sid, hw.widget.clone()).await
    {
        (hw.widget, hw.pinned, hw.canvas_id, pinned_canvas_id) =
            (placed, true, Some(cid), Some(cid));
    }

    Ok(KnowledgeFlowExecutionResult {
        inserted_record_ids,
        created_page_id,
        created_page_node_id,
        pinned_canvas_id,
    })
}

async fn inspect_source(
    svc: &RuntimeServices,
    p: &Principal,
    src: &WorkspaceNode,
) -> Result<SourceExtractionSummary, AppError> {
    let (mut segs, mut title, mut chunks) = (Vec::new(), src.title_cache.trim().to_string(), 0);
    let kind = src.node_kind.as_str();

    if matches!(kind, "page" | "file")
        && let Some(u) = extract_uuid_from_uri(
            &src.target_uri,
            &["page", "pages", "doc", "kb", "file", "files"],
        )
    {
        let doc_id = DocumentId::from_uuid(u);
        if let Ok(doc) = svc.kb.get_document(p, doc_id).await {
            if doc.space_id != src.space_id {
                return Err(AppError::Forbidden(format!(
                    "source document '{doc_id}' does not belong to space '{}'",
                    src.space_id
                )));
            }
            if !doc.title.trim().is_empty() {
                title = doc.title;
            }
            if !doc.content_md.trim().is_empty() {
                segs.push(doc.content_md);
            }
        }
    } else if kind == "table"
        && let Some(u) = extract_uuid_from_uri(&src.target_uri, &["table", "tables"])
    {
        svc.core
            .plugins
            .require_plugin_enabled(p.org_id, Some(src.space_id), CORE_PLUGIN_TABLES)
            .await?;
        let tid = TableId::from_uuid(u);
        if let Ok(d) = svc.tables.get_table(p, tid).await {
            if d.table.space_id != src.space_id {
                return Err(AppError::Forbidden(format!(
                    "source table '{tid}' does not belong to space '{}'",
                    src.space_id
                )));
            }
            if !d.table.name.trim().is_empty() {
                title = d.table.name;
            }
            let q = QueryRecordsRequest {
                limit: Some(20),
                ..Default::default()
            };
            if let Ok(res) = svc.tables.query_records(p, tid, q).await {
                chunks = res.records.len();
                for obj in res
                    .records
                    .iter()
                    .take(MAX_HIGHLIGHTS)
                    .filter_map(|r| r.data.as_object())
                {
                    let s: Vec<String> = obj
                        .iter()
                        .filter(|(_, v)| !v.is_null())
                        .take(3)
                        .map(|(k, v)| format!("{k}: {v}"))
                        .collect();
                    if !s.is_empty() {
                        segs.push(s.join(" | "));
                    }
                }
            }
        }
    }

    if title.is_empty() {
        title = format!("Workspace {kind}");
    }
    Ok(build_extraction_summary(
        src.id,
        kind,
        title,
        src.target_uri.clone(),
        chunks,
        &segs,
    ))
}

async fn try_pin_home(
    svc: &RuntimeServices,
    p: &Principal,
    sid: SpaceId,
    w: CanvasWidget,
) -> Option<(Uuid, CanvasWidget)> {
    let canvas = svc
        .canvases
        .list_canvases(p, sid, CanvasScopeType::Home, None)
        .await
        .ok()?
        .canvases
        .into_iter()
        .next()?;
    let (layout, placed) = append_widget_to_layout(&canvas.layout, w)?;
    let req = UpdateCanvasRequest {
        title: None,
        layout,
        expected_revision: Some(canvas.revision),
        publish_space_default: None,
    };
    Some((
        svc.canvases.update_canvas(p, canvas.id, req).await.ok()?.id,
        placed,
    ))
}

#[must_use]
pub fn assemble_plan(
    sid: SpaceId,
    req: &WorkspaceKnowledgeFlowRequest,
    ext: SourceExtractionSummary,
    fields: Option<&[TableFieldView]>,
) -> KnowledgeFlowPlan {
    let proposed_rows = build_proposed_table_rows(fields, &ext);
    let summary_page = req
        .create_summary_page
        .then(|| build_summary_page_proposal(sid, &ext, req.target_table_id, &proposed_rows));
    let home_widget = req.pin_to_home.then(|| HomeBentoWidgetProposal {
        widget: build_home_bento_widget(&ext, req.target_table_id, summary_page.as_ref(), 0),
        pinned: false,
        canvas_id: None,
    });
    KnowledgeFlowPlan {
        extraction: ext,
        proposed_table_id: req.target_table_id,
        proposed_rows,
        summary_page,
        home_widget,
    }
}

#[must_use]
pub fn extract_uuid_from_uri(uri: &str, prefixes: &[&str]) -> Option<Uuid> {
    let base = uri.split(['?', '#']).next().unwrap_or(uri);
    let segs: Vec<&str> = base.split('/').filter(|s| !s.trim().is_empty()).collect();
    for pair in segs.windows(2) {
        if let [p, c] = pair
            && prefixes.iter().any(|k| k.eq_ignore_ascii_case(p))
            && let Ok(id) = Uuid::parse_str(c)
        {
            return Some(id);
        }
    }
    segs.last().and_then(|s| Uuid::parse_str(s).ok())
}

#[must_use]
pub fn build_extraction_summary(
    source_node_id: WorkspaceNodeId,
    node_kind: &str,
    title: String,
    target_uri: String,
    chunk_count: usize,
    raw_segments: &[String],
) -> SourceExtractionSummary {
    let mut highlights = Vec::new();
    for line in raw_segments.iter().flat_map(|s| s.lines()) {
        let c = line.trim().trim_start_matches(['#', '-', '*', ' ']).trim();
        if c.is_empty() || c.starts_with("```") {
            continue;
        }
        let item = truncate_chars(c, 120);
        if !highlights.contains(&item) {
            highlights.push(item);
        }
        if highlights.len() >= MAX_HIGHLIGHTS {
            break;
        }
    }
    let joined: Vec<&str> = raw_segments
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    let excerpt = if joined.is_empty() {
        format!("Extracted from {node_kind}: {title}")
    } else {
        truncate_chars(&joined.join(" ").replace('\n', " "), MAX_EXCERPT_CHARS)
    };
    SourceExtractionSummary {
        source_node_id,
        node_kind: node_kind.to_string(),
        title,
        target_uri,
        chunk_count,
        excerpt,
        highlights,
    }
}

#[must_use]
pub fn build_proposed_table_rows(
    fields: Option<&[TableFieldView]>,
    ext: &SourceExtractionSummary,
) -> Vec<Value> {
    let Some(schema) = fields else {
        return vec![
            json!({ "title": ext.title, "source_uri": ext.target_uri, "node_kind": ext.node_kind, "summary": ext.excerpt }),
        ];
    };
    let (mut row, mut primary) = (Map::new(), false);
    for f in schema
        .iter()
        .filter(|f| !StrongFieldType::from_field(f).is_computed())
    {
        let (k, n) = (f.key.to_ascii_lowercase(), f.name.to_ascii_lowercase());
        let is_title =
            matches!(k.as_str(), "title" | "name") || n.contains("title") || n.contains("标题");
        let is_summary =
            k.contains("summary") || k.contains("note") || k.contains("desc") || n.contains("摘要");
        let is_source = k.contains("source") || k.contains("uri") || k.contains("ref");
        let val = match f.field_type {
            FieldType::Text if is_title || (f.required && !is_summary && !is_source) => {
                primary = true;
                Some(Value::String(ext.title.clone()))
            }
            FieldType::Text if is_summary => Some(Value::String(ext.excerpt.clone())),
            FieldType::Text if is_source => Some(Value::String(ext.target_uri.clone())),
            FieldType::Number if f.required => Some(Value::from(ext.chunk_count as i64)),
            FieldType::Boolean if f.required => Some(Value::Bool(true)),
            FieldType::Date if f.required => Some(Value::String(
                chrono::Utc::now().format("%Y-%m-%d").to_string(),
            )),
            FieldType::Select if f.required => {
                fdbase_mod_tables::extract_select_options(&f.options_json)
                    .first()
                    .map(|o| Value::String(o.label.clone()))
            }
            _ => None,
        };
        if let Some(v) = val {
            row.insert(f.key.clone(), v);
        }
    }
    if !primary
        && let Some(first) = schema.iter().find(|f| {
            f.field_type == FieldType::Text && !StrongFieldType::from_field(f).is_computed()
        })
    {
        row.insert(first.key.clone(), Value::String(ext.title.clone()));
    }
    vec![Value::Object(row)]
}

#[must_use]
pub fn build_summary_page_proposal(
    sid: SpaceId,
    ext: &SourceExtractionSummary,
    tid: Option<TableId>,
    rows: &[Value],
) -> SummaryPageProposal {
    let title = format!("Summary: {}", ext.title);
    let payload = tid.map_or_else(
        || json!({ "kind": ext.node_kind, "source_uri": ext.target_uri, "space_id": sid, "title": ext.title }),
        |t| json!({ "kind": "table", "table_id": t, "space_id": sid, "view_mode": "grid", "title": format!("{} Records", ext.title) }),
    );
    let embed_json = serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".to_string());
    let embed_block = format!("```fdb-embed\n{embed_json}\n```");
    let bullets = if ext.highlights.is_empty() {
        format!("- {}\n", ext.excerpt)
    } else {
        ext.highlights.iter().map(|h| format!("- {h}\n")).collect()
    };
    let outline_markdown = format!(
        "# {title}\n\n> Source: `{}`\n\n## Highlights\n\n{bullets}\n## Embedded Live View ({} row(s) synced)\n\n{embed_block}\n",
        ext.target_uri,
        rows.len()
    );
    SummaryPageProposal {
        title,
        embed_block,
        outline_markdown,
    }
}

#[must_use]
pub fn build_home_bento_widget(
    ext: &SourceExtractionSummary,
    tid: Option<TableId>,
    page: Option<&SummaryPageProposal>,
    row: u32,
) -> CanvasWidget {
    let short = &Uuid::new_v4().simple().to_string()[..8];
    let md = page.map_or_else(|| ext.excerpt.clone(), |p| p.outline_markdown.clone());
    let (wtype, size, suffix, config) = match tid {
        Some(t) => (
            "table_list",
            WidgetSize::S2x2,
            "Table",
            json!({ "table_id": t, "limit": 8 }),
        ),
        None => (
            "markdown_note",
            WidgetSize::S2x1,
            "Summary",
            json!({ "markdown": md, "source_uri": ext.target_uri }),
        ),
    };
    CanvasWidget {
        id: format!("w_flow_{short}"),
        provider: "builtin".to_string(),
        widget_type: wtype.to_string(),
        size,
        pos: WidgetPosition { col: 0, row },
        title: truncate_chars(&format!("{} · {suffix}", ext.title), 60),
        appearance: WidgetAppearance::default(),
        config,
        spec: json!({}),
    }
}

#[must_use]
pub fn append_widget_to_layout(
    layout: &CanvasLayout,
    mut w: CanvasWidget,
) -> Option<(CanvasLayout, CanvasWidget)> {
    if layout.widgets.len() >= 32 {
        return None;
    }
    let next_row = layout
        .widgets
        .iter()
        .map(|x| x.pos.row.saturating_add(x.size.rows()))
        .max()
        .unwrap_or(0);
    w.pos = WidgetPosition {
        col: 0,
        row: next_row,
    };
    let mut updated = layout.clone();
    updated.widgets.push(w.clone());
    Some((updated, w))
}

fn truncate_chars(raw: &str, max: usize) -> String {
    let mut it = raw.chars();
    let taken: String = it.by_ref().take(max).collect();
    if it.next().is_some() {
        format!("{taken}…")
    } else {
        taken
    }
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::{FieldId, OrgId};

    use super::*;

    fn mk_field(key: &str, name: &str, ft: FieldType, req: bool, opts: Value) -> TableFieldView {
        TableFieldView {
            id: FieldId::new(),
            table_id: TableId::new(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            key: key.to_string(),
            name: name.to_string(),
            field_type: ft,
            required: req,
            options_json: opts,
            position: 0,
            width_px: 180,
            created_at: Utc::now(),
        }
    }

    #[test]
    fn extract_uuid_from_uri_supports_page_file_and_table_patterns() {
        let id = Uuid::new_v4();
        assert_eq!(
            extract_uuid_from_uri(&format!("fdb://s1/page/{id}?rev=2"), &["page"]),
            Some(id)
        );
        assert_eq!(
            extract_uuid_from_uri(&format!("fdb://s1/tables/{id}#grid"), &["tables"]),
            Some(id)
        );
        assert_eq!(
            extract_uuid_from_uri(&format!("fdb://kb/file/{id}"), &["file"]),
            Some(id)
        );
        assert_eq!(extract_uuid_from_uri("fdb://invalid/path", &["page"]), None);
    }

    #[test]
    fn hitl_preview_plan_maps_schema_skips_computed_and_builds_embed_and_widget() {
        let (sid, tid, nid) = (SpaceId::new(), TableId::new(), WorkspaceNodeId::new());
        let ext = build_extraction_summary(
            nid,
            "file",
            "Q2 Supplier Contract.pdf".to_string(),
            format!("fdb://{sid}/file/{}", Uuid::new_v4()),
            3,
            &["# Payment Terms\n- Net 30 invoice settlement\n- Annual cap $120,000".to_string()],
        );
        let schema = vec![
            mk_field("title", "Title", FieldType::Text, true, json!({})),
            mk_field("summary", "Summary", FieldType::Text, false, json!({})),
            mk_field("source_uri", "Source", FieldType::Text, false, json!({})),
            mk_field(
                "computed_total",
                "Computed",
                FieldType::Text,
                true,
                json!({ "semantic_type": "formula", "expression": "1 + 1" }),
            ),
        ];
        let req = WorkspaceKnowledgeFlowRequest {
            source_node_id: nid,
            target_table_id: Some(tid),
            create_summary_page: true,
            pin_to_home: true,
            hitl_approved: false,
        };

        let plan = assemble_plan(sid, &req, ext, Some(&schema));
        assert_eq!(plan.proposed_rows.len(), 1);
        assert_eq!(
            plan.proposed_rows[0]["title"],
            json!("Q2 Supplier Contract.pdf")
        );
        assert!(
            plan.proposed_rows[0]["summary"]
                .as_str()
                .is_some_and(|s| s.contains("Net 30"))
        );
        assert!(plan.proposed_rows[0].get("computed_total").is_none());
        assert!(
            plan.summary_page
                .as_ref()
                .is_some_and(|p| p.embed_block.contains("```fdb-embed")
                    && p.embed_block.contains(&tid.to_string()))
        );
        assert!(plan.home_widget.as_ref().is_some_and(|h| !h.pinned
            && h.widget.provider == "builtin"
            && h.widget.widget_type == "table_list"));
    }

    #[test]
    fn append_widget_to_layout_places_card_below_existing_widgets() {
        let existing = CanvasWidget {
            id: "w_existing".to_string(),
            provider: "builtin".to_string(),
            widget_type: "recent_docs".to_string(),
            size: WidgetSize::S2x2,
            pos: WidgetPosition { col: 0, row: 1 },
            title: "Recent".to_string(),
            appearance: WidgetAppearance::default(),
            config: json!({}),
            spec: json!({}),
        };
        let layout = CanvasLayout {
            schema_version: 1,
            columns: 4,
            widgets: vec![existing],
        };
        let ext = build_extraction_summary(
            WorkspaceNodeId::new(),
            "page",
            "Design Spec".to_string(),
            "fdb://s/page/1".to_string(),
            0,
            &[],
        );
        let placed = append_widget_to_layout(&layout, build_home_bento_widget(&ext, None, None, 0));
        assert!(placed.is_some());
        if let Some((next_layout, placed_widget)) = placed {
            assert_eq!(next_layout.widgets.len(), 2);
            assert_eq!(placed_widget.pos.row, 3);
            assert_eq!(placed_widget.widget_type, "markdown_note");
        }
    }
}
