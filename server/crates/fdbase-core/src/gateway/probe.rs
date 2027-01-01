//! Streaming inference connectivity probes (`ttft_ms`, `upstream_request_id`, structured error
//! diagnostics) and upstream model list discovery (`/models`, `/api/tags`, Gemini `/models`).

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use fdbase_proto::dto::gateway::{
    FetchProviderModelsResponse, FetchedModelItem, ProviderSummary, ProviderTestRequest,
    ProviderTestResponse,
};
use fdbase_proto::{AppError, ProviderKind};
use futures_util::StreamExt;
use serde_json::Value;

use super::client::build_inference_request;
use super::domain::{GatewayChatMessage, truncate_for_error};
use super::retry::{classify_http_error, detect_sse_error_frame, extract_upstream_request_id};
use super::sse::process_sse_payload;
use super::url::{EndpointAction, apply_safe_extra_headers, resolve_endpoint_url, strip_url_query};

const PROVIDER_TEST_TIMEOUT_SECS: u64 = 15;

/// Probes an LLM provider using a real streaming inference request by default (measuring `ttft_ms`,
/// `latency_ms`, `upstream_request_id`, `resolved_url` without query params, and structured error
/// diagnostics), or a `/models` list probe when `probe_mode == Some("models")`.
pub(super) async fn probe_provider(
    http: &reqwest::Client,
    provider: &ProviderSummary,
    api_key: Option<&str>,
    req_opts: Option<&ProviderTestRequest>,
) -> ProviderTestResponse {
    let probe_mode = req_opts
        .and_then(|r| r.probe_mode.as_deref())
        .map(str::trim)
        .unwrap_or("chat");
    let tested_model = req_opts
        .and_then(|r| r.model.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(provider.default_model.as_str())
        .to_string();

    if probe_mode.eq_ignore_ascii_case("models") {
        return probe_provider_models_only(http, provider, api_key, tested_model).await;
    }

    let probe_messages = vec![GatewayChatMessage::text("user", "ping")];
    let (url, req_builder) = build_inference_request(
        http,
        provider,
        &tested_model,
        api_key,
        &probe_messages,
        &[],
        None,
    );
    let safe_url = strip_url_query(&url);
    let start = Instant::now();

    let resp = match req_builder
        .timeout(Duration::from_secs(PROVIDER_TEST_TIMEOUT_SECS))
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            let latency_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
            let error_code = if err.is_timeout() {
                "timeout"
            } else {
                "network_error"
            };
            return ProviderTestResponse {
                ok: false,
                latency_ms,
                ttft_ms: None,
                upstream_request_id: None,
                tested_model: Some(tested_model),
                error_code: Some(error_code.to_string()),
                http_status: None,
                resolved_url: Some(safe_url),
                remediation: Some(
                    "Verify the base URL is reachable and DNS/TLS/proxy settings are valid."
                        .to_string(),
                ),
                message: format!("Connection failed: {err}"),
            };
        }
    };

    let status = resp.status();
    let upstream_request_id = extract_upstream_request_id(resp.headers());

    if !status.is_success() {
        let headers = resp.headers().clone();
        let err_body = resp.text().await.unwrap_or_default();
        let latency_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
        let class = classify_http_error(status.as_u16(), &err_body, &headers);
        return ProviderTestResponse {
            ok: false,
            latency_ms,
            ttft_ms: None,
            upstream_request_id,
            tested_model: Some(tested_model),
            error_code: Some(class.error_code.to_string()),
            http_status: Some(status.as_u16()),
            resolved_url: Some(safe_url),
            remediation: Some(class.remediation.to_string()),
            message: format!(
                "Provider returned HTTP {}: {}",
                status.as_u16(),
                truncate_for_error(&err_body, 200)
            ),
        };
    }

    let mut stream = resp.bytes_stream();
    let mut buffer = String::new();
    let mut ttft_ms: Option<u64> = None;
    let mut pending_tools = BTreeMap::new();
    let mut finish_reason = None;
    let mut pt = None;
    let mut ct = None;

    while let Some(chunk_res) = stream.next().await {
        let bytes = match chunk_res {
            Ok(b) => b,
            Err(err) => {
                let latency_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
                return ProviderTestResponse {
                    ok: false,
                    latency_ms,
                    ttft_ms: ttft_ms.map(|t| t.min(latency_ms)),
                    upstream_request_id,
                    tested_model: Some(tested_model),
                    error_code: Some("stream_error".to_string()),
                    http_status: Some(status.as_u16()),
                    resolved_url: Some(safe_url),
                    remediation: Some("Upstream closed the stream before completion.".to_string()),
                    message: format!("Stream read failed: {err}"),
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
            if let Some(sse_err) = detect_sse_error_frame(payload) {
                let latency_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
                return ProviderTestResponse {
                    ok: false,
                    latency_ms,
                    ttft_ms: None,
                    upstream_request_id,
                    tested_model: Some(tested_model),
                    error_code: Some(sse_err.error_code.to_string()),
                    http_status: Some(status.as_u16()),
                    resolved_url: Some(safe_url),
                    remediation: Some(
                        "Upstream returned an inline SSE error; check model ID, quota, or key."
                            .to_string(),
                    ),
                    message: format!(
                        "Upstream SSE error: {}",
                        truncate_for_error(&sse_err.message, 200)
                    ),
                };
            }
            let parsed = process_sse_payload(
                provider.kind,
                payload,
                &mut pending_tools,
                &mut finish_reason,
                &mut pt,
                &mut ct,
            );
            if parsed.text.is_some() || parsed.thinking.is_some() || parsed.touched_tool_call {
                ttft_ms = Some(u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX));
                break;
            }
        }
        if ttft_ms.is_some() {
            break;
        }
    }

    let latency_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
    let final_ttft = Some(ttft_ms.unwrap_or(latency_ms).min(latency_ms));

    ProviderTestResponse {
        ok: true,
        latency_ms,
        ttft_ms: final_ttft,
        upstream_request_id,
        tested_model: Some(tested_model),
        error_code: None,
        http_status: Some(status.as_u16()),
        resolved_url: Some(safe_url),
        remediation: None,
        message: format!(
            "Streaming inference probe succeeded (HTTP {})",
            status.as_u16()
        ),
    }
}

