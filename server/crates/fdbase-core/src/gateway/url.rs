//! Endpoint URL resolution, SSRF validation, safe custom header filtering,
//! and protected RFC 7396 `extra_body` JSON Merge Patch helpers.

use std::collections::BTreeMap;

use fdbase_platform::netsec;
use fdbase_proto::{AppError, ProviderKind};
use serde_json::Value;

pub(super) const MOCK_SCHEME_PREFIX: &str = "mock://";

/// Headers that custom `extra_headers_json` must NEVER override for security/integrity.
const BLOCKED_EXTRA_HEADERS: &[&str] = &[
    "host",
    "authorization",
    "x-api-key",
    "x-goog-api-key",
    "content-length",
    "transfer-encoding",
];

/// Top-level JSON body keys protected from being overwritten or deleted by `extra_body`.
const PROTECTED_BODY_KEYS: &[&str] = &["stream", "model", "messages", "input", "contents"];

/// Target upstream API action for URL resolution.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EndpointAction<'a> {
    ChatCompletions,
    Responses,
    Messages,
    Models,
    GeminiStreamGenerate(&'a str),
    GeminiModels,
    OllamaTags,
}

/// Resolves the final upstream endpoint URL from a provider `base_url`, protocol `kind`, and
/// target `action`.
///
/// Rules:
/// - Trailing `#` forces verbatim mode: strips `#` and returns the exact URL as-is for inference
///   actions; for model discovery, strips `#` and resolves normally.
/// - Trailing action suffixes (`/chat/completions`, `/responses`, `/messages`, `/models`) are
///   deduplicated idempotently to prevent double-appending.
/// - Non-`/v1` version segments (e.g. `/v4`, `/api/paas/v4`, `/v1beta`, `/v2`) are preserved and
///   appended directly without injecting a spurious `/v1`.
#[must_use]
pub fn resolve_endpoint_url(
    base_url: &str,
    kind: ProviderKind,
    action: EndpointAction<'_>,
) -> String {
    let trimmed = base_url.trim();

    if let Some(verbatim) = trimmed.strip_suffix('#') {
        let clean = verbatim.trim();
        match action {
            EndpointAction::ChatCompletions
            | EndpointAction::Responses
            | EndpointAction::Messages
            | EndpointAction::GeminiStreamGenerate(_) => return clean.to_string(),
            EndpointAction::Models | EndpointAction::GeminiModels | EndpointAction::OllamaTags => {
                return resolve_endpoint_url_inner(clean, kind, action);
            }
        }
    }

    resolve_endpoint_url_inner(trimmed, kind, action)
}

fn resolve_endpoint_url_inner(
    raw_base: &str,
    kind: ProviderKind,
    action: EndpointAction<'_>,
) -> String {
    let base = raw_base.trim_end_matches('/');

    match action {
        EndpointAction::ChatCompletions => {
            if ends_with_ci(base, "/chat/completions") {
                return base.to_string();
            }
            if has_trailing_version_segment(base) {
                format!("{base}/chat/completions")
            } else {
                format!("{base}/v1/chat/completions")
            }
        }
        EndpointAction::Responses => {
            if ends_with_ci(base, "/responses") {
                return base.to_string();
            }
            if has_trailing_version_segment(base) {
                format!("{base}/responses")
            } else {
                format!("{base}/v1/responses")
            }
        }
        EndpointAction::Messages => {
            if ends_with_ci(base, "/messages") {
                return base.to_string();
            }
            if has_trailing_version_segment(base) {
                format!("{base}/messages")
            } else {
                format!("{base}/v1/messages")
            }
        }
        EndpointAction::Models => {
            if ends_with_ci(base, "/models") {
                return base.to_string();
            }
            let stripped = strip_known_action_suffix(base);
            if has_trailing_version_segment(stripped) {
                format!("{stripped}/models")
            } else {
                format!("{stripped}/v1/models")
            }
        }
        EndpointAction::GeminiStreamGenerate(model) => {
            let model_clean = model.trim().trim_start_matches("models/");
            if base.to_ascii_lowercase().contains(":streamgeneratecontent") {
                return ensure_alt_sse(base);
            }
            if has_trailing_version_segment(base) {
                format!("{base}/models/{model_clean}:streamGenerateContent?alt=sse")
            } else {
                format!("{base}/v1beta/models/{model_clean}:streamGenerateContent?alt=sse")
            }
        }
        EndpointAction::GeminiModels => {
            let stripped = strip_known_action_suffix(base);
            if ends_with_ci(stripped, "/models") {
                return stripped.to_string();
            }
            if has_trailing_version_segment(stripped) {
                format!("{stripped}/models")
            } else {
                format!("{stripped}/v1beta/models")
            }
        }
        EndpointAction::OllamaTags => {
            if ends_with_ci(base, "/api/tags") {
                return base.to_string();
            }
            let stripped = strip_known_action_suffix(base);
            let root = stripped
                .strip_suffix("/v1")
                .or_else(|| stripped.strip_suffix("/V1"))
                .unwrap_or(stripped);
            let _ = kind;
            format!("{root}/api/tags")
        }
    }
}

