//! Controlled read-only share link management and anonymous public access routes.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use fdbase_proto::dto::shares::{
    AccessPublicShareRequest, CreateShareLinkRequest, CreatedShareLinkResponse, PublicShareContent,
    PublicSharedDocument, PublicSharedTable, ShareLinkSummary, ShareResourceKind,
};
use fdbase_proto::dto::tables::{TableFieldView, TableRecordView};
use fdbase_proto::{
    AppError, DocumentId, ErrorBody, FieldId, FieldType, OrgId, RecordId, SpaceId, TableId, UserId,
};
use serde::Deserialize;
use sqlx::Row;
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

const PUBLIC_TABLE_RECORD_LIMIT: i64 = 500;

/// Optional query parameters for `GET /api/v1/shares`.
#[derive(Debug, Default, Deserialize)]
pub struct ListSharesQuery {
    pub space_id: Option<SpaceId>,
}

/// Lists controlled share links visible to the caller.
#[utoipa::path(
    get,
    path = "/api/v1/shares",
    tag = "Shares",
    security(("bearer_auth" = [])),
    params(("space_id" = Option<SpaceId>, Query, description = "Optional space filter")),
    responses(
        (status = 200, description = "Share links", body = [ShareLinkSummary]),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_share_links(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListSharesQuery>,
) -> ApiResult<Json<Vec<ShareLinkSummary>>> {
    let services = state.require_services()?;
    let items = services
        .core
        .shares
        .list_share_links(&principal, query.space_id)
        .await?;
    Ok(Json(items))
}

/// Creates a controlled read-only share link for a verified KB document or structured table.
#[utoipa::path(
    post,
    path = "/api/v1/shares",
    tag = "Shares",
    security(("bearer_auth" = [])),
    request_body = CreateShareLinkRequest,
    responses(
        (status = 201, description = "Share link created", body = CreatedShareLinkResponse),
        (status = 400, description = "Invalid input or space mismatch", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Target resource not found", body = ErrorBody)
    )
)]
pub async fn create_share_link(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateShareLinkRequest>,
) -> ApiResult<(StatusCode, Json<CreatedShareLinkResponse>)> {
    let services = state.require_services()?;

    let resolved_title = match req.resource_kind {
        ShareResourceKind::KbDocument => {
            let doc = services
                .kb
                .get_document(&principal, DocumentId::from_uuid(req.resource_id))
                .await?;
            if doc.space_id != req.space_id {
                return Err(AppError::BadRequest(
                    "target document does not belong to the requested space_id".into(),
                )
                .into());
            }
            doc.title
        }
        ShareResourceKind::Table => {
            let detail = services
                .tables
                .get_table(&principal, TableId::from_uuid(req.resource_id))
                .await?;
            if detail.table.space_id != req.space_id {
                return Err(AppError::BadRequest(
                    "target table does not belong to the requested space_id".into(),
                )
                .into());
            }
            detail.table.name
        }
    };

    let created = services
        .core
        .shares
        .create_share_link(&principal, req, &resolved_title)
        .await?;
    Ok((StatusCode::CREATED, Json(created)))
}

