//! Pre-first-frame transient and business-error retry engine for LLM gateway streams.
//!
//! Enforces strict safety invariants:
//! - Retries only BEFORE any delta or tool call frame has been emitted downstream.
//! - Distinguishes retryable transient codes (`408/429/500/502/503/504/529`, disconnects,
//!   transient rate limits, pre-first-frame HTTP 200 SSE error frames) from terminal errors
//!   (`400-404`, `insufficient_quota`, `auth_failed`, `model_not_found`).
//! - Honors `x-should-retry: false|0`, prioritizes `retry-after-ms` / `retry-after` (capped at
//!   60s), adds positive jitter in `[0, min(20%, 5s)]`, and aborts immediately on
//!   `CancellationToken`.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::header::HeaderMap;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

/// Maximum retry backoff cap (60 seconds).
pub const MAX_RETRY_DELAY: Duration = Duration::from_secs(60);
/// Maximum positive jitter cap (5 seconds).
pub const MAX_JITTER_DELAY: Duration = Duration::from_secs(5);
/// Default exponential base delay (500ms).
pub const DEFAULT_BASE_DELAY: Duration = Duration::from_millis(500);
/// Default maximum total attempts (1 initial + 3 retries).
pub const DEFAULT_MAX_ATTEMPTS: u32 = 4;

/// Configuration for the pre-first-frame retry loop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RetryPolicy {
    pub max_attempts: u32,
    pub base_delay: Duration,
    pub max_delay: Duration,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            max_attempts: DEFAULT_MAX_ATTEMPTS,
            base_delay: DEFAULT_BASE_DELAY,
            max_delay: MAX_RETRY_DELAY,
        }
    }
}

/// Classification outcome for an upstream HTTP status, network error, or SSE error frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ErrorClassification {
    pub retryable: bool,
    pub error_code: &'static str,
    pub remediation: &'static str,
}

/// Parsed HTTP 200 SSE error frame encountered prior to receiving any valid output frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseErrorFrame {
    pub message: String,
    pub error_code: &'static str,
    pub retryable: bool,
}

/// Checks whether upstream explicitly requested NOT to retry (`x-should-retry: false` or `0`).
#[must_use]
pub fn header_forbids_retry(headers: &HeaderMap) -> bool {
    let Some(raw) = headers
        .get("x-should-retry")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
    else {
        return false;
    };
    raw.eq_ignore_ascii_case("false") || raw == "0"
}

/// Extracts `upstream_request_id` from standard provider trace headers.
#[must_use]
pub fn extract_upstream_request_id(headers: &HeaderMap) -> Option<String> {
    for name in [
        "x-request-id",
        "request-id",
        "anthropic-request-id",
        "x-goog-request-id",
        "cf-ray",
    ] {
        if let Some(val) = headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(val.to_string());
        }
    }
    None
}

