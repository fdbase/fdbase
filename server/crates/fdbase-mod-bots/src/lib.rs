//! L3 Core Plugin `core.bots` (`fdbase-mod-bots`): Named Bots, Persistent Chat & Threads
//! (`?since_rev=`), `@mention` / `@all` concurrent routing & final summarizer, built-in `team`
//! collaborative tasks, and Phase 3 Bot x Plugin RBAC declarative capability matrix.
//!
//! Strictly adheres to `no-cross-mod-dep`: depends ONLY on `fdbase-proto` and `fdbase-platform`.

pub mod archive;
pub mod domain;
mod repo;
mod repo_threads;
pub mod service;
mod service_dispatch;
mod service_tasks;
mod trigger_domain;
pub mod trigger_reliability;
mod trigger_repo;
mod trigger_service;

pub use archive::{
    ArchiveCleanroomError, ArchiveRejectionKind, BOT_ARCHIVE_FORMAT_VERSION,
    BotArchiveImportReport, BotArchiveManifest, BotImportOutcome, CleanroomArchive,
    ExportedBotSpec, MAX_ARCHIVE_BYTES, MAX_ARCHIVE_FILES, UNIVERSAL_EXPORT_SKILL_MD, ZipEntrySpec,
    export_bots_archive, import_bots_archive_with_rollback, inspect_and_unpack_cleanroom,
    write_stored_zip,
};

pub use domain::{
    ALLOWED_HARNESS_ENGINES, ALLOWED_PLUGIN_DRIVERS, ALLOWED_TRIGGER_EVENT_TYPES,
    ALLOWED_TRIGGER_KINDS, ALLOWED_TRIGGER_SOURCES, ALLOWED_WORKTREE_MODES,
    LOCAL_HARNESS_BINDING_PLUGIN_ID, MAX_LOCAL_CONCURRENT_TASKS, MentionPlan,
    TEAM_TASK_STATUS_CANCELLED, TEAM_TASK_STATUS_COMPLETED, TEAM_TASK_STATUS_FAILED,
    TEAM_TASK_STATUS_IN_PROGRESS, TEAM_TASK_STATUS_PENDING, TRIGGER_STATUS_FAILED,
    TRIGGER_STATUS_IDLE, TRIGGER_STATUS_RUNNING, TRIGGER_STATUS_SUCCEEDED, compute_next_cron_run,
    encode_local_harness_binding_json, evaluate_bot_plugin_access, extract_mentions,
    parse_local_harness_binding_json, render_trigger_prompt, sanitize_capabilities,
    validate_bot_slug, validate_cron_expr, validate_event_type, validate_harness_engine,
    validate_local_harness_binding, validate_plugin_driver, validate_required_role,
    validate_team_task_transition, validate_trigger_kind, validate_trigger_source,
};
pub use fdbase_proto::dto::bots::{
    BotComputeNodeOptionDto, BotHarnessStatusDto, BotMessageAttachmentDto, BotPluginAccessDecision,
    BotPluginBindingDto, BotPluginBindingInput, BotSummary, BotTeamTaskDto, BotThreadMessageDto,
    BotThreadSummary, BotTriggerDto, BotTriggerRunDto, CancelBotThreadRunResponse,
    CreateBotRequest, CreateBotTeamTaskRequest, CreateBotThreadRequest, CreateBotTriggerRequest,
    EvaluateBotPluginAccessRequest, LocalHarnessBinding, LocalHarnessKind,
    PostBotThreadMessageRequest, PostBotThreadMessageResponse, RunBotTriggerRequest,
    RunBotTriggerResponse, SetBotPluginBindingsRequest, UpdateBotHarnessBindingRequest,
    UpdateBotRequest, UpdateBotTeamTaskRequest, UpdateBotTriggerRequest,
};
pub use service::{
    BotReplyContext, BotReplyExecutor, BotReplyFuture, BotSummaryContext, BotsService,
    SyntheticBotReplyExecutor,
};
pub use trigger_domain::{
    extract_sop_referenced_tools, is_forbidden_sop_tool, validate_sop_graph_json,
};
pub use trigger_reliability::{
    DEFAULT_TRIGGER_TIME_ZONE, FoldedTriggerRunEntry, MAX_PROGRESS_NOTE_TOKENS,
    RETRY_BACKOFF_MINUTES, TRIGGER_STATUS_PASSED, TRIGGER_STATUS_SETUP_WAIT,
    TriggerFailureRecovery, compute_next_cron_run_in_tz, describe_cron_schedule_zh,
    describe_trigger_schedule_zh, fold_consecutive_pass_runs, is_quiet_pass_reply,
    plan_trigger_failure_recovery, validate_progress_note, validate_time_zone,
    wrap_progress_note_with_nonce,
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
