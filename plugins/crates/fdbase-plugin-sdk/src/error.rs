//! Error types for the FDBase Wire v2 Plugin SDK.

use thiserror::Error;

/// Unified error type returned by SDK validation, transport, and RPC operations.
#[derive(Debug, Error)]
pub enum SdkError {
    /// Manifest v2 schema or security invariant violation.
    #[error("invalid manifest: {0}")]
    InvalidManifest(String),

    /// Wire v2 JSON-RPC 2.0 framing or serialization error.
    #[error("protocol error: {0}")]
    Protocol(String),

    /// WebSocket transport or connection lifecycle failure.
    #[error("transport error: {0}")]
    Transport(String),

    /// Authentication or authorization rejection during handshake.
    #[error("authentication failed: {0}")]
    Auth(String),

    /// Handshake, heartbeat, or RPC call timed out.
    #[error("timeout: {0}")]
    Timeout(String),

    /// Operation was cancelled via `rpc.cancel` or shutdown token.
    #[error("operation cancelled")]
    Cancelled,

    /// Remote JSON-RPC 2.0 error returned by peer.
    #[error("rpc error ({code}): {message}")]
    Rpc { code: i32, message: String },

    /// Underlying I/O error.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

impl From<fdbase_ext_schema::SchemaError> for SdkError {
    fn from(err: fdbase_ext_schema::SchemaError) -> Self {
        Self::InvalidManifest(err.to_string())
    }
}
