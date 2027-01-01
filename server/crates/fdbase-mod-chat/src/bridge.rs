//! Decoupled async bridge traits connecting `fdbase-mod-chat` to LLM, HITL approval, and event
//! subsystems without coupling directly to `fdbase-core`.

use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest};
use fdbase_proto::dto::chat::TokenUsage;
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::ext::{ToolDescriptor, ToolExecutionOutput, ToolInvocation};
use fdbase_proto::dto::kb::DocumentCitation;
use fdbase_proto::sync::LockExt;
use fdbase_proto::{
    AppError, ApprovalId, ApprovalRiskLevel, ApprovalStatus, ConversationId, MessageRole,
    Principal, ProviderId, SpaceId,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

/// Heap-allocated `Send` future alias used to keep bridge traits object-safe without `async_trait`.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Minimal message turn passed as conversation history to an upstream LLM bridge.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatHistoryMessage {
    pub role: MessageRole,
    pub content: String,
}

/// Structured tool invocation requested by an upstream LLM in a ReAct turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmToolCall {
    pub id: String,
    pub name: String,
    pub arguments: Value,
}

/// Rich turn message supporting plain text, assistant `tool_calls`, and `tool` result messages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmTurnMessage {
    pub role: MessageRole,
    pub content: String,
    #[serde(default)]
    pub tool_calls: Vec<LlmToolCall>,
    #[serde(default)]
    pub tool_call_id: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
}

impl LlmTurnMessage {
    /// Creates a standard text message for any role (`system`, `user`, `assistant`).
    #[must_use]
    pub fn text(role: MessageRole, content: impl Into<String>) -> Self {
        Self {
            role,
            content: content.into(),
            tool_calls: Vec::new(),
            tool_call_id: None,
            tool_name: None,
        }
    }

    /// Creates an assistant message carrying one or more requested tool calls.
    #[must_use]
    pub fn assistant_tool_calls(content: impl Into<String>, tool_calls: Vec<LlmToolCall>) -> Self {
        Self {
            role: MessageRole::Assistant,
            content: content.into(),
            tool_calls,
            tool_call_id: None,
            tool_name: None,
        }
    }

    /// Creates a `tool` result message correlated to a prior `tool_call_id`.
    #[must_use]
    pub fn tool_result(
        tool_call_id: impl Into<String>,
        tool_name: impl Into<String>,
        content: impl Into<String>,
    ) -> Self {
        Self {
            role: MessageRole::Tool,
            content: content.into(),
            tool_calls: Vec::new(),
            tool_call_id: Some(tool_call_id.into()),
            tool_name: Some(tool_name.into()),
        }
    }
}

/// Typed incremental chunk streamed by an upstream LLM bridge (text or reasoning/thinking).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LlmStreamChunk {
    Text(String),
    Thinking(String),
}

/// Output of a single streaming LLM turn, including assembled tool calls and token usage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmTurnOutput {
    pub content: String,
    #[serde(default)]
    pub thinking: String,
    #[serde(default)]
    pub tool_calls: Vec<LlmToolCall>,
    pub usage: StreamUsage,
    pub finish_reason: String,
}

/// Knowledge base citation payload + prompt excerpt injected into a chat streaming turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatCitationContext {
    pub citation: DocumentCitation,
    pub prompt_content: String,
}

/// Token consumption and latency metrics returned once an LLM stream completes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StreamUsage {
    pub prompt_tokens: i32,
    pub completion_tokens: i32,
    pub latency_ms: i32,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u32>,
}

impl StreamUsage {
    /// Converts streaming usage into the wire-level `TokenUsage` DTO.
    #[must_use]
    pub const fn to_token_usage(&self) -> TokenUsage {
        TokenUsage {
            prompt_tokens: self.prompt_tokens,
            completion_tokens: self.completion_tokens,
            total_tokens: self.prompt_tokens.saturating_add(self.completion_tokens),
            context_window: self.context_window,
        }
    }
}