/// Classifies an upstream HTTP error status and response body into retryability, stable error
/// code, and actionable remediation guidance.
#[must_use]
pub fn classify_http_error(status: u16, body: &str, headers: &HeaderMap) -> ErrorClassification {
    let lower = body.to_ascii_lowercase();
    let forbidden_by_header = header_forbids_retry(headers);

    if is_quota_exhausted_body(&lower) {
        return ErrorClassification {
            retryable: false,
            error_code: "insufficient_quota",
            remediation: "Account balance or quota is exhausted; check provider billing and credits.",
        };
    }

    match status {
        401 | 403 => ErrorClassification {
            retryable: false,
            error_code: "auth_failed",
            remediation: "Verify the API key is valid and has permission for this endpoint.",
        },
        404 => {
            if lower.contains("model") {
                ErrorClassification {
                    retryable: false,
                    error_code: "model_not_found",
                    remediation: "Check that the configured model ID exists on this provider.",
                }
            } else {
                ErrorClassification {
                    retryable: false,
                    error_code: "endpoint_not_found",
                    remediation: "Verify the base URL and protocol kind (e.g. OpenAI Compatible vs Responses).",
                }
            }
        }
        400 | 402 | 422 => {
            if lower.contains("model")
                && (lower.contains("not found") || lower.contains("does not exist"))
            {
                ErrorClassification {
                    retryable: false,
                    error_code: "model_not_found",
                    remediation: "Check that the configured model ID exists on this provider.",
                }
            } else {
                ErrorClassification {
                    retryable: false,
                    error_code: "bad_request",
                    remediation: "Check model parameters, custom extra_body, or protocol compatibility.",
                }
            }
        }
        408 => ErrorClassification {
            retryable: !forbidden_by_header,
            error_code: "timeout",
            remediation: "Upstream timed out; retry or verify network latency to the provider.",
        },
        429 => ErrorClassification {
            retryable: !forbidden_by_header,
            error_code: "rate_limited",
            remediation: "Rate limit hit; wait briefly or switch to a backup provider/model.",
        },
        500 | 502 | 503 | 504 | 529 => ErrorClassification {
            retryable: !forbidden_by_header,
            error_code: "upstream_unavailable",
            remediation: "Upstream service is temporarily unavailable or overloaded; retry shortly.",
        },
        _ => ErrorClassification {
            retryable: false,
            error_code: "upstream_error",
            remediation: "Inspect the HTTP status and provider logs for details.",
        },
    }
}

/// Parses `retry-after-ms` (priority 1) or `retry-after` (priority 2, seconds or HTTP-date),
/// clamped to `MAX_RETRY_DELAY` (60s).
#[must_use]
pub fn parse_retry_after(headers: &HeaderMap) -> Option<Duration> {
    if let Some(ms_raw) = headers
        .get("retry-after-ms")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        && let Ok(ms) = ms_raw.parse::<u64>()
    {
        return Some(Duration::from_millis(ms).min(MAX_RETRY_DELAY));
    }

    let raw = headers
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)?;

    if let Ok(secs) = raw.parse::<u64>() {
        return Some(Duration::from_secs(secs).min(MAX_RETRY_DELAY));
    }
    if let Ok(secs_f) = raw.parse::<f64>()
        && secs_f.is_finite()
        && secs_f >= 0.0
    {
        return Some(Duration::from_secs_f64(secs_f).min(MAX_RETRY_DELAY));
    }
    if let Ok(dt) = chrono::DateTime::parse_from_rfc2822(raw) {
        let now = chrono::Utc::now();
        let diff = dt.with_timezone(&chrono::Utc).signed_duration_since(now);
        let secs = diff.num_milliseconds().max(0) as u64;
        return Some(Duration::from_millis(secs).min(MAX_RETRY_DELAY));
    }

    None
}

/// Computes the retry delay for `attempt` (1-indexed retry count) using `retry_after` if present
/// or exponential backoff `base_delay * 2^(attempt-1)`, plus positive jitter in
/// `[0, min(20% of base, 5s)]`, capped at `policy.max_delay`.
#[must_use]
pub fn compute_backoff_delay(
    policy: RetryPolicy,
    attempt: u32,
    retry_after: Option<Duration>,
    jitter_unit: f64,
) -> Duration {
    let base = match retry_after {
        Some(ra) => ra.min(policy.max_delay),
        None => {
            let exp = attempt.saturating_sub(1).min(10);
            let mult = 1_u32.checked_shl(exp).unwrap_or(u32::MAX);
            policy.base_delay.saturating_mul(mult).min(policy.max_delay)
        }
    };

    let clamped_unit = if jitter_unit.is_finite() {
        jitter_unit.clamp(0.0, 1.0)
    } else {
        0.0
    };
    let max_jitter_ms = ((base.as_millis() as f64) * 0.20).min(MAX_JITTER_DELAY.as_millis() as f64);
    let jitter_ms = (max_jitter_ms * clamped_unit).round() as u64;

    base.saturating_add(Duration::from_millis(jitter_ms))
        .min(policy.max_delay)
}

