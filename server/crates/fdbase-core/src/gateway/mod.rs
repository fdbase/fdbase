//! Multi-provider LLM gateway with encrypted API keys, SSRF validation, SSE streaming,
//! tool-calling schema serialization, incremental tool-call assembly, structured
//! `CancellationToken` abort handling, deterministic local mock fallback, and usage ledger.

mod client;
mod domain;
mod repo;
mod service;

pub use client::stream_mock_chunks;
pub use domain::{
    ChatCompletionRequest, ChatMessage, CompletionUsage, GatewayChatMessage, StreamChunk,
    StreamTurnOutput, ToolCallRequest, validate_provider_url,
};
pub use service::GatewayService;
