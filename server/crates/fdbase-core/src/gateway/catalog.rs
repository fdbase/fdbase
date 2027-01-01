//! Pure-Rust model catalog metadata inference inspired by ZCode's `model-option-map`.
//!
//! Derives [`GatewayModelsResponse`] entries (capabilities, context window, supported
//! reasoning effort levels, and normalized provider kind) from active configured providers
//! with safe fallbacks for custom and local models.

use std::collections::HashSet;

use fdbase_proto::ProviderKind;
use fdbase_proto::dto::gateway::{
    GatewayModelEntry, GatewayModelsResponse, ModelCapabilities, ModelOverrideConfig,
    ProviderSummary,
};

const DEFAULT_REMOTE_CONTEXT_WINDOW: u32 = 128_000;
const DEFAULT_OLLAMA_CONTEXT_WINDOW: u32 = 32_768;

/// Inferred static metadata for a single model ID.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InferredModelMetadata {
    pub display_name: String,
    pub capabilities: ModelCapabilities,
    pub context_window: u32,
    pub supported_effort_levels: Vec<String>,
    pub default_effort: Option<String>,
}

struct KnownModelRule {
    prefix: &'static str,
    display_name: Option<&'static str>,
    thinking: bool,
    vision: bool,
    tool_use: bool,
    context_window: u32,
}

