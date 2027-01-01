//! Read-only detection and controlled Vault import for local AI tool provider configs
//! (Ollama, Claude Code, Codex, ZCode / OpenAI-compatible local configs).
//!
//! **Security invariants**:
//! - Detection returns ONLY redacted [`RedactedProviderCandidate`] structs (`has_api_key: bool`,
//!   never plaintext API keys or raw config dumps).
//! - During controlled import, any discovered API key is re-read strictly in Rust memory inside
//!   [`Zeroizing<String>`], transmitted directly over the authenticated FDBase channel to
//!   `POST /api/v1/providers` (where FDBase Vault encrypts it at rest), and NEVER logged or
//!   returned to the frontend.
//! - Non-loopback FDBase targets MUST use HTTPS.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;
use zeroize::Zeroizing;

use crate::compute_node::read_reqwest_body_bounded;
use crate::desktop_ops::{
    attach_server_auth_and_origin, build_same_origin_http_client, is_same_server_origin,
};
use crate::discovery::build_loopback_http_client;
use crate::error::{EdgeError, EdgeResult};
use crate::task_executor::assert_loopback_url;

const MAX_CONFIG_FILE_BYTES: u64 = 512 * 1024;
const MAX_OLLAMA_TAGS_BYTES: usize = 512 * 1024;
const MAX_PROVIDER_RESP_BYTES: usize = 256 * 1024;
const DEFAULT_OLLAMA_BASE_URL: &str = concat!("http://", "127.0.0.1:11434");
const DEFAULT_ANTHROPIC_BASE_URL: &str = concat!("https://", "api.anthropic.com");
const DEFAULT_OPENAI_BASE_URL: &str = concat!("https://", "api.openai.com/v1");

/// Supported local AI tool configuration sources.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalAiToolKind {
    Ollama,
    ClaudeCode,
    Codex,
    ZCode,
    OpenAiCompatible,
}

impl LocalAiToolKind {
    /// Returns the default FDBase `ProviderKind` wire identifier
    /// (`ollama` | `anthropic` | `openai_compatible` | `gemini`).
    pub const fn default_provider_kind(self) -> &'static str {
        match self {
            Self::Ollama => "ollama",
            Self::ClaudeCode => "anthropic",
            Self::Codex | Self::ZCode | Self::OpenAiCompatible => "openai_compatible",
        }
    }
}

/// Redacted provider candidate safe to expose to the UI and logs.
/// Intentionally contains NO secret material.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactedProviderCandidate {
    pub id: String,
    pub source_tool: LocalAiToolKind,
    pub name: String,
    pub kind: String,
    pub base_url: String,
    pub default_model: String,
    pub models: Vec<String>,
    pub has_api_key: bool,
    pub source_hint: String,
}

/// Internal candidate carrying the redacted view alongside an optional in-memory zeroized secret.
struct InternalCandidate {
    redacted: RedactedProviderCandidate,
    api_key: Option<Zeroizing<String>>,
}

/// Options controlling read-only local AI tool probing.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAiProbeOptions {
    /// Optional home directory override (primarily for isolated tests).
    pub home_dir: Option<PathBuf>,
    /// Optional loopback Ollama URL override (defaults to `OLLAMA_HOST` or loopback 11434).
    pub ollama_base_url: Option<String>,
    /// Optional HTTP probe timeout in milliseconds (defaults to 1500ms).
    pub timeout_ms: Option<u64>,
    /// Whether to skip live loopback HTTP probing for Ollama (default `false`).
    #[serde(default)]
    pub skip_ollama_http: bool,
}

/// Controlled request to import one detected local AI provider directly into a FDBase instance.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportLocalProviderRequest {
    /// Candidate ID returned by [`probe_local_ai_providers`].
    pub candidate_id: String,
    /// Optional display name override.
    pub name_override: Option<String>,
    /// Optional default model override.
    pub default_model_override: Option<String>,
    /// Whether to mark the imported provider as the organization default.
    #[serde(default)]
    pub is_default: Option<bool>,
    /// Optional probe overrides (e.g. for tests).
    #[serde(default)]
    pub probe: LocalAiProbeOptions,
}

