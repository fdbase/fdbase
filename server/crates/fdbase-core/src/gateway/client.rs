//! Outbound HTTP streaming client execution, connectivity probing, and local mock responder.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use fdbase_platform::netsec;
use fdbase_proto::dto::ext::ToolDescriptor;
use fdbase_proto::dto::gateway::{ProviderSummary, ProviderTestResponse};
use fdbase_proto::{AppError, ProviderKind};
use futures_util::StreamExt;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::domain::{
    ChatMessage, GatewayChatMessage, PendingToolCall, RawStreamOutcome, ReasoningEffort,
    StreamDelta, build_anthropic_request_body, build_openai_request_body,
    estimate_rich_prompt_tokens, estimate_tokens_from_chars, finalize_pending_tool_calls,
    process_sse_payload, truncate_for_error,
};

const PROVIDER_TEST_TIMEOUT_SECS: u64 = 10;
const STREAM_CONNECT_TIMEOUT_SECS: u64 = 30;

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

pub(super) async fn probe_provider(
    http: &reqwest::Client,
    provider: &ProviderSummary,
    api_key: Option<&str>,
) -> ProviderTestResponse {
    let base = provider.base_url.trim_end_matches('/');
    let start = Instant::now();

    let request = match provider.kind {
        ProviderKind::OpenaiCompatible => {
            let url = if base.ends_with("/v1") {
                format!("{base}/models")
            } else {
                format!("{base}/v1/models")
            };
            let mut req = http
                .get(url)
                .timeout(Duration::from_secs(PROVIDER_TEST_TIMEOUT_SECS));
            if let Some(key) = api_key {
                req = req.bearer_auth(key);
            }
            req
        }
        ProviderKind::Ollama => {
            let url = format!("{base}/api/tags");
            http.get(url)
                .timeout(Duration::from_secs(PROVIDER_TEST_TIMEOUT_SECS))
        }
        ProviderKind::Anthropic => {
            let url = if base.ends_with("/v1") {
                format!("{base}/models")
            } else {
                format!("{base}/v1/models")
            };
            let mut req = http
                .get(url)
                .header("anthropic-version", "2023-06-01")
                .timeout(Duration::from_secs(PROVIDER_TEST_TIMEOUT_SECS));
            if let Some(key) = api_key {
                req = req.header("x-api-key", key);
            }
            req
        }
        ProviderKind::Gemini => {
            let mut url = format!("{base}/v1beta/models");
            if let Some(key) = api_key {
                url.push_str("?key=");
                url.push_str(key);
            }
            http.get(url)
                .timeout(Duration::from_secs(PROVIDER_TEST_TIMEOUT_SECS))
        }
    };

    match request.send().await {
        Ok(resp) => {
            let latency_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
            let status = resp.status();
            if status.is_success() {
                ProviderTestResponse {
                    ok: true,
                    latency_ms,
                    message: format!("Connected successfully (HTTP {})", status.as_u16()),
                }
            } else {
                ProviderTestResponse {
                    ok: false,
                    latency_ms,
                    message: format!("Provider returned HTTP {}", status.as_u16()),
                }
            }
        }
        Err(err) => {
            let latency_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
            ProviderTestResponse {
                ok: false,
                latency_ms,
                message: format!("Connection failed: {err}"),
            }
        }
    }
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
) -> Result<RawStreamOutcome, AppError> {
    let base = provider.base_url.trim_end_matches('/');
    let req_builder = match provider.kind {
        ProviderKind::OpenaiCompatible | ProviderKind::Ollama => {
            let url = if base.ends_with("/v1") {
                format!("{base}/chat/completions")
            } else {
                format!("{base}/v1/chat/completions")
            };
            let body = build_openai_request_body(model, messages, tools, reasoning_effort);
            let mut req = http.post(url).json(&body);
            if let Some(key) = api_key {
                req = req.bearer_auth(key);
            }
            req
        }
        ProviderKind::Anthropic => {
            let url = if base.ends_with("/v1") {
                format!("{base}/messages")
            } else {
                format!("{base}/v1/messages")
            };
            let body = build_anthropic_request_body(model, messages, tools, reasoning_effort);
            let mut req = http
                .post(url)
                .header("anthropic-version", "2023-06-01")
                .json(&body);
            if let Some(key) = api_key {
                req = req.header("x-api-key", key);
            }
            req
        }
        ProviderKind::Gemini => {
            let mut url = format!("{base}/v1beta/models/{model}:streamGenerateContent?alt=sse");
            if let Some(key) = api_key {
                url.push_str("&key=");
                url.push_str(key);
            }
            let contents: Vec<Value> = messages
                .iter()
                .map(|m| {
                    let role = if m.role == "assistant" {
                        "model"
                    } else {
                        "user"
                    };
                    json!({
                        "role": role,
                        "parts": [{ "text": m.content }],
                    })
                })
                .collect();
            let body = json!({ "contents": contents });
            http.post(url).json(&body)
        }
    };

    let response = tokio::select! {
        biased;
        () = cancel.cancelled() => {
            return Ok(RawStreamOutcome {
                content: String::new(),
                thinking: String::new(),
                tool_calls: Vec::new(),
                prompt_tokens: estimate_rich_prompt_tokens(messages),
                completion_tokens: 0,
                cancelled: true,
                finish_reason: "cancelled".to_string(),
            });
        }
        res = req_builder.send() => {
            res.map_err(|err| AppError::Internal(format!("upstream LLM request failed: {err}")))?
        }
    };

    if !response.status().is_success() {
        let status = response.status();
        let err_body = response.text().await.unwrap_or_default();
        return Err(AppError::Internal(format!(
            "upstream LLM returned HTTP {}: {}",
            status.as_u16(),
            truncate_for_error(&err_body, 300)
        )));
    }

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
        let bytes = chunk_res
            .map_err(|err| AppError::Internal(format!("upstream SSE stream read error: {err}")))?;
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

            let parsed = process_sse_payload(
                provider.kind,
                payload,
                &mut pending_tools,
                &mut finish_reason,
                &mut reported_prompt_tokens,
                &mut reported_completion_tokens,
            );

            if let Some(thinking_delta) = parsed.thinking
                && !thinking_delta.is_empty()
            {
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
            ProviderKind::OpenaiCompatible | ProviderKind::Ollama | ProviderKind::Gemini => {
                "tool_calls".to_string()
            }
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
        prompt_tokens,
        completion_tokens,
        cancelled,
        finish_reason: resolved_finish_reason,
    })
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
        "Configure an LLM provider in Settings to route through OpenAI-compatible, Anthropic, Gemini, or Ollama endpoints.".to_string(),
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
    })
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::dto::ext::ToolRiskLevel;
    use fdbase_proto::{OrgId, ProviderId};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;
    use crate::gateway::ToolCallRequest;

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
            created_at: now,
            updated_at: now,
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
    ) -> Result<(String, tokio::task::JoinHandle<Result<(), std::io::Error>>), std::io::Error> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let base_url = format!("http://{addr}/v1");

        let handle = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await?;
            // Drain incoming HTTP request headers/body before replying.
            let mut req_buf = [0u8; 4096];
            let _ = socket.read(&mut req_buf).await?;

            socket
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n",
                )
                .await?;
            socket.flush().await?;

            for chunk in chunks {
                socket.write_all(chunk.as_bytes()).await?;
                socket.flush().await?;
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            socket.shutdown().await?;
            Ok(())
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

        // Pre-cancelled token must abort immediately with zero chunks emitted.
        let cancel = CancellationToken::new();
        cancel.cancel();
        let (tx, mut rx) = mpsc::channel(8);
        let (_prompt, completion, was_cancelled) =
            stream_mock_chunks(&messages, cancel, tx).await?;
        assert!(was_cancelled);
        assert_eq!(completion, 0);
        assert!(rx.try_recv().is_err());

        // Mid-stream cancellation must stop before emitting all chunks.
        let cancel_mid = CancellationToken::new();
        let cancel_trigger = cancel_mid.clone();
        let (tx2, mut rx2) = mpsc::channel(1);
        let handle =
            tokio::spawn(async move { stream_mock_chunks(&messages, cancel_mid, tx2).await });

        let first = rx2.recv().await;
        assert!(first.is_some());
        cancel_trigger.cancel();
        drop(rx2);

        let (_p2, _c2, cancelled_mid) = handle.await??;
        assert!(cancelled_mid);
        Ok(())
    }

    #[tokio::test]
    async fn openai_sse_assembles_fragmented_parallel_tool_calls()
    -> Result<(), Box<dyn std::error::Error>> {
        // Interleave text deltas and 2 parallel tool_calls (index 0 and index 1) split across
        // multiple TCP chunks, including mid-line splits and partial JSON argument fragments.
        let chunks = vec![
            "data: {\"choices\":[{\"delta\":{\"content\":\"Checking \"}}]}\n\n".to_string(),
            "data: {\"choices\":[{\"delta\":{\"content\":\"both sources...\"}}]}\n\n".to_string(),
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_0\",\"type\":\"function\",\"function\":{\"name\":\"search_docs\",\"arguments\":\"{\\\"qu\"}}]}}]}\n\n".to_string(),
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":1,\"id\":\"call_1\",\"type\":\"function\",\"function\":{\"name\":\"get_weather\",\"arguments\":\"{\\\"ci\"}}]}}]}\n\n".to_string(),
            // Split an SSE line across two TCP writes to verify line-buffering resilience.
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":".to_string(),
            "{\"arguments\":\"ery\\\":\\\"rust\\\",\\\"limit\\\":5}\"}}]}}]}\n\n".to_string(),
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":1,\"function\":{\"arguments\":\"ty\\\":\\\"Tokyo\\\"}\"}}]}}]}\n\n".to_string(),
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":42,\"completion_tokens\":19}}\n\n".to_string(),
            "data: [DONE]\n\n".to_string(),
        ];

        let (base_url, server_handle) = spawn_fragmented_sse_server(chunks).await?;
        let provider = make_test_provider(ProviderKind::OpenaiCompatible, base_url);
        let messages = vec![GatewayChatMessage::text(
            "user",
            "Find rust docs and Tokyo weather",
        )];
        let tools = sample_tools();
        let (tx, mut rx) = mpsc::channel(16);

        let outcome = stream_remote_provider_with_events(
            &reqwest::Client::new(),
            &provider,
            "gpt-4o-mini",
            Some("sk-test"),
            &messages,
            &tools,
            None,
            CancellationToken::new(),
            tx,
        )
        .await?;

        server_handle.await??;

        let mut streamed_text = String::new();
        while let Some(delta) = rx.recv().await {
            if let StreamDelta::Text(text) = delta {
                streamed_text.push_str(&text);
            }
        }

        assert_eq!(streamed_text, "Checking both sources...");
        assert_eq!(outcome.content, "Checking both sources...");
        assert_eq!(outcome.finish_reason, "tool_calls");
        assert!(!outcome.cancelled);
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
    async fn anthropic_sse_assembles_tool_use_input_json_deltas()
    -> Result<(), Box<dyn std::error::Error>> {
        let chunks = vec![
            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":55}}}\n\n".to_string(),
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n".to_string(),
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Let me look \"}}\n\n".to_string(),
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"that up.\"}}\n\n".to_string(),
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_01ABC\",\"name\":\"search_docs\",\"input\":{}}}\n\n".to_string(),
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"query\\\":\"}}\n\n".to_string(),
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"\\\"gateway sse\\\",\"}}\n\n".to_string(),
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"\\\"limit\\\":3}\"}}\n\n".to_string(),
            "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":27}}\n\n".to_string(),
            "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n".to_string(),
        ];

        let (base_url, server_handle) = spawn_fragmented_sse_server(chunks).await?;
        let provider = make_test_provider(ProviderKind::Anthropic, base_url);
        let messages = vec![
            GatewayChatMessage::text("system", "You are a helpful assistant."),
            GatewayChatMessage::text("user", "Search gateway sse docs"),
        ];
        let tools = sample_tools();
        let (tx, mut rx) = mpsc::channel(16);

        let outcome = stream_remote_provider_with_events(
            &reqwest::Client::new(),
            &provider,
            "claude-3-5-sonnet-20241022",
            Some("sk-ant-test"),
            &messages,
            &tools,
            None,
            CancellationToken::new(),
            tx,
        )
        .await?;

        server_handle.await??;

        let mut streamed_text = String::new();
        while let Some(delta) = rx.recv().await {
            if let StreamDelta::Text(text) = delta {
                streamed_text.push_str(&text);
            }
        }

        assert_eq!(streamed_text, "Let me look that up.");
        assert_eq!(outcome.content, "Let me look that up.");
        assert_eq!(outcome.finish_reason, "tool_use");
        assert!(!outcome.cancelled);
        assert_eq!(outcome.prompt_tokens, 55);
        assert_eq!(outcome.completion_tokens, 27);
        assert_eq!(
            outcome.tool_calls,
            vec![ToolCallRequest {
                id: "toolu_01ABC".to_string(),
                name: "search_docs".to_string(),
                arguments: json!({ "query": "gateway sse", "limit": 3 }),
            }]
        );
        Ok(())
    }

    #[tokio::test]
    async fn openai_and_anthropic_sse_streams_yield_thinking_deltas()
    -> Result<(), Box<dyn std::error::Error>> {
        // 1) OpenAI-compatible reasoning_content + reasoning + content
        let openai_chunks = vec![
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"First check \"}}]}\n\n"
                .to_string(),
            "data: {\"choices\":[{\"delta\":{\"reasoning\":\"the invariants.\"}}]}\n\n".to_string(),
            "data: {\"choices\":[{\"delta\":{\"content\":\"Final answer.\"}}]}\n\n".to_string(),
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n".to_string(),
            "data: [DONE]\n\n".to_string(),
        ];
        let (oa_url, oa_server) = spawn_fragmented_sse_server(openai_chunks).await?;
        let oa_provider = make_test_provider(ProviderKind::OpenaiCompatible, oa_url);
        let (oa_tx, mut oa_rx) = mpsc::channel(16);
        let oa_outcome = stream_remote_provider_with_events(
            &reqwest::Client::new(),
            &oa_provider,
            "deepseek-reasoner",
            Some("sk-test"),
            &[GatewayChatMessage::text("user", "Think then answer")],
            &[],
            ReasoningEffort::parse(Some("high")),
            CancellationToken::new(),
            oa_tx,
        )
        .await?;
        oa_server.await??;

        let mut oa_thinking = String::new();
        let mut oa_text = String::new();
        while let Some(ev) = oa_rx.recv().await {
            match ev {
                StreamDelta::Thinking(t) => oa_thinking.push_str(&t),
                StreamDelta::Text(s) => oa_text.push_str(&s),
            }
        }
        assert_eq!(oa_thinking, "First check the invariants.");
        assert_eq!(oa_outcome.thinking, "First check the invariants.");
        assert_eq!(oa_text, "Final answer.");
        assert_eq!(oa_outcome.content, "Final answer.");

        // 2) Anthropic thinking_delta + text_delta
        let ant_chunks = vec![
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"Step A -> \"}}\n\n".to_string(),
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"Step B\"}}\n\n".to_string(),
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"Done.\"}}\n\n".to_string(),
            "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\n".to_string(),
        ];
        let (ant_url, ant_server) = spawn_fragmented_sse_server(ant_chunks).await?;
        let ant_provider = make_test_provider(ProviderKind::Anthropic, ant_url);
        let (ant_tx, mut ant_rx) = mpsc::channel(16);
        let ant_outcome = stream_remote_provider_with_events(
            &reqwest::Client::new(),
            &ant_provider,
            "claude-sonnet-4-5",
            Some("sk-ant-test"),
            &[GatewayChatMessage::text("user", "Think then answer")],
            &[],
            ReasoningEffort::parse(Some("medium")),
            CancellationToken::new(),
            ant_tx,
        )
        .await?;
        ant_server.await??;

        let mut ant_thinking = String::new();
        let mut ant_text = String::new();
        while let Some(ev) = ant_rx.recv().await {
            match ev {
                StreamDelta::Thinking(t) => ant_thinking.push_str(&t),
                StreamDelta::Text(s) => ant_text.push_str(&s),
            }
        }
        assert_eq!(ant_thinking, "Step A -> Step B");
        assert_eq!(ant_outcome.thinking, "Step A -> Step B");
        assert_eq!(ant_text, "Done.");
        assert_eq!(ant_outcome.content, "Done.");
        Ok(())
    }
}
