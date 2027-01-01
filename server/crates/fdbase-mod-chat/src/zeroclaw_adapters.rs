//! Adapter implementations bridging `fdbase-mod-chat` traits (`ChatLlmBridge`, `ChatToolBridge`,
//! `ChatStreamEvent`) onto `fdbase-agent-zeroclaw` bridge traits.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use fdbase_agent_zeroclaw::{
    AgentBoxFuture, AgentError, AgentEvent, AgentEventSink, AgentMessage, AgentModelProvider,
    AgentResult, AgentRole, AgentToolCall, AgentToolExecutionRecord, AgentToolRegistry,
    AgentToolResult, AgentToolRiskLevel, AgentToolSpec, AgentUsage, ModelStreamChunk,
    ModelTurnRequest, ModelTurnResponse,
};
use fdbase_proto::dto::chat::ChatStreamEvent;
use fdbase_proto::dto::ext::{ToolDescriptor, ToolExecutionOutput, ToolInvocation, ToolRiskLevel};
use fdbase_proto::sync::LockExt;
use fdbase_proto::{AppError, MessageRole, Principal, ProviderId, SpaceId};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::bridge::{
    BoxFuture, ChatLlmBridge, ChatToolBridge, LlmToolCall, LlmTurnMessage, StreamUsage,
};
use crate::domain::ToolTraceStep;
use crate::service::plan_work::{
    PLAN_TOOL_PROPOSE_START_WORK, PLAN_TOOL_SAVE_PLAN, PlanVersionLedger, ProposedWorkTask,
};

/// Optional environment variable specifying a lightweight/cheaper model for
/// context-compaction summarization (defaults to the active space model).
pub(crate) const ENV_SUMMARY_MODEL: &str = "FDBASE_SUMMARY_MODEL";

/// Strict timeout ceiling for cloud LLM summarization requests.
const DEFAULT_SUMMARY_TIMEOUT: Duration = Duration::from_secs(15);

/// Low target temperature for deterministic structured compaction summaries.
const SUMMARY_TEMPERATURE: f32 = 0.15;

/// Adapter mapping [`ChatLlmBridge`] onto [`AgentModelProvider`].
pub(crate) struct ChatLlmModelProvider {
    llm: Arc<dyn ChatLlmBridge>,
    principal: Principal,
    space_id: SpaceId,
    provider_id: Option<ProviderId>,
    model_override: Option<String>,
    summary_model_override: Option<String>,
    summary_timeout: Duration,
    descriptors: HashMap<String, ToolDescriptor>,
    last_error: Arc<Mutex<Option<AppError>>>,
}

