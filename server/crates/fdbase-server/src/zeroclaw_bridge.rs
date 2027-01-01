//! Server-side ZeroClaw execution bridge for `core.bots` (`fdbase-server`, ADR-0007).
//!
//! Routes bots configured with `harness_engine` `"zeroclaw"` (or legacy `"builtin"`) through
//! [`fdbase_agent_zeroclaw::FdbZeroClawEngine`] using the adapters in [`crate::zeroclaw_bot_adapters`],
//! while enforcing the server security invariant (ZERO host shell or host filesystem write tools).

use std::collections::{BTreeMap, HashSet};
use std::sync::{Arc, Mutex};

use fdbase_agent_zeroclaw::{
    AgentBoxFuture, AgentEvent, AgentEventSink, AgentMessage, AgentRunConfig, AgentTurnOutcome,
    ApprovalSuspension, FdbZeroClawEngine, FlowRole, GraphNode, NodeRunState, PinClass, SopGraph,
    SopGraphRunner,
};
use fdbase_core::CoreServices;
use fdbase_ext::ToolRegistry;
use fdbase_mod_bots::{BotReplyContext, validate_sop_graph_json};
use fdbase_proto::dto::approvals::TrustCeiling;
use fdbase_proto::dto::bots::{BotPluginBindingDto, LocalHarnessBinding};
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::plugins::{CORE_PLUGIN_TABLES, CORE_PLUGIN_WORKSPACE, plugin_id_for_module};
use fdbase_proto::sync::LockExt;
use fdbase_proto::{AppError, Principal, ProviderId, ToolDescriptor, ToolRiskLevel, UserId};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::bot_executor::format_reply_with_tool_trace;
use crate::bot_tools::{
    BotToolServices, BotToolTraceEntry, TOOL_KB_READ_DOCUMENT, TOOL_KB_SEARCH_DOCUMENTS,
    TOOL_NODE_RUN_TASK, TOOL_TABLES_CREATE_ROW, TOOL_TABLES_LIST, TOOL_TABLES_QUERY_ROWS,
    WritePolicyDecision, binding_allows_read, build_bot_tool_descriptors_for_bot,
    evaluate_write_policy,
};
use crate::compat_state::CompatRuntimeState;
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
        TOOL_KB_SEARCH_DOCUMENTS | TOOL_KB_READ_DOCUMENT => Some(CORE_PLUGIN_WORKSPACE),
        TOOL_TABLES_LIST | TOOL_TABLES_QUERY_ROWS | TOOL_TABLES_CREATE_ROW => {
            Some(CORE_PLUGIN_TABLES)
        }
        _ => module_id.and_then(plugin_id_for_module),
    }
}

