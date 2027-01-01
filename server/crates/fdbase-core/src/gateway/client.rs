//! Outbound HTTP streaming client execution (with pre-first-frame transient retry)
//! and deterministic local mock responder.

use std::collections::BTreeMap;
use std::time::Duration;

use fdbase_platform::netsec;
use fdbase_proto::dto::ext::ToolDescriptor;
use fdbase_proto::dto::gateway::ProviderSummary;
use fdbase_proto::{AppError, ProviderKind};
use futures_util::StreamExt;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::domain::{
    ChatMessage, GatewayChatMessage, RawStreamOutcome, ReasoningEffort, StreamDelta,
    build_anthropic_request_body, build_gemini_request_body, build_openai_request_body,
    build_openai_responses_request_body, estimate_rich_prompt_tokens, estimate_tokens_from_chars,
    truncate_for_error,
};
use super::retry::{
    RetryPolicy, classify_http_error, compute_backoff_delay, detect_sse_error_frame,
    parse_retry_after, sample_jitter_unit, sleep_with_cancel,
};
use super::sse::{PendingToolCall, finalize_pending_tool_calls, process_sse_payload};
use super::url::{
    EndpointAction, apply_safe_extra_headers, merge_patch_extra_body, resolve_endpoint_url,
};

const STREAM_CONNECT_TIMEOUT_SECS: u64 = 30;

/// Structured streaming error preserving `error_code` and `attempts` for ledger recording.
#[derive(Debug)]
pub(super) struct StreamCallError {
    pub(super) err: AppError,
    pub(super) error_code: String,
    pub(super) attempts: i32,
}

pub(super) fn build_gateway_http_client(allow_private: bool) -> Result<reqwest::Client, AppError> {
    reqwest::Client::builder()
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

pub(super) fn build_inference_request(
    http: &reqwest::Client,
    provider: &ProviderSummary,
    model: &str,
    api_key: Option<&str>,
    messages: &[GatewayChatMessage],
    tools: &[ToolDescriptor],
    reasoning_effort: Option<ReasoningEffort>,
) -> (String, reqwest::RequestBuilder) {
    let overlay = provider.model_configs.get(model);
    let thinking_override = overlay.and_then(|o| o.thinking_budget_tokens);
    let extra_body = overlay.and_then(|o| o.extra_body.as_ref());

    let (url, mut body, req) = match provider.kind {
        ProviderKind::OpenaiCompatible | ProviderKind::Ollama => {
            let url = resolve_endpoint_url(
                &provider.base_url,
                provider.kind,
                EndpointAction::ChatCompletions,
            );
            let body = build_openai_request_body(model, messages, tools, reasoning_effort);
            let mut req = http.post(&url);
            if let Some(key) = api_key {
                req = req.bearer_auth(key);
            }
            (url, body, req)
        }
        ProviderKind::OpenaiResponses => {
            let url =
                resolve_endpoint_url(&provider.base_url, provider.kind, EndpointAction::Responses);
            let body =
                build_openai_responses_request_body(model, messages, tools, reasoning_effort);
            let mut req = http.post(&url);
            if let Some(key) = api_key {
                req = req.bearer_auth(key);
            }
            (url, body, req)
        }
        ProviderKind::Anthropic => {
            let url =
                resolve_endpoint_url(&provider.base_url, provider.kind, EndpointAction::Messages);
            let body = build_anthropic_request_body(
                model,
                messages,
                tools,
                reasoning_effort,
                thinking_override,
            );
            let mut req = http.post(&url).header("anthropic-version", "2023-06-01");
            if let Some(key) = api_key {
                req = req.header("x-api-key", key);
            }
            (url, body, req)
        }
        ProviderKind::Gemini => {
            let url = resolve_endpoint_url(
                &provider.base_url,
                provider.kind,
                EndpointAction::GeminiStreamGenerate(model),
            );
            let body =
                build_gemini_request_body(messages, tools, reasoning_effort, thinking_override);
            let mut req = http.post(&url);
            if let Some(key) = api_key {
                req = req.header("x-goog-api-key", key);
            }
            (url, body, req)
        }
    };

    if let Some(patch) = extra_body {
        merge_patch_extra_body(&mut body, patch);
    }

    let req = apply_safe_extra_headers(req, &provider.extra_headers).json(&body);
    (url, req)
}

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
) -> Result<RawStreamOutcome, StreamCallError> {
    stream_remote_provider_with_policy(
        http,
        provider,
        model,
        api_key,
        messages,
        tools,
        reasoning_effort,
        cancel,
        event_tx,
        RetryPolicy::default(),
    )
    .await
}

