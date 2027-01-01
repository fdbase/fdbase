//! Dual-mode provider connectivity probing (`ttft_ms` + structured diagnostics) and
//! multi-format upstream `/models` fetching.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use fdbase_proto::ProviderKind;
use fdbase_proto::dto::gateway::{
    FetchProviderModelsResponse, ProviderProbeMode, ProviderSummary, ProviderTestResponse,
};
use futures_util::StreamExt;
use serde_json::Value;

use super::protocol::{
    EndpointAction, build_safe_custom_headers, parse_upstream_models_payload, resolve_endpoint_url,
    strip_url_query_and_credentials,
};
use super::request_builders::build_minimal_probe_body;
use super::retry::{
    ClassifiedUpstreamError, classify_http_error, classify_reqwest_error, detect_sse_error_frame,
    extract_upstream_request_id, remediation_for_error_code,
};

const PROVIDER_TEST_TIMEOUT_SECS: u64 = 15;

/// Applies sanitized custom headers FIRST, then provider-mandatory protocol/auth headers so
/// authentication headers can never be overwritten by `extra_headers`.
pub(super) fn apply_provider_headers(
    mut req: reqwest::RequestBuilder,
    kind: ProviderKind,
    api_key: Option<&str>,
    extra_headers: &BTreeMap<String, String>,
) -> reqwest::RequestBuilder {
    let custom = build_safe_custom_headers(extra_headers);
    if !custom.is_empty() {
        req = req.headers(custom);
    }
    match kind {
        ProviderKind::OpenaiCompatible | ProviderKind::OpenaiResponses | ProviderKind::Ollama => {
            if let Some(key) = api_key {
                req = req.bearer_auth(key);
            }
        }
        ProviderKind::Anthropic => {
            req = req.header("anthropic-version", "2023-06-01");
            if let Some(key) = api_key {
                req = req.header("x-api-key", key);
            }
        }
        ProviderKind::Gemini => {
            if let Some(key) = api_key {
                req = req.header("x-goog-api-key", key);
            }
        }
    }
    req
}

/// Dual-mode connectivity probe supporting minimal streaming inference (`ttft_ms` + `latency_ms`)
/// and lightweight `/models` listing checks with structured error codes and remediation hints.
pub(super) async fn probe_provider(
    http: &reqwest::Client,
    provider: &ProviderSummary,
    api_key: Option<&str>,
    mode: ProviderProbeMode,
    model_override: Option<&str>,
) -> ProviderTestResponse {
    match mode {
        ProviderProbeMode::Models => probe_provider_models(http, provider, api_key).await,
        ProviderProbeMode::Inference => {
            let model = model_override
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&provider.default_model);
            probe_provider_inference(http, provider, api_key, model).await
        }
    }
}

async fn probe_provider_models(
    http: &reqwest::Client,
    provider: &ProviderSummary,
    api_key: Option<&str>,
) -> ProviderTestResponse {
    let raw_url = resolve_endpoint_url(
        provider.kind,
        &provider.base_url,
        EndpointAction::Models,
        None,
    );
    let safe_url = strip_url_query_and_credentials(&raw_url);
    let start = Instant::now();

    let req = apply_provider_headers(
        http.get(&raw_url)
            .timeout(Duration::from_secs(PROVIDER_TEST_TIMEOUT_SECS)),
        provider.kind,
        api_key,
        &provider.extra_headers,
    );

    match req.send().await {
        Ok(resp) => {
            let latency_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
            let status = resp.status();
            let headers = resp.headers().clone();
            let request_id = extract_upstream_request_id(&headers);
            let body = resp.text().await.unwrap_or_default();

            if status.is_success() {
                let count = serde_json::from_str::<Value>(&body)
                    .map(|v| parse_upstream_models_payload(&v).len())
                    .unwrap_or(0);
                ProviderTestResponse {
                    ok: true,
                    latency_ms,
                    message: format!(
                        "Connected via models endpoint (HTTP {}, {} models visible)",
                        status.as_u16(),
                        count
                    ),
                    ttft_ms: Some(latency_ms),
                    probe_mode: Some(ProviderProbeMode::Models),
                    tested_model: None,
                    http_status: Some(status.as_u16()),
                    error_code: None,
                    upstream_request_id: request_id,
                    resolved_url: Some(safe_url),
                    remediation: None,
                }
            } else {
                let classified = classify_http_error(status.as_u16(), &headers, &body);
                build_failed_probe_response(
                    classified,
                    latency_ms,
                    ProviderProbeMode::Models,
                    None,
                    safe_url,
                )
            }
        }
        Err(err) => {
            let latency_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
            let classified = classify_reqwest_error(&err);
            build_failed_probe_response(
                classified,
                latency_ms,
                ProviderProbeMode::Models,
                None,
                safe_url,
            )
        }
    }
}