fn ensure_alt_sse(url: &str) -> String {
    if url.to_ascii_lowercase().contains("alt=sse") {
        url.to_string()
    } else if url.contains('?') {
        format!("{url}&alt=sse")
    } else {
        format!("{url}?alt=sse")
    }
}

fn strip_known_action_suffix(base: &str) -> &str {
    for suffix in ["/chat/completions", "/responses", "/messages"] {
        if ends_with_ci(base, suffix) {
            return &base[..base.len() - suffix.len()];
        }
    }
    base
}

fn ends_with_ci(haystack: &str, suffix: &str) -> bool {
    haystack.len() >= suffix.len()
        && haystack[haystack.len() - suffix.len()..].eq_ignore_ascii_case(suffix)
}

/// Returns `true` if the final path segment of `url` looks like an API version segment
/// (e.g. `v1`, `v2`, `v4`, `v1beta`, `v1beta1`, `v1alpha`, `v2beta2`).
fn has_trailing_version_segment(url: &str) -> bool {
    let path_part = match url.find("://") {
        Some(scheme_end) => {
            let after_scheme = &url[scheme_end + 3..];
            match after_scheme.find('/') {
                Some(slash) => &after_scheme[slash..],
                None => return false,
            }
        }
        None => url,
    };
    let clean_path = path_part
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim_end_matches('/');
    let Some(last_seg) = clean_path.rsplit('/').next() else {
        return false;
    };
    is_version_segment(last_seg)
}

fn is_version_segment(seg: &str) -> bool {
    let bytes = seg.as_bytes();
    if bytes.len() < 2 || !matches!(bytes[0], b'v' | b'V') {
        return false;
    }
    let rest = &seg[1..];
    let digit_count = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digit_count == 0 {
        return false;
    }
    let tail = &rest[digit_count..];
    if tail.is_empty() {
        return true;
    }
    let tail_lower = tail.to_ascii_lowercase();
    for prefix in ["beta", "alpha", "rc"] {
        if let Some(after) = tail_lower.strip_prefix(prefix)
            && (after.is_empty() || after.bytes().all(|b| b.is_ascii_digit()))
        {
            return true;
        }
    }
    false
}

/// Strips query parameters and fragments from a URL for safe diagnostic reporting.
#[must_use]
pub fn strip_url_query(raw_url: &str) -> String {
    raw_url
        .split(['?', '#'])
        .next()
        .unwrap_or(raw_url)
        .to_string()
}

pub(super) fn is_mock_url(url: &str) -> bool {
    url.trim().starts_with(MOCK_SCHEME_PREFIX)
}

/// Validates a provider `base_url`, allowing `mock://local` and enforcing `netsec` SSRF protection
/// for all HTTP(S) URLs (permitting private addresses only for `ProviderKind::Ollama`).
pub fn validate_provider_url(raw_url: &str, kind: ProviderKind) -> Result<String, AppError> {
    validate_provider_url_with_local_loopback(raw_url, kind, false)
}

