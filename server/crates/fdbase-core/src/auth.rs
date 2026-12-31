//! Authentication, Argon2id password hashing, vault-derived HS256 JWTs, DB-backed sessions,
//! SHA-256 scoped API tokens, and org RBAC.

use argon2::Argon2;
use argon2::password_hash::rand_core::OsRng;
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Duration, Utc};
use fdbase_platform::db::DbPool;
use fdbase_platform::vault::MasterVault;
use fdbase_proto::dto::auth::{
    ApiTokenSummary, AuthResponse, CreateApiTokenRequest, CreateMemberRequest,
    CreatedApiTokenResponse, LoginRequest, OrgSummary, SessionSummary, UpdateMemberRequest,
    UserSummary,
};
use fdbase_proto::{AppError, OrgId, Principal, Role, SessionId, UserId, UserStatus};
use jsonwebtoken::{Algorithm, DecodingKey, EncodingKey, Header, Validation, decode, encode};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::{Postgres, Row, Transaction};
use uuid::Uuid;

use crate::audit::AuditService;

const JWT_SUBKEY_PURPOSE: &str = "fdbase.auth.jwt.hs256";
const DEFAULT_SESSION_TTL_HOURS: i64 = 24 * 7;
const MIN_PASSWORD_LEN: usize = 8;

/// Prefix for personal scoped API tokens.
pub const API_TOKEN_PREFIX: &str = "fdb_pat_";
/// Number of characters stored as non-secret display prefix for an API token.
const API_TOKEN_DISPLAY_PREFIX_LEN: usize = 12;
const DEFAULT_API_TOKEN_TTL_DAYS: i64 = 30;
const MAX_API_TOKEN_TTL_DAYS: i64 = 90;
const MAX_API_TOKEN_NAME_LEN: usize = 120;

/// JWT claims embedded in signed HS256 bearer tokens.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JwtClaims {
    pub sub: String,
    pub org_id: String,
    pub sid: String,
    pub role: String,
    pub email: String,
    pub name: String,
    pub iat: i64,
    pub exp: i64,
}

/// Core authentication, session lifecycle, scoped API token, and organization member service.
#[derive(Debug, Clone)]
pub struct AuthService {
    pub(crate) db: DbPool,
    vault: MasterVault,
    pub(crate) audit: AuditService,
}

impl AuthService {
    #[must_use]
    pub const fn new(db: DbPool, vault: MasterVault, audit: AuditService) -> Self {
        Self { db, vault, audit }
    }

    /// Hashes a plaintext password using Argon2id with a random salt.
    pub fn hash_password(password: &str) -> Result<String, AppError> {
        if password.len() < MIN_PASSWORD_LEN {
            return Err(AppError::BadRequest(format!(
                "password must be at least {MIN_PASSWORD_LEN} characters"
            )));
        }
        let salt = SaltString::generate(&mut OsRng);
        let hash = Argon2::default()
            .hash_password(password.as_bytes(), &salt)
            .map_err(|err| AppError::Internal(format!("password hashing failed: {err}")))?;
        Ok(hash.to_string())
    }

    /// Verifies a plaintext password against a stored PHC Argon2 hash.
    pub fn verify_password(password: &str, password_hash: &str) -> Result<bool, AppError> {
        let parsed = PasswordHash::new(password_hash)
            .map_err(|err| AppError::Internal(format!("stored password hash is invalid: {err}")))?;
        match Argon2::default().verify_password(password.as_bytes(), &parsed) {
            Ok(()) => Ok(true),
            Err(argon2::password_hash::Error::Password) => Ok(false),
            Err(err) => Err(AppError::Internal(format!(
                "password verification error: {err}"
            ))),
        }
    }

    /// Computes the lowercase SHA-256 hex digest of a raw bearer token for DB storage.
    #[must_use]
    pub fn hash_token(raw_token: &str) -> String {
        let digest = Sha256::digest(raw_token.as_bytes());
        hex::encode(digest)
    }

