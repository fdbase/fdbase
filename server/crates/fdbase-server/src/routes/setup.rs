//! Public first-run setup wizard routes.

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use fdbase_proto::ErrorBody;
use fdbase_proto::dto::setup::{SetupInitRequest, SetupInitResponse, SetupStatusResponse};

use crate::auth::extract_client_metadata;
use crate::error::ApiResult;
use crate::state::AppState;

/// Checks whether the FDBase instance has completed initial owner/org setup.
#[utoipa::path(
    get,
    path = "/api/v1/setup/status",
    tag = "Setup",
    responses(
        (status = 200, description = "Instance initialization status", body = SetupStatusResponse),
        (status = 500, description = "Internal error", body = ErrorBody)
    )
)]
pub async fn setup_status(State(state): State<AppState>) -> ApiResult<Json<SetupStatusResponse>> {
    let services = state.require_services()?;
    let status = services.core.setup.status().await?;
    Ok(Json(status))
}

/// Atomically initializes the instance with the first organization, owner account, and default space.
#[utoipa::path(
    post,
    path = "/api/v1/setup/init",
    tag = "Setup",
    request_body = SetupInitRequest,
    responses(
        (status = 201, description = "Instance initialized", body = SetupInitResponse),
        (status = 400, description = "Invalid setup request", body = ErrorBody),
        (status = 409, description = "Instance is already initialized", body = ErrorBody)
    )
)]
pub async fn setup_init(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<SetupInitRequest>,
) -> ApiResult<(StatusCode, Json<SetupInitResponse>)> {
    let services = state.require_services()?;
    let (user_agent, ip_addr) = extract_client_metadata(&headers);
    let resp = services
        .core
        .setup
        .initialize(req, user_agent.as_deref(), ip_addr.as_deref())
        .await?;
    Ok((StatusCode::CREATED, Json(resp)))
}
