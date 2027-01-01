//! Pre-stream transient/business-error retry engine with `Retry-After` positive jitter,
//! HTTP 200 SSE embedded error-frame detection, and `CancellationToken`-aware backoff.

use std::time::Duration;

use chrono::{DateTime, Utc};
use fdbase_proto::AppError;
use rand::Rng;
use reqwest::header::HeaderMap;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

/// Maximum server-directed retry delay accepted from `Retry-After` / `retry-after-ms`.
pub const MAX_RETRY_AFTER_DELAY: Duration = Duration::from_secs(60);
/// Default base exponential backoff delay when the upstream omits `Retry-After`.
pub const DEFAULT_BASE_RETRY_DELAY: Duration = Duration::from_millis(500);
/// Maximum positive jitter added on top of the base or server-directed delay.
pub const MAX_POSITIVE_JITTER: Duration = Duration::from_secs(5);
/// Default maximum retry attempts (excluding the initial request).
pub const DEFAULT_MAX_RETRIES: usize = 3;

/// Configurable retry policy for pre-stream upstream LLM requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RetryPolicy {
    pub max_retries: usize,
    pub base_delay: Duration,
    pub max_delay: Duration,
    pub max_jitter: Duration,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            max_retries: DEFAULT_MAX_RETRIES,
            base_delay: DEFAULT_BASE_RETRY_DELAY,
            max_delay: MAX_RETRY_AFTER_DELAY,
            max_jitter: MAX_POSITIVE_JITTER,
        }
    }
}

/// Structured classification of an upstream HTTP, transport, or SSE business error.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClassifiedUpstreamError {
    pub error_code: String,
    pub http_status: Option<u16>,
    pub message: String,
    pub retryable: bool,
    pub retry_after: Option<Duration>,
    pub upstream_request_id: Option<String>,
}

impl ClassifiedUpstreamError {
    /// Converts this upstream failure into a structured [`AppError`].
    #[must_use]
    pub fn into_app_error(self) -> AppError {
        let code = self.error_code.as_str();
        let detail = match (&self.http_status, &self.upstream_request_id) {
            (Some(st), Some(rid)) => {
                format!("[{code}] (HTTP {st}, request_id={rid}) {}", self.message)
            }
            (Some(st), None) => format!("[{code}] (HTTP {st}) {}", self.message),
            (None, Some(rid)) => format!("[{code}] (request_id={rid}) {}", self.message),
            (None, None) => format!("[{code}] {}", self.message),
        };

        match code {
            "auth_failed" => AppError::Unauthorized(detail),
            "permission_denied" => AppError::Forbidden(detail),
            "rate_limited" => AppError::RateLimited(detail),
            "bad_request" | "model_not_found" | "context_too_long" => AppError::BadRequest(detail),
            "endpoint_not_found" => AppError::NotFound(detail),
            _ => AppError::Internal(detail),
        }
    }
}

/// Extracts an upstream correlation/request ID from common provider response headers.
#[must_use]
pub fn extract_upstream_request_id(headers: &HeaderMap) -> Option<String> {
    const CANDIDATES: &[&str] = &[
        "x-request-id",
        "request-id",
        "openai-request-id",
        "anthropic-request-id",
        "x-amzn-requestid",
        "x-goog-request-id",
        "x-trace-id",
    ];
    for name in CANDIDATES {
        if let Some(val) = headers
            .get(*name)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(val.to_string());
        }
    }
    None
}

/// Parses `retry-after-ms` or `retry-after` (seconds or HTTP-date), clamped to `max_delay`.
#[must_use]
pub fn parse_retry_after_delay(
    headers: &HeaderMap,
    now: DateTime<Utc>,
    max_delay: Duration,
) -> Option<Duration> {
    if let Some(raw_ms) = headers
        .get("retry-after-ms")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        && let Ok(ms) = raw_ms.parse::<f64>()
        && ms.is_finite()
        && ms >= 0.0
    {
        let dur = Duration::from_millis(ms.round() as u64);
        return Some(dur.min(max_delay));
    }

    let raw = headers
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)?;
    if raw.is_empty() {
        return None;
    }

    if let Ok(secs) = raw.parse::<f64>()
        && secs.is_finite()
        && secs >= 0.0
    {
        let dur = Duration::from_millis((secs * 1000.0).round() as u64);
        return Some(dur.min(max_delay));
    }

    if let Ok(target) = DateTime::parse_from_rfc2822(raw) {
        let diff = target.with_timezone(&Utc).signed_duration_since(now);
        let ms = u64::try_from(diff.num_milliseconds().max(0)).unwrap_or(0);
        return Some(Duration::from_millis(ms).min(max_delay));
    }

    None
}

