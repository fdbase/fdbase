//! Instance-wide system settings DTOs.

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// Read view of editable system settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SystemSettingsView {
    pub site_name: String,
    pub default_theme: String,
    pub update_channel: String,
    pub update_manifest_url: Option<String>,
}

/// Partial update payload for system settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateSystemSettingsRequest {
    pub site_name: Option<String>,
    pub default_theme: Option<String>,
    pub update_channel: Option<String>,
    pub update_manifest_url: Option<String>,
}
