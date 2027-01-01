//! Production Axum 0.8 HTTP + SSE server for FDBase Rust.

pub mod auth;
pub mod bot_executor;
mod bot_executor_harness;
pub mod bot_tools;
mod bot_tools_node;
pub mod bot_trigger_scheduler;
pub mod canvas_service;
pub mod chat_bridge;
mod chat_bridge_session;
pub mod compat_state;
pub mod error;
pub mod middleware;
pub mod openapi;
pub mod routes;
pub mod search;
mod spa;
pub mod state;
pub mod tools;
mod zeroclaw_bot_adapters;
mod zeroclaw_bot_sink;
pub mod zeroclaw_bridge;

use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::routing::{delete, get, patch, post};
use fdbase_ext::ModuleRegistry;
use fdbase_mod_bots::BotsModule;
use fdbase_mod_calendar::CalendarModule;
use fdbase_mod_channels::ChannelsModule;
use fdbase_mod_chat::ChatModule;
use fdbase_mod_collab::CollabModule;
use fdbase_mod_connectors::ConnectorsModule;
use fdbase_mod_devstudio::DevStudioModule;
use fdbase_mod_gitkb::GitKbModule;
use fdbase_mod_kb::KbModule;
use fdbase_mod_meetings::MeetingsModule;
use fdbase_mod_memory_dreamer::MemoryDreamerModule;
use fdbase_mod_ontology::OntologyModule;
use fdbase_mod_projects::ProjectsModule;
use fdbase_mod_refinery::RefineryModule;
use fdbase_mod_tables::TablesModule;
use fdbase_mod_workflows::WorkflowsModule;
use fdbase_platform::PlatformConfig;
use fdbase_proto::AppError;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use tower_http::trace::TraceLayer;

pub use auth::{AuthPrincipal, AuthToken};
pub use bot_trigger_scheduler::{
    BotTriggerSchedulerConfig, fire_bot_event_triggers_async, run_single_bot_trigger_tick,
    spawn_bot_trigger_scheduler,
};
pub use error::{ApiError, ApiResult};
pub use openapi::{ApiDoc, openapi_spec};
pub use state::{AppState, CoreChatBridge, GatewayBotReplyExecutor, RuntimeServices, ServerState};

