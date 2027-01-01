//! LLM provider configuration resolution (`EdgeLlmBackend`, `EdgeLlmConfig`) and
//! endpoint URL validation (`validate_llm_base_url`) for local ZeroClaw runs.

use std::collections::HashMap;

use url::Url;

use crate::discovery::{apply_sanitized_extra_env, build_sanitized_env};
use crate::error::{EdgeError, EdgeResult};

use super::sandbox::STRIPPED_OAUTH_ENV_VARS;

/// Default HTTP request timeout for LLM calls (120 seconds).
pub const DEFAULT_LLM_TIMEOUT_SECS: u64 = 120;
/// Default timeout for context-compaction `summarize()` calls (20 seconds).
pub const DEFAULT_SUMMARIZE_TIMEOUT_MS: u64 = 20_000;
/// Minimum allowed timeout for `summarize()` (50 milliseconds).
pub(super) const MIN_SUMMARIZE_TIMEOUT_MS: u64 = 50;
/// Maximum allowed timeout for `summarize()` (120 seconds).
pub(super) const MAX_SUMMARIZE_TIMEOUT_MS: u64 = 120_000;

/// Pure-Rust LLM protocol spoken by `EdgeHttpModelProvider`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EdgeLlmBackend {
    OpenAiCompatible,
    Anthropic,
}

/// Resolved LLM provider configuration for local ZeroClaw runs (BYOK or FDBase server-proxy).
#[derive(Debug, Clone)]
pub struct EdgeLlmConfig {
    pub backend: EdgeLlmBackend,
    pub base_url: String,
    pub api_key: Option<String>,
    pub model: String,
    /// Optional reasoning effort (`low` | `medium` | `high` | `max`) forwarded to model APIs.
    pub reasoning_effort: Option<String>,
    /// Optional lightweight/cheaper model override used exclusively by `summarize()`.
    pub summary_model: Option<String>,
    /// Optional timeout override in milliseconds for `summarize()`.
    pub summarize_timeout_ms: Option<u64>,
    pub billing_mode: &'static str,
    pub pinned_spki_sha256: Option<String>,
}

/// Validates that an LLM base URL uses `https://` or loopback `http://`.
pub fn validate_llm_base_url(raw: &str) -> EdgeResult<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = Url::parse(trimmed).map_err(|e| EdgeError::Harness {
        code: "INVALID_LLM_URL",
        message: format!("invalid LLM base URL '{trimmed}': {e}"),
    })?;
    match parsed.scheme() {
        "https" => Ok(trimmed.to_string()),
        "http" => {
            let host = parsed.host_str().unwrap_or("");
            let is_loopback = matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]");
            if !is_loopback {
                return Err(EdgeError::Harness {
                    code: "INSECURE_ORIGIN",
                    message: format!(
                        "refusing non-loopback plaintext HTTP LLM endpoint '{trimmed}'"
                    ),
                });
            }
            Ok(trimmed.to_string())
        }
        other => Err(EdgeError::Harness {
            code: "INVALID_LLM_URL",
            message: format!("unsupported LLM URL scheme '{other}'"),
        }),
    }
}

