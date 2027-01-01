//! Instance-wide system settings DTOs.

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// Assignment of a specific provider/model pair to a functional role.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ModelRoleBinding {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

/// Organization-scoped model role dispatch preferences.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ModelRolesConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_chat: Option<ModelRoleBinding>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fast_auxiliary: Option<ModelRoleBinding>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction: Option<ModelRoleBinding>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent: Option<ModelRoleBinding>,
}

/// Read view of editable system settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SystemSettingsView {
    pub site_name: String,
    pub default_theme: String,
    pub update_channel: String,
    pub update_manifest_url: Option<String>,
    #[serde(default)]
    pub model_roles: ModelRolesConfig,
}

/// Partial update payload for system settings.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateSystemSettingsRequest {
    pub site_name: Option<String>,
    pub default_theme: Option<String>,
    pub update_channel: Option<String>,
    pub update_manifest_url: Option<String>,
    #[serde(default)]
    pub model_roles: Option<ModelRolesConfig>,
}
