//! Execution-tree iteration budget and per-turn token/step budget control.
//!
//! Adapted from ZeroClaw (`zeroclaw-kernel/src/agent/execution_tree_budget.rs`, MIT OR Apache-2.0).

use std::fmt;
use std::future::Future;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use tokio::task_local;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExecutionTreeBudgetRole {
    Root,
    Child,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExecutionTreeReservation {
    Iteration,
    FinalCompletion,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ExecutionTreeBudgetExhausted;

impl fmt::Display for ExecutionTreeBudgetExhausted {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("execution tree iteration budget exhausted")
    }
}

impl std::error::Error for ExecutionTreeBudgetExhausted {}

/// Shared atomic iteration budget across a root agent turn and any nested sub-turns.
#[derive(Clone, Debug)]
pub struct ExecutionTreeBudget {
    remaining: Arc<AtomicUsize>,
    role: ExecutionTreeBudgetRole,
}

task_local! {
    static ACTIVE_EXECUTION_TREE_BUDGET: Option<ExecutionTreeBudget>;
}

impl ExecutionTreeBudget {
    #[must_use]
    pub fn from_limit(limit: Option<usize>) -> Option<Self> {
        limit.filter(|&limit| limit > 0).map(Self::root)
    }

    #[must_use]
    pub fn root(limit: usize) -> Self {
        Self {
            remaining: Arc::new(AtomicUsize::new(limit.max(1))),
            role: ExecutionTreeBudgetRole::Root,
        }
    }

    #[must_use]
    pub fn child(&self) -> Self {
        Self {
            remaining: Arc::clone(&self.remaining),
            role: ExecutionTreeBudgetRole::Child,
        }
    }

    #[must_use]
    pub const fn role(&self) -> ExecutionTreeBudgetRole {
        self.role
    }

    #[must_use]
    pub fn remaining(&self) -> usize {
        self.remaining.load(Ordering::Acquire)
    }

    pub fn reserve(&self) -> Result<ExecutionTreeReservation, ExecutionTreeBudgetExhausted> {
        loop {
            let remaining = self.remaining.load(Ordering::Acquire);
            let reservation = match (self.role, remaining) {
                (_, 0) => return Err(ExecutionTreeBudgetExhausted),
                (ExecutionTreeBudgetRole::Child, 1) => return Err(ExecutionTreeBudgetExhausted),
                (ExecutionTreeBudgetRole::Root, 1) => ExecutionTreeReservation::FinalCompletion,
                _ => ExecutionTreeReservation::Iteration,
            };
            if self
                .remaining
                .compare_exchange(
                    remaining,
                    remaining.saturating_sub(1),
                    Ordering::AcqRel,
                    Ordering::Acquire,
                )
                .is_ok()
            {
                return Ok(reservation);
            }
        }
    }

    #[must_use]
    pub fn current() -> Option<Self> {
        ACTIVE_EXECUTION_TREE_BUDGET
            .try_with(Clone::clone)
            .ok()
            .flatten()
    }

    pub async fn scope<F>(budget: Self, future: F) -> F::Output
    where
        F: Future,
    {
        Self::scope_optional(Some(budget), future).await
    }

    pub async fn scope_optional<F>(budget: Option<Self>, future: F) -> F::Output
    where
        F: Future,
    {
        ACTIVE_EXECUTION_TREE_BUDGET.scope(budget, future).await
    }
}
