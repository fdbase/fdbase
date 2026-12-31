//! Error types for `fdbase-agent-zeroclaw` (strictly `thiserror`, zero `unwrap`/`expect`).

use thiserror::Error;

use crate::upstream::turn_stop::{TurnStop, TurnStopCode};

/// Unified error type returned by [`crate::FdbZeroClawEngine`] and bridge adapters.
#[derive(Debug, Error)]
pub enum AgentError {
    #[error("model provider error: {0}")]
    Model(String),

    #[error("tool '{tool_name}' failed: {message}")]
    Tool { tool_name: String, message: String },

    #[error("memory provider error: {0}")]
    Memory(String),

    #[error("approval handler error: {0}")]
    Approval(String),

    #[error("budget exhausted: {0}")]
    BudgetExhausted(String),

    #[error("loop breaker triggered: {0}")]
    LoopBroken(String),

    #[error("invalid SOP graph: {0}")]
    SopInvalid(String),

    #[error("invalid engine configuration: {0}")]
    InvalidConfig(String),

    #[error("step timed out after {timeout_ms}ms")]
    StepTimeout { timeout_ms: u64 },

    #[error("turn timed out after {timeout_ms}ms")]
    TurnTimeout { timeout_ms: u64 },

    #[error("agent turn cancelled")]
    Cancelled,

    #[error("internal engine error: {0}")]
    Internal(String),
}

/// Convenience result alias for `fdbase-agent-zeroclaw`.
pub type AgentResult<T> = Result<T, AgentError>;

impl AgentError {
    /// Maps this error to a ZeroClaw [`TurnStop`] classification when applicable.
    #[must_use]
    pub fn turn_stop(&self) -> Option<TurnStop> {
        match self {
            Self::Model(msg) => Some(TurnStop::recoverable(
                TurnStopCode::ProviderUnavailable,
                msg.clone(),
            )),
            Self::BudgetExhausted(msg) => Some(TurnStop::close_out(
                TurnStopCode::BudgetExhausted,
                msg.clone(),
            )),
            Self::LoopBroken(msg) => {
                Some(TurnStop::close_out(TurnStopCode::LoopDetector, msg.clone()))
            }
            Self::StepTimeout { timeout_ms } => Some(TurnStop::recoverable(
                TurnStopCode::StepTimeout,
                format!("step timed out after {timeout_ms}ms"),
            )),
            Self::TurnTimeout { timeout_ms } => Some(TurnStop::close_out(
                TurnStopCode::TurnTimeout,
                format!("turn timed out after {timeout_ms}ms"),
            )),
            Self::Cancelled => Some(TurnStop::close_out(
                TurnStopCode::Cancelled,
                "agent turn cancelled",
            )),
            Self::SopInvalid(msg) | Self::InvalidConfig(msg) => {
                Some(TurnStop::fatal(TurnStopCode::ContextOverflow, msg.clone()))
            }
            Self::Tool { .. } | Self::Memory(_) | Self::Approval(_) | Self::Internal(_) => None,
        }
    }
}
