//! ADR-0006 P2 Memory Evolution HTTP routes (M1–M7 & E4/E5/E7).

pub mod dream_decide;
pub mod dream_dto;
pub mod dream_trigger;
pub mod ops;
pub mod policy;

use axum::Router;
use axum::routing::{get, post};

use crate::state::AppState;

pub use dream_decide::*;
pub use dream_dto::*;
pub use dream_trigger::*;
pub use ops::*;
pub use policy::*;

/// Mounts all Memory Evolution (M1–M7 & E4/E5/E7) endpoints.
pub fn memory_evolution_router() -> Router<AppState> {
    Router::new()
        // Memory Evolution (ADR-0006 P2 M1–M7 & E4/E5/E7)
        .route(
            "/api/v1/spaces/{space_id}/memory/policy",
            get(get_memory_policy).put(update_memory_policy),
        )
        .route(
            "/api/v1/spaces/{space_id}/memory/dream-runs",
            get(list_dream_runs),
        )
        .route(
            "/api/v1/spaces/{space_id}/memory/dream-runs/trigger",
            post(trigger_dream_run),
        )
        .route(
            "/api/v1/spaces/{space_id}/memory/dream-runs/{run_id}/undo",
            post(undo_dream_run),
        )
        .route(
            "/api/v1/spaces/{space_id}/memory/dream-runs/{run_id}/proposals/decide",
            post(decide_dream_run_proposals),
        )
        .route(
            "/api/v1/spaces/{space_id}/memory/dream-runs/{run_id}/decide",
            post(decide_dream_run_proposals),
        )
        .route(
            "/api/v1/me/memory/preference-opt-in",
            get(get_preference_opt_in).put(update_preference_opt_in),
        )
        .route(
            "/api/v1/users/me/memory/cross-space-preferences",
            get(get_preference_opt_in).put(update_preference_opt_in),
        )
        .route(
            "/api/v1/spaces/{space_id}/memory/projection/writeback",
            post(memory_projection_writeback),
        )
        .route(
            "/api/v1/spaces/{space_id}/memory/batch-import",
            post(batch_import_memory),
        )
        .route(
            "/api/v1/spaces/{space_id}/memory/import",
            post(batch_import_memory),
        )
        .route(
            "/api/v1/spaces/{space_id}/memory/search-history",
            post(search_memory_history),
        )
        .route(
            "/api/v1/spaces/{space_id}/memory/forget-subject",
            post(forget_memory_subject),
        )
        .route(
            "/api/v1/spaces/{space_id}/memory/rtbf/export",
            post(forget_memory_subject),
        )
        .route(
            "/api/v1/spaces/{space_id}/memory/metrics",
            get(get_memory_metrics),
        )
}