/// Upstream LLM streaming interface implemented by `fdbase-server` / `CoreServices`.
pub trait ChatLlmBridge: Send + Sync {
    #[allow(clippy::too_many_arguments)]
    fn stream_reply<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        conversation_id: ConversationId,
        provider_id: Option<ProviderId>,
        model_override: Option<&'a str>,
        history: Vec<ChatHistoryMessage>,
        cancel: CancellationToken,
        delta_tx: mpsc::Sender<String>,
    ) -> BoxFuture<'a, Result<StreamUsage, AppError>>;

    /// Streams a single ReAct turn with tool schemas and structured message history.
    ///
    /// Default implementation delegates to [`Self::stream_reply`] with empty `tool_calls`
    /// to preserve full compatibility with existing bridge implementations and tests.
    #[allow(clippy::too_many_arguments)] // reason: multi-step ReAct LLM bridge signature
    fn stream_turn_with_tools<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        conversation_id: ConversationId,
        provider_id: Option<ProviderId>,
        model_override: Option<&'a str>,
        messages: Vec<LlmTurnMessage>,
        _tools: Vec<ToolDescriptor>,
        cancel: CancellationToken,
        delta_tx: mpsc::Sender<String>,
    ) -> BoxFuture<'a, Result<LlmTurnOutput, AppError>> {
        let history: Vec<ChatHistoryMessage> = messages
            .into_iter()
            .map(|msg| ChatHistoryMessage {
                role: msg.role,
                content: msg.content,
            })
            .collect();

        Box::pin(async move {
            let (inner_tx, mut inner_rx) = mpsc::channel::<String>(64);
            let fwd_tx = delta_tx;
            let collector = tokio::spawn(async move {
                let mut content = String::new();
                while let Some(chunk) = inner_rx.recv().await {
                    content.push_str(&chunk);
                    if fwd_tx.send(chunk).await.is_err() {
                        break;
                    }
                }
                content
            });

            let usage = self
                .stream_reply(
                    principal,
                    space_id,
                    conversation_id,
                    provider_id,
                    model_override,
                    history,
                    cancel,
                    inner_tx,
                )
                .await?;
            let content = collector.await.unwrap_or_default();

            Ok(LlmTurnOutput {
                content,
                thinking: String::new(),
                tool_calls: Vec::new(),
                usage,
                finish_reason: "stop".to_string(),
            })
        })
    }

    /// Streams a single ReAct turn with tool schemas, optional `reasoning_effort`, and typed
    /// [`LlmStreamChunk`] events (both thinking and text deltas).
    ///
    /// Default implementation delegates to [`Self::stream_turn_with_tools`] for backward
    /// compatibility with existing bridge implementations and mocks.
    #[allow(clippy::too_many_arguments)] // reason: multi-step ReAct LLM bridge with reasoning effort and thinking stream
    fn stream_turn_with_tools_and_reasoning<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        conversation_id: ConversationId,
        provider_id: Option<ProviderId>,
        model_override: Option<&'a str>,
        _reasoning_effort: Option<&'a str>,
        messages: Vec<LlmTurnMessage>,
        tools: Vec<ToolDescriptor>,
        cancel: CancellationToken,
        chunk_tx: mpsc::Sender<LlmStreamChunk>,
    ) -> BoxFuture<'a, Result<LlmTurnOutput, AppError>> {
        Box::pin(async move {
            let (inner_tx, mut inner_rx) = mpsc::channel::<String>(64);
            let fwd_tx = chunk_tx;
            let forwarder = tokio::spawn(async move {
                while let Some(text) = inner_rx.recv().await {
                    if fwd_tx.send(LlmStreamChunk::Text(text)).await.is_err() {
                        break;
                    }
                }
            });
            let result = self
                .stream_turn_with_tools(
                    principal,
                    space_id,
                    conversation_id,
                    provider_id,
                    model_override,
                    messages,
                    tools,
                    cancel,
                    inner_tx,
                )
                .await;
            let _ = forwarder.await;
            result
        })
    }

    /// Resolves enabled, security-scanned Space `SKILL.md` prompt text matching optional turn context.
    ///
    /// Default returns `Ok(None)` so existing mocks and bridges stay backward-compatible.
    fn resolve_space_skills_prompt<'a>(
        &'a self,
        _principal: &'a Principal,
        _space_id: SpaceId,
        _context_hint: Option<&'a str>,
    ) -> BoxFuture<'a, Result<Option<String>, AppError>> {
        Box::pin(async { Ok(None) })
    }

    /// Resolves the effective model context window (in tokens) for dynamic compaction budgeting.
    ///
    /// Default returns `Ok(None)` so mocks and unrecognized models fall back cleanly.
    fn resolve_context_window<'a>(
        &'a self,
        _principal: &'a Principal,
        _space_id: SpaceId,
        _provider_id: Option<ProviderId>,
        _model_override: Option<&'a str>,
    ) -> BoxFuture<'a, Result<Option<u32>, AppError>> {
        Box::pin(async { Ok(None) })
    }

    /// Notifies the bridge that context compaction occurred on `conversation_id` so its
    /// session-frozen `PromptNonce` epoch and memory opening snapshot can rotate monotonically.
    fn notify_compaction<'a>(&'a self, _conversation_id: ConversationId) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }
}

