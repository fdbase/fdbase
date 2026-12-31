//! Multi-space isolation boundary, space CRUD, membership management, and RBAC checks.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::spaces::{
    CreateSpaceRequest, SpaceMemberSummary, SpaceSummary, UpdateSpaceRequest,
    UpsertSpaceMemberRequest,
};
use fdbase_proto::{AppError, OrgId, Principal, Role, SpaceId, SpaceRole, UserId};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

use crate::audit::AuditService;

/// Multi-space management and RBAC enforcement service.
#[derive(Debug, Clone)]
pub struct SpaceService {
    db: DbPool,
    audit: AuditService,
}

impl SpaceService {
    #[must_use]
    pub const fn new(db: DbPool, audit: AuditService) -> Self {
        Self { db, audit }
    }

    /// Lists spaces visible to `principal` (Owner/Admin sees all org spaces; Member sees joined spaces).
    pub async fn list_spaces(&self, principal: &Principal) -> Result<Vec<SpaceSummary>, AppError> {
        let rows = if matches!(principal.role, Role::Owner | Role::Admin) {
            sqlx::query(
                r#"
                SELECT id, org_id, slug, name, description, accent_color, is_default, created_at, updated_at
                FROM spaces
                WHERE org_id = $1
                ORDER BY is_default DESC, created_at ASC
                "#,
            )
            .bind(principal.org_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
        } else {
            sqlx::query(
                r#"
                SELECT s.id, s.org_id, s.slug, s.name, s.description, s.accent_color, s.is_default, s.created_at, s.updated_at
                FROM spaces s
                JOIN space_members sm ON sm.space_id = s.id
                WHERE s.org_id = $1 AND sm.user_id = $2
                ORDER BY s.is_default DESC, s.created_at ASC
                "#,
            )
            .bind(principal.org_id.as_uuid())
            .bind(principal.user_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
        }
        .map_err(|err| AppError::Internal(format!("failed to list spaces: {err}")))?;

        rows.into_iter().map(row_to_space_summary).collect()
    }

    /// Returns the set of space IDs in `principal.org_id` that `principal` may access.
    pub async fn list_accessible_space_ids(
        &self,
        principal: &Principal,
    ) -> Result<HashSet<SpaceId>, AppError> {
        let ids: Vec<Uuid> = if matches!(principal.role, Role::Owner | Role::Admin) {
            sqlx::query_scalar("SELECT id FROM spaces WHERE org_id = $1")
                .bind(principal.org_id.as_uuid())
                .fetch_all(self.db.pool())
                .await
        } else {
            sqlx::query_scalar(
                r#"
                SELECT s.id
                FROM spaces s
                JOIN space_members sm ON sm.space_id = s.id
                WHERE s.org_id = $1 AND sm.user_id = $2
                "#,
            )
            .bind(principal.org_id.as_uuid())
            .bind(principal.user_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
        }
        .map_err(|err| AppError::Internal(format!("failed listing accessible space IDs: {err}")))?;

        Ok(ids.into_iter().map(SpaceId::from_uuid).collect())
    }

    /// Creates a new space, adds the creator as space `admin`, and records an audit log.
    pub async fn create_space(
        &self,
        principal: &Principal,
        req: CreateSpaceRequest,
    ) -> Result<SpaceSummary, AppError> {
        let name = req.name.trim();
        if name.is_empty() {
            return Err(AppError::BadRequest("space name must not be empty".into()));
        }

        let slug = match req.slug.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(explicit) => {
                let normalized = slugify(explicit);
                if normalized.is_empty() {
                    return Err(AppError::BadRequest("space slug is invalid".into()));
                }
                normalized
            }
            None => {
                let derived = slugify(name);
                if derived.is_empty() {
                    format!("space-{}", &Uuid::new_v4().simple().to_string()[..8])
                } else {
                    derived
                }
            }
        };

        let description = req.description.unwrap_or_default();
        let accent_color = req
            .accent_color
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("#10b981")
            .to_string();

        let mut tx =
            self.db.pool().begin().await.map_err(|err| {
                AppError::Internal(format!("failed to begin create_space tx: {err}"))
            })?;

        let row = sqlx::query(
            r#"
            INSERT INTO spaces (org_id, slug, name, description, accent_color, is_default, created_by)
            VALUES ($1, $2, $3, $4, $5, FALSE, $6)
            RETURNING id, org_id, slug, name, description, accent_color, is_default, created_at, updated_at
            "#,
        )
        .bind(principal.org_id.as_uuid())
        .bind(&slug)
        .bind(name)
        .bind(&description)
        .bind(&accent_color)
        .bind(principal.user_id.as_uuid())
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| {
            if is_unique_violation(&err) {
                AppError::Conflict(format!("space with slug '{slug}' already exists"))
            } else {
                AppError::Internal(format!("failed to create space: {err}"))
            }
        })?;

        let summary = row_to_space_summary(row)?;

        sqlx::query(
            r#"
            INSERT INTO space_members (space_id, user_id, role)
            VALUES ($1, $2, $3)
            ON CONFLICT (space_id, user_id) DO UPDATE SET role = EXCLUDED.role
            "#,
        )
        .bind(summary.id.as_uuid())
        .bind(principal.user_id.as_uuid())
        .bind(SpaceRole::Admin.as_str())
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed to add space creator as admin: {err}"))
        })?;