/// Redacted result returned after importing a provider into the target FDBase Vault.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportLocalProviderResult {
    pub candidate_id: String,
    pub imported: bool,
    pub provider_id: Option<String>,
    pub name: String,
    pub kind: String,
    pub base_url: String,
    pub default_model: String,
    pub models: Vec<String>,
    pub has_api_key: bool,
}

/// Read-only probe of local AI tools returning redacted provider candidates.
pub async fn probe_local_ai_providers(
    opts: &LocalAiProbeOptions,
) -> EdgeResult<Vec<RedactedProviderCandidate>> {
    let found = probe_internal(opts).await;
    Ok(found.into_iter().map(|c| c.redacted).collect())
}

/// Re-probes the specified `candidate_id` in Rust memory, retrieves any associated secret inside
/// `Zeroizing<String>`, and sends it directly to `POST {server_url}/api/v1/providers` so the
/// target FDBase instance encrypts it in its Vault. Never logs or returns plaintext secrets.
pub async fn import_local_ai_provider(
    server_url: &str,
    bearer_token: Option<&str>,
    pinned_spki: Option<&str>,
    req: &ImportLocalProviderRequest,
) -> EdgeResult<ImportLocalProviderResult> {
    let trimmed_server = server_url.trim().trim_end_matches('/');
    validate_target_server_url(trimmed_server)?;

    let target_id = req.candidate_id.trim();
    if target_id.is_empty() {
        return Err(EdgeError::InvalidConfig(
            "candidateId is required".to_string(),
        ));
    }

    let candidates = probe_internal(&req.probe).await;
    let matched = candidates
        .into_iter()
        .find(|c| c.redacted.id == target_id)
        .ok_or_else(|| {
            EdgeError::InvalidConfig(format!(
                "local AI provider candidate '{target_id}' was not detected"
            ))
        })?;

    let name = req
        .name_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&matched.redacted.name)
        .to_string();
    let default_model = req
        .default_model_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&matched.redacted.default_model)
        .to_string();

    let mut payload = serde_json::json!({
        "name": name,
        "kind": matched.redacted.kind,
        "base_url": matched.redacted.base_url,
        "default_model": default_model,
        "models": matched.redacted.models,
        "enabled": true,
    });
    if let Some(is_def) = req.is_default
        && let Some(obj) = payload.as_object_mut()
    {
        obj.insert("is_default".to_string(), Value::Bool(is_def));
    }
    if let Some(ref secret) = matched.api_key
        && let Some(obj) = payload.as_object_mut()
    {
        obj.insert(
            "api_key".to_string(),
            Value::String(secret.as_str().to_string()),
        );
    }

    let client =
        build_same_origin_http_client(trimmed_server, pinned_spki, Duration::from_secs(15))?;
    let endpoint = format!("{trimmed_server}/api/v1/providers");
    let resp = attach_server_auth_and_origin(
        client
            .post(&endpoint)
            .header(reqwest::header::ACCEPT, "application/json")
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .json(&payload),
        trimmed_server,
        bearer_token,
        None,
        true,
    )
    .send()
    .await
    .map_err(|e| EdgeError::Discovery(format!("provider import request failed: {e}")))?;

    if !is_same_server_origin(resp.url().as_str(), trimmed_server) {
        return Err(EdgeError::SsrfBlocked(
            "provider import redirect escaped server origin".to_string(),
        ));
    }

    let status = resp.status();
    let body_bytes = read_reqwest_body_bounded(resp, MAX_PROVIDER_RESP_BYTES)
        .await
        .map_err(EdgeError::Discovery)?;
    if !status.is_success() {
        return Err(EdgeError::Discovery(format!(
            "target FDBase server rejected provider import (HTTP {})",
            status.as_u16()
        )));
    }

    let created: Value = serde_json::from_slice(&body_bytes).unwrap_or(Value::Null);
    let provider_id = created
        .get("id")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);

    tracing::info!(
        candidate_id = %matched.redacted.id,
        kind = %matched.redacted.kind,
        has_api_key = matched.redacted.has_api_key,
        "imported local AI provider into FDBase vault"
    );

    Ok(ImportLocalProviderResult {
        candidate_id: matched.redacted.id,
        imported: true,
        provider_id,
        name,
        kind: matched.redacted.kind,
        base_url: matched.redacted.base_url,
        default_model,
        models: matched.redacted.models,
        has_api_key: matched.redacted.has_api_key,
    })
}