/// Ordered prefix table from most-specific to least-specific model families.
const KNOWN_MODEL_RULES: &[KnownModelRule] = &[
    // Anthropic Claude
    KnownModelRule {
        prefix: "claude-opus-4-6",
        display_name: Some("Claude Opus 4.6"),
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 200_000,
    },
    KnownModelRule {
        prefix: "claude-opus-4-5",
        display_name: Some("Claude Opus 4.5"),
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 200_000,
    },
    KnownModelRule {
        prefix: "claude-opus-4",
        display_name: Some("Claude Opus 4"),
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 200_000,
    },
    KnownModelRule {
        prefix: "claude-sonnet-4-6",
        display_name: Some("Claude Sonnet 4.6"),
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 200_000,
    },
    KnownModelRule {
        prefix: "claude-sonnet-4-5",
        display_name: Some("Claude Sonnet 4.5"),
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 200_000,
    },
    KnownModelRule {
        prefix: "claude-sonnet-4",
        display_name: Some("Claude Sonnet 4"),
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 200_000,
    },
    KnownModelRule {
        prefix: "claude-haiku-4-5",
        display_name: Some("Claude Haiku 4.5"),
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 200_000,
    },
    KnownModelRule {
        prefix: "claude-3-7-sonnet",
        display_name: Some("Claude 3.7 Sonnet"),
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 200_000,
    },
    KnownModelRule {
        prefix: "claude-3-5-sonnet",
        display_name: Some("Claude 3.5 Sonnet"),
        thinking: false,
        vision: true,
        tool_use: true,
        context_window: 200_000,
    },
    KnownModelRule {
        prefix: "claude-3-5-haiku",
        display_name: Some("Claude 3.5 Haiku"),
        thinking: false,
        vision: true,
        tool_use: true,
        context_window: 200_000,
    },
    KnownModelRule {
        prefix: "claude-3",
        display_name: None,
        thinking: false,
        vision: true,
        tool_use: true,
        context_window: 200_000,
    },
    // OpenAI
    KnownModelRule {
        prefix: "gpt-5-mini",
        display_name: Some("GPT-5 mini"),
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 400_000,
    },
    KnownModelRule {
        prefix: "gpt-5-nano",
        display_name: Some("GPT-5 nano"),
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 400_000,
    },
    KnownModelRule {
        prefix: "gpt-5",
        display_name: None,
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 400_000,
    },
    KnownModelRule {
        prefix: "o4-mini",
        display_name: Some("o4-mini"),
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 200_000,
    },
    KnownModelRule {
        prefix: "o3-mini",
        display_name: Some("o3-mini"),
        thinking: true,
        vision: false,
        tool_use: true,
        context_window: 200_000,
    },
    KnownModelRule {
        prefix: "o3",
        display_name: None,
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 200_000,
    },
    KnownModelRule {
        prefix: "o1",
        display_name: None,
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 200_000,
    },
    KnownModelRule {
        prefix: "gpt-4.1",
        display_name: None,
        thinking: false,
        vision: true,
        tool_use: true,
        context_window: 1_047_576,
    },
    KnownModelRule {
        prefix: "gpt-4o-mini",
        display_name: Some("GPT-4o mini"),
        thinking: false,
        vision: true,
        tool_use: true,
        context_window: 128_000,
    },
    KnownModelRule {
        prefix: "gpt-4o",
        display_name: Some("GPT-4o"),
        thinking: false,
        vision: true,
        tool_use: true,
        context_window: 128_000,
    },
    KnownModelRule {
        prefix: "gpt-4",
        display_name: None,
        thinking: false,
        vision: false,
        tool_use: true,
        context_window: 128_000,
    },
    // DeepSeek
    KnownModelRule {
        prefix: "deepseek-v4",
        display_name: None,
        thinking: true,
        vision: false,
        tool_use: true,
        context_window: 128_000,
    },
    KnownModelRule {
        prefix: "deepseek-reasoner",
        display_name: Some("DeepSeek Reasoner"),
        thinking: true,
        vision: false,
        tool_use: true,
        context_window: 128_000,
    },
    KnownModelRule {
        prefix: "deepseek-r1",
        display_name: Some("DeepSeek R1"),
        thinking: true,
        vision: false,
        tool_use: true,
        context_window: 128_000,
    },
    KnownModelRule {
        prefix: "deepseek-chat",
        display_name: Some("DeepSeek Chat"),
        thinking: false,
        vision: false,
        tool_use: true,
        context_window: 128_000,
    },
    KnownModelRule {
        prefix: "deepseek-v3",
        display_name: Some("DeepSeek V3"),
        thinking: false,
        vision: false,
        tool_use: true,
        context_window: 128_000,
    },
    // Zhipu / Z.ai GLM
    KnownModelRule {
        prefix: "glm-5",
        display_name: None,
        thinking: true,
        vision: false,
        tool_use: true,
        context_window: 200_000,
    },
    KnownModelRule {
        prefix: "glm-4.7",
        display_name: None,
        thinking: true,
        vision: false,
        tool_use: true,
        context_window: 200_000,
    },
    KnownModelRule {
        prefix: "glm-4.6v",
        display_name: None,
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 128_000,
    },
    KnownModelRule {
        prefix: "glm-4.6",
        display_name: None,
        thinking: true,
        vision: false,
        tool_use: true,
        context_window: 200_000,
    },
    KnownModelRule {
        prefix: "glm-4.5v",
        display_name: None,
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 128_000,
    },
    KnownModelRule {
        prefix: "glm-4.5",
        display_name: None,
        thinking: true,
        vision: false,
        tool_use: true,
        context_window: 128_000,
    },
    KnownModelRule {
        prefix: "glm-4v",
        display_name: None,
        thinking: false,
        vision: true,
        tool_use: true,
        context_window: 128_000,
    },
    KnownModelRule {
        prefix: "glm-4",
        display_name: None,
        thinking: false,
        vision: false,
        tool_use: true,
        context_window: 128_000,
    },
    // Google Gemini
    KnownModelRule {
        prefix: "gemini-3",
        display_name: None,
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 1_048_576,
    },
    KnownModelRule {
        prefix: "gemini-2.5-pro",
        display_name: Some("Gemini 2.5 Pro"),
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 1_048_576,
    },
    KnownModelRule {
        prefix: "gemini-2.5-flash",
        display_name: Some("Gemini 2.5 Flash"),
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 1_048_576,
    },
    KnownModelRule {
        prefix: "gemini-2.0-flash-thinking",
        display_name: Some("Gemini 2.0 Flash Thinking"),
        thinking: true,
        vision: true,
        tool_use: true,
        context_window: 1_048_576,
    },
    KnownModelRule {
        prefix: "gemini-2.0",
        display_name: None,
        thinking: false,
        vision: true,
        tool_use: true,
        context_window: 1_048_576,
    },
    KnownModelRule {
        prefix: "gemini-1.5",
        display_name: None,
        thinking: false,
        vision: true,
        tool_use: true,
        context_window: 1_048_576,
    },
    // Qwen / Moonshot / MiniMax
    KnownModelRule {
        prefix: "qwq",
        display_name: None,
        thinking: true,
        vision: false,
        tool_use: true,
        context_window: 128_000,
    },
    KnownModelRule {
        prefix: "qwen3",
        display_name: None,
        thinking: true,
        vision: false,
        tool_use: true,
        context_window: 128_000,
    },
    KnownModelRule {
        prefix: "qwen2.5",
        display_name: None,
        thinking: false,
        vision: false,
        tool_use: true,
        context_window: 128_000,
    },
    KnownModelRule {
        prefix: "kimi-k2-thinking",
        display_name: Some("Kimi K2 Thinking"),
        thinking: true,
        vision: false,
        tool_use: true,
        context_window: 256_000,
    },
    KnownModelRule {
        prefix: "kimi-k2",
        display_name: Some("Kimi K2"),
        thinking: false,
        vision: false,
        tool_use: true,
        context_window: 128_000,
    },
    KnownModelRule {
        prefix: "minimax-m",
        display_name: None,
        thinking: true,
        vision: false,
        tool_use: true,
        context_window: 200_000,
    },
];

