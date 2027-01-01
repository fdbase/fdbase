//! ZeroClaw four-slot bridge adapters for `core.bots` (`GatewayBotModelProvider`,
//! `BotScopedToolRegistry`, `BotHitlApprovalHandler`, `BotStreamEventSink`).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use fdbase_agent_zeroclaw::{
    AgentApprovalHandler, AgentBoxFuture, AgentError, AgentMessage, AgentModelProvider,
    AgentResult, AgentRole, AgentToolCall, AgentToolRegistry, AgentToolResult, AgentToolRiskLevel,
    AgentToolSpec, AgentUsage, ApprovalDecision, ApprovalRequest, ModelStreamChunk,
    ModelTurnRequest, ModelTurnResponse,
};
use fdbase_core::CoreServices;
use fdbase_core::gateway::{GatewayChatMessage, StreamDelta, ToolCallRequest};
use fdbase_ext::{ToolAccessLevel, ToolRegistry, ToolScopeCeiling};
use fdbase_proto::dto::approvals::{CreateApprovalRequest, TrustCeiling};
use fdbase_proto::dto::bots::{BotPluginBindingDto, BotSummary};
use fdbase_proto::dto::plugins::plugin_id_for_module;
use fdbase_proto::{
    ApprovalRiskLevel, Principal, ProviderId, SpaceId, SpaceRole, ToolDescriptor, ToolRiskLevel,
};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::bot_tools::{
    BotToolServices, TOOL_KB_READ_DOCUMENT, TOOL_KB_SEARCH_DOCUMENTS, TOOL_NODE_RUN_TASK,
    TOOL_TABLES_AGGREGATE, TOOL_TABLES_CREATE_ROW, TOOL_TABLES_CREATE_TABLE,
    TOOL_TABLES_DELETE_ROW, TOOL_TABLES_GET_SCHEMA, TOOL_TABLES_LIST, TOOL_TABLES_QUERY_ROWS,
    TOOL_TABLES_UPDATE_ROW, WritePolicyDecision, apply_trust_ceiling_to_write_policy,
    binding_allows_read, evaluate_write_policy, execute_bot_tool_with_ceiling,
    stamp_trust_ceiling_on_approval_payload,
};
use crate::bot_tools_node::apply_local_harness_defaults_with_compat;
use crate::compat_state::CompatRuntimeState;
use crate::zeroclaw_bridge::{is_forbidden_server_tool, plugin_id_for_bot_tool};

/// Canonical bot tool names implemented natively by [`crate::bot_tools`].
const CANONICAL_BOT_TOOLS: &[&str] = &[
    TOOL_KB_SEARCH_DOCUMENTS,
    TOOL_KB_READ_DOCUMENT,
    TOOL_TABLES_LIST,
    TOOL_TABLES_GET_SCHEMA,
    TOOL_TABLES_QUERY_ROWS,
    TOOL_TABLES_AGGREGATE,
    TOOL_TABLES_CREATE_ROW,
    TOOL_TABLES_UPDATE_ROW,
    TOOL_TABLES_DELETE_ROW,
    TOOL_TABLES_CREATE_TABLE,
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
    reasoning_effort: Option<String>,
    summary_model_override: Option<String>,
    summary_timeout: Duration,
    descriptors: HashMap<String, ToolDescriptor>,
}

