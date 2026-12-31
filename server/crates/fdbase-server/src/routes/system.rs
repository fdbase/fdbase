//! Public system endpoints: `/healthz`, `/api/v1/system/version`, and `/api/v1/openapi.json`.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use chrono::Utc;
use fdbase_proto::{HealthResponse, VersionInfo};

use crate::openapi::openapi_spec;
use crate::state::AppState;

/// Liveness and database readiness probe.
#[utoipa::path(
    get,
    path = "/healthz",
    tag = "System",
    responses(
        (status = 200, description = "Service is healthy", body = HealthResponse),
        (status = 503, description = "Database health check failed", body = HealthResponse)
    )
)]
pub async fn healthz(State(state): State<AppState>) -> Response {
    if let Some(services) = state.services.as_ref()
        && let Err(err) = services.core.db.health_check().await
    {
        tracing::warn!(error = %err, "database health check failed");
        let body = HealthResponse {
            status: "unhealthy".to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            timestamp: Utc::now(),
        };
        return (StatusCode::SERVICE_UNAVAILABLE, Json(body)).into_response();
    }

    let body = HealthResponse {
        status: "ok".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        timestamp: Utc::now(),
    };
    (StatusCode::OK, Json(body)).into_response()
}

/// Returns build and API version metadata.
#[utoipa::path(
    get,
    path = "/api/v1/system/version",
    tag = "System",
    responses(
        (status = 200, description = "Build and API version metadata", body = VersionInfo)
    )
)]
pub async fn system_version() -> Json<VersionInfo> {
    Json(VersionInfo {
        name: "fdbase".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        edition: "2024".to_string(),
        api_version: "v1".to_string(),
    })
}

/// Returns the live OpenAPI 3.1 contract JSON generated from Rust handlers and DTOs.
#[utoipa::path(
    get,
    path = "/api/v1/openapi.json",
    tag = "System",
    responses(
        (status = 200, description = "OpenAPI 3.1 specification JSON")
    )
)]
pub async fn openapi_json() -> Json<utoipa::openapi::OpenApi> {
    Json(openapi_spec())
}
