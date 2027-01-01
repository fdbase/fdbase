//! LLM gateway provider CRUD, connectivity test, model discovery, and token usage routes.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use fdbase_proto::dto::gateway::{
    CreateProviderRequest, FetchProviderModelsRequest, FetchProviderModelsResponse,
    GatewayModelsResponse, ProviderSummary, ProviderTestRequest, ProviderTestResponse,
    UpdateProviderRequest, UsageSummary,
};
use fdbase_proto::{ErrorBody, ProviderId};
use serde::Deserialize;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

const DEFAULT_USAGE_DAYS: i32 = 30;

/// Query parameters for `GET /api/v1/usage`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct UsageQuery {
    /// Trailing lookback window in days (1..=365, default 30).
    pub days: Option<i32>,
}

/// Query parameters for `GET /api/v1/gateway/models`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct GatewayModelsQuery {
    /// When `true`, includes models marked `disabled: true` (for settings views).
    pub include_disabled: Option<bool>,
}

/// Lists LLM providers configured for the caller's organization (never exposes API keys).
#[utoipa::path(
    get,
    path = "/api/v1/providers",
    tag = "Gateway",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Configured LLM providers", body = [ProviderSummary]),
        (status = 401, description = "Unauthorized", body = ErrorBody)
    )
)]
pub async fn list_providers(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Vec<ProviderSummary>>> {
    let services = state.require_services()?;
    let providers = services.core.gateway.list_providers(&principal).await?;
    Ok(Json(providers))
}

/// Creates a new LLM provider and encrypts any supplied API key in the vault (owner/admin only).
#[utoipa::path(
    post,
    path = "/api/v1/providers",
    tag = "Gateway",
    security(("bearer_auth" = [])),
    request_body = CreateProviderRequest,
    responses(
        (status = 201, description = "Provider created", body = ProviderSummary),
        (status = 400, description = "Invalid provider configuration", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn create_provider(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateProviderRequest>,
) -> ApiResult<(StatusCode, Json<ProviderSummary>)> {
    let services = state.require_services()?;
    let provider = services
        .core
        .gateway
        .create_provider(&principal, req)
        .await?;
    Ok((StatusCode::CREATED, Json(provider)))
}

/// Updates an existing LLM provider (owner/admin only).
#[utoipa::path(
    patch,
    path = "/api/v1/providers/{id}",
    tag = "Gateway",
    security(("bearer_auth" = [])),
    params(("id" = ProviderId, Path, description = "Provider ID")),
    request_body = UpdateProviderRequest,
    responses(
        (status = 200, description = "Provider updated", body = ProviderSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Provider not found", body = ErrorBody)
    )
)]
pub async fn update_provider(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ProviderId>,
    Json(req): Json<UpdateProviderRequest>,
) -> ApiResult<Json<ProviderSummary>> {
    let services = state.require_services()?;
    let provider = services
        .core
        .gateway
        .update_provider(&principal, id, req)
        .await?;
    Ok(Json(provider))
}

/// Deletes an LLM provider and its vault-encrypted API key (owner/admin only).
#[utoipa::path(
    delete,
    path = "/api/v1/providers/{id}",
    tag = "Gateway",
    security(("bearer_auth" = [])),
    params(("id" = ProviderId, Path, description = "Provider ID")),
    responses(
        (status = 204, description = "Provider deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Provider not found", body = ErrorBody)
    )
)]
pub async fn delete_provider(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ProviderId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services
        .core
        .gateway
        .delete_provider(&principal, id)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Tests upstream connectivity and streaming inference TTFT for an LLM provider.
#[utoipa::path(
    post,
    path = "/api/v1/providers/{id}/test",
    tag = "Gateway",
    security(("bearer_auth" = [])),
    params(("id" = ProviderId, Path, description = "Provider ID")),
    request_body(content = Option<ProviderTestRequest>, description = "Optional probe model/mode"),
    responses(
        (status = 200, description = "Provider connectivity probe result", body = ProviderTestResponse),
        (status = 404, description = "Provider not found", body = ErrorBody)
    )
)]
pub async fn test_provider(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ProviderId>,
    req: Option<Json<ProviderTestRequest>>,
) -> ApiResult<Json<ProviderTestResponse>> {
    let services = state.require_services()?;
    let probe = services
        .core
        .gateway
        .test_provider_with_options(&principal, id, req.map(|Json(r)| r))
        .await?;
    Ok(Json(probe))
}

/// Fetches available upstream models for an existing saved LLM provider (SSRF-validated).
#[utoipa::path(
    post,
    path = "/api/v1/providers/{id}/models/fetch",
    tag = "Gateway",
    security(("bearer_auth" = [])),
    params(("id" = ProviderId, Path, description = "Provider ID")),
    responses(
        (status = 200, description = "Discovered upstream models", body = FetchProviderModelsResponse),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Provider not found", body = ErrorBody)
    )
)]
pub async fn fetch_provider_models(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ProviderId>,
) -> ApiResult<Json<FetchProviderModelsResponse>> {
    let services = state.require_services()?;
    let res = services
        .core
        .gateway
        .fetch_provider_models(&principal, id)
        .await?;
    Ok(Json(res))
}

/// Fetches available upstream models for an unsaved draft provider configuration (SSRF-validated).
#[utoipa::path(
    post,
    path = "/api/v1/providers/fetch-models",
    tag = "Gateway",
    security(("bearer_auth" = [])),
    request_body = FetchProviderModelsRequest,
    responses(
        (status = 200, description = "Discovered upstream models", body = FetchProviderModelsResponse),
        (status = 400, description = "Invalid provider configuration", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn fetch_draft_models(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<FetchProviderModelsRequest>,
) -> ApiResult<Json<FetchProviderModelsResponse>> {
    let services = state.require_services()?;
    let res = services
        .core
        .gateway
        .fetch_draft_models(&principal, req)
        .await?;
    Ok(Json(res))
}

/// Lists unified model catalog entries derived from enabled LLM providers for the caller's organization.
#[utoipa::path(
    get,
    path = "/api/v1/gateway/models",
    tag = "Gateway",
    security(("bearer_auth" = [])),
    params(GatewayModelsQuery),
    responses(
        (status = 200, description = "Available LLM models with inferred capabilities and effort levels", body = GatewayModelsResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody)
    )
)]
pub async fn list_models(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<GatewayModelsQuery>,
) -> ApiResult<Json<GatewayModelsResponse>> {
    let services = state.require_services()?;
    let include_disabled = query.include_disabled.unwrap_or(false);
    let catalog = services
        .core
        .gateway
        .list_models_with_options(&principal, include_disabled)
        .await?;
    Ok(Json(catalog))
}

/// Returns aggregated LLM token and latency usage for the caller's organization.
#[utoipa::path(
    get,
    path = "/api/v1/usage",
    tag = "Gateway",
    security(("bearer_auth" = [])),
    params(UsageQuery),
    responses(
        (status = 200, description = "Aggregated token usage summary", body = UsageSummary),
        (status = 401, description = "Unauthorized", body = ErrorBody)
    )
)]
pub async fn usage_summary(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<UsageQuery>,
) -> ApiResult<Json<UsageSummary>> {
    let services = state.require_services()?;
    let days = query.days.unwrap_or(DEFAULT_USAGE_DAYS);
    let summary = services
        .core
        .gateway
        .usage_summary(&principal, days)
        .await?;
    Ok(Json(summary))
}
