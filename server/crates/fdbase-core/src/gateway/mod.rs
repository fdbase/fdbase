//! Multi-provider LLM gateway with encrypted API keys, SSRF validation, SSE streaming,
//! tool-calling schema serialization, incremental tool-call assembly, structured
//! `CancellationToken` abort handling, pre-first-frame transient retry, streaming probes,
//! deterministic local mock fallback, and usage ledger.

pub mod catalog;
mod client;
mod domain;
pub mod fallback;
mod probe;
mod repo;
pub mod retry;
mod service;
mod sse;
pub mod url;

pub use catalog::{
    build_model_catalog, build_model_catalog_with_options, context_window_for_model,
    infer_model_metadata,
};
pub use client::stream_mock_chunks;
pub use domain::{
    CacheTokenUsage, ChatCompletionRequest, ChatMessage, CompletionUsage, GatewayChatMessage,
    ReasoningEffort, StreamChunk, StreamDelta, StreamTurnOutput, ToolCallRequest,
};
pub use fallback::{
    CooldownReason, FallbackChainEntry, ModelFallbackNotice, OrgCooldownStore,
    ProviderCooldownState,
};
pub use service::GatewayService;
pub use url::{
    EndpointAction, is_blocked_header, merge_patch_extra_body, resolve_endpoint_url,
    sanitize_extra_headers, strip_url_query, validate_provider_url,
    validate_provider_url_with_local_loopback,
};
