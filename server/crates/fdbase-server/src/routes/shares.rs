//! Controlled read-only share link management and anonymous public access routes.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use fdbase_proto::dto::plugins::CORE_PLUGIN_TABLES;
use fdbase_proto::dto::shares::{
    AccessPublicShareRequest, CreateShareLinkRequest, CreatedShareLinkResponse, PublicShareContent,
    PublicSharedDocument, PublicSharedTable, ShareLinkSummary, ShareResourceKind,
};
use fdbase_proto::dto::tables::QueryRecordsRequest;
use fdbase_proto::{
    AppError, DocumentId, ErrorBody, Principal, Role, SessionId, SpaceId, TableId, UserId,
};
use serde::Deserialize;
use sqlx::Row;
use utoipa::IntoParams;
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

const PUBLIC_TABLE_RECORD_LIMIT: i64 = 500;

/// Optional query parameters for `POST /api/v1/public/shares/{token}` table pagination.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct AccessPublicShareQuery {
    /// Maximum number of table records to return (1..=500, default 500).
    pub limit: Option<i64>,
    /// Pagination offset for shared table records (default 0).
    pub offset: Option<i64>,
}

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
            services
                .core
                .plugins
                .require_plugin_enabled(principal.org_id, Some(req.space_id), CORE_PLUGIN_TABLES)
                .await?;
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
    params(
        ("token" = String, Path, description = "Raw public share token"),
        AccessPublicShareQuery
    ),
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
    Query(query): Query<AccessPublicShareQuery>,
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
            services
                .core
                .plugins
                .require_plugin_enabled(
                    verified.org_id,
                    Some(verified.space_id),
                    CORE_PLUGIN_TABLES,
                )
                .await?;

            let table_id = TableId::from_uuid(verified.resource_id);
            let share_principal = Principal {
                user_id: UserId::from_uuid(Uuid::nil()),
                org_id: verified.org_id,
                role: Role::Owner,
                email: String::new(),
                display_name: "public-share".to_string(),
                session_id: SessionId::from_uuid(Uuid::nil()),
            };

            let detail = match services.tables.get_table(&share_principal, table_id).await {
                Ok(detail) if detail.table.space_id == verified.space_id => detail,
                Ok(_) | Err(AppError::NotFound(_)) => {
                    return Err(AppError::NotFound("shared table no longer exists".into()).into());
                }
                Err(err) => return Err(err.into()),
            };

            let limit = req
                .limit
                .or(query.limit)
                .unwrap_or(PUBLIC_TABLE_RECORD_LIMIT)
                .clamp(1, PUBLIC_TABLE_RECORD_LIMIT);
            let offset = req.offset.or(query.offset).unwrap_or(0).max(0);

            let mut res = services
                .tables
                .query_records(
                    &share_principal,
                    table_id,
                    QueryRecordsRequest {
                        sort_field: Some("created_at".to_string()),
                        sort_dir: Some("asc".to_string()),
                        limit: Some(limit),
                        offset: Some(offset),
                        ..Default::default()
                    },
                )
                .await?;

            // Strip internal user UUIDs before serving to anonymous public viewers.
            for record in &mut res.records {
                record.created_by = None;
                record.updated_by = None;
            }

            Ok(Json(PublicShareContent::Table {
                title: verified.title,
                table: PublicSharedTable {
                    id: detail.table.id.as_uuid(),
                    name: detail.table.name,
                    description: detail.table.description,
                    fields: detail.fields,
                    records: res.records,
                    total: res.total,
                },
                expires_at: verified.expires_at,
            }))
        }
    }
}

fn map_col_err(col: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("failed reading {col}: {err}"))
}