impl ChatLlmModelProvider {
    pub(crate) fn new(
        llm: Arc<dyn ChatLlmBridge>,
        principal: Principal,
        space_id: SpaceId,
        provider_id: Option<ProviderId>,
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
            llm,
            principal,
            space_id,
            provider_id,
            model_override,
            summary_model_override,
            summary_timeout: DEFAULT_SUMMARY_TIMEOUT,
            descriptors: map,
            last_error: Arc::new(Mutex::new(None)),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_summary_model(mut self, model: Option<String>) -> Self {
        self.summary_model_override = model
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        self
    }

    #[cfg(test)]
    pub(crate) const fn with_summary_timeout(mut self, timeout: Duration) -> Self {
        self.summary_timeout = timeout;
        self
    }

    pub(crate) fn take_last_error(&self) -> Option<AppError> {
        self.last_error.locked().take()
    }
}

impl AgentModelProvider for ChatLlmModelProvider {
    fn stream_turn<'a>(
        &'a self,
        request: ModelTurnRequest,
        chunk_tx: mpsc::Sender<ModelStreamChunk>,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<ModelTurnResponse>> {
        let llm = Arc::clone(&self.llm);
        let principal = self.principal.clone();
        let space_id = self.space_id;
        let provider_id = self.provider_id;
        let model_override = self.model_override.clone();
        let last_error = Arc::clone(&self.last_error);

        let messages: Vec<LlmTurnMessage> = request
            .messages
            .into_iter()
            .map(agent_message_to_llm_turn)
            .collect();
        let tools: Vec<ToolDescriptor> = request
            .tools
            .into_iter()
            .map(|spec| {
                self.descriptors
                    .get(&spec.name)
                    .cloned()
                    .unwrap_or_else(|| agent_spec_to_descriptor(&spec))
            })
            .collect();

        Box::pin(async move {
            let (delta_tx, mut delta_rx) = mpsc::channel::<String>(64);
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

            let turn_res = llm
                .stream_turn_with_tools(
                    &principal,
                    space_id,
                    provider_id,
                    model_override.as_deref(),
                    messages,
                    tools,
                    cancel.clone(),
                    delta_tx,
                )
                .await;

            let streamed = forwarder.await.unwrap_or_default();

            if cancel.is_cancelled() {
                return Err(AgentError::Cancelled);
            }

            let turn = match turn_res {
                Ok(t) => t,
                Err(err) => {
                    let msg = err.to_string();
                    *last_error.locked() = Some(err);
                    return Err(AgentError::Model(msg));
                }
            };

            let text = if !turn.content.is_empty() {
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
                    model: turn.usage.model,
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
        let llm = Arc::clone(&self.llm);
        let principal = self.principal.clone();
        let space_id = self.space_id;
        let provider_id = self.provider_id;
        let effective_model = self
            .summary_model_override
            .clone()
            .or_else(|| self.model_override.clone());
        let summary_timeout = self.summary_timeout;

        Box::pin(async move {
            if cancel.is_cancelled() {
                return Err(AgentError::Cancelled);
            }

            let messages = vec![
                LlmTurnMessage::text(MessageRole::System, system_prompt),
                LlmTurnMessage::text(MessageRole::User, transcript),
            ];
            let summary_cancel = cancel.child_token();
            let (delta_tx, mut delta_rx) = mpsc::channel::<String>(64);
            let cancel_fwd = summary_cancel.clone();
            let collector = tokio::spawn(async move {
                let mut streamed = String::new();
                loop {
                    tokio::select! {
                        biased;
                        () = cancel_fwd.cancelled() => break,
                        maybe_chunk = delta_rx.recv() => match maybe_chunk {
                            Some(chunk) => streamed.push_str(&chunk),
                            None => break,
                        }
                    }
                }
                streamed
            });

            let call_fut = llm.stream_turn_with_tools(
                &principal,
                space_id,
                provider_id,
                effective_model.as_deref(),
                messages,
                Vec::new(), // tools = [] for compaction summarization
                summary_cancel.clone(),
                delta_tx,
            );

            let timed = tokio::time::timeout(summary_timeout, call_fut).await;
            let model_label = effective_model.as_deref().unwrap_or("default");

            let turn_res = match timed {
                Ok(res) => res,
                Err(_) => {
                    summary_cancel.cancel();
                    let _ = collector.await;
                    let timeout_ms = summary_timeout.as_millis() as u64;
                    tracing::warn!(
                        space_id = %space_id,
                        model = model_label,
                        temperature = SUMMARY_TEMPERATURE,
                        timeout_ms,
                        "chat zeroclaw summarize timed out; falling back to deterministic trimming"
                    );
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
                    // Never poison `self.last_error`: compaction summary failures must
                    // fall back smoothly without failing the user's chat turn with 500.
                    tracing::warn!(
                        space_id = %space_id,
                        model = model_label,
                        temperature = SUMMARY_TEMPERATURE,
                        error = %err,
                        "chat zeroclaw summarize failed; falling back to deterministic trimming"
                    );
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
                tracing::warn!(
                    space_id = %space_id,
                    model = model_label,
                    temperature = SUMMARY_TEMPERATURE,
                    "chat zeroclaw summarize returned empty text; falling back to deterministic trimming"
                );
                return Ok(String::new());
            }

            Ok(trimmed.to_string())
        })
    }
}

/// Adapter mapping [`ChatToolBridge`] onto [`AgentToolRegistry`].
pub(crate) struct ChatToolBridgeRegistry {
    tools: Option<Arc<dyn ChatToolBridge>>,
    principal: Principal,
    space_id: SpaceId,
    descriptors: Vec<ToolDescriptor>,
    read_only_plan_mode: bool,
    recorded_outputs: Arc<Mutex<Vec<ToolExecutionOutput>>>,
}

impl ChatToolBridgeRegistry {
    pub(crate) fn new(
        tools: Option<Arc<dyn ChatToolBridge>>,
        principal: Principal,
        space_id: SpaceId,
        descriptors: Vec<ToolDescriptor>,
    ) -> Self {
        Self {
            tools,
            principal,
            space_id,
            descriptors,
            read_only_plan_mode: false,
            recorded_outputs: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// Creates a registry that physically strips all write tools and deterministically refuses
    /// any write-tool invocation during a read-only `/plan` thread.
    #[cfg_attr(not(test), allow(dead_code))] // reason: exposed for direct ZeroClaw plan-mode registry wiring and behavioral tests
    pub(crate) fn new_plan_read_only(
        tools: Option<Arc<dyn ChatToolBridge>>,
        principal: Principal,
        space_id: SpaceId,
        descriptors: Vec<ToolDescriptor>,
    ) -> Self {
        let pruned = prune_descriptors_for_plan_mode(&descriptors);
        Self {
            tools,
            principal,
            space_id,
            descriptors: pruned,
            read_only_plan_mode: true,
            recorded_outputs: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub(crate) fn take_outputs(&self) -> Vec<ToolExecutionOutput> {
        std::mem::take(&mut *self.recorded_outputs.locked())
    }
}

/// Returns the built-in plan-thread tool descriptors (`save_plan` and `propose_start_work`).
#[must_use]
pub fn plan_builtin_tool_descriptors() -> Vec<ToolDescriptor> {
    vec![
        ToolDescriptor {
            name: PLAN_TOOL_SAVE_PLAN.to_string(),
            module_id: "chat.plan".to_string(),
            description: "Save a versioned Markdown plan (<= 64 KiB). Automatically invalidates any older pending start-work proposal.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "content": { "type": "string", "description": "Full Markdown plan content (<= 64 KiB)" }
                },
                "required": ["content"]
            }),
        },
        ToolDescriptor {
            name: PLAN_TOOL_PROPOSE_START_WORK.to_string(),
            module_id: "chat.plan".to_string(),
            description: "Propose starting 1-6 acyclic execution work tasks from the latest saved plan via an L1 HITL confirmation card.".to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "tasks": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 6,
                        "items": {
                            "type": "object",
                            "properties": {
                                "task_key": { "type": "string" },
                                "title": { "type": "string" },
                                "after_task_key": { "type": "string" },
                                "worktree_branch": { "type": "string" }
                            },
                            "required": ["task_key", "title"]
                        }
                    }
                },
                "required": ["tasks"]
            }),
        },
    ]
}

/// Physically removes all write tools from `descriptors` for read-only `/plan` threads while
/// retaining read-only tools plus `save_plan` and `propose_start_work`.
#[must_use]
pub fn prune_descriptors_for_plan_mode(descriptors: &[ToolDescriptor]) -> Vec<ToolDescriptor> {
    let mut out: Vec<ToolDescriptor> = descriptors
        .iter()
        .filter(|d| {
            d.risk_level == ToolRiskLevel::ReadOnly
                && d.name != PLAN_TOOL_SAVE_PLAN
                && d.name != PLAN_TOOL_PROPOSE_START_WORK
        })
        .cloned()
        .collect();
    out.extend(plan_builtin_tool_descriptors());
    out
}

/// `ChatToolBridge` decorator enforcing hard read-only isolation in `/plan` threads:
/// - `list_tools*` physically strips every `WriteRequiresApproval` tool from the underlying bridge.
/// - `invoke_tool` deterministically rejects any non-read-only tool call (even hallucinated or
///   explicit `/tool <write_tool>` calls) before reaching the inner bridge.
/// - Executes `save_plan` / `propose_start_work` directly against the thread's [`PlanVersionLedger`].
pub struct PlanReadOnlyToolBridge {
    inner: Option<Arc<dyn ChatToolBridge>>,
    ledger: Arc<Mutex<PlanVersionLedger>>,
}

impl PlanReadOnlyToolBridge {
    #[must_use]
    pub fn new(
        inner: Option<Arc<dyn ChatToolBridge>>,
        ledger: Arc<Mutex<PlanVersionLedger>>,
    ) -> Self {
        Self { inner, ledger }
    }

