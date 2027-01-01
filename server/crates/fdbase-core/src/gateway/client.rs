//! Outbound HTTP streaming client execution with pre-stream retry engine, dual-mode
//! connectivity probing (`ttft_ms` + structured diagnostics), upstream model fetching,
//! and local mock responder.

use std::collections::BTreeMap;
use std::time::Duration;

use fdbase_platform::netsec;
use fdbase_proto::dto::ext::ToolDescriptor;
use fdbase_proto::dto::gateway::ProviderSummary;
use fdbase_proto::{AppError, ProviderKind};
use futures_util::StreamExt;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use chrono::Utc;

use super::domain::{
    CacheTokenUsage, ChatMessage, GatewayChatMessage, RawStreamOutcome, ReasoningEffort,
    StreamDelta, estimate_rich_prompt_tokens, estimate_tokens_from_chars, truncate_for_error,
};
use super::fallback::{
    CooldownReason, ModelFallbackNotice, OrgCooldownStore, ProviderCooldownState,
    classify_http_failure,
};
use super::probe::apply_provider_headers;
use super::protocol::{
    EndpointAction, build_anthropic_request_body, build_gemini_request_body,
    build_openai_request_body, build_openai_responses_request_body, resolve_endpoint_url,
};
use super::retry::{
    ClassifiedUpstreamError, RetryPolicy, classify_http_error, classify_reqwest_error,
    compute_backoff_delay, detect_sse_error_frame, extract_upstream_request_id, sleep_with_cancel,
};
use super::sse::{
    PendingToolCall, extract_cache_usage_from_sse, finalize_pending_tool_calls, process_sse_payload,
};

/// Candidate provider + resolved model + API key tried in order during pre-first-byte failover.
pub(super) struct FallbackCandidate {
    pub(super) provider: ProviderSummary,
    pub(super) model: String,
    pub(super) api_key: Option<String>,
}

/// Error returned when a fallback chain exhausts all candidates or encounters a fatal error,
/// carrying structured ledger diagnostics and any newly recorded provider cooldowns.
pub(super) struct FallbackChainError {
    pub(super) call_err: StreamFailure,
    pub(super) new_cooldowns: Vec<ProviderCooldownState>,
}

impl std::fmt::Debug for FallbackChainError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FallbackChainError")
            .field("call_err", &self.call_err)
            .field("new_cooldowns_len", &self.new_cooldowns.len())
            .finish()
    }
}

impl std::fmt::Display for FallbackChainError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.call_err)
    }
}

impl std::error::Error for FallbackChainError {}

/// Outcome of executing a provider fallback chain.
pub(super) struct FallbackStreamResult {
    pub(super) provider_id: fdbase_proto::ProviderId,
    pub(super) model: String,
    pub(super) context_window_override: Option<u32>,
    pub(super) outcome: RawStreamOutcome,
    pub(super) notice: Option<ModelFallbackNotice>,
    pub(super) new_cooldowns: Vec<ProviderCooldownState>,
}

const STREAM_CONNECT_TIMEOUT_SECS: u64 = 30;

/// Error returned from a remote streaming call with ledger metadata (`error_code`, `attempts`)
/// and optional pre-first-frame provider cooldown classification for fallback failover.
#[derive(Debug)]
pub(super) struct StreamFailure {
    pub(super) error: AppError,
    pub(super) error_code: String,
    pub(super) attempts: i32,
    pub(super) pre_first_frame_cooldown: Option<CooldownReason>,
}

impl StreamFailure {
    pub(super) fn from_app_error(error: AppError) -> Self {
        Self {
            error_code: error.error_code().to_string(),
            error,
            attempts: 1,
            pre_first_frame_cooldown: None,
        }
    }
}

impl std::fmt::Display for StreamFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.error)
    }
}

impl std::error::Error for StreamFailure {}

pub(super) fn build_gateway_http_client(allow_private: bool) -> Result<reqwest::Client, AppError> {
    reqwest::Client::builder()
        .dns_resolver(netsec::safe_dns_resolver(allow_private))
        .connect_timeout(Duration::from_secs(STREAM_CONNECT_TIMEOUT_SECS))
        .redirect(netsec::build_safe_redirect_policy(
            allow_private,
            netsec::DEFAULT_MAX_REDIRECTS,
        ))
        .build()
        .map_err(|err| {
            AppError::Internal(format!(
                "failed to build SSRF-safe gateway HTTP client: {err}"
            ))
        })
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)] // reason: internal HTTP streaming helper parameterized by client for SSRF isolation and unit testing
pub(super) async fn stream_remote_provider_with_events(
    http: &reqwest::Client,
    provider: &ProviderSummary,
    model: &str,
    api_key: Option<&str>,
    messages: &[GatewayChatMessage],
    tools: &[ToolDescriptor],
    reasoning_effort: Option<ReasoningEffort>,
    cancel: CancellationToken,
    event_tx: mpsc::Sender<StreamDelta>,
) -> Result<RawStreamOutcome, StreamFailure> {
    stream_remote_provider_with_policy(
        http,
        provider,
        model,
        api_key,
        messages,
        tools,
        reasoning_effort,
        RetryPolicy::default(),
        cancel,
        event_tx,
    )
    .await
}

