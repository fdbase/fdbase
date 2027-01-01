//! Pure-Rust `rustls/ring` LLM provider bridge (`EdgeHttpModelProvider`)
//! implementing `fdbase_agent_zeroclaw::AgentModelProvider` (both `stream_turn` and
//! tools-free low-temperature `summarize` with timeout protection and graceful fallback).

use std::collections::HashMap;
use std::time::{Duration, Instant};

use fdbase_agent_zeroclaw::{
    AgentError, AgentModelProvider, AgentResult, AgentRole, AgentToolCall, AgentUsage,
    ModelStreamChunk, ModelTurnRequest, ModelTurnResponse,
};
use futures_util::StreamExt;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::error::EdgeResult;
use crate::tls::build_http_client;

pub use super::provider_config::{
    DEFAULT_LLM_TIMEOUT_SECS, DEFAULT_SUMMARIZE_TIMEOUT_MS, EdgeLlmBackend, EdgeLlmConfig,
    validate_llm_base_url,
};
use super::provider_config::{MAX_SUMMARIZE_TIMEOUT_MS, MIN_SUMMARIZE_TIMEOUT_MS};
use super::provider_wire::{
    agent_message_to_anthropic_json, agent_message_to_openai_json, agent_tool_spec_to_openai_json,
    apply_openai_sse_chunk, extract_anthropic_summary_text, extract_openai_summary_text,
    finalize_pending_openai_tool_calls, parse_openai_json_response,
};

/// Low temperature used for deterministic compaction summaries.
const SUMMARIZE_TEMPERATURE: f32 = 0.1;
/// Max completion tokens for compaction summaries.
const SUMMARIZE_MAX_TOKENS: u32 = 1024;
/// Maximum HTTP error body bytes included in diagnostics.
const MAX_HTTP_ERROR_BODY_BYTES: usize = 4096;

/// Slot 1 (`AgentModelProvider`) bridge using `edge-core`'s pure-Rust `rustls/ring`
/// HTTP client (`tls::build_http_client`), zero `aws-lc-rs`, zero `rusqlite`.
pub struct EdgeHttpModelProvider {
    config: EdgeLlmConfig,
    http: reqwest::Client,
}

impl EdgeHttpModelProvider {
    pub fn new(config: EdgeLlmConfig) -> EdgeResult<Self> {
        let http = build_http_client(
            config.pinned_spki_sha256.as_deref(),
            Duration::from_secs(DEFAULT_LLM_TIMEOUT_SECS),
            true,
        )?;
        Ok(Self { config, http })
    }

    pub fn config(&self) -> &EdgeLlmConfig {
        &self.config
    }

    fn openai_completions_url(&self) -> String {
        if self.config.base_url.ends_with("/chat/completions") {
            self.config.base_url.clone()
        } else {
            format!("{}/chat/completions", self.config.base_url)
        }
    }

    fn anthropic_messages_url(&self) -> String {
        if self.config.base_url.ends_with("/v1/messages") {
            self.config.base_url.clone()
        } else {
            format!("{}/v1/messages", self.config.base_url)
        }
    }

    async fn stream_openai(
        &self,
        request: ModelTurnRequest,
        chunk_tx: mpsc::Sender<ModelStreamChunk>,
        cancel: CancellationToken,
    ) -> AgentResult<ModelTurnResponse> {
        let started = Instant::now();
        let url = self.openai_completions_url();
        let wire_messages: Vec<serde_json::Value> = request
            .messages
            .iter()
            .map(agent_message_to_openai_json)
            .collect();
        let wire_tools: Vec<serde_json::Value> = request
            .tools
            .iter()
            .map(agent_tool_spec_to_openai_json)
            .collect();

        let mut payload = serde_json::json!({
            "model": self.config.model,
            "messages": wire_messages,
            "stream": true,
            "stream_options": { "include_usage": true },
        });
        if !wire_tools.is_empty() {
            payload["tools"] = serde_json::Value::Array(wire_tools);
        }
        if let Some(temp) = request.temperature {
            payload["temperature"] = serde_json::json!(temp);
        }
        if let Some(max_tokens) = request.max_tokens {
            payload["max_tokens"] = serde_json::json!(max_tokens);
        }
        if let Some(ref effort) = self.config.reasoning_effort {
            let trimmed = effort.trim();
            if !trimmed.is_empty() {
                payload["reasoning_effort"] = serde_json::json!(trimmed);
            }
        }

        let mut req = self
            .http
            .post(&url)
            .header(CONTENT_TYPE, "application/json")
            .json(&payload);
        if let Some(ref key) = self.config.api_key {
            req = req.header(AUTHORIZATION, format!("Bearer {key}"));
        }

        let resp = tokio::select! {
            _ = cancel.cancelled() => return Err(AgentError::Cancelled),
            res = req.send() => res.map_err(|e| AgentError::Model(format!("LLM HTTP request failed: {e}")))?,
        };

        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            let trimmed =
                crate::compute_node::truncate_utf8_bytes(&body, MAX_HTTP_ERROR_BODY_BYTES);
            return Err(AgentError::Model(format!(
                "LLM endpoint returned HTTP {status}: {trimmed}"
            )));
        }

