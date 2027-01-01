//! Shared Axum application state and stream cancellation registry.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use fdbase_core::CoreServices;
use fdbase_ext::{
    FitoutService, McpService, MemoryHub, ModuleRegistry, SearchHub, SkillStore, ToolRegistry,
    WireHub,
};
use fdbase_mod_bots::BotsService;
use fdbase_mod_calendar::CalendarService;
use fdbase_mod_channels::ChannelsService;
use fdbase_mod_chat::ChatService;
use fdbase_mod_collab::CollabService;
use fdbase_mod_connectors::ConnectorsService;
use fdbase_mod_devstudio::DevStudioService;
use fdbase_mod_gitkb::GitKbService;
use fdbase_mod_kb::KbService;
use fdbase_mod_meetings::MeetingsService;
use fdbase_mod_memory_dreamer::MemoryDreamerRepo;
use fdbase_mod_ontology::OntologyService;
use fdbase_mod_projects::ProjectsService;
use fdbase_mod_refinery::RefineryService;
use fdbase_mod_tables::TablesService;
use fdbase_mod_workflows::WorkflowService;
use fdbase_platform::PlatformConfig;
use fdbase_platform::blob::BlobStore;
use fdbase_proto::{AppError, ConversationId};
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;
use uuid::Uuid;

pub use crate::bot_executor::GatewayBotReplyExecutor;
pub use crate::chat_bridge::{
    CachedSessionOpening, CoreChatBridge, SessionNonceCache, SessionOpeningCache,
};

use crate::canvas_service::{CanvasService, CanvasServiceDeps};
use crate::compat_state::CompatRuntimeState;
use crate::search::build_default_search_hub;
use crate::tools::{
    build_default_tool_registry, register_canvas_tools, register_node_dispatch_tools,
};

/// Active runtime services attached when running with PostgreSQL 17 and storage configured.
pub struct RuntimeServices {
    pub core: Arc<CoreServices>,
    pub chat: Arc<ChatService>,
    pub kb: Arc<KbService>,
    pub tables: Arc<TablesService>,
    pub calendar: Arc<CalendarService>,
    pub meetings: Arc<MeetingsService>,
    pub projects: Arc<ProjectsService>,
    pub collab: Arc<CollabService>,
    pub refinery: Arc<RefineryService>,
    pub gitkb: Arc<GitKbService>,
    pub workflows: Arc<WorkflowService>,
    pub ontology: Arc<OntologyService>,
    pub connectors: Arc<ConnectorsService>,
    pub channels: Arc<ChannelsService>,
    pub devstudio: Arc<DevStudioService>,
    pub bots: Arc<BotsService>,
    pub canvases: Arc<CanvasService>,
    pub fitout: Arc<FitoutService>,
    pub updater: Arc<fdbase_updater::UpdaterService>,
    pub modules: Arc<ModuleRegistry>,
    pub tools: Arc<ToolRegistry>,
    pub wire: Arc<WireHub>,
    pub mcp: Arc<McpService>,
    pub memory: Arc<MemoryHub>,
    pub memory_dreamer: Arc<MemoryDreamerRepo>,
    pub skills: Arc<SkillStore>,
    pub search: Arc<SearchHub>,
    pub blobs: BlobStore,
    pub chat_bridge: Arc<CoreChatBridge>,
}

impl std::fmt::Debug for RuntimeServices {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RuntimeServices")
            .field("core", &self.core)
            .field("chat", &self.chat)
            .field("kb", &self.kb)
            .field("tables", &self.tables)
            .field("calendar", &self.calendar)
            .field("meetings", &self.meetings)
            .field("projects", &self.projects)
            .field("collab", &self.collab)
            .field("refinery", &self.refinery)
            .field("gitkb", &self.gitkb)
            .field("workflows", &self.workflows)
            .field("ontology", &self.ontology)
            .field("connectors", &self.connectors)
            .field("channels", &self.channels)
            .field("devstudio", &self.devstudio)
            .field("bots", &self.bots)
            .field("fitout", &self.fitout)
            .field("updater", &self.updater)
            .field("blobs", &self.blobs)
            .finish_non_exhaustive()
    }
}

