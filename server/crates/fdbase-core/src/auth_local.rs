//! Local desktop zero-config owner session bootstrap (`fdbase local`).

use chrono::{DateTime, Utc};
use fdbase_proto::dto::auth::{AuthResponse, OrgSummary, UserSummary};
use fdbase_proto::{AppError, OrgId, Role, UserId, UserStatus};
use serde_json::json;
use sqlx::Row;

use crate::auth::{AuthService, map_col_err};

impl AuthService {
    /// Issues a standard JWT session for the local workspace Owner (used exclusively by
    /// `POST /api/v1/local/bootstrap-session` after validating the bootstrap token & loopback Host).
    pub async fn issue_local_owner_session(
        &self,
        user_agent: Option<&str>,
        ip_addr: Option<&str>,
    ) -> Result<AuthResponse, AppError> {
        let row = sqlx::query(
            r#"
            SELECT
                u.id AS user_id,
                u.org_id,
                u.email,
                u.display_name,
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
            WHERE u.status = 'active'
            ORDER BY CASE WHEN u.role = 'owner' THEN 0 ELSE 1 END, u.created_at ASC
            LIMIT 1
            "#,
        )
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed loading local owner user: {err}")))?
        .ok_or_else(|| {
            AppError::NotFound("no active owner user found for local workspace".into())
        })?;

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
        let status: UserStatus = row
            .try_get::<String, _>("status")
            .map_err(map_col_err("status"))?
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

        let mut tx = self.db.pool().begin().await.map_err(|err| {
            AppError::Internal(format!("failed to begin local bootstrap session tx: {err}"))
        })?;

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
                "auth.local_bootstrap",
                "session",
                Some(&session_id.to_string()),
                json!({ "email": stored_email }),
                ip_addr,
            )
            .await?;

        tx.commit().await.map_err(|err| {
            AppError::Internal(format!(
                "failed to commit local bootstrap session tx: {err}"
            ))
        })?;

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
}