        let content_type = resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();

        if content_type.contains("application/json") {
            let val: serde_json::Value = resp
                .json()
                .await
                .map_err(|e| AgentError::Model(format!("failed parsing JSON response: {e}")))?;
            let mut out = parse_openai_json_response(&val, &chunk_tx, &self.config.model).await;
            out.usage.latency_ms = started.elapsed().as_millis() as u64;
            return Ok(out);
        }

        let mut turn = ModelTurnResponse {
            usage: AgentUsage {
                model: self.config.model.clone(),
                ..Default::default()
            },
            ..Default::default()
        };
        let mut thinking_acc = String::new();
        let mut pending_calls: HashMap<usize, (String, String, String)> = HashMap::new();
        let mut sse_buf = String::new();
        let mut stream = resp.bytes_stream();

        while let Some(item) = tokio::select! {
            _ = cancel.cancelled() => return Err(AgentError::Cancelled),
            next = stream.next() => next,
        } {
            let bytes =
                item.map_err(|e| AgentError::Model(format!("LLM stream read failed: {e}")))?;
            sse_buf.push_str(&String::from_utf8_lossy(&bytes));
            while let Some(nl) = sse_buf.find('\n') {
                let line = sse_buf[..nl].trim_end_matches('\r').to_string();
                sse_buf.drain(..=nl);
                let Some(data) = line.strip_prefix("data:") else {
                    continue;
                };
                let data = data.trim();
                if data.is_empty() || data == "[DONE]" {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<serde_json::Value>(data) else {
                    continue;
                };
                apply_openai_sse_chunk(
                    &val,
                    &mut turn,
                    &mut thinking_acc,
                    &mut pending_calls,
                    &chunk_tx,
                )
                .await;
            }
        }

        if !thinking_acc.is_empty() {
            turn.thinking = Some(thinking_acc);
        }
        finalize_pending_openai_tool_calls(&mut turn, pending_calls);
        turn.usage.latency_ms = started.elapsed().as_millis() as u64;
        if turn.finish_reason.is_empty() {
            turn.finish_reason = "stop".to_string();
        }
        Ok(turn)
    }

    async fn stream_anthropic(
        &self,
        request: ModelTurnRequest,
        chunk_tx: mpsc::Sender<ModelStreamChunk>,
        cancel: CancellationToken,
    ) -> AgentResult<ModelTurnResponse> {
        let started = Instant::now();
        let url = self.anthropic_messages_url();
        let mut system_parts = Vec::new();
        let mut anth_messages = Vec::new();
        for msg in &request.messages {
            if msg.role == AgentRole::System {
                if !msg.content.trim().is_empty() {
                    system_parts.push(msg.content.clone());
                }
            } else {
                anth_messages.push(agent_message_to_anthropic_json(msg));
            }
        }

        let mut payload = serde_json::json!({
            "model": self.config.model,
            "max_tokens": request.max_tokens.unwrap_or(4096),
            "messages": anth_messages,
            "stream": true,
        });
        if !system_parts.is_empty() {
            payload["system"] = serde_json::Value::String(system_parts.join("\n\n"));
        }
        if !request.tools.is_empty() {
            let anth_tools: Vec<serde_json::Value> = request
                .tools
                .iter()
                .map(|t| {
                    serde_json::json!({
                        "name": t.name,
                        "description": t.description,
                        "input_schema": t.parameters,
                    })
                })
                .collect();
            payload["tools"] = serde_json::Value::Array(anth_tools);
        }

        let mut req = self
            .http
            .post(&url)
            .header(CONTENT_TYPE, "application/json")
            .header("anthropic-version", "2023-06-01")
            .json(&payload);
        if let Some(ref key) = self.config.api_key {
            req = req.header("x-api-key", key);
        }

        let resp = tokio::select! {
            _ = cancel.cancelled() => return Err(AgentError::Cancelled),
            res = req.send() => res.map_err(|e| AgentError::Model(format!("Anthropic HTTP request failed: {e}")))?,
        };

        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            let trimmed =
                crate::compute_node::truncate_utf8_bytes(&body, MAX_HTTP_ERROR_BODY_BYTES);
            return Err(AgentError::Model(format!(
                "Anthropic endpoint returned HTTP {status}: {trimmed}"
            )));
        }

