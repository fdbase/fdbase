//! Server-side ZeroClaw execution bridge for `core.bots` (`fdbase-server`, ADR-0007).
//!
//! Routes bots configured with `harness_engine` `"zeroclaw"` (or legacy `"builtin"`) through
//! [`fdbase_agent_zeroclaw::FdbZeroClawEngine`] using the adapters in [`crate::zeroclaw_bot_adapters`],
//! while enforcing the server security invariant (ZERO host shell or host filesystem write tools).

use std::collections::HashSet;
use std::sync::Arc;

use fdbase_agent_zeroclaw::{
    AgentEventSink, AgentMessage, AgentRunConfig, AgentTurnOutcome, FdbZeroClawEngine,
};
use fdbase_core::CoreServices;
use fdbase_ext::ToolRegistry;
use fdbase_mod_bots::BotReplyContext;
use fdbase_proto::dto::bots::BotPluginBindingDto;
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::plugins::{
    CORE_PLUGIN_KB, CORE_PLUGIN_PROJECTS, CORE_PLUGIN_TABLES, plugin_id_for_module,
};
use fdbase_proto::{AppError, Principal, ProviderId, ToolDescriptor, ToolRiskLevel};
use serde_json::Value;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::bot_executor::format_reply_with_tool_trace;
use crate::bot_tools::{
    BotToolServices, BotToolTraceEntry, TOOL_KB_READ_DOCUMENT, TOOL_KB_SEARCH_DOCUMENTS,
    TOOL_PROJECTS_LIST_TASKS, TOOL_TABLES_CREATE_ROW, TOOL_TABLES_LIST, TOOL_TABLES_QUERY_ROWS,
    WritePolicyDecision, binding_allows_read, build_bot_tool_descriptors, evaluate_write_policy,
};
use crate::zeroclaw_bot_adapters::{
    BotHitlApprovalHandler, BotScopedToolRegistry, BotStreamEventSink, GatewayBotModelProvider,
};

const BOT_ZEROCLAW_MAX_STEPS: usize = 8;

/// Server-mode execution engine routing for Named Bots (`core.bots`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BotExecutionEngine {
    /// Embedded pure-Rust ZeroClaw engine (default for `"zeroclaw"` and legacy `"builtin"`).
    ZeroClaw,
    /// Lightweight 4-round ReAct fallback (`"react"`).
    React,
}

/// Resolves which in-process execution engine handles a bot's `harness_engine` setting.
///
/// - `"react"` stays routed to the lightweight ReAct path.
/// - `"zeroclaw"`, legacy `"builtin"`, or empty route to [`BotExecutionEngine::ZeroClaw`].
#[must_use]
pub fn resolve_bot_execution_engine(harness_engine: &str) -> BotExecutionEngine {
    match harness_engine.trim().to_ascii_lowercase().as_str() {
        "react" => BotExecutionEngine::React,
        _ => BotExecutionEngine::ZeroClaw,
    }
}

/// Defensive server-mode security guard ensuring NO host shell or host filesystem write tools
/// can ever be advertised or executed inside `fdbased` (ADR-0007 Non-Goal #2).
#[must_use]
pub fn is_forbidden_server_tool(tool_name: &str) -> bool {
    let lower = tool_name.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return true;
    }
    matches!(
        lower.as_str(),
        "run_shell"
            | "shell"
            | "bash"
            | "sh"
            | "zsh"
            | "cmd"
            | "powershell"
            | "exec"
            | "exec_command"
            | "execute_command"
            | "file_write"
            | "file_edit"
            | "file_delete"
            | "write_file"
            | "edit_file"
            | "delete_file"
            | "fs_write"
            | "fs_edit"
            | "fs_delete"
    ) || lower.starts_with("host_")
        || lower.starts_with("local_")
        || lower.starts_with("os_")
        || lower.starts_with("shell_")
        || lower.starts_with("fs_")
}