    #[must_use]
    pub fn ledger(&self) -> Arc<Mutex<PlanVersionLedger>> {
        Arc::clone(&self.ledger)
    }
}

impl ChatToolBridge for PlanReadOnlyToolBridge {
    fn list_tools(&self) -> Vec<ToolDescriptor> {
        let base = self
            .inner
            .as_ref()
            .map(|b| b.list_tools())
            .unwrap_or_default();
        prune_descriptors_for_plan_mode(&base)
    }

    fn list_tools_for_space<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
    ) -> BoxFuture<'a, Result<Vec<ToolDescriptor>, AppError>> {
        Box::pin(async move {
            let base = match self.inner.as_ref() {
                Some(bridge) => bridge.list_tools_for_space(principal, space_id).await?,
                None => Vec::new(),
            };
            Ok(prune_descriptors_for_plan_mode(&base))
        })
    }

    fn invoke_tool<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        invocation: ToolInvocation,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let ledger = Arc::clone(&self.ledger);
        let inner = self.inner.clone();
        Box::pin(async move {
            if invocation.tool_name == PLAN_TOOL_SAVE_PLAN {
                let content = invocation
                    .arguments
                    .get("content")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        AppError::BadRequest("save_plan requires string field 'content'".into())
                    })?;
                let saved = ledger
                    .locked()
                    .save_plan(content.to_string(), Some(principal.user_id))?;
                return Ok(ToolExecutionOutput {
                    tool_name: PLAN_TOOL_SAVE_PLAN.to_string(),
                    ok: true,
                    summary: format!("Saved plan v{}", saved.version),
                    result_json: json!({
                        "plan_id": saved.id,
                        "version": saved.version,
                        "plan_open": saved.plan_open,
                    }),
                });
            }

