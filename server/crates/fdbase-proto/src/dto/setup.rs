//! First-run setup flow DTOs.

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::auth::{OrgSummary, UserSummary};
use super::spaces::SpaceSummary;

/// Response from `GET /api/v1/setup/status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SetupStatusResponse {
    pub initialized: bool,
    pub site_name: Option<String>,
}

/// Request payload for one-time instance initialization (`POST /api/v1/setup/init`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SetupInitRequest {
    pub site_name: String,
    pub admin_email: String,
    pub admin_display_name: String,
    pub admin_password: String,
    pub default_space_name: String,
}

/// Response returned after successful one-time setup initialization.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SetupInitResponse {
    pub token: String,
    pub user: UserSummary,
    pub org: OrgSummary,
    pub default_space: SpaceSummary,
}