/// Revokes a controlled share link.
#[utoipa::path(
    delete,
    path = "/api/v1/shares/{id}",
    tag = "Shares",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "Share link ID")),
    responses(
        (status = 204, description = "Share link revoked"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Share link not found", body = ErrorBody)
    )
)]
pub async fn revoke_share_link(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<Uuid>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services
        .core
        .shares
        .revoke_share_link(&principal, id)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Anonymously accesses a single read-only shared resource by raw share token and optional passcode.
#[utoipa::path(
    post,
    path = "/api/v1/public/shares/{token}",
    tag = "Shares",
    params(("token" = String, Path, description = "Raw public share token")),
    request_body = AccessPublicShareRequest,
    responses(
        (status = 200, description = "Read-only shared resource content", body = PublicShareContent),
        (status = 403, description = "Valid passcode required", body = ErrorBody),
        (status = 404, description = "Share link or resource not found, expired, or revoked", body = ErrorBody)
    )
)]
pub async fn access_public_share(
    State(state): State<AppState>,
    Path(token): Path<String>,
    Json(req): Json<AccessPublicShareRequest>,
) -> ApiResult<Json<PublicShareContent>> {
    let services = state.require_services()?;
    let verified = services
        .core
        .shares
        .resolve_public_share(&token, req.passcode.as_deref())
        .await?;
    let pool = services.core.db.pool();

    match verified.resource_kind {
        ShareResourceKind::KbDocument => {
            let row = sqlx::query(
                r#"
                SELECT id, title, content_md, updated_at
                FROM kb_documents
                WHERE id = $1 AND org_id = $2 AND space_id = $3
                LIMIT 1
                "#,
            )
            .bind(verified.resource_id)
            .bind(verified.org_id.as_uuid())
            .bind(verified.space_id.as_uuid())
            .fetch_optional(pool)
            .await
            .map_err(|err| AppError::Internal(format!("failed loading shared document: {err}")))?
            .ok_or_else(|| AppError::NotFound("shared document no longer exists".into()))?;

            let document = PublicSharedDocument {
                id: row.try_get("id").map_err(map_col_err("kb_documents.id"))?,
                title: row
                    .try_get("title")
                    .map_err(map_col_err("kb_documents.title"))?,
                content: row
                    .try_get("content_md")
                    .map_err(map_col_err("kb_documents.content_md"))?,
                updated_at: row
                    .try_get::<DateTime<Utc>, _>("updated_at")
                    .map_err(map_col_err("kb_documents.updated_at"))?,
            };

            Ok(Json(PublicShareContent::KbDocument {
                title: verified.title,
                document,
                expires_at: verified.expires_at,
            }))
        }
        ShareResourceKind::Table => {
            let table_row = sqlx::query(
                r#"
                SELECT id, name, description
                FROM data_tables
                WHERE id = $1 AND org_id = $2 AND space_id = $3
                LIMIT 1
                "#,
            )
            .bind(verified.resource_id)
            .bind(verified.org_id.as_uuid())
            .bind(verified.space_id.as_uuid())
            .fetch_optional(pool)
            .await
            .map_err(|err| AppError::Internal(format!("failed loading shared table: {err}")))?
            .ok_or_else(|| AppError::NotFound("shared table no longer exists".into()))?;

            let table_id: Uuid = table_row
                .try_get("id")
                .map_err(map_col_err("data_tables.id"))?;
            let table_name: String = table_row
                .try_get("name")
                .map_err(map_col_err("data_tables.name"))?;
            let table_description: String = table_row
                .try_get("description")
                .map_err(map_col_err("data_tables.description"))?;

            let field_rows = sqlx::query(
                r#"
                SELECT id, table_id, org_id, space_id, key, name, field_type, required, options_json, position, width_px, created_at
                FROM table_fields
                WHERE table_id = $1 AND org_id = $2 AND space_id = $3
                ORDER BY position ASC, created_at ASC
                "#,
            )
            .bind(table_id)
            .bind(verified.org_id.as_uuid())
            .bind(verified.space_id.as_uuid())
            .fetch_all(pool)
            .await
            .map_err(|err| AppError::Internal(format!("failed loading shared table fields: {err}")))?;

            let mut fields = Vec::with_capacity(field_rows.len());
            for row in field_rows {
                let field_type: FieldType = row
                    .try_get::<String, _>("field_type")
                    .map_err(map_col_err("table_fields.field_type"))?
                    .parse()?;
                fields.push(TableFieldView {
                    id: FieldId::from_uuid(
                        row.try_get("id").map_err(map_col_err("table_fields.id"))?,
                    ),
                    table_id: TableId::from_uuid(
                        row.try_get("table_id")
                            .map_err(map_col_err("table_fields.table_id"))?,
                    ),
                    org_id: OrgId::from_uuid(
                        row.try_get("org_id")
                            .map_err(map_col_err("table_fields.org_id"))?,
                    ),
                    space_id: SpaceId::from_uuid(
                        row.try_get("space_id")
                            .map_err(map_col_err("table_fields.space_id"))?,
                    ),
                    key: row
                        .try_get("key")
                        .map_err(map_col_err("table_fields.key"))?,
                    name: row
                        .try_get("name")
                        .map_err(map_col_err("table_fields.name"))?,
                    field_type,
                    required: row
                        .try_get("required")
                        .map_err(map_col_err("table_fields.required"))?,
                    options_json: row
                        .try_get("options_json")
                        .map_err(map_col_err("table_fields.options_json"))?,
                    position: row
                        .try_get("position")
                        .map_err(map_col_err("table_fields.position"))?,
                    width_px: row
                        .try_get("width_px")
                        .map_err(map_col_err("table_fields.width_px"))?,
                    created_at: row
                        .try_get("created_at")
                        .map_err(map_col_err("table_fields.created_at"))?,
                });
            }

            let record_rows = sqlx::query(
                r#"
                SELECT id, table_id, space_id, data_json, body_markdown, created_by, updated_by, created_at, updated_at
                FROM table_records
                WHERE table_id = $1 AND org_id = $2 AND space_id = $3
                ORDER BY created_at ASC
                LIMIT $4
                "#,
            )
            .bind(table_id)
            .bind(verified.org_id.as_uuid())
            .bind(verified.space_id.as_uuid())
            .bind(PUBLIC_TABLE_RECORD_LIMIT)
            .fetch_all(pool)
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed loading shared table records: {err}"))
            })?;

            let mut records = Vec::with_capacity(record_rows.len());
            for row in record_rows {
                let created_by: Option<Uuid> = row
                    .try_get("created_by")
                    .map_err(map_col_err("table_records.created_by"))?;
                let updated_by: Option<Uuid> = row
                    .try_get("updated_by")
                    .map_err(map_col_err("table_records.updated_by"))?;
                records.push(TableRecordView {
                    id: RecordId::from_uuid(
                        row.try_get("id").map_err(map_col_err("table_records.id"))?,
                    ),
                    table_id: TableId::from_uuid(
                        row.try_get("table_id")
                            .map_err(map_col_err("table_records.table_id"))?,
                    ),
                    space_id: SpaceId::from_uuid(
                        row.try_get("space_id")
                            .map_err(map_col_err("table_records.space_id"))?,
                    ),
                    data: row
                        .try_get("data_json")
                        .map_err(map_col_err("table_records.data_json"))?,
                    body_markdown: row
                        .try_get("body_markdown")
                        .map_err(map_col_err("table_records.body_markdown"))?,
                    created_by: created_by.map(UserId::from_uuid),
                    updated_by: updated_by.map(UserId::from_uuid),
                    created_at: row
                        .try_get("created_at")
                        .map_err(map_col_err("table_records.created_at"))?,
                    updated_at: row
                        .try_get("updated_at")
                        .map_err(map_col_err("table_records.updated_at"))?,
                });
            }

            Ok(Json(PublicShareContent::Table {
                title: verified.title,
                table: PublicSharedTable {
                    id: table_id,
                    name: table_name,
                    description: table_description,
                    fields,
                    records,
                },
                expires_at: verified.expires_at,
            }))
        }
    }
}

fn map_col_err(col: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("failed reading {col}: {err}"))
}
