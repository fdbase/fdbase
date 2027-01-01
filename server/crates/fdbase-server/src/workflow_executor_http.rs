//! SSRF-guarded outbound `HttpRequest` and bounded `Delay` workflow step executors.

use std::time::Duration;

use fdbase_mod_workflows::WorkflowStepExecContext;
use fdbase_platform::netsec::{
    build_safe_http_client, resolve_and_validate_outbound_url, validate_outbound_url,
};
use fdbase_proto::AppError;
use reqwest::Method;
use reqwest::header::{CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use serde_json::{Map, Value, json};

/// Default outbound HTTP request timeout in seconds for `HttpRequest` steps.
pub const DEFAULT_HTTP_TIMEOUT_SECS: u64 = 15;
/// Hard ceiling on outbound HTTP request timeout in seconds.
pub const MAX_HTTP_TIMEOUT_SECS: u64 = 60;
/// Default max response body bytes captured from `HttpRequest` steps (256 KiB).
pub const DEFAULT_HTTP_MAX_RESPONSE_BYTES: usize = 256 * 1024;
/// Hard cap on captured `HttpRequest` response body size (1 MiB).
pub const MAX_HTTP_RESPONSE_BYTES: usize = 1024 * 1024;
/// Hard cap on bounded `Delay` step duration (60 seconds) so requests/tasks cannot hang indefinitely.
pub const MAX_WORKFLOW_DELAY_SECS: u64 = 60;

pub(super) async fn execute_http_request(ctx: &WorkflowStepExecContext) -> Result<Value, AppError> {
    let cfg = &ctx.resolved_config;
    let raw_url = cfg
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest("http_request step requires a non-empty 'url' string".into())
        })?;

    // Strict SSRF validation: disallow non-http(s), loopback, RFC1918, link-local,
    // cloud metadata IPs (`169.254.169.254`, etc.), and private DNS resolutions.
    let validated_url = validate_outbound_url(raw_url, false)?;
    let _ = resolve_and_validate_outbound_url(validated_url.as_str(), false).await?;

    let method_raw = cfg
        .get("method")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("GET")
        .to_ascii_uppercase();
    let method = parse_allowed_http_method(&method_raw)?;

    let timeout_secs = cfg
        .get("timeout_secs")
        .and_then(Value::as_u64)
        .or(ctx.step.timeout_secs)
        .unwrap_or(DEFAULT_HTTP_TIMEOUT_SECS)
        .clamp(1, MAX_HTTP_TIMEOUT_SECS);
    let max_bytes = cfg
        .get("max_response_bytes")
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .unwrap_or(DEFAULT_HTTP_MAX_RESPONSE_BYTES)
        .clamp(1024, MAX_HTTP_RESPONSE_BYTES);
    let fail_on_status = cfg
        .get("fail_on_status")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let headers = parse_request_headers(cfg.get("headers"))?;
    let client = build_safe_http_client(false, Duration::from_secs(timeout_secs))?;

    let mut req_builder = client
        .request(method.clone(), validated_url.clone())
        .headers(headers);
    if let Some(body_val) = cfg.get("body")
        && !body_val.is_null()
    {
        match body_val {
            Value::String(text) => {
                req_builder = req_builder.body(text.clone());
            }
            other => {
                req_builder = req_builder.json(other);
            }
        }
    }

    let mut resp = tokio::select! {
        () = ctx.cancel.cancelled() => {
            return Err(AppError::Conflict("http_request step cancelled".into()));
        }
        sent = req_builder.send() => {
            sent.map_err(|err| {
                if fdbase_platform::webhooks::is_ssrf_redirect_error(&err) {
                    AppError::Forbidden(format!("SSRF redirect blocked: {err}"))
                } else {
                    AppError::Internal(format!("outbound HTTP request failed: {err}"))
                }
            })?
        }
    };

    let status = resp.status();
    let content_type = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut resp_headers = Map::new();
    for (name, val) in resp.headers() {
        if let Ok(text) = val.to_str() {
            resp_headers.insert(name.as_str().to_string(), Value::String(text.to_string()));
        }
    }

    let mut body_bytes = Vec::new();
    let mut truncated = false;
    while let Some(chunk) = tokio::select! {
        () = ctx.cancel.cancelled() => {
            return Err(AppError::Conflict("http_request response stream cancelled".into()));
        }
        next = resp.chunk() => {
            next.map_err(|err| AppError::Internal(format!("failed reading HTTP response body: {err}")))?
        }
    } {
        let remaining = max_bytes.saturating_sub(body_bytes.len());
        if chunk.len() > remaining {
            body_bytes.extend_from_slice(&chunk[..remaining]);
            truncated = true;
            break;
        }
        body_bytes.extend_from_slice(&chunk);
    }

    let body_text = String::from_utf8_lossy(&body_bytes).into_owned();
    let body_value = if !truncated && content_type.contains("application/json") {
        serde_json::from_str::<Value>(&body_text).unwrap_or(Value::String(body_text))
    } else {
        Value::String(body_text)
    };

    if fail_on_status && !status.is_success() {
        return Err(AppError::Internal(format!(
            "http_request to '{}' returned HTTP {}",
            validated_url,
            status.as_u16()
        )));
    }

    Ok(json!({
        "executed": true,
        "method": method.as_str(),
        "url": validated_url.as_str(),
        "status": status.as_u16(),
        "ok": status.is_success(),
        "headers": Value::Object(resp_headers),
        "body": body_value,
        "bytes_read": body_bytes.len(),
        "truncated": truncated,
    }))
}