/// Resolves the canonical plugin ID owning a bot tool name (for RBAC and HITL checks).
#[must_use]
pub fn plugin_id_for_bot_tool(tool_name: &str, module_id: Option<&str>) -> Option<&'static str> {
    match tool_name {
        TOOL_KB_SEARCH_DOCUMENTS | TOOL_KB_READ_DOCUMENT => Some(CORE_PLUGIN_KB),
        TOOL_TABLES_LIST | TOOL_TABLES_QUERY_ROWS | TOOL_TABLES_CREATE_ROW => {
            Some(CORE_PLUGIN_TABLES)
        }
        TOOL_PROJECTS_LIST_TASKS => Some(CORE_PLUGIN_PROJECTS),
        _ => module_id.and_then(plugin_id_for_module),
    }
}

/// Assembles the complete RBAC-filtered, server-safe tool list for a bot:
/// 1. Canonical bot tools from [`crate::bot_tools`] authorized by `allowed_plugins`,
/// 2. Additional authorized space tools from [`ToolRegistry`] (excluding KB/Tables duplicates
///    and any tool blocked by [`is_forbidden_server_tool`]).
#[must_use]
pub fn assemble_bot_tool_descriptors(
    allowed_plugins: &[BotPluginBindingDto],
    tool_registry: Option<&ToolRegistry>,
) -> Vec<ToolDescriptor> {
    let mut descriptors = build_bot_tool_descriptors(allowed_plugins);
    let mut seen: HashSet<String> = descriptors.iter().map(|d| d.name.clone()).collect();

    if let Some(registry) = tool_registry {
        for desc in registry.list_descriptors() {
            if is_forbidden_server_tool(&desc.name) || seen.contains(&desc.name) {
                continue;
            }
            if matches!(desc.module_id.as_str(), "kb" | "tables")
                || desc.name == TOOL_PROJECTS_LIST_TASKS
            {
                continue;
            }
            let Some(plugin_id) = plugin_id_for_module(&desc.module_id) else {
                continue;
            };
            let authorized = match desc.risk_level {
                ToolRiskLevel::ReadOnly => allowed_plugins
                    .iter()
                    .any(|b| b.plugin_id == plugin_id && binding_allows_read(b)),
                ToolRiskLevel::WriteRequiresApproval => {
                    evaluate_write_policy(allowed_plugins, plugin_id) != WritePolicyDecision::Denied
                }
            };
            if authorized {
                seen.insert(desc.name.clone());
                descriptors.push(desc);
            }
        }
    }

    descriptors.retain(|d| !is_forbidden_server_tool(&d.name));
    descriptors
}

/// Validates that a list of tool descriptors obeys the `fdbased` server security invariant
/// (zero host shell / host filesystem write tools).
pub fn verify_server_tool_descriptors_safe(descriptors: &[ToolDescriptor]) -> Result<(), AppError> {
    for desc in descriptors {
        if is_forbidden_server_tool(&desc.name) {
            return Err(AppError::Forbidden(format!(
                "forbidden host tool '{}' must never be exposed in server mode",
                desc.name
            )));
        }
    }
    Ok(())
}

