//! Provider endpoint URL normalization, custom header & `extra_body` security sanitization,
//! multi-protocol request body builders (OpenAI Chat, OpenAI Responses, Anthropic, Gemini),
//! and upstream `/models` payload parsers.

use std::collections::{BTreeMap, HashSet};

use fdbase_proto::dto::gateway::FetchedModelInfo;
use fdbase_proto::{AppError, ProviderKind};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde_json::{Map, Value};

pub use super::request_builders::{
    build_anthropic_request_body, build_gemini_request_body, build_minimal_probe_body,
    build_openai_request_body, build_openai_responses_request_body,
};

/// Target upstream operation used to resolve a provider endpoint URL.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EndpointAction {
    Chat,
    Models,
}

/// Headers that custom provider `extra_headers` must NEVER overwrite.
const FORBIDDEN_CUSTOM_HEADERS: &[&str] = &[
    "authorization",
    "proxy-authorization",
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "keep-alive",
    "te",
    "trailer",
    "upgrade",
    "x-api-key",
    "x-goog-api-key",
    "cookie",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-real-ip",
];

/// Top-level JSON body fields protected from `extra_body` Merge Patch overrides.
const PROTECTED_EXTRA_BODY_KEYS: &[&str] = &[
    "model",
    "stream",
    "messages",
    "contents",
    "input",
    "system",
    "systemInstruction",
    "instructions",
    "tools",
    "tool_choice",
];

/// Returns `true` when `name` is a security- or transport-sensitive header forbidden in
/// user-configured `extra_headers`.
#[must_use]
pub fn is_forbidden_custom_header(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    FORBIDDEN_CUSTOM_HEADERS.contains(&lower.as_str())
}

/// Validates and normalizes custom headers, rejecting forbidden auth/transport headers and
/// invalid HTTP header characters.
pub fn validate_custom_headers(
    raw: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>, AppError> {
    let mut cleaned = BTreeMap::new();
    for (k, v) in raw {
        let key = k.trim();
        if key.is_empty() {
            return Err(AppError::BadRequest(
                "custom header name must not be empty".into(),
            ));
        }
        if is_forbidden_custom_header(key) {
            return Err(AppError::BadRequest(format!(
                "custom header '{key}' is forbidden for security or transport safety"
            )));
        }
        if key.contains('\r') || key.contains('\n') || key.contains('\0') {
            return Err(AppError::BadRequest(format!(
                "custom header '{key}' contains illegal control characters"
            )));
        }
        let val = v.trim();
        if val.contains('\r') || val.contains('\n') || val.contains('\0') {
            return Err(AppError::BadRequest(format!(
                "custom header '{key}' value contains illegal control characters"
            )));
        }
        HeaderName::from_bytes(key.as_bytes()).map_err(|err| {
            AppError::BadRequest(format!("invalid custom header name '{key}': {err}"))
        })?;
        HeaderValue::from_str(val).map_err(|err| {
            AppError::BadRequest(format!("invalid custom header value for '{key}': {err}"))
        })?;
        cleaned.insert(key.to_string(), val.to_string());
    }
    Ok(cleaned)
}

/// Builds a sanitized [`HeaderMap`] from stored provider `extra_headers`, re-enforcing the
/// forbidden-header blocklist defensively at request time.
#[must_use]
pub fn build_safe_custom_headers(raw: &BTreeMap<String, String>) -> HeaderMap {
    let mut map = HeaderMap::new();
    for (k, v) in raw {
        let key = k.trim();
        if key.is_empty() || is_forbidden_custom_header(key) {
            continue;
        }
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(key.as_bytes()),
            HeaderValue::from_str(v.trim()),
        ) {
            map.insert(name, val);
        }
    }
    map
}

/// Validates and prunes sparse per-model override configurations.
pub fn validate_model_overrides(
    raw: BTreeMap<String, fdbase_proto::dto::gateway::ModelOverrideConfig>,
) -> Result<BTreeMap<String, fdbase_proto::dto::gateway::ModelOverrideConfig>, AppError> {
    let mut cleaned = BTreeMap::new();
    for (model_id, mut cfg) in raw {
        let key = model_id.trim();
        if key.is_empty() {
            continue;
        }
        if let Some(extra) = cfg.extra_body.take() {
            let validated = validate_extra_body(&extra)?;
            if validated.as_object().is_some_and(|m| !m.is_empty()) {
                cfg.extra_body = Some(validated);
            }
        }
        if !cfg.is_empty() {
            cleaned.insert(key.to_string(), cfg);
        }
    }
    Ok(cleaned)
}