async fn probe_provider_models_only(
    http: &reqwest::Client,
    provider: &ProviderSummary,
    api_key: Option<&str>,
    tested_model: String,
) -> ProviderTestResponse {
    match fetch_provider_models(
        http,
        provider.kind,
        &provider.base_url,
        api_key,
        &provider.extra_headers,
    )
    .await
    {
        Ok(res) => ProviderTestResponse {
            ok: true,
            latency_ms: res.latency_ms,
            ttft_ms: Some(res.latency_ms),
            upstream_request_id: None,
            tested_model: Some(tested_model),
            error_code: None,
            http_status: Some(200),
            resolved_url: Some(res.resolved_url),
            remediation: None,
            message: format!(
                "Connected successfully ({} models discovered)",
                res.models.len()
            ),
        },
        Err(err) => ProviderTestResponse {
            ok: false,
            latency_ms: 0,
            ttft_ms: None,
            upstream_request_id: None,
            tested_model: Some(tested_model),
            error_code: Some(err.error_code().to_string()),
            http_status: None,
            resolved_url: None,
            remediation: Some(
                "Verify base URL, credentials, and network reachability.".to_string(),
            ),
            message: err.to_string(),
        },
    }
}

/// Fetches available model IDs from an upstream provider (`/models`, `/api/tags`, or Gemini `/models`)
/// using `x-goog-api-key` for Gemini (never `?key=` query params).
pub(super) async fn fetch_provider_models(
    http: &reqwest::Client,
    kind: ProviderKind,
    base_url: &str,
    api_key: Option<&str>,
    extra_headers: &BTreeMap<String, String>,
) -> Result<FetchProviderModelsResponse, AppError> {
    let start = Instant::now();
    let (url, req) = match kind {
        ProviderKind::OpenaiCompatible | ProviderKind::OpenaiResponses => {
            let url = resolve_endpoint_url(base_url, kind, EndpointAction::Models);
            let mut r = http.get(&url);
            if let Some(key) = api_key {
                r = r.bearer_auth(key);
            }
            (url, r)
        }
        ProviderKind::Anthropic => {
            let url = resolve_endpoint_url(base_url, kind, EndpointAction::Models);
            let mut r = http.get(&url).header("anthropic-version", "2023-06-01");
            if let Some(key) = api_key {
                r = r.header("x-api-key", key);
            }
            (url, r)
        }
        ProviderKind::Ollama => {
            let url = resolve_endpoint_url(base_url, kind, EndpointAction::OllamaTags);
            let r = http.get(&url);
            (url, r)
        }
        ProviderKind::Gemini => {
            let url = resolve_endpoint_url(base_url, kind, EndpointAction::GeminiModels);
            let mut r = http.get(&url);
            if let Some(key) = api_key {
                r = r.header("x-goog-api-key", key);
            }
            (url, r)
        }
    };

    let safe_url = strip_url_query(&url);
    let resp = apply_safe_extra_headers(req, extra_headers)
        .timeout(Duration::from_secs(PROVIDER_TEST_TIMEOUT_SECS))
        .send()
        .await
        .map_err(|err| AppError::Internal(format!("failed fetching upstream models: {err}")))?;

    let latency_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(AppError::BadRequest(format!(
            "upstream models endpoint returned HTTP {}: {}",
            status.as_u16(),
            truncate_for_error(&body, 200)
        )));
    }

    let payload: Value = resp
        .json()
        .await
        .map_err(|err| AppError::Internal(format!("invalid JSON from models endpoint: {err}")))?;

    let models = parse_fetched_models_payload(kind, &payload);
    Ok(FetchProviderModelsResponse {
        models,
        resolved_url: safe_url,
        latency_ms,
    })
}