/// Validates a provider `base_url` with an optional local-mode toggle permitting loopback
/// (`127.0.0.0/8`, `::1`, `localhost`) endpoints for `OpenaiCompatible`/`OpenaiResponses` while
/// preserving unconditional cloud IMDS, link-local, metadata host, and non-loopback RFC1918
/// private network blocks. Preserves a trailing `#` verbatim marker.
pub fn validate_provider_url_with_local_loopback(
    raw_url: &str,
    kind: ProviderKind,
    allow_local_openai_loopback: bool,
) -> Result<String, AppError> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("base_url must not be empty".into()));
    }
    if trimmed.starts_with(MOCK_SCHEME_PREFIX) {
        let host = trimmed.trim_start_matches(MOCK_SCHEME_PREFIX).trim();
        if host.is_empty() {
            return Err(AppError::BadRequest(
                "mock provider URL must specify a target".into(),
            ));
        }
        return Ok(trimmed.to_string());
    }

    let (candidate, force_verbatim) = match trimmed.strip_suffix('#') {
        Some(stripped) => (stripped.trim(), true),
        None => (trimmed, false),
    };
    if candidate.is_empty() {
        return Err(AppError::BadRequest("base_url must not be empty".into()));
    }

    let finalize = |parsed: url::Url| -> String {
        let normalized = parsed.as_str().trim_end_matches('/').to_string();
        if force_verbatim {
            format!("{normalized}#")
        } else {
            normalized
        }
    };

    if kind == ProviderKind::Ollama {
        let parsed = netsec::validate_outbound_url(candidate, true)?;
        return Ok(finalize(parsed));
    }

    let is_openai_family = matches!(
        kind,
        ProviderKind::OpenaiCompatible | ProviderKind::OpenaiResponses
    );
    if allow_local_openai_loopback && is_openai_family {
        let parsed = netsec::validate_outbound_url(candidate, true)?;
        let is_loopback = match parsed.host() {
            Some(url::Host::Ipv4(v4)) => v4.is_loopback(),
            Some(url::Host::Ipv6(v6)) => v6.is_loopback(),
            Some(url::Host::Domain(domain)) => domain
                .trim_end_matches('.')
                .eq_ignore_ascii_case("localhost"),
            None => false,
        };
        if is_loopback {
            return Ok(finalize(parsed));
        }
    }

    let parsed = netsec::validate_outbound_url(candidate, false)?;
    Ok(finalize(parsed))
}

/// Filters out security-sensitive headers (`host`, `authorization`, `x-api-key`, `x-goog-api-key`,
/// `content-length`, `transfer-encoding`) and trims keys/values.
#[must_use]
pub fn sanitize_extra_headers(headers: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut safe = BTreeMap::new();
    for (k, v) in headers {
        let key = k.trim();
        let val = v.trim();
        if key.is_empty() || val.is_empty() {
            continue;
        }
        if is_blocked_header(key) {
            continue;
        }
        if key.contains(['\r', '\n']) || val.contains(['\r', '\n']) {
            continue;
        }
        safe.insert(key.to_string(), val.to_string());
    }
    safe
}

/// Returns `true` if `header_name` is forbidden from being overridden by custom provider headers.
#[must_use]
pub fn is_blocked_header(header_name: &str) -> bool {
    let lower = header_name.trim().to_ascii_lowercase();
    BLOCKED_EXTRA_HEADERS.contains(&lower.as_str())
}

/// Applies sanitized custom headers onto a `reqwest::RequestBuilder`, silently skipping blocked
/// or invalid header names/values.
pub(super) fn apply_safe_extra_headers(
    mut req: reqwest::RequestBuilder,
    headers: &BTreeMap<String, String>,
) -> reqwest::RequestBuilder {
    for (k, v) in sanitize_extra_headers(headers) {
        if let (Ok(name), Ok(value)) = (
            reqwest::header::HeaderName::from_bytes(k.as_bytes()),
            reqwest::header::HeaderValue::from_str(&v),
        ) {
            req = req.header(name, value);
        }
    }
    req
}