/// Returns `false` when the upstream explicitly sends `x-should-retry: false|0`.
#[must_use]
pub fn header_allows_retry(headers: &HeaderMap) -> bool {
    let Some(raw) = headers
        .get("x-should-retry")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
    else {
        return true;
    };
    !raw.eq_ignore_ascii_case("false") && raw != "0"
}

/// Computes the backoff delay for retry `attempt` (0-indexed) with positive jitter
/// in `[0, min(20% of base, max_jitter)]`.
#[must_use]
pub fn compute_backoff_delay(
    policy: RetryPolicy,
    attempt: usize,
    retry_after: Option<Duration>,
) -> Duration {
    let mut rng = rand::thread_rng();
    let jitter_ratio: f64 = rng.gen_range(0.0..=1.0);
    compute_backoff_delay_with_unit_jitter(policy, attempt, retry_after, jitter_ratio)
}

/// Deterministic helper computing backoff + positive jitter using `jitter_unit in [0.0, 1.0]`.
#[must_use]
pub fn compute_backoff_delay_with_unit_jitter(
    policy: RetryPolicy,
    attempt: usize,
    retry_after: Option<Duration>,
    jitter_unit: f64,
) -> Duration {
    let base = match retry_after {
        Some(ra) => ra.min(policy.max_delay),
        None => {
            let exp_shift = u32::try_from(attempt.min(10)).unwrap_or(10);
            let factor = 1_u32.checked_shl(exp_shift).unwrap_or(1024);
            policy
                .base_delay
                .saturating_mul(factor)
                .min(policy.max_delay)
        }
    };

    let twenty_pct = base.div_f64(5.0);
    let jitter_cap = twenty_pct.min(policy.max_jitter);
    let clamped_unit = jitter_unit.clamp(0.0, 1.0);
    let jitter =
        Duration::from_millis((jitter_cap.as_millis() as f64 * clamped_unit).round() as u64);
    base.saturating_add(jitter)
}

