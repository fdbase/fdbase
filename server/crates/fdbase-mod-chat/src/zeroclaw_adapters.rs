//! Adapter implementations bridging `fdbase-mod-chat` traits (`ChatLlmBridge`, `ChatToolBridge`,
//! `ChatStreamEvent`) onto `fdbase-agent-zeroclaw` bridge traits.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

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

use crate::bridge::{ChatLlmBridge, ChatToolBridge, LlmToolCall, LlmTurnMessage, StreamUsage};
use crate::domain::ToolTraceStep;

/// Adapter mapping [`ChatLlmBridge`] onto [`AgentModelProvider`].
pub(crate) struct ChatLlmModelProvider {
    llm: Arc<dyn ChatLlmBridge>,
    principal: Principal,
    space_id: SpaceId,
    provider_id: Option<ProviderId>,
    model_override: Option<String>,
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
        Self {
            llm,
            principal,
            space_id,
            provider_id,
            model_override,
            descriptors: map,
            last_error: Arc::new(Mutex::new(None)),
        }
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
}

/// Adapter mapping [`ChatToolBridge`] onto [`AgentToolRegistry`].
pub(crate) struct ChatToolBridgeRegistry {
    tools: Option<Arc<dyn ChatToolBridge>>,
    principal: Principal,
    space_id: SpaceId,
    descriptors: Vec<ToolDescriptor>,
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
            recorded_outputs: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub(crate) fn take_outputs(&self) -> Vec<ToolExecutionOutput> {
        std::mem::take(&mut *self.recorded_outputs.locked())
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

        Box::pin(async move {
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