/// Executes pre-first-byte failover across `candidates`, consulting `cooldowns` so concurrent
/// requests skip already-cooled primary providers without hitting the network. When only a single
/// candidate remains (or no fallback chain is configured), applies full pre-first-frame transient
/// retry via [`RetryPolicy::default`].
#[allow(clippy::too_many_arguments)] // reason: coordinates fallback candidate chain with org cooldowns, HTTP client selector, and cancellation
pub(super) async fn stream_remote_provider_with_fallback_chain<'a, F>(
    http_for_kind: F,
    candidates: &[FallbackCandidate],
    cooldowns: &OrgCooldownStore,
    messages: &[GatewayChatMessage],
    tools: &[ToolDescriptor],
    reasoning_effort: Option<ReasoningEffort>,
    cancel: CancellationToken,
    event_tx: mpsc::Sender<StreamDelta>,
) -> Result<FallbackStreamResult, FallbackChainError>
where
    F: Fn(ProviderKind) -> &'a reqwest::Client,
{
    let Some(primary) = candidates.first() else {
        return Err(FallbackChainError {
            call_err: StreamFailure::from_app_error(AppError::Internal(
                "fallback chain must contain at least one candidate".into(),
            )),
            new_cooldowns: Vec::new(),
        });
    };
    let now = Utc::now();
    let mut new_cooldowns: Vec<ProviderCooldownState> = Vec::new();
    let mut primary_failure: Option<(CooldownReason, chrono::DateTime<Utc>, bool)> = None;
    let mut last_err: Option<StreamFailure> = None;

    for (idx, candidate) in candidates.iter().enumerate() {
        let org_id = candidate.provider.org_id;
        let pid = candidate.provider.id;
        let has_remaining = idx + 1 < candidates.len();
        if has_remaining
            && let Some(active) = cooldowns.active_cooldown(org_id, pid, &candidate.model, now)
        {
            if idx == 0 {
                primary_failure = Some((active.reason, active.cooldown_until, true));
            }
            continue;
        }

        let policy = if has_remaining {
            RetryPolicy {
                max_retries: 0,
                ..RetryPolicy::default()
            }
        } else {
            RetryPolicy::default()
        };

        let attempt = stream_remote_provider_with_policy(
            http_for_kind(candidate.provider.kind),
            &candidate.provider,
            &candidate.model,
            candidate.api_key.as_deref(),
            messages,
            tools,
            reasoning_effort,
            policy,
            cancel.clone(),
            event_tx.clone(),
        )
        .await;

        match attempt {
            Ok(outcome) => {
                if idx == 0 {
                    cooldowns.mark_recovered(org_id, pid, &candidate.model, Utc::now());
                }
                let notice = if idx > 0 {
                    let (reason, cooldown_until, skipped) = primary_failure.unwrap_or((
                        CooldownReason::RateLimited,
                        Utc::now() + chrono::Duration::seconds(60),
                        false,
                    ));
                    Some(ModelFallbackNotice {
                        org_id,
                        from_provider_id: primary.provider.id,
                        from_provider_name: primary.provider.name.clone(),
                        from_model: primary.model.clone(),
                        to_provider_id: pid,
                        to_provider_name: candidate.provider.name.clone(),
                        to_model: candidate.model.clone(),
                        reason,
                        cooldown_until,
                        skipped_primary_from_cooldown: skipped,
                    })
                } else {
                    None
                };
                let context_window_override = candidate
                    .provider
                    .model_overrides
                    .get(&candidate.model)
                    .and_then(|o| o.context_window);
                return Ok(FallbackStreamResult {
                    provider_id: pid,
                    model: candidate.model.clone(),
                    context_window_override,
                    outcome,
                    notice,
                    new_cooldowns,
                });
            }
            Err(call_err) => {
                if let Some(reason) = call_err.pre_first_frame_cooldown {
                    let cd_model = if matches!(reason, CooldownReason::UsageLimit) {
                        candidate.model.as_str()
                    } else {
                        ""
                    };
                    let cd =
                        cooldowns.record_failure(org_id, pid, cd_model, reason, Utc::now(), None);
                    if idx == 0 {
                        primary_failure = Some((reason, cd.cooldown_until, false));
                    }
                    new_cooldowns.push(cd);
                    last_err = Some(call_err);
                    if !has_remaining {
                        break;
                    }
                } else {
                    return Err(FallbackChainError {
                        call_err,
                        new_cooldowns,
                    });
                }
            }
        }
    }

    Err(FallbackChainError {
        call_err: last_err.unwrap_or_else(|| {
            StreamFailure::from_app_error(AppError::Internal(
                "all fallback LLM providers failed before first byte".into(),
            ))
        }),
        new_cooldowns,
    })
}