/// Validates an optional `extra_body` JSON payload (must be a JSON object or null).
pub fn validate_extra_body(val: &Value) -> Result<Value, AppError> {
    if val.is_null() {
        return Ok(Value::Object(Map::new()));
    }
    let Some(obj) = val.as_object() else {
        return Err(AppError::BadRequest(
            "extra_body must be a JSON object".into(),
        ));
    };
    for key in obj.keys() {
        if PROTECTED_EXTRA_BODY_KEYS.contains(&key.as_str()) {
            return Err(AppError::BadRequest(format!(
                "extra_body cannot overwrite protected top-level field '{key}'"
            )));
        }
    }
    Ok(val.clone())
}

/// Applies RFC 7396 recursive Merge Patch from `patch` into `target`, silently skipping any
/// protected top-level protocol fields (`model`, `stream`, `messages`, etc.).
pub fn merge_extra_body(target: &mut Value, patch: &Value) {
    let (Some(target_obj), Some(patch_obj)) = (target.as_object_mut(), patch.as_object()) else {
        return;
    };
    for (k, v) in patch_obj {
        if PROTECTED_EXTRA_BODY_KEYS.contains(&k.as_str()) {
            continue;
        }
        if v.is_null() {
            target_obj.remove(k);
        } else if let Some(existing) = target_obj.get_mut(k) {
            if existing.is_object() && v.is_object() {
                recursive_merge_patch(existing, v);
            } else {
                *existing = v.clone();
            }
        } else {
            target_obj.insert(k.clone(), v.clone());
        }
    }
}

fn recursive_merge_patch(target: &mut Value, patch: &Value) {
    let (Some(target_obj), Some(patch_obj)) = (target.as_object_mut(), patch.as_object()) else {
        *target = patch.clone();
        return;
    };
    for (k, v) in patch_obj {
        if v.is_null() {
            target_obj.remove(k);
        } else if let Some(existing) = target_obj.get_mut(k) {
            if existing.is_object() && v.is_object() {
                recursive_merge_patch(existing, v);
            } else {
                *existing = v.clone();
            }
        } else {
            target_obj.insert(k.clone(), v.clone());
        }
    }
}

/// Resolves the final upstream HTTP endpoint URL for a provider protocol and action:
/// - Preserves explicit version paths (`/api/paas/v4`, `/api/v3`, `/v1beta`, `/v2`, etc.)
///   without blindly injecting `/v1`.
/// - Honors trailing `#` as a force-verbatim escape hatch for custom chat endpoints.
/// - Idempotently avoids double-appending action suffixes (`/chat/completions`, `/responses`,
///   `/messages`, `/models`, `/api/tags`).
/// - Never embeds API keys in query strings (Gemini uses `x-goog-api-key`).
#[must_use]
pub fn resolve_endpoint_url(
    kind: ProviderKind,
    raw_base_url: &str,
    action: EndpointAction,
    model: Option<&str>,
) -> String {
    let trimmed = raw_base_url.trim();
    if let Some(forced) = trimmed.strip_suffix('#')
        && action == EndpointAction::Chat
    {
        return forced.trim_end_matches('/').to_string();
    }
    let clean = trimmed.trim_end_matches('#').trim_end_matches('/');

    match kind {
        ProviderKind::OpenaiCompatible => match action {
            EndpointAction::Chat => {
                resolve_versioned_action(clean, "/v1", "/chat/completions", &["/chat/completions"])
            }
            EndpointAction::Models => {
                let root = strip_known_action_suffix(
                    clean,
                    &["/chat/completions", "/responses", "/messages", "/models"],
                );
                resolve_versioned_action(root, "/v1", "/models", &["/models"])
            }
        },
        ProviderKind::OpenaiResponses => match action {
            EndpointAction::Chat => {
                resolve_versioned_action(clean, "/v1", "/responses", &["/responses"])
            }
            EndpointAction::Models => {
                let root = strip_known_action_suffix(
                    clean,
                    &["/responses", "/chat/completions", "/models"],
                );
                resolve_versioned_action(root, "/v1", "/models", &["/models"])
            }
        },
        ProviderKind::Anthropic => match action {
            EndpointAction::Chat => {
                resolve_versioned_action(clean, "/v1", "/messages", &["/messages"])
            }
            EndpointAction::Models => {
                let root = strip_known_action_suffix(clean, &["/messages", "/models"]);
                resolve_versioned_action(root, "/v1", "/models", &["/models"])
            }
        },
        ProviderKind::Ollama => match action {
            EndpointAction::Chat => {
                let root = strip_known_action_suffix(clean, &["/api/tags", "/api/chat"]);
                resolve_versioned_action(root, "/v1", "/chat/completions", &["/chat/completions"])
            }
            EndpointAction::Models => {
                if clean.ends_with("/api/tags") {
                    clean.to_string()
                } else {
                    let root = strip_known_action_suffix(
                        clean,
                        &["/v1/chat/completions", "/chat/completions", "/v1"],
                    );
                    format!("{root}/api/tags")
                }
            }
        },
        ProviderKind::Gemini => {
            let versioned_root = resolve_gemini_version_root(clean);
            match action {
                EndpointAction::Chat => {
                    let raw_model = model.unwrap_or("gemini-2.5-flash").trim();
                    let normalized_model = raw_model.strip_prefix("models/").unwrap_or(raw_model);
                    format!(
                        "{versioned_root}/models/{normalized_model}:streamGenerateContent?alt=sse"
                    )
                }
                EndpointAction::Models => format!("{versioned_root}/models"),
            }
        }
    }
}

