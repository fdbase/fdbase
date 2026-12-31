//! L3 Core Plugin `core.bots` (`fdbase-mod-bots`): Named Bots, Persistent Chat & Threads
//! (`?since_rev=`), `@mention` / `@all` concurrent routing & final summarizer, built-in `team`
//! collaborative tasks, and Phase 3 Bot x Plugin RBAC declarative capability matrix.
//!
//! Strictly adheres to `no-cross-mod-dep`: depends ONLY on `fdbase-proto` and `fdbase-platform`.

pub mod domain;
mod repo;
pub mod service;

pub use domain::{
    ALLOWED_HARNESS_ENGINES, ALLOWED_PLUGIN_DRIVERS, MentionPlan, TEAM_TASK_STATUS_CANCELLED,
    TEAM_TASK_STATUS_COMPLETED, TEAM_TASK_STATUS_FAILED, TEAM_TASK_STATUS_IN_PROGRESS,
    TEAM_TASK_STATUS_PENDING, evaluate_bot_plugin_access, extract_mentions, sanitize_capabilities,
    validate_bot_slug, validate_harness_engine, validate_plugin_driver, validate_required_role,
    validate_team_task_transition,
};
pub use fdbase_proto::dto::bots::{
    BotPluginAccessDecision, BotPluginBindingDto, BotPluginBindingInput, BotSummary,
    BotTeamTaskDto, BotThreadMessageDto, BotThreadSummary, CreateBotRequest,
    CreateBotTeamTaskRequest, CreateBotThreadRequest, EvaluateBotPluginAccessRequest,
    PostBotThreadMessageRequest, PostBotThreadMessageResponse, SetBotPluginBindingsRequest,
    UpdateBotRequest, UpdateBotTeamTaskRequest,
};
pub use service::{
    BotReplyContext, BotReplyExecutor, BotReplyFuture, BotSummaryContext, BotsService,
    SyntheticBotReplyExecutor,
};

use fdbase_proto::{FdbModule, ModuleMeta};

/// Lifecycle registration handle for the `core.bots` module.
#[derive(Debug, Default, Clone, Copy)]
pub struct BotsModule;

impl BotsModule {
    pub const MODULE_ID: &'static str = "bots";

    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl FdbModule for BotsModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            id: Self::MODULE_ID,
            name: "Bots",
            version: env!("CARGO_PKG_VERSION"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn module_metadata_matches_bots_contract() {
        let module = BotsModule::new();
        let meta = module.meta();
        assert_eq!(meta.id, "bots");
        assert_eq!(meta.name, "Bots");
        assert_eq!(
            fdbase_proto::dto::plugins::plugin_id_for_module(meta.id),
            Some(fdbase_proto::dto::plugins::CORE_PLUGIN_BOTS)
        );
    }
}
