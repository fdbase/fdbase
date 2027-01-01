//! LLM gateway provider configuration and token usage DTOs.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

use crate::{OrgId, ProviderId, ProviderKind};

/// Sparse per-model capability and runtime parameter overlay stored in `model_configs_json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ModelConfigOverlay {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u32>,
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
    pub extra_body: Option<Value>,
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
    #[serde(default)]
    pub model_configs: BTreeMap<String, ModelConfigOverlay>,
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
    #[serde(default)]
    pub clone_secret_from_provider_id: Option<ProviderId>,
    pub is_default: Option<bool>,
    pub enabled: Option<bool>,
    #[serde(default)]
    pub extra_headers: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub model_configs: Option<BTreeMap<String, ModelConfigOverlay>>,
    #[serde(default)]
    pub sort_order: Option<i32>,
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
    #[serde(default)]
    pub extra_headers: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub model_configs: Option<BTreeMap<String, ModelConfigOverlay>>,
    #[serde(default)]
    pub sort_order: Option<i32>,
}

/// Optional parameters for `POST /api/v1/providers/{id}/test`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ProviderTestRequest {
    #[serde(default)]
    pub model: Option<String>,
    /// `"chat"` (default streaming inference probe) or `"models"` (model list probe).
    #[serde(default)]
    pub probe_mode: Option<String>,
}

/// Result of a provider connectivity and streaming inference probe.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ProviderTestResponse {
    pub ok: bool,
    pub latency_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttft_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tested_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remediation: Option<String>,
    pub message: String,
}

/// Request payload for draft model discovery (`POST /api/v1/providers/fetch-models`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct FetchProviderModelsRequest {
    pub kind: ProviderKind,
    pub base_url: String,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub clone_secret_from_provider_id: Option<ProviderId>,
    #[serde(default)]
    pub extra_headers: Option<BTreeMap<String, String>>,
}

/// Single upstream model discovered from `/models` or `/api/tags`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct FetchedModelItem {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owned_by: Option<String>,
}

/// Response envelope for provider model discovery endpoints.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct FetchProviderModelsResponse {
    pub models: Vec<FetchedModelItem>,
    pub resolved_url: String,
    pub latency_ms: u64,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<ProviderId>,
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
    pub supported_effort_levels: Vec<String>,
    #[serde(default)]
    pub default_effort: Option<String>,
    pub is_default: bool,
    #[serde(default)]
    pub disabled: bool,
    #[serde(default)]
    pub has_override: bool,
}

/// Response envelope for `GET /api/v1/gateway/models`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct GatewayModelsResponse {
    pub models: Vec<GatewayModelEntry>,
}
