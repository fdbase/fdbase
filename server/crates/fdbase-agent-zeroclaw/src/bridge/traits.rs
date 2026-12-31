//! Four-slot async bridge traits and built-in default/helper implementations.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use serde_json::Value;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::error::{AgentError, AgentResult};
use super::types::{
    AgentBoxFuture, AgentEvent, AgentMessage, AgentToolCall, AgentToolResult, AgentToolSpec,
    ApprovalDecision, ApprovalRequest, MemoryOpening, MemoryWarmPatch, ModelStreamChunk,
    ModelTurnRequest, ModelTurnResponse,
};

/// Slot 1: Streaming LLM model provider bridge.
///
/// Implemented by `fdbase-server` (wrapping `CoreServices::gateway` / `ChatLlmBridge`)
/// and `apps/NSH/edge` (`edge-core` BYOK / server-proxy provider).
pub trait AgentModelProvider: Send + Sync {
    /// Streams one model inference step, forwarding text/thinking deltas to `chunk_tx`
    /// and honoring `cancel`.
    fn stream_turn<'a>(
        &'a self,
        request: ModelTurnRequest,
        chunk_tx: mpsc::Sender<ModelStreamChunk>,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<ModelTurnResponse>>;

    /// Performs a tools-free summarization step for context compaction.
    ///
    /// Default implementation delegates to [`Self::stream_turn`] with empty tools.
    fn summarize<'a>(
        &'a self,
        system_prompt: String,
        transcript: String,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<String>> {
        Box::pin(async move {
            let (tx, mut rx) = mpsc::channel(32);
            let drain = tokio::spawn(async move {
                let mut acc = String::new();
                while let Some(chunk) = rx.recv().await {
                    if let ModelStreamChunk::TextDelta(t) = chunk {
                        acc.push_str(&t);
                    }
                }
                acc
            });

            let request = ModelTurnRequest {
                messages: vec![
                    AgentMessage::system(system_prompt),
                    AgentMessage::user(transcript),
                ],
                tools: Vec::new(),
                thinking_level: None,
                max_tokens: Some(1024),
                temperature: Some(0.1),
                session_id: None,
            };
            let resp = self.stream_turn(request, tx, cancel).await?;
            let streamed = drain.await.unwrap_or_default();
            if !resp.text.trim().is_empty() {
                Ok(resp.text)
            } else {
                Ok(streamed)
            }
        })
    }
}

/// A single executable tool registered inside [`StaticToolRegistry`].
pub trait AgentTool: Send + Sync {
    fn spec(&self) -> AgentToolSpec;

    fn execute<'a>(
        &'a self,
        call_id: String,
        arguments: Value,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<AgentToolResult>>;
}

/// Slot 2: Scoped tool discovery, RBAC filtering, and execution registry.
pub trait AgentToolRegistry: Send + Sync {
    /// Lists all tool descriptors available in the current execution scope.
    fn list_tools(&self) -> Vec<AgentToolSpec>;

    /// Filters tool descriptors by optional plugin allowlist (Bot × Plugin RBAC)
    /// and/or explicit tool-name allowlist.
    fn filter_tools(
        &self,
        allowed_plugins: Option<&[String]>,
        allowed_tool_names: Option<&[String]>,
    ) -> Vec<AgentToolSpec> {
        let plugin_set: Option<HashSet<String>> = allowed_plugins.map(|items| {
            items
                .iter()
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect()
        });
        let name_set: Option<HashSet<&str>> =
            allowed_tool_names.map(|items| items.iter().map(String::as_str).collect());

        self.list_tools()
            .into_iter()
            .filter(|spec| {
                let plugin_ok = match &plugin_set {
                    None => true,
                    Some(allowed) => {
                        if allowed.contains("*") {
                            true
                        } else {
                            spec.plugin_id.as_deref().is_some_and(|pid| {
                                allowed.contains(&pid.trim().to_ascii_lowercase())
                            })
                        }
                    }
                };
                let name_ok = match &name_set {
                    None => true,
                    Some(allowed) => allowed.contains(spec.name.as_str()),
                };
                plugin_ok && name_ok
            })
            .collect()
    }

    /// Executes a single authorized tool call.
    fn execute<'a>(
        &'a self,
        call: AgentToolCall,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<AgentToolResult>>;
}

/// Ready-to-use in-memory [`AgentToolRegistry`] backed by a map of [`AgentTool`]s.
#[derive(Default)]
pub struct StaticToolRegistry {
    tools: HashMap<String, Arc<dyn AgentTool>>,
    order: Vec<String>,
}

impl StaticToolRegistry {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a tool (preserving deterministic registration order).
    pub fn register<T: AgentTool + 'static>(&mut self, tool: T) -> &mut Self {
        self.register_arc(Arc::new(tool))
    }

    /// Registers a shared tool instance.
    pub fn register_arc(&mut self, tool: Arc<dyn AgentTool>) -> &mut Self {
        let name = tool.spec().name;
        if !self.tools.contains_key(&name) {
            self.order.push(name.clone());
        }
        self.tools.insert(name, tool);
        self
    }

    /// Removes a tool by name (useful for enforcing security boundaries).
    pub fn remove(&mut self, name: &str) -> bool {
        if self.tools.remove(name).is_some() {
            self.order.retain(|n| n != name);
            true
        } else {
            false
        }
    }
}