/// Normalizes a provider's wire kind into a UI-friendly catalog vendor key
/// (`"openai"`, `"anthropic"`, `"deepseek"`, `"zhipu"`, `"gemini"`, `"ollama"`, `"custom"`).
#[must_use]
pub fn infer_provider_kind(
    kind: ProviderKind,
    base_url: &str,
    provider_name: &str,
    model_id: &str,
) -> String {
    match kind {
        ProviderKind::Anthropic => "anthropic".to_string(),
        ProviderKind::Ollama => "ollama".to_string(),
        ProviderKind::Gemini => "gemini".to_string(),
        ProviderKind::OpenaiCompatible | ProviderKind::OpenaiResponses => {
            let url_lower = base_url.trim().to_ascii_lowercase();
            let name_lower = provider_name.trim().to_ascii_lowercase();
            let model_lower = canonical_model_tail(model_id);

            if url_lower.contains("deepseek")
                || name_lower.contains("deepseek")
                || model_lower.starts_with("deepseek")
            {
                "deepseek".to_string()
            } else if url_lower.contains("bigmodel.cn")
                || url_lower.contains("z.ai")
                || url_lower.contains("zhipu")
                || name_lower.contains("zhipu")
                || name_lower.contains("glm")
                || name_lower.contains("z.ai")
                || model_lower.starts_with("glm-")
            {
                "zhipu".to_string()
            } else if url_lower.contains("anthropic")
                || name_lower.contains("anthropic")
                || model_lower.starts_with("claude-")
            {
                "anthropic".to_string()
            } else if url_lower.contains("generativelanguage.googleapis.com")
                || model_lower.starts_with("gemini-")
            {
                "gemini".to_string()
            } else if url_lower.contains("api.openai.com")
                || name_lower.contains("openai")
                || model_lower.starts_with("gpt-")
                || model_lower.starts_with("o1")
                || model_lower.starts_with("o3")
                || model_lower.starts_with("o4")
            {
                "openai".to_string()
            } else {
                "custom".to_string()
            }
        }
    }
}

/// Infers capabilities, context window, display name, and supported effort levels for a model ID.
#[must_use]
pub fn infer_model_metadata(model_id: &str, provider_kind: &str) -> InferredModelMetadata {
    let trimmed = model_id.trim();
    let lower = canonical_model_tail(trimmed);
    let has_vl_hint = lower.contains("-vl")
        || lower.contains("vl-")
        || lower.ends_with("vl")
        || lower.contains("vision");

    for rule in KNOWN_MODEL_RULES {
        if lower.starts_with(rule.prefix) {
            let capabilities = ModelCapabilities {
                thinking: rule.thinking,
                vision: rule.vision || has_vl_hint,
                tool_use: rule.tool_use,
            };
            let display_name = rule
                .display_name
                .filter(|_| lower == rule.prefix)
                .map_or_else(|| format_display_name(trimmed), str::to_string);
            let (supported_effort_levels, default_effort) =
                effort_levels_for(capabilities.thinking);
            return InferredModelMetadata {
                display_name,
                capabilities,
                context_window: rule.context_window,
                supported_effort_levels,
                default_effort,
            };
        }
    }

    let thinking = lower.contains("reasoner")
        || lower.contains("thinking")
        || lower.contains("-r1")
        || lower.contains(":r1")
        || lower.starts_with("r1");
    let capabilities = ModelCapabilities {
        thinking,
        vision: has_vl_hint,
        tool_use: true,
    };
    let context_window = if provider_kind == "ollama" {
        DEFAULT_OLLAMA_CONTEXT_WINDOW
    } else {
        DEFAULT_REMOTE_CONTEXT_WINDOW
    };
    let (supported_effort_levels, default_effort) = effort_levels_for(capabilities.thinking);

    InferredModelMetadata {
        display_name: format_display_name(trimmed),
        capabilities,
        context_window,
        supported_effort_levels,
        default_effort,
    }
}