impl GatewayBotModelProvider {
    #[allow(clippy::too_many_arguments)]
    // reason: wires gateway services, identity, model/reasoning overrides, and authorized tool descriptors
    pub(crate) fn new(
        core: Arc<CoreServices>,
        principal: Principal,
        space_id: SpaceId,
        provider_id: ProviderId,
        model_override: Option<String>,
        reasoning_effort: Option<String>,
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
            reasoning_effort,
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
        let reasoning_effort = self.reasoning_effort.clone();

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
            let (delta_tx, mut delta_rx) = mpsc::channel::<StreamDelta>(128);
            let cancel_fwd = cancel.clone();
            let forwarder = tokio::spawn(async move {
                let mut streamed = String::new();
                let mut streamed_thinking = String::new();
                loop {
                    tokio::select! {
                        biased;
                        () = cancel_fwd.cancelled() => break,
                        maybe_chunk = delta_rx.recv() => match maybe_chunk {
                            Some(StreamDelta::Text(chunk)) => {
                                if !chunk.is_empty() {
                                    streamed.push_str(&chunk);
                                    if chunk_tx.send(ModelStreamChunk::TextDelta(chunk)).await.is_err() {
                                        break;
                                    }
                                }
                            }
                            Some(StreamDelta::Thinking(chunk)) => {
                                if !chunk.is_empty() {
                                    streamed_thinking.push_str(&chunk);
                                    if chunk_tx.send(ModelStreamChunk::ThinkingDelta(chunk)).await.is_err() {
                                        break;
                                    }
                                }
                            }
                            None => break,
                        }
                    }
                }
                (streamed, streamed_thinking)
            });

            let turn_res = core
                .gateway
                .stream_chat_with_events(
                    &principal,
                    Some(space_id),
                    Some(provider_id),
                    model_override.as_deref(),
                    reasoning_effort.as_deref(),
                    &messages,
                    &tools,
                    cancel.clone(),
                    delta_tx,
                )
                .await;

            let (streamed, streamed_thinking) = forwarder.await.unwrap_or_default();

            if cancel.is_cancelled() {
                return Err(AgentError::Cancelled);
            }

            let turn = turn_res.map_err(|err| AgentError::Model(err.to_string()))?;
            let text = if !turn.content.trim().is_empty() {
                turn.content
            } else {
                streamed
            };
            let thinking = if !turn.thinking.is_empty() {
                Some(turn.thinking)
            } else if !streamed_thinking.is_empty() {
                Some(streamed_thinking)
            } else {
                None
            };
            let prompt_tokens = u64::try_from(turn.usage.prompt_tokens.max(0)).unwrap_or(0);
            let completion_tokens = u64::try_from(turn.usage.completion_tokens.max(0)).unwrap_or(0);
            let latency_ms = u64::try_from(turn.usage.latency_ms.max(0)).unwrap_or(0);

            Ok(ModelTurnResponse {
                text,
                thinking,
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
                    model: if turn.model.trim().is_empty() {
                        model_override.unwrap_or_else(|| "default".to_string())
                    } else {
                        turn.model
                    },
                    context_window: turn.context_window,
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
    compat: Option<Arc<CompatRuntimeState>>,
    principal: Principal,
    space_id: SpaceId,
    thread_id: Uuid,
    bot: BotSummary,
    allowed_plugins: Vec<BotPluginBindingDto>,
    descriptors: Vec<ToolDescriptor>,
    trust_ceiling: Option<TrustCeiling>,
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
            compat: None,
            principal,
            space_id,
            thread_id,
            bot,
            allowed_plugins,
            descriptors,
            trust_ceiling: None,
        }
    }

    pub(crate) fn with_compat(mut self, compat: Option<Arc<CompatRuntimeState>>) -> Self {
        self.compat = compat;
        self
    }

    pub(crate) const fn with_trust_ceiling(mut self, ceiling: Option<TrustCeiling>) -> Self {
        self.trust_ceiling = ceiling;
        self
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
        let compat = self.compat.clone();
        let principal = self.principal.clone();
        let space_id = self.space_id;
        let thread_id = self.thread_id;
        let bot = self.bot.clone();
        let allowed_plugins = self.allowed_plugins.clone();
        let descriptors = self.descriptors.clone();
        let trust_ceiling = self.trust_ceiling;

        Box::pin(async move {
            if is_forbidden_server_tool(&call.name) {
                return Err(AgentError::Tool {
                    tool_name: call.name,
                    message: "host shell and filesystem write tools are forbidden in server mode"
                        .to_string(),
                });
            }

            if CANONICAL_BOT_TOOLS.contains(&call.name.as_str()) {
                let effective_args = if call.name == TOOL_NODE_RUN_TASK {
                    apply_local_harness_defaults_with_compat(
                        &call.arguments,
                        bot.local_harness_binding.as_ref(),
                        compat.as_deref(),
                        principal.org_id,
                    )
                    .await
                } else {
                    call.arguments.clone()
                };
                let outcome = execute_bot_tool_with_ceiling(
                    &core,
                    &tool_services,
                    &principal,
                    space_id,
                    thread_id,
                    &bot,
                    &allowed_plugins,
                    &call.name,
                    &effective_args,
                    trust_ceiling,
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
                ToolRiskLevel::ReadOnly => {
                    trust_ceiling != Some(TrustCeiling::Deny)
                        && allowed_plugins
                            .iter()
                            .any(|b| b.plugin_id == plugin_id && binding_allows_read(b))
                }
                ToolRiskLevel::WriteRequiresApproval => {
                    let (effective_policy, _) = apply_trust_ceiling_to_write_policy(
                        evaluate_write_policy(&allowed_plugins, plugin_id),
                        trust_ceiling,
                    );
                    effective_policy == WritePolicyDecision::DirectWrite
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
    compat: Option<Arc<CompatRuntimeState>>,
    principal: Principal,
    space_id: SpaceId,
    thread_id: Uuid,
    bot: BotSummary,
    allowed_plugins: Vec<BotPluginBindingDto>,
    descriptors: HashMap<String, ToolDescriptor>,
    trust_ceiling: Option<TrustCeiling>,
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
            compat: None,
            principal,
            space_id,
            thread_id,
            bot,
            allowed_plugins,
            descriptors: map,
            trust_ceiling: None,
        }
    }

    pub(crate) fn with_compat(mut self, compat: Option<Arc<CompatRuntimeState>>) -> Self {
        self.compat = compat;
        self
    }

    pub(crate) const fn with_trust_ceiling(mut self, ceiling: Option<TrustCeiling>) -> Self {
        self.trust_ceiling = ceiling;
        self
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
        let compat = self.compat.clone();
        let principal = self.principal.clone();
        let space_id = self.space_id;
        let thread_id = self.thread_id;
        let bot = self.bot.clone();
        let allowed_plugins = self.allowed_plugins.clone();
        let descriptor = self.descriptors.get(&request.tool_name).cloned();
        let trust_ceiling = self.trust_ceiling;

        Box::pin(async move {
            if is_forbidden_server_tool(&request.tool_name) {
                return Ok(ApprovalDecision::Deny {
                    reason: "host shell and filesystem write tools are forbidden in server mode"
                        .to_string(),
                });
            }
            if let Some(c) = trust_ceiling
                && !c.allows_write_requests()
            {
                return Ok(ApprovalDecision::Deny {
                    reason: format!(
                        "trust ceiling '{}' blocks write tool '{}'",
                        c.as_str(),
                        request.tool_name
                    ),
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
                let effective_args = apply_local_harness_defaults_with_compat(
                    &request.arguments,
                    bot.local_harness_binding.as_ref(),
                    compat.as_deref(),
                    principal.org_id,
                )
                .await;
                let outcome = execute_bot_tool_with_ceiling(
                    &core,
                    &tool_services,
                    &principal,
                    space_id,
                    thread_id,
                    &bot,
                    &allowed_plugins,
                    &request.tool_name,
                    &effective_args,
                    trust_ceiling,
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

            let plugin_enabled = core
                .plugins
                .is_plugin_enabled(principal.org_id, Some(space_id), plugin_id)
                .await
                .map_err(|err| AgentError::Approval(err.to_string()))?;
            if !plugin_enabled {
                return Ok(ApprovalDecision::Deny {
                    reason: format!("plugin '{plugin_id}' is disabled in space '{space_id}'"),
                });
            }
            let space_role = match core.spaces.effective_space_role(&principal, space_id).await {
                Ok(role) => role,
                Err(err) => {
                    return Ok(ApprovalDecision::Deny {
                        reason: err.to_string(),
                    });
                }
            };
            if space_role == SpaceRole::Viewer {
                return Ok(ApprovalDecision::Deny {
                    reason: format!(
                        "space viewer role cannot execute write tool '{}' in space '{space_id}'",
                        request.tool_name
                    ),
                });
            }

            let (effective_write_policy, _) = apply_trust_ceiling_to_write_policy(
                evaluate_write_policy(&allowed_plugins, plugin_id),
                trust_ceiling,
            );
            match effective_write_policy {
                WritePolicyDecision::Denied => Ok(ApprovalDecision::Deny {
                    reason: format!(
                        "bot does not have write permission for '{plugin_id}' (or blocked by trust ceiling)"
                    ),
                }),
                WritePolicyDecision::DirectWrite => Ok(ApprovalDecision::Allow),
                WritePolicyDecision::RequireHitl => {
                    if matches!(
                        request.tool_name.as_str(),
                        TOOL_TABLES_CREATE_ROW
                            | TOOL_TABLES_UPDATE_ROW
                            | TOOL_TABLES_DELETE_ROW
                            | TOOL_TABLES_CREATE_TABLE
                    ) {
                        let outcome = execute_bot_tool_with_ceiling(
                            &core,
                            &tool_services,
                            &principal,
                            space_id,
                            thread_id,
                            &bot,
                            &allowed_plugins,
                            &request.tool_name,
                            &request.arguments,
                            trust_ceiling,
                        )
                        .await;
                        if outcome.status == "pending_approval" {
                            return Ok(ApprovalDecision::Suspend {
                                approval_id: outcome.approval_id.map(|id| id.to_string()),
                                metadata: Some(json!({
                                    "status": "pending_approval",
                                    "summary": outcome.summary,
                                    "approval_id": outcome.approval_id,
                                    "allow_always_stripped": trust_ceiling
                                        .is_some_and(TrustCeiling::strips_allow_always),
                                })),
                            });
                        }
                        return Ok(ApprovalDecision::Deny {
                            reason: outcome.summary,
                        });
                    }

                    let mut approval_payload = json!({
                        "tool_name": request.tool_name,
                        "arguments": request.arguments,
                        "bot_id": bot.id,
                        "bot_slug": bot.slug,
                        "thread_id": thread_id,
                        "space_id": space_id,
                    });
                    stamp_trust_ceiling_on_approval_payload(&mut approval_payload, trust_ceiling);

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
                                payload_json: Some(approval_payload),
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

pub(crate) use crate::zeroclaw_bot_sink::BotStreamEventSink;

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
