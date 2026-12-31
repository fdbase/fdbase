//! Typed stop taxonomy for the agent turn path.
//!
//! Adapted from ZeroClaw (`zeroclaw-api/src/turn_stop.rs`, MIT OR Apache-2.0).
//! Every control-flow abort on the turn path carries a [`TurnStop`] so callers
//! can classify outcomes structurally instead of matching message text.

/// How the turn should be treated once it stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnStopClass {
    /// The condition may clear on its own; retrying the turn is reasonable.
    Recoverable,
    /// The turn is over, but its work so far is worth reporting to the user.
    CloseOut,
    /// The turn cannot proceed and retrying it will not help.
    Fatal,
}

/// What stopped the turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnStopCode {
    /// The pattern-based loop detector tripped its circuit breaker.
    LoopDetector,
    /// Consecutive rounds produced byte-identical tool output.
    IdenticalOutput,
    /// The tool loop exhausted an iteration cap: `max_steps` or the
    /// execution-tree iteration budget.
    MaxIterations,
    /// The turn's token or cost budget is spent.
    BudgetExhausted,
    /// The request does not fit the model's context window and history
    /// cannot be trimmed further.
    ContextOverflow,
    /// The provider rejected credentials or authorization.
    ProviderAuth,
    /// No provider/model could serve the request.
    ProviderUnavailable,
    /// A single inference step exceeded its timeout.
    StepTimeout,
    /// The whole turn exceeded its time budget.
    TurnTimeout,
    /// The caller cancelled the turn.
    Cancelled,
    /// A human-in-the-loop approval is required before executing a write tool.
    ApprovalSuspended,
}

/// A typed control-flow abort on the turn path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnStop {
    /// How the turn should be treated.
    pub class: TurnStopClass,
    /// What stopped it.
    pub code: TurnStopCode,
    /// Human-readable description of the stop condition.
    pub detail: String,
}

impl TurnStop {
    /// Build a stop with the given classification and message.
    #[must_use]
    pub fn new(class: TurnStopClass, code: TurnStopCode, detail: impl Into<String>) -> Self {
        Self {
            class,
            code,
            detail: detail.into(),
        }
    }

    /// A stop whose condition may clear on its own.
    #[must_use]
    pub fn recoverable(code: TurnStopCode, detail: impl Into<String>) -> Self {
        Self::new(TurnStopClass::Recoverable, code, detail)
    }

    /// A stop that ends the turn but leaves its work worth reporting.
    #[must_use]
    pub fn close_out(code: TurnStopCode, detail: impl Into<String>) -> Self {
        Self::new(TurnStopClass::CloseOut, code, detail)
    }

    /// A stop that cannot be retried.
    #[must_use]
    pub fn fatal(code: TurnStopCode, detail: impl Into<String>) -> Self {
        Self::new(TurnStopClass::Fatal, code, detail)
    }
}

impl std::fmt::Display for TurnStop {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.detail)
    }
}

impl std::error::Error for TurnStop {}
