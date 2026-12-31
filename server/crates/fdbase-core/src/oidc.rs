//! Enterprise OIDC PKCE provider management, SSRF/IMDS fail-closed validation,
//! and authorization code exchange with JWKS verification.

use std::time::Duration as StdDuration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Duration, Utc};
use fdbase_platform::db::DbPool;
use fdbase_platform::netsec::{build_safe_http_client, validate_outbound_url_with_dns};
use fdbase_platform::vault::SecretStore;
use fdbase_proto::dto::auth::{AuthResponse, OrgSummary, UserSummary};
use fdbase_proto::dto::oidc::{
    CreateOidcProviderRequest, OidcCallbackRequest, OidcProviderSummary, OidcStartRequest,
    OidcStartResponse, PublicOidcProvider,
};
use fdbase_proto::{
    AppError, OrgId, Principal, Role, SecretId, SecretScopeType, SpaceRole, UserId, UserStatus,
};
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::Row;
use url::Url;
use uuid::Uuid;

use crate::audit::AuditService;
use crate::auth::AuthService;

const OIDC_HTTP_TIMEOUT_SECS: u64 = 10;
const OIDC_STATE_TTL_MINUTES: i64 = 10;
const DEFAULT_OIDC_SCOPES: &str = "openid email profile";

/// OpenID Connect Discovery metadata document subset.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OidcDiscoveryDocument {
    pub issuer: String,
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    pub jwks_uri: String,
    #[serde(default)]
    pub userinfo_endpoint: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TokenEndpointResponse {
    #[serde(default)]
    access_token: Option<String>,
    #[serde(default)]
    id_token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct JwksDocument {
    keys: Vec<JwkKey>,
}

#[derive(Debug, Deserialize)]
struct JwkKey {
    #[serde(default)]
    kid: Option<String>,
    kty: String,
    #[serde(default)]
    n: Option<String>,
    #[serde(default)]
    e: Option<String>,
    #[serde(default)]
    x: Option<String>,
    #[serde(default)]
    y: Option<String>,
}

#[derive(Debug, Deserialize)]
struct IdTokenClaims {
    #[serde(default)]
    iss: Option<String>,
    #[serde(default)]
    aud: Option<serde_json::Value>,
    #[serde(default)]
    nonce: Option<String>,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    preferred_username: Option<String>,
}

#[derive(Debug, Deserialize)]
struct UserInfoClaims {
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    preferred_username: Option<String>,
}

struct StoredProvider {
    id: Uuid,
    org_id: OrgId,
    slug: String,
    issuer_url: String,
    client_id: String,
    client_secret_id: Option<SecretId>,
    scopes: String,
    auto_provision: bool,
    allow_private: bool,
}

/// Enterprise OIDC PKCE authentication and provider management service.
#[derive(Debug, Clone)]
pub struct OidcService {
    db: DbPool,
    secrets: SecretStore,
    auth: AuthService,
    audit: AuditService,
}

impl OidcService {
    #[must_use]
    pub const fn new(
        db: DbPool,
        secrets: SecretStore,
        auth: AuthService,
        audit: AuditService,
    ) -> Self {
        Self {
            db,
            secrets,
            auth,
            audit,
        }
    }

    /// Validates an OIDC endpoint URL with SSRF protection and unconditional cloud metadata /
    /// link-local / NAT64 IP blocking (even when `allow_private == true`), delegating directly
    /// to [`validate_outbound_url_with_dns`].
    pub fn validate_oidc_endpoint(raw_url: &str, allow_private: bool) -> Result<Url, AppError> {
        validate_outbound_url_with_dns(raw_url, allow_private)
    }

    /// Validates all outbound endpoints advertised by an OIDC discovery document.
    pub fn validate_discovery_endpoints(
        doc: &OidcDiscoveryDocument,
        allow_private: bool,
    ) -> Result<(), AppError> {
        Self::validate_oidc_endpoint(&doc.authorization_endpoint, allow_private)?;
        Self::validate_oidc_endpoint(&doc.token_endpoint, allow_private)?;
        Self::validate_oidc_endpoint(&doc.jwks_uri, allow_private)?;
        if let Some(ref userinfo) = doc.userinfo_endpoint
            && !userinfo.trim().is_empty()
        {
            Self::validate_oidc_endpoint(userinfo, allow_private)?;
        }
        Ok(())
    }

    /// Lists all enabled public OIDC providers for the unauthenticated login page.
    pub async fn list_public_providers(&self) -> Result<Vec<PublicOidcProvider>, AppError> {
        let rows = sqlx::query(
            r#"
            SELECT id, slug, display_name
            FROM oidc_providers
            WHERE enabled = TRUE
            ORDER BY display_name ASC
            "#,
        )
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed to list public OIDC providers: {err}"))
        })?;

        rows.into_iter()
            .map(|row| {
                Ok(PublicOidcProvider {
                    id: row.try_get("id").map_err(map_col_err("id"))?,
                    slug: row.try_get("slug").map_err(map_col_err("slug"))?,
                    display_name: row
                        .try_get("display_name")
                        .map_err(map_col_err("display_name"))?,
                })
            })
            .collect()
    }

    /// Lists all OIDC providers configured for `principal.org_id` (Owner/Admin only).
    pub async fn list_providers(
        &self,
        principal: &Principal,
    ) -> Result<Vec<OidcProviderSummary>, AppError> {
        require_org_admin(principal)?;
        let rows = sqlx::query(
            r#"
            SELECT
                id, org_id, slug, display_name, issuer_url, client_id,
                client_secret_id, scopes, auto_provision, enabled, allow_private,
                created_at, updated_at
            FROM oidc_providers
            WHERE org_id = $1
            ORDER BY created_at ASC
            "#,
        )
        .bind(principal.org_id.as_uuid())
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to list OIDC providers: {err}")))?;

        rows.into_iter().map(row_to_provider_summary).collect()
    }

    /// Creates a new OIDC provider for `principal.org_id` (Owner/Admin only).
    pub async fn create_provider(
        &self,
        principal: &Principal,
        req: CreateOidcProviderRequest,
    ) -> Result<OidcProviderSummary, AppError> {
        require_org_admin(principal)?;

        let slug = validate_slug(&req.slug)?;
        let display_name = req.display_name.trim();
        if display_name.is_empty() {
            return Err(AppError::BadRequest(
                "display_name must not be empty".into(),
            ));
        }
        let client_id = req.client_id.trim();
        if client_id.is_empty() {
            return Err(AppError::BadRequest("client_id must not be empty".into()));
        }

        let allow_private = req.allow_private.unwrap_or(false);
        let issuer_url = req.issuer_url.trim().trim_end_matches('/').to_string();
        Self::validate_oidc_endpoint(&issuer_url, allow_private)?;

        let scopes = req
            .scopes
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_OIDC_SCOPES);
        let auto_provision = req.auto_provision.unwrap_or(false);
        let enabled = req.enabled.unwrap_or(true);

        let client_secret_id = match req.client_secret.as_deref().map(str::trim) {
            Some(secret) if !secret.is_empty() => {
                let secret_name = format!("oidc:{slug}:client_secret");
                let sid = self
                    .secrets
                    .upsert_secret(
                        principal.org_id,
                        SecretScopeType::Org,
                        Some(principal.org_id.as_uuid()),
                        &secret_name,
                        secret.as_bytes(),
                        Some(principal.user_id),
                    )
                    .await?;
                Some(sid)
            }
            _ => None,
        };

        let row = sqlx::query(
            r#"
            INSERT INTO oidc_providers (
                org_id, slug, display_name, issuer_url, client_id, client_secret_id,
                scopes, auto_provision, enabled, allow_private
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            RETURNING
                id, org_id, slug, display_name, issuer_url, client_id,
                client_secret_id, scopes, auto_provision, enabled, allow_private,
                created_at, updated_at
            "#,
        )
        .bind(principal.org_id.as_uuid())
        .bind(&slug)
        .bind(display_name)
        .bind(&issuer_url)
        .bind(client_id)
        .bind(client_secret_id.map(|s| s.as_uuid()))
        .bind(scopes)
        .bind(auto_provision)
        .bind(enabled)
        .bind(allow_private)
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| {
            if is_unique_violation(&err) {
                AppError::Conflict(format!("OIDC provider with slug '{slug}' already exists"))
            } else {
                AppError::Internal(format!("failed to create OIDC provider: {err}"))
            }
        })?;

        let summary = row_to_provider_summary(row)?;
        self.audit
            .record(
                principal.org_id,
                None,
                Some(principal.user_id),
                "oidc.provider_created",
                "oidc_provider",
                Some(&summary.id.to_string()),
                json!({
                    "slug": summary.slug,
                    "issuer_url": summary.issuer_url,
                    "auto_provision": summary.auto_provision,
                    "allow_private": summary.allow_private,
                }),
                None,
            )
            .await?;

        Ok(summary)
    }

    /// Deletes an OIDC provider by ID within `principal.org_id` (Owner/Admin only).
    pub async fn delete_provider(
        &self,
        principal: &Principal,
        provider_id: Uuid,
    ) -> Result<(), AppError> {
        require_org_admin(principal)?;

        let row = sqlx::query(
            r#"
            DELETE FROM oidc_providers
            WHERE id = $1 AND org_id = $2
            RETURNING slug, client_secret_id
            "#,
        )
        .bind(provider_id)
        .bind(principal.org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to delete OIDC provider: {err}")))?
        .ok_or_else(|| AppError::NotFound(format!("OIDC provider '{provider_id}' not found")))?;

        let slug: String = row.try_get("slug").map_err(map_col_err("slug"))?;
        let secret_id: Option<Uuid> = row
            .try_get("client_secret_id")
            .map_err(map_col_err("client_secret_id"))?;
        if let Some(sid) = secret_id {
            let _ = self
                .secrets
                .delete_secret(principal.org_id, SecretId::from_uuid(sid))
                .await;
        }

        self.audit
            .record(
                principal.org_id,
                None,
                Some(principal.user_id),
                "oidc.provider_deleted",
                "oidc_provider",
                Some(&provider_id.to_string()),
                json!({ "slug": slug }),
                None,
            )
            .await?;

        Ok(())
    }

    /// Initiates an OIDC PKCE S256 authorization flow for `slug`.
    pub async fn start_login(
        &self,
        slug: &str,
        req: OidcStartRequest,
    ) -> Result<OidcStartResponse, AppError> {
        let provider = self.load_enabled_provider_by_slug(slug).await?;
        let redirect_uri = validate_redirect_uri(&req.redirect_uri)?;

        let client = build_safe_http_client(
            provider.allow_private,
            StdDuration::from_secs(OIDC_HTTP_TIMEOUT_SECS),
        )?;
        let doc = self
            .fetch_discovery(&client, &provider.issuer_url, provider.allow_private)
            .await?;

        let state = random_b64url_32();
        let nonce = random_b64url_32();
        let code_verifier = random_b64url_32();
        let code_challenge = compute_pkce_s256_challenge(&code_verifier);
        let expires_at = Utc::now() + Duration::minutes(OIDC_STATE_TTL_MINUTES);

        sqlx::query(
            r#"
            INSERT INTO oidc_auth_states (
                state, provider_id, org_id, code_verifier, nonce, redirect_uri, expires_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            "#,
        )
        .bind(&state)
        .bind(provider.id)
        .bind(provider.org_id.as_uuid())
        .bind(&code_verifier)
        .bind(&nonce)
        .bind(&redirect_uri)
        .bind(expires_at)
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to persist OIDC state: {err}")))?;

        let mut auth_url = Url::parse(&doc.authorization_endpoint).map_err(|err| {
            AppError::Internal(format!("invalid OIDC authorization_endpoint: {err}"))
        })?;
        auth_url
            .query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("client_id", &provider.client_id)
            .append_pair("redirect_uri", &redirect_uri)
            .append_pair("scope", &provider.scopes)
            .append_pair("state", &state)
            .append_pair("nonce", &nonce)
            .append_pair("code_challenge", &code_challenge)
            .append_pair("code_challenge_method", "S256");

        Ok(OidcStartResponse {
            authorization_url: auth_url.to_string(),
            state,
        })
    }

    /// Completes an OIDC PKCE callback, atomically consuming state, exchanging the code,
    /// verifying ID token / userinfo claims, provisioning if permitted, and issuing a DB session.
    pub async fn complete_callback(
        &self,
        slug: &str,
        req: OidcCallbackRequest,
        user_agent: Option<&str>,
        ip_addr: Option<&str>,
    ) -> Result<AuthResponse, AppError> {
        let code = req.code.trim();
        let state = req.state.trim();
        if code.is_empty() || state.is_empty() {
            return Err(AppError::BadRequest(
                "OIDC callback requires non-empty code and state".into(),
            ));
        }

        let provider = self.load_enabled_provider_by_slug(slug).await?;

        // Atomically consume state to prevent replay attacks.
        let state_row = sqlx::query(
            r#"
            UPDATE oidc_auth_states
            SET consumed_at = now()
            WHERE state = $1
              AND provider_id = $2
              AND consumed_at IS NULL
              AND expires_at > now()
            RETURNING code_verifier, nonce, redirect_uri
            "#,
        )
        .bind(state)
        .bind(provider.id)
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to consume OIDC state: {err}")))?
        .ok_or_else(|| {
            AppError::Unauthorized("invalid, expired, or already used OIDC state".into())
        })?;

        let code_verifier: String = state_row
            .try_get("code_verifier")
            .map_err(map_col_err("code_verifier"))?;
        let stored_nonce: String = state_row.try_get("nonce").map_err(map_col_err("nonce"))?;
        let redirect_uri: String = state_row
            .try_get("redirect_uri")
            .map_err(map_col_err("redirect_uri"))?;

        let client = build_safe_http_client(
            provider.allow_private,
            StdDuration::from_secs(OIDC_HTTP_TIMEOUT_SECS),
        )?;
        let doc = self
            .fetch_discovery(&client, &provider.issuer_url, provider.allow_private)
            .await?;

        let client_secret = match provider.client_secret_id {
            Some(sid) => {
                let bytes = self
                    .secrets
                    .get_secret_plaintext(provider.org_id, sid)
                    .await?;
                let text = String::from_utf8(bytes).map_err(|err| {
                    AppError::Internal(format!("OIDC client secret is not valid UTF-8: {err}"))
                })?;
                Some(text)
            }
            None => None,
        };

        let mut form_params: Vec<(&str, &str)> = vec![
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", &redirect_uri),
            ("client_id", &provider.client_id),
            ("code_verifier", &code_verifier),
        ];
        if let Some(ref secret) = client_secret {
            form_params.push(("client_secret", secret.as_str()));
        }

        Self::validate_oidc_endpoint(&doc.token_endpoint, provider.allow_private)?;
        let token_resp = client
            .post(&doc.token_endpoint)
            .form(&form_params)
            .send()
            .await
            .map_err(|err| AppError::Unauthorized(format!("OIDC token exchange failed: {err}")))?;

        if !token_resp.status().is_success() {
            let status = token_resp.status();
            return Err(AppError::Unauthorized(format!(
                "OIDC token endpoint returned HTTP {status}"
            )));
        }

        let token_body: TokenEndpointResponse = token_resp.json().await.map_err(|err| {
            AppError::Unauthorized(format!("invalid OIDC token response JSON: {err}"))
        })?;

        let mut resolved_email: Option<String> = None;
        let mut resolved_name: Option<String> = None;

        if let Some(ref id_token) = token_body.id_token {
            let claims = self
                .verify_id_token(
                    &client,
                    &doc,
                    &provider,
                    id_token,
                    &stored_nonce,
                    client_secret.as_deref(),
                )
                .await?;
            resolved_email = claims
                .email
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            resolved_name = claims
                .name
                .or(claims.preferred_username)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
        }

        if resolved_email.is_none()
            && let (Some(userinfo_url), Some(access_token)) = (
                doc.userinfo_endpoint
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
                token_body
                    .access_token
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
            )
        {
            Self::validate_oidc_endpoint(userinfo_url, provider.allow_private)?;
            let ui_resp = client
                .get(userinfo_url)
                .bearer_auth(access_token)
                .send()
                .await
                .map_err(|err| {
                    AppError::Unauthorized(format!("OIDC userinfo request failed: {err}"))
                })?;
            if ui_resp.status().is_success() {
                let ui_claims: UserInfoClaims = ui_resp.json().await.map_err(|err| {
                    AppError::Unauthorized(format!("invalid OIDC userinfo JSON: {err}"))
                })?;
                resolved_email = ui_claims
                    .email
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                if resolved_name.is_none() {
                    resolved_name = ui_claims
                        .name
                        .or(ui_claims.preferred_username)
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                }
            }
        }

        let email = resolved_email
            .map(|e| e.to_ascii_lowercase())
            .filter(|e| e.contains('@'))
            .ok_or_else(|| {
                AppError::Unauthorized("OIDC provider did not return a valid email claim".into())
            })?;

        let mut tx =
            self.db.pool().begin().await.map_err(|err| {
                AppError::Internal(format!("failed to begin OIDC login tx: {err}"))
            })?;

        let org_row =
            sqlx::query("SELECT id, slug, name, brand_json, created_at FROM orgs WHERE id = $1")
                .bind(provider.org_id.as_uuid())
                .fetch_optional(&mut *tx)
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed to load org for OIDC login: {err}"))
                })?
                .ok_or_else(|| AppError::NotFound("organization not found".into()))?;

        let org = OrgSummary {
            id: provider.org_id,
            slug: org_row.try_get("slug").map_err(map_col_err("slug"))?,
            name: org_row.try_get("name").map_err(map_col_err("name"))?,
            brand_json: org_row
                .try_get("brand_json")
                .map_err(map_col_err("brand_json"))?,
            created_at: org_row
                .try_get("created_at")
                .map_err(map_col_err("created_at"))?,
        };

        let existing_user = sqlx::query(
            r#"
            SELECT id, org_id, email, display_name, role, status, avatar_color, created_at
            FROM users
            WHERE org_id = $1 AND lower(email) = $2
            LIMIT 1
            "#,
        )
        .bind(provider.org_id.as_uuid())
        .bind(&email)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed to query user for OIDC login: {err}")))?;

        let user = if let Some(row) = existing_user {
            let status: UserStatus = row
                .try_get::<String, _>("status")
                .map_err(map_col_err("status"))?
                .parse()?;
            if status != UserStatus::Active {
                return Err(AppError::Forbidden("user account is disabled".into()));
            }
            row_to_user_summary(row)?
        } else if provider.auto_provision {
            let display_name = resolved_name
                .unwrap_or_else(|| email.split('@').next().unwrap_or("OIDC User").to_string());
            let random_password = format!("Oidc!{}", random_b64url_32());
            let password_hash = AuthService::hash_password(&random_password)?;
            let inserted = sqlx::query(
                r#"
                INSERT INTO users (org_id, email, display_name, password_hash, role, status, avatar_color)
                VALUES ($1, $2, $3, $4, 'member', 'active', '#3b82f6')
                RETURNING id, org_id, email, display_name, role, status, avatar_color, created_at
                "#,
            )
            .bind(provider.org_id.as_uuid())
            .bind(&email)
            .bind(&display_name)
            .bind(&password_hash)
            .fetch_one(&mut *tx)
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed to auto-provision OIDC user: {err}"))
            })?;
            let created_user = row_to_user_summary(inserted)?;

            // Attach newly provisioned user to the organization's default space as Viewer.
            let default_space: Option<Uuid> = sqlx::query_scalar(
                "SELECT id FROM spaces WHERE org_id = $1 AND is_default = TRUE LIMIT 1",
            )
            .bind(provider.org_id.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(|err| AppError::Internal(format!("failed to look up default space: {err}")))?;
            if let Some(space_id) = default_space {
                sqlx::query(
                    r#"
                    INSERT INTO space_members (space_id, user_id, role)
                    VALUES ($1, $2, $3)
                    ON CONFLICT (space_id, user_id) DO NOTHING
                    "#,
                )
                .bind(space_id)
                .bind(created_user.id.as_uuid())
                .bind(SpaceRole::Viewer.as_str())
                .execute(&mut *tx)
                .await
                .map_err(|err| {
                    AppError::Internal(format!(
                        "failed to attach OIDC user to default space: {err}"
                    ))
                })?;
            }
            created_user
        } else {
            return Err(AppError::Forbidden(
                "user is not provisioned for this organization".into(),
            ));
        };

        let (token, session_id, expires_at) = self
            .auth
            .issue_session_in_tx(
                &mut tx,
                user.id,
                provider.org_id,
                user.role,
                &user.email,
                &user.display_name,
                user_agent,
                ip_addr,
            )
            .await?;

        self.audit
            .record_in_tx(
                &mut tx,
                provider.org_id,
                None,
                Some(user.id),
                "auth.oidc_login",
                "session",
                Some(&session_id.to_string()),
                json!({
                    "provider_slug": provider.slug,
                    "email": user.email,
                }),
                ip_addr,
            )
            .await?;

        tx.commit()
            .await
            .map_err(|err| AppError::Internal(format!("failed to commit OIDC login tx: {err}")))?;

        Ok(AuthResponse {
            token,
            expires_at,
            user,
            org,
        })
    }

    async fn load_enabled_provider_by_slug(&self, slug: &str) -> Result<StoredProvider, AppError> {
        let normalized = slug.trim().to_ascii_lowercase();
        let row = sqlx::query(
            r#"
            SELECT
                id, org_id, slug, issuer_url, client_id, client_secret_id,
                scopes, auto_provision, allow_private
            FROM oidc_providers
            WHERE slug = $1 AND enabled = TRUE
            LIMIT 1
            "#,
        )
        .bind(&normalized)
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to load OIDC provider: {err}")))?
        .ok_or_else(|| {
            AppError::NotFound(format!("enabled OIDC provider '{normalized}' not found"))
        })?;

        let secret_uuid: Option<Uuid> = row
            .try_get("client_secret_id")
            .map_err(map_col_err("client_secret_id"))?;

        Ok(StoredProvider {
            id: row.try_get("id").map_err(map_col_err("id"))?,
            org_id: OrgId::from_uuid(row.try_get("org_id").map_err(map_col_err("org_id"))?),
            slug: row.try_get("slug").map_err(map_col_err("slug"))?,
            issuer_url: row
                .try_get("issuer_url")
                .map_err(map_col_err("issuer_url"))?,
            client_id: row.try_get("client_id").map_err(map_col_err("client_id"))?,
            client_secret_id: secret_uuid.map(SecretId::from_uuid),
            scopes: row.try_get("scopes").map_err(map_col_err("scopes"))?,
            auto_provision: row
                .try_get("auto_provision")
                .map_err(map_col_err("auto_provision"))?,
            allow_private: row
                .try_get("allow_private")
                .map_err(map_col_err("allow_private"))?,
        })
    }

    async fn fetch_discovery(
        &self,
        client: &reqwest::Client,
        issuer_url: &str,
        allow_private: bool,
    ) -> Result<OidcDiscoveryDocument, AppError> {
        let discovery_url = format!(
            "{}/.well-known/openid-configuration",
            issuer_url.trim_end_matches('/')
        );
        Self::validate_oidc_endpoint(&discovery_url, allow_private)?;

        let resp = client.get(&discovery_url).send().await.map_err(|err| {
            AppError::Internal(format!("failed to fetch OIDC discovery document: {err}"))
        })?;
        if !resp.status().is_success() {
            return Err(AppError::Internal(format!(
                "OIDC discovery endpoint returned HTTP {}",
                resp.status()
            )));
        }

        let doc: OidcDiscoveryDocument = resp.json().await.map_err(|err| {
            AppError::Internal(format!("invalid OIDC discovery document JSON: {err}"))
        })?;
        Self::validate_discovery_endpoints(&doc, allow_private)?;
        Ok(doc)
    }

    async fn verify_id_token(
        &self,
        client: &reqwest::Client,
        doc: &OidcDiscoveryDocument,
        provider: &StoredProvider,
        id_token: &str,
        expected_nonce: &str,
        client_secret: Option<&str>,
    ) -> Result<IdTokenClaims, AppError> {
        let header = decode_header(id_token).map_err(|err| {
            AppError::Unauthorized(format!("invalid OIDC id_token header: {err}"))
        })?;

        let decoding_key = match header.alg {
            Algorithm::HS256 => {
                let secret = client_secret.ok_or_else(|| {
                    AppError::Unauthorized(
                        "HS256 id_token requires configured client_secret".into(),
                    )
                })?;
                DecodingKey::from_secret(secret.as_bytes())
            }
            Algorithm::RS256 | Algorithm::ES256 => {
                Self::validate_oidc_endpoint(&doc.jwks_uri, provider.allow_private)?;
                let jwks_resp = client.get(&doc.jwks_uri).send().await.map_err(|err| {
                    AppError::Unauthorized(format!("failed to fetch OIDC JWKS: {err}"))
                })?;
                if !jwks_resp.status().is_success() {
                    return Err(AppError::Unauthorized(format!(
                        "OIDC JWKS endpoint returned HTTP {}",
                        jwks_resp.status()
                    )));
                }
                let jwks: JwksDocument = jwks_resp.json().await.map_err(|err| {
                    AppError::Unauthorized(format!("invalid OIDC JWKS JSON: {err}"))
                })?;
                select_jwk_decoding_key(&jwks, header.alg, header.kid.as_deref())?
            }
            other => {
                return Err(AppError::Unauthorized(format!(
                    "unsupported OIDC id_token algorithm '{other:?}'"
                )));
            }
        };

        let mut validation = Validation::new(header.alg);
        validation.validate_exp = true;
        validation.validate_aud = false; // Validated explicitly below to support string or array `aud`.
        let token_data = decode::<IdTokenClaims>(id_token, &decoding_key, &validation)
            .map_err(|err| AppError::Unauthorized(format!("invalid OIDC id_token: {err}")))?;
        let claims = token_data.claims;

        // Validate issuer matches discovery issuer or configured issuer_url.
        let claim_iss = claims
            .iss
            .as_deref()
            .map(|s| s.trim().trim_end_matches('/'))
            .unwrap_or("");
        let doc_iss = doc.issuer.trim().trim_end_matches('/');
        let cfg_iss = provider.issuer_url.trim().trim_end_matches('/');
        if claim_iss.is_empty() || (claim_iss != doc_iss && claim_iss != cfg_iss) {
            return Err(AppError::Unauthorized(
                "OIDC id_token issuer mismatch".into(),
            ));
        }

        // Validate audience contains client_id.
        let aud_matches = match &claims.aud {
            Some(serde_json::Value::String(s)) => s == &provider.client_id,
            Some(serde_json::Value::Array(arr)) => arr
                .iter()
                .any(|v| v.as_str() == Some(provider.client_id.as_str())),
            _ => false,
        };
        if !aud_matches {
            return Err(AppError::Unauthorized(
                "OIDC id_token audience mismatch".into(),
            ));
        }

        // Validate nonce matches the stored PKCE state nonce.
        if claims.nonce.as_deref() != Some(expected_nonce) {
            return Err(AppError::Unauthorized(
                "OIDC id_token nonce mismatch".into(),
            ));
        }

        Ok(claims)
    }
}

