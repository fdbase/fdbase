//! ZeroClaw four-slot bridge adapters for `core.bots` (`GatewayBotModelProvider`,
//! `BotScopedToolRegistry`, `BotHitlApprovalHandler`, `BotStreamEventSink`).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use fdbase_agent_zeroclaw::{
    AgentApprovalHandler, AgentBoxFuture, AgentError, AgentEvent, AgentEventSink, AgentMessage,
    AgentModelProvider, AgentResult, AgentRole, AgentToolCall, AgentToolRegistry, AgentToolResult,
    AgentToolRiskLevel, AgentToolSpec, AgentUsage, ApprovalDecision, ApprovalRequest,
    ModelStreamChunk, ModelTurnRequest, ModelTurnResponse,
};
use fdbase_core::CoreServices;
use fdbase_core::gateway::{GatewayChatMessage, ToolCallRequest};
use fdbase_ext::{ToolAccessLevel, ToolRegistry, ToolScopeCeiling};
use fdbase_mod_bots::BotReplyContext;
use fdbase_proto::dto::approvals::CreateApprovalRequest;
use fdbase_proto::dto::bots::{BotPluginBindingDto, BotSummary};
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::plugins::plugin_id_for_module;
use fdbase_proto::sync::LockExt;
use fdbase_proto::{
    ApprovalRiskLevel, Principal, ProviderId, SpaceId, SpaceRole, ToolDescriptor, ToolRiskLevel,
};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::bot_tools::{
    BotToolServices, BotToolTraceEntry, TOOL_KB_READ_DOCUMENT, TOOL_KB_SEARCH_DOCUMENTS,
    TOOL_NODE_RUN_TASK, TOOL_PROJECTS_LIST_TASKS, TOOL_TABLES_CREATE_ROW, TOOL_TABLES_LIST,
    TOOL_TABLES_QUERY_ROWS, WritePolicyDecision, binding_allows_read, evaluate_write_policy,
    execute_bot_tool, running_summary_for_tool,
};
use crate::zeroclaw_bridge::{is_forbidden_server_tool, plugin_id_for_bot_tool};

const BOT_DELTA_FLUSH_CHARS: usize = 24;

/// Canonical bot tool names implemented natively by [`crate::bot_tools`].
const CANONICAL_BOT_TOOLS: &[&str] = &[
    TOOL_KB_SEARCH_DOCUMENTS,
    TOOL_KB_READ_DOCUMENT,
    TOOL_TABLES_LIST,
    TOOL_TABLES_QUERY_ROWS,
    TOOL_TABLES_CREATE_ROW,
    TOOL_PROJECTS_LIST_TASKS,
    TOOL_NODE_RUN_TASK,
];

/// Optional environment variable specifying a lightweight/cheaper model for
/// bot context-compaction summarization (defaults to the active bot/space model).
const ENV_SUMMARY_MODEL: &str = "FDBASE_SUMMARY_MODEL";

/// Strict timeout ceiling for bot LLM summarization requests.
const DEFAULT_SUMMARY_TIMEOUT: Duration = Duration::from_secs(15);

/// Low target temperature for deterministic structured compaction summaries.
const SUMMARY_TEMPERATURE: f32 = 0.15;

/// Adapts `CoreServices::gateway` onto [`AgentModelProvider`] for a single bot reply turn.
pub(crate) struct GatewayBotModelProvider {
    core: Arc<CoreServices>,
    principal: Principal,
    space_id: SpaceId,
    provider_id: ProviderId,
    model_override: Option<String>,
    summary_model_override: Option<String>,
    summary_timeout: Duration,
    descriptors: HashMap<String, ToolDescriptor>,
}

impl GatewayBotModelProvider {
    pub(crate) fn new(
        core: Arc<CoreServices>,
        principal: Principal,
        space_id: SpaceId,
        provider_id: ProviderId,
        model_override: Option<String>,
        descriptors: &[ToolDescriptor],
    ) -> Self {
        let map = descriptors
            .iter()
            .cloned()
            .map(|d| (d.name.clone(), d))
            .collect();
        let summary_model_override = std::env::var(ENV_SUMMARY_MODEL)
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        Self {
            core,
            principal,
            space_id,
            provider_id,
            model_override,
            summary_model_override,
            summary_timeout: DEFAULT_SUMMARY_TIMEOUT,
            descriptors: map,
        }
    }
}

