//! PostgreSQL 17 persistence layer for `gitkb_repos`, `gitkb_sync_runs`, and
//! `gitkb_file_mappings`.
//!
//! Strictly touches only `gitkb_*` tables plus read-only kernel `spaces` / `space_members`
//! access checks.

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::gitkb::{GitKbRepoConfigSummary, GitKbSyncRunSummary};
use fdbase_proto::{
    AppError, ApprovalId, DocumentId, GitKbAuthKind, GitKbRepoId, GitKbSyncDirection,
    GitKbSyncRunId, GitKbSyncStatus, OrgId, SecretId, SpaceId, UserId,
};
use serde_json::Value;
use sqlx::postgres::PgRow;
use sqlx::{Decode, Postgres, Row, Type};
use uuid::Uuid;

use crate::service::GitKbFileMapping;

const REPO_COLS: &str = "id, org_id, space_id, remote_url, branch, path_prefix, auth_kind, \
    credential_secret_id, credential_fingerprint, allow_ssh, require_push_approval, \
    auto_rag_sync, last_synced_commit, last_sync_status, last_sync_error, last_synced_at, \
    created_at, updated_at";

const RUN_COLS: &str = "id, repo_id, space_id, direction, status, commit_before, commit_after, \
    files_added, files_updated, files_deleted, conflict_paths_json, message, approval_id, \
    triggered_by, created_at, finished_at";

/// Maximum rows returned by `list_sync_runs`.
pub(crate) const MAX_SYNC_RUNS_LIMIT: i64 = 100;
/// Maximum rows returned by `list_file_mappings`.
pub(crate) const MAX_FILE_MAPPINGS_LIMIT: i64 = 2000;

/// Access scope derived from an authenticated [`fdbase_proto::Principal`].
#[derive(Debug, Clone, Copy)]
pub(crate) struct AccessScope {
    pub(crate) org_id: OrgId,
    pub(crate) user_id: UserId,
    pub(crate) is_org_admin: bool,
}

/// Internal repository row including the encrypted Vault secret reference.
#[derive(Debug, Clone)]
pub(crate) struct GitKbRepoRecord {
    pub(crate) summary: GitKbRepoConfigSummary,
    pub(crate) credential_secret_id: Option<SecretId>,
}

/// Parameters for creating or updating a `gitkb_repos` row.
pub(crate) struct UpsertRepoParams<'a> {
    pub(crate) id: GitKbRepoId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) remote_url: &'a str,
    pub(crate) branch: &'a str,
    pub(crate) path_prefix: &'a str,
    pub(crate) auth_kind: GitKbAuthKind,
    pub(crate) credential_secret_id: Option<SecretId>,
    pub(crate) credential_fingerprint: Option<&'a str>,
    pub(crate) allow_ssh: bool,
    pub(crate) require_push_approval: bool,
    pub(crate) auto_rag_sync: bool,
    pub(crate) created_by: UserId,
}

/// Parameters for recording a `gitkb_sync_runs` execution entry.
pub(crate) struct InsertSyncRunParams<'a> {
    pub(crate) id: GitKbSyncRunId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) repo_id: GitKbRepoId,
    pub(crate) direction: GitKbSyncDirection,
    pub(crate) status: GitKbSyncStatus,
    pub(crate) commit_before: Option<&'a str>,
    pub(crate) commit_after: Option<&'a str>,
    pub(crate) files_added: i32,
    pub(crate) files_updated: i32,
    pub(crate) files_deleted: i32,
    pub(crate) conflict_paths: &'a [String],
    pub(crate) message: Option<&'a str>,
    pub(crate) approval_id: Option<ApprovalId>,
    pub(crate) triggered_by: Option<UserId>,
    pub(crate) finished_at: Option<DateTime<Utc>>,
}

/// PostgreSQL 17 repository for GitKB tables.
#[derive(Debug, Clone)]
pub(crate) struct GitKbRepo {
    db: DbPool,
}

impl GitKbRepo {
    #[must_use]
    pub(crate) const fn new(db: DbPool) -> Self {
        Self { db }
    }