impl AgentToolRegistry for StaticToolRegistry {
    fn list_tools(&self) -> Vec<AgentToolSpec> {
        self.order
            .iter()
            .filter_map(|name| self.tools.get(name).map(|t| t.spec()))
            .collect()
    }

    fn execute<'a>(
        &'a self,
        call: AgentToolCall,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<AgentToolResult>> {
        let tool = self.tools.get(&call.name).cloned();
        Box::pin(async move {
            let Some(tool) = tool else {
                return Err(AgentError::Tool {
                    tool_name: call.name,
                    message: "tool not found in registry".to_string(),
                });
            };
            tool.execute(call.id, call.arguments, cancel).await
        })
    }
}

/// Slot 3: ADR-0006 cache-freeze-aware memory provider.
///
/// - [`Self::opening_memory`] is consulted ONLY when assembling a new session
///   without an existing frozen `<system>` prefix.
/// - [`Self::warm_patch`] is consulted per turn and ALWAYS injected outside `<system>`
///   so the frozen Prompt Cache prefix is never invalidated.
pub trait AgentMemoryProvider: Send + Sync {
    fn opening_memory<'a>(
        &'a self,
        session_id: &'a str,
    ) -> AgentBoxFuture<'a, AgentResult<Option<MemoryOpening>>>;

    fn warm_patch<'a>(
        &'a self,
        session_id: &'a str,
        after_revision: u64,
    ) -> AgentBoxFuture<'a, AgentResult<Option<MemoryWarmPatch>>>;
}

/// Default no-op memory provider when callers manage memory directly in prompts.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopMemoryProvider;

impl AgentMemoryProvider for NoopMemoryProvider {
    fn opening_memory<'a>(
        &'a self,
        _session_id: &'a str,
    ) -> AgentBoxFuture<'a, AgentResult<Option<MemoryOpening>>> {
        Box::pin(async { Ok(None) })
    }

    fn warm_patch<'a>(
        &'a self,
        _session_id: &'a str,
        _after_revision: u64,
    ) -> AgentBoxFuture<'a, AgentResult<Option<MemoryWarmPatch>>> {
        Box::pin(async { Ok(None) })
    }
}

/// Slot 4a: Human-in-the-loop (HITL) approval handler for write-risk tools.
pub trait AgentApprovalHandler: Send + Sync {
    fn request_approval<'a>(
        &'a self,
        request: ApprovalRequest,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<ApprovalDecision>>;
}

/// Fail-closed default approval handler that denies all write tools unless an
/// explicit handler is wired by the caller.
#[derive(Debug, Default, Clone, Copy)]
pub struct DenyAllWriteApprovalHandler;

impl AgentApprovalHandler for DenyAllWriteApprovalHandler {
    fn request_approval<'a>(
        &'a self,
        request: ApprovalRequest,
        _cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<ApprovalDecision>> {
        Box::pin(async move {
            Ok(ApprovalDecision::Deny {
                reason: format!(
                    "write tool '{}' requires human approval, but no approval handler is configured",
                    request.tool_name
                ),
            })
        })
    }
}

/// Built-in approval handler that immediately suspends the turn for async HITL review.
#[derive(Debug, Default, Clone, Copy)]
pub struct SuspendOnWriteApprovalHandler;

impl AgentApprovalHandler for SuspendOnWriteApprovalHandler {
    fn request_approval<'a>(
        &'a self,
        _request: ApprovalRequest,
        _cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<ApprovalDecision>> {
        Box::pin(async {
            Ok(ApprovalDecision::Suspend {
                approval_id: None,
                metadata: None,
            })
        })
    }
}

/// Built-in approval handler that allows all tool calls (intended for pre-approved
/// single-tool resumptions or unit tests).
#[derive(Debug, Default, Clone, Copy)]
pub struct AllowAllApprovalHandler;

impl AgentApprovalHandler for AllowAllApprovalHandler {
    fn request_approval<'a>(
        &'a self,
        _request: ApprovalRequest,
        _cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<ApprovalDecision>> {
        Box::pin(async { Ok(ApprovalDecision::Allow) })
    }
}

/// Slot 4b: Unified streaming event sink (maps to `ChatStreamEvent` or `LocalHarnessEvent`).
pub trait AgentEventSink: Send + Sync {
    fn emit<'a>(&'a self, event: AgentEvent) -> AgentBoxFuture<'a, ()>;
}

/// Forwards [`AgentEvent`]s onto a Tokio `mpsc::Sender`.
#[derive(Debug, Clone)]
pub struct ChannelEventSink {
    tx: mpsc::Sender<AgentEvent>,
}

impl ChannelEventSink {
    #[must_use]
    pub const fn new(tx: mpsc::Sender<AgentEvent>) -> Self {
        Self { tx }
    }
}

impl AgentEventSink for ChannelEventSink {
    fn emit<'a>(&'a self, event: AgentEvent) -> AgentBoxFuture<'a, ()> {
        let tx = self.tx.clone();
        Box::pin(async move {
            let _ = tx.send(event).await;
        })
    }
}

/// Drops all emitted events (useful for headless / batch / test invocations).
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopEventSink;

impl AgentEventSink for NoopEventSink {
    fn emit<'a>(&'a self, _event: AgentEvent) -> AgentBoxFuture<'a, ()> {
        Box::pin(async {})
    }
}