/// Lightweight deterministic-enough positive jitter fraction in `[0.0, 1.0]` without external RNG.
#[must_use]
pub fn sample_jitter_unit(attempt: u32) -> f64 {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0_u128, |d| d.subsec_nanos() as u128);
    let mixed = nanos
        .wrapping_mul(6_364_136_223_846_793_005)
        .wrapping_add(u128::from(attempt).wrapping_mul(1_442_695_040_888_963_407));
    ((mixed >> 16) % 1000) as f64 / 1000.0
}

/// Sleeps for `delay` unless `cancel` is triggered first. Returns `true` if the full delay elapsed,
/// or `false` if cancelled immediately.
pub async fn sleep_with_cancel(delay: Duration, cancel: &CancellationToken) -> bool {
    tokio::select! {
        biased;
        () = cancel.cancelled() => false,
        () = tokio::time::sleep(delay) => true,
    }
}

/// Inspects an SSE `data:` JSON payload for an inline error frame (HTTP 200 SSE error frame)
/// across OpenAI Chat, OpenAI Responses, Anthropic, and Gemini formats.
#[must_use]
pub fn detect_sse_error_frame(payload: &str) -> Option<SseErrorFrame> {
    let value: Value = serde_json::from_str(payload).ok()?;

    // OpenAI / Gemini top-level `{ "error": { ... } }` or Anthropic `{ "type": "error", "error": { ... } }`
    let err_obj = if let Some(err) = value.get("error").filter(|v| !v.is_null()) {
        Some(err)
    } else if value.get("type").and_then(Value::as_str) == Some("response.failed") {
        value
            .get("response")
            .and_then(|r| r.get("error"))
            .filter(|v| !v.is_null())
    } else {
        None
    }?;

    let msg = err_obj
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| err_obj.as_str())
        .unwrap_or("upstream SSE error frame")
        .to_string();
    let err_type = err_obj
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_ascii_lowercase();
    let err_code_raw = err_obj
        .get("code")
        .and_then(|c| {
            c.as_str()
                .map(str::to_string)
                .or_else(|| c.as_i64().map(|n| n.to_string()))
        })
        .unwrap_or_default()
        .to_ascii_lowercase();
    let combined = format!("{err_type} {err_code_raw} {}", msg.to_ascii_lowercase());

    if is_quota_exhausted_body(&combined) {
        return Some(SseErrorFrame {
            message: msg,
            error_code: "insufficient_quota",
            retryable: false,
        });
    }
    if combined.contains("auth")
        || combined.contains("invalid_api_key")
        || combined.contains("permission")
    {
        return Some(SseErrorFrame {
            message: msg,
            error_code: "auth_failed",
            retryable: false,
        });
    }
    if combined.contains("model_not_found")
        || (combined.contains("model") && combined.contains("not found"))
    {
        return Some(SseErrorFrame {
            message: msg,
            error_code: "model_not_found",
            retryable: false,
        });
    }
    if combined.contains("rate_limit")
        || combined.contains("429")
        || combined.contains("too many requests")
        || combined.contains("throttl")
    {
        return Some(SseErrorFrame {
            message: msg,
            error_code: "rate_limited",
            retryable: true,
        });
    }
    if combined.contains("overloaded")
        || combined.contains("server_error")
        || combined.contains("internal")
        || combined.contains("unavailable")
        || combined.contains("529")
        || combined.contains("503")
        || combined.contains("502")
        || combined.contains("500")
        || combined.contains("timeout")
    {
        return Some(SseErrorFrame {
            message: msg,
            error_code: "upstream_unavailable",
            retryable: true,
        });
    }

    Some(SseErrorFrame {
        message: msg,
        error_code: "sse_error",
        retryable: false,
    })
}

fn is_quota_exhausted_body(lower: &str) -> bool {
    lower.contains("insufficient_quota")
        || lower.contains("quota_exceeded")
        || lower.contains("billing_hard_limit_reached")
        || lower.contains("credit_balance_too_low")
        || lower.contains("exceeded your current quota")
}

#[cfg(test)]
mod tests {
    use reqwest::header::{HeaderName, HeaderValue};

    use super::*;

