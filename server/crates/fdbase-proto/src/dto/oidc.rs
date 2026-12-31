//! Enterprise OIDC PKCE provider configuration and authentication flow DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::OrgId;

/// Minimal public OIDC provider descriptor exposed on the unauthenticated login page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PublicOidcProvider {
    pub id: Uuid,
    pub slug: String,
    pub display_name: String,
}

/// Administrative summary of an OIDC provider (never exposes client secrets).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OidcProviderSummary {
    pub id: Uuid,
    pub org_id: OrgId,
    pub slug: String,
    pub display_name: String,
    pub issuer_url: String,
    pub client_id: String,
    pub has_client_secret: bool,
    pub scopes: String,
    pub auto_provision: bool,
    pub enabled: bool,
    pub allow_private: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to create or register an organization OIDC provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateOidcProviderRequest {
    pub slug: String,
    pub display_name: String,
    pub issuer_url: String,
    pub client_id: String,
    pub client_secret: Option<String>,
    pub scopes: Option<String>,
    pub auto_provision: Option<bool>,
    pub enabled: Option<bool>,
    pub allow_private: Option<bool>,
}

/// Request payload to initiate an OIDC PKCE authorization flow.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OidcStartRequest {
    pub redirect_uri: String,
}

/// Response payload containing the OIDC authorization redirect URL and CSRF state token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OidcStartResponse {
    pub authorization_url: String,
    pub state: String,
}

/// Callback payload exchanging an authorization code and state token for a session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OidcCallbackRequest {
    pub code: String,
    pub state: String,
}