/// Registered active stream cancellation entry keyed by conversation ID.
#[derive(Debug, Clone)]
struct ActiveStreamEntry {
    stream_id: Uuid,
    cancel: CancellationToken,
}

/// Shared application state wired into all Axum handlers.
#[derive(Debug, Clone)]
pub struct AppState {
    pub config: PlatformConfig,
    pub web_dist_dir: PathBuf,
    pub services: Option<Arc<RuntimeServices>>,
    pub compat: Arc<CompatRuntimeState>,
    pub tracker: TaskTracker,
    pub shutdown: CancellationToken,
    /// Optional per-run CSPRNG bootstrap token enabling `POST /api/v1/local/bootstrap-session`
    /// strictly in `fdbase local` mode.
    pub local_bootstrap_token: Option<String>,
    active_streams: Arc<RwLock<HashMap<ConversationId, ActiveStreamEntry>>>,
}

/// Backwards-compatible alias for [`AppState`].
pub type ServerState = AppState;

impl AppState {
    /// Creates a lightweight stateless `AppState` suitable for health/version/OpenAPI checks and unit tests.
    #[must_use]
    pub fn stateless(config: PlatformConfig) -> Self {
        Self {
            config,
            web_dist_dir: resolve_default_web_dist_dir(),
            services: None,
            compat: Arc::new(CompatRuntimeState::new()),
            tracker: TaskTracker::new(),
            shutdown: CancellationToken::new(),
            local_bootstrap_token: None,
            active_streams: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    /// Creates a full production `AppState` wired to PG17 core, chat, kb, tables, calendar, meetings, projects, collab, refinery, updater, modules, and blob storage.
    #[must_use]
    // reason: wires all L3 module services into AppState at server bootstrap
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        config: PlatformConfig,
        core: Arc<CoreServices>,
        chat: Arc<ChatService>,
        kb: Arc<KbService>,
        tables: Arc<TablesService>,
        calendar: Arc<CalendarService>,
        meetings: Arc<MeetingsService>,
        projects: Arc<ProjectsService>,
        collab: Arc<CollabService>,
        refinery: Arc<RefineryService>,
        gitkb: Arc<GitKbService>,
        workflows: Arc<WorkflowService>,
        ontology: Arc<OntologyService>,
        connectors: Arc<ConnectorsService>,
        channels: Arc<ChannelsService>,
        devstudio: Arc<DevStudioService>,
        bots: Arc<BotsService>,
        updater: Arc<fdbase_updater::UpdaterService>,
        modules: Arc<ModuleRegistry>,
        blobs: BlobStore,
        shutdown: CancellationToken,
    ) -> Self {
        let mcp = Arc::new(McpService::new(core.db.clone(), core.secrets.clone()));
        let memory = Arc::new(MemoryHub::new(
            core.db.pool().clone(),
            Some(Arc::clone(&mcp)),
        ));
        let memory_dreamer = Arc::new(MemoryDreamerRepo::new(core.db.pool().clone()));
        let bot_executor = Arc::new(GatewayBotReplyExecutor::new(
            Arc::clone(&core),
            Arc::clone(&memory),
            Arc::clone(&kb),
            Arc::clone(&tables),
            Arc::clone(&projects),
        ));
        let bots = Arc::new(bots.with_executor_override(
            Arc::clone(&bot_executor) as Arc<dyn fdbase_mod_bots::BotReplyExecutor>
        ));
        let tools = match build_default_tool_registry(
            Arc::clone(&kb),
            Arc::clone(&tables),
            Arc::clone(&calendar),
            Arc::clone(&meetings),
            Arc::clone(&projects),
            Arc::clone(&collab),
            Arc::clone(&refinery),
            Arc::clone(&gitkb),
            Arc::clone(&workflows),
            Arc::clone(&ontology),
            Arc::clone(&bots),
            Arc::clone(&memory),
            core.plugins.clone(),
        ) {
            Ok(reg) => reg,
            Err(err) => {
                tracing::error!(error = %err, "failed initializing default tool registry");
                Arc::new(ToolRegistry::new())
            }
        };
        bot_executor.attach_tool_registry(Arc::clone(&tools));
        bot_executor.attach_mcp_service(Arc::clone(&mcp));
        let search = match build_default_search_hub(
            Arc::clone(&core),
            Arc::clone(&chat),
            Arc::clone(&kb),
            Arc::clone(&tables),
            Arc::clone(&calendar),
            Arc::clone(&meetings),
            Arc::clone(&projects),
            Arc::clone(&refinery),
            Arc::clone(&ontology),
            Arc::clone(&memory),
        ) {
            Ok(hub) => hub,
            Err(err) => {
                tracing::error!(error = %err, "failed initializing default search hub");
                Arc::new(SearchHub::new())
            }
        };
        let wire = Arc::new(WireHub::new(Arc::clone(&tools)));
        let canvases = Arc::new(CanvasService::new(CanvasServiceDeps {
            db: core.db.clone(),
            core: Arc::clone(&core),
            kb: Arc::clone(&kb),
            chat: Arc::clone(&chat),
            tables: Arc::clone(&tables),
            calendar: Arc::clone(&calendar),
            bots: Arc::clone(&bots),
            workflows: Arc::clone(&workflows),
            projects: Arc::clone(&projects),
            meetings: Arc::clone(&meetings),
            memory: Arc::clone(&memory),
            wire: Arc::clone(&wire),
        }));
        if let Err(err) = register_canvas_tools(&tools, Arc::clone(&canvases)) {
            tracing::error!(error = %err, "failed registering canvas agent tools");
        }
        let compat = Arc::new(CompatRuntimeState::new());
        bot_executor.attach_compat_state(Arc::clone(&compat));
        if let Err(err) =
            register_node_dispatch_tools(&tools, Arc::clone(&compat), Some(Arc::clone(&core)))
        {
            tracing::error!(error = %err, "failed registering node_run_task delegation tool");
        }
        let skills = Arc::new(SkillStore::new(core.db.clone()));
        let fitout = Arc::new(FitoutService::new(core.db.clone()));
        let chat_bridge = Arc::new(CoreChatBridge::new(
            Arc::clone(&core),
            Arc::clone(&tools),
            Arc::clone(&memory),
            Arc::clone(&skills),
        ));
        let services = Arc::new(RuntimeServices {
            core,
            chat,
            kb,
            tables,
            calendar,
            meetings,
            projects,
            collab,
            refinery,
            gitkb,
            workflows,
            ontology,
            connectors,
            channels,
            devstudio,
            bots,
            canvases,
            fitout,
            updater,
            modules,
            tools,
            wire,
            mcp,
            memory,
            memory_dreamer,
            skills,
            search,
            blobs,
            chat_bridge,
        });
        Self {
            config,
            web_dist_dir: resolve_default_web_dist_dir(),
            services: Some(services),
            compat,
            tracker: TaskTracker::new(),
            shutdown,
            local_bootstrap_token: None,
            active_streams: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    /// Overrides the static SPA distribution directory (defaults to [`resolve_default_web_dist_dir`]).
    #[must_use]
    pub fn with_web_dist_dir(mut self, dir: PathBuf) -> Self {
        self.web_dist_dir = dir;
        self
    }

    /// Configures the per-run local bootstrap token (enabling `POST /api/v1/local/bootstrap-session`
    /// exclusively for `fdbase local`).
    #[must_use]
    pub fn with_local_bootstrap_token(mut self, token: Option<String>) -> Self {
        self.local_bootstrap_token = token;
        self
    }

    /// Overrides the shared shutdown `CancellationToken`.
    #[must_use]
    pub fn with_shutdown(mut self, shutdown: CancellationToken) -> Self {
        self.shutdown = shutdown;
        self
    }

    /// Returns the attached runtime services or a configuration error in stateless mode.
    pub fn require_services(&self) -> Result<&Arc<RuntimeServices>, AppError> {
        self.services.as_ref().ok_or_else(|| {
            AppError::Config(
                "server runtime services are not initialized (DATABASE_URL required)".into(),
            )
        })
    }

    /// Registers a new active stream for `conversation_id`, cancelling any previous in-flight
    /// stream on the same conversation. Returns `(stream_id, child_cancel_token)`.
    pub async fn register_stream(
        &self,
        conversation_id: ConversationId,
    ) -> (Uuid, CancellationToken) {
        let stream_id = Uuid::new_v4();
        let cancel = self.shutdown.child_token();
        let mut guard = self.active_streams.write().await;
        if let Some(previous) = guard.insert(
            conversation_id,
            ActiveStreamEntry {
                stream_id,
                cancel: cancel.clone(),
            },
        ) {
            previous.cancel.cancel();
        }
        (stream_id, cancel)
    }

    /// Cancels any active stream for `conversation_id`. Returns `true` if a stream was active.
    pub async fn cancel_stream(&self, conversation_id: ConversationId) -> bool {
        let removed = {
            let mut guard = self.active_streams.write().await;
            guard.remove(&conversation_id)
        };
        if let Some(entry) = removed {
            entry.cancel.cancel();
            true
        } else {
            false
        }
    }

    /// Removes the active stream entry only if it matches `stream_id`.
    pub async fn clear_stream(&self, conversation_id: ConversationId, stream_id: Uuid) {
        let mut guard = self.active_streams.write().await;
        if guard
            .get(&conversation_id)
            .is_some_and(|entry| entry.stream_id == stream_id)
        {
            guard.remove(&conversation_id);
        }
    }

    /// Cancels all active streams (invoked during graceful shutdown).
    pub async fn cancel_all_streams(&self) {
        let entries: Vec<ActiveStreamEntry> = {
            let mut guard = self.active_streams.write().await;
            guard.drain().map(|(_, v)| v).collect()
        };
        for entry in entries {
            entry.cancel.cancel();
        }
    }
}

/// Resolves the default SPA distribution directory for the monorepo layout:
/// 1. `FDBASE_WEB_DIST_DIR` (if set and non-empty),
/// 2. `./apps/web/dist` (if present as a directory),
/// 3. `../apps/web/dist` (if present as a directory),
/// 4. fallback `../apps/web/dist`.
#[must_use]
pub fn resolve_default_web_dist_dir() -> PathBuf {
    resolve_web_dist_dir_with(|key| std::env::var(key).ok(), |path| path.is_dir())
}

fn resolve_web_dist_dir_with<F, D>(lookup: F, is_dir: D) -> PathBuf
where
    F: Fn(&str) -> Option<String>,
    D: Fn(&std::path::Path) -> bool,
{
    if let Some(val) = lookup("FDBASE_WEB_DIST_DIR") {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let local = PathBuf::from("./apps/web/dist");
    if is_dir(&local) {
        return local;
    }
    let parent = PathBuf::from("../apps/web/dist");
    if is_dir(&parent) {
        return parent;
    }
    parent
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_web_dist_dir_prefers_env_then_local_then_parent_fallback() {
        assert_eq!(
            resolve_web_dist_dir_with(
                |k| (k == "FDBASE_WEB_DIST_DIR").then(|| " /custom/web/dist ".to_string()),
                |_| true,
            ),
            PathBuf::from("/custom/web/dist")
        );

        assert_eq!(
            resolve_web_dist_dir_with(
                |_| Some("   ".to_string()),
                |p| p == std::path::Path::new("./apps/web/dist"),
            ),
            PathBuf::from("./apps/web/dist")
        );

        assert_eq!(
            resolve_web_dist_dir_with(|_| None, |p| p == std::path::Path::new("../apps/web/dist"),),
            PathBuf::from("../apps/web/dist")
        );

        assert_eq!(
            resolve_web_dist_dir_with(|_| None, |_| false),
            PathBuf::from("../apps/web/dist")
        );
    }
}
