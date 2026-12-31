//! Authentication and organization member management routes.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use chrono::{DateTime, Utc};
use fdbase_proto::dto::auth::{
    ApiTokenSummary, AuthResponse, CreateApiTokenRequest, CreateMemberRequest,
    CreatedApiTokenResponse, LoginRequest, OrgSummary, SessionSummary, UpdateMemberRequest,
    UserSummary,
};
use fdbase_proto::{AppError, ErrorBody, OrgId, Role, SessionId, UserId, UserStatus};
use serde::{Deserialize, Serialize};
use sqlx::Row;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::{AuthPrincipal, AuthToken, extract_client_metadata};
use crate::error::ApiResult;
use crate::state::{AppState, RuntimeServices};

pub(crate) async fn load_user_and_org(
    services: &RuntimeServices,
    user_id: UserId,
    org_id: OrgId,
) -> Result<(UserSummary, OrgSummary), AppError> {
    let pool = services.core.db.pool();

    let user_row = sqlx::query(
        r"
        SELECT id, org_id, email, display_name, role, status, avatar_color, created_at
        FROM users
        WHERE id = $1 AND org_id = $2
        ",
    )
    .bind(user_id.as_uuid())
    .bind(org_id.as_uuid())
    .fetch_optional(pool)
    .await
    .map_err(|err| AppError::Internal(format!("failed loading current user: {err}")))?
    .ok_or_else(|| AppError::Unauthorized("authenticated user no longer exists".into()))?;

    let org_row = sqlx::query(
        r"
        SELECT id, slug, name, brand_json, created_at
        FROM orgs
        WHERE id = $1
        ",
    )
    .bind(org_id.as_uuid())
    .fetch_optional(pool)
    .await
    .map_err(|err| AppError::Internal(format!("failed loading organization: {err}")))?
    .ok_or_else(|| AppError::Unauthorized("organization no longer exists".into()))?;

    let uid: Uuid = user_row
        .try_get("id")
        .map_err(|err| AppError::Internal(format!("invalid users.id: {err}")))?;
    let user_org_id: Uuid = user_row
        .try_get("org_id")
        .map_err(|err| AppError::Internal(format!("invalid users.org_id: {err}")))?;
    let role_raw: String = user_row
        .try_get("role")
        .map_err(|err| AppError::Internal(format!("invalid users.role: {err}")))?;
    let status_raw: String = user_row
        .try_get("status")
        .map_err(|err| AppError::Internal(format!("invalid users.status: {err}")))?;

    let user = UserSummary {
        id: UserId::from_uuid(uid),
        org_id: OrgId::from_uuid(user_org_id),
        email: user_row
            .try_get("email")
            .map_err(|err| AppError::Internal(format!("invalid users.email: {err}")))?,
        display_name: user_row
            .try_get("display_name")
            .map_err(|err| AppError::Internal(format!("invalid users.display_name: {err}")))?,
        role: role_raw.parse::<Role>()?,
        status: status_raw.parse::<UserStatus>()?,
        avatar_color: user_row
            .try_get("avatar_color")
            .map_err(|err| AppError::Internal(format!("invalid users.avatar_color: {err}")))?,
        created_at: user_row
            .try_get::<DateTime<Utc>, _>("created_at")
            .map_err(|err| AppError::Internal(format!("invalid users.created_at: {err}")))?,
    };

    let oid: Uuid = org_row
        .try_get("id")
        .map_err(|err| AppError::Internal(format!("invalid orgs.id: {err}")))?;
    let org = OrgSummary {
        id: OrgId::from_uuid(oid),
        slug: org_row
            .try_get("slug")
            .map_err(|err| AppError::Internal(format!("invalid orgs.slug: {err}")))?,
        name: org_row
            .try_get("name")
            .map_err(|err| AppError::Internal(format!("invalid orgs.name: {err}")))?,
        brand_json: org_row
            .try_get("brand_json")
            .map_err(|err| AppError::Internal(format!("invalid orgs.brand_json: {err}")))?,
        created_at: org_row
            .try_get::<DateTime<Utc>, _>("created_at")
            .map_err(|err| AppError::Internal(format!("invalid orgs.created_at: {err}")))?,
    };

    Ok((user, org))
}

/// Authenticated user and organization profile returned by `GET /api/v1/auth/me`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MeResponse {
    pub user: UserSummary,
    pub org: OrgSummary,
}

/// Authenticates a user with email and password and issues a Bearer session token.
#[utoipa::path(
    post,
    path = "/api/v1/auth/login",
    tag = "Auth",
    request_body = LoginRequest,
    responses(
        (status = 200, description = "Authenticated session", body = AuthResponse),
        (status = 401, description = "Invalid credentials", body = ErrorBody)
    )
)]
pub async fn login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<LoginRequest>,
) -> ApiResult<Json<AuthResponse>> {
    let services = state.require_services()?;
    let (user_agent, ip_addr) = extract_client_metadata(&headers);
    let resp = services
        .core
        .auth
        .login(req, user_agent.as_deref(), ip_addr.as_deref())
        .await?;
    Ok(Json(resp))
}