impl AgentModelProvider for GatewayBotModelProvider {
    fn stream_turn<'a>(
        &'a self,
        request: ModelTurnRequest,
        chunk_tx: mpsc::Sender<ModelStreamChunk>,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<ModelTurnResponse>> {
        let core = Arc::clone(&self.core);
        let principal = self.principal.clone();
        let space_id = self.space_id;
        let provider_id = self.provider_id;
        let model_override = self.model_override.clone();

        let messages: Vec<GatewayChatMessage> = request
            .messages
            .into_iter()
            .map(agent_message_to_gateway)
            .collect();
        let tools: Vec<ToolDescriptor> = request
            .tools
            .into_iter()
            .filter(|spec| !is_forbidden_server_tool(&spec.name))
            .filter_map(|spec| self.descriptors.get(&spec.name).cloned())
            .collect();

        Box::pin(async move {
            let (delta_tx, mut delta_rx) = mpsc::channel::<String>(128);
            let cancel_fwd = cancel.clone();
            let forwarder = tokio::spawn(async move {
                let mut streamed = String::new();
                loop {
                    tokio::select! {
                        biased;
                        () = cancel_fwd.cancelled() => break,
                        maybe_chunk = delta_rx.recv() => match maybe_chunk {
                            Some(chunk) => {
                                if !chunk.is_empty() {
                                    streamed.push_str(&chunk);
                                    if chunk_tx.send(ModelStreamChunk::TextDelta(chunk)).await.is_err() {
                                        break;
                                    }
                                }
                            }
                            None => break,
                        }
                    }
                }
                streamed
            });

            let turn_res = core
                .gateway
                .stream_chat_with_tools(
                    &principal,
                    Some(space_id),
                    Some(provider_id),
                    model_override.as_deref(),
                    &messages,
                    &tools,
                    cancel.clone(),
                    delta_tx,
                )
                .await;

            let streamed = forwarder.await.unwrap_or_default();

            if cancel.is_cancelled() {
                return Err(AgentError::Cancelled);
            }

            let turn = turn_res.map_err(|err| AgentError::Model(err.to_string()))?;
            let text = if !turn.content.trim().is_empty() {
                turn.content
            } else {
                streamed
            };
            let prompt_tokens = u64::try_from(turn.usage.prompt_tokens.max(0)).unwrap_or(0);
            let completion_tokens = u64::try_from(turn.usage.completion_tokens.max(0)).unwrap_or(0);
            let latency_ms = u64::try_from(turn.usage.latency_ms.max(0)).unwrap_or(0);

            Ok(ModelTurnResponse {
                text,
                thinking: None,
                tool_calls: turn
                    .tool_calls
                    .into_iter()
                    .map(|tc| AgentToolCall {
                        id: tc.id,
                        name: tc.name,
                        arguments: tc.arguments,
                    })
                    .collect(),
                usage: AgentUsage {
                    prompt_tokens,
                    completion_tokens,
                    total_tokens: prompt_tokens.saturating_add(completion_tokens),
                    latency_ms,
                    model: model_override.unwrap_or_else(|| "default".to_string()),
                },
                finish_reason: turn.finish_reason,
            })
        })
    }

