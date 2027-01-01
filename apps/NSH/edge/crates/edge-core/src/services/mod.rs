//! Pure-Rust domain service facades shared by both `fdbase-nshm` (zero-IPC direct calls)
//! and `ipc.rs` (thin Axum HTTP/UDS adapter for `fdbase-edge` CLI/E2E parity).

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};

use crate::error::EdgeError;

pub mod compute_supervisor;
pub mod desktop;
pub mod diagnostics;
pub mod fallback_usage;
pub mod harness_mgmt;
pub mod probe_pair;
pub mod pty_shim;
pub mod run_orchestrator;
pub mod servers;
pub mod ssh;
pub mod watch_folders;
pub mod worktrees_trust;

/// Structured service-layer error convertible to both Axum HTTP responses (`ipc.rs`)
/// and `(code, message)` tuples (`fdbase-nshm` zero-IPC bridge).
#[derive(Debug, Clone)]
pub struct ServiceError {
    pub status: StatusCode,
    pub code: String,
    pub message: String,
    pub include_ok_false: bool,
    pub body: Option<serde_json::Value>,
}

pub type ServiceResult<T> = Result<T, ServiceError>;

impl ServiceError {
    fn simple(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            code: format!("HTTP_{}", status.as_u16()),
            message: message.into(),
            include_ok_false: false,
            body: None,
        }
    }

    #[must_use]
    pub fn with_json_body(
        status: StatusCode,
        code: impl Into<String>,
        message: impl Into<String>,
        body: serde_json::Value,
    ) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
            include_ok_false: false,
            body: Some(body),
        }
    }

    #[must_use]
    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::simple(StatusCode::BAD_REQUEST, message)
    }

    #[must_use]
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::simple(StatusCode::NOT_FOUND, message)
    }

    #[must_use]
    pub fn bad_gateway(message: impl Into<String>) -> Self {
        Self::simple(StatusCode::BAD_GATEWAY, message)
    }

    #[must_use]
    pub fn internal(message: impl Into<String>) -> Self {
        Self::simple(StatusCode::INTERNAL_SERVER_ERROR, message)
    }

    #[must_use]
    pub fn from_phase1_edge_error(err: EdgeError) -> Self {
        let status = match &err {
            EdgeError::InvalidConfig(_) => StatusCode::BAD_REQUEST,
            EdgeError::Auth(_) => StatusCode::UNAUTHORIZED,
            EdgeError::Sandbox { code, .. } => match *code {
                "INVALID_PATH" | "INVALID_THREAD_ID" | "INVALID_BASE_REF" | "INVALID_ENV"
                | "INVALID_PTY_SIZE" => StatusCode::BAD_REQUEST,
                _ => StatusCode::FORBIDDEN,
            },
            EdgeError::Harness { code, .. } => match *code {
                "FOLDER_UNTRUSTED" | "FOLDER_TRUST_DENIED" => StatusCode::FORBIDDEN,
                "PTY_NOT_FOUND" | "SESSION_NOT_FOUND" | "WORKTREE_NOT_FOUND" => {
                    StatusCode::NOT_FOUND
                }
                "INVALID_TRUST_PATH"
                | "PTY_INVALID_CWD"
                | "PTY_INPUT_TOO_LARGE"
                | "INVALID_PTY_SIZE"
                | "INVALID_INPUT"
                | "UNSUPPORTED_ENGINE" => StatusCode::BAD_REQUEST,
                "PTY_DUPLICATE_SESSION" | "PTY_CLOSED" => StatusCode::CONFLICT,
                "PTY_LIMIT_REACHED" => StatusCode::TOO_MANY_REQUESTS,
                "PTY_UNSUPPORTED" => StatusCode::NOT_IMPLEMENTED,
                _ => StatusCode::INTERNAL_SERVER_ERROR,
            },
            EdgeError::TaskExecutor { code, .. } => match *code {
                "WORKTREE_NOT_FOUND" | "NOT_FOUND" => StatusCode::NOT_FOUND,
                "INVALID_THREAD_ID" | "INVALID_BASE_REF" | "INVALID_REPO" => {
                    StatusCode::BAD_REQUEST
                }
                _ => StatusCode::INTERNAL_SERVER_ERROR,
            },
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        Self::simple(status, err.to_string())
    }

    #[must_use]
    pub fn from_diagnostics_error(err: EdgeError) -> Self {
        let (status, code, message) = match &err {
            EdgeError::Diagnostics { code, message } => {
                let st = match *code {
                    "OFFLINE_MODE" => StatusCode::SERVICE_UNAVAILABLE,
                    "CRASH_NOT_FOUND" => StatusCode::NOT_FOUND,
                    "INVALID_CRASH_ID"
                    | "INVALID_INPUT"
                    | "INVALID_EXPORT_PATH"
                    | "INVALID_INGEST_URL"
                    | "INSECURE_INGEST_URL"
                    | "INVALID_SCREENSHOT_BASE64" => StatusCode::BAD_REQUEST,
                    "TOO_MANY_SCREENSHOTS" | "SCREENSHOT_TOO_LARGE" => {
                        StatusCode::PAYLOAD_TOO_LARGE
                    }
                    "INGEST_UNREACHABLE" | "INGEST_HTTP_ERROR" => StatusCode::BAD_GATEWAY,
                    _ => StatusCode::INTERNAL_SERVER_ERROR,
                };
                (st, (*code).to_string(), message.clone())
            }
            other => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "INTERNAL_ERROR".to_string(),
                other.to_string(),
            ),
        };
        Self {
            status,
            code,
            message,
            include_ok_false: true,
            body: None,
        }
    }

    /// Converts into an Axum HTTP response matching the legacy IPC JSON error contract.
    #[must_use]
    pub fn into_response(self) -> Response {
        if let Some(body) = self.body {
            return (self.status, Json(body)).into_response();
        }
        if self.include_ok_false {
            let body = serde_json::json!({
                "ok": false, "code": self.code, "error": self.message, "message": self.message,
            });
            (self.status, Json(body)).into_response()
        } else {
            (
                self.status,
                Json(serde_json::json!({ "error": self.message })),
            )
                .into_response()
        }
    }

    /// Converts into `(code, message)` for zero-IPC `fdbase-nshm` direct callers.
    #[must_use]
    pub fn into_code_message(self) -> (String, String) {
        (self.code, self.message)
    }
}

#[cfg(test)]
#[path = "services_test.rs"]
mod tests;