#[allow(clippy::too_many_arguments)] // reason: retry-parameterized streaming entry point for deterministic integration tests
pub(super) async fn stream_remote_provider_with_policy(
    http: &reqwest::Client,
    provider: &ProviderSummary,
    model: &str,
    api_key: Option<&str>,
    messages: &[GatewayChatMessage],
    tools: &[ToolDescriptor],
    reasoning_effort: Option<ReasoningEffort>,
    policy: RetryPolicy,
    cancel: CancellationToken,
    event_tx: mpsc::Sender<StreamDelta>,
) -> Result<RawStreamOutcome, StreamFailure> {
    let url = resolve_endpoint_url(
        provider.kind,
        &provider.base_url,
        EndpointAction::Chat,
        Some(model),
    );
    let model_override = provider.model_overrides.get(model);
    let provider_extra_body = (!provider.extra_body.is_null()).then_some(&provider.extra_body);

    let body = match provider.kind {
        ProviderKind::OpenaiCompatible | ProviderKind::Ollama => build_openai_request_body(
            model,
            messages,
            tools,
            reasoning_effort,
            model_override,
            provider_extra_body,
        ),
        ProviderKind::OpenaiResponses => build_openai_responses_request_body(
            model,
            messages,
            tools,
            reasoning_effort,
            model_override,
            provider_extra_body,
        ),
        ProviderKind::Anthropic => build_anthropic_request_body(
            model,
            messages,
            tools,
            reasoning_effort,
            model_override,
            provider_extra_body,
        ),
        ProviderKind::Gemini => build_gemini_request_body(
            messages,
            tools,
            reasoning_effort,
            model_override,
            provider_extra_body,
        ),
    };

    let max_attempts = policy.max_retries.saturating_add(1);
    for attempt_idx in 0..max_attempts {
        let attempts_so_far = i32::try_from(attempt_idx + 1).unwrap_or(i32::MAX);
        if cancel.is_cancelled() {
            return Ok(cancelled_outcome(messages, attempts_so_far));
        }

        let req_builder = apply_provider_headers(
            http.post(&url).json(&body),
            provider.kind,
            api_key,
            &provider.extra_headers,
        );

        let response = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                return Ok(cancelled_outcome(messages, attempts_so_far));
            }
            res = req_builder.send() => match res {
                Ok(r) => r,
                Err(err) => {
                    let classified = classify_reqwest_error(&err);
                    if classified.retryable && attempt_idx < policy.max_retries {
                        let delay = compute_backoff_delay(policy, attempt_idx, classified.retry_after);
                        if !sleep_with_cancel(delay, &cancel).await {
                            return Ok(cancelled_outcome(messages, attempts_so_far));
                        }
                        continue;
                    }
                    let error_code = classified.error_code.clone();
                    return Err(StreamFailure {
                        error: classified.into_app_error(),
                        error_code,
                        attempts: attempts_so_far,
                        pre_first_frame_cooldown: Some(CooldownReason::NotStarting),
                    });
                }
            }
        };

        let status = response.status();
        let headers = response.headers().clone();
        let request_id = extract_upstream_request_id(&headers);

        if !status.is_success() {
            let err_body = response.text().await.unwrap_or_default();
            let classified = classify_http_error(status.as_u16(), &headers, &err_body);
            if classified.retryable && attempt_idx < policy.max_retries {
                let delay = compute_backoff_delay(policy, attempt_idx, classified.retry_after);
                if !sleep_with_cancel(delay, &cancel).await {
                    return Ok(cancelled_outcome(messages, attempts_so_far));
                }
                continue;
            }
            let error_code = classified.error_code.clone();
            return Err(StreamFailure {
                error: classified.into_app_error(),
                error_code,
                attempts: attempts_so_far,
                pre_first_frame_cooldown: classify_http_failure(status.as_u16(), &err_body),
            });
        }

        match consume_sse_response(
            response,
            provider.kind,
            request_id.as_deref(),
            messages,
            attempts_so_far,
            &cancel,
            &event_tx,
        )
        .await
        {
            Ok(outcome) => return Ok(outcome),
            Err(SseConsumeError::RetryablePreStream(classified))
                if attempt_idx < policy.max_retries =>
            {
                let delay = compute_backoff_delay(policy, attempt_idx, classified.retry_after);
                if !sleep_with_cancel(delay, &cancel).await {
                    return Ok(cancelled_outcome(messages, attempts_so_far));
                }
                continue;
            }
            Err(
                SseConsumeError::RetryablePreStream(classified)
                | SseConsumeError::PreStreamTerminal(classified),
            ) => {
                let error_code = classified.error_code.clone();
                let cooldown = cooldown_reason_for_error_code(&error_code);
                return Err(StreamFailure {
                    error: classified.into_app_error(),
                    error_code,
                    attempts: attempts_so_far,
                    pre_first_frame_cooldown: cooldown,
                });
            }
            Err(SseConsumeError::PostStreamTerminal(classified)) => {
                let error_code = classified.error_code.clone();
                return Err(StreamFailure {
                    error: classified.into_app_error(),
                    error_code,
                    attempts: attempts_so_far,
                    pre_first_frame_cooldown: None,
                });
            }
        }
    }

    Err(StreamFailure {
        error: AppError::Internal("upstream LLM request exhausted retries".into()),
        error_code: "retries_exhausted".to_string(),
        attempts: i32::try_from(max_attempts).unwrap_or(1),
        pre_first_frame_cooldown: Some(CooldownReason::Overloaded),
    })
}

fn cooldown_reason_for_error_code(error_code: &str) -> Option<CooldownReason> {
    match error_code {
        "rate_limited" => Some(CooldownReason::RateLimited),
        "upstream_overloaded" | "upstream_unavailable" => Some(CooldownReason::Overloaded),
        "quota_exhausted" | "insufficient_quota" => Some(CooldownReason::OutOfCredits),
        "auth_failed" => Some(CooldownReason::SignedOut),
        "connection_error" | "timeout" | "stream_disconnect" => Some(CooldownReason::NotStarting),
        _ => None,
    }
}

enum SseConsumeError {
    RetryablePreStream(ClassifiedUpstreamError),
    PreStreamTerminal(ClassifiedUpstreamError),
    PostStreamTerminal(ClassifiedUpstreamError),
}