/// Returns the inferred context window size for a model ID (used to enrich `TokenUsage`).
#[must_use]
pub fn context_window_for_model(model_id: &str) -> Option<u32> {
    let trimmed = model_id.trim();
    if trimmed.is_empty() || trimmed == "default" || trimmed == "fdbase-local-mock" {
        return None;
    }
    Some(infer_model_metadata(trimmed, "custom").context_window)
}

/// Derives the unified model catalog response from configured providers (active/enabled only).
#[must_use]
pub fn build_model_catalog(providers: &[ProviderSummary]) -> GatewayModelsResponse {
    let enabled_providers: Vec<&ProviderSummary> = providers.iter().filter(|p| p.enabled).collect();
    let default_provider_id = enabled_providers
        .iter()
        .find(|p| p.is_default)
        .or_else(|| enabled_providers.first())
        .map(|p| p.id);

    let mut entries = Vec::new();

    for provider in enabled_providers {
        let mut seen_models: HashSet<String> = HashSet::new();
        let mut ordered_models: Vec<&str> = Vec::new();

        let default_model = provider.default_model.trim();
        if !default_model.is_empty() && seen_models.insert(default_model.to_string()) {
            ordered_models.push(default_model);
        }
        for model in &provider.models {
            let trimmed = model.trim();
            if !trimmed.is_empty() && seen_models.insert(trimmed.to_string()) {
                ordered_models.push(trimmed);
            }
        }

        let is_default_provider = default_provider_id == Some(provider.id);

        for model_id in ordered_models {
            let override_cfg = provider.model_overrides.get(model_id);
            if override_cfg.and_then(|o| o.enabled) == Some(false) {
                continue;
            }
            let provider_kind =
                infer_provider_kind(provider.kind, &provider.base_url, &provider.name, model_id);
            let meta = infer_model_metadata(model_id, &provider_kind);
            entries.push(apply_model_override(
                provider,
                model_id,
                provider_kind,
                meta,
                override_cfg,
                is_default_provider && model_id == default_model,
            ));
        }
    }

    GatewayModelsResponse { models: entries }
}

fn apply_model_override(
    provider: &ProviderSummary,
    model_id: &str,
    provider_kind: String,
    meta: InferredModelMetadata,
    override_cfg: Option<&ModelOverrideConfig>,
    is_default: bool,
) -> GatewayModelEntry {
    let Some(ov) = override_cfg.filter(|cfg| !cfg.is_empty()) else {
        return GatewayModelEntry {
            id: model_id.to_string(),
            display_name: meta.display_name,
            provider_id: provider.id.to_string(),
            provider_name: provider.name.clone(),
            provider_kind,
            capabilities: meta.capabilities,
            context_window: meta.context_window,
            max_output_tokens: None,
            supported_effort_levels: meta.supported_effort_levels,
            default_effort: meta.default_effort,
            is_default,
            has_override: false,
        };
    };

    let thinking = ov.thinking.unwrap_or(meta.capabilities.thinking);
    let capabilities = ModelCapabilities {
        thinking,
        vision: ov.vision.unwrap_or(meta.capabilities.vision),
        tool_use: ov.tool_use.unwrap_or(meta.capabilities.tool_use),
    };

    let (default_levels, derived_default_effort) = if ov.thinking.is_some() {
        effort_levels_for(thinking)
    } else {
        (meta.supported_effort_levels, meta.default_effort)
    };

    let supported_effort_levels = ov.supported_effort_levels.clone().unwrap_or(default_levels);
    let default_effort = ov
        .default_effort
        .clone()
        .or(derived_default_effort)
        .filter(|e| supported_effort_levels.is_empty() || supported_effort_levels.contains(e));

    let display_name = ov
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map_or(meta.display_name, str::to_string);

    GatewayModelEntry {
        id: model_id.to_string(),
        display_name,
        provider_id: provider.id.to_string(),
        provider_name: provider.name.clone(),
        provider_kind,
        capabilities,
        context_window: ov.context_window.unwrap_or(meta.context_window),
        max_output_tokens: ov.max_output_tokens,
        supported_effort_levels,
        default_effort,
        is_default,
        has_override: true,
    }
}

