//! Multi-provider LLM gateway with encrypted API keys, SSRF validation, SSE streaming,
//! pre-stream transient retry engine, sparse model overrides, tool-calling schema serialization,
//! incremental tool-call assembly, structured `CancellationToken` abort handling, deterministic
//! local mock fallback, and usage ledger.

pub mod catalog;
mod client;
mod domain;
pub mod fallback;
mod probe;
pub mod protocol;
mod repo;
mod request_builders;
pub mod retry;
mod service;
mod sse;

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
pub use protocol::{
    EndpointAction, is_forbidden_custom_header, merge_extra_body, parse_upstream_models_payload,
    resolve_endpoint_url, strip_url_query_and_credentials, validate_custom_headers,
    validate_extra_body,
};
pub use retry::{
    ClassifiedUpstreamError, RetryPolicy, classify_http_error, detect_sse_error_frame,
    parse_retry_after_delay, remediation_for_error_code,
};
pub use service::GatewayService;