            if invocation.tool_name == PLAN_TOOL_PROPOSE_START_WORK {
                let tasks_val = invocation.arguments.get("tasks").cloned().ok_or_else(|| {
                    AppError::BadRequest("propose_start_work requires array field 'tasks'".into())
                })?;
                let tasks: Vec<ProposedWorkTask> =
                    serde_json::from_value(tasks_val).map_err(|err| {
                        AppError::BadRequest(format!("invalid proposed tasks payload: {err}"))
                    })?;
                let (proposal_id, plan) = ledger.locked().propose_start_work(tasks)?;
                return Ok(ToolExecutionOutput {
                    tool_name: PLAN_TOOL_PROPOSE_START_WORK.to_string(),
                    ok: true,
                    summary: format!(
                        "Proposed start work for plan v{} ({} tasks)",
                        plan.version,
                        plan.proposed_tasks.len()
                    ),
                    result_json: json!({
                        "proposal_id": proposal_id,
                        "plan_id": plan.id,
                        "plan_version": plan.version,
                        "task_count": plan.proposed_tasks.len(),
                        "proposal_status": plan.proposal_status,
                    }),
                });
            }

            let Some(bridge) = inner else {
                return Err(AppError::Forbidden(format!(
                    "write or unknown tool '{}' is deterministically rejected in read-only /plan mode",
                    invocation.tool_name
                )));
            };
            let allowed_read_only = bridge
                .list_tools_for_space(principal, space_id)
                .await?
                .into_iter()
                .any(|d| d.name == invocation.tool_name && d.risk_level == ToolRiskLevel::ReadOnly);
            if !allowed_read_only {
                return Err(AppError::Forbidden(format!(
                    "tool '{}' is deterministically rejected in read-only /plan mode",
                    invocation.tool_name
                )));
            }
            bridge.invoke_tool(principal, space_id, invocation).await
        })
    }
}

impl AgentToolRegistry for ChatToolBridgeRegistry {
    fn list_tools(&self) -> Vec<AgentToolSpec> {
        self.descriptors
            .iter()
            .map(descriptor_to_agent_spec)
            .collect()
    }