/// Human-in-the-loop (HITL) approval creation bridge implemented by `fdbase-server` / `CoreServices`.
pub trait ChatApprovalBridge: Send + Sync {
    fn request_approval<'a>(
        &'a self,
        principal: &'a Principal,
        req: CreateApprovalRequest,
    ) -> BoxFuture<'a, Result<ApprovalSummary, AppError>>;
}

/// Realtime system event sink used to broadcast conversation updates over SSE.
pub trait ChatEventBridge: Send + Sync {
    fn emit(&self, event: SystemEvent);
}

/// Optional agent tool discovery and execution bridge implemented by `fdbase-server`.
pub trait ChatToolBridge: Send + Sync {
    /// Lists all registered agent tool descriptors available to the chat runtime.
    fn list_tools(&self) -> Vec<ToolDescriptor>;

    /// Lists tool descriptors filtered for a specific `(principal, space_id)` context.
    ///
    /// Default implementation returns [`Self::list_tools`].
    fn list_tools_for_space<'a>(
        &'a self,
        _principal: &'a Principal,
        _space_id: SpaceId,
    ) -> BoxFuture<'a, Result<Vec<ToolDescriptor>, AppError>> {
        let tools = self.list_tools();
        Box::pin(async move { Ok(tools) })
    }

    /// Executes a read-only tool invocation strictly scoped to `(principal.org_id, space_id)`.
    fn invoke_tool<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        invocation: ToolInvocation,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>>;

    /// Executes a tool invocation scoped to `(principal.org_id, space_id)` and explicitly
    /// correlated to `conversation_id` so per-conversation caches avoid cross-tab crosstalk.
    ///
    /// Default implementation delegates to [`Self::invoke_tool`].
    fn invoke_tool_in_conversation<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        _conversation_id: Option<ConversationId>,
        invocation: ToolInvocation,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        self.invoke_tool(principal, space_id, invocation)
    }
}

#[derive(Debug, Default)]
struct MockState {
    histories: Vec<Vec<ChatHistoryMessage>>,
    turn_calls: Vec<(Vec<LlmTurnMessage>, Vec<ToolDescriptor>)>,
    conversation_ids: Vec<ConversationId>,
    compaction_notifications: Vec<ConversationId>,
    reasoning_efforts: Vec<Option<String>>,
    scripted_turns: VecDeque<LlmTurnOutput>,
    approval_requests: Vec<CreateApprovalRequest>,
    created_approvals: Vec<ApprovalSummary>,
    events: Vec<SystemEvent>,
}

