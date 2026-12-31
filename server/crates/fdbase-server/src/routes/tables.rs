//! Structured Multi-Dimensional Tables HTTP routes:
//! table CRUD, typed field schema CRUD, record CRUD/query/bulk-import, and CSV export.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::IntoResponse;
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::plugins::CORE_PLUGIN_TABLES;
use fdbase_proto::dto::tables::{
    BulkImportRecordsRequest, BulkImportRecordsResponse, CreateFieldRequest, CreateRecordRequest,
    CreateTableRequest, QueryRecordsRequest, QueryRecordsResponse, TableAggregateRequest,
    TableAggregateResponse, TableDetail, TableFieldView, TableRecordView, TableSummary,
    UpdateFieldRequest, UpdateRecordRequest, UpdateTableRequest,
};
use std::sync::Arc;

use fdbase_proto::{
    AppError, ErrorBody, FieldId, Principal, RecordId, SpaceId, SpaceRole, TableId,
};
use serde::Deserialize;
use serde_json::json;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::bot_trigger_scheduler::fire_bot_event_triggers_async;
use crate::error::ApiResult;
use crate::state::{AppState, RuntimeServices};

/// Query parameters for `GET /api/v1/tables`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListTablesQuery {
    /// Optional space ID filter.
    pub space_id: Option<SpaceId>,
}

/// Query parameters for `GET /api/v1/tables/{id}/records`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct QueryRecordsParams {
    /// Optional full-row substring search query.
    pub q: Option<String>,
    /// Optional exact field key to filter by.
    pub filter_field: Option<String>,
    /// Optional exact field value to match when `filter_field` is provided.
    pub filter_value: Option<String>,
    /// Optional sort field (`created_at`, `updated_at`, or a schema field key).
    pub sort_field: Option<String>,
    /// Optional sort direction (`asc` or `desc`, default `desc`).
    pub sort_dir: Option<String>,
    /// Page size limit (1..=500, default 50).
    pub limit: Option<i64>,
    /// Pagination offset (default 0).
    pub offset: Option<i64>,
}

async fn authorize_table_access(
    services: &RuntimeServices,
    principal: &Principal,
    id: TableId,
    role: SpaceRole,
) -> Result<TableSummary, AppError> {
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_TABLES)
        .await?;
    let existing = services.tables.get_table_summary(principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_TABLES,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(principal, existing.space_id, role)
        .await?;
    Ok(existing)
}

/// Lists structured tables in the caller's organization, optionally filtered by space.
#[utoipa::path(
    get,
    path = "/api/v1/tables",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(ListTablesQuery),
    responses(
        (status = 200, description = "Structured tables list", body = [TableSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_tables(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListTablesQuery>,
) -> ApiResult<Json<Vec<TableSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, query.space_id, CORE_PLUGIN_TABLES)
        .await?;
    if let Some(space_id) = query.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
    }
    let mut tables = services
        .tables
        .list_tables(&principal, query.space_id)
        .await?;
    if query.space_id.is_none() {
        let disabled_spaces = services
            .core
            .plugins
            .disabled_space_ids(principal.org_id, CORE_PLUGIN_TABLES)
            .await?;
        if !disabled_spaces.is_empty() {
            tables.retain(|table| !disabled_spaces.contains(&table.space_id));
        }
    }
    Ok(Json(tables))
}

/// Creates a new structured table in a space.
#[utoipa::path(
    post,
    path = "/api/v1/tables",
    tag = "Tables",
    security(("bearer_auth" = [])),
    request_body = CreateTableRequest,
    responses(
        (status = 201, description = "Table created", body = TableDetail),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found", body = ErrorBody)
    )
)]
pub async fn create_table(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateTableRequest>,
) -> ApiResult<(StatusCode, Json<TableDetail>)> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(req.space_id), CORE_PLUGIN_TABLES)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, req.space_id, SpaceRole::Editor)
        .await?;

    let detail = services.tables.create_table(&principal, req).await?;

    let target_id = detail.table.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(detail.table.space_id),
            Some(principal.user_id),
            "tables.table.create",
            "data_table",
            Some(&target_id),
            json!({
                "name": detail.table.name,
                "slug": detail.table.slug,
                "field_count": detail.fields.len(),
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(detail)))
}

/// Fetches a structured table along with its ordered field schema.
#[utoipa::path(
    get,
    path = "/api/v1/tables/{id}",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(("id" = TableId, Path, description = "Table ID")),
    responses(
        (status = 200, description = "Table detail with fields", body = TableDetail),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table not found", body = ErrorBody)
    )
)]
pub async fn get_table(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<TableId>,
) -> ApiResult<Json<TableDetail>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_TABLES)
        .await?;
    let detail = services.tables.get_table(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(detail.table.space_id),
            CORE_PLUGIN_TABLES,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, detail.table.space_id, SpaceRole::Viewer)
        .await?;
    Ok(Json(detail))
}

