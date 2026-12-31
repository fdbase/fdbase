//! Authentication, organization, and member management DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{OrgId, Role, SessionId, UserId, UserStatus};

/// Credentials submitted to `POST /api/v1/auth/login`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct LoginRequest {
    pub email: String,
    pub password: String,
}

/// Authenticated session response containing bearer token and user/org summaries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AuthResponse {
    pub token: String,
    pub expires_at: DateTime<Utc>,
    pub user: UserSummary,
    pub org: OrgSummary,
}

/// Public representation of a user account (never includes password hashes).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UserSummary {
    pub id: UserId,
    pub org_id: OrgId,
    pub email: String,
    pub display_name: String,
    pub role: Role,
    pub status: UserStatus,
    pub avatar_color: String,
    pub created_at: DateTime<Utc>,
}

/// Public representation of an organization.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OrgSummary {
    pub id: OrgId,
    pub slug: String,
    pub name: String,
    pub brand_json: serde_json::Value,
    pub created_at: DateTime<Utc>,
}

/// Request payload to invite or create a new organization member.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateMemberRequest {
    pub email: String,
    pub display_name: String,
    pub password: String,
    pub role: Role,
    pub avatar_color: Option<String>,
}

/// Request payload to update an existing organization member.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateMemberRequest {
    pub display_name: Option<String>,
    pub role: Option<Role>,
    pub status: Option<UserStatus>,
    pub avatar_color: Option<String>,
}

/// Summary view of an active authenticated user session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SessionSummary {
    pub id: SessionId,
    pub user_agent: Option<String>,
    pub ip_addr: Option<String>,
    pub is_current: bool,
    pub expires_at: DateTime<Utc>,
    pub created_at: DateTime<Utc>,
}

/// Public metadata for a scoped personal API token (never exposes the raw secret or hash).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ApiTokenSummary {
    pub id: Uuid,
    pub org_id: OrgId,
    pub user_id: UserId,
    pub name: String,
    pub token_prefix: String,
    pub scopes: Vec<String>,
    pub expires_at: DateTime<Utc>,
    pub last_used_at: Option<DateTime<Utc>>,
    pub revoked_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

/// Request payload to issue a new scoped API token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateApiTokenRequest {
    pub name: String,
    #[serde(default)]
    pub scopes: Vec<String>,
    pub expires_in_days: Option<i64>,
}

/// One-time response returned upon creating a scoped API token, including the plaintext token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreatedApiTokenResponse {
    pub token: String,
    pub summary: ApiTokenSummary,
}