/// Classifies a non-2xx HTTP upstream response into a structured retry decision.
#[must_use]
pub fn classify_http_error(
    status: u16,
    headers: &HeaderMap,
    body: &str,
) -> ClassifiedUpstreamError {
    let request_id = extract_upstream_request_id(headers);
    let allow_retry_header = header_allows_retry(headers);
    let retry_after = parse_retry_after_delay(headers, Utc::now(), MAX_RETRY_AFTER_DELAY);

    let extracted = extract_error_fields(body);
    let lower_combined = format!(
        "{} {} {}",
        extracted.code.as_deref().unwrap_or(""),
        extracted.err_type.as_deref().unwrap_or(""),
        extracted.message.as_deref().unwrap_or(body)
    )
    .to_ascii_lowercase();

    let snippet = extracted
        .message
        .filter(|m| !m.trim().is_empty())
        .unwrap_or_else(|| truncate_snippet(body, 280));

    // Terminal quota/billing exhaustion (even when upstream returns 429 or 400).
    if is_quota_exhausted_signal(&lower_combined) || status == 402 {
        return ClassifiedUpstreamError {
            error_code: "quota_exhausted".to_string(),
            http_status: Some(status),
            message: snippet,
            retryable: false,
            retry_after: None,
            upstream_request_id: request_id,
        };
    }

    // Terminal authentication / authorization failures.
    if status == 401 || is_auth_error_signal(&lower_combined) {
        return ClassifiedUpstreamError {
            error_code: "auth_failed".to_string(),
            http_status: Some(status),
            message: snippet,
            retryable: false,
            retry_after: None,
            upstream_request_id: request_id,
        };
    }

    if status == 403 {
        return ClassifiedUpstreamError {
            error_code: "permission_denied".to_string(),
            http_status: Some(status),
            message: snippet,
            retryable: false,
            retry_after: None,
            upstream_request_id: request_id,
        };
    }

    if status == 404 {
        let code = if lower_combined.contains("model") {
            "model_not_found"
        } else {
            "endpoint_not_found"
        };
        return ClassifiedUpstreamError {
            error_code: code.to_string(),
            http_status: Some(status),
            message: snippet,
            retryable: false,
            retry_after: None,
            upstream_request_id: request_id,
        };
    }

    if status == 413 || is_context_length_signal(&lower_combined) {
        return ClassifiedUpstreamError {
            error_code: "context_too_long".to_string(),
            http_status: Some(status),
            message: snippet,
            retryable: false,
            retry_after: None,
            upstream_request_id: request_id,
        };
    }

    if status == 429 {
        return ClassifiedUpstreamError {
            error_code: "rate_limited".to_string(),
            http_status: Some(status),
            message: snippet,
            retryable: allow_retry_header,
            retry_after,
            upstream_request_id: request_id,
        };
    }

    if status == 408 {
        return ClassifiedUpstreamError {
            error_code: "timeout".to_string(),
            http_status: Some(status),
            message: snippet,
            retryable: allow_retry_header,
            retry_after,
            upstream_request_id: request_id,
        };
    }

    if matches!(status, 500 | 502 | 503 | 504 | 520..=524 | 529) {
        let code = if status == 529 || lower_combined.contains("overloaded") {
            "upstream_overloaded"
        } else {
            "upstream_server_error"
        };
        return ClassifiedUpstreamError {
            error_code: code.to_string(),
            http_status: Some(status),
            message: snippet,
            retryable: allow_retry_header,
            retry_after,
            upstream_request_id: request_id,
        };
    }

    if is_transient_business_code(extracted.code.as_deref(), &lower_combined) {
        return ClassifiedUpstreamError {
            error_code: "rate_limited".to_string(),
            http_status: Some(status),
            message: snippet,
            retryable: allow_retry_header,
            retry_after,
            upstream_request_id: request_id,
        };
    }

    let code = if status == 400 || status == 422 {
        if lower_combined.contains("model")
            && (lower_combined.contains("not found")
                || lower_combined.contains("does not exist")
                || lower_combined.contains("invalid model"))
        {
            "model_not_found"
        } else {
            "bad_request"
        }
    } else {
        "upstream_error"
    };

    ClassifiedUpstreamError {
        error_code: code.to_string(),
        http_status: Some(status),
        message: snippet,
        retryable: false,
        retry_after: None,
        upstream_request_id: request_id,
    }
}

/// Classifies a transport-level `reqwest::Error` before the first stream byte is emitted.
#[must_use]
pub fn classify_reqwest_error(err: &reqwest::Error) -> ClassifiedUpstreamError {
    let is_timeout = err.is_timeout();
    let retryable = err.is_timeout() || err.is_connect() || err.is_request() || err.is_body();
    ClassifiedUpstreamError {
        error_code: if is_timeout {
            "timeout".to_string()
        } else {
            "connection_failed".to_string()
        },
        http_status: err.status().map(|s| s.as_u16()),
        message: truncate_snippet(&err.to_string(), 280),
        retryable,
        retry_after: None,
        upstream_request_id: None,
    }
}