async fn consume_sse_response(
    response: reqwest::Response,
    kind: ProviderKind,
    upstream_request_id: Option<&str>,
    messages: &[GatewayChatMessage],
    attempts: i32,
    cancel: &CancellationToken,
    event_tx: &mpsc::Sender<StreamDelta>,
) -> Result<RawStreamOutcome, SseConsumeError> {
    let mut stream = response.bytes_stream();
    let mut buffer = String::new();
    let mut content = String::new();
    let mut thinking = String::new();
    let mut pending_tools: BTreeMap<usize, PendingToolCall> = BTreeMap::new();
    let mut thought_signatures: BTreeMap<String, String> = BTreeMap::new();
    let mut finish_reason: Option<String> = None;
    let mut reported_prompt_tokens: Option<i32> = None;
    let mut reported_completion_tokens: Option<i32> = None;
    let mut cache_usage = CacheTokenUsage::default();
    let mut completion_chars: usize = 0;
    let mut cancelled = false;
    // Guardrail: once ANY delta or tool call is emitted/started, never retry the turn.
    let mut emitted_any_output = false;

    loop {
        let next_item = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                cancelled = true;
                break;
            }
            item = stream.next() => item,
        };

        let Some(chunk_res) = next_item else {
            break;
        };
        let bytes = match chunk_res {
            Ok(b) => b,
            Err(err) => {
                let classified = classify_reqwest_error(&err);
                return if !emitted_any_output && classified.retryable {
                    Err(SseConsumeError::RetryablePreStream(classified))
                } else if !emitted_any_output {
                    Err(SseConsumeError::PreStreamTerminal(classified))
                } else {
                    Err(SseConsumeError::PostStreamTerminal(
                        ClassifiedUpstreamError {
                            retryable: false,
                            ..classified
                        },
                    ))
                };
            }
        };
        buffer.push_str(&String::from_utf8_lossy(&bytes));

        while let Some(newline_pos) = buffer.find('\n') {
            let line = buffer[..newline_pos].trim().to_string();
            buffer.drain(..=newline_pos);

            let Some(data) = line.strip_prefix("data:") else {
                continue;
            };
            let payload = data.trim();
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }

            if let Some(sse_err) = detect_sse_error_frame(payload, upstream_request_id) {
                return if !emitted_any_output && sse_err.retryable {
                    Err(SseConsumeError::RetryablePreStream(sse_err))
                } else if !emitted_any_output {
                    Err(SseConsumeError::PreStreamTerminal(sse_err))
                } else {
                    Err(SseConsumeError::PostStreamTerminal(
                        ClassifiedUpstreamError {
                            retryable: false,
                            ..sse_err
                        },
                    ))
                };
            }

            extract_cache_usage_from_sse(kind, payload, &mut cache_usage);
            let parsed = process_sse_payload(
                kind,
                payload,
                &mut pending_tools,
                &mut thought_signatures,
                &mut finish_reason,
                &mut reported_prompt_tokens,
                &mut reported_completion_tokens,
            );

            if parsed.touched_tool_call {
                emitted_any_output = true;
            }

            if let Some(thinking_delta) = parsed.thinking
                && !thinking_delta.is_empty()
            {
                emitted_any_output = true;
                completion_chars += thinking_delta.chars().count();
                thinking.push_str(&thinking_delta);
                let send_ok = tokio::select! {
                    biased;
                    () = cancel.cancelled() => {
                        cancelled = true;
                        false
                    }
                    res = event_tx.send(StreamDelta::Thinking(thinking_delta)) => res.is_ok(),
                };
                if !send_ok {
                    cancelled = true;
                    break;
                }
            }

            if let Some(text_delta) = parsed.text
                && !text_delta.is_empty()
            {
                emitted_any_output = true;
                completion_chars += text_delta.chars().count();
                content.push_str(&text_delta);
                let send_ok = tokio::select! {
                    biased;
                    () = cancel.cancelled() => {
                        cancelled = true;
                        false
                    }
                    res = event_tx.send(StreamDelta::Text(text_delta)) => res.is_ok(),
                };
                if !send_ok {
                    cancelled = true;
                    break;
                }
            }
        }

        if cancelled {
            break;
        }
    }

    // Handle trailing JSON error envelope if the upstream returned HTTP 200 non-SSE JSON error.
    let trailing = buffer.trim();
    if !cancelled
        && !trailing.is_empty()
        && let Some(sse_err) = detect_sse_error_frame(trailing, upstream_request_id)
    {
        return if !emitted_any_output && sse_err.retryable {
            Err(SseConsumeError::RetryablePreStream(sse_err))
        } else if !emitted_any_output {
            Err(SseConsumeError::PreStreamTerminal(sse_err))
        } else {
            Err(SseConsumeError::PostStreamTerminal(
                ClassifiedUpstreamError {
                    retryable: false,
                    ..sse_err
                },
            ))
        };
    }

    let tool_calls = finalize_pending_tool_calls(pending_tools);
    for tc in &tool_calls {
        completion_chars += tc.name.chars().count();
        if let Ok(serialized) = serde_json::to_string(&tc.arguments) {
            completion_chars += serialized.chars().count();
        }
    }

    let resolved_finish_reason = if cancelled {
        "cancelled".to_string()
    } else if let Some(fr) = finish_reason {
        fr
    } else if !tool_calls.is_empty() {
        match kind {
            ProviderKind::Anthropic => "tool_use".to_string(),
            ProviderKind::OpenaiCompatible
            | ProviderKind::OpenaiResponses
            | ProviderKind::Ollama
            | ProviderKind::Gemini => "tool_calls".to_string(),
        }
    } else {
        "stop".to_string()
    };

    let prompt_tokens =
        reported_prompt_tokens.unwrap_or_else(|| estimate_rich_prompt_tokens(messages));
    let completion_tokens =
        reported_completion_tokens.unwrap_or_else(|| estimate_tokens_from_chars(completion_chars));

    Ok(RawStreamOutcome {
        content,
        thinking,
        tool_calls,
        thought_signatures,
        prompt_tokens,
        completion_tokens,
        cache_usage,
        cancelled,
        finish_reason: resolved_finish_reason,
        attempts,
    })
}

fn cancelled_outcome(messages: &[GatewayChatMessage], attempts: i32) -> RawStreamOutcome {
    RawStreamOutcome {
        content: String::new(),
        thinking: String::new(),
        tool_calls: Vec::new(),
        thought_signatures: BTreeMap::new(),
        prompt_tokens: estimate_rich_prompt_tokens(messages),
        completion_tokens: 0,
        cache_usage: CacheTokenUsage::default(),
        cancelled: true,
        finish_reason: "cancelled".to_string(),
        attempts,
    }
}

/// Deterministic built-in local mock responder respecting `CancellationToken` on every chunk.
pub async fn stream_mock_chunks(
    messages: &[ChatMessage],
    cancel: CancellationToken,
    on_delta: mpsc::Sender<String>,
) -> Result<(i32, i32, bool), AppError> {
    let rich_messages: Vec<GatewayChatMessage> =
        messages.iter().map(GatewayChatMessage::from).collect();
    let (event_tx, mut event_rx) = mpsc::channel::<StreamDelta>(64);
    let forwarder = tokio::spawn(async move {
        while let Some(ev) = event_rx.recv().await {
            if let StreamDelta::Text(text) = ev
                && on_delta.send(text).await.is_err()
            {
                break;
            }
        }
    });
    let outcome = stream_mock_turn_with_events(&rich_messages, cancel, event_tx).await?;
    let _ = forwarder.await;
    Ok((
        outcome.prompt_tokens,
        outcome.completion_tokens,
        outcome.cancelled,
    ))
}