fn canonical_model_tail(model_id: &str) -> String {
    let trimmed = model_id.trim();
    let tail = trimmed.rsplit('/').next().unwrap_or(trimmed);
    tail.to_ascii_lowercase()
}

fn effort_levels_for(thinking: bool) -> (Vec<String>, Option<String>) {
    if thinking {
        (
            vec![
                "off".to_string(),
                "low".to_string(),
                "medium".to_string(),
                "high".to_string(),
            ],
            Some("medium".to_string()),
        )
    } else {
        (Vec::new(), None)
    }
}

fn format_display_name(model_id: &str) -> String {
    let trimmed = model_id.trim();
    if trimmed.is_empty() {
        return "Custom Model".to_string();
    }
    let tail = trimmed.rsplit('/').next().unwrap_or(trimmed);
    let lower = tail.to_ascii_lowercase();
    if lower.starts_with("gpt-") {
        format!("GPT-{}", tail.get(4..).unwrap_or_default())
    } else if lower.starts_with("glm-") {
        format!("GLM-{}", tail.get(4..).unwrap_or_default())
    } else if lower.starts_with("claude-") || lower.starts_with("gemini-") {
        tail.split('-')
            .map(capitalize_token)
            .collect::<Vec<_>>()
            .join(" ")
    } else if lower.starts_with("deepseek-") {
        format!(
            "DeepSeek {}",
            tail.get(9..)
                .unwrap_or_default()
                .split('-')
                .map(capitalize_token)
                .collect::<Vec<_>>()
                .join(" ")
        )
    } else {
        tail.to_string()
    }
}