async fn probe_provider_inference(
    http: &reqwest::Client,
    provider: &ProviderSummary,
    api_key: Option<&str>,
    model: &str,
) -> ProviderTestResponse {
    let raw_url = resolve_endpoint_url(
        provider.kind,
        &provider.base_url,
        EndpointAction::Chat,
        Some(model),
    );
    let safe_url = strip_url_query_and_credentials(&raw_url);
    let body = build_minimal_probe_body(provider.kind, model);
    let start = Instant::now();

    let req = apply_provider_headers(
        http.post(&raw_url)
            .timeout(Duration::from_secs(PROVIDER_TEST_TIMEOUT_SECS))
            .json(&body),
        provider.kind,
        api_key,
        &provider.extra_headers,
    );

    let resp = match req.send().await {
        Ok(r) => r,
        Err(err) => {
            let latency_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
            let classified = classify_reqwest_error(&err);
            return build_failed_probe_response(
                classified,
                latency_ms,
                ProviderProbeMode::Inference,
                Some(model.to_string()),
                safe_url,
            );
        }
    };

    let status = resp.status();
    let headers = resp.headers().clone();
    let request_id = extract_upstream_request_id(&headers);

    if !status.is_success() {
        let err_body = resp.text().await.unwrap_or_default();
        let latency_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
        let classified = classify_http_error(status.as_u16(), &headers, &err_body);
        return build_failed_probe_response(
            classified,
            latency_ms,
            ProviderProbeMode::Inference,
            Some(model.to_string()),
            safe_url,
        );
    }

    let mut stream = resp.bytes_stream();
    let mut buffer = String::new();
    let mut ttft_ms: Option<u64> = None;

    while let Some(chunk_res) = stream.next().await {
        match chunk_res {
            Ok(bytes) => {
                if ttft_ms.is_none() && !bytes.is_empty() {
                    ttft_ms = Some(u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX));
                }
                buffer.push_str(&String::from_utf8_lossy(&bytes));
                while let Some(pos) = buffer.find('\n') {
                    let line = buffer[..pos].trim().to_string();
                    buffer.drain(..=pos);
                    if let Some(data) = line.strip_prefix("data:") {
                        let payload = data.trim();
                        if payload.is_empty() || payload == "[DONE]" {
                            continue;
                        }
                        if let Some(sse_err) =
                            detect_sse_error_frame(payload, request_id.as_deref())
                        {
                            let latency_ms =
                                u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
                            return build_failed_probe_response(
                                sse_err,
                                latency_ms,
                                ProviderProbeMode::Inference,
                                Some(model.to_string()),
                                safe_url,
                            );
                        }
                        let latency_ms =
                            u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
                        let measured_ttft = ttft_ms.unwrap_or(latency_ms).min(latency_ms);
                        return ProviderTestResponse {
                            ok: true,
                            latency_ms,
                            message: format!(
                                "Inference verified for '{model}' (TTFT {measured_ttft} ms)"
                            ),
                            ttft_ms: Some(measured_ttft),
                            probe_mode: Some(ProviderProbeMode::Inference),
                            tested_model: Some(model.to_string()),
                            http_status: Some(status.as_u16()),
                            error_code: None,
                            upstream_request_id: request_id,
                            resolved_url: Some(safe_url),
                            remediation: None,
                        };
                    }
                }
                if !buffer.trim().is_empty()
                    && buffer.trim_start().starts_with('{')
                    && buffer.trim_end().ends_with('}')
                    && let Some(err_frame) =
                        detect_sse_error_frame(buffer.trim(), request_id.as_deref())
                {
                    let latency_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
                    return build_failed_probe_response(
                        err_frame,
                        latency_ms,
                        ProviderProbeMode::Inference,
                        Some(model.to_string()),
                        safe_url,
                    );
                }
            }
            Err(err) => {
                let latency_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
                let classified = classify_reqwest_error(&err);
                return build_failed_probe_response(
                    classified,
                    latency_ms,
                    ProviderProbeMode::Inference,
                    Some(model.to_string()),
                    safe_url,
                );
            }
        }
    }

    let latency_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
    let measured_ttft = ttft_ms.unwrap_or(latency_ms).min(latency_ms);
    ProviderTestResponse {
        ok: true,
        latency_ms,
        message: format!("Connected successfully (HTTP {})", status.as_u16()),
        ttft_ms: Some(measured_ttft),
        probe_mode: Some(ProviderProbeMode::Inference),
        tested_model: Some(model.to_string()),
        http_status: Some(status.as_u16()),
        error_code: None,
        upstream_request_id: request_id,
        resolved_url: Some(safe_url),
        remediation: None,
    }
}