pub(super) async fn stream_mock_turn_with_events(
    messages: &[GatewayChatMessage],
    cancel: CancellationToken,
    on_event: mpsc::Sender<StreamDelta>,
) -> Result<RawStreamOutcome, AppError> {
    let last_user_msg = messages
        .iter()
        .rev()
        .find(|m| m.role == "user")
        .map(|m| m.content.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("your request");

    let chunks = [
        "FDBase local responder: ".to_string(),
        format!("received \"{}\". ", truncate_for_error(last_user_msg, 120)),
        "Configure an LLM provider in Settings to route through OpenAI-compatible, OpenAI Responses, Anthropic, Gemini, or Ollama endpoints.".to_string(),
    ];

    let mut content = String::new();
    let mut completion_chars: usize = 0;
    let mut cancelled = false;

    for chunk in chunks {
        let should_continue = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                cancelled = true;
                false
            }
            () = tokio::time::sleep(Duration::from_millis(5)) => true,
        };
        if !should_continue {
            break;
        }

        completion_chars += chunk.chars().count();
        content.push_str(&chunk);
        let sent = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                cancelled = true;
                false
            }
            res = on_event.send(StreamDelta::Text(chunk)) => res.is_ok(),
        };
        if !sent {
            cancelled = true;
            break;
        }
    }

    let prompt_tokens = estimate_rich_prompt_tokens(messages);
    let completion_tokens = estimate_tokens_from_chars(completion_chars);
    Ok(RawStreamOutcome {
        content,
        thinking: String::new(),
        tool_calls: Vec::new(),
        thought_signatures: BTreeMap::new(),
        prompt_tokens,
        completion_tokens,
        cache_usage: CacheTokenUsage::default(),
        cancelled,
        finish_reason: if cancelled {
            "cancelled".to_string()
        } else {
            "stop".to_string()
        },
        attempts: 1,
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use chrono::Utc;
    use fdbase_proto::dto::ext::ToolRiskLevel;
    use fdbase_proto::{OrgId, ProviderId};
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;
    use crate::gateway::ToolCallRequest;
    use crate::gateway::probe::{fetch_upstream_models, probe_provider};
    use fdbase_proto::dto::gateway::ProviderProbeMode;

    fn make_test_provider(kind: ProviderKind, base_url: String) -> ProviderSummary {
        let now = Utc::now();
        ProviderSummary {
            id: ProviderId::new(),
            org_id: OrgId::new(),
            name: "Test SSE Provider".to_string(),
            kind,
            base_url,
            default_model: "test-model".to_string(),
            models: vec!["test-model".to_string()],
            has_api_key: true,
            is_default: true,
            enabled: true,
            extra_headers: BTreeMap::new(),
            extra_body: json!({}),
            model_overrides: BTreeMap::new(),
            sort_order: 0,
            created_at: now,
            updated_at: now,
        }
    }

    fn fast_retry_policy() -> RetryPolicy {
        RetryPolicy {
            max_retries: 2,
            base_delay: Duration::from_millis(10),
            max_delay: Duration::from_millis(50),
            max_jitter: Duration::from_millis(5),
        }
    }

    fn sample_tools() -> Vec<ToolDescriptor> {
        vec![
            ToolDescriptor {
                name: "search_docs".to_string(),
                module_id: "docs".to_string(),
                description: "Search workspace documents".to_string(),
                risk_level: ToolRiskLevel::ReadOnly,
                parameters_schema: json!({
                    "type": "object",
                    "properties": {
                        "query": { "type": "string" },
                        "limit": { "type": "integer" }
                    },
                    "required": ["query"]
                }),
            },
            ToolDescriptor {
                name: "get_weather".to_string(),
                module_id: "weather".to_string(),
                description: "Fetch weather for a city".to_string(),
                risk_level: ToolRiskLevel::ReadOnly,
                parameters_schema: json!({
                    "type": "object",
                    "properties": {
                        "city": { "type": "string" }
                    },
                    "required": ["city"]
                }),
            },
        ]
    }

    async fn spawn_fragmented_sse_server(
        chunks: Vec<String>,
    ) -> Result<
        (
            String,
            tokio::task::JoinHandle<Result<String, std::io::Error>>,
        ),
        std::io::Error,
    > {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let base_url = format!("http://{addr}/v1");

        let handle = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await?;
            let mut req_buf = [0u8; 8192];
            let n = socket.read(&mut req_buf).await?;
            let captured_req = String::from_utf8_lossy(&req_buf[..n]).to_string();

            socket
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-Request-Id: req_mock_01\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n",
                )
                .await?;
            socket.flush().await?;

            for chunk in chunks {
                socket.write_all(chunk.as_bytes()).await?;
                socket.flush().await?;
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            socket.shutdown().await?;
            Ok(captured_req)
        });

        Ok((base_url, handle))
    }

    #[tokio::test]
    async fn mock_stream_respects_cancellation_token_immediately()
    -> Result<(), Box<dyn std::error::Error>> {
        let messages = vec![ChatMessage {
            role: "user".to_string(),
            content: "Hello FDBase".to_string(),
        }];

        let cancel = CancellationToken::new();
        cancel.cancel();
        let (tx, mut rx) = mpsc::channel(8);
        let (_prompt, completion, was_cancelled) =
            stream_mock_chunks(&messages, cancel, tx).await?;
        assert!(was_cancelled);
        assert_eq!(completion, 0);
        assert!(rx.try_recv().is_err());
        Ok(())
    }

    #[tokio::test]
    async fn openai_sse_assembles_fragmented_parallel_tool_calls()
    -> Result<(), Box<dyn std::error::Error>> {
        let chunks = vec![
            "data: {\"choices\":[{\"delta\":{\"content\":\"Checking \"}}]}\n\n".to_string(),
            "data: {\"choices\":[{\"delta\":{\"content\":\"both sources...\"}}]}\n\n".to_string(),
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_0\",\"type\":\"function\",\"function\":{\"name\":\"search_docs\",\"arguments\":\"{\\\"qu\"}}]}}]}\n\n".to_string(),
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":1,\"id\":\"call_1\",\"type\":\"function\",\"function\":{\"name\":\"get_weather\",\"arguments\":\"{\\\"ci\"}}]}}]}\n\n".to_string(),
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":".to_string(),
            "{\"arguments\":\"ery\\\":\\\"rust\\\",\\\"limit\\\":5}\"}}]}}]}\n\n".to_string(),
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":1,\"function\":{\"arguments\":\"ty\\\":\\\"Tokyo\\\"}\"}}]}}]}\n\n".to_string(),
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":42,\"completion_tokens\":19}}\n\n".to_string(),
            "data: [DONE]\n\n".to_string(),
        ];

        let (base_url, server_handle) = spawn_fragmented_sse_server(chunks).await?;
        let provider = make_test_provider(ProviderKind::OpenaiCompatible, base_url);
        let messages = vec![GatewayChatMessage::text("user", "Find rust docs")];
        let tools = sample_tools();
        let (tx, mut rx) = mpsc::channel(16);

        let outcome = stream_remote_provider_with_policy(
            &reqwest::Client::new(),
            &provider,
            "gpt-4o-mini",
            Some("sk-test"),
            &messages,
            &tools,
            None,
            fast_retry_policy(),
            CancellationToken::new(),
            tx,
        )
        .await
        .map_err(|f| f.error)?;

        let _ = server_handle.await??;

        let mut streamed_text = String::new();
        while let Some(delta) = rx.recv().await {
            if let StreamDelta::Text(text) = delta {
                streamed_text.push_str(&text);
            }
        }

        assert_eq!(streamed_text, "Checking both sources...");
        assert_eq!(outcome.finish_reason, "tool_calls");
        assert_eq!(outcome.prompt_tokens, 42);
        assert_eq!(outcome.completion_tokens, 19);
        assert_eq!(
            outcome.tool_calls,
            vec![
                ToolCallRequest {
                    id: "call_0".to_string(),
                    name: "search_docs".to_string(),
                    arguments: json!({ "query": "rust", "limit": 5 }),
                },
                ToolCallRequest {
                    id: "call_1".to_string(),
                    name: "get_weather".to_string(),
                    arguments: json!({ "city": "Tokyo" }),
                },
            ]
        );
        Ok(())
    }

    #[tokio::test]
    async fn openai_responses_sse_streams_text_reasoning_tool_calls_and_usage()
    -> Result<(), Box<dyn std::error::Error>> {
        let chunks = vec![
            "event: response.reasoning_summary_text.delta\ndata: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"Thinking...\"}\n\n".to_string(),
            "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"Answer: \"}\n\n".to_string(),
            "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"42\"}\n\n".to_string(),
            "event: response.output_item.added\ndata: {\"type\":\"response.output_item.added\",\"output_index\":1,\"item\":{\"type\":\"function_call\",\"call_id\":\"fc_1\",\"name\":\"search_docs\"}}\n\n".to_string(),
            "event: response.function_call_arguments.delta\ndata: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":1,\"delta\":\"{\\\"query\\\":\\\"responses\\\"}\"}\n\n".to_string(),
            "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":30,\"output_tokens\":12}}}\n\n".to_string(),
        ];

        let (base_url, server_handle) = spawn_fragmented_sse_server(chunks).await?;
        let provider = make_test_provider(ProviderKind::OpenaiResponses, base_url);
        let (tx, mut rx) = mpsc::channel(16);

        let outcome = stream_remote_provider_with_policy(
            &reqwest::Client::new(),
            &provider,
            "gpt-5",
            Some("sk-resp"),
            &[GatewayChatMessage::text("user", "Hello")],
            &sample_tools(),
            None,
            fast_retry_policy(),
            CancellationToken::new(),
            tx,
        )
        .await
        .map_err(|f| f.error)?;

        let captured = server_handle.await??;
        assert!(captured.starts_with("POST /v1/responses "));
        let mut thinking = String::new();
        let mut text = String::new();
        while let Some(ev) = rx.recv().await {
            match ev {
                StreamDelta::Thinking(t) => thinking.push_str(&t),
                StreamDelta::Text(s) => text.push_str(&s),
            }
        }
        assert_eq!(thinking, "Thinking...");
        assert_eq!(text, "Answer: 42");
        assert_eq!(outcome.prompt_tokens, 30);
        assert_eq!(outcome.completion_tokens, 12);
        assert_eq!(outcome.tool_calls.len(), 1);
        assert_eq!(outcome.tool_calls[0].id, "fc_1");
        assert_eq!(outcome.tool_calls[0].name, "search_docs");
        Ok(())
    }

    #[tokio::test]
    async fn gemini_uses_header_api_key_never_query_param_and_captures_thought_signature()
    -> Result<(), Box<dyn std::error::Error>> {
        let chunks = vec![
            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"thought\":true,\"text\":\"check tool\"},{\"functionCall\":{\"name\":\"search_docs\",\"args\":{\"query\":\"gemini\"}},\"thoughtSignature\":\"sig_gem_1\"}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":25,\"candidatesTokenCount\":10,\"thoughtsTokenCount\":5}}\n\n".to_string(),
        ];
        let (base_url, server_handle) = spawn_fragmented_sse_server(chunks).await?;
        let provider = make_test_provider(ProviderKind::Gemini, base_url);
        let (tx, _rx) = mpsc::channel(16);

        let outcome = stream_remote_provider_with_policy(
            &reqwest::Client::new(),
            &provider,
            "gemini-2.5-pro",
            Some("AIzaSecretKey123"),
            &[
                GatewayChatMessage::text("system", "System guide"),
                GatewayChatMessage::text("user", "Run tool"),
            ],
            &sample_tools(),
            ReasoningEffort::parse(Some("low")),
            fast_retry_policy(),
            CancellationToken::new(),
            tx,
        )
        .await
        .map_err(|f| f.error)?;

        let captured = server_handle.await??;
        let first_line = captured.lines().next().unwrap_or("");
        assert!(
            !first_line.contains("key="),
            "API key leaked into URL: {first_line}"
        );
        assert!(
            captured
                .to_ascii_lowercase()
                .contains("x-goog-api-key: aizasecretkey123")
        );
        assert_eq!(outcome.prompt_tokens, 25);
        assert_eq!(outcome.completion_tokens, 15);
        assert_eq!(
            outcome
                .thought_signatures
                .get("call_gemini_0")
                .map(String::as_str),
            Some("sig_gem_1")
        );
        Ok(())
    }

    #[tokio::test]
    async fn retries_429_with_retry_after_and_skips_retry_for_quota_and_post_first_delta()
    -> Result<(), Box<dyn std::error::Error>> {
        // 1) 429 transient -> retry -> 200 OK
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = Arc::clone(&hits);
        let srv = tokio::spawn(async move {
            for i in 0..2 {
                let (mut sock, _) = listener.accept().await?;
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await?;
                hits_srv.fetch_add(1, Ordering::SeqCst);
                if i == 0 {
                    sock.write_all(
                        b"HTTP/1.1 429 Too Many Requests\r\nRetry-After-Ms: 10\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"error\":{\"type\":\"rate_limit_error\",\"message\":\"slow down\"}}",
                    )
                    .await?;
                } else {
                    sock.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"recovered\"}}]}\n\ndata: [DONE]\n\n",
                    )
                    .await?;
                }
                sock.shutdown().await?;
            }
            Ok::<(), std::io::Error>(())
        });

        let provider =
            make_test_provider(ProviderKind::OpenaiCompatible, format!("http://{addr}/v1"));
        let (tx, _rx) = mpsc::channel(8);
        let outcome = stream_remote_provider_with_policy(
            &reqwest::Client::new(),
            &provider,
            "gpt-4o",
            Some("sk-test"),
            &[GatewayChatMessage::text("user", "ping")],
            &[],
            None,
            fast_retry_policy(),
            CancellationToken::new(),
            tx,
        )
        .await
        .map_err(|f| f.error)?;
        srv.await??;
        assert_eq!(outcome.content, "recovered");
        assert_eq!(outcome.attempts, 2);
        assert_eq!(hits.load(Ordering::SeqCst), 2);

        // 2) 429 insufficient_quota -> ZERO retries (exactly 1 attempt)
        let listener2 = TcpListener::bind("127.0.0.1:0").await?;
        let addr2 = listener2.local_addr()?;
        let hits2 = Arc::new(AtomicUsize::new(0));
        let hits2_srv = Arc::clone(&hits2);
        let srv2 = tokio::spawn(async move {
            let (mut sock, _) = listener2.accept().await?;
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await?;
            hits2_srv.fetch_add(1, Ordering::SeqCst);
            sock.write_all(
                b"HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"error\":{\"code\":\"insufficient_quota\",\"message\":\"You exceeded your current quota\"}}",
            )
            .await?;
            sock.shutdown().await?;
            Ok::<(), std::io::Error>(())
        });

        let provider2 =
            make_test_provider(ProviderKind::OpenaiCompatible, format!("http://{addr2}/v1"));
        let (tx2, _rx2) = mpsc::channel(8);
        let err = stream_remote_provider_with_policy(
            &reqwest::Client::new(),
            &provider2,
            "gpt-4o",
            Some("sk-test"),
            &[GatewayChatMessage::text("user", "ping")],
            &[],
            None,
            fast_retry_policy(),
            CancellationToken::new(),
            tx2,
        )
        .await;
        srv2.await??;
        assert!(err.is_err());
        let failure = err.err().unwrap_or_else(|| unreachable!());
        assert_eq!(failure.error_code, "quota_exhausted");
        assert_eq!(failure.attempts, 1);
        assert_eq!(hits2.load(Ordering::SeqCst), 1);

        // 3) Post-first-delta SSE error frame MUST NOT retry
        let listener3 = TcpListener::bind("127.0.0.1:0").await?;
        let addr3 = listener3.local_addr()?;
        let hits3 = Arc::new(AtomicUsize::new(0));
        let hits3_srv = Arc::clone(&hits3);
        let srv3 = tokio::spawn(async move {
            let (mut sock, _) = listener3.accept().await?;
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await?;
            hits3_srv.fetch_add(1, Ordering::SeqCst);
            sock.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"overloaded mid-stream\"}}\n\n",
            )
            .await?;
            sock.shutdown().await?;
            Ok::<(), std::io::Error>(())
        });

        let provider3 =
            make_test_provider(ProviderKind::OpenaiCompatible, format!("http://{addr3}/v1"));
        let (tx3, _rx3) = mpsc::channel(8);
        let err3 = stream_remote_provider_with_policy(
            &reqwest::Client::new(),
            &provider3,
            "gpt-4o",
            Some("sk-test"),
            &[GatewayChatMessage::text("user", "ping")],
            &[],
            None,
            fast_retry_policy(),
            CancellationToken::new(),
            tx3,
        )
        .await;
        srv3.await??;
        assert!(err3.is_err());
        assert_eq!(hits3.load(Ordering::SeqCst), 1);
        Ok(())
    }

    #[tokio::test]
    async fn probe_provider_returns_ttft_ms_and_request_id_and_fetch_models_parses()
    -> Result<(), Box<dyn std::error::Error>> {
        let chunks = vec![
            "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\n".to_string(),
            "data: [DONE]\n\n".to_string(),
        ];
        let (base_url, srv) = spawn_fragmented_sse_server(chunks).await?;
        let provider = make_test_provider(ProviderKind::OpenaiCompatible, base_url);
        let probe = probe_provider(
            &reqwest::Client::new(),
            &provider,
            Some("sk-probe"),
            ProviderProbeMode::Inference,
            None,
        )
        .await;
        let _ = srv.await??;
        assert!(probe.ok);
        assert!(probe.ttft_ms.is_some_and(|ttft| ttft <= probe.latency_ms));
        assert_eq!(probe.upstream_request_id.as_deref(), Some("req_mock_01"));
        assert_eq!(probe.tested_model.as_deref(), Some("test-model"));

        // Fetch upstream models
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let srv_models = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await?;
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await?;
            sock.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"data\":[{\"id\":\"gpt-5\"},{\"id\":\"gpt-4o-mini\"}]}",
            )
            .await?;
            sock.shutdown().await?;
            Ok::<(), std::io::Error>(())
        });
        let fetched = fetch_upstream_models(
            &reqwest::Client::new(),
            ProviderKind::OpenaiCompatible,
            &format!("http://{addr}/v1"),
            Some("sk-probe"),
            &BTreeMap::new(),
        )
        .await;
        srv_models.await??;
        assert!(fetched.ok);
        assert_eq!(fetched.models.len(), 2);
        assert_eq!(fetched.models[0].id, "gpt-4o-mini");
        assert_eq!(fetched.models[1].id, "gpt-5");
        Ok(())
    }

    #[tokio::test]
    async fn anthropic_sse_parses_ephemeral_5m_and_ephemeral_1h_cache_buckets()
    -> Result<(), Box<dyn std::error::Error>> {
        let chunks = vec![
            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":120,\"cache_read_input_tokens\":48000,\"cache_creation_input_tokens\":6000,\"cache_creation\":{\"ephemeral_5m_input_tokens\":1500,\"ephemeral_1h_input_tokens\":4500}}}}\n\n".to_string(),
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Cached ok.\"}}\n\n".to_string(),
            "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":12}}\n\n".to_string(),
        ];
        let (base_url, server_handle) = spawn_fragmented_sse_server(chunks).await?;
        let provider = make_test_provider(ProviderKind::Anthropic, base_url);
        let (tx, _rx) = mpsc::channel(16);
        let outcome = stream_remote_provider_with_events(
            &reqwest::Client::new(),
            &provider,
            "claude-sonnet-4-5",
            Some("sk-ant-test"),
            &[GatewayChatMessage::text("user", "hello")],
            &[],
            None,
            CancellationToken::new(),
            tx,
        )
        .await?;
        let _ = server_handle.await??;

        assert_eq!(outcome.cache_usage.cache_read_input_tokens, 48_000);
        assert_eq!(outcome.cache_usage.cache_creation_input_tokens, 6_000);
        assert_eq!(outcome.cache_usage.ephemeral_5m_input_tokens, 1_500);
        assert_eq!(outcome.cache_usage.ephemeral_1h_input_tokens, 4_500);
        Ok(())
    }

    #[tokio::test]
    async fn primary_provider_429_fails_over_before_first_byte_and_second_concurrent_request_skips_primary()
    -> Result<(), Box<dyn std::error::Error>> {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let primary_hits = Arc::new(AtomicUsize::new(0));
        let primary_listener = TcpListener::bind("127.0.0.1:0").await?;
        let primary_url = format!("http://{}/v1", primary_listener.local_addr()?);
        let primary_hits_srv = Arc::clone(&primary_hits);
        let primary_srv = tokio::spawn(async move {
            if let Ok((mut sock, _)) = primary_listener.accept().await {
                primary_hits_srv.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let _ = sock
                    .write_all(
                        b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 17\r\nConnection: close\r\n\r\nToo many requests",
                    )
                    .await;
                let _ = sock.shutdown().await;
            }
        });

        let backup_hits = Arc::new(AtomicUsize::new(0));
        let backup_listener = TcpListener::bind("127.0.0.1:0").await?;
        let backup_url = format!("http://{}/v1", backup_listener.local_addr()?);
        let backup_hits_srv = Arc::clone(&backup_hits);
        let backup_srv = tokio::spawn(async move {
            for _ in 0..2 {
                if let Ok((mut sock, _)) = backup_listener.accept().await {
                    backup_hits_srv.fetch_add(1, Ordering::SeqCst);
                    let mut buf = [0u8; 4096];
                    let _ = sock.read(&mut buf).await;
                    let _ = sock
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"from-backup\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
                        )
                        .await;
                    let _ = sock.shutdown().await;
                }
            }
        });

        let org_id = OrgId::new();
        let mut primary = make_test_provider(ProviderKind::OpenaiCompatible, primary_url);
        primary.org_id = org_id;
        primary.name = "Primary".to_string();
        let mut backup = make_test_provider(ProviderKind::OpenaiCompatible, backup_url);
        backup.org_id = org_id;
        backup.name = "Backup".to_string();

        let candidates = vec![
            FallbackCandidate {
                provider: primary.clone(),
                model: "gpt-5-primary".to_string(),
                api_key: Some("sk-primary".to_string()),
            },
            FallbackCandidate {
                provider: backup.clone(),
                model: "gpt-5-backup".to_string(),
                api_key: Some("sk-backup".to_string()),
            },
        ];

        let cooldowns = OrgCooldownStore::new();
        let http = reqwest::Client::new();
        let messages = vec![GatewayChatMessage::text("user", "hi")];

        let (tx1, _rx1) = mpsc::channel(8);
        let r1 = stream_remote_provider_with_fallback_chain(
            |_| &http,
            &candidates,
            &cooldowns,
            &messages,
            &[],
            None,
            CancellationToken::new(),
            tx1,
        )
        .await?;
        assert_eq!(r1.provider_id, backup.id);
        assert_eq!(r1.outcome.content, "from-backup");
        let n1 = r1.notice.as_ref();
        assert!(n1.is_some());
        assert_eq!(n1.map(|n| n.skipped_primary_from_cooldown), Some(false));

        let (tx2, _rx2) = mpsc::channel(8);
        let r2 = stream_remote_provider_with_fallback_chain(
            |_| &http,
            &candidates,
            &cooldowns,
            &messages,
            &[],
            None,
            CancellationToken::new(),
            tx2,
        )
        .await?;
        assert_eq!(r2.provider_id, backup.id);
        assert_eq!(r2.outcome.content, "from-backup");
        let n2 = r2.notice.as_ref();
        assert!(n2.is_some());
        assert_eq!(n2.map(|n| n.skipped_primary_from_cooldown), Some(true));

        primary_srv.await?;
        backup_srv.await?;
        assert_eq!(primary_hits.load(Ordering::SeqCst), 1);
        assert_eq!(backup_hits.load(Ordering::SeqCst), 2);
        Ok(())
    }
}