fn capitalize_token(token: &str) -> String {
    let mut chars = token.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    let mut out = String::with_capacity(token.len());
    out.extend(first.to_uppercase());
    out.push_str(chars.as_str());
    out
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::{OrgId, ProviderId};

    use super::*;

    fn sample_provider(
        name: &str,
        kind: ProviderKind,
        base_url: &str,
        default_model: &str,
        models: &[&str],
        is_default: bool,
        enabled: bool,
    ) -> ProviderSummary {
        let now = Utc::now();
        ProviderSummary {
            id: ProviderId::new(),
            org_id: OrgId::new(),
            name: name.to_string(),
            kind,
            base_url: base_url.to_string(),
            default_model: default_model.to_string(),
            models: models.iter().map(|s| (*s).to_string()).collect(),
            has_api_key: true,
            is_default,
            enabled,
            extra_headers: std::collections::BTreeMap::new(),
            extra_body: serde_json::json!({}),
            model_overrides: std::collections::BTreeMap::new(),
            sort_order: 0,
            created_at: now,
            updated_at: now,
        }
    }

    #[test]
    fn sparse_model_overrides_patch_capabilities_and_hide_disabled_models() {
        let mut provider = sample_provider(
            "Custom OpenAI",
            ProviderKind::OpenaiResponses,
            "https://api.openai.com/v1",
            "custom-fast",
            &["custom-fast", "hidden-model"],
            true,
            true,
        );
        provider.model_overrides.insert(
            "custom-fast".to_string(),
            ModelOverrideConfig {
                display_name: Some("Custom Fast Pro".to_string()),
                context_window: Some(256_000),
                max_output_tokens: Some(16_384),
                thinking: Some(true),
                vision: Some(true),
                ..ModelOverrideConfig::default()
            },
        );
        provider.model_overrides.insert(
            "hidden-model".to_string(),
            ModelOverrideConfig {
                enabled: Some(false),
                ..ModelOverrideConfig::default()
            },
        );

        let catalog = build_model_catalog(&[provider]);
        assert_eq!(catalog.models.len(), 1);
        let entry = &catalog.models[0];
        assert_eq!(entry.id, "custom-fast");
        assert_eq!(entry.display_name, "Custom Fast Pro");
        assert_eq!(entry.context_window, 256_000);
        assert_eq!(entry.max_output_tokens, Some(16_384));
        assert!(entry.capabilities.thinking);
        assert!(entry.capabilities.vision);
        assert!(entry.has_override);
        assert_eq!(
            entry.supported_effort_levels,
            vec!["off", "low", "medium", "high"]
        );
    }

    #[test]
    fn infers_metadata_for_major_thinking_and_non_thinking_models() {
        let claude = infer_model_metadata("claude-sonnet-4-5", "anthropic");
        assert_eq!(claude.display_name, "Claude Sonnet 4.5");
        assert!(claude.capabilities.thinking);
        assert!(claude.capabilities.vision);
        assert!(claude.capabilities.tool_use);
        assert_eq!(claude.context_window, 200_000);
        assert_eq!(
            claude.supported_effort_levels,
            vec!["off", "low", "medium", "high"]
        );
        assert_eq!(claude.default_effort.as_deref(), Some("medium"));

        let r1 = infer_model_metadata("deepseek-reasoner", "deepseek");
        assert!(r1.capabilities.thinking);
        assert!(!r1.capabilities.vision);
        assert_eq!(r1.context_window, 128_000);

        let v4 = infer_model_metadata("deepseek-v4.1-flash", "deepseek");
        assert!(v4.capabilities.thinking);
        assert_eq!(
            v4.supported_effort_levels,
            vec!["off", "low", "medium", "high"]
        );

        let glm = infer_model_metadata("glm-4.7", "zhipu");
        assert_eq!(glm.display_name, "GLM-4.7");
        assert!(glm.capabilities.thinking);
        assert_eq!(glm.context_window, 200_000);

        let gpt4o = infer_model_metadata("gpt-4o", "openai");
        assert_eq!(gpt4o.display_name, "GPT-4o");
        assert!(!gpt4o.capabilities.thinking);
        assert!(gpt4o.capabilities.vision);
        assert!(gpt4o.supported_effort_levels.is_empty());
        assert_eq!(gpt4o.default_effort, None);

        let custom_ollama = infer_model_metadata("llama3.2:latest", "ollama");
        assert!(!custom_ollama.capabilities.thinking);
        assert_eq!(custom_ollama.context_window, 32_768);
        assert!(custom_ollama.capabilities.tool_use);
    }

    #[test]
    fn builds_catalog_from_enabled_providers_with_dedup_and_single_default() {
        let providers = vec![
            sample_provider(
                "Anthropic Prod",
                ProviderKind::Anthropic,
                "https://api.anthropic.com",
                "claude-sonnet-4-5",
                &["claude-sonnet-4-5", "claude-3-5-haiku"],
                true,
                true,
            ),
            sample_provider(
                "Zhipu Coding",
                ProviderKind::OpenaiCompatible,
                "https://open.bigmodel.cn/api/paas/v4",
                "glm-4.7",
                &["glm-4.7", "glm-4.5-air"],
                false,
                true,
            ),
            sample_provider(
                "Disabled Provider",
                ProviderKind::OpenaiCompatible,
                "https://api.openai.com/v1",
                "gpt-5",
                &["gpt-5"],
                false,
                false,
            ),
        ];

        let resp = build_model_catalog(&providers);
        assert_eq!(resp.models.len(), 4);
        assert_eq!(resp.models[0].id, "claude-sonnet-4-5");
        assert_eq!(resp.models[0].provider_kind, "anthropic");
        assert!(resp.models[0].is_default);
        assert!(!resp.models[1].is_default);
        assert_eq!(resp.models[2].id, "glm-4.7");
        assert_eq!(resp.models[2].provider_kind, "zhipu");
        assert!(!resp.models[2].is_default);
    }
}
