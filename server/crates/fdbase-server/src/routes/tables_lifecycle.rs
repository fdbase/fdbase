//! Workspace bidirectional lifecycle sync and single-record computed lookup helpers for `core.tables`.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::IntoResponse;
use fdbase_mod_tables::{
    StrongFieldType, enrich_records_computed_fields, extract_relation_ids, parse_relation_options,
    parse_rollup_options,
};
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::tables::{
    BulkImportRecordsRequest, BulkImportRecordsResponse, TableFieldView, TableRecordView,
    TableSummary,
};
use fdbase_proto::{
    AppError, ErrorBody, Principal, RecordId, SpaceId, SpaceRole, TableId, UserId, WorkspaceNodeId,
};
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use super::{authorize_table_access, publish_table_updated};
use crate::auth::AuthPrincipal;
use crate::bot_trigger_scheduler::fire_bot_event_triggers_async;
use crate::error::ApiResult;
use crate::state::{AppState, RuntimeServices};

pub(super) async fn sync_workspace_table_nodes_metadata(
    services: &RuntimeServices,
    principal: &Principal,
    table: &TableSummary,
) {
    let singular = format!("%/table/{}", table.id);
    let plural = format!("%/tables/{}", table.id);
    let res = sqlx::query(
        "UPDATE workspace_nodes \
         SET title_cache = $1, icon = $2, updated_at = now() \
         WHERE org_id = $3 AND space_id = $4 AND node_kind = 'table' AND archived_at IS NULL \
           AND (target_uri LIKE $5 OR target_uri LIKE $6) \
         RETURNING id",
    )
    .bind(&table.name)
    .bind(&table.icon)
    .bind(principal.org_id.as_uuid())
    .bind(table.space_id.as_uuid())
    .bind(&singular)
    .bind(&plural)
    .fetch_all(services.core.db.pool())
    .await;

    match res {
        Ok(rows) => {
            for row in rows {
                if let Ok(nid) = row.try_get::<Uuid, _>("id") {
                    services
                        .core
                        .events
                        .publish(SystemEvent::WorkspaceTreeUpdated {
                            org_id: principal.org_id,
                            space_id: table.space_id,
                            action: "updated".to_string(),
                            node_id: Some(WorkspaceNodeId::from_uuid(nid)),
                        });
                }
            }
        }
        Err(err) => {
            tracing::warn!(
                table_id = %table.id,
                space_id = %table.space_id,
                error = %err,
                "failed syncing workspace_nodes metadata after table update"
            );
        }
    }
}

pub(super) async fn archive_workspace_table_nodes(
    services: &RuntimeServices,
    principal: &Principal,
    space_id: SpaceId,
    table_id: TableId,
) {
    let singular = format!("%/table/{table_id}");
    let plural = format!("%/tables/{table_id}");
    let pool = services.core.db.pool();
    let matching = sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM workspace_nodes \
         WHERE org_id = $1 AND space_id = $2 AND node_kind = 'table' AND archived_at IS NULL \
           AND (target_uri LIKE $3 OR target_uri LIKE $4)",
    )
    .bind(principal.org_id.as_uuid())
    .bind(space_id.as_uuid())
    .bind(&singular)
    .bind(&plural)
    .fetch_all(pool)
    .await;

    let node_ids = match matching {
        Ok(ids) if !ids.is_empty() => ids,
        Ok(_) => return,
        Err(err) => {
            tracing::warn!(
                %table_id,
                %space_id,
                error = %err,
                "failed locating workspace_nodes for deleted table"
            );
            return;
        }
    };

    if let Err(err) = sqlx::query(
        "UPDATE workspace_nodes SET parent_id = NULL, updated_at = now() \
         WHERE org_id = $1 AND space_id = $2 AND parent_id = ANY($3) AND archived_at IS NULL",
    )
    .bind(principal.org_id.as_uuid())
    .bind(space_id.as_uuid())
    .bind(&node_ids)
    .execute(pool)
    .await
    {
        tracing::warn!(%table_id, %space_id, error = %err, "failed promoting children of deleted table workspace nodes");
    }

    match sqlx::query(
        "UPDATE workspace_nodes SET archived_at = now(), updated_at = now() \
         WHERE org_id = $1 AND space_id = $2 AND id = ANY($3) AND archived_at IS NULL",
    )
    .bind(principal.org_id.as_uuid())
    .bind(space_id.as_uuid())
    .bind(&node_ids)
    .execute(pool)
    .await
    {
        Ok(res) if res.rows_affected() > 0 => {
            for nid in node_ids {
                services
                    .core
                    .events
                    .publish(SystemEvent::WorkspaceTreeUpdated {
                        org_id: principal.org_id,
                        space_id,
                        action: "archived".to_string(),
                        node_id: Some(WorkspaceNodeId::from_uuid(nid)),
                    });
            }
        }
        Ok(_) => {}
        Err(err) => {
            tracing::warn!(%table_id, %space_id, error = %err, "failed archiving workspace_nodes for deleted table");
        }
    }
}