/// Builds the complete Axum 0.8 application router wired to `AppState`.
pub fn build_router(state: AppState) -> Router {
    let cors = middleware::build_cors_layer(&state.config.cors_origins);
    Router::new()
        // Public system endpoints
        .route("/healthz", get(routes::system::healthz))
        .route(
            "/api/v1/system/version",
            get(routes::system::system_version),
        )
        .route("/api/v1/openapi.json", get(routes::system::openapi_json))
        // Setup wizard (public) & 60-second onboarding
        .merge(routes::setup::router())
        // Local desktop zero-config bootstrap & portable encrypted backup/restore/sync
        .route(
            "/api/v1/local/bootstrap-session",
            post(routes::local::bootstrap_session),
        )
        .route(
            "/api/v1/local/backups",
            post(routes::local::create_encrypted_backup),
        )
        .route(
            "/api/v1/local/backups/verify-or-restore",
            post(routes::local::verify_or_restore_backup),
        )
        .route(
            "/api/v1/local/backups/sync-remote",
            post(routes::local::sync_backup_to_remote),
        )
        // Auth, sessions, API tokens, OIDC & org members
        .route("/api/v1/auth/login", post(routes::auth::login))
        .route("/api/v1/auth/me", get(routes::auth::me))
        .route("/api/v1/auth/logout", post(routes::auth::logout))
        .route(
            "/api/v1/auth/pair-codes",
            post(routes::compat::create_pair_code),
        )
        .route(
            "/api/v1/auth/pair-codes/redeem",
            post(routes::compat::redeem_pair_code),
        )
        .route(
            "/api/v1/auth/web-ticket",
            post(routes::compat::create_web_ticket),
        )
        .route(
            "/api/v1/auth/web-ticket/redeem",
            post(routes::compat::redeem_web_ticket),
        )
        // Multi-client compatibility handshake, unified shell bootstrap & compute-node bridge
        .route(
            "/api/v1/capabilities",
            get(routes::compat::get_capabilities),
        )
        .route(
            "/api/v1/shell/bootstrap",
            get(routes::compat::shell_bootstrap),
        )
        .route(
            "/api/v1/compute-nodes/heartbeat",
            post(routes::compat::compute_node_heartbeat),
        )
        .route(
            "/api/v1/compute-nodes/{slug}/ws",
            get(routes::compat::compute_node_ws),
        )
        .route("/api/v1/auth/sessions", get(routes::auth::list_sessions))
        .route(
            "/api/v1/auth/sessions/{id}",
            delete(routes::auth::revoke_session),
        )
        .route(
            "/api/v1/auth/tokens",
            get(routes::auth::list_api_tokens).post(routes::auth::create_api_token),
        )
        .route(
            "/api/v1/auth/tokens/{id}/rotate",
            post(routes::auth::rotate_api_token),
        )
        .route(
            "/api/v1/auth/tokens/{id}",
            delete(routes::auth::revoke_api_token),
        )
        .route(
            "/api/v1/auth/oidc/providers",
            get(routes::oidc::list_public_providers),
        )
        .route(
            "/api/v1/auth/oidc/{slug}/start",
            post(routes::oidc::start_login),
        )
        .route(
            "/api/v1/auth/oidc/{slug}/callback",
            post(routes::oidc::complete_callback),
        )
        .route(
            "/api/v1/oidc/providers",
            get(routes::oidc::list_providers).post(routes::oidc::create_provider),
        )
        .route(
            "/api/v1/oidc/providers/{id}",
            delete(routes::oidc::delete_provider),
        )
        .route(
            "/api/v1/shares",
            get(routes::shares::list_share_links).post(routes::shares::create_share_link),
        )
        .route(
            "/api/v1/shares/{id}",
            delete(routes::shares::revoke_share_link),
        )
        .route(
            "/api/v1/public/shares/{token}",
            post(routes::shares::access_public_share),
        )
        .route(
            "/api/v1/members",
            get(routes::auth::list_members).post(routes::auth::create_member),
        )
        .route("/api/v1/members/{id}", patch(routes::auth::update_member))
        // Spaces & membership
        .route(
            "/api/v1/spaces",
            get(routes::spaces::list_spaces).post(routes::spaces::create_space),
        )
        .route(
            "/api/v1/spaces/{id}",
            patch(routes::spaces::update_space).delete(routes::spaces::delete_space),
        )
        .route(
            "/api/v1/spaces/{id}/members",
            get(routes::spaces::list_space_members).put(routes::spaces::upsert_space_member),
        )
        .route(
            "/api/v1/spaces/{id}/members/{user_id}",
            delete(routes::spaces::remove_space_member),
        )
        // Pluggable MemoryHub (ADR-0002 Step 3)
        .route(
            "/api/v1/spaces/{space_id}/memory",
            get(routes::memory::list_memory),
        )
        .route(
            "/api/v1/spaces/{space_id}/memory/ingest",
            post(routes::memory::ingest_memory),
        )
        .route(
            "/api/v1/spaces/{space_id}/memory/recall",
            post(routes::memory::recall_memory),
        )
        .route(
            "/api/v1/spaces/{space_id}/memory/config",
            get(routes::memory::get_memory_config).put(routes::memory::update_memory_config),
        )
        .route(
            "/api/v1/spaces/{space_id}/memory/{entry_id}",
            patch(routes::memory::update_memory).delete(routes::memory::forget_memory),
        )
        .route(
            "/api/v1/spaces/{space_id}/memory/{entry_id}/versions",
            get(routes::memory::list_memory_versions),
        )
        .route(
            "/api/v1/spaces/{space_id}/memory/{entry_id}/restore",
            post(routes::memory::restore_memory_version),
        )
        .merge(routes::memory_evolution::memory_evolution_router())
        // Unified Knowledge Workspace (`core.workspace`, ADR-0005 Phase 1)
        .route(
            "/api/v1/spaces/{space_id}/workspace/nodes",
            get(routes::workspace::list_workspace_nodes)
                .post(routes::workspace::create_workspace_node),
        )
        .route(
            "/api/v1/spaces/{space_id}/workspace/memory-projection",
            get(routes::workspace::list_workspace_memory_projection_nodes),
        )
        .route(
            "/api/v1/spaces/{space_id}/workspace/nodes/reorder",
            post(routes::workspace::reorder_workspace_nodes),
        )
        .route(
            "/api/v1/workspace/nodes/{id}",
            patch(routes::workspace::update_workspace_node)
                .delete(routes::workspace::delete_workspace_node),
        )
        .route(
            "/api/v1/workspace/nodes/{id}/duplicate",
            post(routes::workspace::duplicate_workspace_node),
        )
        .merge(routes::workspace::trash_router())
        .merge(routes::workspace_flow::router())
        // Core Plugin `core.bots` (Named Bots, RBAC Plugin Matrix, Threads, Team MCP & Triggers)
        .merge(routes::bots::router())
        // LLM gateway & usage
        .route("/api/v1/gateway/models", get(routes::gateway::list_models))
        .route(
            "/api/v1/providers",
            get(routes::gateway::list_providers).post(routes::gateway::create_provider),
        )
        .route(
            "/api/v1/providers/{id}",
            patch(routes::gateway::update_provider).delete(routes::gateway::delete_provider),
        )
        .route(
            "/api/v1/providers/{id}/test",
            post(routes::gateway::test_provider),
        )
        .route("/api/v1/usage", get(routes::gateway::usage_summary))
        // HITL approvals
        .route(
            "/api/v1/approvals",
            get(routes::approvals::list_approvals).post(routes::approvals::create_approval),
        )
        .route(
            "/api/v1/approvals/{id}",
            get(routes::approvals::get_approval),
        )
        .route(
            "/api/v1/approvals/{id}/decide",
            post(routes::approvals::decide_approval),
        )
        // Audit, settings & Core Plugins
        .route("/api/v1/audit", get(routes::audit::list_audit))
        .route(
            "/api/v1/settings",
            get(routes::settings::get_settings).patch(routes::settings::update_settings),
        )
        .route(
            "/api/v1/plugins",
            get(routes::plugins::list_plugins).patch(routes::plugins::update_plugin_state),
        )
        // Chat & streaming
        .route(
            "/api/v1/conversations",
            get(routes::chat::list_conversations).post(routes::chat::create_conversation),
        )
        .route(
            "/api/v1/conversations/{id}",
            get(routes::chat::get_conversation)
                .patch(routes::chat::update_conversation)
                .delete(routes::chat::delete_conversation),
        )
        .route(
            "/api/v1/conversations/{id}/messages",
            get(routes::chat::list_messages),
        )
        .route(
            "/api/v1/conversations/{id}/messages/stream",
            post(routes::chat::stream_message),
        )
        .route(
            "/api/v1/conversations/{id}/messages/{message_id}/edit",
            post(routes::chat::edit_message_and_resend),
        )
        .route(
            "/api/v1/conversations/{id}/messages/{message_id}/regenerate",
            post(routes::chat::regenerate_message),
        )
        .route(
            "/api/v1/conversations/{id}/auto-title",
            post(routes::chat::auto_title_conversation),
        )
        .route(
            "/api/v1/conversations/{id}/compactions",
            get(routes::chat::list_compactions),
        )
        .route(
            "/api/v1/conversations/{id}/stop",
            post(routes::chat::stop_stream),
        )
        .route("/api/v1/chat/search", get(routes::chat::search_messages))
        // Knowledge base & files
        .route(
            "/api/v1/kb/folders",
            get(routes::kb::list_folders).post(routes::kb::create_folder),
        )
        .route(
            "/api/v1/kb/folders/{id}",
            patch(routes::kb::update_folder).delete(routes::kb::delete_folder),
        )
        .route(
            "/api/v1/kb/documents",
            get(routes::kb::list_documents).post(routes::kb::create_document),
        )
        .route(
            "/api/v1/kb/documents/{id}",
            get(routes::kb::get_document)
                .patch(routes::kb::update_document)
                .delete(routes::kb::delete_document),
        )
        .route(
            "/api/v1/kb/documents/{id}/download",
            get(routes::kb::download_document),
        )
        .route(
            "/api/v1/kb/upload",
            post(routes::kb::upload_file).layer(DefaultBodyLimit::max(26 * 1024 * 1024)),
        )
        .route("/api/v1/kb/search", get(routes::kb::search_kb))
        .merge(routes::kb::version_router())
        // Structured multi-dimensional tables
        .route(
            "/api/v1/spaces/{space_id}/tables",
            get(routes::tables_views::list_space_tables),
        )
        .route(
            "/api/v1/tables",
            get(routes::tables::list_tables).post(routes::tables::create_table),
        )
        .route(
            "/api/v1/tables/{id}",
            get(routes::tables::get_table)
                .patch(routes::tables::update_table)
                .delete(routes::tables::delete_table),
        )
        .route(
            "/api/v1/tables/{id}/views",
            patch(routes::tables_views::update_table_views),
        )
        .route(
            "/api/v1/tables/{id}/fields",
            post(routes::tables::create_field),
        )
        .route(
            "/api/v1/tables/{id}/fields/{field_id}",
            patch(routes::tables::update_field).delete(routes::tables::delete_field),
        )
        .route(
            "/api/v1/tables/{id}/records",
            get(routes::tables::query_records).post(routes::tables::create_record),
        )
        .route(
            "/api/v1/tables/{id}/records/import",
            post(routes::tables::bulk_import_records),
        )
        .route(
            "/api/v1/tables/{id}/records/{record_id}",
            patch(routes::tables::update_record).delete(routes::tables::delete_record),
        )
        .route(
            "/api/v1/tables/{id}/aggregate",
            post(routes::tables_aggregate::aggregate_table),
        )
        .route(
            "/api/v1/tables/{id}/export.csv",
            get(routes::tables::export_csv),
        )
        .route(
            "/api/v1/tables/{id}/export/obsidian",
            get(routes::tables_projection::export_obsidian_markdown),
        )
        .route(
            "/api/v1/tables/{id}/records/{record_id}/markdown",
            get(routes::tables_projection::export_record_markdown),
        )
        // Composable Widget Canvases (ADR-0004 Phase 1)
        .route("/api/v1/canvases", get(routes::canvases::list_canvases))
        .route(
            "/api/v1/canvases/sources",
            get(routes::canvases::list_canvas_sources),
        )
        .route(
            "/api/v1/canvases/{canvas_id}",
            get(routes::canvases::get_canvas).put(routes::canvases::update_canvas),
        )
        .route(
            "/api/v1/canvases/{canvas_id}/undo",
            post(routes::canvases::undo_canvas),
        )
        .route(
            "/api/v1/canvases/{canvas_id}/reset",
            post(routes::canvases::reset_canvas),
        )
        .route(
            "/api/v1/canvases/{canvas_id}/resolve",
            post(routes::canvases::resolve_canvas),
        )
        // Team Calendar & RFC 5545 ICS
        .route(
            "/api/v1/calendar/calendars",
            get(routes::calendar::list_calendars).post(routes::calendar::create_calendar),
        )
        .route(
            "/api/v1/calendar/calendars/{id}",
            patch(routes::calendar::update_calendar).delete(routes::calendar::delete_calendar),
        )
        .route(
            "/api/v1/calendar/calendars/{id}/export.ics",
            get(routes::calendar::export_ics),
        )
        .route(
            "/api/v1/calendar/events",
            get(routes::calendar::list_events).post(routes::calendar::create_event),
        )
        .route(
            "/api/v1/calendar/events/{id}",
            get(routes::calendar::get_event)
                .patch(routes::calendar::update_event)
                .delete(routes::calendar::delete_event),
        )
        .route("/api/v1/calendar/freebusy", get(routes::calendar::freebusy))
        .route(
            "/api/v1/calendar/import.ics",
            post(routes::calendar::import_ics),
        )
        // Meetings, audio attachments & action items
        .route(
            "/api/v1/meetings",
            get(routes::meetings::list_meetings).post(routes::meetings::create_meeting),
        )
        .route(
            "/api/v1/meetings/{id}",
            get(routes::meetings::get_meeting)
                .patch(routes::meetings::update_meeting)
                .delete(routes::meetings::delete_meeting),
        )
        .route(
            "/api/v1/meetings/{id}/audio",
            get(routes::meetings::download_audio)
                .post(routes::meetings::upload_audio)
                .layer(DefaultBodyLimit::max(52 * 1024 * 1024)),
        )
        .route(
            "/api/v1/meetings/{id}/action-items",
            post(routes::meetings::create_action_item),
        )
        .route(
            "/api/v1/meetings/{id}/action-items/{item_id}",
            patch(routes::meetings::update_action_item)
                .delete(routes::meetings::delete_action_item),
        )
        // Projects, milestones, tasks & state transitions
        .route(
            "/api/v1/projects",
            get(routes::projects::list_projects).post(routes::projects::create_project),
        )
        .route(
            "/api/v1/projects/{id}",
            get(routes::projects::get_project)
                .patch(routes::projects::update_project)
                .delete(routes::projects::delete_project),
        )
        .route(
            "/api/v1/projects/{id}/milestones",
            post(routes::projects::create_milestone),
        )
        .route(
            "/api/v1/projects/{id}/milestones/{milestone_id}",
            patch(routes::projects::update_milestone).delete(routes::projects::delete_milestone),
        )
        .route(
            "/api/v1/projects/{id}/tasks",
            get(routes::projects::list_tasks).post(routes::projects::create_task),
        )
        .route(
            "/api/v1/projects/{id}/tasks/batch-transition",
            post(routes::projects::batch_transition_tasks),
        )
        .route(
            "/api/v1/projects/{id}/tasks/{task_id}",
            patch(routes::projects::update_task).delete(routes::projects::delete_task),
        )
        .route(
            "/api/v1/projects/{id}/tasks/{task_id}/transition",
            post(routes::projects::transition_task),
        )
        // Collaboration annotation threads, comments & space presence
        .route(
            "/api/v1/collab/threads",
            get(routes::collab::list_threads).post(routes::collab::create_thread),
        )
        .route(
            "/api/v1/collab/threads/{id}/comments",
            post(routes::collab::add_comment),
        )
        .route(
            "/api/v1/collab/threads/{id}/status",
            patch(routes::collab::update_thread_status),
        )
        .route(
            "/api/v1/collab/threads/{id}",
            delete(routes::collab::delete_thread),
        )
        .route(
            "/api/v1/collab/presence",
            get(routes::collab::list_presence).post(routes::collab::heartbeat_presence),
        )
        // Document Refinery ingestion, multipart upload, reprocessing & chunk search
        .route(
            "/api/v1/refinery/documents",
            get(routes::refinery::list_documents),
        )
        .route(
            "/api/v1/refinery/documents/text",
            post(routes::refinery::submit_text),
        )
        .route(
            "/api/v1/refinery/documents/upload",
            post(routes::refinery::upload_file).layer(DefaultBodyLimit::max(18 * 1024 * 1024)),
        )
        .route(
            "/api/v1/refinery/documents/{id}",
            get(routes::refinery::get_document).delete(routes::refinery::delete_document),
        )
        .route(
            "/api/v1/refinery/documents/{id}/reprocess",
            post(routes::refinery::reprocess_document),
        )
        .route(
            "/api/v1/refinery/search",
            get(routes::refinery::search_chunks),
        )
        // Git Knowledge Base (core.gitkb) bidirectional sync
        .route(
            "/api/v1/gitkb/config",
            get(routes::gitkb::get_config)
                .put(routes::gitkb::upsert_config)
                .delete(routes::gitkb::delete_config),
        )
        .route("/api/v1/gitkb/runs", get(routes::gitkb::list_runs))
        .route("/api/v1/gitkb/check", post(routes::gitkb::check_remote))
        .route("/api/v1/gitkb/pull", post(routes::gitkb::pull))
        .route("/api/v1/gitkb/push", post(routes::gitkb::push))
        // Durable Workflows Engine (core.workflows)
        .route(
            "/api/v1/workflows",
            get(routes::workflows::list_workflows).post(routes::workflows::create_workflow),
        )
        .route("/api/v1/workflows/runs", get(routes::workflows::list_runs))
        .route(
            "/api/v1/workflows/runs/{run_id}",
            get(routes::workflows::get_run_detail),
        )
        .route(
            "/api/v1/workflows/runs/{run_id}/resume",
            post(routes::workflows::resume_run),
        )
        .route(
            "/api/v1/workflows/{id}",
            get(routes::workflows::get_workflow)
                .patch(routes::workflows::update_workflow)
                .delete(routes::workflows::delete_workflow),
        )
        .route(
            "/api/v1/workflows/{id}/trigger",
            post(routes::workflows::trigger_workflow),
        )
        .route(
            "/api/v1/workflows/{id}/webhook",
            post(routes::workflows::webhook_trigger),
        )
        // Enterprise Ontology & OSP/PSP Governance (core.ontology)
        .route(
            "/api/v1/ontology/object-types",
            get(routes::ontology::list_object_types).post(routes::ontology::create_object_type),
        )
        .route(
            "/api/v1/ontology/object-types/{id}",
            get(routes::ontology::get_object_type)
                .patch(routes::ontology::update_object_type)
                .delete(routes::ontology::delete_object_type),
        )
        .route(
            "/api/v1/ontology/link-types",
            get(routes::ontology::list_link_types).post(routes::ontology::create_link_type),
        )
        .route(
            "/api/v1/ontology/link-types/{id}",
            delete(routes::ontology::delete_link_type),
        )
        .route(
            "/api/v1/ontology/action-types",
            get(routes::ontology::list_action_types).post(routes::ontology::create_action_type),
        )
        .route(
            "/api/v1/ontology/action-types/{id}",
            delete(routes::ontology::delete_action_type),
        )
        .route(
            "/api/v1/ontology/action-types/{id}/execute",
            post(routes::ontology::execute_action),
        )
        .route(
            "/api/v1/ontology/objects/query",
            post(routes::ontology::query_objects),
        )
        .route(
            "/api/v1/ontology/objects",
            post(routes::ontology::create_object),
        )
        .route(
            "/api/v1/ontology/objects/{id}",
            get(routes::ontology::get_object)
                .patch(routes::ontology::update_object)
                .delete(routes::ontology::delete_object),
        )
        .route(
            "/api/v1/ontology/links",
            get(routes::ontology::list_links).post(routes::ontology::create_link),
        )
        .route(
            "/api/v1/ontology/links/{id}",
            delete(routes::ontology::delete_link),
        )
        .route(
            "/api/v1/ontology/action-runs",
            get(routes::ontology::list_action_runs),
        )
        // External Connectors (core.connectors)
        .route(
            "/api/v1/connectors",
            get(routes::connectors::list_connectors).post(routes::connectors::create_connector),
        )
        .route(
            "/api/v1/connectors/{id}",
            get(routes::connectors::get_connector)
                .patch(routes::connectors::update_connector)
                .delete(routes::connectors::delete_connector),
        )
        .route(
            "/api/v1/connectors/{id}/runs",
            get(routes::connectors::list_runs),
        )
        .route(
            "/api/v1/connectors/{id}/inbound",
            post(routes::connectors::process_inbound),
        )
        .route(
            "/api/v1/connectors/{id}/writeback",
            post(routes::connectors::request_writeback),
        )
        // Channels & Interactive IM Approval Cards (core.channels)
        .route(
            "/api/v1/channels/bindings",
            get(routes::channels::list_bindings).post(routes::channels::create_binding),
        )
        .route(
            "/api/v1/channels/bindings/{id}",
            delete(routes::channels::delete_binding),
        )
        .route(
            "/api/v1/channels/cards",
            get(routes::channels::list_cards).post(routes::channels::issue_card),
        )
        .route(
            "/api/v1/channels/cards/callback",
            post(routes::channels::handle_card_callback),
        )
        .route(
            "/api/v1/channels/webhook/inbound",
            post(routes::channels::inbound_webhook),
        )
        .route(
            "/api/v1/channels/approvals/callback",
            post(routes::channels::approval_callback),
        )
        .route(
            "/api/v1/channels/approvals/dispatch",
            post(routes::channels::dispatch_approval_notification),
        )
        // Developer Studio Probes (core.devstudio)
        .route(
            "/api/v1/devstudio/probes",
            get(routes::devstudio::list_probes).post(routes::devstudio::run_probe),
        )
        // Declarative Fitout & RFC 7396 Overlays
        .route(
            "/api/v1/fitout/installs",
            get(routes::fitout::list_installs),
        )
        .route(
            "/api/v1/fitout/installs/{id}",
            get(routes::fitout::get_install),
        )
        .route(
            "/api/v1/fitout/installs/{id}/revisions",
            get(routes::fitout::list_revisions),
        )
        .route("/api/v1/fitout/import", post(routes::fitout::import_fitout))
        .route(
            "/api/v1/fitout/installs/{id}/overlay",
            post(routes::fitout::apply_overlay),
        )
        // Extensions: agent tools, global cross-module search, Wire v2 external plugins,
        // bidirectional MCP, and Space SKILL.md capsules
        .route("/api/v1/tools", get(routes::ext::list_tools))
        .route("/api/v1/search", get(routes::ext::global_search))
        .merge(routes::ext_catalog::router())
        .route("/api/v1/ext/wire/ws", get(routes::wire::wire_ws))
        .route("/api/v1/ext/plugins", get(routes::wire::list_plugins))
        .route(
            "/api/v1/ext/plugins/{plugin_id}/http",
            post(routes::wire::invoke_plugin_http),
        )
        .route("/api/v1/mcp", post(routes::mcp::handle_inbound_mcp))
        .route(
            "/api/v1/mcp/servers",
            get(routes::mcp::list_mcp_servers).post(routes::mcp::create_mcp_server),
        )
        .route(
            "/api/v1/mcp/servers/{id}",
            patch(routes::mcp::update_mcp_server).delete(routes::mcp::delete_mcp_server),
        )
        .route(
            "/api/v1/mcp/servers/{id}/sync",
            post(routes::mcp::sync_mcp_server),
        )
        .route(
            "/api/v1/mcp/servers/{id}/invoke",
            post(routes::mcp::invoke_mcp_tool),
        )
        .route(
            "/api/v1/skills",
            get(routes::skills::list_skills).post(routes::skills::create_skill),
        )
        .route(
            "/api/v1/skills/{id}",
            patch(routes::skills::update_skill).delete(routes::skills::delete_skill),
        )
        .route("/api/v1/skills/scan", post(routes::skills::scan_skill))
        // Realtime events SSE
        .route("/api/v1/events/stream", get(routes::events::events_stream))
        // Continuous updater
        .route("/api/v1/updater/check", get(routes::updater::check_updates))
        .route(
            "/api/v1/updater/verify-manifest",
            post(routes::updater::verify_manifest),
        )
        .route(
            "/api/v1/updater/progress",
            get(routes::updater::get_update_progress),
        )
        .route("/api/v1/updater/apply", post(routes::updater::apply_update))
        .route(
            "/api/v1/updater/releases",
            get(routes::updater::list_releases),
        )
        .route("/api/v1/updater/jobs", get(routes::updater::list_jobs))
        .fallback(spa::spa_fallback)
        .layer(cors)
        .layer(axum::middleware::from_fn(middleware::security_headers))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

/// Builds a lightweight stateless router (no database pool attached).
pub fn build_router_stateless(config: PlatformConfig) -> Router {
    build_router(AppState::stateless(config))
}

/// Serves an initialized [`AppState`] with structured `CancellationToken` graceful shutdown,
/// draining all tracked background stream tasks and executing LIFO module shutdown.
pub async fn serve_with_state(state: AppState) -> Result<(), AppError> {
    let bind_addr = state.config.bind_addr.clone();
    let listener = TcpListener::bind(&bind_addr)
        .await
        .map_err(|err| AppError::Internal(format!("failed to bind '{bind_addr}': {err}")))?;
    serve_with_listener(state, listener).await
}

/// Serves an initialized [`AppState`] on an already-bound [`TcpListener`] (used by `fdbase local`
/// to bind `127.0.0.1:0` and emit the resolved port before accepting connections).
pub async fn serve_with_listener(state: AppState, listener: TcpListener) -> Result<(), AppError> {
    let shutdown = state.shutdown.clone();
    let router = build_router(state.clone());
    let local_addr = listener
        .local_addr()
        .map(|addr| addr.to_string())
        .unwrap_or_else(|_| state.config.bind_addr.clone());

    tracing::info!(addr = %local_addr, "fdbase-server listening");

    let shutdown_for_srv = shutdown.clone();
    let state_for_shutdown = state.clone();
    let graceful_fut = axum::serve(listener, router).with_graceful_shutdown(async move {
        shutdown_for_srv.cancelled().await;
        // Cancel all active chat/SSE/WS streams immediately so axum graceful drain does not stall.
        state_for_shutdown.cancel_all_streams().await;
    });

    let drain_shutdown = shutdown.clone();
    let serve_result = tokio::select! {
        res = graceful_fut => res.map_err(|err| AppError::Internal(format!("http server error: {err}"))),
        () = async move {
            drain_shutdown.cancelled().await;
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        } => {
            tracing::warn!("http server graceful drain timed out after 2s; forcing shutdown");
            Ok(())
        }
    };

    // Ensure any remaining in-flight streams and tracked tasks drain within a strict 1s ceiling.
    state.cancel_all_streams().await;
    state.tracker.close();
    let _ = tokio::time::timeout(std::time::Duration::from_secs(1), state.tracker.wait()).await;

    if let Some(services) = state.services.as_ref() {
        services.modules.shutdown_lifo(&shutdown)?;
    }

    serve_result
}

/// Starts a lightweight stateless HTTP server (primarily for local health/OpenAPI smoke runs).
pub async fn serve(config: PlatformConfig, shutdown: CancellationToken) -> Result<(), AppError> {
    let mut registry = ModuleRegistry::new();
    registry.register(Box::new(ChatModule::new()))?;
    registry.register(Box::new(KbModule::new()))?;
    registry.register(Box::new(TablesModule::new()))?;
    registry.register(Box::new(CalendarModule::new()))?;
    registry.register(Box::new(MeetingsModule::new()))?;
    registry.register(Box::new(ProjectsModule::new()))?;
    registry.register(Box::new(CollabModule::new()))?;
    registry.register(Box::new(RefineryModule::new()))?;
    registry.register(Box::new(GitKbModule::new()))?;
    registry.register(Box::new(WorkflowsModule::new()))?;
    registry.register(Box::new(OntologyModule::new()))?;
    registry.register(Box::new(ConnectorsModule::new()))?;
    registry.register(Box::new(ChannelsModule::new()))?;
    registry.register(Box::new(DevStudioModule::new()))?;
    registry.register(Box::new(BotsModule::new()))?;
    registry.register(Box::new(MemoryDreamerModule::new()))?;

    let state = AppState::stateless(config).with_shutdown(shutdown.clone());
    let serve_result = serve_with_state(state).await;

    registry.shutdown_lifo(&shutdown)?;
    serve_result
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use axum::body::{Body, to_bytes};
    use axum::http::{Request, StatusCode};
    use fdbase_proto::{HealthResponse, VersionInfo};
    use tower::ServiceExt;

    use super::*;

    fn test_router() -> Result<Router, Box<dyn std::error::Error>> {
        let config = PlatformConfig::from_lookup(|_| None)?;
        let state =
            AppState::stateless(config).with_web_dist_dir(PathBuf::from("./nonexistent-dist"));
        Ok(build_router(state))
    }

    #[tokio::test]
    async fn healthz_returns_ok_json() -> Result<(), Box<dyn std::error::Error>> {
        let app = test_router()?;
        let response = app
            .oneshot(Request::builder().uri("/healthz").body(Body::empty())?)
            .await?;
        assert_eq!(response.status(), StatusCode::OK);

        let body = to_bytes(response.into_body(), 64 * 1024).await?;
        let payload: HealthResponse = serde_json::from_slice(&body)?;
        assert_eq!(payload.status, "ok");
        assert_eq!(payload.version, env!("CARGO_PKG_VERSION"));
        Ok(())
    }

    #[tokio::test]
    async fn version_endpoint_returns_metadata() -> Result<(), Box<dyn std::error::Error>> {
        let app = test_router()?;
        let response = app
            .oneshot(
                Request::builder()
                    .uri("/api/v1/system/version")
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(response.status(), StatusCode::OK);

        let body = to_bytes(response.into_body(), 64 * 1024).await?;
        let payload: VersionInfo = serde_json::from_slice(&body)?;
        assert_eq!(payload.name, "fdbase");
        assert_eq!(payload.api_version, "v1");
        Ok(())
    }

    #[tokio::test]
    async fn openapi_endpoint_exposes_documented_paths() -> Result<(), Box<dyn std::error::Error>> {
        let app = test_router()?;
        let response = app
            .oneshot(
                Request::builder()
                    .uri("/api/v1/openapi.json")
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(response.status(), StatusCode::OK);

        let body = to_bytes(response.into_body(), 4 * 1024 * 1024).await?;
        let doc: serde_json::Value = serde_json::from_slice(&body)?;
        assert!(doc["paths"]["/healthz"].is_object());
        assert!(doc["paths"]["/api/v1/system/version"].is_object());
        assert!(doc["paths"]["/api/v1/setup/status"].is_object());
        assert!(doc["paths"]["/api/v1/setup/templates"]["get"].is_object());
        assert!(doc["paths"]["/api/v1/setup/templates/bootstrap"]["post"].is_object());
        assert!(doc["paths"]["/api/v1/setup/import-local-providers"]["post"].is_object());
        assert!(doc["paths"]["/api/v1/auth/login"].is_object());
        assert!(doc["paths"]["/api/v1/conversations/{id}/messages/stream"].is_object());
        assert!(
            doc["paths"]["/api/v1/conversations/{id}/messages/{message_id}/edit"]["post"]
                .is_object()
        );
        assert!(
            doc["paths"]["/api/v1/conversations/{id}/messages/{message_id}/regenerate"]["post"]
                .is_object()
        );
        assert!(doc["paths"]["/api/v1/conversations/{id}/auto-title"]["post"].is_object());
        assert!(doc["paths"]["/api/v1/conversations/{id}/compactions"]["get"].is_object());
        assert!(doc["paths"]["/api/v1/chat/search"]["get"].is_object());
        assert!(doc["paths"]["/api/v1/spaces/{space_id}/bots/{bot_id}/harness"]["get"].is_object());
        assert!(doc["paths"]["/api/v1/spaces/{space_id}/bots/{bot_id}/harness"]["put"].is_object());
        assert!(doc["paths"]["/api/v1/channels/webhook/inbound"]["post"].is_object());
        assert!(doc["paths"]["/api/v1/channels/approvals/callback"]["post"].is_object());
        assert!(doc["paths"]["/api/v1/channels/approvals/dispatch"]["post"].is_object());
        assert!(doc["paths"]["/api/v1/extensions/catalog"]["get"].is_object());
        assert!(doc["paths"]["/api/v1/extensions/reload"]["post"].is_object());
        assert!(doc["paths"]["/api/v1/events/stream"].is_object());
        assert!(doc["paths"]["/api/v1/updater/check"]["get"].is_object());
        assert!(doc["paths"]["/api/v1/updater/verify-manifest"]["post"].is_object());
        assert!(doc["paths"]["/api/v1/updater/progress"]["get"].is_object());
        assert!(doc["paths"]["/api/v1/updater/apply"]["post"].is_object());
        assert!(doc["paths"]["/api/v1/local/backups"]["post"].is_object());
        assert!(doc["paths"]["/api/v1/local/backups/verify-or-restore"]["post"].is_object());
        assert!(doc["paths"]["/api/v1/local/backups/sync-remote"]["post"].is_object());

        let schemas = &doc["components"]["schemas"];
        for schema_name in [
            "BotHarnessStatusDto",
            "UpdateBotHarnessBindingRequest",
            "LocalHarnessBinding",
            "LocalHarnessKind",
            "ReloadExtensionsRequest",
            "ReloadExtensionsResponse",
        ] {
            assert!(
                schemas[schema_name].is_object(),
                "missing OpenAPI schema: {schema_name}"
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn mounted_harness_and_reload_routes_require_auth_and_never_404()
    -> Result<(), Box<dyn std::error::Error>> {
        let app = test_router()?;
        for (method, uri) in [
            (
                "GET",
                "/api/v1/spaces/00000000-0000-0000-0000-000000000000/bots/00000000-0000-0000-0000-000000000000/harness",
            ),
            (
                "PUT",
                "/api/v1/spaces/00000000-0000-0000-0000-000000000000/bots/00000000-0000-0000-0000-000000000000/harness",
            ),
            ("POST", "/api/v1/extensions/reload"),
        ] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(uri)
                        .body(Body::empty())?,
                )
                .await?;
            assert_ne!(
                response.status(),
                StatusCode::NOT_FOUND,
                "{method} {uri} must be mounted (got 404)"
            );
            assert_ne!(
                response.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "{method} {uri} method must be allowed (got 405)"
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn spa_fallback_serves_minimal_html_when_dist_missing()
    -> Result<(), Box<dyn std::error::Error>> {
        let app = test_router()?;
        let response = app
            .oneshot(Request::builder().uri("/").body(Body::empty())?)
            .await?;
        assert_eq!(response.status(), StatusCode::OK);

        let body = to_bytes(response.into_body(), 64 * 1024).await?;
        let html = String::from_utf8(body.to_vec())?;
        assert!(html.contains("<title>FDBase</title>"));
        Ok(())
    }

    #[tokio::test]
    async fn unknown_api_route_returns_json_404() -> Result<(), Box<dyn std::error::Error>> {
        let app = test_router()?;
        let response = app
            .oneshot(
                Request::builder()
                    .uri("/api/v1/does-not-exist")
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        Ok(())
    }
}