    fn summarize<'a>(
        &'a self,
        system_prompt: String,
        transcript: String,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<String>> {
        let (core, principal, space_id, provider_id, summary_timeout) = (
            Arc::clone(&self.core),
            self.principal.clone(),
            self.space_id,
            self.provider_id,
            self.summary_timeout,
        );
        let effective_model = self
            .summary_model_override
            .clone()
            .or_else(|| self.model_override.clone());

        Box::pin(async move {
            if cancel.is_cancelled() {
                return Err(AgentError::Cancelled);
            }
            let messages = vec![
                GatewayChatMessage::text("system", system_prompt),
                GatewayChatMessage::text("user", transcript),
            ];
            let summary_cancel = cancel.child_token();
            let (delta_tx, mut delta_rx) = mpsc::channel::<String>(64);
            let cancel_fwd = summary_cancel.clone();
            let collector = tokio::spawn(async move {
                let mut buf = String::new();
                while let Some(chunk) = tokio::select! {
                    biased;
                    () = cancel_fwd.cancelled() => None,
                    c = delta_rx.recv() => c,
                } {
                    buf.push_str(&chunk);
                }
                buf
            });
            let model_label = effective_model.as_deref().unwrap_or("default");
            let call_fut = core.gateway.stream_chat_with_tools(
                &principal,
                Some(space_id),
                Some(provider_id),
                effective_model.as_deref(),
                &messages,
                &[],
                summary_cancel.clone(),
                delta_tx,
            );
            let turn_res = match tokio::time::timeout(summary_timeout, call_fut).await {
                Ok(res) => res,
                Err(_) => {
                    summary_cancel.cancel();
                    let _ = collector.await;
                    let timeout_ms = summary_timeout.as_millis() as u64;
                    tracing::warn!(%space_id, %provider_id, model = model_label, temperature = SUMMARY_TEMPERATURE, timeout_ms, "bot zeroclaw summarize timed out; falling back");
                    return Err(AgentError::StepTimeout { timeout_ms });
                }
            };
            let streamed = collector.await.unwrap_or_default();
            if cancel.is_cancelled() {
                return Err(AgentError::Cancelled);
            }
            let turn = match turn_res {
                Ok(t) => t,
                Err(err) => {
                    tracing::warn!(%space_id, %provider_id, model = model_label, temperature = SUMMARY_TEMPERATURE, error = %err, "bot zeroclaw summarize failed; falling back");
                    return Err(AgentError::Model(err.to_string()));
                }
            };
            let raw = if !turn.content.trim().is_empty() {
                turn.content
            } else {
                streamed
            };
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                tracing::warn!(%space_id, %provider_id, model = model_label, temperature = SUMMARY_TEMPERATURE, "bot zeroclaw summarize returned empty text; falling back");
                return Ok(String::new());
            }
            Ok(trimmed.to_string())
        })
    }
}

/// Scoped, RBAC-enforced server tool registry for `core.bots`.
pub(crate) struct BotScopedToolRegistry {
    core: Arc<CoreServices>,
    tool_services: BotToolServices,
    tool_registry: Option<Arc<ToolRegistry>>,
    principal: Principal,
    space_id: SpaceId,
    thread_id: Uuid,
    bot: BotSummary,
    allowed_plugins: Vec<BotPluginBindingDto>,
    descriptors: Vec<ToolDescriptor>,
}

impl BotScopedToolRegistry {
    #[allow(clippy::too_many_arguments)]
    // reason: wires core services, bot tools, optional space ToolRegistry, and RBAC bindings
    pub(crate) fn new(
        core: Arc<CoreServices>,
        tool_services: BotToolServices,
        tool_registry: Option<Arc<ToolRegistry>>,
        principal: Principal,
        space_id: SpaceId,
        thread_id: Uuid,
        bot: BotSummary,
        allowed_plugins: Vec<BotPluginBindingDto>,
        descriptors: Vec<ToolDescriptor>,
    ) -> Self {
        Self {
            core,
            tool_services,
            tool_registry,
            principal,
            space_id,
            thread_id,
            bot,
            allowed_plugins,
            descriptors,
        }
    }
}

impl AgentToolRegistry for BotScopedToolRegistry {
    fn list_tools(&self) -> Vec<AgentToolSpec> {
        self.descriptors
            .iter()
            .filter(|d| !is_forbidden_server_tool(&d.name))
            .map(|d| AgentToolSpec {
                name: d.name.clone(),
                description: d.description.clone(),
                parameters: d.parameters_schema.clone(),
                risk_level: match d.risk_level {
                    ToolRiskLevel::ReadOnly => AgentToolRiskLevel::ReadOnly,
                    ToolRiskLevel::WriteRequiresApproval => {
                        AgentToolRiskLevel::WriteRequiresApproval
                    }
                },
                plugin_id: plugin_id_for_bot_tool(&d.name, Some(&d.module_id))
                    .map(str::to_string)
                    .or_else(|| Some(d.module_id.clone())),
                required_capabilities: Vec::new(),
            })
            .collect()
    }