    /// Generates a new cryptographically random personal API token, its display prefix,
    /// and its lowercase SHA-256 hex hash.
    #[must_use]
    pub fn generate_api_token() -> (String, String, String) {
        let mut bytes = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut bytes);
        let raw_token = format!("{API_TOKEN_PREFIX}{}", URL_SAFE_NO_PAD.encode(bytes));
        let prefix: String = raw_token
            .chars()
            .take(API_TOKEN_DISPLAY_PREFIX_LEN)
            .collect();
        let hash = Self::hash_token(&raw_token);
        (raw_token, prefix, hash)
    }

    /// Validates and normalizes API token scopes (`read`, `write`).
    pub fn normalize_api_token_scopes(raw_scopes: &[String]) -> Result<Vec<String>, AppError> {
        if raw_scopes.is_empty() {
            return Ok(vec!["read".to_string()]);
        }
        let mut normalized: Vec<String> = Vec::with_capacity(raw_scopes.len());
        for raw in raw_scopes {
            let scope = raw.trim().to_ascii_lowercase();
            match scope.as_str() {
                "read" | "write" => {
                    if !normalized.contains(&scope) {
                        normalized.push(scope);
                    }
                }
                other => {
                    return Err(AppError::BadRequest(format!(
                        "unsupported API token scope '{other}' (allowed: 'read', 'write')"
                    )));
                }
            }
        }
        normalized.sort();
        Ok(normalized)
    }

    /// Validates an API token lifetime in days (`1..=90`, default `30`).
    pub fn validate_api_token_ttl_days(expires_in_days: Option<i64>) -> Result<i64, AppError> {
        let days = expires_in_days.unwrap_or(DEFAULT_API_TOKEN_TTL_DAYS);
        if !(1..=MAX_API_TOKEN_TTL_DAYS).contains(&days) {
            return Err(AppError::BadRequest(format!(
                "expires_in_days must be between 1 and {MAX_API_TOKEN_TTL_DAYS}"
            )));
        }
        Ok(days)
    }

    /// Signs an HS256 JWT using a deterministic subkey derived via SHA-256 from `MasterVault`.
    pub fn sign_jwt(
        &self,
        principal: &Principal,
        expires_at: DateTime<Utc>,
    ) -> Result<String, AppError> {
        let secret = self.vault.derive_subkey(JWT_SUBKEY_PURPOSE);
        let now = Utc::now().timestamp();
        let claims = JwtClaims {
            sub: principal.user_id.to_string(),
            org_id: principal.org_id.to_string(),
            sid: principal.session_id.to_string(),
            role: principal.role.as_str().to_string(),
            email: principal.email.clone(),
            name: principal.display_name.clone(),
            iat: now,
            exp: expires_at.timestamp(),
        };
        encode(
            &Header::new(Algorithm::HS256),
            &claims,
            &EncodingKey::from_secret(&secret),
        )
        .map_err(|err| AppError::Internal(format!("failed to sign JWT: {err}")))
    }

    /// Verifies an HS256 JWT signature and expiration using the vault-derived signing key.
    pub fn verify_jwt(&self, raw_token: &str) -> Result<JwtClaims, AppError> {
        let token = strip_bearer(raw_token);
        if token.is_empty() {
            return Err(AppError::Unauthorized(
                "missing authentication token".into(),
            ));
        }
        let secret = self.vault.derive_subkey(JWT_SUBKEY_PURPOSE);
        let mut validation = Validation::new(Algorithm::HS256);
        validation.validate_exp = true;
        let data = decode::<JwtClaims>(token, &DecodingKey::from_secret(&secret), &validation)
            .map_err(|err| AppError::Unauthorized(format!("invalid or expired token: {err}")))?;
        Ok(data.claims)
    }

    /// Issues a signed JWT and persists its SHA-256 hash in `sessions` within an active transaction.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn issue_session_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        user_id: UserId,
        org_id: OrgId,
        role: Role,
        email: &str,
        display_name: &str,
        user_agent: Option<&str>,
        ip_addr: Option<&str>,
    ) -> Result<(String, SessionId, DateTime<Utc>), AppError> {
        let session_id = SessionId::new();
        let expires_at = Utc::now() + Duration::hours(DEFAULT_SESSION_TTL_HOURS);
        let principal = Principal {
            user_id,
            org_id,
            role,
            email: email.to_string(),
            display_name: display_name.to_string(),
            session_id,
        };
        let token = self.sign_jwt(&principal, expires_at)?;
        let token_hash = Self::hash_token(&token);

        sqlx::query(
            r#"
            INSERT INTO sessions (id, user_id, org_id, token_hash, user_agent, ip_addr, expires_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            "#,
        )
        .bind(session_id.as_uuid())
        .bind(user_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(&token_hash)
        .bind(user_agent)
        .bind(ip_addr)
        .bind(expires_at)
        .execute(&mut **tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed to create session: {err}")))?;

        Ok((token, session_id, expires_at))
    }

    /// Authenticates a user by email and password, creating a DB-backed session and JWT.
    pub async fn login(
        &self,
        req: LoginRequest,
        user_agent: Option<&str>,
        ip_addr: Option<&str>,
    ) -> Result<AuthResponse, AppError> {
        let email = req.email.trim().to_ascii_lowercase();
        if email.is_empty() || req.password.is_empty() {
            return Err(AppError::Unauthorized("invalid email or password".into()));
        }

        let row = sqlx::query(
            r#"
            SELECT
                u.id AS user_id,
                u.org_id,
                u.email,
                u.display_name,
                u.password_hash,
                u.role,
                u.status,
                u.avatar_color,
                u.created_at AS user_created_at,
                o.slug AS org_slug,
                o.name AS org_name,
                o.brand_json AS org_brand_json,
                o.created_at AS org_created_at
            FROM users u
            JOIN orgs o ON o.id = u.org_id
            WHERE lower(u.email) = $1
            LIMIT 1
            "#,
        )
        .bind(&email)
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to query user on login: {err}")))?
        .ok_or_else(|| AppError::Unauthorized("invalid email or password".into()))?;

        let status_str: String = row.try_get("status").map_err(map_col_err("status"))?;
        let status: UserStatus = status_str.parse()?;
        if status != UserStatus::Active {
            return Err(AppError::Forbidden("user account is disabled".into()));
        }

        let password_hash: String = row
            .try_get("password_hash")
            .map_err(map_col_err("password_hash"))?;
        if !Self::verify_password(&req.password, &password_hash)? {
            return Err(AppError::Unauthorized("invalid email or password".into()));
        }

        let user_id = UserId::from_uuid(row.try_get("user_id").map_err(map_col_err("user_id"))?);
        let org_id = OrgId::from_uuid(row.try_get("org_id").map_err(map_col_err("org_id"))?);
        let stored_email: String = row.try_get("email").map_err(map_col_err("email"))?;
        let display_name: String = row
            .try_get("display_name")
            .map_err(map_col_err("display_name"))?;
        let role: Role = row
            .try_get::<String, _>("role")
            .map_err(map_col_err("role"))?
            .parse()?;
        let avatar_color: String = row
            .try_get("avatar_color")
            .map_err(map_col_err("avatar_color"))?;
        let user_created_at: DateTime<Utc> = row
            .try_get("user_created_at")
            .map_err(map_col_err("user_created_at"))?;
        let org_slug: String = row.try_get("org_slug").map_err(map_col_err("org_slug"))?;
        let org_name: String = row.try_get("org_name").map_err(map_col_err("org_name"))?;
        let org_brand_json: serde_json::Value = row
            .try_get("org_brand_json")
            .map_err(map_col_err("org_brand_json"))?;
        let org_created_at: DateTime<Utc> = row
            .try_get("org_created_at")
            .map_err(map_col_err("org_created_at"))?;

        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|err| AppError::Internal(format!("failed to begin login tx: {err}")))?;

        let (token, session_id, expires_at) = self
            .issue_session_in_tx(
                &mut tx,
                user_id,
                org_id,
                role,
                &stored_email,
                &display_name,
                user_agent,
                ip_addr,
            )
            .await?;

        self.audit
            .record_in_tx(
                &mut tx,
                org_id,
                None,
                Some(user_id),
                "auth.login",
                "session",
                Some(&session_id.to_string()),
                json!({ "email": stored_email }),
                ip_addr,
            )
            .await?;

        tx.commit()
            .await
            .map_err(|err| AppError::Internal(format!("failed to commit login tx: {err}")))?;

        Ok(AuthResponse {
            token,
            expires_at,
            user: UserSummary {
                id: user_id,
                org_id,
                email: stored_email,
                display_name,
                role,
                status,
                avatar_color,
                created_at: user_created_at,
            },
            org: OrgSummary {
                id: org_id,
                slug: org_slug,
                name: org_name,
                brand_json: org_brand_json,
                created_at: org_created_at,
            },
        })
    }

    /// Validates a raw bearer token (either a scoped `fdb_pat_` API token or an HS256 session JWT)
    /// and enforces `write` scope when `is_write` is `true` for API tokens.
    pub async fn authenticate_token_for_method(
        &self,
        raw_token: &str,
        is_write: bool,
    ) -> Result<Principal, AppError> {
        let token = strip_bearer(raw_token);
        if token.is_empty() {
            return Err(AppError::Unauthorized(
                "missing authentication token".into(),
            ));
        }

        if token.starts_with(API_TOKEN_PREFIX) {
            return self.authenticate_api_token(token, is_write).await;
        }

        let _claims = self.verify_jwt(token)?;
        let token_hash = Self::hash_token(token);

        let row = sqlx::query(
            r#"
            SELECT
                s.id AS session_id,
                u.id AS user_id,
                u.org_id,
                u.role,
                u.email,
                u.display_name,
                u.status
            FROM sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = $1
              AND s.revoked_at IS NULL
              AND s.expires_at > now()
            LIMIT 1
            "#,
        )
        .bind(&token_hash)
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to validate session: {err}")))?
        .ok_or_else(|| AppError::Unauthorized("session is invalid, expired, or revoked".into()))?;

        let status: UserStatus = row
            .try_get::<String, _>("status")
            .map_err(map_col_err("status"))?
            .parse()?;
        if status != UserStatus::Active {
            return Err(AppError::Forbidden("user account is disabled".into()));
        }

        let session_id = SessionId::from_uuid(
            row.try_get("session_id")
                .map_err(map_col_err("session_id"))?,
        );
        let user_id = UserId::from_uuid(row.try_get("user_id").map_err(map_col_err("user_id"))?);
        let org_id = OrgId::from_uuid(row.try_get("org_id").map_err(map_col_err("org_id"))?);
        let role: Role = row
            .try_get::<String, _>("role")
            .map_err(map_col_err("role"))?
            .parse()?;
        let email: String = row.try_get("email").map_err(map_col_err("email"))?;
        let display_name: String = row
            .try_get("display_name")
            .map_err(map_col_err("display_name"))?;

        Ok(Principal {
            user_id,
            org_id,
            role,
            email,
            display_name,
            session_id,
        })
    }

    async fn authenticate_api_token(
        &self,
        token: &str,
        is_write: bool,
    ) -> Result<Principal, AppError> {
        let token_hash = Self::hash_token(token);

        let row = sqlx::query(
            r#"
            SELECT
                t.id AS token_id,
                t.scopes_json,
                u.id AS user_id,
                u.org_id,
                u.role,
                u.email,
                u.display_name,
                u.status
            FROM api_tokens t
            JOIN users u ON u.id = t.user_id
            WHERE t.token_hash = $1
              AND t.revoked_at IS NULL
              AND t.expires_at > now()
            LIMIT 1
            "#,
        )
        .bind(&token_hash)
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to validate API token: {err}")))?
        .ok_or_else(|| {
            AppError::Unauthorized("API token is invalid, expired, or revoked".into())
        })?;

        let status: UserStatus = row
            .try_get::<String, _>("status")
            .map_err(map_col_err("status"))?
            .parse()?;
        if status != UserStatus::Active {
            return Err(AppError::Forbidden("user account is disabled".into()));
        }

        let scopes_json: serde_json::Value = row
            .try_get("scopes_json")
            .map_err(map_col_err("scopes_json"))?;
        let scopes: Vec<String> = serde_json::from_value(scopes_json)
            .map_err(|err| AppError::Internal(format!("invalid api_tokens.scopes_json: {err}")))?;

        if is_write && !scopes.iter().any(|s| s == "write") {
            return Err(AppError::Forbidden("API token lacks 'write' scope".into()));
        }

        let token_id: Uuid = row.try_get("token_id").map_err(map_col_err("token_id"))?;
        let user_id = UserId::from_uuid(row.try_get("user_id").map_err(map_col_err("user_id"))?);
        let org_id = OrgId::from_uuid(row.try_get("org_id").map_err(map_col_err("org_id"))?);
        let role: Role = row
            .try_get::<String, _>("role")
            .map_err(map_col_err("role"))?
            .parse()?;
        let email: String = row.try_get("email").map_err(map_col_err("email"))?;
        let display_name: String = row
            .try_get("display_name")
            .map_err(map_col_err("display_name"))?;

        // Best-effort last_used_at update.
        let _ = sqlx::query("UPDATE api_tokens SET last_used_at = now() WHERE id = $1")
            .bind(token_id)
            .execute(self.db.pool())
            .await;

        Ok(Principal {
            user_id,
            org_id,
            role,
            email,
            display_name,
            session_id: SessionId::from_uuid(token_id),
        })
    }

    /// Validates a raw JWT/bearer token against signature, expiry, active DB session, and user status.
    pub async fn authenticate_token(&self, raw_token: &str) -> Result<Principal, AppError> {
        self.authenticate_token_for_method(raw_token, false).await
    }

    /// Revokes the DB session matching `raw_token` by setting `revoked_at = now()`.
    pub async fn logout(&self, raw_token: &str) -> Result<(), AppError> {
        let token = strip_bearer(raw_token);
        if token.is_empty() {
            return Ok(());
        }
        let token_hash = Self::hash_token(token);
        sqlx::query(
            "UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL",
        )
        .bind(&token_hash)
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to revoke session: {err}")))?;
        Ok(())
    }

    /// Lists all active (unrevoked, unexpired) sessions for the calling user.
    pub async fn list_sessions(
        &self,
        principal: &Principal,
    ) -> Result<Vec<SessionSummary>, AppError> {
        let rows = sqlx::query(
            r#"
            SELECT id, user_agent, ip_addr, expires_at, created_at
            FROM sessions
            WHERE user_id = $1
              AND org_id = $2
              AND revoked_at IS NULL
              AND expires_at > now()
            ORDER BY created_at DESC
            "#,
        )
        .bind(principal.user_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to list sessions: {err}")))?;

        let current_sid = principal.session_id.as_uuid();
        rows.into_iter()
            .map(|row| {
                let id: Uuid = row.try_get("id").map_err(map_col_err("id"))?;
                let user_agent: Option<String> = row
                    .try_get("user_agent")
                    .map_err(map_col_err("user_agent"))?;
                let ip_addr: Option<String> =
                    row.try_get("ip_addr").map_err(map_col_err("ip_addr"))?;
                let expires_at: DateTime<Utc> = row
                    .try_get("expires_at")
                    .map_err(map_col_err("expires_at"))?;
                let created_at: DateTime<Utc> = row
                    .try_get("created_at")
                    .map_err(map_col_err("created_at"))?;
                Ok(SessionSummary {
                    id: SessionId::from_uuid(id),
                    user_agent,
                    ip_addr,
                    is_current: id == current_sid,
                    expires_at,
                    created_at,
                })
            })
            .collect()
    }

    /// Revokes an active session by ID (allowed for the session owner or an Org Owner/Admin).
    pub async fn revoke_session(
        &self,
        principal: &Principal,
        session_id: SessionId,
    ) -> Result<(), AppError> {
        let row = sqlx::query("SELECT user_id FROM sessions WHERE id = $1 AND org_id = $2")
            .bind(session_id.as_uuid())
            .bind(principal.org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed to load session: {err}")))?
            .ok_or_else(|| AppError::NotFound(format!("session '{session_id}' not found")))?;

        let owner_user_id =
            UserId::from_uuid(row.try_get("user_id").map_err(map_col_err("user_id"))?);
        if owner_user_id != principal.user_id
            && !matches!(principal.role, Role::Owner | Role::Admin)
        {
            return Err(AppError::Forbidden(
                "cannot revoke another user's session".into(),
            ));
        }

        sqlx::query(
            "UPDATE sessions SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL",
        )
        .bind(session_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to revoke session: {err}")))?;

        self.audit
            .record(
                principal.org_id,
                None,
                Some(principal.user_id),
                "auth.session_revoked",
                "session",
                Some(&session_id.to_string()),
                json!({ "target_user_id": owner_user_id.to_string() }),
                None,
            )
            .await?;

        Ok(())
    }

    /// Lists all personal API tokens belonging to `principal.user_id` in `principal.org_id`.
    pub async fn list_api_tokens(
        &self,
        principal: &Principal,
    ) -> Result<Vec<ApiTokenSummary>, AppError> {
        let rows = sqlx::query(
            r#"
            SELECT id, org_id, user_id, name, token_prefix, scopes_json, expires_at, last_used_at, revoked_at, created_at
            FROM api_tokens
            WHERE user_id = $1 AND org_id = $2
            ORDER BY created_at DESC
            "#,
        )
        .bind(principal.user_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to list API tokens: {err}")))?;

        rows.into_iter().map(row_to_api_token_summary).collect()
    }

    /// Creates a new scoped personal API token and returns the plaintext token once.
    pub async fn create_api_token(
        &self,
        principal: &Principal,
        req: CreateApiTokenRequest,
    ) -> Result<CreatedApiTokenResponse, AppError> {
        let name = req.name.trim();
        if name.is_empty() || name.chars().count() > MAX_API_TOKEN_NAME_LEN {
            return Err(AppError::BadRequest(format!(
                "API token name must be 1..={MAX_API_TOKEN_NAME_LEN} characters"
            )));
        }

        let scopes = Self::normalize_api_token_scopes(&req.scopes)?;
        let ttl_days = Self::validate_api_token_ttl_days(req.expires_in_days)?;
        let expires_at = Utc::now() + Duration::days(ttl_days);
        let (raw_token, token_prefix, token_hash) = Self::generate_api_token();
        let scopes_json = serde_json::to_value(&scopes)
            .map_err(|err| AppError::Internal(format!("failed serializing scopes: {err}")))?;

        let row = sqlx::query(
            r#"
            INSERT INTO api_tokens (org_id, user_id, name, token_prefix, token_hash, scopes_json, expires_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING id, org_id, user_id, name, token_prefix, scopes_json, expires_at, last_used_at, revoked_at, created_at
            "#,
        )
        .bind(principal.org_id.as_uuid())
        .bind(principal.user_id.as_uuid())
        .bind(name)
        .bind(&token_prefix)
        .bind(&token_hash)
        .bind(&scopes_json)
        .bind(expires_at)
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to create API token: {err}")))?;

        let summary = row_to_api_token_summary(row)?;
        self.audit
            .record(
                principal.org_id,
                None,
                Some(principal.user_id),
                "auth.api_token_created",
                "api_token",
                Some(&summary.id.to_string()),
                json!({
                    "name": summary.name,
                    "token_prefix": summary.token_prefix,
                    "scopes": summary.scopes,
                    "expires_at": summary.expires_at,
                }),
                None,
            )
            .await?;

        Ok(CreatedApiTokenResponse {
            token: raw_token,
            summary,
        })
    }

    /// Atomically rotates an active API token (revoking the old token and issuing a fresh replacement).
    pub async fn rotate_api_token(
        &self,
        principal: &Principal,
        token_id: Uuid,
    ) -> Result<CreatedApiTokenResponse, AppError> {
        let mut tx =
            self.db.pool().begin().await.map_err(|err| {
                AppError::Internal(format!("failed to begin rotate token tx: {err}"))
            })?;

        let existing_row = sqlx::query(
            r#"
            SELECT id, org_id, user_id, name, scopes_json, expires_at, created_at
            FROM api_tokens
            WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL
            FOR UPDATE
            "#,
        )
        .bind(token_id)
        .bind(principal.org_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed to load API token for rotation: {err}")))?
        .ok_or_else(|| AppError::NotFound(format!("active API token '{token_id}' not found")))?;

        let owner_user_id = UserId::from_uuid(
            existing_row
                .try_get("user_id")
                .map_err(map_col_err("user_id"))?,
        );
        if owner_user_id != principal.user_id
            && !matches!(principal.role, Role::Owner | Role::Admin)
        {
            return Err(AppError::Forbidden(
                "cannot rotate another user's API token".into(),
            ));
        }

        let name: String = existing_row.try_get("name").map_err(map_col_err("name"))?;
        let scopes_json: serde_json::Value = existing_row
            .try_get("scopes_json")
            .map_err(map_col_err("scopes_json"))?;
        let old_expires_at: DateTime<Utc> = existing_row
            .try_get("expires_at")
            .map_err(map_col_err("expires_at"))?;
        let old_created_at: DateTime<Utc> = existing_row
            .try_get("created_at")
            .map_err(map_col_err("created_at"))?;

        // Preserve original TTL duration if valid, else default 30d, strictly capped at 90d.
        let original_days = (old_expires_at - old_created_at).num_days();
        let ttl_days = if (1..=MAX_API_TOKEN_TTL_DAYS).contains(&original_days) {
            original_days
        } else {
            DEFAULT_API_TOKEN_TTL_DAYS
        };
        let new_expires_at = Utc::now() + Duration::days(ttl_days);

        sqlx::query("UPDATE api_tokens SET revoked_at = now() WHERE id = $1 AND org_id = $2")
            .bind(token_id)
            .bind(principal.org_id.as_uuid())
            .execute(&mut *tx)
            .await
            .map_err(|err| AppError::Internal(format!("failed to revoke rotated token: {err}")))?;

        let (raw_token, token_prefix, token_hash) = Self::generate_api_token();
        let inserted_row = sqlx::query(
            r#"
            INSERT INTO api_tokens (org_id, user_id, name, token_prefix, token_hash, scopes_json, expires_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING id, org_id, user_id, name, token_prefix, scopes_json, expires_at, last_used_at, revoked_at, created_at
            "#,
        )
        .bind(principal.org_id.as_uuid())
        .bind(owner_user_id.as_uuid())
        .bind(&name)
        .bind(&token_prefix)
        .bind(&token_hash)
        .bind(&scopes_json)
        .bind(new_expires_at)
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed to insert rotated API token: {err}")))?;

        let summary = row_to_api_token_summary(inserted_row)?;
        self.audit
            .record_in_tx(
                &mut tx,
                principal.org_id,
                None,
                Some(principal.user_id),
                "auth.api_token_rotated",
                "api_token",
                Some(&summary.id.to_string()),
                json!({
                    "previous_token_id": token_id.to_string(),
                    "name": summary.name,
                    "token_prefix": summary.token_prefix,
                    "scopes": summary.scopes,
                }),
                None,
            )
            .await?;

        tx.commit().await.map_err(|err| {
            AppError::Internal(format!("failed to commit rotate token tx: {err}"))
        })?;

        Ok(CreatedApiTokenResponse {
            token: raw_token,
            summary,
        })
    }

    /// Revokes an API token by ID (allowed for the token owner or an Org Owner/Admin).
    pub async fn revoke_api_token(
        &self,
        principal: &Principal,
        token_id: Uuid,
    ) -> Result<(), AppError> {
        let row = sqlx::query("SELECT user_id FROM api_tokens WHERE id = $1 AND org_id = $2")
            .bind(token_id)
            .bind(principal.org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed to load API token: {err}")))?
            .ok_or_else(|| AppError::NotFound(format!("API token '{token_id}' not found")))?;

        let owner_user_id =
            UserId::from_uuid(row.try_get("user_id").map_err(map_col_err("user_id"))?);
        if owner_user_id != principal.user_id
            && !matches!(principal.role, Role::Owner | Role::Admin)
        {
            return Err(AppError::Forbidden(
                "cannot revoke another user's API token".into(),
            ));
        }

        sqlx::query(
            "UPDATE api_tokens SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL",
        )
        .bind(token_id)
        .bind(principal.org_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to revoke API token: {err}")))?;

        self.audit
            .record(
                principal.org_id,
                None,
                Some(principal.user_id),
                "auth.api_token_revoked",
                "api_token",
                Some(&token_id.to_string()),
                json!({ "target_user_id": owner_user_id.to_string() }),
                None,
            )
            .await?;

        Ok(())
    }

    /// Lists all members belonging to `principal.org_id` (Owner/Admin only).
    pub async fn list_members(&self, principal: &Principal) -> Result<Vec<UserSummary>, AppError> {
        require_org_admin(principal)?;
        let rows = sqlx::query(
            r#"
            SELECT id, org_id, email, display_name, role, status, avatar_color, created_at
            FROM users
            WHERE org_id = $1
            ORDER BY created_at ASC
            "#,
        )
        .bind(principal.org_id.as_uuid())
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to list members: {err}")))?;

        rows.into_iter().map(row_to_user_summary).collect()
    }

    /// Creates a new organization member (Owner/Admin only; only Owner can assign Owner role).
    pub async fn create_member(
        &self,
        principal: &Principal,
        req: CreateMemberRequest,
    ) -> Result<UserSummary, AppError> {
        require_org_admin(principal)?;
        if req.role == Role::Owner && principal.role != Role::Owner {
            return Err(AppError::Forbidden(
                "only an organization owner can create another owner".into(),
            ));
        }

        let email = req.email.trim().to_ascii_lowercase();
        if email.is_empty() || !email.contains('@') {
            return Err(AppError::BadRequest(
                "valid email address is required".into(),
            ));
        }
        let display_name = req.display_name.trim();
        if display_name.is_empty() {
            return Err(AppError::BadRequest(
                "display_name must not be empty".into(),
            ));
        }
        let password_hash = Self::hash_password(&req.password)?;
        let avatar_color = req
            .avatar_color
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("#3b82f6");

        let row = sqlx::query(
            r#"
            INSERT INTO users (org_id, email, display_name, password_hash, role, status, avatar_color)
            VALUES ($1, $2, $3, $4, $5, 'active', $6)
            RETURNING id, org_id, email, display_name, role, status, avatar_color, created_at
            "#,
        )
        .bind(principal.org_id.as_uuid())
        .bind(&email)
        .bind(display_name)
        .bind(&password_hash)
        .bind(req.role.as_str())
        .bind(avatar_color)
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| {
            if is_unique_violation(&err) {
                AppError::Conflict(format!("member with email '{email}' already exists"))
            } else {
                AppError::Internal(format!("failed to create member: {err}"))
            }
        })?;

        let summary = row_to_user_summary(row)?;
        self.audit
            .record(
                principal.org_id,
                None,
                Some(principal.user_id),
                "member.created",
                "user",
                Some(&summary.id.to_string()),
                json!({ "email": summary.email, "role": summary.role.as_str() }),
                None,
            )
            .await?;

        Ok(summary)
    }

    /// Updates an existing organization member (Owner/Admin only) and records an audit log.
    pub async fn update_member(
        &self,
        principal: &Principal,
        user_id: UserId,
        req: UpdateMemberRequest,
    ) -> Result<UserSummary, AppError> {
        require_org_admin(principal)?;

        let existing_row = sqlx::query(
            "SELECT id, org_id, email, display_name, role, status, avatar_color, created_at FROM users WHERE id = $1 AND org_id = $2",
        )
        .bind(user_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to load member: {err}")))?
        .ok_or_else(|| AppError::NotFound(format!("member '{user_id}' not found")))?;

        let existing = row_to_user_summary(existing_row)?;
        if existing.role == Role::Owner && principal.role != Role::Owner {
            return Err(AppError::Forbidden(
                "only an organization owner can modify an owner account".into(),
            ));
        }
        if req.role == Some(Role::Owner) && principal.role != Role::Owner {
            return Err(AppError::Forbidden(
                "only an organization owner can promote a member to owner".into(),
            ));
        }
        if req.status == Some(UserStatus::Disabled) && user_id == principal.user_id {
            return Err(AppError::BadRequest(
                "cannot disable your own account".into(),
            ));
        }

        let new_display_name = match req.display_name {
            Some(ref name) => {
                let trimmed = name.trim();
                if trimmed.is_empty() {
                    return Err(AppError::BadRequest(
                        "display_name must not be empty".into(),
                    ));
                }
                trimmed.to_string()
            }
            None => existing.display_name.clone(),
        };
        let new_role = req.role.unwrap_or(existing.role);
        let new_status = req.status.unwrap_or(existing.status);
        let new_avatar = req
            .avatar_color
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| existing.avatar_color.clone());

        let updated_row = sqlx::query(
            r#"
            UPDATE users
            SET display_name = $1, role = $2, status = $3, avatar_color = $4, updated_at = now()
            WHERE id = $5 AND org_id = $6
            RETURNING id, org_id, email, display_name, role, status, avatar_color, created_at
            "#,
        )
        .bind(&new_display_name)
        .bind(new_role.as_str())
        .bind(new_status.as_str())
        .bind(&new_avatar)
        .bind(user_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to update member: {err}")))?;

        if new_status == UserStatus::Disabled {
            sqlx::query(
                "UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
            )
            .bind(user_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed to revoke disabled user sessions: {err}"))
            })?;
        }

        let summary = row_to_user_summary(updated_row)?;
        self.audit
            .record(
                principal.org_id,
                None,
                Some(principal.user_id),
                "member.updated",
                "user",
                Some(&summary.id.to_string()),
                json!({
                    "role": summary.role.as_str(),
                    "status": summary.status.as_str(),
                    "display_name": summary.display_name,
                }),
                None,
            )
            .await?;

        Ok(summary)
    }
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

fn strip_bearer(raw: &str) -> &str {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix("Bearer ")
        .or_else(|| trimmed.strip_prefix("bearer "))
        .map(str::trim)
        .unwrap_or(trimmed)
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

fn row_to_api_token_summary(row: sqlx::postgres::PgRow) -> Result<ApiTokenSummary, AppError> {
    let id: Uuid = row.try_get("id").map_err(map_col_err("id"))?;
    let org_id = OrgId::from_uuid(row.try_get("org_id").map_err(map_col_err("org_id"))?);
    let user_id = UserId::from_uuid(row.try_get("user_id").map_err(map_col_err("user_id"))?);
    let name: String = row.try_get("name").map_err(map_col_err("name"))?;
    let token_prefix: String = row
        .try_get("token_prefix")
        .map_err(map_col_err("token_prefix"))?;
    let scopes_json: serde_json::Value = row
        .try_get("scopes_json")
        .map_err(map_col_err("scopes_json"))?;
    let scopes: Vec<String> = serde_json::from_value(scopes_json)
        .map_err(|err| AppError::Internal(format!("invalid api_tokens.scopes_json: {err}")))?;
    let expires_at: DateTime<Utc> = row
        .try_get("expires_at")
        .map_err(map_col_err("expires_at"))?;
    let last_used_at: Option<DateTime<Utc>> = row
        .try_get("last_used_at")
        .map_err(map_col_err("last_used_at"))?;
    let revoked_at: Option<DateTime<Utc>> = row
        .try_get("revoked_at")
        .map_err(map_col_err("revoked_at"))?;
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(map_col_err("created_at"))?;

    Ok(ApiTokenSummary {
        id,
        org_id,
        user_id,
        name,
        token_prefix,
        scopes,
        expires_at,
        last_used_at,
        revoked_at,
        created_at,
    })
}

fn is_unique_violation(err: &sqlx::Error) -> bool {
    err.as_database_error()
        .and_then(|db_err| db_err.code())
        .is_some_and(|code| code == "23505")
}

pub(crate) fn map_col_err(col: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("failed reading auth column '{col}': {err}"))
}

#[cfg(test)]
mod tests {
    use fdbase_platform::vault::MASTER_KEY_LEN;
    use sqlx::postgres::PgPoolOptions;

    use super::*;

    fn test_auth_service(key_byte: u8) -> Result<AuthService, Box<dyn std::error::Error>> {
        let pool = PgPoolOptions::new()
            .connect_lazy("postgres://fdbase:fdbase_dev@127.0.0.1:5436/fdbase")?;
        let db = DbPool::from_pool(pool);
        let vault = MasterVault::from_bytes([key_byte; MASTER_KEY_LEN]);
        let audit = AuditService::new(db.clone());
        Ok(AuthService::new(db, vault, audit))
    }

    #[test]
    fn password_hash_and_verify_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let hash = AuthService::hash_password("super-secret-pass")?;
        assert!(hash.starts_with("$argon2"));
        assert!(AuthService::verify_password("super-secret-pass", &hash)?);
        assert!(!AuthService::verify_password("wrong-password", &hash)?);

        // Short password rejected.
        assert!(matches!(
            AuthService::hash_password("short"),
            Err(AppError::BadRequest(_))
        ));
        Ok(())
    }

    #[test]
    fn api_token_generation_scopes_and_ttl_cap() -> Result<(), Box<dyn std::error::Error>> {
        let (tok1, prefix1, hash1) = AuthService::generate_api_token();
        let (tok2, _prefix2, hash2) = AuthService::generate_api_token();
        assert!(tok1.starts_with(API_TOKEN_PREFIX));
        assert_eq!(prefix1.len(), API_TOKEN_DISPLAY_PREFIX_LEN);
        assert!(tok1.starts_with(&prefix1));
        assert_eq!(hash1.len(), 64);
        assert_eq!(hash1, AuthService::hash_token(&tok1));
        assert_ne!(tok1, tok2);
        assert_ne!(hash1, hash2);

        // Scope normalization & validation.
        assert_eq!(
            AuthService::normalize_api_token_scopes(&[])?,
            vec!["read".to_string()]
        );
        assert_eq!(
            AuthService::normalize_api_token_scopes(&[
                "WRITE".to_string(),
                "read".to_string(),
                "write".to_string(),
            ])?,
            vec!["read".to_string(), "write".to_string()]
        );
        assert!(matches!(
            AuthService::normalize_api_token_scopes(&["admin".to_string()]),
            Err(AppError::BadRequest(_))
        ));

        // TTL bounds (1..=90, default 30).
        assert_eq!(AuthService::validate_api_token_ttl_days(None)?, 30);
        assert_eq!(AuthService::validate_api_token_ttl_days(Some(1))?, 1);
        assert_eq!(AuthService::validate_api_token_ttl_days(Some(90))?, 90);
        assert!(matches!(
            AuthService::validate_api_token_ttl_days(Some(0)),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            AuthService::validate_api_token_ttl_days(Some(-5)),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            AuthService::validate_api_token_ttl_days(Some(91)),
            Err(AppError::BadRequest(_))
        ));
        Ok(())
    }

    #[tokio::test]
    async fn jwt_sign_verify_and_key_isolation() -> Result<(), Box<dyn std::error::Error>> {
        let auth_a = test_auth_service(0x11)?;
        let auth_b = test_auth_service(0x22)?;

        let principal = Principal {
            user_id: UserId::new(),
            org_id: OrgId::new(),
            role: Role::Owner,
            email: "owner@fdbase.local".to_string(),
            display_name: "Owner".to_string(),
            session_id: SessionId::new(),
        };

        let token = auth_a.sign_jwt(&principal, Utc::now() + Duration::hours(1))?;
        let claims = auth_a.verify_jwt(&format!("Bearer {token}"))?;
        assert_eq!(claims.sub, principal.user_id.to_string());
        assert_eq!(claims.org_id, principal.org_id.to_string());
        assert_eq!(claims.sid, principal.session_id.to_string());
        assert_eq!(claims.role, "owner");

        // Different vault key must reject the token.
        assert!(matches!(
            auth_b.verify_jwt(&token),
            Err(AppError::Unauthorized(_))
        ));

        // Expired token must be rejected.
        let expired = auth_a.sign_jwt(&principal, Utc::now() - Duration::minutes(5))?;
        assert!(matches!(
            auth_b.verify_jwt(&expired),
            Err(AppError::Unauthorized(_))
        ));

        // Token hashing is deterministic 64-char hex.
        let h1 = AuthService::hash_token(&token);
        let h2 = AuthService::hash_token(&token);
        assert_eq!(h1.len(), 64);
        assert_eq!(h1, h2);
        Ok(())
    }
}
