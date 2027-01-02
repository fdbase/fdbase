//! PostgreSQL 17 release cache and update job ledger persistence for [`UpdaterService`].

use std::str::FromStr;

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::updater::UpdateJobSummary;
use fdbase_proto::{AppError, UpdateJobId, UpdateJobStatus, UpdateMode, UserId};
use sqlx::Row;
use sqlx::types::Json;
use uuid::Uuid;

use super::UpdaterService;
use crate::manifest::SignedReleaseManifest;

impl UpdaterService {
    /// Upserts a [`SignedReleaseManifest`] into `update_releases`.
    pub async fn cache_release(&self, manifest: &SignedReleaseManifest) -> Result<(), AppError> {
        let db = self.require_db()?;
        sqlx::query(
            r#"
            INSERT INTO update_releases (version, channel, notes_md, manifest_json, published_at)
            VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (version) DO UPDATE SET
                channel = EXCLUDED.channel,
                notes_md = EXCLUDED.notes_md,
                manifest_json = EXCLUDED.manifest_json,
                published_at = EXCLUDED.published_at,
                discovered_at = now()
            "#,
        )
        .bind(&manifest.version)
        .bind(&manifest.channel)
        .bind(&manifest.notes_md)
        .bind(Json(manifest))
        .bind(manifest.published_at)
        .execute(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to upsert update_releases: {err}")))?;
        Ok(())
    }

    pub(super) async fn latest_cached_release_for_channel(
        &self,
        channel: &str,
    ) -> Result<Option<SignedReleaseManifest>, AppError> {
        let Some(db) = self.db.as_ref() else {
            return Ok(None);
        };
        let row = sqlx::query(
            r#"
            SELECT manifest_json
            FROM update_releases
            WHERE channel = $1
            ORDER BY published_at DESC NULLS LAST, discovered_at DESC
            LIMIT 1
            "#,
        )
        .bind(channel)
        .fetch_optional(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to query cached release: {err}")))?;

        match row {
            Some(r) => {
                let manifest: Json<SignedReleaseManifest> =
                    r.try_get("manifest_json").map_err(|err| {
                        AppError::Internal(format!(
                            "invalid manifest_json in update_releases: {err}"
                        ))
                    })?;
                Ok(Some(manifest.0))
            }
            None => Ok(None),
        }
    }

    /// Looks up a cached release manifest by version (tolerating an optional leading `v`).
    pub async fn get_cached_release_by_version(
        &self,
        version: &str,
    ) -> Result<Option<SignedReleaseManifest>, AppError> {
        let Some(db) = self.db.as_ref() else {
            return Ok(None);
        };
        let trimmed = version.trim();
        let without_v = trimmed.strip_prefix('v').unwrap_or(trimmed);
        let with_v = format!("v{without_v}");
        let row = sqlx::query(
            r#"
            SELECT manifest_json
            FROM update_releases
            WHERE version = $1 OR version = $2 OR version = $3
            LIMIT 1
            "#,
        )
        .bind(trimmed)
        .bind(without_v)
        .bind(with_v)
        .fetch_optional(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to query cached release: {err}")))?;

        match row {
            Some(r) => {
                let manifest: Json<SignedReleaseManifest> =
                    r.try_get("manifest_json").map_err(|err| {
                        AppError::Internal(format!(
                            "invalid manifest_json in update_releases: {err}"
                        ))
                    })?;
                Ok(Some(manifest.0))
            }
            None => Ok(None),
        }
    }

    /// Lists cached release manifests ordered by most recent publication date.
    pub async fn list_releases(&self, limit: i64) -> Result<Vec<SignedReleaseManifest>, AppError> {
        let Some(db) = self.db.as_ref() else {
            return Ok(Vec::new());
        };
        let clamped = limit.clamp(1, 200);
        let rows = sqlx::query(
            r#"
            SELECT manifest_json
            FROM update_releases
            ORDER BY published_at DESC NULLS LAST, discovered_at DESC
            LIMIT $1
            "#,
        )
        .bind(clamped)
        .fetch_all(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to list update_releases: {err}")))?;

        let mut releases = Vec::with_capacity(rows.len());
        for row in rows {
            let manifest: Json<SignedReleaseManifest> =
                row.try_get("manifest_json").map_err(|err| {
                    AppError::Internal(format!("invalid manifest_json in update_releases: {err}"))
                })?;
            releases.push(manifest.0);
        }
        Ok(releases)
    }

    /// Lists persisted update execution jobs ordered from newest to oldest.
    pub async fn list_jobs(&self, limit: i64) -> Result<Vec<UpdateJobSummary>, AppError> {
        let Some(db) = self.db.as_ref() else {
            return Ok(Vec::new());
        };
        let clamped = limit.clamp(1, 200);
        let rows = sqlx::query(
            r#"
            SELECT id, from_version, to_version, mode, status, backup_ref,
                   error_message, started_by, started_at, finished_at
            FROM update_jobs
            ORDER BY started_at DESC
            LIMIT $1
            "#,
        )
        .bind(clamped)
        .fetch_all(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to list update_jobs: {err}")))?;

        let mut jobs = Vec::with_capacity(rows.len());
        for row in rows {
            jobs.push(decode_job_row(&row)?);
        }
        Ok(jobs)
    }

    /// Records a newly started update job in `update_jobs`.
    pub async fn record_update_job(
        &self,
        from_version: &str,
        to_version: &str,
        mode: UpdateMode,
        status: UpdateJobStatus,
        backup_ref: Option<&str>,
        started_by: Option<UserId>,
    ) -> Result<UpdateJobSummary, AppError> {
        let db = self.require_db()?;
        let row = sqlx::query(
            r#"
            INSERT INTO update_jobs (from_version, to_version, mode, status, backup_ref, started_by)
            VALUES ($1, $2, $3, $4, $5, $6)
            RETURNING id, from_version, to_version, mode, status, backup_ref,
                      error_message, started_by, started_at, finished_at
            "#,
        )
        .bind(from_version)
        .bind(to_version)
        .bind(mode.as_str())
        .bind(status.as_str())
        .bind(backup_ref)
        .bind(started_by.map(|u| u.as_uuid()))
        .fetch_one(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to insert update_job: {err}")))?;

        decode_job_row(&row)
    }

    /// Marks an existing update job as finished (e.g., `succeeded`, `rolled_back`, or `failed`).
    pub async fn finish_update_job(
        &self,
        job_id: UpdateJobId,
        status: UpdateJobStatus,
        backup_ref: Option<&str>,
        error_message: Option<&str>,
    ) -> Result<UpdateJobSummary, AppError> {
        let db = self.require_db()?;
        let row = sqlx::query(
            r#"
            UPDATE update_jobs
            SET status = $2,
                backup_ref = COALESCE($3, backup_ref),
                error_message = $4,
                finished_at = now()
            WHERE id = $1
            RETURNING id, from_version, to_version, mode, status, backup_ref,
                      error_message, started_by, started_at, finished_at
            "#,
        )
        .bind(job_id.as_uuid())
        .bind(status.as_str())
        .bind(backup_ref)
        .bind(error_message)
        .fetch_optional(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to update update_job: {err}")))?;

        match row {
            Some(r) => decode_job_row(&r),
            None => Err(AppError::NotFound(format!(
                "update job '{job_id}' not found"
            ))),
        }
    }

    fn require_db(&self) -> Result<&DbPool, AppError> {
        self.db
            .as_ref()
            .ok_or_else(|| AppError::Config("updater database pool is not configured".to_string()))
    }
}

fn decode_job_row(row: &sqlx::postgres::PgRow) -> Result<UpdateJobSummary, AppError> {
    let id: Uuid = row
        .try_get("id")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.id: {err}")))?;
    let from_version: String = row
        .try_get("from_version")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.from_version: {err}")))?;
    let to_version: String = row
        .try_get("to_version")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.to_version: {err}")))?;
    let mode_raw: String = row
        .try_get("mode")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.mode: {err}")))?;
    let status_raw: String = row
        .try_get("status")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.status: {err}")))?;
    let backup_ref: Option<String> = row
        .try_get("backup_ref")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.backup_ref: {err}")))?;
    let error_message: Option<String> = row
        .try_get("error_message")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.error_message: {err}")))?;
    let started_by: Option<Uuid> = row
        .try_get("started_by")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.started_by: {err}")))?;
    let started_at: DateTime<Utc> = row
        .try_get("started_at")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.started_at: {err}")))?;
    let finished_at: Option<DateTime<Utc>> = row
        .try_get("finished_at")
        .map_err(|err| AppError::Internal(format!("invalid update_jobs.finished_at: {err}")))?;

    Ok(UpdateJobSummary {
        id: UpdateJobId::from_uuid(id),
        from_version,
        to_version,
        mode: UpdateMode::from_str(&mode_raw)?,
        status: UpdateJobStatus::from_str(&status_raw)?,
        backup_ref,
        error_message,
        started_by: started_by.map(UserId::from_uuid),
        started_at,
        finished_at,
    })
}
