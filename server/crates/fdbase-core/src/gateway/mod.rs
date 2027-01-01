//! Multi-provider LLM gateway with encrypted API keys, SSRF validation, SSE streaming,
//! tool-calling schema serialization, incremental tool-call assembly, structured
//! `CancellationToken` abort handling, deterministic local mock fallback, and usage ledger.

pub mod catalog;
mod client;
mod domain;
pub mod fallback;
mod repo;
mod service;

pub use catalog::{build_model_catalog, context_window_for_model, infer_model_metadata};
pub use client::stream_mock_chunks;
pub use domain::{
    CacheTokenUsage, ChatCompletionRequest, ChatMessage, CompletionUsage, GatewayChatMessage,
    ReasoningEffort, StreamChunk, StreamDelta, StreamTurnOutput, ToolCallRequest,
    validate_provider_url,
};
pub use fallback::{
    CooldownReason, FallbackChainEntry, ModelFallbackNotice, OrgCooldownStore,
    ProviderCooldownState,
};
pub use service::GatewayService;
