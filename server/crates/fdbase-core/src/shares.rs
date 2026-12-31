//! Controlled read-only public share link metadata, SHA-256 token hashing,
//! and Argon2id passcode verification (L1 microkernel — zero L3 dependencies).

use argon2::Argon2;
use argon2::password_hash::rand_core::OsRng;
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Duration, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::shares::{
    CreateShareLinkRequest, CreatedShareLinkResponse, ShareLinkSummary, ShareResourceKind,
};
use fdbase_proto::{AppError, OrgId, Principal, Role, SpaceId, SpaceRole, UserId};
use rand::RngCore;
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

use crate::audit::AuditService;
use crate::auth::AuthService;
use crate::spaces::SpaceService;

/// Prefix for public read-only share tokens.
pub const SHARE_TOKEN_PREFIX: &str = "fdb_shr_";
const SHARE_TOKEN_DISPLAY_PREFIX_LEN: usize = 12;
const MIN_PASSCODE_LEN: usize = 4;
const MAX_SHARE_TTL_HOURS: i64 = 24 * 365;

/// Verified share link target returned after token hash, expiry, revocation, and passcode checks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedShareLink {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub resource_kind: ShareResourceKind,
    pub resource_id: Uuid,
    pub title: String,
    pub expires_at: Option<DateTime<Utc>>,
}

/// L1 controlled read-only share link metadata service.
#[derive(Debug, Clone)]
pub struct ShareService {
    db: DbPool,
    spaces: SpaceService,
    audit: AuditService,
}

impl ShareService {
    #[must_use]
    pub const fn new(db: DbPool, spaces: SpaceService, audit: AuditService) -> Self {
        Self { db, spaces, audit }
    }

