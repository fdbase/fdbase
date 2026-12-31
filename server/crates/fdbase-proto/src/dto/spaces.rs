//! Multi-space isolation and membership DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{OrgId, SpaceId, SpaceRole, UserId};

/// Summary of an isolated workspace/space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SpaceSummary {
    pub id: SpaceId,
    pub org_id: OrgId,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub accent_color: String,
    pub is_default: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Summary of a user's membership and role inside a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SpaceMemberSummary {
    pub space_id: SpaceId,
    pub user_id: UserId,
    pub email: String,
    pub display_name: String,
    pub avatar_color: String,
    pub role: SpaceRole,
    pub created_at: DateTime<Utc>,
}

/// Request payload to create a new space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateSpaceRequest {
    pub slug: Option<String>,
    pub name: String,
    pub description: Option<String>,
    pub accent_color: Option<String>,
}

/// Request payload to update space metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateSpaceRequest {
    pub name: Option<String>,
    pub description: Option<String>,
    pub accent_color: Option<String>,
}

/// Request payload to add or update a member's role in a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpsertSpaceMemberRequest {
    pub user_id: UserId,
    pub role: SpaceRole,
}
