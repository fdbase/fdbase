//! First-run bootstrap setup (initial organization, owner account, default space, settings, and session).

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::auth::{OrgSummary, UserSummary};
use fdbase_proto::dto::setup::{SetupInitRequest, SetupInitResponse, SetupStatusResponse};
use fdbase_proto::dto::spaces::SpaceSummary;
use fdbase_proto::{AppError, OrgId, Role, SpaceId, SpaceRole, UserId, UserStatus};
use serde_json::json;
use sqlx::Row;

use crate::audit::AuditService;
use crate::auth::AuthService;
use crate::settings::SettingsService;
use crate::spaces::slugify;

/// Transaction-scoped PostgreSQL advisory lock serializing concurrent first-run setup calls.
const SETUP_ADVISORY_LOCK_KEY: i64 = 0x6664_6261_7365_0002;

/// One-time instance initialization service.
#[derive(Debug, Clone)]
pub struct SetupService {
    db: DbPool,
    auth: AuthService,
    audit: AuditService,
}

impl SetupService {
    #[must_use]
    pub const fn new(db: DbPool, auth: AuthService, audit: AuditService) -> Self {
        Self { db, auth, audit }
    }

    /// Checks whether this FDBase instance has already been initialized.
    pub async fn status(&self) -> Result<SetupStatusResponse, AppError> {
        let initialized: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM orgs) OR EXISTS(SELECT 1 FROM users)")
                .fetch_one(self.db.pool())
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed to check setup status: {err}"))
                })?;

        if !initialized {
            return Ok(SetupStatusResponse {
                initialized: false,
                site_name: None,
            });
        }

        let site_name: Option<String> = sqlx::query_scalar(
            "SELECT value_json #>> '{}' FROM system_settings WHERE key = 'site_name'",
        )
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to read site_name: {err}")))?
        .flatten();

        let fallback_name = if site_name.as_deref().is_none_or(|s| s.trim().is_empty()) {
            sqlx::query_scalar::<_, String>("SELECT name FROM orgs ORDER BY created_at ASC LIMIT 1")
                .fetch_optional(self.db.pool())
                .await
                .map_err(|err| AppError::Internal(format!("failed to read org name: {err}")))?
        } else {
            site_name
        };

        Ok(SetupStatusResponse {
            initialized: true,
            site_name: fallback_name,
        })
    }

    /// Atomically initializes the instance inside a single PostgreSQL transaction.
    ///
    /// Refuses with [`AppError::Conflict`] if any organization or user already exists.
    pub async fn initialize(
        &self,
        req: SetupInitRequest,
        user_agent: Option<&str>,
        ip_addr: Option<&str>,
    ) -> Result<SetupInitResponse, AppError> {
        let site_name = req.site_name.trim();
        if site_name.is_empty() {
            return Err(AppError::BadRequest("site_name must not be empty".into()));
        }
        let admin_email = req.admin_email.trim().to_ascii_lowercase();
        if admin_email.is_empty() || !admin_email.contains('@') {
            return Err(AppError::BadRequest("valid admin_email is required".into()));
        }
        let admin_display_name = req.admin_display_name.trim();
        if admin_display_name.is_empty() {
            return Err(AppError::BadRequest(
                "admin_display_name must not be empty".into(),
            ));
        }
        let default_space_name = req.default_space_name.trim();
        if default_space_name.is_empty() {
            return Err(AppError::BadRequest(
                "default_space_name must not be empty".into(),
            ));
        }

        // Hash password outside the DB transaction so Argon2 CPU work does not hold DB locks.
        let password_hash = AuthService::hash_password(&req.admin_password)?;

        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|err| AppError::Internal(format!("failed to begin setup tx: {err}")))?;

        sqlx::query("SELECT pg_advisory_xact_lock($1)")
            .bind(SETUP_ADVISORY_LOCK_KEY)
            .execute(&mut *tx)
            .await
            .map_err(|err| AppError::Internal(format!("failed to acquire setup lock: {err}")))?;

        let already_initialized: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM orgs) OR EXISTS(SELECT 1 FROM users)")
                .fetch_one(&mut *tx)
                .await
                .map_err(|err| AppError::Internal(format!("failed checking setup state: {err}")))?;

        if already_initialized {
            return Err(AppError::Conflict(
                "instance has already been initialized".into(),
            ));
        }

        let org_id = OrgId::new();
        let org_slug = "default".to_string();
        let org_row = sqlx::query(
            r#"
            INSERT INTO orgs (id, slug, name, brand_json)
            VALUES ($1, $2, $3, '{}'::jsonb)
            RETURNING created_at
            "#,
        )
        .bind(org_id.as_uuid())
        .bind(&org_slug)
        .bind(site_name)
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed creating initial org: {err}")))?;
        let org_created_at: DateTime<Utc> = org_row
            .try_get("created_at")
            .map_err(|err| AppError::Internal(format!("failed reading org.created_at: {err}")))?;

        let user_id = UserId::new();
        let avatar_color = "#3b82f6".to_string();
        let user_row = sqlx::query(
            r#"
            INSERT INTO users (id, org_id, email, display_name, password_hash, role, status, avatar_color)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            RETURNING created_at
            "#,
        )
        .bind(user_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(&admin_email)
        .bind(admin_display_name)
        .bind(&password_hash)
        .bind(Role::Owner.as_str())
        .bind(UserStatus::Active.as_str())
        .bind(&avatar_color)
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed creating owner user: {err}")))?;
        let user_created_at: DateTime<Utc> = user_row
            .try_get("created_at")
            .map_err(|err| AppError::Internal(format!("failed reading user.created_at: {err}")))?;

        let space_id = SpaceId::new();
        let space_slug = {
            let s = slugify(default_space_name);
            if s.is_empty() {
                "general".to_string()
            } else {
                s
            }
        };
        let space_accent = "#10b981".to_string();
        let space_row = sqlx::query(
            r#"
            INSERT INTO spaces (id, org_id, slug, name, description, accent_color, is_default, created_by)
            VALUES ($1, $2, $3, $4, '', $5, TRUE, $6)
            RETURNING created_at, updated_at
            "#,
        )
        .bind(space_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(&space_slug)
        .bind(default_space_name)
        .bind(&space_accent)
        .bind(user_id.as_uuid())
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed creating default space: {err}")))?;
        let space_created_at: DateTime<Utc> = space_row
            .try_get("created_at")
            .map_err(|err| AppError::Internal(format!("failed reading space.created_at: {err}")))?;
        let space_updated_at: DateTime<Utc> = space_row
            .try_get("updated_at")
            .map_err(|err| AppError::Internal(format!("failed reading space.updated_at: {err}")))?;

        sqlx::query(
            r#"
            INSERT INTO space_members (space_id, user_id, role)
            VALUES ($1, $2, $3)
            "#,
        )
        .bind(space_id.as_uuid())
        .bind(user_id.as_uuid())
        .bind(SpaceRole::Admin.as_str())
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed adding owner to default space: {err}"))
        })?;

        SettingsService::init_settings_in_tx(&mut tx, org_id, site_name, user_id).await?;

        let (token, session_id, _expires_at) = self
            .auth
            .issue_session_in_tx(
                &mut tx,
                user_id,
                org_id,
                Role::Owner,
                &admin_email,
                admin_display_name,
                user_agent,
                ip_addr,
            )
            .await?;

        self.audit
            .record_in_tx(
                &mut tx,
                org_id,
                Some(space_id),
                Some(user_id),
                "setup.initialized",
                "org",
                Some(&org_id.to_string()),
                json!({
                    "site_name": site_name,
                    "admin_email": admin_email,
                    "default_space_id": space_id.to_string(),
                    "session_id": session_id.to_string(),
                }),
                ip_addr,
            )
            .await?;

        tx.commit()
            .await
            .map_err(|err| AppError::Internal(format!("failed to commit setup tx: {err}")))?;

        Ok(SetupInitResponse {
            token,
            user: UserSummary {
                id: user_id,
                org_id,
                email: admin_email,
                display_name: admin_display_name.to_string(),
                role: Role::Owner,
                status: UserStatus::Active,
                avatar_color,
                created_at: user_created_at,
            },
            org: OrgSummary {
                id: org_id,
                slug: org_slug,
                name: site_name.to_string(),
                brand_json: json!({}),
                created_at: org_created_at,
            },
            default_space: SpaceSummary {
                id: space_id,
                org_id,
                slug: space_slug,
                name: default_space_name.to_string(),
                description: String::new(),
                accent_color: space_accent,
                is_default: true,
                created_at: space_created_at,
                updated_at: space_updated_at,
            },
        })
    }
}