/// Runs a `core.bots` reply turn via [`FdbZeroClawEngine`].
///
/// Returns `None` when the first inference step fails with zero progress (triggering
/// `SyntheticBotReplyExecutor` graceful fallback).
#[allow(clippy::too_many_arguments)]
// reason: connects core services, bot tools, optional space ToolRegistry, principal, context, and prompt messages
pub async fn run_bot_zeroclaw_completion(
    core: &Arc<CoreServices>,
    tool_services: &BotToolServices,
    tool_registry: Option<Arc<ToolRegistry>>,
    principal: &Principal,
    ctx: &BotReplyContext,
    provider_id: ProviderId,
    initial_messages: Vec<AgentMessage>,
) -> Option<String> {
    let descriptors = assemble_bot_tool_descriptors(&ctx.allowed_plugins, tool_registry.as_deref());

    let model_provider = Arc::new(GatewayBotModelProvider::new(
        Arc::clone(core),
        principal.clone(),
        ctx.space_id,
        provider_id,
        ctx.bot.model.clone(),
        &descriptors,
    ));
    let scoped_tools = Arc::new(BotScopedToolRegistry::new(
        Arc::clone(core),
        tool_services.clone(),
        tool_registry,
        principal.clone(),
        ctx.space_id,
        ctx.thread_id,
        ctx.bot.clone(),
        ctx.allowed_plugins.clone(),
        descriptors.clone(),
    ));
    let approval_handler = Arc::new(BotHitlApprovalHandler::new(
        Arc::clone(core),
        tool_services.clone(),
        principal.clone(),
        ctx.space_id,
        ctx.thread_id,
        ctx.bot.clone(),
        ctx.allowed_plugins.clone(),
        &descriptors,
    ));
    let event_sink = Arc::new(BotStreamEventSink::new(Arc::clone(core), ctx.clone()));

    let engine =
        FdbZeroClawEngine::new(model_provider, scoped_tools).with_approvals(approval_handler);

    // ADR-0006: `initial_messages[0]` is already the nonce-fenced `<system>` prompt with recalled
    // `<memory>`, so `system_prompt: None` keeps index 0 byte-frozen across all tool steps.
    let run_config = AgentRunConfig {
        session_id: Some(format!("bot-thread:{}:{}", ctx.thread_id, ctx.bot.id)),
        system_prompt: None,
        skills_prompt: None,
        initial_messages,
        max_steps: BOT_ZEROCLAW_MAX_STEPS,
        parallel_tool_calls: true,
        auto_approve_read_only: true,
        ..AgentRunConfig::default()
    };

    let outcome = engine
        .run_turn(
            None,
            run_config,
            Arc::clone(&event_sink) as Arc<dyn AgentEventSink>,
            CancellationToken::new(),
        )
        .await;

    let mut traces = event_sink.take_traces();

    match outcome {
        Ok(AgentTurnOutcome::Completed { text, .. }) => {
            event_sink.emit_done();
            let trimmed = text.trim();
            if trimmed.is_empty() && traces.is_empty() {
                return None;
            }
            Some(format_reply_with_tool_trace(trimmed, &traces))
        }
        Ok(AgentTurnOutcome::SuspendedForApproval(susp)) => {
            let approval_uuid = susp
                .approval_id
                .as_deref()
                .and_then(|s| Uuid::parse_str(s).ok());
            let summary = susp
                .approval_metadata
                .as_ref()
                .and_then(|m| m.get("summary"))
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("操作「{}」已提交人工审批", susp.request.tool_name));

            core.events.publish(SystemEvent::BotToolStep {
                org_id: ctx.org_id,
                space_id: ctx.space_id,
                thread_id: ctx.thread_id,
                bot_id: ctx.bot.id,
                bot_slug: ctx.bot.slug.clone(),
                tool_name: susp.request.tool_name.clone(),
                summary: summary.clone(),
                status: "pending_approval".to_string(),
                approval_id: approval_uuid,
            });

            traces.push(BotToolTraceEntry {
                tool: susp.request.tool_name.clone(),
                summary: summary.clone(),
                status: "pending_approval".to_string(),
                approval_id: approval_uuid,
            });

            let body = if susp.partial_text.trim().is_empty() {
                format!("{summary}，等待用户确认后执行。")
            } else {
                format!(
                    "{}\n\n{summary}，等待用户确认后执行。",
                    susp.partial_text.trim()
                )
            };

            core.events.publish(SystemEvent::BotReplyDelta {
                org_id: ctx.org_id,
                space_id: ctx.space_id,
                thread_id: ctx.thread_id,
                bot_id: ctx.bot.id,
                bot_slug: ctx.bot.slug.clone(),
                bot_name: ctx.bot.name.clone(),
                delta: body.clone(),
                done: false,
            });
            event_sink.emit_done();

            Some(format_reply_with_tool_trace(&body, &traces))
        }
        Ok(AgentTurnOutcome::Cancelled { partial_text, .. }) => {
            event_sink.emit_done();
            let trimmed = partial_text.trim();
            if trimmed.is_empty() && traces.is_empty() {
                None
            } else {
                Some(format_reply_with_tool_trace(trimmed, &traces))
            }
        }
        Err(err) => {
            tracing::warn!(
                org_id = %principal.org_id,
                provider_id = %provider_id,
                bot_slug = %ctx.bot.slug,
                error = %err,
                "bot ZeroClaw execution failed"
            );
            event_sink.emit_done();
            if traces.is_empty() {
                None
            } else {
                Some(format_reply_with_tool_trace("", &traces))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::OrgId;
    use fdbase_proto::dto::plugins::{CORE_PLUGIN_CALENDAR, CORE_PLUGIN_WORKFLOWS};
    use serde_json::json;

    use super::*;

    fn binding(
        plugin_id: &str,
        caps: &[&str],
        hitl_required: bool,
        enabled: bool,
    ) -> BotPluginBindingDto {
        let now = Utc::now();
        BotPluginBindingDto {
            id: Uuid::new_v4(),
            org_id: OrgId::new(),
            bot_id: Uuid::new_v4(),
            plugin_id: plugin_id.to_string(),
            plugin_driver: "core".to_string(),
            allowed_capabilities: caps.iter().map(|s| (*s).to_string()).collect(),
            required_role: "member".to_string(),
            hitl_required,
            enabled,
            created_at: now,
            updated_at: now,
        }
    }

    #[test]
    fn bot_execution_engine_routes_zeroclaw_builtin_and_react_correctly() {
        assert_eq!(
            resolve_bot_execution_engine("zeroclaw"),
            BotExecutionEngine::ZeroClaw
        );
        assert_eq!(
            resolve_bot_execution_engine("ZeroClaw"),
            BotExecutionEngine::ZeroClaw
        );
        assert_eq!(
            resolve_bot_execution_engine("builtin"),
            BotExecutionEngine::ZeroClaw
        );
        assert_eq!(
            resolve_bot_execution_engine(""),
            BotExecutionEngine::ZeroClaw
        );
        assert_eq!(
            resolve_bot_execution_engine("react"),
            BotExecutionEngine::React
        );
        assert_eq!(
            resolve_bot_execution_engine("REACT"),
            BotExecutionEngine::React
        );
    }

    #[test]
    fn server_security_invariant_blocks_all_host_shell_and_fs_write_tools() {
        for forbidden in [
            "run_shell",
            "shell",
            "bash",
            "sh",
            "exec_command",
            "file_write",
            "file_edit",
            "write_file",
            "delete_file",
            "fs_write",
            "host_exec",
            "local_shell",
            "os_command",
            "shell_run",
        ] {
            assert!(
                is_forbidden_server_tool(forbidden),
                "expected '{forbidden}' to be blocked in server mode"
            );
        }

        for allowed in [
            "kb_search_documents",
            "kb_read_document",
            "tables_list",
            "tables_query_rows",
            "tables_create_row",
            "projects_list_tasks",
            "calendar_list_events",
            "memory_recall",
            "team_delegate_task",
        ] {
            assert!(
                !is_forbidden_server_tool(allowed),
                "expected FDBase space tool '{allowed}' to be allowed in server mode"
            );
        }
    }

    #[test]
    fn assemble_bot_tools_enforces_rbac_and_strips_forbidden_host_tools() {
        let bindings = vec![
            binding(CORE_PLUGIN_KB, &["read"], false, true),
            binding(CORE_PLUGIN_TABLES, &["read"], true, true),
            binding(CORE_PLUGIN_CALENDAR, &["read"], false, true),
            binding(CORE_PLUGIN_WORKFLOWS, &["read"], true, true),
        ];

        let assembled = assemble_bot_tool_descriptors(&bindings, None);
        let names: Vec<&str> = assembled.iter().map(|d| d.name.as_str()).collect();
        assert!(names.contains(&TOOL_KB_SEARCH_DOCUMENTS));
        assert!(names.contains(&TOOL_TABLES_LIST));
        assert!(!names.contains(&TOOL_TABLES_CREATE_ROW));
        assert!(!names.contains(&TOOL_PROJECTS_LIST_TASKS));
        assert!(verify_server_tool_descriptors_safe(&assembled).is_ok());

        let bad_tool = ToolDescriptor {
            name: "run_shell".to_string(),
            module_id: "host".to_string(),
            description: "forbidden".to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({}),
        };
        assert!(verify_server_tool_descriptors_safe(&[bad_tool]).is_err());
    }
}