/// Strips query strings, fragments, and embedded userinfo credentials from a URL for safe
/// diagnostic display (`ProviderTestResponse.resolved_url`).
#[must_use]
pub fn strip_url_query_and_credentials(raw: &str) -> String {
    let Ok(mut parsed) = url::Url::parse(raw) else {
        return raw.split('?').next().unwrap_or(raw).to_string();
    };
    parsed.set_query(None);
    parsed.set_fragment(None);
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    parsed.to_string()
}

fn resolve_versioned_action(
    clean_base: &str,
    default_version: &str,
    action_suffix: &str,
    idempotent_suffixes: &[&str],
) -> String {
    for suffix in idempotent_suffixes {
        if clean_base.ends_with(suffix) {
            return clean_base.to_string();
        }
    }
    if has_explicit_version_segment(clean_base) {
        format!("{clean_base}{action_suffix}")
    } else {
        format!("{clean_base}{default_version}{action_suffix}")
    }
}

fn resolve_gemini_version_root(clean_base: &str) -> String {
    let without_models = clean_base.strip_suffix("/models").unwrap_or(clean_base);
    if has_explicit_version_segment(without_models) {
        without_models.to_string()
    } else {
        format!("{without_models}/v1beta")
    }
}

fn strip_known_action_suffix<'a>(base: &'a str, suffixes: &[&str]) -> &'a str {
    for suffix in suffixes {
        if let Some(stripped) = base.strip_suffix(suffix) {
            return stripped.trim_end_matches('/');
        }
    }
    base
}

/// Returns `true` if the URL path already contains an explicit API version segment such as
/// `v1`, `v2`, `v3`, `v4`, `v1beta`, `v1alpha`, `v1beta2` (e.g., `/api/paas/v4`, `/api/v3`).
#[must_use]
pub fn has_explicit_version_segment(raw_url: &str) -> bool {
    let path = url::Url::parse(raw_url)
        .map(|u| u.path().to_string())
        .unwrap_or_else(|_| raw_url.to_string());
    path.split('/')
        .filter(|seg| !seg.is_empty())
        .any(is_version_segment)
}

fn is_version_segment(seg: &str) -> bool {
    let bytes = seg.as_bytes();
    if bytes.len() < 2 || (bytes[0] != b'v' && bytes[0] != b'V') {
        return false;
    }
    let rest = &seg[1..];
    let digit_len = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digit_len == 0 {
        return false;
    }
    let tail = &rest[digit_len..];
    if tail.is_empty() {
        return true;
    }
    let lower_tail = tail.to_ascii_lowercase();
    if let Some(after) = lower_tail
        .strip_prefix("beta")
        .or_else(|| lower_tail.strip_prefix("alpha"))
    {
        return after.is_empty() || after.bytes().all(|b| b.is_ascii_digit());
    }
    false
}