    fn execute<'a>(
        &'a self,
        call: AgentToolCall,
        _cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<AgentToolResult>> {
        let core = Arc::clone(&self.core);
        let tool_services = self.tool_services.clone();
        let tool_registry = self.tool_registry.clone();
        let principal = self.principal.clone();
        let space_id = self.space_id;
        let thread_id = self.thread_id;
        let bot = self.bot.clone();
        let allowed_plugins = self.allowed_plugins.clone();
        let descriptors = self.descriptors.clone();

        Box::pin(async move {
            if is_forbidden_server_tool(&call.name) {
                return Err(AgentError::Tool {
                    tool_name: call.name,
                    message: "host shell and filesystem write tools are forbidden in server mode"
                        .to_string(),
                });
            }

            if CANONICAL_BOT_TOOLS.contains(&call.name.as_str()) {
                let outcome = execute_bot_tool(
                    &core,
                    &tool_services,
                    &principal,
                    space_id,
                    thread_id,
                    &bot,
                    &allowed_plugins,
                    &call.name,
                    &call.arguments,
                )
                .await;
                let payload = serde_json::to_string(&outcome.result_json)
                    .unwrap_or_else(|_| "{}".to_string());
                let meta = json!({
                    "summary": outcome.summary,
                    "status": outcome.status,
                    "approval_id": outcome.approval_id,
                });
                return Ok(AgentToolResult {
                    call_id: call.id,
                    tool_name: call.name,
                    output: payload,
                    success: outcome.status != "failed",
                    metadata: Some(meta),
                });
            }

            let Some(registry) = tool_registry else {
                return Err(AgentError::Tool {
                    tool_name: call.name,
                    message: "tool is not registered or authorized for this bot".to_string(),
                });
            };
            let Some(desc) = descriptors.iter().find(|d| d.name == call.name) else {
                return Err(AgentError::Tool {
                    tool_name: call.name,
                    message: "tool is not authorized by bot plugin RBAC bindings".to_string(),
                });
            };
            let Some(plugin_id) = plugin_id_for_module(&desc.module_id) else {
                return Err(AgentError::Tool {
                    tool_name: call.name,
                    message: "tool module is not bound to a space plugin".to_string(),
                });
            };

            let permitted = match desc.risk_level {
                ToolRiskLevel::ReadOnly => allowed_plugins
                    .iter()
                    .any(|b| b.plugin_id == plugin_id && binding_allows_read(b)),
                ToolRiskLevel::WriteRequiresApproval => {
                    evaluate_write_policy(&allowed_plugins, plugin_id)
                        == WritePolicyDecision::DirectWrite
                }
            };
            if !permitted {
                return Err(AgentError::Tool {
                    tool_name: call.name,
                    message: format!("bot lacks permission for plugin '{plugin_id}'"),
                });
            }

            let plugin_enabled = core
                .plugins
                .is_plugin_enabled(principal.org_id, Some(space_id), plugin_id)
                .await
                .map_err(|err| AgentError::Tool {
                    tool_name: call.name.clone(),
                    message: err.to_string(),
                })?;
            let space_role = core
                .spaces
                .effective_space_role(&principal, space_id)
                .await
                .map_err(|err| AgentError::Tool {
                    tool_name: call.name.clone(),
                    message: err.to_string(),
                })?;
            let ceiling = ToolScopeCeiling::new(
                plugin_enabled,
                ToolAccessLevel::from_space_role(space_role),
                ToolAccessLevel::Allow,
            );

            match registry
                .execute_with_ceiling(
                    &call.name,
                    &principal,
                    space_id,
                    call.arguments,
                    ceiling,
                    desc.risk_level == ToolRiskLevel::WriteRequiresApproval,
                )
                .await
            {
                Ok(out) => {
                    let payload = serde_json::to_string(&json!({
                        "ok": out.ok,
                        "summary": out.summary,
                        "result": out.result_json,
                    }))
                    .unwrap_or_else(|_| "{}".to_string());
                    Ok(AgentToolResult {
                        call_id: call.id,
                        tool_name: call.name,
                        output: payload,
                        success: out.ok,
                        metadata: Some(json!({
                            "summary": out.summary,
                            "status": if out.ok { "succeeded" } else { "failed" },
                            "approval_id": Value::Null,
                        })),
                    })
                }
                Err(err) => {
                    let msg = err.to_string();
                    Ok(AgentToolResult {
                        call_id: call.id,
                        tool_name: call.name.clone(),
                        output: json!({ "status": "failed", "error": msg }).to_string(),
                        success: false,
                        metadata: Some(json!({
                            "summary": format!("执行工具 {} 失败：{msg}", call.name),
                            "status": "failed",
                            "approval_id": Value::Null,
                        })),
                    })
                }
            }
        })
    }
}