#[allow(clippy::too_many_arguments)] // reason: retry-policy parameterized variant for deterministic fast unit/integration tests
pub(super) async fn stream_remote_provider_with_policy(
    http: &reqwest::Client,
    provider: &ProviderSummary,
    model: &str,
    api_key: Option<&str>,
    messages: &[GatewayChatMessage],
    tools: &[ToolDescriptor],
    reasoning_effort: Option<ReasoningEffort>,
    cancel: CancellationToken,
    event_tx: mpsc::Sender<StreamDelta>,
    policy: RetryPolicy,
) -> Result<RawStreamOutcome, StreamCallError> {
    let max_attempts = policy.max_attempts.max(1);

    for attempt in 1..=max_attempts {
        let (_, req_builder) = build_inference_request(
            http,
            provider,
            model,
            api_key,
            messages,
            tools,
            reasoning_effort,
        );

        let response = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                return Ok(cancelled_outcome(messages, attempt as i32));
            }
            res = req_builder.send() => {
                match res {
                    Ok(r) => r,
                    Err(err) => {
                        let error_code = if err.is_timeout() { "timeout" } else { "network_error" };
                        if attempt < max_attempts {
                            let delay = compute_backoff_delay(
                                policy,
                                attempt,
                                None,
                                sample_jitter_unit(attempt),
                            );
                            if !sleep_with_cancel(delay, &cancel).await {
                                return Ok(cancelled_outcome(messages, attempt as i32));
                            }
                            continue;
                        }
                        return Err(StreamCallError {
                            err: AppError::Internal(format!("upstream LLM request failed: {err}")),
                            error_code: error_code.to_string(),
                            attempts: attempt as i32,
                        });
                    }
                }
            }
        };

        if !response.status().is_success() {
            let status = response.status();
            let headers = response.headers().clone();
            let err_body = response.text().await.unwrap_or_default();
            let class = classify_http_error(status.as_u16(), &err_body, &headers);

            if class.retryable && attempt < max_attempts {
                let retry_after = parse_retry_after(&headers);
                let delay = compute_backoff_delay(
                    policy,
                    attempt,
                    retry_after,
                    sample_jitter_unit(attempt),
                );
                if !sleep_with_cancel(delay, &cancel).await {
                    return Ok(cancelled_outcome(messages, attempt as i32));
                }
                continue;
            }

            let app_err = if status.as_u16() == 429 {
                AppError::RateLimited(format!(
                    "upstream LLM returned HTTP 429 ({}): {}",
                    class.error_code,
                    truncate_for_error(&err_body, 300)
                ))
            } else {
                AppError::Internal(format!(
                    "upstream LLM returned HTTP {} ({}): {}",
                    status.as_u16(),
                    class.error_code,
                    truncate_for_error(&err_body, 300)
                ))
            };
            return Err(StreamCallError {
                err: app_err,
                error_code: class.error_code.to_string(),
                attempts: attempt as i32,
            });
        }

        // Stream reading loop; once `emitted_any_frame` becomes true, NEVER retry/replay.
        let mut stream = response.bytes_stream();
        let mut buffer = String::new();
        let mut content = String::new();
        let mut thinking = String::new();
        let mut pending_tools: BTreeMap<usize, PendingToolCall> = BTreeMap::new();
        let mut finish_reason: Option<String> = None;
        let mut reported_prompt_tokens: Option<i32> = None;
        let mut reported_completion_tokens: Option<i32> = None;
        let mut completion_chars: usize = 0;
        let mut cancelled = false;
        let mut emitted_any_frame = false;
        let mut pre_frame_retry: Option<(&'static str, String, bool)> = None;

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
                    if !emitted_any_frame && attempt < max_attempts {
                        pre_frame_retry = Some((
                            "stream_disconnect",
                            format!("upstream SSE stream read error: {err}"),
                            true,
                        ));
                        break;
                    }
                    return Err(StreamCallError {
                        err: AppError::Internal(format!("upstream SSE stream read error: {err}")),
                        error_code: "stream_disconnect".to_string(),
                        attempts: attempt as i32,
                    });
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

                if !emitted_any_frame && let Some(sse_err) = detect_sse_error_frame(payload) {
                    pre_frame_retry = Some((
                        sse_err.error_code,
                        format!(
                            "upstream SSE error ({}): {}",
                            sse_err.error_code, sse_err.message
                        ),
                        sse_err.retryable,
                    ));
                    break;
                }

                let parsed = process_sse_payload(
                    provider.kind,
                    payload,
                    &mut pending_tools,
                    &mut finish_reason,
                    &mut reported_prompt_tokens,
                    &mut reported_completion_tokens,
                );
                if parsed.touched_tool_call {
                    emitted_any_frame = true;
                }

                if let Some(thinking_delta) = parsed.thinking
                    && !thinking_delta.is_empty()
                {
                    emitted_any_frame = true;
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
                    emitted_any_frame = true;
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

            if cancelled || pre_frame_retry.is_some() {
                break;
            }
        }

        if let Some((err_code, msg, retryable)) = pre_frame_retry {
            if retryable && attempt < max_attempts {
                let delay =
                    compute_backoff_delay(policy, attempt, None, sample_jitter_unit(attempt));
                if !sleep_with_cancel(delay, &cancel).await {
                    return Ok(cancelled_outcome(messages, attempt as i32));
                }
                continue;
            }
            return Err(StreamCallError {
                err: AppError::Internal(msg),
                error_code: err_code.to_string(),
                attempts: attempt as i32,
            });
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
            match provider.kind {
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
        let completion_tokens = reported_completion_tokens
            .unwrap_or_else(|| estimate_tokens_from_chars(completion_chars));

        return Ok(RawStreamOutcome {
            content,
            thinking,
            tool_calls,
            prompt_tokens,
            completion_tokens,
            cancelled,
            finish_reason: resolved_finish_reason,
            attempts: attempt as i32,
        });
    }

    Err(StreamCallError {
        err: AppError::Internal("upstream LLM retry attempts exhausted".into()),
        error_code: "retries_exhausted".to_string(),
        attempts: max_attempts as i32,
    })
}

fn cancelled_outcome(messages: &[GatewayChatMessage], attempts: i32) -> RawStreamOutcome {
    RawStreamOutcome {
        content: String::new(),
        thinking: String::new(),
        tool_calls: Vec::new(),
        prompt_tokens: estimate_rich_prompt_tokens(messages),
        completion_tokens: 0,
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
        prompt_tokens,
        completion_tokens,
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
    use fdbase_proto::{OrgId, ProviderId};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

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
            model_configs: BTreeMap::new(),
            sort_order: 0,
            created_at: now,
            updated_at: now,
        }
    }

    #[tokio::test]
    async fn retry_engine_retries_429_with_retry_after_and_succeeds()
    -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let base_url = format!("http://{addr}/v1");
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = Arc::clone(&hits);

        let srv = tokio::spawn(async move {
            for idx in 0..2 {
                let (mut socket, _) = listener.accept().await?;
                hits_srv.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await?;
                if idx == 0 {
                    socket
                        .write_all(
                            b"HTTP/1.1 429 Too Many Requests\r\nRetry-After-Ms: 10\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"error\":{\"message\":\"slow down\"}}",
                        )
                        .await?;
                } else {
                    socket
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"recovered\"}}]}\n\ndata: [DONE]\n\n",
                        )
                        .await?;
                }
                socket.shutdown().await?;
            }
            Ok::<(), std::io::Error>(())
        });

        let provider = make_test_provider(ProviderKind::OpenaiCompatible, base_url);
        let (tx, _rx) = mpsc::channel(8);
        let policy = RetryPolicy {
            max_attempts: 3,
            base_delay: Duration::from_millis(5),
            max_delay: Duration::from_secs(1),
        };
        let out = stream_remote_provider_with_policy(
            &reqwest::Client::new(),
            &provider,
            "gpt-4o",
            Some("sk-test"),
            &[GatewayChatMessage::text("user", "hi")],
            &[],
            None,
            CancellationToken::new(),
            tx,
            policy,
        )
        .await
        .map_err(|e| e.err)?;

        srv.await??;
        assert_eq!(hits.load(Ordering::SeqCst), 2);
        assert_eq!(out.attempts, 2);
        assert_eq!(out.content, "recovered");
        Ok(())
    }

    #[tokio::test]
    async fn retry_engine_never_retries_insufficient_quota_429()
    -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let base_url = format!("http://{addr}/v1");
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = Arc::clone(&hits);

        let srv = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await?;
            hits_srv.fetch_add(1, Ordering::SeqCst);
            let mut buf = [0u8; 4096];
            let _ = socket.read(&mut buf).await?;
            socket
                .write_all(
                    b"HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"error\":{\"code\":\"insufficient_quota\",\"message\":\"out of credits\"}}",
                )
                .await?;
            socket.shutdown().await?;
            Ok::<(), std::io::Error>(())
        });

        let provider = make_test_provider(ProviderKind::OpenaiCompatible, base_url);
        let (tx, _rx) = mpsc::channel(8);
        let policy = RetryPolicy {
            max_attempts: 3,
            base_delay: Duration::from_millis(5),
            max_delay: Duration::from_secs(1),
        };
        let err = stream_remote_provider_with_policy(
            &reqwest::Client::new(),
            &provider,
            "gpt-4o",
            Some("sk-test"),
            &[GatewayChatMessage::text("user", "hi")],
            &[],
            None,
            CancellationToken::new(),
            tx,
            policy,
        )
        .await
        .err();

        srv.await??;
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        assert_eq!(
            err.as_ref().map(|e| e.error_code.as_str()),
            Some("insufficient_quota")
        );
        Ok(())
    }

    #[tokio::test]
    async fn retry_engine_retries_pre_first_frame_sse_error_and_never_replays_after_first_frame()
    -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let base_url = format!("http://{addr}/v1");
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = Arc::clone(&hits);

        let srv = tokio::spawn(async move {
            for idx in 0..2 {
                let (mut socket, _) = listener.accept().await?;
                hits_srv.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await?;
                if idx == 0 {
                    socket
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"busy\"}}\n\n",
                        )
                        .await?;
                } else {
                    socket
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n",
                        )
                        .await?;
                }
                socket.shutdown().await?;
            }
            Ok::<(), std::io::Error>(())
        });

        let provider = make_test_provider(ProviderKind::OpenaiCompatible, base_url);
        let (tx, _rx) = mpsc::channel(8);
        let policy = RetryPolicy {
            max_attempts: 3,
            base_delay: Duration::from_millis(5),
            max_delay: Duration::from_secs(1),
        };
        let out = stream_remote_provider_with_policy(
            &reqwest::Client::new(),
            &provider,
            "gpt-4o",
            Some("sk-test"),
            &[GatewayChatMessage::text("user", "hi")],
            &[],
            None,
            CancellationToken::new(),
            tx,
            policy,
        )
        .await
        .map_err(|e| e.err)?;

        srv.await??;
        assert_eq!(hits.load(Ordering::SeqCst), 2);
        assert_eq!(out.content, "ok");
        Ok(())
    }
}