fn select_jwk_decoding_key(
    jwks: &JwksDocument,
    alg: Algorithm,
    kid: Option<&str>,
) -> Result<DecodingKey, AppError> {
    let expected_kty = match alg {
        Algorithm::RS256 => "RSA",
        Algorithm::ES256 => "EC",
        _ => {
            return Err(AppError::Unauthorized(format!(
                "unsupported JWKS algorithm '{alg:?}'"
            )));
        }
    };

    let matched = jwks
        .keys
        .iter()
        .find(|k| {
            k.kty == expected_kty
                && match kid {
                    Some(wanted) => k.kid.as_deref() == Some(wanted),
                    None => true,
                }
        })
        .or_else(|| jwks.keys.iter().find(|k| k.kty == expected_kty))
        .ok_or_else(|| {
            AppError::Unauthorized(format!("no matching {expected_kty} key found in OIDC JWKS"))
        })?;

    match alg {
        Algorithm::RS256 => {
            let n = matched
                .n
                .as_deref()
                .ok_or_else(|| AppError::Unauthorized("RSA JWK missing 'n' component".into()))?;
            let e = matched
                .e
                .as_deref()
                .ok_or_else(|| AppError::Unauthorized("RSA JWK missing 'e' component".into()))?;
            DecodingKey::from_rsa_components(n, e)
                .map_err(|err| AppError::Unauthorized(format!("invalid RSA JWK: {err}")))
        }
        Algorithm::ES256 => {
            let x = matched
                .x
                .as_deref()
                .ok_or_else(|| AppError::Unauthorized("EC JWK missing 'x' component".into()))?;
            let y = matched
                .y
                .as_deref()
                .ok_or_else(|| AppError::Unauthorized("EC JWK missing 'y' component".into()))?;
            DecodingKey::from_ec_components(x, y)
                .map_err(|err| AppError::Unauthorized(format!("invalid EC JWK: {err}")))
        }
        _ => Err(AppError::Unauthorized("unsupported JWKS algorithm".into())),
    }
}

