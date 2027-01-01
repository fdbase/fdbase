//! LLM gateway provider configuration, sparse model overrides, probing, and token usage DTOs.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{OrgId, ProviderId, ProviderKind};

fn default_empty_json_object() -> serde_json::Value {
    serde_json::Value::Object(serde_json::Map::new())
}

/// Sparse per-model capability and parameter override layered over static catalog inference.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ModelOverrideConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vision: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_use: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_effort_levels: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_budget_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra_body: Option<serde_json::Value>,
}

impl ModelOverrideConfig {
    /// Returns `true` when all override fields are unset.
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.display_name.is_none()
            && self.enabled.is_none()
            && self.context_window.is_none()
            && self.max_output_tokens.is_none()
            && self.thinking.is_none()
            && self.vision.is_none()
            && self.tool_use.is_none()
            && self.supported_effort_levels.is_none()
            && self.default_effort.is_none()
            && self.thinking_budget_tokens.is_none()
            && self.extra_body.is_none()
    }
}

/// Redacted LLM provider configuration summary (never contains raw API keys or secrets).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ProviderSummary {
    pub id: ProviderId,
    pub org_id: OrgId,
    pub name: String,
    pub kind: ProviderKind,
    pub base_url: String,
    pub default_model: String,
    pub models: Vec<String>,
    pub has_api_key: bool,
    pub is_default: bool,
    pub enabled: bool,
    #[serde(default)]
    pub extra_headers: BTreeMap<String, String>,
    #[serde(default = "default_empty_json_object")]
    pub extra_body: serde_json::Value,
    #[serde(default)]
    pub model_overrides: BTreeMap<String, ModelOverrideConfig>,
    #[serde(default)]
    pub sort_order: i32,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to register a new LLM provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateProviderRequest {
    pub name: String,
    pub kind: ProviderKind,
    pub base_url: String,
    pub default_model: String,
    pub models: Option<Vec<String>>,
    pub api_key: Option<String>,
    pub is_default: Option<bool>,
    pub enabled: Option<bool>,
    #[serde(default, alias = "custom_headers")]
    pub extra_headers: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub extra_body: Option<serde_json::Value>,
    #[serde(default, alias = "model_configs")]
    pub model_overrides: Option<BTreeMap<String, ModelOverrideConfig>>,
    #[serde(default)]
    pub sort_order: Option<i32>,
    #[serde(default)]
    pub clone_secret_from_provider_id: Option<ProviderId>,
}

/// Request payload to update an existing LLM provider.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateProviderRequest {
    pub name: Option<String>,
    #[serde(default)]
    pub kind: Option<ProviderKind>,
    pub base_url: Option<String>,
    pub default_model: Option<String>,
    pub models: Option<Vec<String>>,
    pub api_key: Option<String>,
    pub is_default: Option<bool>,
    pub enabled: Option<bool>,
    #[serde(default, alias = "custom_headers")]
    pub extra_headers: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub extra_body: Option<serde_json::Value>,
    #[serde(default, alias = "model_configs")]
    pub model_overrides: Option<BTreeMap<String, ModelOverrideConfig>>,
    #[serde(default)]
    pub sort_order: Option<i32>,
}

/// Optional overrides when cloning an existing provider server-side with Vault secret re-sealing.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CloneProviderRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

/// Connectivity probe strategy for `POST /api/v1/providers/{id}/test`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProviderProbeMode {
    #[default]
    Inference,
    Models,
}

/// Optional request payload for `POST /api/v1/providers/{id}/test`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TestProviderRequest {
    #[serde(default)]
    pub mode: Option<ProviderProbeMode>,
    #[serde(default)]
    pub model: Option<String>,
}

/// Result of a provider connectivity test, including TTFT and structured diagnostics.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ProviderTestResponse {
    pub ok: bool,
    pub latency_ms: u64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttft_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub probe_mode: Option<ProviderProbeMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tested_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remediation: Option<String>,
}

/// Request payload to fetch upstream models for an unsaved draft provider configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct FetchProviderModelsRequest {
    pub kind: ProviderKind,
    pub base_url: String,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default, alias = "custom_headers")]
    pub extra_headers: Option<BTreeMap<String, String>>,
}

/// Single upstream model entry returned by `/models/fetch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct FetchedModelInfo {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owned_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u32>,
}

/// Response payload returned by `POST /api/v1/gateway/providers/{id}/models/fetch` and draft fetch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct FetchProviderModelsResponse {
    pub ok: bool,
    pub latency_ms: u64,
    pub resolved_url: String,
    pub models: Vec<FetchedModelInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Per-model aggregated token usage row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ModelUsageBreakdown {
    pub model: String,
    pub requests: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
}

/// Per-day (UTC `YYYY-MM-DD`) aggregated token usage row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DailyUsageBreakdown {
    pub day: String,
    pub requests: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
}

/// Per-provider aggregated token usage row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ProviderUsageBreakdown {
    pub provider_id: Option<String>,
    pub provider_name: String,
    pub requests: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
}

/// Aggregated LLM gateway usage statistics.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UsageSummary {
    pub total_requests: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub by_model: Vec<ModelUsageBreakdown>,
    #[serde(default)]
    pub by_day: Vec<DailyUsageBreakdown>,
    #[serde(default)]
    pub by_provider: Vec<ProviderUsageBreakdown>,
}

/// Capability flags inferred or configured for an LLM model.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ModelCapabilities {
    pub thinking: bool,
    pub vision: bool,
    pub tool_use: bool,
}

/// Single model entry exposed in the unified gateway model catalog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct GatewayModelEntry {
    pub id: String,
    pub display_name: String,
    pub provider_id: String,
    pub provider_name: String,
    pub provider_kind: String,
    pub capabilities: ModelCapabilities,
    pub context_window: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u32>,
    pub supported_effort_levels: Vec<String>,
    #[serde(default)]
    pub default_effort: Option<String>,
    pub is_default: bool,
    #[serde(default)]
    pub has_override: bool,
}

/// Response envelope for `GET /api/v1/gateway/models`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct GatewayModelsResponse {
    pub models: Vec<GatewayModelEntry>,
}