fn build_failed_probe_response(
    classified: ClassifiedUpstreamError,
    latency_ms: u64,
    mode: ProviderProbeMode,
    tested_model: Option<String>,
    resolved_url: String,
) -> ProviderTestResponse {
    let remediation = remediation_for_error_code(&classified.error_code).to_string();
    ProviderTestResponse {
        ok: false,
        latency_ms,
        message: classified.message,
        ttft_ms: None,
        probe_mode: Some(mode),
        tested_model,
        http_status: classified.http_status,
        error_code: Some(classified.error_code),
        upstream_request_id: classified.upstream_request_id,
        resolved_url: Some(resolved_url),
        remediation: Some(remediation),
    }
}

/// Builds a deterministic healthy probe response for `mock://` providers.
pub(super) fn mock_probe_response(
    base_url: String,
    mode: ProviderProbeMode,
    tested_model: String,
) -> ProviderTestResponse {
    ProviderTestResponse {
        ok: true,
        latency_ms: 1,
        message: "Local mock provider is healthy".to_string(),
        ttft_ms: Some(1),
        probe_mode: Some(mode),
        tested_model: Some(tested_model),
        http_status: Some(200),
        error_code: None,
        upstream_request_id: None,
        resolved_url: Some(base_url),
        remediation: None,
    }
}

/// Builds a deterministic model list response for `mock://` providers.
pub(super) fn mock_fetch_models_response(
    base_url: String,
    models: Vec<String>,
) -> FetchProviderModelsResponse {
    FetchProviderModelsResponse {
        ok: true,
        latency_ms: 1,
        resolved_url: base_url,
        models: models
            .into_iter()
            .map(|id| fdbase_proto::dto::gateway::FetchedModelInfo {
                id,
                display_name: None,
                owned_by: Some("mock".to_string()),
                context_window: Some(128_000),
            })
            .collect(),
        error_code: None,
        message: None,
    }
}

/// Fetches the upstream model list from a provider's `/models` (or Ollama `/api/tags`) endpoint.
pub(super) async fn fetch_upstream_models(
    http: &reqwest::Client,
    kind: ProviderKind,
    base_url: &str,
    api_key: Option<&str>,
    extra_headers: &BTreeMap<String, String>,
) -> FetchProviderModelsResponse {
    let raw_url = resolve_endpoint_url(kind, base_url, EndpointAction::Models, None);
    let safe_url = strip_url_query_and_credentials(&raw_url);
    let start = Instant::now();

    let req = apply_provider_headers(
        http.get(&raw_url)
            .timeout(Duration::from_secs(PROVIDER_TEST_TIMEOUT_SECS)),
        kind,
        api_key,
        extra_headers,
    );

    match req.send().await {
        Ok(resp) => {
            let latency_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
            let status = resp.status();
            let headers = resp.headers().clone();
            let body = resp.text().await.unwrap_or_default();
            if status.is_success() {
                match serde_json::from_str::<Value>(&body) {
                    Ok(val) => FetchProviderModelsResponse {
                        ok: true,
                        latency_ms,
                        resolved_url: safe_url,
                        models: parse_upstream_models_payload(&val),
                        error_code: None,
                        message: None,
                    },
                    Err(err) => FetchProviderModelsResponse {
                        ok: false,
                        latency_ms,
                        resolved_url: safe_url,
                        models: Vec::new(),
                        error_code: Some("invalid_upstream_json".to_string()),
                        message: Some(format!("Failed to parse upstream model list: {err}")),
                    },
                }
            } else {
                let classified = classify_http_error(status.as_u16(), &headers, &body);
                FetchProviderModelsResponse {
                    ok: false,
                    latency_ms,
                    resolved_url: safe_url,
                    models: Vec::new(),
                    error_code: Some(classified.error_code),
                    message: Some(classified.message),
                }
            }
        }
        Err(err) => {
            let latency_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
            let classified = classify_reqwest_error(&err);
            FetchProviderModelsResponse {
                ok: false,
                latency_ms,
                resolved_url: safe_url,
                models: Vec::new(),
                error_code: Some(classified.error_code),
                message: Some(classified.message),
            }
        }
    }
}