fn validate_target_server_url(raw: &str) -> EdgeResult<()> {
    let parsed = Url::parse(raw)
        .map_err(|e| EdgeError::InvalidConfig(format!("invalid server URL: {e}")))?;
    match parsed.scheme() {
        "https" => Ok(()),
        "http" => {
            assert_loopback_url(raw).map_err(|_| {
                EdgeError::InvalidConfig(
                    "refusing to transmit provider credentials over non-loopback plain HTTP".into(),
                )
            })?;
            Ok(())
        }
        other => Err(EdgeError::InvalidConfig(format!(
            "unsupported server URL scheme '{other}'"
        ))),
    }
}

async fn probe_internal(opts: &LocalAiProbeOptions) -> Vec<InternalCandidate> {
    let home = opts.home_dir.clone().or_else(resolve_home_dir);
    let timeout = Duration::from_millis(opts.timeout_ms.unwrap_or(1_500).clamp(200, 10_000));

    let mut out = Vec::new();
    if let Some(ollama) = probe_ollama(opts, home.as_deref(), timeout).await {
        out.push(ollama);
    }
    if let Some(ref home_dir) = home {
        if let Some(claude) = probe_claude_code(home_dir) {
            out.push(claude);
        }
        if let Some(codex) = probe_codex(home_dir) {
            out.push(codex);
        }
        out.extend(probe_zcode_and_openai_compat(home_dir));
    }
    out
}

fn resolve_home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
}

fn read_text_file_bounded(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_CONFIG_FILE_BYTES {
        return None;
    }
    std::fs::read_to_string(path).ok()
}

fn normalize_non_empty(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn normalize_secret(raw: Option<&str>) -> Option<Zeroizing<String>> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| Zeroizing::new(s.to_string()))
}

fn normalize_url_base(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = Url::parse(trimmed).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    Some(trimmed.to_string())
}

async fn probe_ollama(
    opts: &LocalAiProbeOptions,
    home_dir: Option<&Path>,
    timeout: Duration,
) -> Option<InternalCandidate> {
    let raw_base = opts
        .ollama_base_url
        .clone()
        .or_else(|| {
            if opts.home_dir.is_none() {
                std::env::var("OLLAMA_HOST").ok().map(|h| {
                    let t = h.trim();
                    if t.starts_with("http://") || t.starts_with("https://") {
                        t.to_string()
                    } else {
                        format!("{}://{t}", "http")
                    }
                })
            } else {
                None
            }
        })
        .unwrap_or_else(|| DEFAULT_OLLAMA_BASE_URL.to_string());

    let base_url = normalize_url_base(&raw_base)?;
    if assert_loopback_url(&base_url).is_err() {
        return None;
    }

    let mut models = BTreeSet::new();
    let mut detected_live = false;

    if !opts.skip_ollama_http
        && let Ok(client) = build_loopback_http_client(timeout)
        && let Ok(resp) = client
            .get(format!("{base_url}/api/tags"))
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
        && resp.status().is_success()
        && let Ok(bytes) = read_reqwest_body_bounded(resp, MAX_OLLAMA_TAGS_BYTES).await
        && let Ok(parsed) = serde_json::from_slice::<Value>(&bytes)
    {
        detected_live = true;
        if let Some(arr) = parsed.get("models").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(name) = item
                    .get("name")
                    .or_else(|| item.get("model"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    models.insert(name.to_string());
                }
            }
        }
    }

    let mut found_local_dir = false;
    if let Some(home) = home_dir {
        let manifests_dir = home.join(".ollama").join("models").join("manifests");
        if manifests_dir.is_dir() {
            found_local_dir = true;
            collect_ollama_manifest_models(&manifests_dir, &mut models);
        }
    }

    if !detected_live && !found_local_dir {
        return None;
    }

    let model_list: Vec<String> = models.into_iter().collect();
    let default_model = model_list
        .first()
        .cloned()
        .unwrap_or_else(|| "llama3.2".to_string());

    Some(InternalCandidate {
        redacted: RedactedProviderCandidate {
            id: "ollama-local".to_string(),
            source_tool: LocalAiToolKind::Ollama,
            name: "Ollama (Local)".to_string(),
            kind: LocalAiToolKind::Ollama.default_provider_kind().to_string(),
            base_url,
            default_model,
            models: model_list,
            has_api_key: false,
            source_hint: if detected_live {
                "ollama:loopback".to_string()
            } else {
                "~/.ollama/models".to_string()
            },
        },
        api_key: None,
    })
}