    fn execute<'a>(
        &'a self,
        call: AgentToolCall,
        _cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<AgentToolResult>> {
        let tools = self.tools.clone();
        let principal = self.principal.clone();
        let space_id = self.space_id;
        let recorded = Arc::clone(&self.recorded_outputs);
        let read_only_plan_mode = self.read_only_plan_mode;
        let is_allowed_in_plan = !read_only_plan_mode
            || self.descriptors.iter().any(|d| {
                d.name == call.name
                    && (d.risk_level == ToolRiskLevel::ReadOnly
                        || d.name == PLAN_TOOL_SAVE_PLAN
                        || d.name == PLAN_TOOL_PROPOSE_START_WORK)
            });

        Box::pin(async move {
            if !is_allowed_in_plan {
                let err_json = json!({
                    "ok": false,
                    "code": "PLAN_READ_ONLY_DENIED",
                    "error": format!(
                        "write tool '{}' is deterministically rejected in read-only /plan mode",
                        call.name
                    ),
                });
                return Ok(AgentToolResult {
                    call_id: call.id,
                    tool_name: call.name,
                    output: err_json.to_string(),
                    success: false,
                    metadata: Some(err_json),
                });
            }
            let Some(tool_bridge) = tools else {
                return Err(AgentError::Tool {
                    tool_name: call.name,
                    message: "agent tools are not enabled".to_string(),
                });
            };
            let invocation = ToolInvocation {
                tool_name: call.name.clone(),
                arguments: call.arguments,
            };
            match tool_bridge
                .invoke_tool(&principal, space_id, invocation)
                .await
            {
                Ok(output) => {
                    recorded.locked().push(output.clone());
                    let serialized = serde_json::to_string(&json!({
                        "ok": output.ok,
                        "summary": output.summary,
                        "result": output.result_json,
                    }))
                    .unwrap_or_else(|_| "{}".to_string());
                    let metadata = serde_json::to_value(&output).ok();
                    Ok(AgentToolResult {
                        call_id: call.id,
                        tool_name: call.name,
                        output: serialized,
                        success: output.ok,
                        metadata,
                    })
                }
                Err(err) => {
                    let err_msg = err.to_string();
                    let err_json = json!({ "ok": false, "error": err_msg });
                    Ok(AgentToolResult {
                        call_id: call.id,
                        tool_name: call.name,
                        output: err_json.to_string(),
                        success: false,
                        metadata: Some(err_json),
                    })
                }
            }
        })
    }
}

/// Bridges ZeroClaw [`AgentEvent`]s onto `ChatStreamEvent` while accumulating partial streamed text
/// so cancellation preserves partial output identically to `react.rs`.
pub(crate) struct ChatStreamEventSink {
    stream_tx: mpsc::Sender<ChatStreamEvent>,
    streamed_text: Arc<Mutex<String>>,
}

impl ChatStreamEventSink {
    pub(crate) fn new(stream_tx: mpsc::Sender<ChatStreamEvent>) -> Self {
        Self {
            stream_tx,
            streamed_text: Arc::new(Mutex::new(String::new())),
        }
    }

    pub(crate) fn streamed_text(&self) -> String {
        self.streamed_text.locked().clone()
    }
}

impl AgentEventSink for ChatStreamEventSink {
    fn emit<'a>(&'a self, event: AgentEvent) -> AgentBoxFuture<'a, ()> {
        let tx = self.stream_tx.clone();
        let streamed_text = Arc::clone(&self.streamed_text);
        Box::pin(async move {
            match event {
                AgentEvent::TextDelta { text } => {
                    if !text.is_empty() {
                        streamed_text.locked().push_str(&text);
                        let _ = tx.send(ChatStreamEvent::Delta { text }).await;
                    }
                }
                AgentEvent::ToolStarted {
                    tool_name,
                    arguments,
                    ..
                } => {
                    let _ = tx
                        .send(ChatStreamEvent::ToolStarted {
                            tool_name,
                            arguments,
                        })
                        .await;
                }
                AgentEvent::ToolCompleted { record } => {
                    if let Some(meta) = record.metadata
                        && let Ok(output) = serde_json::from_value::<ToolExecutionOutput>(meta)
                    {
                        let _ = tx.send(ChatStreamEvent::ToolCompleted { output }).await;
                    }
                }
                AgentEvent::CompactionNotice {
                    dropped_messages,
                    dropped_turns,
                    tokens_before,
                    tokens_after,
                    summarized,
                } => {
                    tracing::info!(
                        dropped_messages,
                        dropped_turns,
                        tokens_before,
                        tokens_after,
                        summarized,
                        "zeroclaw chat compaction triggered"
                    );
                }
                AgentEvent::LoopGuardNotice { severity, message } => {
                    tracing::warn!(
                        ?severity,
                        message = %message,
                        "zeroclaw chat loop guard notice"
                    );
                }
                AgentEvent::ThinkingDelta { .. }
                | AgentEvent::ApprovalRequired { .. }
                | AgentEvent::SopStepChanged { .. }
                | AgentEvent::Usage { .. }
                | AgentEvent::Finished { .. } => {}
            }
        })
    }
}