fn validate_slug(raw: &str) -> Result<String, AppError> {
    let slug = raw.trim().to_ascii_lowercase();
    let valid_len = (2..=64).contains(&slug.len());
    let valid_chars = slug
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_');
    if !valid_len || !valid_chars {
        return Err(AppError::BadRequest(
            "OIDC provider slug must be 2..=64 lowercase alphanumeric, '-', or '_' characters"
                .into(),
        ));
    }
    Ok(slug)
}

fn validate_redirect_uri(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed)
        .map_err(|err| AppError::BadRequest(format!("invalid redirect_uri: {err}")))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed.to_string()),
        scheme => Err(AppError::BadRequest(format!(
            "redirect_uri scheme '{scheme}' is not allowed (must be http or https)"
        ))),
    }
}

fn random_b64url_32() -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

#[must_use]
pub fn compute_pkce_s256_challenge(code_verifier: &str) -> String {
    let digest = Sha256::digest(code_verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

fn require_org_admin(principal: &Principal) -> Result<(), AppError> {
    if matches!(principal.role, Role::Owner | Role::Admin) {
        Ok(())
    } else {
        Err(AppError::Forbidden(
            "organization owner or admin role is required".into(),
        ))
    }
}

fn row_to_provider_summary(row: sqlx::postgres::PgRow) -> Result<OidcProviderSummary, AppError> {
    let secret_id: Option<Uuid> = row
        .try_get("client_secret_id")
        .map_err(map_col_err("client_secret_id"))?;
    Ok(OidcProviderSummary {
        id: row.try_get("id").map_err(map_col_err("id"))?,
        org_id: OrgId::from_uuid(row.try_get("org_id").map_err(map_col_err("org_id"))?),
        slug: row.try_get("slug").map_err(map_col_err("slug"))?,
        display_name: row
            .try_get("display_name")
            .map_err(map_col_err("display_name"))?,
        issuer_url: row
            .try_get("issuer_url")
            .map_err(map_col_err("issuer_url"))?,
        client_id: row.try_get("client_id").map_err(map_col_err("client_id"))?,
        has_client_secret: secret_id.is_some(),
        scopes: row.try_get("scopes").map_err(map_col_err("scopes"))?,
        auto_provision: row
            .try_get("auto_provision")
            .map_err(map_col_err("auto_provision"))?,
        enabled: row.try_get("enabled").map_err(map_col_err("enabled"))?,
        allow_private: row
            .try_get("allow_private")
            .map_err(map_col_err("allow_private"))?,
        created_at: row
            .try_get("created_at")
            .map_err(map_col_err("created_at"))?,
        updated_at: row
            .try_get("updated_at")
            .map_err(map_col_err("updated_at"))?,
    })
}

fn row_to_user_summary(row: sqlx::postgres::PgRow) -> Result<UserSummary, AppError> {
    let id = UserId::from_uuid(row.try_get::<Uuid, _>("id").map_err(map_col_err("id"))?);
    let org_id = OrgId::from_uuid(
        row.try_get::<Uuid, _>("org_id")
            .map_err(map_col_err("org_id"))?,
    );
    let email: String = row.try_get("email").map_err(map_col_err("email"))?;
    let display_name: String = row
        .try_get("display_name")
        .map_err(map_col_err("display_name"))?;
    let role: Role = row
        .try_get::<String, _>("role")
        .map_err(map_col_err("role"))?
        .parse()?;
    let status: UserStatus = row
        .try_get::<String, _>("status")
        .map_err(map_col_err("status"))?
        .parse()?;
    let avatar_color: String = row
        .try_get("avatar_color")
        .map_err(map_col_err("avatar_color"))?;
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(map_col_err("created_at"))?;

    Ok(UserSummary {
        id,
        org_id,
        email,
        display_name,
        role,
        status,
        avatar_color,
        created_at,
    })
}

fn is_unique_violation(err: &sqlx::Error) -> bool {
    err.as_database_error()
        .and_then(|db_err| db_err.code())
        .is_some_and(|code| code == "23505")
}

fn map_col_err(col: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("failed reading oidc column '{col}': {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_url(scheme: &str, host: &str, path: &str) -> String {
        format!("{scheme}://{host}{path}")
    }

    #[test]
    fn oidc_endpoint_ssrf_and_unconditional_imds_blocking() -> Result<(), Box<dyn std::error::Error>>
    {
        // Public HTTPS issuer allowed.
        let ok = OidcService::validate_oidc_endpoint(
            &mk_url("https", "accounts.google.com", ""),
            false,
        )?;
        assert_eq!(ok.host_str(), Some("accounts.google.com"));

        // Loopback, RFC1918, and IMDS blocked when allow_private = false.
        for blocked in [
            mk_url("http", "127.0.0.1:8080", "/realms/demo"),
            mk_url("http", "10.0.0.1", "/realms/demo"),
            mk_url("http", "169.254.169.254", "/latest/meta-data/"),
            mk_url("http", "[fe80::1]", "/"),
            mk_url("http", "metadata.google.internal", "/computeMetadata/v1/"),
            mk_url("http", "metadata.goog", "/"),
            mk_url("http", "instance-data", "/"),
        ] {
            assert!(
                matches!(
                    OidcService::validate_oidc_endpoint(&blocked, false),
                    Err(AppError::Forbidden(_))
                ),
                "expected '{blocked}' to be blocked when allow_private=false"
            );
        }

        // Loopback / RFC1918 allowed when allow_private = true (e.g. local Keycloak/Dex),
        // but IMDS & link-local MUST remain unconditionally blocked.
        let local_idp = OidcService::validate_oidc_endpoint(
            &mk_url("http", "127.0.0.1:8080", "/realms/dev"),
            true,
        )?;
        assert_eq!(local_idp.port(), Some(8080));

        for always_blocked in [
            mk_url("http", "169.254.169.254", "/latest/meta-data/"),
            mk_url("http", "[fe80::1]", "/"),
            mk_url("http", "[64:ff9b::a9fe:a9fe]", "/jwks.json"),
            mk_url("http", "[64:ff9b:1::1]", "/"),
            mk_url("http", "metadata.google.internal", "/"),
            mk_url("http", "metadata.goog", "/"),
            mk_url("http", "instance-data", "/"),
        ] {
            assert!(
                matches!(
                    OidcService::validate_oidc_endpoint(&always_blocked, false),
                    Err(AppError::Forbidden(_))
                ),
                "expected '{always_blocked}' to be blocked when allow_private=false"
            );
            assert!(
                matches!(
                    OidcService::validate_oidc_endpoint(&always_blocked, true),
                    Err(AppError::Forbidden(_))
                ),
                "expected '{always_blocked}' to remain blocked even when allow_private=true"
            );
        }

        // Discovery document validation rejects poisoned token/jwks/userinfo endpoints.
        let poisoned_doc = OidcDiscoveryDocument {
            issuer: mk_url("https", "idp.example.com", ""),
            authorization_endpoint: mk_url("https", "idp.example.com", "/authorize"),
            token_endpoint: mk_url("http", "169.254.169.254", "/latest/meta-data/"),
            jwks_uri: mk_url("https", "idp.example.com", "/jwks.json"),
            userinfo_endpoint: None,
        };
        assert!(matches!(
            OidcService::validate_discovery_endpoints(&poisoned_doc, true),
            Err(AppError::Forbidden(_))
        ));
        Ok(())
    }

    #[test]
    fn pkce_s256_challenge_matches_rfc7636_vector() {
        // RFC 7636 Appendix B test vector.
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let expected = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
        assert_eq!(compute_pkce_s256_challenge(verifier), expected);
    }
}