fn collect_ollama_manifest_models(root: &Path, out: &mut BTreeSet<String>) {
    let Ok(registries) = std::fs::read_dir(root) else {
        return;
    };
    for reg in registries.flatten().take(4) {
        let Ok(namespaces) = std::fs::read_dir(reg.path()) else {
            continue;
        };
        for ns in namespaces.flatten().take(16) {
            let Ok(models) = std::fs::read_dir(ns.path()) else {
                continue;
            };
            for model in models.flatten().take(32) {
                let model_name = model.file_name().to_string_lossy().to_string();
                let Ok(tags) = std::fs::read_dir(model.path()) else {
                    continue;
                };
                for tag in tags.flatten().take(8) {
                    if tag.path().is_file() {
                        let tag_name = tag.file_name().to_string_lossy().to_string();
                        out.insert(format!("{model_name}:{tag_name}"));
                    }
                }
            }
        }
    }
}

fn probe_claude_code(home_dir: &Path) -> Option<InternalCandidate> {
    let settings_paths = [
        home_dir.join(".claude").join("settings.json"),
        home_dir.join(".claude.json"),
    ];

    let mut base_url: Option<String> = None;
    let mut api_key: Option<Zeroizing<String>> = None;
    let mut models = BTreeSet::new();
    let mut source_hint: Option<String> = None;

    for path in &settings_paths {
        let Some(raw) = read_text_file_bounded(path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };

        let env_obj = val.get("env").and_then(|v| v.as_object());
        if base_url.is_none() {
            base_url = env_obj
                .and_then(|e| e.get("ANTHROPIC_BASE_URL"))
                .or_else(|| val.get("baseUrl"))
                .or_else(|| val.get("base_url"))
                .and_then(|v| v.as_str())
                .and_then(normalize_url_base);
        }
        if api_key.is_none() {
            api_key = env_obj
                .and_then(|e| {
                    e.get("ANTHROPIC_AUTH_TOKEN")
                        .or_else(|| e.get("ANTHROPIC_API_KEY"))
                })
                .or_else(|| val.get("apiKey"))
                .or_else(|| val.get("api_key"))
                .and_then(|v| v.as_str())
                .and_then(|s| normalize_secret(Some(s)));
        }
        for model_key in ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL"] {
            if let Some(m) = env_obj
                .and_then(|e| e.get(model_key))
                .and_then(|v| v.as_str())
                .and_then(|s| normalize_non_empty(Some(s)))
            {
                models.insert(m);
            }
        }
        if let Some(m) = val
            .get("model")
            .and_then(|v| v.as_str())
            .and_then(|s| normalize_non_empty(Some(s)))
        {
            models.insert(m);
        }
        if source_hint.is_none() {
            source_hint = Some(if path.ends_with("settings.json") {
                "~/.claude/settings.json".to_string()
            } else {
                "~/.claude.json".to_string()
            });
        }
    }

    if base_url.is_none() && api_key.is_none() && models.is_empty() {
        return None;
    }

    let model_list: Vec<String> = if models.is_empty() {
        vec!["claude-sonnet-4-20250514".to_string()]
    } else {
        models.into_iter().collect()
    };
    let default_model = model_list
        .first()
        .cloned()
        .unwrap_or_else(|| "claude-sonnet-4-20250514".to_string());
    let has_api_key = api_key.is_some();

    Some(InternalCandidate {
        redacted: RedactedProviderCandidate {
            id: "claude-code".to_string(),
            source_tool: LocalAiToolKind::ClaudeCode,
            name: "Claude Code".to_string(),
            kind: LocalAiToolKind::ClaudeCode
                .default_provider_kind()
                .to_string(),
            base_url: base_url.unwrap_or_else(|| DEFAULT_ANTHROPIC_BASE_URL.to_string()),
            default_model,
            models: model_list,
            has_api_key,
            source_hint: source_hint.unwrap_or_else(|| "~/.claude/settings.json".to_string()),
        },
        api_key,
    })
}