/// L1 HITL approval handler for `core.bots` running under [`fdbase_agent_zeroclaw::FdbZeroClawEngine`].
pub(crate) struct BotHitlApprovalHandler {
    core: Arc<CoreServices>,
    tool_services: BotToolServices,
    principal: Principal,
    space_id: SpaceId,
    thread_id: Uuid,
    bot: BotSummary,
    allowed_plugins: Vec<BotPluginBindingDto>,
    descriptors: HashMap<String, ToolDescriptor>,
}

impl BotHitlApprovalHandler {
    #[allow(clippy::too_many_arguments)]
    // reason: requires core approval service, bot services, identity, bindings, and tool metadata
    pub(crate) fn new(
        core: Arc<CoreServices>,
        tool_services: BotToolServices,
        principal: Principal,
        space_id: SpaceId,
        thread_id: Uuid,
        bot: BotSummary,
        allowed_plugins: Vec<BotPluginBindingDto>,
        descriptors: &[ToolDescriptor],
    ) -> Self {
        let map = descriptors
            .iter()
            .cloned()
            .map(|d| (d.name.clone(), d))
            .collect();
        Self {
            core,
            tool_services,
            principal,
            space_id,
            thread_id,
            bot,
            allowed_plugins,
            descriptors: map,
        }
    }
}

impl AgentApprovalHandler for BotHitlApprovalHandler {
    fn request_approval<'a>(
        &'a self,
        request: ApprovalRequest,
        _cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<ApprovalDecision>> {
        let core = Arc::clone(&self.core);
        let tool_services = self.tool_services.clone();
        let principal = self.principal.clone();
        let space_id = self.space_id;
        let thread_id = self.thread_id;
        let bot = self.bot.clone();
        let allowed_plugins = self.allowed_plugins.clone();
        let descriptor = self.descriptors.get(&request.tool_name).cloned();

        Box::pin(async move {
            if is_forbidden_server_tool(&request.tool_name) {
                return Ok(ApprovalDecision::Deny {
                    reason: "host shell and filesystem write tools are forbidden in server mode"
                        .to_string(),
                });
            }

            if request.tool_name == TOOL_NODE_RUN_TASK {
                if bot.local_harness_binding.is_none() {
                    return Ok(ApprovalDecision::Deny {
                        reason: "bot has no local_harness_binding configured for node_run_task"
                            .to_string(),
                    });
                }
                let role = core
                    .spaces
                    .effective_space_role(&principal, space_id)
                    .await
                    .map_err(|err| AgentError::Approval(err.to_string()))?;
                if role == SpaceRole::Viewer {
                    return Ok(ApprovalDecision::Deny {
                        reason: format!(
                            "space viewer role cannot dispatch local compute-node tasks in space '{space_id}'"
                        ),
                    });
                }
                let outcome = execute_bot_tool(
                    &core,
                    &tool_services,
                    &principal,
                    space_id,
                    thread_id,
                    &bot,
                    &allowed_plugins,
                    &request.tool_name,
                    &request.arguments,
                )
                .await;
                if outcome.status == "pending_approval" {
                    return Ok(ApprovalDecision::Suspend {
                        approval_id: outcome.approval_id.map(|id| id.to_string()),
                        metadata: Some(json!({
                            "status": "pending_approval",
                            "summary": outcome.summary,
                            "approval_id": outcome.approval_id,
                        })),
                    });
                }
                return Ok(ApprovalDecision::Deny {
                    reason: outcome.summary,
                });
            }

            let module_id = descriptor.as_ref().map(|d| d.module_id.as_str());
            let Some(plugin_id) = plugin_id_for_bot_tool(&request.tool_name, module_id) else {
                return Ok(ApprovalDecision::Deny {
                    reason: format!(
                        "write tool '{}' is not bound to an authorized space plugin",
                        request.tool_name
                    ),
                });
            };

            match evaluate_write_policy(&allowed_plugins, plugin_id) {
                WritePolicyDecision::Denied => Ok(ApprovalDecision::Deny {
                    reason: format!("bot does not have write permission for '{plugin_id}'"),
                }),
                WritePolicyDecision::DirectWrite => Ok(ApprovalDecision::Allow),
                WritePolicyDecision::RequireHitl => {
                    if request.tool_name == TOOL_TABLES_CREATE_ROW {
                        let outcome = execute_bot_tool(
                            &core,
                            &tool_services,
                            &principal,
                            space_id,
                            thread_id,
                            &bot,
                            &allowed_plugins,
                            &request.tool_name,
                            &request.arguments,
                        )
                        .await;
                        if outcome.status == "pending_approval" {
                            return Ok(ApprovalDecision::Suspend {
                                approval_id: outcome.approval_id.map(|id| id.to_string()),
                                metadata: Some(json!({
                                    "status": "pending_approval",
                                    "summary": outcome.summary,
                                    "approval_id": outcome.approval_id,
                                })),
                            });
                        }
                        return Ok(ApprovalDecision::Deny {
                            reason: outcome.summary,
                        });
                    }

                    let approval = core
                        .approvals
                        .create_approval(
                            &principal,
                            CreateApprovalRequest {
                                space_id,
                                conversation_id: None,
                                action_kind: format!("tool.{}", request.tool_name),
                                title: format!(
                                    "Bot @{} 请求执行写工具「{}」",
                                    bot.slug, request.tool_name
                                ),
                                summary: format!(
                                    "Bot @{} ({}) 申请执行写操作「{}」，等待人工确认后执行。",
                                    bot.slug, bot.name, request.tool_name
                                ),
                                payload_json: Some(json!({
                                    "tool_name": request.tool_name,
                                    "arguments": request.arguments,
                                    "bot_id": bot.id,
                                    "bot_slug": bot.slug,
                                    "thread_id": thread_id,
                                    "space_id": space_id,
                                })),
                                risk_level: Some(ApprovalRiskLevel::High),
                                expires_at: None,
                            },
                        )
                        .await
                        .map_err(|err| AgentError::Approval(err.to_string()))?;

                    let approval_uuid = approval.id.as_uuid();
                    let summary = format!("写操作「{}」已提交人工审批", request.tool_name);
                    Ok(ApprovalDecision::Suspend {
                        approval_id: Some(approval_uuid.to_string()),
                        metadata: Some(json!({
                            "status": "pending_approval",
                            "summary": summary,
                            "approval_id": approval_uuid,
                        })),
                    })
                }
            }
        })
    }
}