/// Updates a structured table's metadata (name, description, icon).
#[utoipa::path(
    patch,
    path = "/api/v1/tables/{id}",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(("id" = TableId, Path, description = "Table ID")),
    request_body = UpdateTableRequest,
    responses(
        (status = 200, description = "Table updated", body = TableSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table not found", body = ErrorBody)
    )
)]
pub async fn update_table(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<TableId>,
    Json(req): Json<UpdateTableRequest>,
) -> ApiResult<Json<TableSummary>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_TABLES)
        .await?;
    let existing = services.tables.get_table_summary(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_TABLES,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;

    let updated = services.tables.update_table(&principal, id, req).await?;

    let target_id = updated.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(updated.space_id),
            Some(principal.user_id),
            "tables.table.update",
            "data_table",
            Some(&target_id),
            json!({ "name": updated.name }),
            None,
        )
        .await;

    Ok(Json(updated))
}

/// Deletes a structured table and all of its fields and records.
#[utoipa::path(
    delete,
    path = "/api/v1/tables/{id}",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(("id" = TableId, Path, description = "Table ID")),
    responses(
        (status = 204, description = "Table deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table not found", body = ErrorBody)
    )
)]
pub async fn delete_table(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<TableId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_TABLES)
        .await?;
    let existing = services.tables.get_table_summary(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_TABLES,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;

    services.tables.delete_table(&principal, id).await?;
    services.core.events.publish(SystemEvent::Removed {
        org_id: principal.org_id,
        space_id: Some(existing.space_id),
        resource_kind: "table".to_string(),
        resource_id: id.to_string(),
    });

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "tables.table.delete",
            "data_table",
            Some(&target_id),
            json!({ "name": existing.name, "slug": existing.slug }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

/// Adds a typed field to a structured table.
#[utoipa::path(
    post,
    path = "/api/v1/tables/{id}/fields",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(("id" = TableId, Path, description = "Table ID")),
    request_body = CreateFieldRequest,
    responses(
        (status = 201, description = "Field created", body = TableFieldView),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table not found", body = ErrorBody),
        (status = 409, description = "Duplicate field key", body = ErrorBody)
    )
)]
pub async fn create_field(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<TableId>,
    Json(req): Json<CreateFieldRequest>,
) -> ApiResult<(StatusCode, Json<TableFieldView>)> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_TABLES)
        .await?;
    let existing = services.tables.get_table_summary(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_TABLES,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;

    let field = services.tables.create_field(&principal, id, req).await?;

    let target_id = field.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "tables.field.create",
            "table_field",
            Some(&target_id),
            json!({
                "table_id": id,
                "key": field.key,
                "name": field.name,
                "field_type": field.field_type,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(field)))
}

/// Updates a table field's label, type, options, order, or column width.
#[utoipa::path(
    patch,
    path = "/api/v1/tables/{id}/fields/{field_id}",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(
        ("id" = TableId, Path, description = "Table ID"),
        ("field_id" = FieldId, Path, description = "Field ID")
    ),
    request_body = UpdateFieldRequest,
    responses(
        (status = 200, description = "Field updated", body = TableFieldView),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table or field not found", body = ErrorBody)
    )
)]
pub async fn update_field(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, field_id)): Path<(TableId, FieldId)>,
    Json(req): Json<UpdateFieldRequest>,
) -> ApiResult<Json<TableFieldView>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_TABLES)
        .await?;
    let existing = services.tables.get_table_summary(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_TABLES,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;

    let updated = services
        .tables
        .update_field(&principal, id, field_id, req)
        .await?;

    let target_id = updated.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "tables.field.update",
            "table_field",
            Some(&target_id),
            json!({
                "table_id": id,
                "key": updated.key,
                "name": updated.name,
            }),
            None,
        )
        .await;

    Ok(Json(updated))
}

/// Deletes a field from a structured table.
#[utoipa::path(
    delete,
    path = "/api/v1/tables/{id}/fields/{field_id}",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(
        ("id" = TableId, Path, description = "Table ID"),
        ("field_id" = FieldId, Path, description = "Field ID")
    ),
    responses(
        (status = 204, description = "Field deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table or field not found", body = ErrorBody)
    )
)]
pub async fn delete_field(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, field_id)): Path<(TableId, FieldId)>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_TABLES)
        .await?;
    let existing = services.tables.get_table_summary(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_TABLES,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;

    services
        .tables
        .delete_field(&principal, id, field_id)
        .await?;

    let target_id = field_id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "tables.field.delete",
            "table_field",
            Some(&target_id),
            json!({ "table_id": id }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

/// Queries records in a structured table with search, exact field filter, sorting, and pagination.
#[utoipa::path(
    get,
    path = "/api/v1/tables/{id}/records",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(
        ("id" = TableId, Path, description = "Table ID"),
        QueryRecordsParams
    ),
    responses(
        (status = 200, description = "Paginated records", body = QueryRecordsResponse),
        (status = 400, description = "Invalid filter or sort field", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table not found", body = ErrorBody)
    )
)]
pub async fn query_records(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<TableId>,
    Query(params): Query<QueryRecordsParams>,
) -> ApiResult<Json<QueryRecordsResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_TABLES)
        .await?;
    let existing = services.tables.get_table_summary(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_TABLES,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Viewer)
        .await?;

    let req = QueryRecordsRequest {
        q: params.q,
        filter_field: params.filter_field,
        filter_value: params.filter_value,
        sort_field: params.sort_field,
        sort_dir: params.sort_dir,
        limit: params.limit,
        offset: params.offset,
    };
    let res = services.tables.query_records(&principal, id, req).await?;
    Ok(Json(res))
}