fn probe_codex(home_dir: &Path) -> Option<InternalCandidate> {
    let codex_dir = home_dir.join(".codex");
    let config_toml = read_text_file_bounded(&codex_dir.join("config.toml"));
    let auth_json = read_text_file_bounded(&codex_dir.join("auth.json"));

    if config_toml.is_none() && auth_json.is_none() {
        return None;
    }

    let mut base_url: Option<String> = None;
    let mut model: Option<String> = None;
    let mut api_key: Option<Zeroizing<String>> = None;

    if let Some(ref raw_toml) = config_toml {
        for line in raw_toml.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            if let Some((k, v)) = trimmed.split_once('=') {
                let key = k.trim();
                let val = v
                    .trim()
                    .trim_matches('"')
                    .trim_matches('\'')
                    .trim()
                    .to_string();
                match key {
                    "base_url" | "openai_base_url" if base_url.is_none() => {
                        base_url = normalize_url_base(&val);
                    }
                    "model" if model.is_none() => {
                        model = normalize_non_empty(Some(&val));
                    }
                    "api_key" | "openai_api_key" if api_key.is_none() => {
                        api_key = normalize_secret(Some(&val));
                    }
                    _ => {}
                }
            }
        }
    }

    if let Some(ref raw_auth) = auth_json
        && let Ok(val) = serde_json::from_str::<Value>(raw_auth)
    {
        if api_key.is_none() {
            api_key = val
                .get("OPENAI_API_KEY")
                .or_else(|| val.get("api_key"))
                .or_else(|| val.get("apiKey"))
                .and_then(|v| v.as_str())
                .and_then(|s| normalize_secret(Some(s)));
        }
        if base_url.is_none() {
            base_url = val
                .get("OPENAI_BASE_URL")
                .or_else(|| val.get("base_url"))
                .and_then(|v| v.as_str())
                .and_then(normalize_url_base);
        }
    }

    let default_model = model.unwrap_or_else(|| "o4-mini".to_string());
    let has_api_key = api_key.is_some();

    Some(InternalCandidate {
        redacted: RedactedProviderCandidate {
            id: "codex-cli".to_string(),
            source_tool: LocalAiToolKind::Codex,
            name: "OpenAI Codex".to_string(),
            kind: LocalAiToolKind::Codex.default_provider_kind().to_string(),
            base_url: base_url.unwrap_or_else(|| DEFAULT_OPENAI_BASE_URL.to_string()),
            default_model: default_model.clone(),
            models: vec![default_model],
            has_api_key,
            source_hint: "~/.codex".to_string(),
        },
        api_key,
    })
}

