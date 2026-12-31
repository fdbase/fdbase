//! Enterprise OIDC PKCE provider management and public authentication routes.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use fdbase_proto::ErrorBody;
use fdbase_proto::dto::auth::AuthResponse;
use fdbase_proto::dto::oidc::{
    CreateOidcProviderRequest, OidcCallbackRequest, OidcProviderSummary, OidcStartRequest,
    OidcStartResponse, PublicOidcProvider,
};
use uuid::Uuid;

use crate::auth::{AuthPrincipal, extract_client_metadata};
use crate::error::ApiResult;
use crate::state::AppState;

/// Lists enabled OIDC providers for the unauthenticated login screen.
#[utoipa::path(
    get,
    path = "/api/v1/auth/oidc/providers",
    tag = "OIDC",
    responses(
        (status = 200, description = "Enabled OIDC providers", body = [PublicOidcProvider])
    )
)]
pub async fn list_public_providers(
    State(state): State<AppState>,
) -> ApiResult<Json<Vec<PublicOidcProvider>>> {
    let services = state.require_services()?;
    let providers = services.core.oidc.list_public_providers().await?;
    Ok(Json(providers))
}

/// Initiates an OIDC PKCE S256 login flow and returns the provider authorization redirect URL.
#[utoipa::path(
    post,
    path = "/api/v1/auth/oidc/{slug}/start",
    tag = "OIDC",
    params(("slug" = String, Path, description = "OIDC provider slug")),
    request_body = OidcStartRequest,
    responses(
        (status = 200, description = "OIDC authorization URL and CSRF state", body = OidcStartResponse),
        (status = 400, description = "Invalid redirect_uri", body = ErrorBody),
        (status = 403, description = "Blocked endpoint (SSRF/IMDS)", body = ErrorBody),
        (status = 404, description = "Provider not found", body = ErrorBody)
    )
)]
pub async fn start_login(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    Json(req): Json<OidcStartRequest>,
) -> ApiResult<Json<OidcStartResponse>> {
    let services = state.require_services()?;
    let resp = services.core.oidc.start_login(&slug, req).await?;
    Ok(Json(resp))
}

/// Exchanges an OIDC authorization code and PKCE state for an FDBase authenticated session.
#[utoipa::path(
    post,
    path = "/api/v1/auth/oidc/{slug}/callback",
    tag = "OIDC",
    params(("slug" = String, Path, description = "OIDC provider slug")),
    request_body = OidcCallbackRequest,
    responses(
        (status = 200, description = "Authenticated session", body = AuthResponse),
        (status = 401, description = "Invalid/expired state or token exchange failed", body = ErrorBody),
        (status = 403, description = "User disabled or not provisioned", body = ErrorBody),
        (status = 404, description = "Provider not found", body = ErrorBody)
    )
)]
pub async fn complete_callback(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    headers: HeaderMap,
    Json(req): Json<OidcCallbackRequest>,
) -> ApiResult<Json<AuthResponse>> {
    let services = state.require_services()?;
    let (user_agent, ip_addr) = extract_client_metadata(&headers);
    let resp = services
        .core
        .oidc
        .complete_callback(&slug, req, user_agent.as_deref(), ip_addr.as_deref())
        .await?;
    Ok(Json(resp))
}

/// Lists all OIDC providers configured for the caller's organization (owner/admin only).
#[utoipa::path(
    get,
    path = "/api/v1/oidc/providers",
    tag = "OIDC",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Configured OIDC providers", body = [OidcProviderSummary]),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_providers(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Vec<OidcProviderSummary>>> {
    let services = state.require_services()?;
    let providers = services.core.oidc.list_providers(&principal).await?;
    Ok(Json(providers))
}

/// Registers a new OIDC provider for the caller's organization (owner/admin only).
#[utoipa::path(
    post,
    path = "/api/v1/oidc/providers",
    tag = "OIDC",
    security(("bearer_auth" = [])),
    request_body = CreateOidcProviderRequest,
    responses(
        (status = 201, description = "OIDC provider created", body = OidcProviderSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden or blocked issuer URL", body = ErrorBody),
        (status = 409, description = "Provider slug already exists", body = ErrorBody)
    )
)]
pub async fn create_provider(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateOidcProviderRequest>,
) -> ApiResult<(StatusCode, Json<OidcProviderSummary>)> {
    let services = state.require_services()?;
    let created = services.core.oidc.create_provider(&principal, req).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

/// Deletes an OIDC provider from the caller's organization (owner/admin only).
#[utoipa::path(
    delete,
    path = "/api/v1/oidc/providers/{id}",
    tag = "OIDC",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "OIDC provider ID")),
    responses(
        (status = 204, description = "OIDC provider deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "OIDC provider not found", body = ErrorBody)
    )
)]
pub async fn delete_provider(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<Uuid>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services.core.oidc.delete_provider(&principal, id).await?;
    Ok(StatusCode::NO_CONTENT)
}