impl EdgeLlmConfig {
    /// Resolves LLM provider configuration from request model + sanitized environment map.
    pub fn resolve(
        requested_model: Option<&str>,
        extra_env: &HashMap<String, String>,
    ) -> EdgeResult<Self> {
        let mut env = build_sanitized_env(STRIPPED_OAUTH_ENV_VARS);
        apply_sanitized_extra_env(&mut env, extra_env, STRIPPED_OAUTH_ENV_VARS);

        let get_nonempty = |k: &str| -> Option<String> {
            env.get(k)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        let pinned_spki_sha256 = get_nonempty("FDBASE_TLS_PIN_SHA256");
        let summary_model = get_nonempty("FDBASE_SUMMARY_MODEL")
            .or_else(|| get_nonempty("FDBASE_LLM_SUMMARY_MODEL"))
            .or_else(|| get_nonempty("OPENAI_SUMMARY_MODEL"))
            .or_else(|| get_nonempty("ANTHROPIC_SUMMARY_MODEL"));
        let summarize_timeout_ms = get_nonempty("FDBASE_SUMMARIZE_TIMEOUT_MS")
            .and_then(|s| s.parse::<u64>().ok())
            .map(|ms| ms.clamp(MIN_SUMMARIZE_TIMEOUT_MS, MAX_SUMMARIZE_TIMEOUT_MS));

        // 1. Explicit FDBase server-proxy / custom OpenAI-compatible gateway
        if let Some(raw_url) =
            get_nonempty("FDBASE_LLM_BASE_URL").or_else(|| get_nonempty("FDBASE_GATEWAY_URL"))
        {
            let base_url = validate_llm_base_url(&raw_url)?;
            let api_key = get_nonempty("FDBASE_LLM_API_KEY")
                .or_else(|| get_nonempty("FDBASE_TOKEN"))
                .or_else(|| get_nonempty("OPENAI_API_KEY"));
            let model = requested_model
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .or_else(|| get_nonempty("FDBASE_LLM_MODEL"))
                .unwrap_or_else(|| "gpt-4o-mini".to_string());
            return Ok(Self {
                backend: EdgeLlmBackend::OpenAiCompatible,
                base_url,
                api_key,
                model,
                reasoning_effort: None,
                summary_model,
                summarize_timeout_ms,
                billing_mode: "server_proxy",
                pinned_spki_sha256,
            });
        }

        // 2. OpenAI-compatible BYOK
        if let Some(api_key) = get_nonempty("OPENAI_API_KEY") {
            let base_url = match get_nonempty("OPENAI_BASE_URL") {
                Some(u) => validate_llm_base_url(&u)?,
                None => "https://api.openai.com/v1".to_string(),
            };
            let model = requested_model
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| "gpt-4o-mini".to_string());
            return Ok(Self {
                backend: EdgeLlmBackend::OpenAiCompatible,
                base_url,
                api_key: Some(api_key),
                model,
                reasoning_effort: None,
                summary_model,
                summarize_timeout_ms,
                billing_mode: "byok_api",
                pinned_spki_sha256,
            });
        }

        // 3. Anthropic BYOK (strictly API key only, OAuth tokens stripped above)
        if let Some(api_key) = get_nonempty("ANTHROPIC_API_KEY") {
            let base_url = match get_nonempty("ANTHROPIC_BASE_URL") {
                Some(u) => validate_llm_base_url(&u)?,
                None => "https://api.anthropic.com".to_string(),
            };
            let model = requested_model
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| "claude-sonnet-4-20250514".to_string());
            return Ok(Self {
                backend: EdgeLlmBackend::Anthropic,
                base_url,
                api_key: Some(api_key),
                model,
                reasoning_effort: None,
                summary_model,
                summarize_timeout_ms,
                billing_mode: "byok_api",
                pinned_spki_sha256,
            });
        }

        // 4. OpenRouter / DeepSeek BYOK
        if let Some(api_key) = get_nonempty("OPENROUTER_API_KEY") {
            let model = requested_model
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| "anthropic/claude-sonnet-4".to_string());
            return Ok(Self {
                backend: EdgeLlmBackend::OpenAiCompatible,
                base_url: "https://openrouter.ai/api/v1".to_string(),
                api_key: Some(api_key),
                model,
                reasoning_effort: None,
                summary_model,
                summarize_timeout_ms,
                billing_mode: "byok_api",
                pinned_spki_sha256,
            });
        }
        if let Some(api_key) = get_nonempty("DEEPSEEK_API_KEY") {
            let model = requested_model
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| "deepseek-chat".to_string());
            return Ok(Self {
                backend: EdgeLlmBackend::OpenAiCompatible,
                base_url: "https://api.deepseek.com/v1".to_string(),
                api_key: Some(api_key),
                model,
                reasoning_effort: None,
                summary_model,
                summarize_timeout_ms,
                billing_mode: "byok_api",
                pinned_spki_sha256,
            });
        }

        // 5. Explicit loopback local LLM endpoint (Ollama / LM Studio / MLX)
        if let Some(raw_local) =
            get_nonempty("LOCAL_LLM_BASE_URL").or_else(|| get_nonempty("OLLAMA_HOST"))
        {
            let with_scheme =
                if raw_local.starts_with("http://") || raw_local.starts_with("https://") {
                    raw_local
                } else {
                    format!("http://{raw_local}")
                };
            let base = validate_llm_base_url(&with_scheme)?;
            let base_url = if base.ends_with("/v1") {
                base
            } else {
                format!("{base}/v1")
            };
            let model = requested_model
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| "qwen2.5-coder:latest".to_string());
            return Ok(Self {
                backend: EdgeLlmBackend::OpenAiCompatible,
                base_url,
                api_key: None,
                model,
                reasoning_effort: None,
                summary_model,
                summarize_timeout_ms,
                billing_mode: "byos_local",
                pinned_spki_sha256,
            });
        }

        Err(EdgeError::Harness {
            code: "LLM_PROVIDER_UNCONFIGURED",
            message: "zeroclaw local harness requires FDBASE_LLM_BASE_URL, OPENAI_API_KEY, ANTHROPIC_API_KEY, OPENROUTER_API_KEY, DEEPSEEK_API_KEY, or LOCAL_LLM_BASE_URL".to_string(),
        })
    }
}