/// Parses upstream model listings across OpenAI/Anthropic (`data`), Gemini (`models` with
/// `models/` prefix), Ollama (`models`), and bare JSON arrays.
#[must_use]
pub fn parse_upstream_models_payload(payload: &Value) -> Vec<FetchedModelInfo> {
    let items: &[Value] = if let Some(arr) = payload.get("data").and_then(Value::as_array) {
        arr.as_slice()
    } else if let Some(arr) = payload.get("models").and_then(Value::as_array) {
        arr.as_slice()
    } else if let Some(arr) = payload.as_array() {
        arr.as_slice()
    } else {
        &[]
    };

    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(items.len());

    for item in items {
        let info = if let Some(raw_id) = item.as_str() {
            let id = normalize_fetched_model_id(raw_id);
            if id.is_empty() {
                continue;
            }
            FetchedModelInfo {
                id,
                display_name: None,
                owned_by: None,
                context_window: None,
            }
        } else if let Some(obj) = item.as_object() {
            let raw_id = obj
                .get("id")
                .or_else(|| obj.get("name"))
                .or_else(|| obj.get("model"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let id = normalize_fetched_model_id(raw_id);
            if id.is_empty() {
                continue;
            }
            let display_name = obj
                .get("display_name")
                .or_else(|| obj.get("displayName"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let owned_by = obj
                .get("owned_by")
                .or_else(|| obj.get("ownedBy"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let context_window = obj
                .get("context_window")
                .or_else(|| obj.get("context_length"))
                .or_else(|| obj.get("inputTokenLimit"))
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok());

            FetchedModelInfo {
                id,
                display_name,
                owned_by,
                context_window,
            }
        } else {
            continue;
        };

        if seen.insert(info.id.clone()) {
            out.push(info);
        }
    }

    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

fn normalize_fetched_model_id(raw: &str) -> String {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix("models/")
        .unwrap_or(trimmed)
        .to_string()
}

#[cfg(test)]
mod tests {
    use fdbase_proto::dto::ext::{ToolDescriptor, ToolRiskLevel};
    use serde_json::json;

    use super::*;
    use crate::gateway::{GatewayChatMessage, ReasoningEffort, ToolCallRequest};

    #[test]
    fn resolves_endpoint_urls_preserving_non_v1_versions_and_idempotent_suffixes() {
        // OpenAI compatible: default /v1, explicit /v4, explicit /v3, idempotent suffix, forced #
        assert_eq!(
            resolve_endpoint_url(
                ProviderKind::OpenaiCompatible,
                "https://api.openai.com",
                EndpointAction::Chat,
                None
            ),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            resolve_endpoint_url(
                ProviderKind::OpenaiCompatible,
                "https://open.bigmodel.cn/api/paas/v4",
                EndpointAction::Chat,
                None
            ),
            "https://open.bigmodel.cn/api/paas/v4/chat/completions"
        );
        assert_eq!(
            resolve_endpoint_url(
                ProviderKind::OpenaiCompatible,
                "https://open.bigmodel.cn/api/paas/v4/chat/completions",
                EndpointAction::Chat,
                None
            ),
            "https://open.bigmodel.cn/api/paas/v4/chat/completions"
        );
        assert_eq!(
            resolve_endpoint_url(
                ProviderKind::OpenaiCompatible,
                "https://ark.cn-beijing.volces.com/api/v3",
                EndpointAction::Chat,
                None
            ),
            "https://ark.cn-beijing.volces.com/api/v3/chat/completions"
        );
        assert_eq!(
            resolve_endpoint_url(
                ProviderKind::OpenaiCompatible,
                "https://proxy.example.com/custom/llm#",
                EndpointAction::Chat,
                None
            ),
            "https://proxy.example.com/custom/llm"
        );
        assert_eq!(
            resolve_endpoint_url(
                ProviderKind::OpenaiCompatible,
                "https://open.bigmodel.cn/api/paas/v4/chat/completions",
                EndpointAction::Models,
                None
            ),
            "https://open.bigmodel.cn/api/paas/v4/models"
        );

        // OpenAI Responses
        assert_eq!(
            resolve_endpoint_url(
                ProviderKind::OpenaiResponses,
                "https://api.openai.com/v1",
                EndpointAction::Chat,
                None
            ),
            "https://api.openai.com/v1/responses"
        );
        assert_eq!(
            resolve_endpoint_url(
                ProviderKind::OpenaiResponses,
                "https://api.openai.com/v1/responses",
                EndpointAction::Chat,
                None
            ),
            "https://api.openai.com/v1/responses"
        );

        // Anthropic
        assert_eq!(
            resolve_endpoint_url(
                ProviderKind::Anthropic,
                "https://api.anthropic.com",
                EndpointAction::Chat,
                None
            ),
            "https://api.anthropic.com/v1/messages"
        );
        assert_eq!(
            resolve_endpoint_url(
                ProviderKind::Anthropic,
                "https://proxy.example.com/v2/messages",
                EndpointAction::Chat,
                None
            ),
            "https://proxy.example.com/v2/messages"
        );

        // Gemini: preserves /v1beta and /v1, strips models/ prefix, ZERO ?key=
        let gem = resolve_endpoint_url(
            ProviderKind::Gemini,
            "https://generativelanguage.googleapis.com/v1beta",
            EndpointAction::Chat,
            Some("models/gemini-2.5-pro"),
        );
        assert_eq!(
            gem,
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse"
        );
        assert!(!gem.contains("key="));
        assert_eq!(
            resolve_endpoint_url(
                ProviderKind::Gemini,
                "https://generativelanguage.googleapis.com",
                EndpointAction::Models,
                None
            ),
            "https://generativelanguage.googleapis.com/v1beta/models"
        );
    }

    #[test]
    fn custom_headers_reject_auth_and_transport_headers_and_extra_body_protects_core_keys() {
        let mut bad = BTreeMap::new();
        bad.insert("Authorization".to_string(), "Bearer stolen".to_string());
        assert!(matches!(
            validate_custom_headers(&bad),
            Err(AppError::BadRequest(_))
        ));

        let mut bad_google = BTreeMap::new();
        bad_google.insert("x-goog-api-key".to_string(), "AIza".to_string());
        assert!(matches!(
            validate_custom_headers(&bad_google),
            Err(AppError::BadRequest(_))
        ));

        let mut bad_host = BTreeMap::new();
        bad_host.insert("Host".to_string(), "evil.com".to_string());
        assert!(matches!(
            validate_custom_headers(&bad_host),
            Err(AppError::BadRequest(_))
        ));

        let mut good = BTreeMap::new();
        good.insert("X-Tenant-Id".to_string(), "acme".to_string());
        assert!(validate_custom_headers(&good).is_ok());

        let mut body = json!({
            "model": "gpt-5",
            "stream": true,
            "messages": [{"role": "user", "content": "hi"}],
            "nested": {"a": 1, "b": 2}
        });
        merge_extra_body(
            &mut body,
            &json!({
                "model": "hijacked",
                "stream": false,
                "temperature": 0.3,
                "nested": {"b": 99, "c": 3}
            }),
        );
        assert_eq!(body["model"], "gpt-5");
        assert_eq!(body["stream"], true);
        assert_eq!(body["temperature"], 0.3);
        assert_eq!(body["nested"], json!({"a": 1, "b": 99, "c": 3}));
    }

    #[test]
    fn builds_gemini_request_with_system_tools_thinking_and_thought_signature() {
        let mut sigs = BTreeMap::new();
        sigs.insert("call_1".to_string(), "sig_xyz_123".to_string());
        let messages = vec![
            GatewayChatMessage::text("system", "Be concise."),
            GatewayChatMessage::text("user", "Search docs"),
            GatewayChatMessage::assistant_tool_calls(
                "",
                vec![ToolCallRequest {
                    id: "call_1".to_string(),
                    name: "kb_search".to_string(),
                    arguments: json!({"q": "rust"}),
                }],
            )
            .with_thought_signatures(sigs),
            GatewayChatMessage::tool_result("call_1", "kb_search", r#"{"hits":2}"#),
        ];
        let tools = vec![ToolDescriptor {
            name: "kb_search".to_string(),
            module_id: "kb".to_string(),
            description: "Search KB".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({"type": "object"}),
        }];

        let body =
            build_gemini_request_body(&messages, &tools, Some(ReasoningEffort::Medium), None, None);
        assert_eq!(body["systemInstruction"]["parts"][0]["text"], "Be concise.");
        assert_eq!(
            body["tools"][0]["functionDeclarations"][0]["name"],
            "kb_search"
        );
        assert_eq!(
            body["generationConfig"]["thinkingConfig"]["thinkingBudget"],
            8192
        );
        assert_eq!(
            body["contents"][1]["parts"][0]["thoughtSignature"],
            "sig_xyz_123"
        );
        assert_eq!(
            body["contents"][2]["parts"][0]["functionResponse"]["name"],
            "kb_search"
        );
    }

    #[test]
    fn parses_multiple_upstream_model_list_formats() {
        let openai = json!({"data": [{"id": "gpt-5", "owned_by": "openai"}, {"id": "gpt-4o"}]});
        let oa_models = parse_upstream_models_payload(&openai);
        assert_eq!(oa_models.len(), 2);
        assert_eq!(oa_models[0].id, "gpt-4o");
        assert_eq!(oa_models[1].id, "gpt-5");

        let gemini = json!({"models": [{"name": "models/gemini-2.5-pro", "displayName": "Gemini 2.5 Pro", "inputTokenLimit": 1048576}]});
        let gem_models = parse_upstream_models_payload(&gemini);
        assert_eq!(gem_models.len(), 1);
        assert_eq!(gem_models[0].id, "gemini-2.5-pro");
        assert_eq!(gem_models[0].context_window, Some(1_048_576));

        let ollama = json!({"models": [{"name": "llama3.2:latest"}]});
        let ol_models = parse_upstream_models_payload(&ollama);
        assert_eq!(ol_models.len(), 1);
        assert_eq!(ol_models[0].id, "llama3.2:latest");
    }
}