/// Inserts a new validated record into a structured table.
#[utoipa::path(
    post,
    path = "/api/v1/tables/{id}/records",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(("id" = TableId, Path, description = "Table ID")),
    request_body = CreateRecordRequest,
    responses(
        (status = 201, description = "Record created", body = TableRecordView),
        (status = 400, description = "Validation error", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table not found", body = ErrorBody)
    )
)]
pub async fn create_record(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<TableId>,
    Json(req): Json<CreateRecordRequest>,
) -> ApiResult<(StatusCode, Json<TableRecordView>)> {
    let services = state.require_services()?;
    let existing = authorize_table_access(services, &principal, id, SpaceRole::Editor).await?;

    let record = services.tables.create_record(&principal, id, req).await?;

    let target_id = record.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "tables.record.create",
            "table_record",
            Some(&target_id),
            json!({ "table_id": id }),
            None,
        )
        .await;

    fire_bot_event_triggers_async(
        Arc::clone(services),
        principal,
        existing.space_id,
        "table.row_created",
        format!(
            "Table '{}' ({}) row created: {}",
            existing.name, id, record.id
        ),
    );

    Ok((StatusCode::CREATED, Json(record)))
}

/// Patch-merges validated cell updates onto an existing record.
#[utoipa::path(
    patch,
    path = "/api/v1/tables/{id}/records/{record_id}",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(
        ("id" = TableId, Path, description = "Table ID"),
        ("record_id" = RecordId, Path, description = "Record ID")
    ),
    request_body = UpdateRecordRequest,
    responses(
        (status = 200, description = "Record updated", body = TableRecordView),
        (status = 400, description = "Validation error", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table or record not found", body = ErrorBody)
    )
)]
pub async fn update_record(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, record_id)): Path<(TableId, RecordId)>,
    Json(req): Json<UpdateRecordRequest>,
) -> ApiResult<Json<TableRecordView>> {
    let services = state.require_services()?;
    let existing = authorize_table_access(services, &principal, id, SpaceRole::Editor).await?;

    let updated = services
        .tables
        .update_record(&principal, id, record_id, req)
        .await?;

    let target_id = updated.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "tables.record.update",
            "table_record",
            Some(&target_id),
            json!({ "table_id": id }),
            None,
        )
        .await;

    Ok(Json(updated))
}

/// Deletes a single record from a structured table.
#[utoipa::path(
    delete,
    path = "/api/v1/tables/{id}/records/{record_id}",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(
        ("id" = TableId, Path, description = "Table ID"),
        ("record_id" = RecordId, Path, description = "Record ID")
    ),
    responses(
        (status = 204, description = "Record deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table or record not found", body = ErrorBody)
    )
)]
pub async fn delete_record(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, record_id)): Path<(TableId, RecordId)>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    let existing = authorize_table_access(services, &principal, id, SpaceRole::Editor).await?;

    services
        .tables
        .delete_record(&principal, id, record_id)
        .await?;

    let target_id = record_id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "tables.record.delete",
            "table_record",
            Some(&target_id),
            json!({ "table_id": id }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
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
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table not found", body = ErrorBody)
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

    Ok((StatusCode::CREATED, Json(res)))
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
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table not found", body = ErrorBody)
    )
)]
pub async fn export_csv(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<TableId>,
) -> ApiResult<impl IntoResponse> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_TABLES)
        .await?;
    let existing = services.tables.get_table_summary(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_TABLES,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Viewer)
        .await?;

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

/// Executes a multi-dimensional aggregation query (filters, group_by, metrics, sort, limit)
/// against a structured table with strict field whitelisting and Viewer+ RBAC.
#[utoipa::path(
    post,
    path = "/api/v1/tables/{id}/aggregate",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(("id" = TableId, Path, description = "Table ID")),
    request_body = TableAggregateRequest,
    responses(
        (status = 200, description = "Aggregated table metrics", body = TableAggregateResponse),
        (status = 400, description = "Invalid field, metric, or filter", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table not found", body = ErrorBody)
    )
)]
pub async fn aggregate_table(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<TableId>,
    Json(req): Json<TableAggregateRequest>,
) -> ApiResult<Json<TableAggregateResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_TABLES)
        .await?;
    let existing = services.tables.get_table_summary(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_TABLES,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Viewer)
        .await?;

    let res = services.tables.aggregate_table(&principal, id, req).await?;
    Ok(Json(res))
}