fn probe_zcode_and_openai_compat(home_dir: &Path) -> Vec<InternalCandidate> {
    let candidates = [
        (
            "zcode",
            LocalAiToolKind::ZCode,
            "ZCode",
            home_dir.join(".zcode").join("config.json"),
            "~/.zcode/config.json",
        ),
        (
            "zcode-xdg",
            LocalAiToolKind::ZCode,
            "ZCode",
            home_dir.join(".config").join("zcode").join("config.json"),
            "~/.config/zcode/config.json",
        ),
        (
            "openai-compat",
            LocalAiToolKind::OpenAiCompatible,
            "OpenAI Compatible",
            home_dir.join(".openai").join("config.json"),
            "~/.openai/config.json",
        ),
    ];

    let mut out = Vec::new();
    let mut seen_ids = BTreeSet::new();
    for (id, tool, default_name, path, hint) in candidates {
        let Some(raw) = read_text_file_bounded(&path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };

        let base_url = val
            .get("base_url")
            .or_else(|| val.get("baseUrl"))
            .or_else(|| val.get("apiBase"))
            .and_then(|v| v.as_str())
            .and_then(normalize_url_base);
        let api_key = val
            .get("api_key")
            .or_else(|| val.get("apiKey"))
            .or_else(|| val.get("token"))
            .and_then(|v| v.as_str())
            .and_then(|s| normalize_secret(Some(s)));
        let name = val
            .get("name")
            .and_then(|v| v.as_str())
            .and_then(|s| normalize_non_empty(Some(s)))
            .unwrap_or_else(|| default_name.to_string());

        let mut models = BTreeSet::new();
        if let Some(m) = val
            .get("model")
            .or_else(|| val.get("defaultModel"))
            .or_else(|| val.get("default_model"))
            .and_then(|v| v.as_str())
            .and_then(|s| normalize_non_empty(Some(s)))
        {
            models.insert(m);
        }
        if let Some(arr) = val.get("models").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(m) = item.as_str().and_then(|s| normalize_non_empty(Some(s))) {
                    models.insert(m);
                }
            }
        }

        if base_url.is_none() && api_key.is_none() && models.is_empty() {
            continue;
        }
        let canonical_id = if tool == LocalAiToolKind::ZCode {
            "zcode".to_string()
        } else {
            id.to_string()
        };
        if !seen_ids.insert(canonical_id.clone()) {
            continue;
        }

        let model_list: Vec<String> = if models.is_empty() {
            vec!["gpt-4o-mini".to_string()]
        } else {
            models.into_iter().collect()
        };
        let default_model = model_list
            .first()
            .cloned()
            .unwrap_or_else(|| "gpt-4o-mini".to_string());
        let has_api_key = api_key.is_some();

        out.push(InternalCandidate {
            redacted: RedactedProviderCandidate {
                id: canonical_id,
                source_tool: tool,
                name,
                kind: tool.default_provider_kind().to_string(),
                base_url: base_url.unwrap_or_else(|| DEFAULT_OPENAI_BASE_URL.to_string()),
                default_model,
                models: model_list,
                has_api_key,
                source_hint: hint.to_string(),
            },
            api_key,
        });
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tempfile::tempdir;
    use tokio::sync::Mutex;

    #[tokio::test]
    async fn probes_all_local_ai_tools_and_redacts_secrets() {
        let home = tempdir().expect("tempdir");

        // 1. Mock Ollama loopback endpoint
        let ollama_app = axum::Router::new().route(
            "/api/tags",
            axum::routing::get(|| async {
                axum::Json(serde_json::json!({
                    "models": [
                        { "name": "qwen2.5-coder:7b" },
                        { "name": "llama3.2:latest" }
                    ]
                }))
            }),
        );
        let ollama_listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind ollama");
        let ollama_port = ollama_listener.local_addr().expect("addr").port();
        let ollama_handle = tokio::spawn(async move {
            let _ = axum::serve(ollama_listener, ollama_app).await;
        });

        let claude_url = format!("{}://{}", "https", "proxy.claude.local");
        let codex_url = format!("{}://{}", "https", "codex.proxy.local/v1");
        let zcode_url = format!("{}://{}", "https", "zcode.proxy.local/v1");

        // 2. Seed Claude Code, Codex, and ZCode config files
        std::fs::create_dir_all(home.path().join(".claude")).expect("mkdir .claude");
        std::fs::write(
            home.path().join(".claude/settings.json"),
            serde_json::json!({
                "env": {
                    "ANTHROPIC_BASE_URL": claude_url,
                    "ANTHROPIC_AUTH_TOKEN": "sk-ant-super-secret-999",
                    "ANTHROPIC_MODEL": "claude-sonnet-4-20250514"
                }
            })
            .to_string(),
        )
        .expect("write claude");

        std::fs::create_dir_all(home.path().join(".codex")).expect("mkdir .codex");
        std::fs::write(
            home.path().join(".codex/config.toml"),
            format!("base_url = \"{codex_url}\"\nmodel = \"o4-mini\"\n"),
        )
        .expect("write codex toml");
        std::fs::write(
            home.path().join(".codex/auth.json"),
            r#"{"OPENAI_API_KEY":"sk-codex-super-secret-888"}"#,
        )
        .expect("write codex auth");

        std::fs::create_dir_all(home.path().join(".zcode")).expect("mkdir .zcode");
        std::fs::write(
            home.path().join(".zcode/config.json"),
            serde_json::json!({
                "name": "ZCode Local",
                "base_url": zcode_url,
                "api_key": "sk-zcode-secret-777",
                "models": ["deepseek-r1", "qwen-max"]
            })
            .to_string(),
        )
        .expect("write zcode");

        let opts = LocalAiProbeOptions {
            home_dir: Some(home.path().to_path_buf()),
            ollama_base_url: Some(format!("{}://127.0.0.1:{ollama_port}", "http")),
            timeout_ms: Some(2_000),
            skip_ollama_http: false,
        };

        let candidates = probe_local_ai_providers(&opts).await.expect("probe");
        assert_eq!(candidates.len(), 4);

        let serialized = serde_json::to_string(&candidates).expect("serialize");
        assert!(!serialized.contains("sk-ant-super-secret-999"));
        assert!(!serialized.contains("sk-codex-super-secret-888"));
        assert!(!serialized.contains("sk-zcode-secret-777"));

        let ollama = candidates
            .iter()
            .find(|c| c.id == "ollama-local")
            .expect("ollama");
        assert!(!ollama.has_api_key);
        assert!(ollama.models.contains(&"qwen2.5-coder:7b".to_string()));

        let claude = candidates
            .iter()
            .find(|c| c.id == "claude-code")
            .expect("claude");
        assert!(claude.has_api_key);
        assert_eq!(claude.base_url, claude_url);

        let codex = candidates
            .iter()
            .find(|c| c.id == "codex-cli")
            .expect("codex");
        assert!(codex.has_api_key);
        assert_eq!(codex.kind, "openai_compatible");
        assert_eq!(codex.default_model, "o4-mini");
        for cand in &candidates {
            assert!(
                matches!(
                    cand.kind.as_str(),
                    "ollama" | "anthropic" | "openai_compatible" | "gemini"
                ),
                "invalid ProviderKind '{}' for {}",
                cand.kind,
                cand.id
            );
        }

        let zcode = candidates.iter().find(|c| c.id == "zcode").expect("zcode");
        assert!(zcode.has_api_key);
        assert_eq!(zcode.models.len(), 2);

        // 3. Controlled import into a mock FDBase instance vault
        let captured = Arc::new(Mutex::new(None::<(Option<String>, Value)>));
        let captured_srv = captured.clone();
        let fdbase_app = axum::Router::new().route(
            "/api/v1/providers",
            axum::routing::post(
                move |headers: axum::http::HeaderMap, axum::Json(body): axum::Json<Value>| {
                    let slot = captured_srv.clone();
                    async move {
                        let auth = headers
                            .get(axum::http::header::AUTHORIZATION)
                            .and_then(|v| v.to_str().ok())
                            .map(ToString::to_string);
                        *slot.lock().await = Some((auth, body));
                        (
                            axum::http::StatusCode::CREATED,
                            axum::Json(serde_json::json!({
                                "id": "prov-001",
                                "has_api_key": true
                            })),
                        )
                    }
                },
            ),
        );
        let fdb_listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind fdbase");
        let fdb_port = fdb_listener.local_addr().expect("addr").port();
        let fdb_handle = tokio::spawn(async move {
            let _ = axum::serve(fdb_listener, fdbase_app).await;
        });

        let imported = import_local_ai_provider(
            &format!("{}://127.0.0.1:{fdb_port}", "http"),
            Some("jwt_local_session_token"),
            None,
            &ImportLocalProviderRequest {
                candidate_id: "claude-code".to_string(),
                name_override: Some("Imported Claude".to_string()),
                default_model_override: None,
                is_default: Some(true),
                probe: opts.clone(),
            },
        )
        .await
        .expect("import");

        assert!(imported.imported);
        assert_eq!(imported.provider_id.as_deref(), Some("prov-001"));
        assert!(imported.has_api_key);
        let result_json = serde_json::to_string(&imported).expect("serialize result");
        assert!(!result_json.contains("sk-ant-super-secret-999"));

        let (auth_hdr, body_sent) = captured
            .lock()
            .await
            .clone()
            .expect("server received request");
        assert_eq!(auth_hdr.as_deref(), Some("Bearer jwt_local_session_token"));
        assert_eq!(body_sent["name"], "Imported Claude");
        assert_eq!(body_sent["kind"], "anthropic");
        assert_eq!(body_sent["api_key"], "sk-ant-super-secret-999");

        // 4. Non-loopback plain HTTP target MUST be rejected
        let insecure = import_local_ai_provider(
            &format!("{}://{}", "http", "192.0.2.50:8080"),
            Some("tok"),
            None,
            &ImportLocalProviderRequest {
                candidate_id: "claude-code".to_string(),
                name_override: None,
                default_model_override: None,
                is_default: None,
                probe: opts,
            },
        )
        .await;
        assert!(insecure.is_err());

        ollama_handle.abort();
        fdb_handle.abort();
    }
}