pub(super) async fn fetch_single_record_enriched(
    services: &RuntimeServices,
    principal: &Principal,
    table_id: TableId,
    record_id: RecordId,
) -> Result<TableRecordView, AppError> {
    let detail = services.tables.get_table(principal, table_id).await?;
    let pool = services.tables.db().pool();
    let row = sqlx::query(
        "SELECT id, table_id, space_id, data_json, body_markdown, created_by, updated_by, created_at, updated_at \
         FROM table_records \
         WHERE id = $1 AND table_id = $2 AND org_id = $3 AND space_id = $4 \
         LIMIT 1",
    )
    .bind(record_id.as_uuid())
    .bind(table_id.as_uuid())
    .bind(principal.org_id.as_uuid())
    .bind(detail.table.space_id.as_uuid())
    .fetch_optional(pool)
    .await
    .map_err(|err| AppError::Internal(format!("failed loading table record '{record_id}': {err}")))?
    .ok_or_else(|| AppError::NotFound(format!("record '{record_id}' not found")))?;

    let created_by: Option<Uuid> = row
        .try_get("created_by")
        .map_err(|e| AppError::Internal(format!("failed reading created_by: {e}")))?;
    let updated_by: Option<Uuid> = row
        .try_get("updated_by")
        .map_err(|e| AppError::Internal(format!("failed reading updated_by: {e}")))?;
    let mut records = vec![TableRecordView {
        id: RecordId::from_uuid(
            row.try_get("id")
                .map_err(|e| AppError::Internal(format!("failed reading id: {e}")))?,
        ),
        table_id: TableId::from_uuid(
            row.try_get("table_id")
                .map_err(|e| AppError::Internal(format!("failed reading table_id: {e}")))?,
        ),
        space_id: SpaceId::from_uuid(
            row.try_get("space_id")
                .map_err(|e| AppError::Internal(format!("failed reading space_id: {e}")))?,
        ),
        data: row
            .try_get("data_json")
            .map_err(|e| AppError::Internal(format!("failed reading data_json: {e}")))?,
        body_markdown: row
            .try_get("body_markdown")
            .map_err(|e| AppError::Internal(format!("failed reading body_markdown: {e}")))?,
        created_by: created_by.map(UserId::from_uuid),
        updated_by: updated_by.map(UserId::from_uuid),
        created_at: row
            .try_get("created_at")
            .map_err(|e| AppError::Internal(format!("failed reading created_at: {e}")))?,
        updated_at: row
            .try_get("updated_at")
            .map_err(|e| AppError::Internal(format!("failed reading updated_at: {e}")))?,
    }];

    if detail
        .fields
        .iter()
        .any(|f| StrongFieldType::from_field(f).is_computed())
    {
        let fields_by_key: HashMap<&str, &TableFieldView> =
            detail.fields.iter().map(|f| (f.key.as_str(), f)).collect();
        let mut target_ids: HashMap<String, HashSet<Uuid>> = HashMap::new();
        for field in &detail.fields {
            if StrongFieldType::from_field(field) != StrongFieldType::Rollup {
                continue;
            }
            let Ok(rollup_opts) = parse_rollup_options(&field.options_json) else {
                continue;
            };
            let Some(rel_field) = fields_by_key.get(rollup_opts.relation_field.as_str()) else {
                continue;
            };
            let Some(rel_opts) = parse_relation_options(&rel_field.options_json) else {
                continue;
            };
            if let Some(cell) = records[0].data.get(&rollup_opts.relation_field) {
                let entry = target_ids
                    .entry(rel_opts.target_table_id.clone())
                    .or_default();
                for raw in extract_relation_ids(cell) {
                    if let Ok(u) = Uuid::parse_str(&raw) {
                        entry.insert(u);
                    }
                }
            }
        }
        let mut linked_context: HashMap<String, HashMap<String, Value>> = HashMap::new();
        for (target_raw, id_set) in target_ids {
            if id_set.is_empty() {
                continue;
            }
            let Ok(target_uuid) = Uuid::parse_str(&target_raw) else {
                continue;
            };
            let ids: Vec<Uuid> = id_set.into_iter().collect();
            if let Ok(rows) = sqlx::query(
                "SELECT id, data_json FROM table_records \
                 WHERE table_id = $1 AND org_id = $2 AND space_id = $3 AND id = ANY($4)",
            )
            .bind(target_uuid)
            .bind(principal.org_id.as_uuid())
            .bind(detail.table.space_id.as_uuid())
            .bind(&ids)
            .fetch_all(pool)
            .await
            {
                let mut map = HashMap::with_capacity(rows.len());
                for r in rows {
                    if let (Ok(rid), Ok(data)) = (
                        r.try_get::<Uuid, _>("id"),
                        r.try_get::<Value, _>("data_json"),
                    ) {
                        map.insert(rid.to_string(), data);
                    }
                }
                linked_context.insert(target_raw, map);
            }
        }
        enrich_records_computed_fields(&detail.fields, &mut records, &linked_context);
    }

    records
        .into_iter()
        .next()
        .ok_or_else(|| AppError::NotFound(format!("record '{record_id}' not found")))
}