/// Assembles the complete RBAC-filtered, server-safe tool list for a bot:
/// 1. Canonical bot tools from [`crate::bot_tools`] authorized by `allowed_plugins`,
/// 2. Controlled `node_run_task` delegation tool when `local_harness_binding` is configured,
/// 3. Additional authorized space tools from [`ToolRegistry`] (excluding KB/Tables duplicates
///    and any tool blocked by [`is_forbidden_server_tool`]).
#[must_use]
pub fn assemble_bot_tool_descriptors_for_bot(
    allowed_plugins: &[BotPluginBindingDto],
    local_harness_binding: Option<&LocalHarnessBinding>,
    tool_registry: Option<&ToolRegistry>,
) -> Vec<ToolDescriptor> {
    let mut descriptors =
        build_bot_tool_descriptors_for_bot(allowed_plugins, local_harness_binding);
    let mut seen: HashSet<String> = descriptors.iter().map(|d| d.name.clone()).collect();

    if let Some(registry) = tool_registry {
        for desc in registry.list_descriptors() {
            if is_forbidden_server_tool(&desc.name) || seen.contains(&desc.name) {
                continue;
            }
            if matches!(desc.module_id.as_str(), "kb" | "tables") || desc.name == TOOL_NODE_RUN_TASK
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

/// Assembles the RBAC-filtered server-safe tool list for a cloud-only bot.
#[must_use]
pub fn assemble_bot_tool_descriptors(
    allowed_plugins: &[BotPluginBindingDto],
    tool_registry: Option<&ToolRegistry>,
) -> Vec<ToolDescriptor> {
    assemble_bot_tool_descriptors_for_bot(allowed_plugins, None, tool_registry)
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

/// Renders space-scoped attachments and `@` workspace resource references (`fdb://page/...`,
/// `fdb://table/...`, `fdb://file/...`) into a nonce-fenced `<context_data>` block via
/// [`fdbase_core::prompt::XmlElement`], strictly enforcing that every workspace ref belongs to
/// `expected_space_id`.
pub fn build_fenced_rich_context_block(
    nonce: &fdbase_core::prompt::PromptNonce,
    expected_space_id: fdbase_proto::SpaceId,
    attachments: &[fdbase_mod_chat::ChatAttachment],
    workspace_refs: &[fdbase_mod_chat::WorkspaceRefContext],
) -> Result<Option<String>, AppError> {
    for wref in workspace_refs {
        if wref.space_id != expected_space_id {
            return Err(AppError::Forbidden(format!(
                "workspace resource '{}' is outside active space '{}'",
                wref.uri, expected_space_id
            )));
        }
    }

    let mut elements = Vec::new();
    if !workspace_refs.is_empty() {
        let body = fdbase_mod_chat::build_workspace_refs_system_context(workspace_refs);
        elements.push(
            fdbase_core::prompt::XmlElement::untrusted_fenced(
                fdbase_core::prompt::PromptTag::Document,
                nonce,
                &body,
            )
            .attr("uri", &format!("fdb://{expected_space_id}/workspace_refs"))
            .attr("title", "Referenced Workspace Resources"),
        );
    }
    if !attachments.is_empty() {
        let body = fdbase_mod_chat::build_attachments_system_context(attachments);
        elements.push(
            fdbase_core::prompt::XmlElement::untrusted_fenced(
                fdbase_core::prompt::PromptTag::Document,
                nonce,
                &body,
            )
            .attr("uri", &format!("fdb://{expected_space_id}/attachments"))
            .attr("title", "User Message Attachments"),
        );
    }

    if elements.is_empty() {
        return Ok(None);
    }

    Ok(Some(
        fdbase_core::prompt::XmlElement::new(fdbase_core::prompt::PromptTag::ContextData)
            .children(elements)
            .render(),
    ))
}

/// Inserts a nonce-fenced `<context_data>` user message carrying attachments and `@` workspace
/// refs right before the latest user message without mutating the frozen `<system>` prefix.
pub fn inject_rich_context_into_agent_messages(
    nonce: &fdbase_core::prompt::PromptNonce,
    expected_space_id: fdbase_proto::SpaceId,
    attachments: &[fdbase_mod_chat::ChatAttachment],
    workspace_refs: &[fdbase_mod_chat::WorkspaceRefContext],
    messages: &mut Vec<AgentMessage>,
) -> Result<(), AppError> {
    let Some(block) =
        build_fenced_rich_context_block(nonce, expected_space_id, attachments, workspace_refs)?
    else {
        return Ok(());
    };
    let ctx_msg = AgentMessage::user(block);
    if let Some(last_user_idx) = messages
        .iter()
        .rposition(|m| m.role == fdbase_agent_zeroclaw::AgentRole::User)
    {
        messages.insert(last_user_idx, ctx_msg);
    } else {
        messages.push(ctx_msg);
    }
    Ok(())
}

/// Structured outcome returned by [`run_sop_graph_with_engine`].
#[derive(Debug, Clone)]
pub struct SopExecutionOutcome {
    pub final_text: String,
    pub executed_steps: Vec<u32>,
    pub failed_steps: Vec<u32>,
    pub recovery_steps: Vec<u32>,
    pub step_states: BTreeMap<u32, NodeRunState>,
    pub suspended: Option<ApprovalSuspension>,
}

fn node_run_state_label(state: NodeRunState) -> &'static str {
    match state {
        NodeRunState::Pending => "pending",
        NodeRunState::Active => "running",
        NodeRunState::Completed => "succeeded",
        NodeRunState::Failed => "failed",
        NodeRunState::Skipped => "skipped",
    }
}

/// Event sink wrapper that intercepts [`AgentEvent::SopStepChanged`] to broadcast SSE
/// `SystemEvent::BotToolStep` updates and write `bots.sop.step_changed` audit logs while
/// forwarding all events to the inner sink.
pub struct SopAuditingEventSink {
    inner: Arc<dyn AgentEventSink>,
    core: Arc<CoreServices>,
    ctx: BotReplyContext,
    actor_user_id: Option<UserId>,
    recorded_steps: Arc<Mutex<Vec<(u32, String, NodeRunState)>>>,
}

impl SopAuditingEventSink {
    /// Wraps `inner` with SSE + audit emission for SOP step state transitions.
    #[must_use]
    pub fn new(
        inner: Arc<dyn AgentEventSink>,
        core: Arc<CoreServices>,
        ctx: BotReplyContext,
        actor_user_id: Option<UserId>,
    ) -> Self {
        Self {
            inner,
            core,
            ctx,
            actor_user_id,
            recorded_steps: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// Returns all observed `(step, title, state)` transitions.
    #[must_use]
    pub fn recorded_steps(&self) -> Vec<(u32, String, NodeRunState)> {
        self.recorded_steps.locked().clone()
    }
}

impl AgentEventSink for SopAuditingEventSink {
    fn emit<'a>(&'a self, event: AgentEvent) -> AgentBoxFuture<'a, ()> {
        Box::pin(async move {
            if let AgentEvent::SopStepChanged { step, title, state } = &event {
                let status = node_run_state_label(*state);
                self.recorded_steps
                    .locked()
                    .push((*step, title.clone(), *state));
                self.core.events.publish(SystemEvent::BotToolStep {
                    org_id: self.ctx.org_id,
                    space_id: self.ctx.space_id,
                    thread_id: self.ctx.thread_id,
                    bot_id: self.ctx.bot.id,
                    bot_slug: self.ctx.bot.slug.clone(),
                    tool_name: format!("sop_step_{step}"),
                    summary: format!("SOP Step {step} ({title}): {status}"),
                    status: status.to_string(),
                    approval_id: None,
                });

                let target_id = self.ctx.thread_id.to_string();
                let _ = self
                    .core
                    .audit
                    .record(
                        self.ctx.org_id,
                        Some(self.ctx.space_id),
                        self.actor_user_id,
                        "bots.sop.step_changed",
                        "bot_thread",
                        Some(&target_id),
                        json!({
                            "bot_id": self.ctx.bot.id,
                            "bot_slug": self.ctx.bot.slug,
                            "step": *step,
                            "title": title,
                            "state": status,
                        }),
                        None,
                    )
                    .await;
            }
            self.inner.emit(event).await;
        })
    }
}

fn is_failure_only_recovery_node(graph: &SopGraph, step: u32) -> bool {
    let mut has_failure_in = false;
    let mut has_non_failure_in = false;
    for wire in &graph.wires {
        if wire.class == PinClass::Flow && wire.to_step == step {
            if wire.flow_role == Some(FlowRole::Failure) {
                has_failure_in = true;
            } else {
                has_non_failure_in = true;
            }
        }
    }
    has_failure_in && !has_non_failure_in
}

fn should_skip_for_failed_upstream(
    graph: &SopGraph,
    step: u32,
    states: &BTreeMap<u32, NodeRunState>,
) -> bool {
    let incoming_success: Vec<u32> = graph
        .wires
        .iter()
        .filter(|w| {
            w.class == PinClass::Flow
                && w.to_step == step
                && w.flow_role != Some(FlowRole::Failure)
                && w.from_step != fdbase_agent_zeroclaw::TRIGGER_NODE_BASE
        })
        .map(|w| w.from_step)
        .collect();
    if incoming_success.is_empty() {
        return false;
    }
    incoming_success.iter().all(|from| {
        matches!(
            states.get(from),
            Some(NodeRunState::Failed | NodeRunState::Skipped)
        )
    })
}

fn detect_step_failure(
    text: &str,
    tool_trace: &[fdbase_agent_zeroclaw::AgentToolExecutionRecord],
) -> Option<String> {
    if let Some(failed_tool) = tool_trace.iter().find(|r| !r.success) {
        return Some(format!(
            "tool '{}' failed: {}",
            failed_tool.tool_name, failed_tool.output
        ));
    }
    let trimmed = text.trim();
    if let Some(rest) = trimmed.strip_prefix("[SOP_STEP_FAILED]") {
        return Some(rest.trim().to_string());
    }
    if let Some(rest) = trimmed.strip_prefix("STEP_FAILED:") {
        return Some(rest.trim().to_string());
    }
    None
}

/// Executes a validated [`SopGraph`] step-by-step in topological DAG order via [`FdbZeroClawEngine`].
///
/// - Preserves ADR-0006 byte-identical `<system>` prefix across all steps.
/// - Emits [`AgentEvent::SopStepChanged`] on every `Active`, `Completed`, and `Failed` transition.
/// - On step failure (tool error, engine error, or `[SOP_STEP_FAILED]` / `STEP_FAILED:` marker),
///   follows any outgoing [`FlowRole::Failure`] recovery edge.
pub async fn run_sop_graph_with_engine(
    engine: &FdbZeroClawEngine,
    graph: &SopGraph,
    base_config: AgentRunConfig,
    event_sink: Arc<dyn AgentEventSink>,
    cancel: CancellationToken,
) -> Result<SopExecutionOutcome, AppError> {
    let mut runner = SopGraphRunner::try_new(graph).map_err(|diags| {
        let detail = diags
            .into_iter()
            .map(|d| d.message)
            .collect::<Vec<_>>()
            .join("; ");
        AppError::BadRequest(format!("invalid sop_graph_json: {detail}"))
    })?;

    let mut executed_steps = Vec::new();
    let mut failed_steps = Vec::new();
    let mut recovery_steps = Vec::new();
    let mut scheduled_recoveries: HashSet<u32> = HashSet::new();
    let mut step_outputs: Vec<String> = Vec::new();
    let max_iterations = graph.nodes.len().saturating_mul(2).saturating_add(4);
    let mut step_index = 0usize;

    while let Some(node) = runner.next_step() {
        step_index = step_index.saturating_add(1);
        if step_index > max_iterations {
            break;
        }

        let is_recovery = scheduled_recoveries.remove(&node.step);
        if !is_recovery && is_failure_only_recovery_node(graph, node.step) {
            continue;
        }
        if !is_recovery && should_skip_for_failed_upstream(graph, node.step, runner.states()) {
            continue;
        }

        executed_steps.push(node.step);
        event_sink
            .emit(AgentEvent::SopStepChanged {
                step: node.step,
                title: node.title.clone(),
                state: NodeRunState::Active,
            })
            .await;

        let step_prompt = runner.format_step_prompt(&node, step_index);
        let step_config = AgentRunConfig {
            sop_graph: None,
            ..base_config.clone()
        };

        let turn_res = engine
            .run_turn(
                Some(step_prompt),
                step_config,
                Arc::clone(&event_sink),
                cancel.clone(),
            )
            .await;

        match turn_res {
            Ok(AgentTurnOutcome::Completed {
                text, tool_trace, ..
            }) => {
                if let Some(reason) = detect_step_failure(&text, &tool_trace) {
                    handle_sop_step_failure(
                        &mut runner,
                        &node,
                        reason,
                        &event_sink,
                        &mut failed_steps,
                        &mut recovery_steps,
                        &mut scheduled_recoveries,
                        &mut step_outputs,
                    )
                    .await;
                } else {
                    let trimmed = text.trim().to_string();
                    runner.mark_completed(node.step, trimmed.clone());
                    event_sink
                        .emit(AgentEvent::SopStepChanged {
                            step: node.step,
                            title: node.title.clone(),
                            state: NodeRunState::Completed,
                        })
                        .await;
                    if !trimmed.is_empty() {
                        step_outputs
                            .push(format!("[Step {}: {}] {trimmed}", node.step, node.title));
                    }
                }
            }
            Ok(AgentTurnOutcome::SuspendedForApproval(susp)) => {
                return Ok(SopExecutionOutcome {
                    final_text: step_outputs.join("\n\n"),
                    executed_steps,
                    failed_steps,
                    recovery_steps,
                    step_states: runner.states().clone(),
                    suspended: Some(*susp),
                });
            }
            Ok(AgentTurnOutcome::Cancelled { partial_text, .. }) => {
                if !partial_text.trim().is_empty() {
                    step_outputs.push(partial_text.trim().to_string());
                }
                break;
            }
            Err(err) => {
                handle_sop_step_failure(
                    &mut runner,
                    &node,
                    err.to_string(),
                    &event_sink,
                    &mut failed_steps,
                    &mut recovery_steps,
                    &mut scheduled_recoveries,
                    &mut step_outputs,
                )
                .await;
            }
        }
    }

    Ok(SopExecutionOutcome {
        final_text: step_outputs.join("\n\n"),
        executed_steps,
        failed_steps,
        recovery_steps,
        step_states: runner.states().clone(),
        suspended: None,
    })
}

#[allow(clippy::too_many_arguments)]
async fn handle_sop_step_failure(
    runner: &mut SopGraphRunner,
    node: &GraphNode,
    reason: String,
    event_sink: &Arc<dyn AgentEventSink>,
    failed_steps: &mut Vec<u32>,
    recovery_steps: &mut Vec<u32>,
    scheduled_recoveries: &mut HashSet<u32>,
    step_outputs: &mut Vec<String>,
) {
    failed_steps.push(node.step);
    let recovery = runner.mark_failed(node.step, reason.clone());
    event_sink
        .emit(AgentEvent::SopStepChanged {
            step: node.step,
            title: node.title.clone(),
            state: NodeRunState::Failed,
        })
        .await;
    step_outputs.push(format!(
        "[Step {}: {} FAILED] {reason}",
        node.step, node.title
    ));
    if let Some(rec_step) = recovery {
        recovery_steps.push(rec_step);
        scheduled_recoveries.insert(rec_step);
    }
}

/// Runs a `core.bots` reply turn via [`FdbZeroClawEngine`].
///
/// Returns `None` when the first inference step fails with zero progress (triggering
/// `SyntheticBotReplyExecutor` graceful fallback).
#[allow(clippy::too_many_arguments)]
// reason: connects core services, bot tools, optional space ToolRegistry/compat, principal, context, model/cancel overrides, and prompt messages
pub async fn run_bot_zeroclaw_completion(
    core: &Arc<CoreServices>,
    tool_services: &BotToolServices,
    tool_registry: Option<Arc<ToolRegistry>>,
    compat: Option<Arc<CompatRuntimeState>>,
    principal: &Principal,
    ctx: &BotReplyContext,
    provider_id: ProviderId,
    model_override: Option<String>,
    cancel: CancellationToken,
    mut initial_messages: Vec<AgentMessage>,
    skills_prompt: Option<String>,
    trust_ceiling: Option<TrustCeiling>,
) -> Option<String> {
    let descriptors = assemble_bot_tool_descriptors_for_bot(
        &ctx.allowed_plugins,
        ctx.bot.local_harness_binding.as_ref(),
        tool_registry.as_deref(),
    );

    let effective_model = model_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| ctx.bot.model.clone());

    let model_provider = Arc::new(GatewayBotModelProvider::new(
        Arc::clone(core),
        principal.clone(),
        ctx.space_id,
        provider_id,
        effective_model,
        ctx.reasoning_effort.clone(),
        &descriptors,
    ));
    let scoped_tools = Arc::new(
        BotScopedToolRegistry::new(
            Arc::clone(core),
            tool_services.clone(),
            tool_registry,
            principal.clone(),
            ctx.space_id,
            ctx.thread_id,
            ctx.bot.clone(),
            ctx.allowed_plugins.clone(),
            descriptors.clone(),
        )
        .with_compat(compat.clone())
        .with_trust_ceiling(trust_ceiling),
    );
    let approval_handler = Arc::new(
        BotHitlApprovalHandler::new(
            Arc::clone(core),
            tool_services.clone(),
            principal.clone(),
            ctx.space_id,
            ctx.thread_id,
            ctx.bot.clone(),
            ctx.allowed_plugins.clone(),
            &descriptors,
        )
        .with_compat(compat)
        .with_trust_ceiling(trust_ceiling),
    );
    let event_sink = Arc::new(BotStreamEventSink::new(Arc::clone(core), ctx.clone()));

    let engine =
        FdbZeroClawEngine::new(model_provider, scoped_tools).with_approvals(approval_handler);

    // ADR-0006 & ADR-0008 §4.1: `initial_messages[0]` is strictly the frozen `<system>` prefix.
    // Leave BOTH `system_prompt` and `skills_prompt` as `None` so dynamic Space `SKILL.md`
    // matches can NEVER leak into `<system>`; prepend `<warm_patch kind="skills">` onto the
    // latest user turn instead (preserving both byte-identical prefix cache AND role alternation).
    if let Some(skills) = skills_prompt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let warm_block = format!("<warm_patch kind=\"skills\">\n{skills}\n</warm_patch>");
        if let Some(last_user) = initial_messages
            .iter_mut()
            .rev()
            .find(|m| m.role == fdbase_agent_zeroclaw::AgentRole::User)
        {
            last_user.content = format!("{warm_block}\n\n{}", last_user.content);
        } else {
            initial_messages.push(AgentMessage::user(warm_block));
        }
    }
    let run_config = AgentRunConfig {
        session_id: Some(format!("bot-thread:{}:{}", ctx.thread_id, ctx.bot.id)),
        system_prompt: None,
        skills_prompt: None,
        warm_patch: None,
        initial_messages,
        max_steps: BOT_ZEROCLAW_MAX_STEPS,
        parallel_tool_calls: true,
        auto_approve_read_only: true,
        ..AgentRunConfig::default()
    };

    if let Some(sop_val) = ctx.sop_graph_json.as_ref() {
        let allowed_tools: HashSet<String> = descriptors.iter().map(|d| d.name.clone()).collect();
        if let Err(err) = validate_sop_graph_json(sop_val, Some(&allowed_tools)) {
            tracing::warn!(
                org_id = %principal.org_id,
                bot_slug = %ctx.bot.slug,
                error = %err,
                "bot SOP graph failed pre-execution validation"
            );
            return Some(format!("SOP 编排校验失败：{err}"));
        }
        let sop_graph: SopGraph = match serde_json::from_value(sop_val.clone()) {
            Ok(graph) => graph,
            Err(err) => {
                tracing::warn!(
                    org_id = %principal.org_id,
                    bot_slug = %ctx.bot.slug,
                    error = %err,
                    "bot SOP graph deserialization failed"
                );
                return Some(format!("SOP 图解析失败：{err}"));
            }
        };

        let auditing_sink = Arc::new(SopAuditingEventSink::new(
            Arc::clone(&event_sink) as Arc<dyn AgentEventSink>,
            Arc::clone(core),
            ctx.clone(),
            Some(principal.user_id),
        ));

        match run_sop_graph_with_engine(
            &engine,
            &sop_graph,
            run_config,
            auditing_sink,
            cancel.clone(),
        )
        .await
        {
            Ok(sop_out) => {
                let mut traces = event_sink.take_traces();
                if let Some(susp) = sop_out.suspended {
                    return Some(finalize_bot_approval_suspension(
                        core,
                        ctx,
                        &event_sink,
                        &mut traces,
                        susp,
                    ));
                }
                event_sink.emit_done();
                let trimmed = sop_out.final_text.trim();
                if trimmed.is_empty() && traces.is_empty() {
                    return None;
                }
                return Some(format_reply_with_tool_trace(trimmed, &traces));
            }
            Err(err) => {
                tracing::warn!(
                    org_id = %principal.org_id,
                    bot_slug = %ctx.bot.slug,
                    error = %err,
                    "bot SOP execution failed"
                );
                event_sink.emit_done();
                return None;
            }
        }
    }

    let outcome = engine
        .run_turn(
            None,
            run_config,
            Arc::clone(&event_sink) as Arc<dyn AgentEventSink>,
            cancel,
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
        Ok(AgentTurnOutcome::SuspendedForApproval(susp)) => Some(finalize_bot_approval_suspension(
            core,
            ctx,
            &event_sink,
            &mut traces,
            *susp,
        )),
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

fn finalize_bot_approval_suspension(
    core: &Arc<CoreServices>,
    ctx: &BotReplyContext,
    event_sink: &BotStreamEventSink,
    traces: &mut Vec<BotToolTraceEntry>,
    susp: ApprovalSuspension,
) -> String {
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
        tool: susp.request.tool_name,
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

    format_reply_with_tool_trace(&body, traces)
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
            binding(CORE_PLUGIN_WORKSPACE, &["read"], false, true),
            binding(CORE_PLUGIN_TABLES, &["read"], true, true),
            binding(CORE_PLUGIN_CALENDAR, &["read"], false, true),
            binding(CORE_PLUGIN_WORKFLOWS, &["read"], true, true),
        ];

        let assembled = assemble_bot_tool_descriptors(&bindings, None);
        let names: Vec<&str> = assembled.iter().map(|d| d.name.as_str()).collect();
        assert!(names.contains(&TOOL_KB_SEARCH_DOCUMENTS));
        assert!(names.contains(&TOOL_TABLES_LIST));
        assert!(!names.contains(&TOOL_TABLES_CREATE_ROW));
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

    #[test]
    fn assemble_bot_tools_for_bot_exposes_node_run_task_only_when_bound() {
        use fdbase_proto::dto::bots::LocalHarnessKind;

        let binding = LocalHarnessBinding {
            harness: LocalHarnessKind::Codex,
            compute_node_id: Some("mac-mini".to_string()),
            workspace_dir: Some("repo".to_string()),
            fallback_to_cloud: true,
            worktree_mode: None,
            max_concurrent_tasks: None,
        };

        let unbound = assemble_bot_tool_descriptors_for_bot(&[], None, None);
        assert!(unbound.iter().all(|d| d.name != TOOL_NODE_RUN_TASK));

        let bound = assemble_bot_tool_descriptors_for_bot(&[], Some(&binding), None);
        assert_eq!(bound.len(), 1);
        assert_eq!(bound[0].name, TOOL_NODE_RUN_TASK);
        assert_eq!(bound[0].risk_level, ToolRiskLevel::WriteRequiresApproval);
        assert!(verify_server_tool_descriptors_safe(&bound).is_ok());
    }

    #[test]
    fn daily_briefing_bot_dotted_calendar_capability_receives_calendar_list_events()
    -> Result<(), Box<dyn std::error::Error>> {
        use fdbase_ext::{BoxFuture, ToolHandler};
        use fdbase_proto::{SpaceId, ToolExecutionOutput};

        struct StubTool {
            name: &'static str,
            risk: ToolRiskLevel,
        }

        impl ToolHandler for StubTool {
            fn descriptor(&self) -> ToolDescriptor {
                ToolDescriptor {
                    name: self.name.to_string(),
                    module_id: "calendar".to_string(),
                    description: "stub".to_string(),
                    risk_level: self.risk,
                    parameters_schema: json!({}),
                }
            }

            fn execute<'a>(
                &'a self,
                _principal: &'a Principal,
                _space_id: SpaceId,
                _args: Value,
            ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
                Box::pin(async {
                    Ok(ToolExecutionOutput {
                        tool_name: "stub".to_string(),
                        ok: true,
                        summary: String::new(),
                        result_json: json!({}),
                    })
                })
            }
        }

        let registry = ToolRegistry::new();
        registry.register(Arc::new(StubTool {
            name: "calendar_list_events",
            risk: ToolRiskLevel::ReadOnly,
        }))?;
        registry.register(Arc::new(StubTool {
            name: "calendar_create_event",
            risk: ToolRiskLevel::WriteRequiresApproval,
        }))?;

        // Exact dotted bindings from routes/setup.rs "每日工作区简报 Bot"
        let bindings = vec![
            binding(CORE_PLUGIN_CALENDAR, &["calendar.events.list"], false, true),
            binding(CORE_PLUGIN_TABLES, &["tables.records.list"], false, true),
            binding(
                CORE_PLUGIN_WORKSPACE,
                &["kb.documents.list", "kb.documents.search"],
                false,
                true,
            ),
        ];

        let assembled = assemble_bot_tool_descriptors(&bindings, Some(&registry));
        let names: Vec<&str> = assembled.iter().map(|d| d.name.as_str()).collect();
        assert!(names.contains(&"calendar_list_events"));
        assert!(!names.contains(&"calendar_create_event"));
        assert!(names.contains(&TOOL_KB_SEARCH_DOCUMENTS));
        assert!(names.contains(&TOOL_TABLES_LIST));
        assert!(!names.contains(&TOOL_TABLES_CREATE_ROW));
        Ok(())
    }
}