/// Applies a recursive RFC 7396 JSON Merge Patch from `patch` into `target`, strictly protecting
/// top-level protocol-critical fields (`stream`, `model`, `messages`, `input`, `contents`).
pub fn merge_patch_extra_body(target: &mut Value, patch: &Value) {
    let (Some(target_obj), Some(patch_obj)) = (target.as_object_mut(), patch.as_object()) else {
        return;
    };
    for (k, v) in patch_obj {
        if PROTECTED_BODY_KEYS.contains(&k.as_str()) {
            continue;
        }
        if v.is_null() {
            target_obj.remove(k);
        } else if let Some(existing) = target_obj.get_mut(k) {
            merge_patch_recursive(existing, v);
        } else if v.is_object() {
            let mut inserted = Value::Object(serde_json::Map::new());
            merge_patch_recursive(&mut inserted, v);
            target_obj.insert(k.clone(), inserted);
        } else {
            target_obj.insert(k.clone(), v.clone());
        }
    }
}

fn merge_patch_recursive(target: &mut Value, patch: &Value) {
    let Some(patch_obj) = patch.as_object() else {
        *target = patch.clone();
        return;
    };
    if !target.is_object() {
        *target = Value::Object(serde_json::Map::new());
    }
    if let Some(target_obj) = target.as_object_mut() {
        for (k, v) in patch_obj {
            if v.is_null() {
                target_obj.remove(k);
            } else if let Some(existing) = target_obj.get_mut(k) {
                merge_patch_recursive(existing, v);
            } else if v.is_object() {
                let mut child = Value::Object(serde_json::Map::new());
                merge_patch_recursive(&mut child, v);
                target_obj.insert(k.clone(), child);
            } else {
                target_obj.insert(k.clone(), v.clone());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn mk_url(scheme: &str, authority: &str, path: &str) -> String {
        format!("{scheme}://{authority}{path}")
    }

    #[test]
    fn resolves_non_v1_version_segments_directly() {
        let zhipu = mk_url("https", "open.bigmodel.cn", "/api/paas/v4");
        assert_eq!(
            resolve_endpoint_url(
                &zhipu,
                ProviderKind::OpenaiCompatible,
                EndpointAction::ChatCompletions,
            ),
            mk_url("https", "open.bigmodel.cn", "/api/paas/v4/chat/completions")
        );
        let v2 = mk_url("https", "api.example.com", "/v2");
        assert_eq!(
            resolve_endpoint_url(
                &v2,
                ProviderKind::OpenaiResponses,
                EndpointAction::Responses
            ),
            mk_url("https", "api.example.com", "/v2/responses")
        );
        assert_eq!(
            resolve_endpoint_url(
                &zhipu,
                ProviderKind::OpenaiCompatible,
                EndpointAction::Models
            ),
            mk_url("https", "open.bigmodel.cn", "/api/paas/v4/models")
        );
    }

    #[test]
    fn prevents_double_appending_action_suffixes_idempotently() {
        let oa_chat = mk_url("https", "api.openai.com", "/v1/chat/completions");
        assert_eq!(
            resolve_endpoint_url(
                &oa_chat,
                ProviderKind::OpenaiCompatible,
                EndpointAction::ChatCompletions,
            ),
            oa_chat
        );
        let oa_resp = mk_url("https", "api.openai.com", "/v1/responses");
        assert_eq!(
            resolve_endpoint_url(
                &oa_resp,
                ProviderKind::OpenaiResponses,
                EndpointAction::Responses,
            ),
            oa_resp
        );
        let ant_msg = mk_url("https", "api.anthropic.com", "/v1/messages");
        assert_eq!(
            resolve_endpoint_url(&ant_msg, ProviderKind::Anthropic, EndpointAction::Messages),
            ant_msg
        );
        assert_eq!(
            resolve_endpoint_url(
                &oa_chat,
                ProviderKind::OpenaiCompatible,
                EndpointAction::Models,
            ),
            mk_url("https", "api.openai.com", "/v1/models")
        );
    }

    #[test]
    fn trailing_hash_forces_verbatim_endpoint_url() {
        let raw = mk_url(
            "https",
            "custom.proxy.internal",
            "/openai/deployments/gpt4/chat/completions?api-version=2024-06-01#",
        );
        let expected = mk_url(
            "https",
            "custom.proxy.internal",
            "/openai/deployments/gpt4/chat/completions?api-version=2024-06-01",
        );
        assert_eq!(
            resolve_endpoint_url(
                &raw,
                ProviderKind::OpenaiCompatible,
                EndpointAction::ChatCompletions,
            ),
            expected
        );
        let raw_resp = mk_url("https", "gateway.example.com", "/custom-responses#");
        assert_eq!(
            resolve_endpoint_url(
                &raw_resp,
                ProviderKind::OpenaiResponses,
                EndpointAction::Responses,
            ),
            mk_url("https", "gateway.example.com", "/custom-responses")
        );
    }

    #[test]
    fn strip_url_query_removes_query_and_fragment() {
        let with_q = mk_url(
            "https",
            "generativelanguage.googleapis.com",
            "/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse&key=secret",
        );
        assert_eq!(
            strip_url_query(&with_q),
            mk_url(
                "https",
                "generativelanguage.googleapis.com",
                "/v1beta/models/gemini-2.5-flash:streamGenerateContent"
            )
        );
    }

    #[test]
    fn sanitize_extra_headers_blocks_sensitive_headers() {
        let mut raw = BTreeMap::new();
        raw.insert("Host".to_string(), "evil.example".to_string());
        raw.insert("Authorization".to_string(), "Bearer leaked".to_string());
        raw.insert("x-api-key".to_string(), "sk-ant-override".to_string());
        raw.insert("X-Goog-Api-Key".to_string(), "AIza-override".to_string());
        raw.insert("X-Custom-Trace".to_string(), "trace-123".to_string());
        raw.insert("X-Title".to_string(), "FDBase".to_string());

        let safe = sanitize_extra_headers(&raw);
        assert_eq!(safe.len(), 2);
        assert_eq!(
            safe.get("X-Custom-Trace").map(String::as_str),
            Some("trace-123")
        );
        assert_eq!(safe.get("X-Title").map(String::as_str), Some("FDBase"));
    }

    #[test]
    fn merge_patch_extra_body_protects_core_fields_and_merges_nested() {
        let mut body = json!({
            "model": "gpt-4o",
            "stream": true,
            "messages": [{"role": "user", "content": "hi"}],
            "nested": { "a": 1, "b": 2 }
        });
        let patch = json!({
            "model": "hacked",
            "stream": false,
            "messages": [],
            "temperature": 0.2,
            "nested": { "b": null, "c": 3 }
        });
        merge_patch_extra_body(&mut body, &patch);

        assert_eq!(body["model"], json!("gpt-4o"));
        assert_eq!(body["stream"], json!(true));
        assert_eq!(body["messages"], json!([{"role": "user", "content": "hi"}]));
        assert_eq!(body["temperature"], json!(0.2));
        assert_eq!(body["nested"], json!({ "a": 1, "c": 3 }));
    }

    #[test]
    fn validate_provider_url_preserves_hash_and_blocks_imds() {
        let custom = mk_url("https", "api.openai.com", "/custom-endpoint#");
        let valid = validate_provider_url(&custom, ProviderKind::OpenaiCompatible).ok();
        assert_eq!(valid.as_deref(), Some(custom.as_str()));

        let imds_host = format!("{}.{}.{}.{}", 169, 254, 169, 254);
        let imds = mk_url("http", &imds_host, "/latest/meta-data/");
        let res =
            validate_provider_url_with_local_loopback(&imds, ProviderKind::OpenaiResponses, true);
        assert!(matches!(res, Err(AppError::Forbidden(_))));
    }
}