/// Returns the currently authenticated user and organization summary.
#[utoipa::path(
    get,
    path = "/api/v1/auth/me",
    tag = "Auth",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Current authenticated identity", body = MeResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody)
    )
)]
pub async fn me(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<MeResponse>> {
    let services = state.require_services()?;
    let (user, org) = load_user_and_org(services, principal.user_id, principal.org_id).await?;
    Ok(Json(MeResponse { user, org }))
}

/// Revokes the active session token.
#[utoipa::path(
    post,
    path = "/api/v1/auth/logout",
    tag = "Auth",
    security(("bearer_auth" = [])),
    responses(
        (status = 204, description = "Session revoked"),
        (status = 401, description = "Unauthorized", body = ErrorBody)
    )
)]
pub async fn logout(
    State(state): State<AppState>,
    AuthPrincipal(_principal): AuthPrincipal,
    AuthToken(token): AuthToken,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services.core.auth.logout(&token).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Lists all members in the caller's organization (owner/admin only).
#[utoipa::path(
    get,
    path = "/api/v1/members",
    tag = "Members",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Organization members", body = [UserSummary]),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_members(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Vec<UserSummary>>> {
    let services = state.require_services()?;
    let members = services.core.auth.list_members(&principal).await?;
    Ok(Json(members))
}

/// Creates a new member in the caller's organization (owner/admin only).
#[utoipa::path(
    post,
    path = "/api/v1/members",
    tag = "Members",
    security(("bearer_auth" = [])),
    request_body = CreateMemberRequest,
    responses(
        (status = 201, description = "Member created", body = UserSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 409, description = "Email already exists", body = ErrorBody)
    )
)]
pub async fn create_member(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateMemberRequest>,
) -> ApiResult<(StatusCode, Json<UserSummary>)> {
    let services = state.require_services()?;
    let member = services.core.auth.create_member(&principal, req).await?;
    Ok((StatusCode::CREATED, Json(member)))
}

/// Updates an existing organization member (owner/admin only).
#[utoipa::path(
    patch,
    path = "/api/v1/members/{id}",
    tag = "Members",
    security(("bearer_auth" = [])),
    params(("id" = UserId, Path, description = "Member user ID")),
    request_body = UpdateMemberRequest,
    responses(
        (status = 200, description = "Member updated", body = UserSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Member not found", body = ErrorBody)
    )
)]
pub async fn update_member(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<UserId>,
    Json(req): Json<UpdateMemberRequest>,
) -> ApiResult<Json<UserSummary>> {
    let services = state.require_services()?;
    let member = services
        .core
        .auth
        .update_member(&principal, id, req)
        .await?;
    Ok(Json(member))
}

/// Lists active sessions for the authenticated user.
#[utoipa::path(
    get,
    path = "/api/v1/auth/sessions",
    tag = "Auth",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Active user sessions", body = [SessionSummary]),
        (status = 401, description = "Unauthorized", body = ErrorBody)
    )
)]
pub async fn list_sessions(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Vec<SessionSummary>>> {
    let services = state.require_services()?;
    let sessions = services.core.auth.list_sessions(&principal).await?;
    Ok(Json(sessions))
}

/// Revokes a specific session belonging to the authenticated user.
#[utoipa::path(
    delete,
    path = "/api/v1/auth/sessions/{id}",
    tag = "Auth",
    security(("bearer_auth" = [])),
    params(("id" = SessionId, Path, description = "Session ID")),
    responses(
        (status = 204, description = "Session revoked"),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 404, description = "Session not found", body = ErrorBody)
    )
)]
pub async fn revoke_session(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<SessionId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services.core.auth.revoke_session(&principal, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Lists API tokens owned by the authenticated user.
#[utoipa::path(
    get,
    path = "/api/v1/auth/tokens",
    tag = "Auth",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "API tokens", body = [ApiTokenSummary]),
        (status = 401, description = "Unauthorized", body = ErrorBody)
    )
)]
pub async fn list_api_tokens(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Vec<ApiTokenSummary>>> {
    let services = state.require_services()?;
    let tokens = services.core.auth.list_api_tokens(&principal).await?;
    Ok(Json(tokens))
}

/// Creates a new scoped API token and returns its plaintext secret once.
#[utoipa::path(
    post,
    path = "/api/v1/auth/tokens",
    tag = "Auth",
    security(("bearer_auth" = [])),
    request_body = CreateApiTokenRequest,
    responses(
        (status = 201, description = "API token created", body = CreatedApiTokenResponse),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody)
    )
)]
pub async fn create_api_token(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateApiTokenRequest>,
) -> ApiResult<(StatusCode, Json<CreatedApiTokenResponse>)> {
    let services = state.require_services()?;
    let created = services.core.auth.create_api_token(&principal, req).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

/// Atomically rotates an active API token, revoking the old one and returning a new secret once.
#[utoipa::path(
    post,
    path = "/api/v1/auth/tokens/{id}/rotate",
    tag = "Auth",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "API token ID")),
    responses(
        (status = 200, description = "API token rotated", body = CreatedApiTokenResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 404, description = "API token not found", body = ErrorBody)
    )
)]
pub async fn rotate_api_token(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<CreatedApiTokenResponse>> {
    let services = state.require_services()?;
    let rotated = services.core.auth.rotate_api_token(&principal, id).await?;
    Ok(Json(rotated))
}

/// Revokes an active API token belonging to the authenticated user.
#[utoipa::path(
    delete,
    path = "/api/v1/auth/tokens/{id}",
    tag = "Auth",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "API token ID")),
    responses(
        (status = 204, description = "API token revoked"),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 404, description = "API token not found", body = ErrorBody)
    )
)]
pub async fn revoke_api_token(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<Uuid>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services.core.auth.revoke_api_token(&principal, id).await?;
    Ok(StatusCode::NO_CONTENT)
}
