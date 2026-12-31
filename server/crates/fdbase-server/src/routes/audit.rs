//! Append-only organization audit log routes.

use axum::Json;
use axum::extract::{Query, State};
use fdbase_proto::dto::audit::AuditLogEntry;
use fdbase_proto::{AppError, ErrorBody, Role};
use serde::Deserialize;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

const DEFAULT_AUDIT_LIMIT: i64 = 50;

/// Query parameters for `GET /api/v1/audit`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct AuditQuery {
    /// Maximum number of entries to return (1..=500, default 50).
    pub limit: Option<i64>,
    /// Number of newest entries to skip (default 0).
    pub offset: Option<i64>,
}

/// Lists immutable audit log entries for the caller's organization (owner/admin only).
#[utoipa::path(
    get,
    path = "/api/v1/audit",
    tag = "Audit",
    security(("bearer_auth" = [])),
    params(AuditQuery),
    responses(
        (status = 200, description = "Audit log entries", body = [AuditLogEntry]),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_audit(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<AuditQuery>,
) -> ApiResult<Json<Vec<AuditLogEntry>>> {
    if !matches!(principal.role, Role::Owner | Role::Admin) {
        return Err(
            AppError::Forbidden("organization owner or admin role is required".into()).into(),
        );
    }
    let services = state.require_services()?;
    let limit = query.limit.unwrap_or(DEFAULT_AUDIT_LIMIT);
    let offset = query.offset.unwrap_or(0);
    let entries = services
        .core
        .audit
        .list(principal.org_id, limit, offset)
        .await?;
    Ok(Json(entries))
}