/// Inspects an HTTP 200 SSE `data:` JSON payload for embedded upstream business error frames
/// (OpenAI/Anthropic `{"error": ...}`, Responses `{"type":"response.failed",...}`,
/// BigModel/Zhipu `{"code":"1302","msg":...}`, etc.).
#[must_use]
pub fn detect_sse_error_frame(
    payload: &str,
    upstream_request_id: Option<&str>,
) -> Option<ClassifiedUpstreamError> {
    let value: Value = serde_json::from_str(payload).ok()?;
    let obj = value.as_object()?;

    // 1. OpenAI Responses API `response.failed` event
    if obj.get("type").and_then(Value::as_str) == Some("response.failed") {
        let err_obj = obj.get("response").and_then(|r| r.get("error"));
        return Some(classify_embedded_error_object(
            err_obj,
            payload,
            upstream_request_id,
        ));
    }

    // 2. Anthropic / OpenAI / Gemini top-level `error` object or `type == "error"`
    if obj.get("type").and_then(Value::as_str) == Some("error")
        || obj.get("error").is_some_and(|e| !e.is_null())
    {
        return Some(classify_embedded_error_object(
            obj.get("error"),
            payload,
            upstream_request_id,
        ));
    }

    // 3. Provider-specific flat business error envelopes (e.g., BigModel {"code": "1302", "msg": "..."})
    //    Only match when no standard content container is present.
    let has_content_container = obj.contains_key("choices")
        || obj.contains_key("candidates")
        || obj.contains_key("delta")
        || obj.contains_key("content_block")
        || obj.contains_key("output")
        || obj.contains_key("message");
    if !has_content_container
        && let Some(raw_code) = obj.get("code")
        && let Some(code_str) = json_scalar_to_string(raw_code)
        && code_str != "0"
        && code_str != "200"
        && !code_str.eq_ignore_ascii_case("ok")
    {
        let msg = obj
            .get("msg")
            .or_else(|| obj.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("upstream SSE business error");
        let lower = format!("{code_str} {msg}").to_ascii_lowercase();
        let (error_code, retryable) = classify_business_code_and_text(Some(&code_str), &lower);
        return Some(ClassifiedUpstreamError {
            error_code,
            http_status: None,
            message: truncate_snippet(msg, 280),
            retryable,
            retry_after: None,
            upstream_request_id: upstream_request_id.map(str::to_string),
        });
    }

    None
}

/// Returns actionable user-facing remediation text for a structured gateway error code.
#[must_use]
pub fn remediation_for_error_code(error_code: &str) -> &'static str {
    match error_code {
        "auth_failed" => {
            "Check that the API key is valid, active, and matches this provider protocol."
        }
        "permission_denied" => {
            "Verify API key permissions, organization access, or IP allowlist on the provider."
        }
        "endpoint_not_found" => {
            "Verify the Base URL path; append '#' at the end to disable automatic /v1 path normalization."
        }
        "model_not_found" => {
            "Verify the model ID exists on this provider or click Fetch Models to select a valid model."
        }
        "rate_limited" | "upstream_overloaded" => {
            "Upstream rate limit or load limit reached; retry shortly or switch to a fallback provider."
        }
        "quota_exhausted" => {
            "Provider account quota or balance is exhausted; inspect billing or switch providers."
        }
        "context_too_long" => {
            "Request exceeded the model context window; compact conversation history or pick a larger-context model."
        }
        "upstream_server_error" => "Upstream provider returned a 5xx server error; retry shortly.",
        "timeout" | "connection_failed" => {
            "Unable to reach the provider endpoint; verify Base URL, DNS, TLS certificate, and proxy settings."
        }
        _ => "Check the provider configuration, Base URL, and upstream response details.",
    }
}

/// Sleeps for `delay` while waking immediately if `cancel` is triggered.
/// Returns `true` if the full delay elapsed, or `false` if cancelled.
pub async fn sleep_with_cancel(delay: Duration, cancel: &CancellationToken) -> bool {
    if cancel.is_cancelled() {
        return false;
    }
    if delay.is_zero() {
        return true;
    }
    tokio::select! {
        biased;
        () = cancel.cancelled() => false,
        () = tokio::time::sleep(delay) => true,
    }
}

struct ExtractedErrorFields {
    code: Option<String>,
    err_type: Option<String>,
    message: Option<String>,
}