    pub(crate) async fn ensure_space_access(
        &self,
        scope: AccessScope,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM spaces s WHERE s.id = $1 AND s.org_id = $2 \
             AND ($3::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                 WHERE sm.space_id = s.id AND sm.user_id = $4)))",
        )
        .bind(space_id.as_uuid())
        .bind(scope.org_id.as_uuid())
        .bind(scope.is_org_admin)
        .bind(scope.user_id.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|e| db_err("checking space access", e))?;
        if !exists {
            return Err(AppError::NotFound(format!("space '{space_id}' not found")));
        }
        Ok(())
    }

    pub(crate) async fn get_repo(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<Option<GitKbRepoRecord>, AppError> {
        let sql =
            format!("SELECT {REPO_COLS} FROM gitkb_repos WHERE org_id = $1 AND space_id = $2");
        let row = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching gitkb repo", e))?;
        row.as_ref().map(row_to_repo_record).transpose()
    }

    pub(crate) async fn upsert_repo(
        &self,
        p: UpsertRepoParams<'_>,
    ) -> Result<GitKbRepoRecord, AppError> {
        let sql = format!(
            "INSERT INTO gitkb_repos ( \
                id, org_id, space_id, remote_url, branch, path_prefix, auth_kind, \
                credential_secret_id, credential_fingerprint, allow_ssh, \
                require_push_approval, auto_rag_sync, created_by \
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) \
             ON CONFLICT (org_id, space_id) DO UPDATE \
             SET remote_url = EXCLUDED.remote_url, \
                 branch = EXCLUDED.branch, \
                 path_prefix = EXCLUDED.path_prefix, \
                 auth_kind = EXCLUDED.auth_kind, \
                 credential_secret_id = EXCLUDED.credential_secret_id, \
                 credential_fingerprint = EXCLUDED.credential_fingerprint, \
                 allow_ssh = EXCLUDED.allow_ssh, \
                 require_push_approval = EXCLUDED.require_push_approval, \
                 auto_rag_sync = EXCLUDED.auto_rag_sync, \
                 updated_at = now() \
             RETURNING {REPO_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(p.id.as_uuid())
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(p.remote_url)
            .bind(p.branch)
            .bind(p.path_prefix)
            .bind(p.auth_kind.as_str())
            .bind(p.credential_secret_id.map(|s| s.as_uuid()))
            .bind(p.credential_fingerprint)
            .bind(p.allow_ssh)
            .bind(p.require_push_approval)
            .bind(p.auto_rag_sync)
            .bind(p.created_by.as_uuid())
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| db_err("upserting gitkb repo", e))?;
        row_to_repo_record(&row)
    }

    // reason: direct sync-state column update matching the gitkb_repos schema fields
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn update_repo_sync_state(
        &self,
        org_id: OrgId,
        repo_id: GitKbRepoId,
        last_synced_commit: Option<&str>,
        preserve_commit: bool,
        status: GitKbSyncStatus,
        error: Option<&str>,
        synced_at: Option<DateTime<Utc>>,
    ) -> Result<GitKbRepoConfigSummary, AppError> {
        let sql = format!(
            "UPDATE gitkb_repos \
             SET last_synced_commit = CASE WHEN $1 THEN last_synced_commit ELSE $2 END, \
                 last_sync_status = $3, \
                 last_sync_error = $4, \
                 last_synced_at = COALESCE($5, last_synced_at), \
                 updated_at = now() \
             WHERE id = $6 AND org_id = $7 \
             RETURNING {REPO_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(preserve_commit)
            .bind(last_synced_commit)
            .bind(status.as_str())
            .bind(error)
            .bind(synced_at)
            .bind(repo_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("updating gitkb repo sync state", e))?
            .ok_or_else(|| AppError::NotFound(format!("gitkb repo '{repo_id}' not found")))?;
        Ok(row_to_repo_record(&row)?.summary)
    }

    pub(crate) async fn delete_repo(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<Option<GitKbRepoRecord>, AppError> {
        let sql = format!(
            "DELETE FROM gitkb_repos WHERE org_id = $1 AND space_id = $2 RETURNING {REPO_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("deleting gitkb repo", e))?;
        row.as_ref().map(row_to_repo_record).transpose()
    }

    pub(crate) async fn insert_sync_run(
        &self,
        p: InsertSyncRunParams<'_>,
    ) -> Result<GitKbSyncRunSummary, AppError> {
        let conflicts_json = serde_json::to_value(p.conflict_paths).map_err(|e| {
            AppError::Internal(format!("failed serializing conflict_paths_json: {e}"))
        })?;
        let sql = format!(
            "INSERT INTO gitkb_sync_runs ( \
                id, org_id, space_id, repo_id, direction, status, commit_before, commit_after, \
                files_added, files_updated, files_deleted, conflict_paths_json, message, \
                approval_id, triggered_by, finished_at \
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) \
             RETURNING {RUN_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(p.id.as_uuid())
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(p.repo_id.as_uuid())
            .bind(p.direction.as_str())
            .bind(p.status.as_str())
            .bind(p.commit_before)
            .bind(p.commit_after)
            .bind(p.files_added)
            .bind(p.files_updated)
            .bind(p.files_deleted)
            .bind(conflicts_json)
            .bind(p.message)
            .bind(p.approval_id.map(|a| a.as_uuid()))
            .bind(p.triggered_by.map(|u| u.as_uuid()))
            .bind(p.finished_at)
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| db_err("inserting gitkb sync run", e))?;
        row_to_sync_run(&row)
    }

    pub(crate) async fn list_sync_runs(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        limit: i64,
    ) -> Result<Vec<GitKbSyncRunSummary>, AppError> {
        let bounded = limit.clamp(1, MAX_SYNC_RUNS_LIMIT);
        let sql = format!(
            "SELECT {RUN_COLS} FROM gitkb_sync_runs \
             WHERE org_id = $1 AND space_id = $2 \
             ORDER BY created_at DESC \
             LIMIT $3"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(bounded)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing gitkb sync runs", e))?;
        rows.iter().map(row_to_sync_run).collect()
    }

    pub(crate) async fn list_file_mappings(
        &self,
        org_id: OrgId,
        repo_id: GitKbRepoId,
    ) -> Result<Vec<GitKbFileMapping>, AppError> {
        let rows = sqlx::query(
            "SELECT rel_path, kb_doc_id, content_sha256, last_commit_sha \
             FROM gitkb_file_mappings \
             WHERE org_id = $1 AND repo_id = $2 \
             ORDER BY rel_path ASC \
             LIMIT $3",
        )
        .bind(org_id.as_uuid())
        .bind(repo_id.as_uuid())
        .bind(MAX_FILE_MAPPINGS_LIMIT)
        .fetch_all(self.db.pool())
        .await
        .map_err(|e| db_err("listing gitkb file mappings", e))?;

        rows.iter()
            .map(|row| {
                Ok(GitKbFileMapping {
                    rel_path: col(row, "gitkb_file_mappings", "rel_path")?,
                    kb_doc_id: DocumentId::from_uuid(col(row, "gitkb_file_mappings", "kb_doc_id")?),
                    content_sha256: col(row, "gitkb_file_mappings", "content_sha256")?,
                    last_commit_sha: col(row, "gitkb_file_mappings", "last_commit_sha")?,
                })
            })
            .collect()
    }

    pub(crate) async fn apply_file_mappings(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        repo_id: GitKbRepoId,
        upserts: &[GitKbFileMapping],
        deleted_rel_paths: &[String],
    ) -> Result<(), AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting gitkb mappings tx", e))?;

        for rel_path in deleted_rel_paths {
            sqlx::query(
                "DELETE FROM gitkb_file_mappings \
                 WHERE org_id = $1 AND repo_id = $2 AND rel_path = $3",
            )
            .bind(org_id.as_uuid())
            .bind(repo_id.as_uuid())
            .bind(rel_path)
            .execute(&mut *tx)
            .await
            .map_err(|e| db_err("deleting gitkb file mapping", e))?;
        }

        for m in upserts {
            sqlx::query(
                "INSERT INTO gitkb_file_mappings ( \
                    id, org_id, space_id, repo_id, rel_path, kb_doc_id, content_sha256, last_commit_sha \
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
                 ON CONFLICT (repo_id, rel_path) DO UPDATE \
                 SET kb_doc_id = EXCLUDED.kb_doc_id, \
                     content_sha256 = EXCLUDED.content_sha256, \
                     last_commit_sha = EXCLUDED.last_commit_sha, \
                     updated_at = now()",
            )
            .bind(Uuid::new_v4())
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(repo_id.as_uuid())
            .bind(&m.rel_path)
            .bind(m.kb_doc_id.as_uuid())
            .bind(&m.content_sha256)
            .bind(m.last_commit_sha.as_deref())
            .execute(&mut *tx)
            .await
            .map_err(|e| db_err("upserting gitkb file mapping", e))?;
        }

        tx.commit()
            .await
            .map_err(|e| db_err("committing gitkb mappings tx", e))?;
        Ok(())
    }
}

fn db_err(op: &str, err: sqlx::Error) -> AppError {
    AppError::Internal(format!("failed {op}: {err}"))
}

fn col<'r, T>(row: &'r PgRow, table: &str, name: &str) -> Result<T, AppError>
where
    T: Decode<'r, Postgres> + Type<Postgres>,
{
    row.try_get(name)
        .map_err(|e| AppError::Internal(format!("invalid {table}.{name}: {e}")))
}

fn row_to_repo_record(row: &PgRow) -> Result<GitKbRepoRecord, AppError> {
    let auth_raw: String = col(row, "gitkb_repos", "auth_kind")?;
    let status_raw: String = col(row, "gitkb_repos", "last_sync_status")?;
    let secret_uuid: Option<Uuid> = col(row, "gitkb_repos", "credential_secret_id")?;
    let summary = GitKbRepoConfigSummary {
        id: GitKbRepoId::from_uuid(col(row, "gitkb_repos", "id")?),
        org_id: OrgId::from_uuid(col(row, "gitkb_repos", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "gitkb_repos", "space_id")?),
        remote_url: col(row, "gitkb_repos", "remote_url")?,
        branch: col(row, "gitkb_repos", "branch")?,
        path_prefix: col(row, "gitkb_repos", "path_prefix")?,
        auth_kind: auth_raw.parse::<GitKbAuthKind>()?,
        has_credential: secret_uuid.is_some(),
        credential_fingerprint: col(row, "gitkb_repos", "credential_fingerprint")?,
        allow_ssh: col(row, "gitkb_repos", "allow_ssh")?,
        require_push_approval: col(row, "gitkb_repos", "require_push_approval")?,
        auto_rag_sync: col(row, "gitkb_repos", "auto_rag_sync")?,
        last_synced_commit: col(row, "gitkb_repos", "last_synced_commit")?,
        last_sync_status: status_raw.parse::<GitKbSyncStatus>()?,
        last_sync_error: col(row, "gitkb_repos", "last_sync_error")?,
        last_synced_at: col::<Option<DateTime<Utc>>>(row, "gitkb_repos", "last_synced_at")?,
        created_at: col::<DateTime<Utc>>(row, "gitkb_repos", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "gitkb_repos", "updated_at")?,
    };
    Ok(GitKbRepoRecord {
        summary,
        credential_secret_id: secret_uuid.map(SecretId::from_uuid),
    })
}

fn row_to_sync_run(row: &PgRow) -> Result<GitKbSyncRunSummary, AppError> {
    let dir_raw: String = col(row, "gitkb_sync_runs", "direction")?;
    let status_raw: String = col(row, "gitkb_sync_runs", "status")?;
    let conflicts_val: Value = col(row, "gitkb_sync_runs", "conflict_paths_json")?;
    let conflict_paths: Vec<String> = serde_json::from_value(conflicts_val).map_err(|e| {
        AppError::Internal(format!("invalid gitkb_sync_runs.conflict_paths_json: {e}"))
    })?;
    Ok(GitKbSyncRunSummary {
        id: GitKbSyncRunId::from_uuid(col(row, "gitkb_sync_runs", "id")?),
        repo_id: GitKbRepoId::from_uuid(col(row, "gitkb_sync_runs", "repo_id")?),
        space_id: SpaceId::from_uuid(col(row, "gitkb_sync_runs", "space_id")?),
        direction: dir_raw.parse::<GitKbSyncDirection>()?,
        status: status_raw.parse::<GitKbSyncStatus>()?,
        commit_before: col(row, "gitkb_sync_runs", "commit_before")?,
        commit_after: col(row, "gitkb_sync_runs", "commit_after")?,
        files_added: col(row, "gitkb_sync_runs", "files_added")?,
        files_updated: col(row, "gitkb_sync_runs", "files_updated")?,
        files_deleted: col(row, "gitkb_sync_runs", "files_deleted")?,
        conflict_paths,
        message: col(row, "gitkb_sync_runs", "message")?,
        approval_id: col::<Option<Uuid>>(row, "gitkb_sync_runs", "approval_id")?
            .map(ApprovalId::from_uuid),
        triggered_by: col::<Option<Uuid>>(row, "gitkb_sync_runs", "triggered_by")?
            .map(UserId::from_uuid),
        created_at: col::<DateTime<Utc>>(row, "gitkb_sync_runs", "created_at")?,
        finished_at: col::<Option<DateTime<Utc>>>(row, "gitkb_sync_runs", "finished_at")?,
    })
}