pub(super) async fn execute_delay(ctx: &WorkflowStepExecContext) -> Result<Value, AppError> {
    let cfg = &ctx.resolved_config;
    let requested_ms = if let Some(ms) = cfg
        .get("ms")
        .or_else(|| cfg.get("duration_ms"))
        .and_then(Value::as_u64)
    {
        ms
    } else {
        let secs = cfg
            .get("seconds")
            .or_else(|| cfg.get("duration_secs"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        secs.saturating_mul(1000)
    };

    let max_ms = MAX_WORKFLOW_DELAY_SECS.saturating_mul(1000);
    let capped = requested_ms > max_ms;
    let actual_ms = requested_ms.min(max_ms);

    if actual_ms > 0 {
        tokio::select! {
            () = ctx.cancel.cancelled() => {
                return Err(AppError::Conflict("workflow delay step cancelled".into()));
            }
            () = tokio::time::sleep(Duration::from_millis(actual_ms)) => {}
        }
    }

    Ok(json!({
        "delayed": true,
        "requested_ms": requested_ms,
        "actual_ms": actual_ms,
        "capped": capped,
    }))
}

pub(super) fn parse_allowed_http_method(raw: &str) -> Result<Method, AppError> {
    match raw {
        "GET" => Ok(Method::GET),
        "POST" => Ok(Method::POST),
        "PUT" => Ok(Method::PUT),
        "PATCH" => Ok(Method::PATCH),
        "DELETE" => Ok(Method::DELETE),
        "HEAD" => Ok(Method::HEAD),
        other => Err(AppError::BadRequest(format!(
            "unsupported http_request method '{other}'"
        ))),
    }
}

fn parse_request_headers(raw: Option<&Value>) -> Result<HeaderMap, AppError> {
    let mut headers = HeaderMap::new();
    let Some(val) = raw else {
        return Ok(headers);
    };
    if val.is_null() {
        return Ok(headers);
    }
    let Some(obj) = val.as_object() else {
        return Err(AppError::BadRequest(
            "http_request 'headers' must be a JSON object of string key/values".into(),
        ));
    };
    for (k, v) in obj {
        let Some(v_str) = v.as_str() else {
            return Err(AppError::BadRequest(format!(
                "http_request header '{k}' value must be a string"
            )));
        };
        let name = HeaderName::from_bytes(k.trim().as_bytes()).map_err(|err| {
            AppError::BadRequest(format!("invalid http_request header name '{k}': {err}"))
        })?;
        let value = HeaderValue::from_str(v_str).map_err(|err| {
            AppError::BadRequest(format!(
                "invalid http_request header value for '{k}': {err}"
            ))
        })?;
        headers.insert(name, value);
    }
    Ok(headers)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn http_method_and_ssrf_validation_reject_unsafe_targets() {
        assert!(parse_allowed_http_method("GET").is_ok());
        assert!(parse_allowed_http_method("POST").is_ok());
        assert!(parse_allowed_http_method("TRACE").is_err());

        for blocked in [
            "http://169.254.169.254/latest/meta-data/",
            "http://127.0.0.1:8080/healthz",
            "http://10.0.0.1/secret",
            "http://192.168.1.1/admin",
            "file:///etc/passwd",
        ] {
            assert!(
                validate_outbound_url(blocked, false).is_err(),
                "expected '{blocked}' to be rejected by SSRF guard"
            );
        }
    }
}