/// Bridges ZeroClaw [`AgentEvent`]s onto real-time `SystemEvent::BotReplyDelta` and
/// `SystemEvent::BotToolStep` events and records structured [`BotToolTraceEntry`] items.
pub(crate) struct BotStreamEventSink {
    core: Arc<CoreServices>,
    ctx: BotReplyContext,
    delta_buffer: Arc<Mutex<String>>,
    traces: Arc<Mutex<Vec<BotToolTraceEntry>>>,
}

impl BotStreamEventSink {
    pub(crate) fn new(core: Arc<CoreServices>, ctx: BotReplyContext) -> Self {
        Self {
            core,
            ctx,
            delta_buffer: Arc::new(Mutex::new(String::new())),
            traces: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub(crate) fn flush_delta_buffer(&self) {
        let out = {
            let mut guard = self.delta_buffer.locked();
            if guard.is_empty() {
                return;
            }
            std::mem::take(&mut *guard)
        };
        self.core.events.publish(SystemEvent::BotReplyDelta {
            org_id: self.ctx.org_id,
            space_id: self.ctx.space_id,
            thread_id: self.ctx.thread_id,
            bot_id: self.ctx.bot.id,
            bot_slug: self.ctx.bot.slug.clone(),
            bot_name: self.ctx.bot.name.clone(),
            delta: out,
            done: false,
        });
    }

    pub(crate) fn emit_done(&self) {
        self.flush_delta_buffer();
        self.core.events.publish(SystemEvent::BotReplyDelta {
            org_id: self.ctx.org_id,
            space_id: self.ctx.space_id,
            thread_id: self.ctx.thread_id,
            bot_id: self.ctx.bot.id,
            bot_slug: self.ctx.bot.slug.clone(),
            bot_name: self.ctx.bot.name.clone(),
            delta: String::new(),
            done: true,
        });
    }

    pub(crate) fn take_traces(&self) -> Vec<BotToolTraceEntry> {
        std::mem::take(&mut *self.traces.locked())
    }
}

impl AgentEventSink for BotStreamEventSink {
    fn emit<'a>(&'a self, event: AgentEvent) -> AgentBoxFuture<'a, ()> {
        let core = Arc::clone(&self.core);
        let ctx = self.ctx.clone();
        let delta_buffer = Arc::clone(&self.delta_buffer);
        let traces = Arc::clone(&self.traces);

        Box::pin(async move {
            match event {
                AgentEvent::TextDelta { text } => {
                    if text.is_empty() {
                        return;
                    }
                    let flush_chunk = {
                        let mut guard = delta_buffer.locked();
                        guard.push_str(&text);
                        if guard.chars().count() >= BOT_DELTA_FLUSH_CHARS {
                            Some(std::mem::take(&mut *guard))
                        } else {
                            None
                        }
                    };
                    if let Some(delta) = flush_chunk {
                        core.events.publish(SystemEvent::BotReplyDelta {
                            org_id: ctx.org_id,
                            space_id: ctx.space_id,
                            thread_id: ctx.thread_id,
                            bot_id: ctx.bot.id,
                            bot_slug: ctx.bot.slug,
                            bot_name: ctx.bot.name,
                            delta,
                            done: false,
                        });
                    }
                }
                AgentEvent::ToolStarted {
                    tool_name,
                    arguments,
                    ..
                } => {
                    let summary = running_summary_for_tool(&tool_name, &arguments);
                    core.events.publish(SystemEvent::BotToolStep {
                        org_id: ctx.org_id,
                        space_id: ctx.space_id,
                        thread_id: ctx.thread_id,
                        bot_id: ctx.bot.id,
                        bot_slug: ctx.bot.slug,
                        tool_name,
                        summary,
                        status: "running".to_string(),
                        approval_id: None,
                    });
                }
                AgentEvent::ToolCompleted { record } => {
                    let (status, summary, approval_id) = extract_bot_trace_fields(
                        &record.tool_name,
                        record.success,
                        &record.output,
                        record.metadata.as_ref(),
                    );
                    core.events.publish(SystemEvent::BotToolStep {
                        org_id: ctx.org_id,
                        space_id: ctx.space_id,
                        thread_id: ctx.thread_id,
                        bot_id: ctx.bot.id,
                        bot_slug: ctx.bot.slug,
                        tool_name: record.tool_name.clone(),
                        summary: summary.clone(),
                        status: status.clone(),
                        approval_id,
                    });
                    traces.locked().push(BotToolTraceEntry {
                        tool: record.tool_name,
                        summary,
                        status,
                        approval_id,
                    });
                }
                AgentEvent::CompactionNotice {
                    dropped_messages,
                    dropped_turns,
                    tokens_before,
                    tokens_after,
                    summarized,
                } => {
                    tracing::info!(
                        space_id = %ctx.space_id,
                        bot_slug = %ctx.bot.slug,
                        dropped_messages,
                        dropped_turns,
                        tokens_before,
                        tokens_after,
                        summarized,
                        "zeroclaw bot compaction triggered"
                    );
                }
                AgentEvent::ThinkingDelta { .. }
                | AgentEvent::ApprovalRequired { .. }
                | AgentEvent::LoopGuardNotice { .. }
                | AgentEvent::SopStepChanged { .. }
                | AgentEvent::Usage { .. }
                | AgentEvent::Finished { .. } => {}
            }
        })
    }
}