    fn headers_with(pairs: &[(&str, &str)]) -> HeaderMap {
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
    fn classifies_transient_vs_terminal_and_respects_x_should_retry() {
        let empty = HeaderMap::new();
        assert!(classify_http_error(429, "rate limit exceeded", &empty).retryable);
        assert_eq!(
            classify_http_error(429, "rate limit exceeded", &empty).error_code,
            "rate_limited"
        );
        assert!(
            !classify_http_error(429, r#"{"error":{"code":"insufficient_quota"}}"#, &empty)
                .retryable
        );
        assert_eq!(
            classify_http_error(429, r#"{"error":{"code":"insufficient_quota"}}"#, &empty)
                .error_code,
            "insufficient_quota"
        );
        assert!(classify_http_error(529, "overloaded", &empty).retryable);
        assert!(classify_http_error(408, "timeout", &empty).retryable);
        assert!(!classify_http_error(400, "bad request", &empty).retryable);
        assert!(!classify_http_error(401, "invalid key", &empty).retryable);
        assert!(!classify_http_error(404, "model not found", &empty).retryable);

        let no_retry = headers_with(&[("x-should-retry", "false")]);
        assert!(!classify_http_error(429, "rate limit", &no_retry).retryable);
        let no_retry_zero = headers_with(&[("x-should-retry", "0")]);
        assert!(!classify_http_error(503, "unavailable", &no_retry_zero).retryable);
    }

    #[test]
    fn parses_retry_after_ms_and_seconds_with_60s_cap() {
        let h_ms = headers_with(&[("retry-after-ms", "1500"), ("retry-after", "10")]);
        assert_eq!(parse_retry_after(&h_ms), Some(Duration::from_millis(1500)));

        let h_sec = headers_with(&[("retry-after", "12")]);
        assert_eq!(parse_retry_after(&h_sec), Some(Duration::from_secs(12)));

        let h_huge = headers_with(&[("retry-after", "999")]);
        assert_eq!(parse_retry_after(&h_huge), Some(Duration::from_secs(60)));
    }

    #[test]
    fn computes_positive_jitter_bounded_by_20pct_and_5s() {
        let policy = RetryPolicy::default();
        // Base 10s -> 20% is 2s, full jitter = 12s
        let d1 = compute_backoff_delay(policy, 1, Some(Duration::from_secs(10)), 1.0);
        assert_eq!(d1, Duration::from_secs(12));

        // Base 40s -> 20% is 8s, capped at 5s -> 45s
        let d2 = compute_backoff_delay(policy, 1, Some(Duration::from_secs(40)), 1.0);
        assert_eq!(d2, Duration::from_secs(45));

        // Base 58s -> total capped at 60s
        let d3 = compute_backoff_delay(policy, 1, Some(Duration::from_secs(58)), 1.0);
        assert_eq!(d3, Duration::from_secs(60));
    }

    #[test]
    fn detects_http_200_sse_error_frames() {
        let overloaded =
            r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#;
        let parsed = detect_sse_error_frame(overloaded);
        assert!(
            parsed
                .as_ref()
                .is_some_and(|e| e.retryable && e.error_code == "upstream_unavailable")
        );

        let quota = r#"{"error":{"code":"insufficient_quota","message":"No credits left"}}"#;
        let parsed_q = detect_sse_error_frame(quota);
        assert!(
            parsed_q
                .as_ref()
                .is_some_and(|e| !e.retryable && e.error_code == "insufficient_quota")
        );

        let normal = r#"{"choices":[{"delta":{"content":"hello"}}]}"#;
        assert!(detect_sse_error_frame(normal).is_none());
    }

    #[tokio::test]
    async fn cancellation_token_interrupts_backoff_immediately() {
        let cancel = CancellationToken::new();
        let trigger = cancel.clone();
        let start = std::time::Instant::now();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            trigger.cancel();
        });
        let completed = sleep_with_cancel(Duration::from_secs(30), &cancel).await;
        assert!(!completed);
        assert!(start.elapsed() < Duration::from_millis(100));
    }
}
