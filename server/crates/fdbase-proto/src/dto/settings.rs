//! Instance-wide system settings and role-based model routing DTOs.

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::ProviderId;

/// Logical model execution role used to dispatch different workloads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ModelRoleKind {
    Default,
    Title,
    Compact,
    Subagent,
}

/// Target provider/model selection assigned to a model role.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ModelRoleTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<ProviderId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

impl ModelRoleTarget {
    /// Returns `true` when neither provider nor model has been assigned.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.provider_id.is_none()
            && self
                .model
                .as_deref()
                .map(str::trim)
                .is_none_or(str::is_empty)
    }
}

/// Role-based model routing table stored in `system_settings`.
///
/// Accepts both canonical keys (`default`, `title`, `compact`, `subagent`) and aliases
/// (`default_chat`, `fast_auxiliary`, `compaction`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ModelRoleAssignments {
    #[serde(
        default,
        alias = "default_chat",
        skip_serializing_if = "Option::is_none"
    )]
    pub default: Option<ModelRoleTarget>,
    #[serde(
        default,
        alias = "fast_auxiliary",
        skip_serializing_if = "Option::is_none"
    )]
    pub title: Option<ModelRoleTarget>,
    #[serde(default, alias = "compaction", skip_serializing_if = "Option::is_none")]
    pub compact: Option<ModelRoleTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent: Option<ModelRoleTarget>,
}

/// Read view of editable system settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SystemSettingsView {
    pub site_name: String,
    pub default_theme: String,
    pub update_channel: String,
    pub update_manifest_url: Option<String>,
    #[serde(default)]
    pub model_roles: ModelRoleAssignments,
}

/// Partial update payload for system settings.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateSystemSettingsRequest {
    pub site_name: Option<String>,
    pub default_theme: Option<String>,
    pub update_channel: Option<String>,
    pub update_manifest_url: Option<String>,
    #[serde(default)]
    pub model_roles: Option<ModelRoleAssignments>,
}