/// In-memory mock implementation of `ChatLlmBridge`, `ChatApprovalBridge`, and `ChatEventBridge`
/// for deterministic unit and integration tests.
#[derive(Debug, Clone)]
pub struct MockChatBridges {
    chunks: Vec<String>,
    chunk_delay: Duration,
    model: String,
    context_window: Option<u32>,
    prompt_tokens: i32,
    completion_tokens: i32,
    latency_ms: i32,
    fail_with: Option<String>,
    skills_prompt: Option<String>,
    state: Arc<Mutex<MockState>>,
}

impl Default for MockChatBridges {
    fn default() -> Self {
        Self::new()
    }
}

impl MockChatBridges {
    /// Creates a mock bridge returning `"Hello, world!"` in three chunks.
    #[must_use]
    pub fn new() -> Self {
        Self {
            chunks: vec!["Hello".into(), ", ".into(), "world!".into()],
            chunk_delay: Duration::ZERO,
            model: "mock-gpt-4o".to_string(),
            context_window: None,
            prompt_tokens: 12,
            completion_tokens: 8,
            latency_ms: 25,
            fail_with: None,
            skills_prompt: None,
            state: Arc::new(Mutex::new(MockState::default())),
        }
    }

    /// Configures a model context window returned by `resolve_context_window`.
    #[must_use]
    pub const fn with_context_window(mut self, context_window: u32) -> Self {
        self.context_window = Some(context_window);
        self
    }

    /// Configures a Space `SKILL.md` prompt returned by `resolve_space_skills_prompt`.
    #[must_use]
    pub fn with_skills_prompt(mut self, prompt: impl Into<String>) -> Self {
        self.skills_prompt = Some(prompt.into());
        self
    }

    /// Overrides the chunks streamed by `stream_reply`.
    #[must_use]
    pub fn with_chunks(mut self, chunks: Vec<String>) -> Self {
        self.chunks = chunks;
        self
    }

    /// Configures a deterministic FIFO queue of [`LlmTurnOutput`] responses returned by
    /// [`ChatLlmBridge::stream_turn_with_tools`] for multi-step ReAct tests.
    #[must_use]
    pub fn with_scripted_turns(self, turns: Vec<LlmTurnOutput>) -> Self {
        self.state.locked().scripted_turns = VecDeque::from(turns);
        self
    }

    /// Appends additional scripted turns to the existing mock queue.
    pub fn push_scripted_turns(&self, turns: impl IntoIterator<Item = LlmTurnOutput>) {
        self.state.locked().scripted_turns.extend(turns);
    }

    /// Adds a delay before each streamed chunk (useful for testing cancellation mid-stream).
    #[must_use]
    pub const fn with_chunk_delay(mut self, delay: Duration) -> Self {
        self.chunk_delay = delay;
        self
    }

    /// Overrides the model identifier reported in `StreamUsage`.
    #[must_use]
    pub fn with_model(mut self, model: impl Into<String>) -> Self {
        self.model = model.into();
        self
    }

    /// Configures `stream_reply` to fail with an `AppError::Internal` containing `message`.
    #[must_use]
    pub fn with_error(mut self, message: impl Into<String>) -> Self {
        self.fail_with = Some(message.into());
        self
    }

    /// Returns a snapshot of all histories passed to `stream_reply`.
    #[must_use]
    pub fn recorded_histories(&self) -> Vec<Vec<ChatHistoryMessage>> {
        self.state.locked().histories.clone()
    }

    /// Returns a snapshot of all `(messages, tools)` calls passed to `stream_turn_with_tools`.
    #[must_use]
    pub fn recorded_turn_calls(&self) -> Vec<(Vec<LlmTurnMessage>, Vec<ToolDescriptor>)> {
        self.state.locked().turn_calls.clone()
    }

    /// Returns a snapshot of all `reasoning_effort` values passed to `stream_turn_with_tools_and_reasoning`.
    #[must_use]
    pub fn recorded_reasoning_efforts(&self) -> Vec<Option<String>> {
        self.state.locked().reasoning_efforts.clone()
    }