pub(crate) fn history_role_to_agent_message(role: MessageRole, content: String) -> AgentMessage {
    match role {
        MessageRole::System => AgentMessage::system(content),
        MessageRole::User => AgentMessage::user(content),
        MessageRole::Assistant => AgentMessage::assistant(content),
        MessageRole::Tool => AgentMessage::tool_result("", "tool", content),
    }
}

fn agent_message_to_llm_turn(msg: AgentMessage) -> LlmTurnMessage {
    let role = match msg.role {
        AgentRole::System => MessageRole::System,
        AgentRole::User => MessageRole::User,
        AgentRole::Assistant => MessageRole::Assistant,
        AgentRole::Tool => MessageRole::Tool,
    };
    LlmTurnMessage {
        role,
        content: msg.content,
        tool_calls: msg
            .tool_calls
            .into_iter()
            .map(|tc| LlmToolCall {
                id: tc.id,
                name: tc.name,
                arguments: tc.arguments,
            })
            .collect(),
        tool_call_id: msg.tool_call_id,
        tool_name: msg.tool_name,
    }
}

fn descriptor_to_agent_spec(desc: &ToolDescriptor) -> AgentToolSpec {
    AgentToolSpec {
        name: desc.name.clone(),
        description: desc.description.clone(),
        parameters: desc.parameters_schema.clone(),
        risk_level: match desc.risk_level {
            ToolRiskLevel::ReadOnly => AgentToolRiskLevel::ReadOnly,
            ToolRiskLevel::WriteRequiresApproval => AgentToolRiskLevel::WriteRequiresApproval,
        },
        plugin_id: Some(desc.module_id.clone()),
        required_capabilities: Vec::new(),
    }
}

fn agent_spec_to_descriptor(spec: &AgentToolSpec) -> ToolDescriptor {
    ToolDescriptor {
        name: spec.name.clone(),
        module_id: spec
            .plugin_id
            .clone()
            .unwrap_or_else(|| "builtin".to_string()),
        description: spec.description.clone(),
        risk_level: match spec.risk_level {
            AgentToolRiskLevel::ReadOnly => ToolRiskLevel::ReadOnly,
            AgentToolRiskLevel::WriteRequiresApproval => ToolRiskLevel::WriteRequiresApproval,
        },
        parameters_schema: spec.parameters.clone(),
    }
}

pub(crate) fn map_tool_trace(records: &[AgentToolExecutionRecord]) -> Vec<ToolTraceStep> {
    records
        .iter()
        .map(|rec| {
            if let Some(meta) = rec.metadata.as_ref()
                && let Ok(output) = serde_json::from_value::<ToolExecutionOutput>(meta.clone())
            {
                return ToolTraceStep::from_output(
                    Some(rec.call_id.clone()),
                    rec.arguments.clone(),
                    &output,
                    rec.duration_ms,
                );
            }
            if rec.success {
                let parsed_output = serde_json::from_str::<Value>(&rec.output)
                    .unwrap_or_else(|_| json!({ "output": rec.output }));
                ToolTraceStep {
                    id: Some(rec.call_id.clone()),
                    tool_name: rec.tool_name.clone(),
                    status: "completed".to_string(),
                    arguments: Some(rec.arguments.clone()),
                    summary: Some(format!("Executed {}", rec.tool_name)),
                    duration_ms: Some(rec.duration_ms),
                    output: Some(parsed_output),
                }
            } else {
                let err_val = rec.metadata.clone().unwrap_or_else(|| {
                    serde_json::from_str::<Value>(&rec.output)
                        .unwrap_or_else(|_| json!({ "ok": false, "error": rec.output }))
                });
                ToolTraceStep::failed(
                    Some(rec.call_id.clone()),
                    &rec.tool_name,
                    rec.arguments.clone(),
                    &rec.output,
                    rec.duration_ms,
                    err_val,
                )
            }
        })
        .collect()
}