        self.audit
            .record_in_tx(
                &mut tx,
                principal.org_id,
                Some(summary.id),
                Some(principal.user_id),
                "space.created",
                "space",
                Some(&summary.id.to_string()),
                json!({ "slug": summary.slug, "name": summary.name }),
                None,
            )
            .await?;

        tx.commit().await.map_err(|err| {
            AppError::Internal(format!("failed to commit create_space tx: {err}"))
        })?;

        Ok(summary)
    }

    /// Updates space metadata (requires space `Admin` or org `Owner`/`Admin`).
    pub async fn update_space(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        req: UpdateSpaceRequest,
    ) -> Result<SpaceSummary, AppError> {
        self.require_space_access(principal, space_id, SpaceRole::Admin)
            .await?;

        let existing_row = sqlx::query(
            r#"
            SELECT id, org_id, slug, name, description, accent_color, is_default, created_at, updated_at
            FROM spaces
            WHERE id = $1 AND org_id = $2
            "#,
        )
        .bind(space_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to load space: {err}")))?
        .ok_or_else(|| AppError::NotFound(format!("space '{space_id}' not found")))?;

        let existing = row_to_space_summary(existing_row)?;

        let new_name = match req.name {
            Some(ref n) => {
                let trimmed = n.trim();
                if trimmed.is_empty() {
                    return Err(AppError::BadRequest("space name must not be empty".into()));
                }
                trimmed.to_string()
            }
            None => existing.name.clone(),
        };
        let new_desc = req
            .description
            .unwrap_or_else(|| existing.description.clone());
        let new_accent = req
            .accent_color
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| existing.accent_color.clone());

        let updated_row = sqlx::query(
            r#"
            UPDATE spaces
            SET name = $1, description = $2, accent_color = $3, updated_at = now()
            WHERE id = $4 AND org_id = $5
            RETURNING id, org_id, slug, name, description, accent_color, is_default, created_at, updated_at
            "#,
        )
        .bind(&new_name)
        .bind(&new_desc)
        .bind(&new_accent)
        .bind(space_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to update space: {err}")))?;

        let summary = row_to_space_summary(updated_row)?;
        self.audit
            .record(
                principal.org_id,
                Some(space_id),
                Some(principal.user_id),
                "space.updated",
                "space",
                Some(&space_id.to_string()),
                json!({ "name": summary.name, "accent_color": summary.accent_color }),
                None,
            )
            .await?;

        Ok(summary)
    }

    /// Deletes a non-default space (prevents deleting the default or last remaining space).
    pub async fn delete_space(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        self.require_space_access(principal, space_id, SpaceRole::Admin)
            .await?;

        let is_default: Option<bool> =
            sqlx::query_scalar("SELECT is_default FROM spaces WHERE id = $1 AND org_id = $2")
                .bind(space_id.as_uuid())
                .bind(principal.org_id.as_uuid())
                .fetch_optional(self.db.pool())
                .await
                .map_err(|err| AppError::Internal(format!("failed to inspect space: {err}")))?;

        let Some(is_default) = is_default else {
            return Err(AppError::NotFound(format!("space '{space_id}' not found")));
        };
        if is_default {
            return Err(AppError::Conflict("cannot delete the default space".into()));
        }

        let space_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM spaces WHERE org_id = $1")
            .bind(principal.org_id.as_uuid())
            .fetch_one(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed to count org spaces: {err}")))?;

        if space_count <= 1 {
            return Err(AppError::Conflict(
                "cannot delete the last remaining space in the organization".into(),
            ));
        }

        sqlx::query("DELETE FROM spaces WHERE id = $1 AND org_id = $2")
            .bind(space_id.as_uuid())
            .bind(principal.org_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed to delete space: {err}")))?;

        self.audit
            .record(
                principal.org_id,
                Some(space_id),
                Some(principal.user_id),
                "space.deleted",
                "space",
                Some(&space_id.to_string()),
                json!({}),
                None,
            )
            .await?;

        Ok(())
    }

    /// Lists members assigned to `space_id` (requires at least `Viewer` access).
    pub async fn list_members(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<Vec<SpaceMemberSummary>, AppError> {
        self.require_space_access(principal, space_id, SpaceRole::Viewer)
            .await?;

        let rows = sqlx::query(
            r#"
            SELECT
                sm.space_id,
                sm.user_id,
                u.email,
                u.display_name,
                u.avatar_color,
                sm.role,
                sm.created_at
            FROM space_members sm
            JOIN users u ON u.id = sm.user_id
            WHERE sm.space_id = $1 AND u.org_id = $2
            ORDER BY sm.created_at ASC
            "#,
        )
        .bind(space_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to list space members: {err}")))?;

        rows.into_iter().map(row_to_space_member_summary).collect()
    }

    /// Adds or updates a member's role inside `space_id` (requires space `Admin`).
    pub async fn upsert_member(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        req: UpsertSpaceMemberRequest,
    ) -> Result<SpaceMemberSummary, AppError> {
        self.require_space_access(principal, space_id, SpaceRole::Admin)
            .await?;

        let user_exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE id = $1 AND org_id = $2)")
                .bind(req.user_id.as_uuid())
                .bind(principal.org_id.as_uuid())
                .fetch_one(self.db.pool())
                .await
                .map_err(|err| AppError::Internal(format!("failed checking org user: {err}")))?;

        if !user_exists {
            return Err(AppError::NotFound(format!(
                "user '{}' not found in organization",
                req.user_id
            )));
        }

        sqlx::query(
            r#"
            INSERT INTO space_members (space_id, user_id, role)
            VALUES ($1, $2, $3)
            ON CONFLICT (space_id, user_id) DO UPDATE SET role = EXCLUDED.role
            "#,
        )
        .bind(space_id.as_uuid())
        .bind(req.user_id.as_uuid())
        .bind(req.role.as_str())
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to upsert space member: {err}")))?;

        let row = sqlx::query(
            r#"
            SELECT
                sm.space_id,
                sm.user_id,
                u.email,
                u.display_name,
                u.avatar_color,
                sm.role,
                sm.created_at
            FROM space_members sm
            JOIN users u ON u.id = sm.user_id
            WHERE sm.space_id = $1 AND sm.user_id = $2
            "#,
        )
        .bind(space_id.as_uuid())
        .bind(req.user_id.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed loading space member: {err}")))?;

        let summary = row_to_space_member_summary(row)?;
        self.audit
            .record(
                principal.org_id,
                Some(space_id),
                Some(principal.user_id),
                "space.member_upserted",
                "space_member",
                Some(&req.user_id.to_string()),
                json!({ "role": req.role.as_str() }),
                None,
            )
            .await?;

        Ok(summary)
    }

    /// Removes a member from `space_id` (requires space `Admin`).
    pub async fn remove_member(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        user_id: UserId,
    ) -> Result<(), AppError> {
        self.require_space_access(principal, space_id, SpaceRole::Admin)
            .await?;

        let res = sqlx::query("DELETE FROM space_members WHERE space_id = $1 AND user_id = $2")
            .bind(space_id.as_uuid())
            .bind(user_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed to remove space member: {err}")))?;

        if res.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "user '{user_id}' is not a member of space '{space_id}'"
            )));
        }

        self.audit
            .record(
                principal.org_id,
                Some(space_id),
                Some(principal.user_id),
                "space.member_removed",
                "space_member",
                Some(&user_id.to_string()),
                json!({}),
                None,
            )
            .await?;

        Ok(())
    }

    /// Resolves `principal`'s effective [`SpaceRole`] inside `space_id` (organization `Owner` and
    /// `Admin` map to [`SpaceRole::Admin`]).
    pub async fn effective_space_role(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<SpaceRole, AppError> {
        let space_exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM spaces WHERE id = $1 AND org_id = $2)")
                .bind(space_id.as_uuid())
                .bind(principal.org_id.as_uuid())
                .fetch_one(self.db.pool())
                .await
                .map_err(|err| AppError::Internal(format!("failed verifying space: {err}")))?;

        if !space_exists {
            return Err(AppError::NotFound(format!("space '{space_id}' not found")));
        }

        if matches!(principal.role, Role::Owner | Role::Admin) {
            return Ok(SpaceRole::Admin);
        }

        let member_role: Option<String> = sqlx::query_scalar(
            "SELECT role FROM space_members WHERE space_id = $1 AND user_id = $2",
        )
        .bind(space_id.as_uuid())
        .bind(principal.user_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed verifying space membership: {err}")))?;

        let Some(role_str) = member_role else {
            return Err(AppError::Forbidden(format!(
                "access to space '{space_id}' is denied"
            )));
        };

        role_str.parse()
    }

    /// Verifies that `space_id` belongs to `principal.org_id` and that `principal` holds at least `min_role`.
    pub async fn require_space_access(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        min_role: SpaceRole,
    ) -> Result<(), AppError> {
        let role = self.effective_space_role(principal, space_id).await?;
        if space_role_rank(role) >= space_role_rank(min_role) {
            Ok(())
        } else {
            Err(AppError::Forbidden(format!(
                "space role '{}' is required (current role: '{}')",
                min_role.as_str(),
                role.as_str()
            )))
        }
    }
}

const fn space_role_rank(role: SpaceRole) -> u8 {
    match role {
        SpaceRole::Viewer => 1,
        SpaceRole::Editor => 2,
        SpaceRole::Admin => 3,
    }
}

/// Converts an arbitrary display string into a lowercase URL-safe ASCII slug.
#[must_use]
pub(crate) fn slugify(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_dash = false;
    for ch in input.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

fn row_to_space_summary(row: sqlx::postgres::PgRow) -> Result<SpaceSummary, AppError> {
    let id = SpaceId::from_uuid(row.try_get::<Uuid, _>("id").map_err(map_col_err("id"))?);
    let org_id = OrgId::from_uuid(
        row.try_get::<Uuid, _>("org_id")
            .map_err(map_col_err("org_id"))?,
    );
    let slug: String = row.try_get("slug").map_err(map_col_err("slug"))?;
    let name: String = row.try_get("name").map_err(map_col_err("name"))?;
    let description: String = row
        .try_get("description")
        .map_err(map_col_err("description"))?;
    let accent_color: String = row
        .try_get("accent_color")
        .map_err(map_col_err("accent_color"))?;
    let is_default: bool = row
        .try_get("is_default")
        .map_err(map_col_err("is_default"))?;
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(map_col_err("created_at"))?;
    let updated_at: DateTime<Utc> = row
        .try_get("updated_at")
        .map_err(map_col_err("updated_at"))?;

    Ok(SpaceSummary {
        id,
        org_id,
        slug,
        name,
        description,
        accent_color,
        is_default,
        created_at,
        updated_at,
    })
}

fn row_to_space_member_summary(row: sqlx::postgres::PgRow) -> Result<SpaceMemberSummary, AppError> {
    let space_id = SpaceId::from_uuid(
        row.try_get::<Uuid, _>("space_id")
            .map_err(map_col_err("space_id"))?,
    );
    let user_id = UserId::from_uuid(
        row.try_get::<Uuid, _>("user_id")
            .map_err(map_col_err("user_id"))?,
    );
    let email: String = row.try_get("email").map_err(map_col_err("email"))?;
    let display_name: String = row
        .try_get("display_name")
        .map_err(map_col_err("display_name"))?;
    let avatar_color: String = row
        .try_get("avatar_color")
        .map_err(map_col_err("avatar_color"))?;
    let role: SpaceRole = row
        .try_get::<String, _>("role")
        .map_err(map_col_err("role"))?
        .parse()?;
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(map_col_err("created_at"))?;

    Ok(SpaceMemberSummary {
        space_id,
        user_id,
        email,
        display_name,
        avatar_color,
        role,
        created_at,
    })
}

fn is_unique_violation(err: &sqlx::Error) -> bool {
    err.as_database_error()
        .and_then(|db_err| db_err.code())
        .is_some_and(|code| code == "23505")
}

fn map_col_err(col: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("failed reading spaces.{col}: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugify_normalizes_titles() {
        assert_eq!(slugify("Engineering Core"), "engineering-core");
        assert_eq!(slugify("  My_Space!! 2026  "), "my-space-2026");
        assert_eq!(slugify("---"), "");
    }
}