fn agent_message_to_gateway(msg: AgentMessage) -> GatewayChatMessage {
    match msg.role {
        AgentRole::Tool => GatewayChatMessage::tool_result(
            msg.tool_call_id.unwrap_or_default(),
            msg.tool_name.unwrap_or_else(|| "tool".to_string()),
            msg.content,
        ),
        AgentRole::Assistant if !msg.tool_calls.is_empty() => {
            let mapped = msg
                .tool_calls
                .into_iter()
                .map(|tc| ToolCallRequest {
                    id: tc.id,
                    name: tc.name,
                    arguments: tc.arguments,
                })
                .collect();
            GatewayChatMessage::assistant_tool_calls(msg.content, mapped)
        }
        AgentRole::System | AgentRole::User | AgentRole::Assistant => {
            GatewayChatMessage::text(msg.role.as_str(), msg.content)
        }
    }
}

fn extract_bot_trace_fields(
    tool_name: &str,
    success: bool,
    output: &str,
    metadata: Option<&Value>,
) -> (String, String, Option<Uuid>) {
    let status = metadata
        .and_then(|m| m.get("status"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            if success {
                "succeeded".to_string()
            } else {
                "failed".to_string()
            }
        });
    let summary = metadata
        .and_then(|m| m.get("summary"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            if success {
                format!("已执行工具「{tool_name}」")
            } else {
                format!("执行工具 {tool_name} 失败：{output}")
            }
        });
    let approval_id = metadata
        .and_then(|m| m.get("approval_id"))
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok());
    (status, summary, approval_id)
}