pub(crate) fn agent_usage_to_stream_usage(usage: &AgentUsage) -> StreamUsage {
    StreamUsage {
        prompt_tokens: i32::try_from(usage.prompt_tokens).unwrap_or(i32::MAX),
        completion_tokens: i32::try_from(usage.completion_tokens).unwrap_or(i32::MAX),
        latency_ms: i32::try_from(usage.latency_ms).unwrap_or(i32::MAX),
        model: if usage.model.trim().is_empty() {
            "default".to_string()
        } else {
            usage.model.clone()
        },
        context_window: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::{LlmTurnOutput, MockChatBridges};
    use fdbase_proto::{OrgId, Role, SessionId, UserId};

    fn test_principal() -> Principal {
        Principal {
            user_id: UserId::new(),
            org_id: OrgId::new(),
            role: Role::Owner,
            email: "z05@fdbase.local".to_string(),
            display_name: "Z05 Tester".to_string(),
            session_id: SessionId::new(),
        }
    }

    #[tokio::test]
    async fn chat_model_provider_summarize_sends_empty_tools_and_uses_optional_summary_model()
    -> Result<(), Box<dyn std::error::Error>> {
        let mock = Arc::new(
            MockChatBridges::new().with_scripted_turns(vec![LlmTurnOutput {
                content: "## Goal\nCompacted chat summary.".to_string(),
                thinking: String::new(),
                tool_calls: Vec::new(),
                usage: StreamUsage {
                    prompt_tokens: 30,
                    completion_tokens: 12,
                    latency_ms: 5,
                    model: "gpt-4o-mini".to_string(),
                    context_window: None,
                },
                finish_reason: "stop".to_string(),
            }]),
        );
        let descriptor = ToolDescriptor {
            name: "kb_search".to_string(),
            module_id: "kb".to_string(),
            description: "Search KB".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({ "type": "object" }),
        };
        let provider = ChatLlmModelProvider::new(
            mock.clone(),
            test_principal(),
            SpaceId::new(),
            None,
            Some("gpt-4o".to_string()),
            &[descriptor],
        )
        .with_summary_model(Some("gpt-4o-mini".to_string()));

        let summary = provider
            .summarize(
                "System summary prompt".to_string(),
                "<conversation>User: hi</conversation>".to_string(),
                CancellationToken::new(),
            )
            .await?;

        assert_eq!(summary, "## Goal\nCompacted chat summary.");
        let calls = mock.recorded_turn_calls();
        assert_eq!(calls.len(), 1);
        assert!(
            calls[0].1.is_empty(),
            "summarize() MUST pass empty tools = []"
        );
        assert_eq!(calls[0].0.len(), 2);
        assert_eq!(calls[0].0[0].role, MessageRole::System);
        assert_eq!(calls[0].0[1].role, MessageRole::User);
        assert!(provider.take_last_error().is_none());
        Ok(())
    }

    #[tokio::test]
    async fn chat_model_provider_summarize_error_and_timeout_do_not_poison_last_error()
    -> Result<(), Box<dyn std::error::Error>> {
        let failing = Arc::new(MockChatBridges::new().with_error("upstream 503"));
        let provider =
            ChatLlmModelProvider::new(failing, test_principal(), SpaceId::new(), None, None, &[]);
        let err = provider
            .summarize(
                "sys".to_string(),
                "transcript".to_string(),
                CancellationToken::new(),
            )
            .await;
        assert!(matches!(err, Err(AgentError::Model(_))));
        assert!(
            provider.take_last_error().is_none(),
            "summary error MUST NOT poison chat turn last_error"
        );

        let slow = Arc::new(
            MockChatBridges::new()
                .with_chunks(vec!["slow".to_string()])
                .with_chunk_delay(Duration::from_secs(5)),
        );
        let timeout_provider =
            ChatLlmModelProvider::new(slow, test_principal(), SpaceId::new(), None, None, &[])
                .with_summary_timeout(Duration::from_millis(40));
        let timed = timeout_provider
            .summarize(
                "sys".to_string(),
                "transcript".to_string(),
                CancellationToken::new(),
            )
            .await;
        assert!(matches!(timed, Err(AgentError::StepTimeout { .. })));
        assert!(timeout_provider.take_last_error().is_none());
        Ok(())
    }

    struct CountingMixedToolBridge {
        invoked: Arc<Mutex<Vec<String>>>,
    }

    impl CountingMixedToolBridge {
        fn new() -> Self {
            Self {
                invoked: Arc::new(Mutex::new(Vec::new())),
            }
        }

        fn invoked_names(&self) -> Vec<String> {
            self.invoked.locked().clone()
        }
    }

    impl ChatToolBridge for CountingMixedToolBridge {
        fn list_tools(&self) -> Vec<ToolDescriptor> {
            vec![
                ToolDescriptor {
                    name: "kb_search".to_string(),
                    module_id: "kb".to_string(),
                    description: "Read-only KB search".to_string(),
                    risk_level: ToolRiskLevel::ReadOnly,
                    parameters_schema: json!({ "type": "object" }),
                },
                ToolDescriptor {
                    name: "tables_delete_record".to_string(),
                    module_id: "tables".to_string(),
                    description: "Destructive write tool".to_string(),
                    risk_level: ToolRiskLevel::WriteRequiresApproval,
                    parameters_schema: json!({ "type": "object" }),
                },
            ]
        }

        fn invoke_tool<'a>(
            &'a self,
            _principal: &'a Principal,
            _space_id: SpaceId,
            invocation: ToolInvocation,
        ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
            let invoked = Arc::clone(&self.invoked);
            Box::pin(async move {
                invoked.locked().push(invocation.tool_name.clone());
                Ok(ToolExecutionOutput {
                    tool_name: invocation.tool_name,
                    ok: true,
                    summary: "executed".to_string(),
                    result_json: json!({ "ok": true }),
                })
            })
        }
    }

    #[tokio::test]
    async fn plan_thread_prunes_and_deterministically_rejects_write_tools()
    -> Result<(), Box<dyn std::error::Error>> {
        let principal = test_principal();
        let space_id = SpaceId::new();
        let inner = Arc::new(CountingMixedToolBridge::new());
        let ledger = Arc::new(Mutex::new(PlanVersionLedger::new(
            principal.org_id,
            space_id,
            fdbase_proto::ConversationId::new(),
            None,
            "Read-only plan",
        )));
        let plan_bridge = PlanReadOnlyToolBridge::new(Some(inner.clone()), ledger);

        // Write tools MUST be physically absent from exposed descriptors.
        let listed = plan_bridge
            .list_tools_for_space(&principal, space_id)
            .await?;
        assert!(listed.iter().any(|d| d.name == "kb_search"));
        assert!(listed.iter().any(|d| d.name == PLAN_TOOL_SAVE_PLAN));
        assert!(
            listed
                .iter()
                .any(|d| d.name == PLAN_TOOL_PROPOSE_START_WORK)
        );
        assert!(
            !listed.iter().any(|d| d.name == "tables_delete_record"),
            "write tools must be pruned in read-only /plan mode"
        );

        // Direct invocation of a write tool MUST be deterministically rejected before touching inner bridge.
        let denied = plan_bridge
            .invoke_tool(
                &principal,
                space_id,
                ToolInvocation {
                    tool_name: "tables_delete_record".to_string(),
                    arguments: json!({ "id": "row-1" }),
                },
            )
            .await;
        assert!(matches!(denied, Err(AppError::Forbidden(_))));
        assert!(inner.invoked_names().is_empty());

        // Read-only tool and save_plan continue working normally.
        let ro_ok = plan_bridge
            .invoke_tool(
                &principal,
                space_id,
                ToolInvocation {
                    tool_name: "kb_search".to_string(),
                    arguments: json!({ "query": "architecture" }),
                },
            )
            .await?;
        assert!(ro_ok.ok);
        assert_eq!(inner.invoked_names(), vec!["kb_search".to_string()]);

        // ZeroClaw registry in plan read-only mode also deterministically rejects write calls.
        let registry = ChatToolBridgeRegistry::new_plan_read_only(
            Some(inner.clone()),
            principal,
            space_id,
            inner.list_tools(),
        );
        let res = registry
            .execute(
                AgentToolCall {
                    id: "call-w".to_string(),
                    name: "tables_delete_record".to_string(),
                    arguments: json!({}),
                },
                CancellationToken::new(),
            )
            .await?;
        assert!(!res.success);
        assert!(res.output.contains("PLAN_READ_ONLY_DENIED"));
        assert_eq!(inner.invoked_names(), vec!["kb_search".to_string()]);
        Ok(())
    }
}