    /// Returns a snapshot of all `ConversationId` values passed to LLM streaming calls.
    #[must_use]
    pub fn recorded_conversation_ids(&self) -> Vec<ConversationId> {
        self.state.locked().conversation_ids.clone()
    }

    /// Returns a snapshot of all `ConversationId` values notified via `notify_compaction`.
    #[must_use]
    pub fn recorded_compaction_notifications(&self) -> Vec<ConversationId> {
        self.state.locked().compaction_notifications.clone()
    }

    /// Returns a snapshot of all approval requests submitted to `request_approval`.
    #[must_use]
    pub fn recorded_approval_requests(&self) -> Vec<CreateApprovalRequest> {
        self.state.locked().approval_requests.clone()
    }

    /// Returns a snapshot of all `ApprovalSummary` records generated by `request_approval`.
    #[must_use]
    pub fn created_approvals(&self) -> Vec<ApprovalSummary> {
        self.state.locked().created_approvals.clone()
    }

    /// Returns a snapshot of all `SystemEvent` values emitted via `emit`.
    #[must_use]
    pub fn recorded_events(&self) -> Vec<SystemEvent> {
        self.state.locked().events.clone()
    }
}

impl ChatLlmBridge for MockChatBridges {
    fn stream_reply<'a>(
        &'a self,
        _principal: &'a Principal,
        _space_id: SpaceId,
        conversation_id: ConversationId,
        _provider_id: Option<ProviderId>,
        model_override: Option<&'a str>,
        history: Vec<ChatHistoryMessage>,
        cancel: CancellationToken,
        delta_tx: mpsc::Sender<String>,
    ) -> BoxFuture<'a, Result<StreamUsage, AppError>> {
        let chunks = self.chunks.clone();
        let delay = self.chunk_delay;
        let model = model_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| self.model.clone());
        let context_window = self.context_window;
        let prompt_tokens = self.prompt_tokens;
        let completion_tokens = self.completion_tokens;
        let latency_ms = self.latency_ms;
        let fail_with = self.fail_with.clone();
        let state = Arc::clone(&self.state);

        Box::pin(async move {
            {
                let mut guard = state.locked();
                guard.conversation_ids.push(conversation_id);
                guard.histories.push(history);
            }

            if let Some(err_msg) = fail_with {
                return Err(AppError::Internal(err_msg));
            }

            for chunk in chunks {
                if !delay.is_zero() {
                    tokio::select! {
                        biased;
                        () = cancel.cancelled() => {
                            return Ok(StreamUsage {
                                prompt_tokens,
                                completion_tokens: 0,
                                latency_ms,
                                model,
                                context_window,
                            });
                        }
                        () = tokio::time::sleep(delay) => {}
                    }
                } else if cancel.is_cancelled() {
                    return Ok(StreamUsage {
                        prompt_tokens,
                        completion_tokens: 0,
                        latency_ms,
                        model,
                        context_window,
                    });
                }

                if delta_tx.send(chunk).await.is_err() {
                    break;
                }
            }

            Ok(StreamUsage {
                prompt_tokens,
                completion_tokens,
                latency_ms,
                model,
                context_window,
            })
        })
    }

    fn stream_turn_with_tools<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        conversation_id: ConversationId,
        provider_id: Option<ProviderId>,
        model_override: Option<&'a str>,
        messages: Vec<LlmTurnMessage>,
        tools: Vec<ToolDescriptor>,
        cancel: CancellationToken,
        delta_tx: mpsc::Sender<String>,
    ) -> BoxFuture<'a, Result<LlmTurnOutput, AppError>> {
        let scripted = {
            let mut guard = self.state.locked();
            guard.conversation_ids.push(conversation_id);
            guard.turn_calls.push((messages.clone(), tools.clone()));
            guard.scripted_turns.pop_front()
        };

        if let Some(turn) = scripted {
            let delay = self.chunk_delay;
            let fail_with = self.fail_with.clone();
            return Box::pin(async move {
                if let Some(err_msg) = fail_with {
                    return Err(AppError::Internal(err_msg));
                }
                if !turn.content.is_empty() {
                    if !delay.is_zero() {
                        tokio::select! {
                            biased;
                            () = cancel.cancelled() => {
                                return Ok(LlmTurnOutput {
                                    content: String::new(),
                                    thinking: String::new(),
                                    tool_calls: Vec::new(),
                                    usage: turn.usage,
                                    finish_reason: "cancelled".to_string(),
                                });
                            }
                            () = tokio::time::sleep(delay) => {}
                        }
                    } else if cancel.is_cancelled() {
                        return Ok(LlmTurnOutput {
                            content: String::new(),
                            thinking: String::new(),
                            tool_calls: Vec::new(),
                            usage: turn.usage,
                            finish_reason: "cancelled".to_string(),
                        });
                    }
                    let _ = delta_tx.send(turn.content.clone()).await;
                }
                Ok(turn)
            });
        }

        let history: Vec<ChatHistoryMessage> = messages
            .into_iter()
            .map(|msg| ChatHistoryMessage {
                role: msg.role,
                content: msg.content,
            })
            .collect();

        Box::pin(async move {
            let (inner_tx, mut inner_rx) = mpsc::channel::<String>(64);
            let fwd_tx = delta_tx;
            let collector = tokio::spawn(async move {
                let mut content = String::new();
                while let Some(chunk) = inner_rx.recv().await {
                    content.push_str(&chunk);
                    if fwd_tx.send(chunk).await.is_err() {
                        break;
                    }
                }
                content
            });

            let usage = self
                .stream_reply(
                    principal,
                    space_id,
                    conversation_id,
                    provider_id,
                    model_override,
                    history,
                    cancel,
                    inner_tx,
                )
                .await?;
            let content = collector.await.unwrap_or_default();

            Ok(LlmTurnOutput {
                content,
                thinking: String::new(),
                tool_calls: Vec::new(),
                usage,
                finish_reason: "stop".to_string(),
            })
        })
    }

    fn stream_turn_with_tools_and_reasoning<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        conversation_id: ConversationId,
        provider_id: Option<ProviderId>,
        model_override: Option<&'a str>,
        reasoning_effort: Option<&'a str>,
        messages: Vec<LlmTurnMessage>,
        tools: Vec<ToolDescriptor>,
        cancel: CancellationToken,
        chunk_tx: mpsc::Sender<LlmStreamChunk>,
    ) -> BoxFuture<'a, Result<LlmTurnOutput, AppError>> {
        let scripted = {
            let mut guard = self.state.locked();
            guard.conversation_ids.push(conversation_id);
            guard
                .reasoning_efforts
                .push(reasoning_effort.map(str::to_string));
            guard.turn_calls.push((messages.clone(), tools.clone()));
            guard.scripted_turns.pop_front()
        };

        if let Some(turn) = scripted {
            let delay = self.chunk_delay;
            let fail_with = self.fail_with.clone();
            return Box::pin(async move {
                if let Some(err_msg) = fail_with {
                    return Err(AppError::Internal(err_msg));
                }
                if !turn.thinking.is_empty() {
                    if !delay.is_zero() {
                        tokio::select! {
                            biased;
                            () = cancel.cancelled() => {
                                return Ok(LlmTurnOutput {
                                    content: String::new(),
                                    thinking: String::new(),
                                    tool_calls: Vec::new(),
                                    usage: turn.usage,
                                    finish_reason: "cancelled".to_string(),
                                });
                            }
                            () = tokio::time::sleep(delay) => {}
                        }
                    } else if cancel.is_cancelled() {
                        return Ok(LlmTurnOutput {
                            content: String::new(),
                            thinking: String::new(),
                            tool_calls: Vec::new(),
                            usage: turn.usage,
                            finish_reason: "cancelled".to_string(),
                        });
                    }
                    let _ = chunk_tx
                        .send(LlmStreamChunk::Thinking(turn.thinking.clone()))
                        .await;
                }
                if !turn.content.is_empty() {
                    let _ = chunk_tx
                        .send(LlmStreamChunk::Text(turn.content.clone()))
                        .await;
                }
                Ok(turn)
            });
        }

        let history: Vec<ChatHistoryMessage> = messages
            .into_iter()
            .map(|msg| ChatHistoryMessage {
                role: msg.role,
                content: msg.content,
            })
            .collect();

        Box::pin(async move {
            let (inner_tx, mut inner_rx) = mpsc::channel::<String>(64);
            let fwd_tx = chunk_tx;
            let collector = tokio::spawn(async move {
                let mut content = String::new();
                while let Some(chunk) = inner_rx.recv().await {
                    content.push_str(&chunk);
                    if fwd_tx.send(LlmStreamChunk::Text(chunk)).await.is_err() {
                        break;
                    }
                }
                content
            });

            let usage = self
                .stream_reply(
                    principal,
                    space_id,
                    conversation_id,
                    provider_id,
                    model_override,
                    history,
                    cancel,
                    inner_tx,
                )
                .await?;
            let content = collector.await.unwrap_or_default();

            Ok(LlmTurnOutput {
                content,
                thinking: String::new(),
                tool_calls: Vec::new(),
                usage,
                finish_reason: "stop".to_string(),
            })
        })
    }

    fn resolve_space_skills_prompt<'a>(
        &'a self,
        _principal: &'a Principal,
        _space_id: SpaceId,
        _context_hint: Option<&'a str>,
    ) -> BoxFuture<'a, Result<Option<String>, AppError>> {
        let prompt = self.skills_prompt.clone();
        Box::pin(async move { Ok(prompt) })
    }

    fn resolve_context_window<'a>(
        &'a self,
        _principal: &'a Principal,
        _space_id: SpaceId,
        _provider_id: Option<ProviderId>,
        _model_override: Option<&'a str>,
    ) -> BoxFuture<'a, Result<Option<u32>, AppError>> {
        let ctx_win = self.context_window;
        Box::pin(async move { Ok(ctx_win) })
    }

    fn notify_compaction<'a>(&'a self, conversation_id: ConversationId) -> BoxFuture<'a, ()> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            state
                .locked()
                .compaction_notifications
                .push(conversation_id);
        })
    }
}