/// Fetches a single record from a structured table with computed formula/rollup values.
#[utoipa::path(
    get,
    path = "/api/v1/tables/{id}/records/{record_id}",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(
        ("id" = TableId, Path, description = "Table ID"),
        ("record_id" = RecordId, Path, description = "Record ID")
    ),
    responses(
        (status = 200, description = "Single table record", body = TableRecordView),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table or record not found", body = ErrorBody)
    )
)]
pub async fn get_record(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, record_id)): Path<(TableId, RecordId)>,
) -> ApiResult<Json<TableRecordView>> {
    let services = state.require_services()?;
    authorize_table_access(services, &principal, id, SpaceRole::Viewer).await?;
    let record = fetch_single_record_enriched(services, &principal, id, record_id).await?;
    Ok(Json(record))
}

/// Exports all records in a structured table as RFC 4180 CSV.
#[utoipa::path(
    get,
    path = "/api/v1/tables/{id}/export.csv",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(("id" = TableId, Path, description = "Table ID")),
    responses(
        (status = 200, description = "CSV export", content_type = "text/csv; charset=utf-8"),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table not found or core.tables plugin disabled", body = ErrorBody)
    )
)]
pub async fn export_csv(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<TableId>,
) -> ApiResult<impl IntoResponse> {
    let services = state.require_services()?;
    authorize_table_access(services, &principal, id, SpaceRole::Viewer).await?;

    let (filename, csv) = services.tables.export_csv(&principal, id).await?;

    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/csv; charset=utf-8"),
    );
    let safe_name: String = filename
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if let Ok(disposition) = HeaderValue::from_str(&format!("attachment; filename=\"{safe_name}\""))
    {
        headers.insert(header::CONTENT_DISPOSITION, disposition);
    }

    Ok((headers, csv))
}

/// Atomically validates and bulk-imports up to 500 records into a structured table.
#[utoipa::path(
    post,
    path = "/api/v1/tables/{id}/records/import",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(("id" = TableId, Path, description = "Table ID")),
    request_body = BulkImportRecordsRequest,
    responses(
        (status = 201, description = "Records imported", body = BulkImportRecordsResponse),
        (status = 400, description = "Validation error or batch limit exceeded", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table not found or core.tables plugin disabled", body = ErrorBody)
    )
)]
pub async fn bulk_import_records(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<TableId>,
    Json(req): Json<BulkImportRecordsRequest>,
) -> ApiResult<(StatusCode, Json<BulkImportRecordsResponse>)> {
    let services = state.require_services()?;
    let existing = authorize_table_access(services, &principal, id, SpaceRole::Editor).await?;

    let res = services
        .tables
        .bulk_import_records(&principal, id, req)
        .await?;
    if res.inserted > 0 {
        publish_table_updated(
            services,
            &principal,
            existing.space_id,
            id,
            "records_imported",
            None,
            None,
        );
    }

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "tables.record.bulk_import",
            "data_table",
            Some(&target_id),
            json!({ "inserted": res.inserted }),
            None,
        )
        .await;

    if res.inserted > 0 {
        fire_bot_event_triggers_async(
            Arc::clone(services),
            principal,
            existing.space_id,
            "table.row_created",
            format!(
                "Table '{}' ({}) bulk imported {} row(s)",
                existing.name, id, res.inserted
            ),
        );
    }

    Ok((StatusCode::CREATED, Json(res)))
}
