//! HTTP error adapter mapping [`AppError`] to consistent JSON responses.

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use fdbase_proto::AppError;

/// Axum-compatible wrapper around [`AppError`] returning `(StatusCode, Json<ErrorBody>)`.
#[derive(Debug)]
pub struct ApiError(pub AppError);

impl From<AppError> for ApiError {
    fn from(value: AppError) -> Self {
        Self(value)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = if fdbase_ext::is_memory_policy_422_error(&self.0) {
            StatusCode::UNPROCESSABLE_ENTITY
        } else {
            StatusCode::from_u16(self.0.http_status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
        };
        if status.is_server_error() {
            tracing::error!(error = %self.0, code = self.0.error_code(), "request failed");
        }
        (status, Json(self.0.to_error_body())).into_response()
    }
}

pub type ApiResult<T> = Result<T, ApiError>;