fn extract_error_fields(body: &str) -> ExtractedErrorFields {
    let Ok(val) = serde_json::from_str::<Value>(body) else {
        return ExtractedErrorFields {
            code: None,
            err_type: None,
            message: None,
        };
    };
    let target = val.get("error").unwrap_or(&val);
    let code = target.get("code").and_then(json_scalar_to_string);
    let err_type = target
        .get("type")
        .or_else(|| target.get("status"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let message = target
        .get("message")
        .or_else(|| target.get("msg"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| target.as_str().map(str::to_string));

    ExtractedErrorFields {
        code,
        err_type,
        message,
    }
}

fn classify_embedded_error_object(
    err_val: Option<&Value>,
    raw_payload: &str,
    upstream_request_id: Option<&str>,
) -> ClassifiedUpstreamError {
    let code = err_val
        .and_then(|v| v.get("code"))
        .and_then(json_scalar_to_string);
    let err_type = err_val
        .and_then(|v| v.get("type").or_else(|| v.get("status")))
        .and_then(Value::as_str)
        .map(str::to_string);
    let message = err_val
        .and_then(|v| {
            v.get("message")
                .or_else(|| v.get("msg"))
                .and_then(Value::as_str)
                .or_else(|| v.as_str())
        })
        .map(|s| truncate_snippet(s, 280))
        .unwrap_or_else(|| truncate_snippet(raw_payload, 280));

    let lower = format!(
        "{} {} {}",
        code.as_deref().unwrap_or(""),
        err_type.as_deref().unwrap_or(""),
        message
    )
    .to_ascii_lowercase();

    let (error_code, retryable) = classify_business_code_and_text(code.as_deref(), &lower);
    ClassifiedUpstreamError {
        error_code,
        http_status: None,
        message,
        retryable,
        retry_after: None,
        upstream_request_id: upstream_request_id.map(str::to_string),
    }
}

fn classify_business_code_and_text(code: Option<&str>, lower: &str) -> (String, bool) {
    if is_quota_exhausted_signal(lower) {
        return ("quota_exhausted".to_string(), false);
    }
    if is_auth_error_signal(lower) {
        return ("auth_failed".to_string(), false);
    }
    if is_context_length_signal(lower) {
        return ("context_too_long".to_string(), false);
    }
    if is_transient_business_code(code, lower) {
        let mapped = if lower.contains("overloaded") {
            "upstream_overloaded"
        } else {
            "rate_limited"
        };
        return (mapped.to_string(), true);
    }
    if lower.contains("server_error")
        || lower.contains("internal_error")
        || lower.contains("service_unavailable")
        || lower.contains("temporarily_unavailable")
    {
        return ("upstream_server_error".to_string(), true);
    }
    ("upstream_sse_error".to_string(), false)
}

fn is_quota_exhausted_signal(lower: &str) -> bool {
    lower.contains("insufficient_quota")
        || lower.contains("billing_hard_limit")
        || lower.contains("credit balance is too low")
        || lower.contains("exceeded your current quota")
        || lower.contains("quota exceeded")
        || lower.contains("out of credits")
        || (lower.contains("balance") && lower.contains("insufficient"))
        || lower.contains("1113") // BigModel insufficient balance code
}

fn is_auth_error_signal(lower: &str) -> bool {
    lower.contains("invalid_api_key")
        || lower.contains("authentication_error")
        || lower.contains("invalid x-api-key")
        || lower.contains("api key not valid")
        || lower.contains("account_deactivated")
}

fn is_context_length_signal(lower: &str) -> bool {
    lower.contains("context_length_exceeded")
        || lower.contains("maximum context length")
        || lower.contains("prompt is too long")
}

fn is_transient_business_code(code: Option<&str>, lower: &str) -> bool {
    if matches!(
        code,
        Some("1302" | "1303" | "1305" | "rate_limit_exceeded" | "overloaded_error")
    ) {
        return true;
    }
    lower.contains("rate_limit")
        || lower.contains("rate limit")
        || lower.contains("too many requests")
        || lower.contains("overloaded_error")
        || lower.contains("overloaded")
        || lower.contains("high concurrency")
}

fn json_scalar_to_string(v: &Value) -> Option<String> {
    if let Some(s) = v.as_str() {
        Some(s.to_string())
    } else if let Some(n) = v.as_i64() {
        Some(n.to_string())
    } else {
        v.as_u64().map(|n| n.to_string())
    }
}

fn truncate_snippet(input: &str, max_chars: usize) -> String {
    let trimmed = input.trim();
    let mut out: String = trimmed.chars().take(max_chars).collect();
    if trimmed.chars().count() > max_chars {
        out.push_str("...");
    }
    out
}

#[cfg(test)]
mod tests {
    use reqwest::header::{HeaderName, HeaderValue};

    use super::*;

    fn headers_from(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (k, v) in pairs {
            if let (Ok(name), Ok(val)) = (
                HeaderName::from_bytes(k.as_bytes()),
                HeaderValue::from_str(v),
            ) {
                map.insert(name, val);
            }
        }
        map
    }

    #[test]
    fn classifies_terminal_vs_transient_http_errors() {
        let empty = HeaderMap::new();

        // 429 transient rate limit -> retryable
        let rl = classify_http_error(
            429,
            &headers_from(&[("retry-after", "2"), ("x-request-id", "req_123")]),
            r#"{"error":{"type":"rate_limit_error","message":"Too many requests"}}"#,
        );
        assert!(rl.retryable);
        assert_eq!(rl.error_code, "rate_limited");
        assert_eq!(rl.retry_after, Some(Duration::from_secs(2)));
        assert_eq!(rl.upstream_request_id.as_deref(), Some("req_123"));

        // 429 quota exhausted -> NOT retryable
        let quota = classify_http_error(
            429,
            &empty,
            r#"{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}"#,
        );
        assert!(!quota.retryable);
        assert_eq!(quota.error_code, "quota_exhausted");

        // 429 with x-should-retry: false -> NOT retryable
        let no_retry = classify_http_error(
            429,
            &headers_from(&[("x-should-retry", "false")]),
            "slow down",
        );
        assert!(!no_retry.retryable);

        // 401/403/400 -> NOT retryable
        assert!(!classify_http_error(401, &empty, "unauthorized").retryable);
        assert!(!classify_http_error(403, &empty, "forbidden").retryable);
        assert!(!classify_http_error(400, &empty, "bad request").retryable);

        // 502/503/529 -> retryable
        assert!(classify_http_error(502, &empty, "bad gateway").retryable);
        assert!(classify_http_error(503, &empty, "unavailable").retryable);
        let overloaded = classify_http_error(529, &empty, "overloaded");
        assert!(overloaded.retryable);
        assert_eq!(overloaded.error_code, "upstream_overloaded");
    }

    #[test]
    fn parses_retry_after_ms_seconds_and_http_date_with_60s_cap() {
        let now = Utc::now();
        assert_eq!(
            parse_retry_after_delay(
                &headers_from(&[("retry-after-ms", "1500")]),
                now,
                MAX_RETRY_AFTER_DELAY
            ),
            Some(Duration::from_millis(1500))
        );
        assert_eq!(
            parse_retry_after_delay(
                &headers_from(&[("retry-after", "120")]),
                now,
                MAX_RETRY_AFTER_DELAY
            ),
            Some(Duration::from_secs(60))
        );
        let future = (now + chrono::Duration::seconds(15)).to_rfc2822();
        let parsed = parse_retry_after_delay(
            &headers_from(&[("retry-after", &future)]),
            now,
            MAX_RETRY_AFTER_DELAY,
        );
        assert!(
            parsed.is_some_and(|d| d >= Duration::from_secs(14) && d <= Duration::from_secs(16))
        );
    }

    #[test]
    fn positive_jitter_is_bounded_by_twenty_percent_and_five_seconds() {
        let policy = RetryPolicy::default();
        // base 10s -> 20% = 2s <= 5s
        let d_min =
            compute_backoff_delay_with_unit_jitter(policy, 0, Some(Duration::from_secs(10)), 0.0);
        let d_max =
            compute_backoff_delay_with_unit_jitter(policy, 0, Some(Duration::from_secs(10)), 1.0);
        assert_eq!(d_min, Duration::from_secs(10));
        assert_eq!(d_max, Duration::from_secs(12));

        // base 60s -> 20% = 12s, clamped to 5s
        let d_capped =
            compute_backoff_delay_with_unit_jitter(policy, 0, Some(Duration::from_secs(60)), 1.0);
        assert_eq!(d_capped, Duration::from_secs(65));
    }

    #[test]
    fn detects_embedded_http_200_sse_error_frames() {
        let anthropic_err =
            r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#;
        let detected = detect_sse_error_frame(anthropic_err, Some("req_a"));
        assert!(detected.is_some());
        let d = detected.unwrap_or_else(|| unreachable!());
        assert!(d.retryable);
        assert_eq!(d.error_code, "upstream_overloaded");

        let bigmodel_err = r#"{"code":"1302","msg":"High concurrency limit reached"}"#;
        let detected_bm = detect_sse_error_frame(bigmodel_err, None);
        assert!(detected_bm.is_some());
        assert!(detected_bm.as_ref().is_some_and(|e| e.retryable));

        let responses_failed = r#"{"type":"response.failed","response":{"error":{"code":"insufficient_quota","message":"No credits"}}}"#;
        let detected_rf = detect_sse_error_frame(responses_failed, None);
        assert!(detected_rf.is_some());
        assert!(
            detected_rf
                .as_ref()
                .is_some_and(|e| !e.retryable && e.error_code == "quota_exhausted")
        );

        let normal_delta = r#"{"choices":[{"delta":{"content":"hello"}}]}"#;
        assert!(detect_sse_error_frame(normal_delta, None).is_none());
    }

    #[tokio::test]
    async fn sleep_with_cancel_aborts_immediately() {
        let cancel = CancellationToken::new();
        let trigger = cancel.clone();
        let start = std::time::Instant::now();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            trigger.cancel();
        });
        let completed = sleep_with_cancel(Duration::from_secs(30), &cancel).await;
        assert!(!completed);
        assert!(start.elapsed() < Duration::from_millis(200));
    }
}