impl ChatApprovalBridge for MockChatBridges {
    fn request_approval<'a>(
        &'a self,
        principal: &'a Principal,
        req: CreateApprovalRequest,
    ) -> BoxFuture<'a, Result<ApprovalSummary, AppError>> {
        let state = Arc::clone(&self.state);
        let org_id = principal.org_id;
        let requested_by = principal.user_id;

        Box::pin(async move {
            let summary = ApprovalSummary {
                id: ApprovalId::new(),
                org_id,
                space_id: req.space_id,
                conversation_id: req.conversation_id,
                requested_by: Some(requested_by),
                action_kind: req.action_kind.clone(),
                title: req.title.clone(),
                summary: req.summary.clone(),
                payload_json: req
                    .payload_json
                    .clone()
                    .unwrap_or_else(|| serde_json::json!({})),
                risk_level: req.risk_level.unwrap_or(ApprovalRiskLevel::High),
                status: ApprovalStatus::Pending,
                decided_by: None,
                decision_note: None,
                decided_at: None,
                expires_at: req.expires_at,
                created_at: Utc::now(),
            };

            {
                let mut guard = state.locked();
                guard.approval_requests.push(req);
                guard.created_approvals.push(summary.clone());
            }

            Ok(summary)
        })
    }
}

impl ChatEventBridge for MockChatBridges {
    fn emit(&self, event: SystemEvent) {
        self.state.locked().events.push(event);
    }
}