    /// Generates a cryptographically random share token, its display prefix, and SHA-256 hex hash.
    #[must_use]
    pub fn generate_share_token() -> (String, String, String) {
        let mut bytes = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut bytes);
        let raw_token = format!("{SHARE_TOKEN_PREFIX}{}", URL_SAFE_NO_PAD.encode(bytes));
        let prefix: String = raw_token
            .chars()
            .take(SHARE_TOKEN_DISPLAY_PREFIX_LEN)
            .collect();
        let hash = AuthService::hash_token(&raw_token);
        (raw_token, prefix, hash)
    }

    /// Hashes a share passcode (minimum 4 chars) using Argon2id with a random salt.
    pub fn hash_passcode(passcode: &str) -> Result<String, AppError> {
        let trimmed = passcode.trim();
        if trimmed.chars().count() < MIN_PASSCODE_LEN {
            return Err(AppError::BadRequest(format!(
                "share passcode must be at least {MIN_PASSCODE_LEN} characters"
            )));
        }
        let salt = SaltString::generate(&mut OsRng);
        let hash = Argon2::default()
            .hash_password(trimmed.as_bytes(), &salt)
            .map_err(|err| AppError::Internal(format!("passcode hashing failed: {err}")))?;
        Ok(hash.to_string())
    }

    /// Verifies a plaintext passcode against a stored Argon2id PHC hash.
    pub fn verify_passcode(passcode: &str, passcode_hash: &str) -> Result<bool, AppError> {
        let parsed = PasswordHash::new(passcode_hash).map_err(|err| {
            AppError::Internal(format!("stored share passcode hash is invalid: {err}"))
        })?;
        match Argon2::default().verify_password(passcode.trim().as_bytes(), &parsed) {
            Ok(()) => Ok(true),
            Err(argon2::password_hash::Error::Password) => Ok(false),
            Err(err) => Err(AppError::Internal(format!(
                "share passcode verification error: {err}"
            ))),
        }
    }

    /// Creates a new controlled read-only share link for a verified target resource.
    pub async fn create_share_link(
        &self,
        principal: &Principal,
        req: CreateShareLinkRequest,
        resolved_title: &str,
    ) -> Result<CreatedShareLinkResponse, AppError> {
        self.spaces
            .require_space_access(principal, req.space_id, SpaceRole::Editor)
            .await?;

        let expires_at = match req.expires_in_hours {
            Some(hours) => {
                if !(1..=MAX_SHARE_TTL_HOURS).contains(&hours) {
                    return Err(AppError::BadRequest(format!(
                        "expires_in_hours must be between 1 and {MAX_SHARE_TTL_HOURS}"
                    )));
                }
                Some(Utc::now() + Duration::hours(hours))
            }
            None => None,
        };

        let title = req
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| resolved_title.trim());
        let final_title = if title.is_empty() {
            "Shared Resource"
        } else {
            title
        };

        let (passcode_hash, has_passcode) = match req.passcode.as_deref().map(str::trim) {
            Some(p) if !p.is_empty() => (Some(Self::hash_passcode(p)?), true),
            _ => (None, false),
        };

        let (raw_token, token_prefix, token_hash) = Self::generate_share_token();

        let row = sqlx::query(
            r#"
            INSERT INTO share_links (
                org_id, space_id, resource_kind, resource_id,
                token_prefix, token_hash, title,
                passcode_hash, has_passcode, expires_at, created_by
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            RETURNING
                id, org_id, space_id, resource_kind, resource_id,
                token_prefix, title, has_passcode, expires_at, revoked_at,
                access_count, created_by, created_at
            "#,
        )
        .bind(principal.org_id.as_uuid())
        .bind(req.space_id.as_uuid())
        .bind(req.resource_kind.as_str())
        .bind(req.resource_id)
        .bind(&token_prefix)
        .bind(&token_hash)
        .bind(final_title)
        .bind(&passcode_hash)
        .bind(has_passcode)
        .bind(expires_at)
        .bind(principal.user_id.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to create share link: {err}")))?;

        let summary = row_to_share_summary(row)?;
        self.audit
            .record(
                principal.org_id,
                Some(req.space_id),
                Some(principal.user_id),
                "share.created",
                "share_link",
                Some(&summary.id.to_string()),
                json!({
                    "resource_kind": summary.resource_kind.as_str(),
                    "resource_id": summary.resource_id.to_string(),
                    "token_prefix": summary.token_prefix,
                    "has_passcode": summary.has_passcode,
                    "expires_at": summary.expires_at,
                }),
                None,
            )
            .await?;

        let share_path = format!("/share/{raw_token}");
        Ok(CreatedShareLinkResponse {
            share_token: raw_token,
            share_path,
            summary,
        })
    }

    /// Lists share links visible to `principal` (optionally scoped to `space_id`).
    pub async fn list_share_links(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
    ) -> Result<Vec<ShareLinkSummary>, AppError> {
        let rows = if let Some(sid) = space_id {
            self.spaces
                .require_space_access(principal, sid, SpaceRole::Viewer)
                .await?;
            sqlx::query(
                r#"
                SELECT
                    id, org_id, space_id, resource_kind, resource_id,
                    token_prefix, title, has_passcode, expires_at, revoked_at,
                    access_count, created_by, created_at
                FROM share_links
                WHERE org_id = $1 AND space_id = $2
                ORDER BY created_at DESC
                "#,
            )
            .bind(principal.org_id.as_uuid())
            .bind(sid.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed to list share links: {err}")))?
        } else if matches!(principal.role, Role::Owner | Role::Admin) {
            sqlx::query(
                r#"
                SELECT
                    id, org_id, space_id, resource_kind, resource_id,
                    token_prefix, title, has_passcode, expires_at, revoked_at,
                    access_count, created_by, created_at
                FROM share_links
                WHERE org_id = $1
                ORDER BY created_at DESC
                "#,
            )
            .bind(principal.org_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed to list share links: {err}")))?
        } else {
            sqlx::query(
                r#"
                SELECT
                    sl.id, sl.org_id, sl.space_id, sl.resource_kind, sl.resource_id,
                    sl.token_prefix, sl.title, sl.has_passcode, sl.expires_at, sl.revoked_at,
                    sl.access_count, sl.created_by, sl.created_at
                FROM share_links sl
                WHERE sl.org_id = $1
                  AND EXISTS (
                      SELECT 1
                      FROM space_members sm
                      WHERE sm.space_id = sl.space_id AND sm.user_id = $2
                  )
                ORDER BY sl.created_at DESC
                "#,
            )
            .bind(principal.org_id.as_uuid())
            .bind(principal.user_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed to list share links: {err}")))?
        };

        rows.into_iter().map(row_to_share_summary).collect()
    }

    /// Revokes a share link by setting `revoked_at = now()`.
    pub async fn revoke_share_link(
        &self,
        principal: &Principal,
        share_id: Uuid,
    ) -> Result<(), AppError> {
        let row = sqlx::query(
            "SELECT space_id, created_by FROM share_links WHERE id = $1 AND org_id = $2",
        )
        .bind(share_id)
        .bind(principal.org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to load share link: {err}")))?
        .ok_or_else(|| AppError::NotFound(format!("share link '{share_id}' not found")))?;

        let space_id =
            SpaceId::from_uuid(row.try_get("space_id").map_err(map_col_err("space_id"))?);
        let created_by = UserId::from_uuid(
            row.try_get("created_by")
                .map_err(map_col_err("created_by"))?,
        );

        if created_by != principal.user_id {
            self.spaces
                .require_space_access(principal, space_id, SpaceRole::Editor)
                .await?;
        }

        sqlx::query(
            "UPDATE share_links SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL",
        )
        .bind(share_id)
        .bind(principal.org_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to revoke share link: {err}")))?;

        self.audit
            .record(
                principal.org_id,
                Some(space_id),
                Some(principal.user_id),
                "share.revoked",
                "share_link",
                Some(&share_id.to_string()),
                json!({}),
                None,
            )
            .await?;

        Ok(())
    }

    /// Resolves and verifies a public share token + optional passcode, incrementing `access_count`.
    pub async fn resolve_public_share(
        &self,
        raw_token: &str,
        passcode: Option<&str>,
    ) -> Result<VerifiedShareLink, AppError> {
        let trimmed_token = raw_token.trim();
        if trimmed_token.is_empty() {
            return Err(AppError::NotFound(
                "share link not found, expired, or revoked".into(),
            ));
        }

        let token_hash = AuthService::hash_token(trimmed_token);
        let row = sqlx::query(
            r#"
            SELECT
                id, org_id, space_id, resource_kind, resource_id,
                title, passcode_hash, has_passcode, expires_at
            FROM share_links
            WHERE token_hash = $1
              AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > now())
            LIMIT 1
            "#,
        )
        .bind(&token_hash)
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to resolve share link: {err}")))?
        .ok_or_else(|| AppError::NotFound("share link not found, expired, or revoked".into()))?;

        let has_passcode: bool = row
            .try_get("has_passcode")
            .map_err(map_col_err("has_passcode"))?;
        let passcode_hash: Option<String> = row
            .try_get("passcode_hash")
            .map_err(map_col_err("passcode_hash"))?;

        if has_passcode {
            let stored_hash = passcode_hash.as_deref().ok_or_else(|| {
                AppError::Forbidden("valid passcode is required to access this share link".into())
            })?;
            let provided = passcode.map(str::trim).filter(|s| !s.is_empty());
            match provided {
                Some(p) if Self::verify_passcode(p, stored_hash)? => {}
                _ => {
                    return Err(AppError::Forbidden(
                        "valid passcode is required to access this share link".into(),
                    ));
                }
            }
        }

        let id: Uuid = row.try_get("id").map_err(map_col_err("id"))?;
        let org_id = OrgId::from_uuid(row.try_get("org_id").map_err(map_col_err("org_id"))?);
        let space_id =
            SpaceId::from_uuid(row.try_get("space_id").map_err(map_col_err("space_id"))?);
        let resource_kind: ShareResourceKind = row
            .try_get::<String, _>("resource_kind")
            .map_err(map_col_err("resource_kind"))?
            .parse()?;
        let resource_id: Uuid = row
            .try_get("resource_id")
            .map_err(map_col_err("resource_id"))?;
        let title: String = row.try_get("title").map_err(map_col_err("title"))?;
        let expires_at: Option<DateTime<Utc>> = row
            .try_get("expires_at")
            .map_err(map_col_err("expires_at"))?;

        sqlx::query("UPDATE share_links SET access_count = access_count + 1 WHERE id = $1")
            .bind(id)
            .execute(self.db.pool())
            .await
            .map_err(|err| {
                AppError::Internal(format!(
                    "failed to increment share link access_count: {err}"
                ))
            })?;

        Ok(VerifiedShareLink {
            id,
            org_id,
            space_id,
            resource_kind,
            resource_id,
            title,
            expires_at,
        })
    }
}

fn row_to_share_summary(row: sqlx::postgres::PgRow) -> Result<ShareLinkSummary, AppError> {
    let resource_kind: ShareResourceKind = row
        .try_get::<String, _>("resource_kind")
        .map_err(map_col_err("resource_kind"))?
        .parse()?;

    Ok(ShareLinkSummary {
        id: row.try_get("id").map_err(map_col_err("id"))?,
        org_id: OrgId::from_uuid(row.try_get("org_id").map_err(map_col_err("org_id"))?),
        space_id: SpaceId::from_uuid(row.try_get("space_id").map_err(map_col_err("space_id"))?),
        resource_kind,
        resource_id: row
            .try_get("resource_id")
            .map_err(map_col_err("resource_id"))?,
        token_prefix: row
            .try_get("token_prefix")
            .map_err(map_col_err("token_prefix"))?,
        title: row.try_get("title").map_err(map_col_err("title"))?,
        has_passcode: row
            .try_get("has_passcode")
            .map_err(map_col_err("has_passcode"))?,
        expires_at: row
            .try_get("expires_at")
            .map_err(map_col_err("expires_at"))?,
        revoked_at: row
            .try_get("revoked_at")
            .map_err(map_col_err("revoked_at"))?,
        access_count: row
            .try_get("access_count")
            .map_err(map_col_err("access_count"))?,
        created_by: UserId::from_uuid(
            row.try_get("created_by")
                .map_err(map_col_err("created_by"))?,
        ),
        created_at: row
            .try_get("created_at")
            .map_err(map_col_err("created_at"))?,
    })
}

fn map_col_err(col: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("failed reading share_links.{col}: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn share_token_and_passcode_hashing_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let (tok1, prefix1, hash1) = ShareService::generate_share_token();
        let (tok2, _prefix2, hash2) = ShareService::generate_share_token();
        assert!(tok1.starts_with(SHARE_TOKEN_PREFIX));
        assert_eq!(prefix1.len(), SHARE_TOKEN_DISPLAY_PREFIX_LEN);
        assert!(tok1.starts_with(&prefix1));
        assert_eq!(hash1.len(), 64);
        assert_eq!(hash1, AuthService::hash_token(&tok1));
        assert_ne!(tok1, tok2);
        assert_ne!(hash1, hash2);

        // Passcode hashing & verification (min 4 chars).
        let pass_hash = ShareService::hash_passcode("2026")?;
        assert!(pass_hash.starts_with("$argon2"));
        assert!(ShareService::verify_passcode("2026", &pass_hash)?);
        assert!(!ShareService::verify_passcode("9999", &pass_hash)?);
        assert!(matches!(
            ShareService::hash_passcode("123"),
            Err(AppError::BadRequest(_))
        ));
        Ok(())
    }
}
