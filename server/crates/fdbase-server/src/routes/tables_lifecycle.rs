//! Workspace bidirectional lifecycle sync and single-record computed lookup helpers for `core.tables`.

use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::IntoResponse;
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::tables::{
    BulkImportRecordsRequest, BulkImportRecordsResponse, TableRecordView, TableSummary,
};
use fdbase_proto::{
    AppError, ErrorBody, Principal, RecordId, SpaceId, SpaceRole, TableId, WorkspaceNodeId,
};
use serde_json::json;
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
    services
        .tables
        .get_record(principal, table_id, record_id)
        .await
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