fn parse_fetched_models_payload(kind: ProviderKind, payload: &Value) -> Vec<FetchedModelItem> {
    let mut items = Vec::new();
    match kind {
        ProviderKind::Ollama => {
            if let Some(arr) = payload.get("models").and_then(Value::as_array) {
                for m in arr {
                    if let Some(id) = m
                        .get("name")
                        .or_else(|| m.get("model"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        items.push(FetchedModelItem {
                            id: id.to_string(),
                            display_name: None,
                            owned_by: Some("ollama".to_string()),
                        });
                    }
                }
            }
        }
        ProviderKind::Gemini => {
            if let Some(arr) = payload.get("models").and_then(Value::as_array) {
                for m in arr {
                    if let Some(raw_name) = m.get("name").and_then(Value::as_str) {
                        let id = raw_name.trim().trim_start_matches("models/");
                        if !id.is_empty() {
                            items.push(FetchedModelItem {
                                id: id.to_string(),
                                display_name: m
                                    .get("displayName")
                                    .and_then(Value::as_str)
                                    .map(str::to_string),
                                owned_by: Some("google".to_string()),
                            });
                        }
                    }
                }
            }
        }
        ProviderKind::OpenaiCompatible
        | ProviderKind::OpenaiResponses
        | ProviderKind::Anthropic => {
            if let Some(arr) = payload
                .get("data")
                .or_else(|| payload.get("models"))
                .and_then(Value::as_array)
            {
                for m in arr {
                    if let Some(id) = m
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        items.push(FetchedModelItem {
                            id: id.to_string(),
                            display_name: m
                                .get("display_name")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            owned_by: m
                                .get("owned_by")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                        });
                    }
                }
            }
        }
    }
    items
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use chrono::Utc;
    use fdbase_proto::{OrgId, ProviderId};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    #[tokio::test]
    async fn gemini_uses_header_not_query_key_and_probe_measures_ttft_and_request_id()
    -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let base_url = format!("http://{addr}");
        let captured_req = Arc::new(tokio::sync::Mutex::new(String::new()));
        let cap_srv = Arc::clone(&captured_req);

        let srv = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await?;
            let mut buf = [0u8; 4096];
            let n = socket.read(&mut buf).await?;
            let raw = String::from_utf8_lossy(&buf[..n]).to_string();
            *cap_srv.lock().await = raw;
            socket
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nx-goog-request-id: req-gem-42\r\nConnection: close\r\n\r\ndata: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"pong\"}]}}]}\n\n",
                )
                .await?;
            socket.shutdown().await?;
            Ok::<(), std::io::Error>(())
        });

        let now = Utc::now();
        let provider = ProviderSummary {
            id: ProviderId::new(),
            org_id: OrgId::new(),
            name: "Gemini Test".to_string(),
            kind: ProviderKind::Gemini,
            base_url,
            default_model: "gemini-2.5-flash".to_string(),
            models: vec!["gemini-2.5-flash".to_string()],
            has_api_key: true,
            is_default: true,
            enabled: true,
            extra_headers: BTreeMap::new(),
            model_configs: BTreeMap::new(),
            sort_order: 0,
            created_at: now,
            updated_at: now,
        };
        let probe = probe_provider(
            &reqwest::Client::new(),
            &provider,
            Some("AIza-secret"),
            None,
        )
        .await;
        srv.await??;

        let req_text = captured_req.lock().await.clone();
        assert!(!req_text.contains("key=AIza-secret"));
        assert!(
            req_text
                .to_ascii_lowercase()
                .contains("x-goog-api-key: aiza-secret")
        );

        assert!(probe.ok);
        assert_eq!(probe.upstream_request_id.as_deref(), Some("req-gem-42"));
        assert!(probe.ttft_ms.is_some_and(|ttft| ttft <= probe.latency_ms));
        assert!(
            probe
                .resolved_url
                .as_deref()
                .is_some_and(|u| !u.contains('?') && u.contains(":streamGenerateContent"))
        );
        Ok(())
    }
}