        let mut turn = ModelTurnResponse {
            usage: AgentUsage {
                model: self.config.model.clone(),
                ..Default::default()
            },
            ..Default::default()
        };
        let mut thinking_acc = String::new();
        let mut active_tool: Option<(String, String, String)> = None;
        let mut sse_buf = String::new();
        let mut stream = resp.bytes_stream();

        while let Some(item) = tokio::select! {
            _ = cancel.cancelled() => return Err(AgentError::Cancelled),
            next = stream.next() => next,
        } {
            let bytes =
                item.map_err(|e| AgentError::Model(format!("Anthropic stream read failed: {e}")))?;
            sse_buf.push_str(&String::from_utf8_lossy(&bytes));
            while let Some(nl) = sse_buf.find('\n') {
                let line = sse_buf[..nl].trim_end_matches('\r').to_string();
                sse_buf.drain(..=nl);
                let Some(data) = line.strip_prefix("data:") else {
                    continue;
                };
                let data = data.trim();
                if data.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<serde_json::Value>(data) else {
                    continue;
                };
                let ev_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
                match ev_type {
                    "message_start" => {
                        if let Some(in_tok) = val
                            .pointer("/message/usage/input_tokens")
                            .and_then(|v| v.as_u64())
                        {
                            turn.usage.prompt_tokens = in_tok;
                        }
                    }
                    "content_block_start" => {
                        if let Some(cb) = val.get("content_block")
                            && cb.get("type").and_then(|v| v.as_str()) == Some("tool_use")
                        {
                            let id = cb
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let name = cb
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            active_tool = Some((id, name, String::new()));
                        }
                    }
                    "content_block_delta" => {
                        if let Some(delta) = val.get("delta") {
                            match delta.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                                "text_delta" => {
                                    if let Some(t) = delta.get("text").and_then(|v| v.as_str()) {
                                        turn.text.push_str(t);
                                        let _ = chunk_tx
                                            .send(ModelStreamChunk::TextDelta(t.to_string()))
                                            .await;
                                    }
                                }
                                "thinking_delta" => {
                                    if let Some(t) = delta.get("thinking").and_then(|v| v.as_str())
                                    {
                                        thinking_acc.push_str(t);
                                        let _ = chunk_tx
                                            .send(ModelStreamChunk::ThinkingDelta(t.to_string()))
                                            .await;
                                    }
                                }
                                "input_json_delta" => {
                                    if let Some(partial) =
                                        delta.get("partial_json").and_then(|v| v.as_str())
                                        && let Some((_, _, ref mut json_buf)) = active_tool
                                    {
                                        json_buf.push_str(partial);
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    "content_block_stop" => {
                        if let Some((id, name, raw_args)) = active_tool.take() {
                            let arguments = serde_json::from_str(&raw_args)
                                .unwrap_or_else(|_| serde_json::json!({}));
                            turn.tool_calls.push(AgentToolCall {
                                id: if id.is_empty() {
                                    format!("tc-{}", Uuid::new_v4().simple())
                                } else {
                                    id
                                },
                                name,
                                arguments,
                            });
                        }
                    }
                    "message_delta" => {
                        if let Some(reason) =
                            val.pointer("/delta/stop_reason").and_then(|v| v.as_str())
                        {
                            turn.finish_reason = reason.to_string();
                        }
                        if let Some(out_tok) =
                            val.pointer("/usage/output_tokens").and_then(|v| v.as_u64())
                        {
                            turn.usage.completion_tokens = out_tok;
                        }
                    }
                    _ => {}
                }
            }
        }

        if !thinking_acc.is_empty() {
            turn.thinking = Some(thinking_acc);
        }
        turn.usage.total_tokens = turn
            .usage
            .prompt_tokens
            .saturating_add(turn.usage.completion_tokens);
        turn.usage.latency_ms = started.elapsed().as_millis() as u64;
        if turn.finish_reason.is_empty() {
            turn.finish_reason = "end_turn".to_string();
        }
        Ok(turn)
    }

    /// Executes a tools-free, low-temperature compaction summarization call with timeout protection.
    ///
    /// Returns `Ok(String::new())` on HTTP error, timeout, or malformed response so callers
    /// (such as `FdbZeroClawEngine::maybe_compact_history`) smoothly fall back to deterministic
    /// structured trimming without interrupting the conversation.
    async fn summarize_once(
        &self,
        system_prompt: String,
        transcript: String,
        cancel: CancellationToken,
    ) -> AgentResult<String> {
        if cancel.is_cancelled() {
            return Err(AgentError::Cancelled);
        }
        let summary_model = self
            .config
            .summary_model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.config.model);
        let timeout = Duration::from_millis(
            self.config
                .summarize_timeout_ms
                .unwrap_or(DEFAULT_SUMMARIZE_TIMEOUT_MS)
                .clamp(MIN_SUMMARIZE_TIMEOUT_MS, MAX_SUMMARIZE_TIMEOUT_MS),
        );

        let req = match self.config.backend {
            EdgeLlmBackend::OpenAiCompatible => {
                let url = self.openai_completions_url();
                let payload = serde_json::json!({
                    "model": summary_model,
                    "messages": [
                        { "role": "system", "content": system_prompt },
                        { "role": "user", "content": transcript },
                    ],
                    "temperature": SUMMARIZE_TEMPERATURE,
                    "max_tokens": SUMMARIZE_MAX_TOKENS,
                    "stream": false,
                });
                let mut builder = self
                    .http
                    .post(&url)
                    .header(CONTENT_TYPE, "application/json")
                    .json(&payload);
                if let Some(ref key) = self.config.api_key {
                    builder = builder.header(AUTHORIZATION, format!("Bearer {key}"));
                }
                builder
            }
            EdgeLlmBackend::Anthropic => {
                let url = self.anthropic_messages_url();
                let payload = serde_json::json!({
                    "model": summary_model,
                    "system": system_prompt,
                    "messages": [
                        { "role": "user", "content": transcript },
                    ],
                    "temperature": SUMMARIZE_TEMPERATURE,
                    "max_tokens": SUMMARIZE_MAX_TOKENS,
                    "stream": false,
                });
                let mut builder = self
                    .http
                    .post(&url)
                    .header(CONTENT_TYPE, "application/json")
                    .header("anthropic-version", "2023-06-01")
                    .json(&payload);
                if let Some(ref key) = self.config.api_key {
                    builder = builder.header("x-api-key", key);
                }
                builder
            }
        };

        let backend = self.config.backend;
        let call_fut = async move {
            let resp = req
                .send()
                .await
                .map_err(|e| format!("HTTP request failed: {e}"))?;
            let status = resp.status();
            if !status.is_success() {
                let body = resp.text().await.unwrap_or_default();
                let snippet = crate::compute_node::truncate_utf8_bytes(&body, 512);
                return Err(format!("HTTP {status}: {snippet}"));
            }
            let val: serde_json::Value = resp
                .json()
                .await
                .map_err(|e| format!("invalid JSON summary response: {e}"))?;
            let text = match backend {
                EdgeLlmBackend::OpenAiCompatible => extract_openai_summary_text(&val),
                EdgeLlmBackend::Anthropic => extract_anthropic_summary_text(&val),
            };
            Ok::<String, String>(text.unwrap_or_default())
        };

        let outcome = tokio::select! {
            _ = cancel.cancelled() => return Err(AgentError::Cancelled),
            res = tokio::time::timeout(timeout, call_fut) => res,
        };

        match outcome {
            Ok(Ok(summary)) => Ok(summary),
            Ok(Err(reason)) => {
                tracing::warn!(
                    model = summary_model,
                    reason = %reason,
                    "edge zeroclaw summarize failed; falling back to deterministic trimming"
                );
                Ok(String::new())
            }
            Err(_) => {
                tracing::warn!(
                    model = summary_model,
                    timeout_ms = timeout.as_millis() as u64,
                    "edge zeroclaw summarize timed out; falling back to deterministic trimming"
                );
                Ok(String::new())
            }
        }
    }
}

impl AgentModelProvider for EdgeHttpModelProvider {
    fn stream_turn<'a>(
        &'a self,
        request: ModelTurnRequest,
        chunk_tx: mpsc::Sender<ModelStreamChunk>,
        cancel: CancellationToken,
    ) -> fdbase_agent_zeroclaw::AgentBoxFuture<'a, AgentResult<ModelTurnResponse>> {
        Box::pin(async move {
            match self.config.backend {
                EdgeLlmBackend::OpenAiCompatible => {
                    self.stream_openai(request, chunk_tx, cancel).await
                }
                EdgeLlmBackend::Anthropic => self.stream_anthropic(request, chunk_tx, cancel).await,
            }
        })
    }

    fn summarize<'a>(
        &'a self,
        system_prompt: String,
        transcript: String,
        cancel: CancellationToken,
    ) -> fdbase_agent_zeroclaw::AgentBoxFuture<'a, AgentResult<String>> {
        Box::pin(async move { self.summarize_once(system_prompt, transcript, cancel).await })
    }
}
