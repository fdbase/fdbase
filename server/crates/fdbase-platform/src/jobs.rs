//! PostgreSQL 17 persistent background jobs queue (`FOR UPDATE SKIP LOCKED`, leases, backoff, dead-letter).

use std::fmt;
use std::future::Future;
use std::str::FromStr;
use std::time::Duration;

use chrono::{DateTime, Utc};
use fdbase_proto::{AppError, OrgId, SpaceId};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::Row;
use sqlx::postgres::PgRow;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tracing::{debug, warn};
use uuid::Uuid;

/// Default queue name used when none is specified.
pub const DEFAULT_QUEUE: &str = "default";
/// Default maximum delivery attempts before moving a job to `dead_letter`.
pub const DEFAULT_MAX_ATTEMPTS: i32 = 5;
/// Default page limit for `list_jobs`.
pub const DEFAULT_LIST_LIMIT: i64 = 50;
/// Maximum allowed page limit for `list_jobs`.
pub const MAX_LIST_LIMIT: i64 = 500;

/// Lifecycle status of a persistent background job.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobStatus {
    Queued,
    Running,
    Completed,
    DeadLetter,
    Cancelled,
}

impl JobStatus {
    /// Returns the canonical snake_case database representation matching the `CHECK` constraint.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Completed => "completed",
            Self::DeadLetter => "dead_letter",
            Self::Cancelled => "cancelled",
        }
    }

    /// Parses a database or wire status string into a [`JobStatus`].
    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "queued" => Ok(Self::Queued),
            "running" => Ok(Self::Running),
            "completed" => Ok(Self::Completed),
            "dead_letter" => Ok(Self::DeadLetter),
            "cancelled" => Ok(Self::Cancelled),
            other => Err(AppError::BadRequest(format!(
                "invalid job status '{other}'"
            ))),
        }
    }
}

impl fmt::Display for JobStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for JobStatus {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

/// Complete persisted record mapped 1:1 from `background_jobs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JobRecord {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: Option<SpaceId>,
    pub job_type: String,
    pub queue: String,
    pub idempotency_key: Option<String>,
    pub payload_json: Value,
    pub status: JobStatus,
    pub priority: i32,
    pub attempts: i32,
    pub max_attempts: i32,
    pub run_at: DateTime<Utc>,
    pub locked_by: Option<String>,
    pub lease_expires_at: Option<DateTime<Utc>>,
    pub heartbeat_at: Option<DateTime<Utc>>,
    pub last_error: Option<String>,
    pub result_json: Option<Value>,
    pub started_at: Option<DateTime<Utc>>,
    pub completed_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Parameters for enqueuing a new background job.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnqueueJobRequest {
    pub org_id: OrgId,
    pub space_id: Option<SpaceId>,
    pub job_type: String,
    pub queue: String,
    pub idempotency_key: Option<String>,
    pub payload_json: Value,
    pub priority: i32,
    pub max_attempts: i32,
    pub run_at: Option<DateTime<Utc>>,
}

impl EnqueueJobRequest {
    /// Creates a new request with sensible defaults (`queue = "default"`, `priority = 0`,
    /// `max_attempts = 5`, immediate `run_at`).
    #[must_use]
    pub fn new(org_id: OrgId, job_type: impl Into<String>, payload_json: Value) -> Self {
        Self {
            org_id,
            space_id: None,
            job_type: job_type.into(),
            queue: DEFAULT_QUEUE.to_string(),
            idempotency_key: None,
            payload_json,
            priority: 0,
            max_attempts: DEFAULT_MAX_ATTEMPTS,
            run_at: None,
        }
    }

    #[must_use]
    pub const fn with_space_id(mut self, space_id: SpaceId) -> Self {
        self.space_id = Some(space_id);
        self
    }

    #[must_use]
    pub fn with_queue(mut self, queue: impl Into<String>) -> Self {
        self.queue = queue.into();
        self
    }

    #[must_use]
    pub fn with_idempotency_key(mut self, key: impl Into<String>) -> Self {
        self.idempotency_key = Some(key.into());
        self
    }

    #[must_use]
    pub const fn with_priority(mut self, priority: i32) -> Self {
        self.priority = priority;
        self
    }

    #[must_use]
    pub const fn with_max_attempts(mut self, max_attempts: i32) -> Self {
        self.max_attempts = max_attempts;
        self
    }

    #[must_use]
    pub const fn with_run_at(mut self, run_at: DateTime<Utc>) -> Self {
        self.run_at = Some(run_at);
        self
    }
}

/// Exponential backoff configuration for failed or reaped jobs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BackoffPolicy {
    pub base_delay: Duration,
    pub max_delay: Duration,
    pub multiplier: u32,
}

impl Default for BackoffPolicy {
    fn default() -> Self {
        Self {
            base_delay: Duration::from_secs(2),
            max_delay: Duration::from_secs(300),
            multiplier: 2,
        }
    }
}

/// Computes the retry delay for a given 1-based `attempt` using saturating arithmetic
/// so extreme attempt counts or multipliers can never overflow.
#[must_use]
pub fn compute_backoff_delay(attempt: i32, policy: &BackoffPolicy) -> Duration {
    if policy.base_delay.is_zero() || policy.max_delay.is_zero() {
        return Duration::ZERO;
    }

    let exponent: u32 = if attempt <= 1 {
        0
    } else {
        u32::try_from(attempt - 1).unwrap_or(u32::MAX)
    };

    let factor = u128::from(policy.multiplier.max(1)).saturating_pow(exponent);
    let base_ms = policy.base_delay.as_millis();

    if base_ms == 0 {
        let scaled_ns = policy
            .base_delay
            .as_nanos()
            .saturating_mul(factor)
            .min(policy.max_delay.as_nanos());
        let clamped_ns = u64::try_from(scaled_ns).unwrap_or(u64::MAX);
        return Duration::from_nanos(clamped_ns);
    }

    let scaled_ms = base_ms
        .saturating_mul(factor)
        .min(policy.max_delay.as_millis());
    let clamped_ms = u64::try_from(scaled_ms).unwrap_or(u64::MAX);
    Duration::from_millis(clamped_ms)
}

/// Worker identity and lease parameters for claiming queued jobs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaimConfig {
    pub worker_id: String,
    pub queue: String,
    pub lease_duration: Duration,
}

impl ClaimConfig {
    #[must_use]
    pub fn new(
        worker_id: impl Into<String>,
        queue: impl Into<String>,
        lease_duration: Duration,
    ) -> Self {
        Self {
            worker_id: worker_id.into(),
            queue: queue.into(),
            lease_duration,
        }
    }
}

/// Summary of a lease-reaping pass over expired `running` jobs.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReapReport {
    pub requeued: u64,
    pub dead_lettered: u64,
}

/// Query filter for listing jobs within an organization.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListJobsFilter {
    pub org_id: OrgId,
    pub queue: Option<String>,
    pub status: Option<JobStatus>,
    pub job_type: Option<String>,
    pub limit: i64,
    pub offset: i64,
}

impl ListJobsFilter {
    #[must_use]
    pub const fn for_org(org_id: OrgId) -> Self {
        Self {
            org_id,
            queue: None,
            status: None,
            job_type: None,
            limit: DEFAULT_LIST_LIMIT,
            offset: 0,
        }
    }
}

/// Lightweight, lock-free cooperative cancellation token built on `tokio::sync::watch`.
#[derive(Debug, Clone)]
pub struct CancellationToken {
    tx: watch::Sender<bool>,
    rx: watch::Receiver<bool>,
}

impl Default for CancellationToken {
    fn default() -> Self {
        Self::new()
    }
}

impl CancellationToken {
    /// Creates a new uncancelled token.
    #[must_use]
    pub fn new() -> Self {
        let (tx, rx) = watch::channel(false);
        Self { tx, rx }
    }

    /// Triggers cancellation for all clones of this token.
    pub fn cancel(&self) {
        let _ = self.tx.send(true);
    }

    /// Returns `true` if cancellation has already been triggered.
    #[must_use]
    pub fn is_cancelled(&self) -> bool {
        *self.rx.borrow()
    }

    /// Resolves once cancellation is triggered (immediately if already cancelled).
    pub async fn cancelled(&self) {
        let mut rx = self.rx.clone();
        if *rx.borrow_and_update() {
            return;
        }
        while rx.changed().await.is_ok() {
            if *rx.borrow() {
                return;
            }
        }
    }
}

const JOB_COLUMNS: &str = "id, org_id, space_id, job_type, queue, idempotency_key, payload_json, \
    status, priority, attempts, max_attempts, run_at, locked_by, lease_expires_at, heartbeat_at, \
    last_error, result_json, started_at, completed_at, created_at, updated_at";

/// Pure PostgreSQL 17 persistent background job queue using `FOR UPDATE SKIP LOCKED` and leases.
#[derive(Debug, Clone)]
pub struct JobQueue {
    db: crate::db::DbPool,
}

impl JobQueue {
    /// Constructs a new [`JobQueue`] backed by `db`.
    #[must_use]
    pub const fn new(db: crate::db::DbPool) -> Self {
        Self { db }
    }

    /// Returns a reference to the underlying [`crate::db::DbPool`].
    #[must_use]
    pub const fn db(&self) -> &crate::db::DbPool {
        &self.db
    }

    /// Enqueues a job, honoring `idx_background_jobs_idempotency` when `idempotency_key` is set.
    ///
    /// When an active or historical job already exists for `(org_id, queue, idempotency_key)`,
    /// the existing [`JobRecord`] is returned without creating a duplicate.
    pub async fn enqueue(&self, req: &EnqueueJobRequest) -> Result<JobRecord, AppError> {
        let job_type = req.job_type.trim();
        if job_type.is_empty() {
            return Err(AppError::BadRequest("job_type must not be empty".into()));
        }
        let queue = req.queue.trim();
        if queue.is_empty() {
            return Err(AppError::BadRequest("queue must not be empty".into()));
        }
        if req.max_attempts < 1 {
            return Err(AppError::BadRequest("max_attempts must be >= 1".into()));
        }

        let idempotency_key = match &req.idempotency_key {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return Err(AppError::BadRequest(
                        "idempotency_key must not be empty when provided".into(),
                    ));
                }
                Some(trimmed.to_string())
            }
            None => None,
        };

        let run_at = req.run_at.unwrap_or_else(Utc::now);

        if let Some(ref key) = idempotency_key {
            let sql = format!(
                r#"
                INSERT INTO background_jobs (
                    org_id, space_id, job_type, queue, idempotency_key,
                    payload_json, priority, max_attempts, run_at
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                ON CONFLICT (org_id, queue, idempotency_key)
                    WHERE idempotency_key IS NOT NULL
                DO NOTHING
                RETURNING {JOB_COLUMNS}
                "#
            );

            let inserted = sqlx::query(&sql)
                .bind(req.org_id.as_uuid())
                .bind(req.space_id.map(|s| s.as_uuid()))
                .bind(job_type)
                .bind(queue)
                .bind(key)
                .bind(&req.payload_json)
                .bind(req.priority)
                .bind(req.max_attempts)
                .bind(run_at)
                .fetch_optional(self.db.pool())
                .await
                .map_err(|err| AppError::Internal(format!("failed to enqueue job: {err}")))?;

            if let Some(row) = inserted {
                return row_to_job_record(&row);
            }

            let select_sql = format!(
                r#"
                SELECT {JOB_COLUMNS}
                FROM background_jobs
                WHERE org_id = $1
                  AND queue = $2
                  AND idempotency_key = $3
                "#
            );
            let existing = sqlx::query(&select_sql)
                .bind(req.org_id.as_uuid())
                .bind(queue)
                .bind(key)
                .fetch_optional(self.db.pool())
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed to fetch idempotent job: {err}"))
                })?
                .ok_or_else(|| {
                    AppError::Conflict(format!(
                        "idempotent job for key '{key}' disappeared concurrently"
                    ))
                })?;

            return row_to_job_record(&existing);
        }

        let sql = format!(
            r#"
            INSERT INTO background_jobs (
                org_id, space_id, job_type, queue, idempotency_key,
                payload_json, priority, max_attempts, run_at
            )
            VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, $8)
            RETURNING {JOB_COLUMNS}
            "#
        );

        let row = sqlx::query(&sql)
            .bind(req.org_id.as_uuid())
            .bind(req.space_id.map(|s| s.as_uuid()))
            .bind(job_type)
            .bind(queue)
            .bind(&req.payload_json)
            .bind(req.priority)
            .bind(req.max_attempts)
            .bind(run_at)
            .fetch_one(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed to enqueue job: {err}")))?;

        row_to_job_record(&row)
    }

    /// Atomically claims the highest-priority runnable job in `cfg.queue` using
    /// `FOR UPDATE SKIP LOCKED`, guaranteeing zero double-claims across concurrent workers.
    pub async fn claim_next(&self, cfg: &ClaimConfig) -> Result<Option<JobRecord>, AppError> {
        let worker_id = validate_non_empty(&cfg.worker_id, "worker_id")?;
        let queue = validate_non_empty(&cfg.queue, "queue")?;
        let lease_ms = duration_to_positive_pg_millis(cfg.lease_duration, "lease_duration")?;

        let sql = r#"
            WITH next_job AS (
                SELECT id FROM background_jobs
                WHERE queue = $1
                  AND status = 'queued'
                  AND run_at <= now()
                ORDER BY priority DESC, run_at ASC, created_at ASC
                FOR UPDATE SKIP LOCKED
                LIMIT 1
            )
            UPDATE background_jobs j
            SET status = 'running',
                locked_by = $2,
                attempts = j.attempts + 1,
                started_at = COALESCE(j.started_at, now()),
                heartbeat_at = now(),
                lease_expires_at = now() + ($3::bigint * INTERVAL '1 millisecond'),
                updated_at = now()
            FROM next_job
            WHERE j.id = next_job.id
            RETURNING j.id, j.org_id, j.space_id, j.job_type, j.queue, j.idempotency_key,
                      j.payload_json, j.status, j.priority, j.attempts, j.max_attempts,
                      j.run_at, j.locked_by, j.lease_expires_at, j.heartbeat_at,
                      j.last_error, j.result_json, j.started_at, j.completed_at,
                      j.created_at, j.updated_at
            "#;

        let maybe_row = sqlx::query(sql)
            .bind(queue)
            .bind(worker_id)
            .bind(lease_ms)
            .fetch_optional(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed to claim next job: {err}")))?;

        match maybe_row {
            Some(row) => Ok(Some(row_to_job_record(&row)?)),
            None => Ok(None),
        }
    }

    /// Renews the lease for a running job owned by `worker_id`.
    ///
    /// Returns `Ok(false)` if the job is no longer running or has been taken over by another
    /// worker (fencing-token semantics).
    pub async fn heartbeat(
        &self,
        job_id: Uuid,
        worker_id: &str,
        lease_duration: Duration,
    ) -> Result<bool, AppError> {
        let worker_id = validate_non_empty(worker_id, "worker_id")?;
        let lease_ms = duration_to_positive_pg_millis(lease_duration, "lease_duration")?;

        let result = sqlx::query(
            r#"
            UPDATE background_jobs
            SET heartbeat_at = now(),
                lease_expires_at = now() + ($3::bigint * INTERVAL '1 millisecond'),
                updated_at = now()
            WHERE id = $1
              AND status = 'running'
              AND locked_by = $2
            "#,
        )
        .bind(job_id)
        .bind(worker_id)
        .bind(lease_ms)
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to renew job lease: {err}")))?;

        Ok(result.rows_affected() > 0)
    }

    /// Atomically marks a running job as `completed` if and only if `worker_id` still holds the
    /// active lease. Returns [`AppError::Conflict`] if the lease was lost.
    pub async fn complete(
        &self,
        job_id: Uuid,
        worker_id: &str,
        result_json: Option<Value>,
    ) -> Result<JobRecord, AppError> {
        let worker_id = validate_non_empty(worker_id, "worker_id")?;

        let sql = format!(
            r#"
            UPDATE background_jobs
            SET status = 'completed',
                result_json = $3,
                locked_by = NULL,
                lease_expires_at = NULL,
                completed_at = now(),
                updated_at = now()
            WHERE id = $1
              AND status = 'running'
              AND locked_by = $2
            RETURNING {JOB_COLUMNS}
            "#
        );

        let row = sqlx::query(&sql)
            .bind(job_id)
            .bind(worker_id)
            .bind(result_json)
            .fetch_optional(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed to complete job: {err}")))?
            .ok_or_else(|| {
                AppError::Conflict(format!(
                    "cannot complete job '{job_id}': lease is not held by worker '{worker_id}'"
                ))
            })?;

        row_to_job_record(&row)
    }

    /// Atomically records a job execution failure if `worker_id` still holds the active lease.
    ///
    /// - If `attempts >= max_attempts`, transitions to `dead_letter`.
    /// - Otherwise, transitions back to `queued` with `run_at = now() + compute_backoff_delay(attempts, backoff)`.
    pub async fn fail(
        &self,
        job_id: Uuid,
        worker_id: &str,
        error_message: &str,
        backoff: &BackoffPolicy,
    ) -> Result<JobRecord, AppError> {
        let worker_id = validate_non_empty(worker_id, "worker_id")?;

        let mut tx = self.db.pool().begin().await.map_err(|err| {
            AppError::Internal(format!("failed starting fail-job transaction: {err}"))
        })?;

        let locked = sqlx::query(
            r#"
            SELECT attempts, max_attempts
            FROM background_jobs
            WHERE id = $1
              AND status = 'running'
              AND locked_by = $2
            FOR UPDATE
            "#,
        )
        .bind(job_id)
        .bind(worker_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed locking job for failure: {err}")))?
        .ok_or_else(|| {
            AppError::Conflict(format!(
                "cannot fail job '{job_id}': lease is not held by worker '{worker_id}'"
            ))
        })?;

        let attempts: i32 = locked
            .try_get("attempts")
            .map_err(|err| AppError::Internal(format!("failed reading attempts: {err}")))?;
        let max_attempts: i32 = locked
            .try_get("max_attempts")
            .map_err(|err| AppError::Internal(format!("failed reading max_attempts: {err}")))?;

        let updated_row = if attempts >= max_attempts {
            let sql = format!(
                r#"
                UPDATE background_jobs
                SET status = 'dead_letter',
                    last_error = $3,
                    locked_by = NULL,
                    lease_expires_at = NULL,
                    updated_at = now()
                WHERE id = $1
                  AND status = 'running'
                  AND locked_by = $2
                RETURNING {JOB_COLUMNS}
                "#
            );
            sqlx::query(&sql)
                .bind(job_id)
                .bind(worker_id)
                .bind(error_message)
                .fetch_one(&mut *tx)
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed moving job to dead_letter: {err}"))
                })?
        } else {
            let delay = compute_backoff_delay(attempts, backoff);
            let delay_ms = duration_to_non_negative_pg_millis(delay)?;
            let sql = format!(
                r#"
                UPDATE background_jobs
                SET status = 'queued',
                    last_error = $3,
                    locked_by = NULL,
                    lease_expires_at = NULL,
                    run_at = now() + ($4::bigint * INTERVAL '1 millisecond'),
                    updated_at = now()
                WHERE id = $1
                  AND status = 'running'
                  AND locked_by = $2
                RETURNING {JOB_COLUMNS}
                "#
            );
            sqlx::query(&sql)
                .bind(job_id)
                .bind(worker_id)
                .bind(error_message)
                .bind(delay_ms)
                .fetch_one(&mut *tx)
                .await
                .map_err(|err| AppError::Internal(format!("failed requeuing failed job: {err}")))?
        };

        tx.commit().await.map_err(|err| {
            AppError::Internal(format!("failed committing fail-job transaction: {err}"))
        })?;

        row_to_job_record(&updated_row)
    }

    /// Scans for `running` jobs whose `lease_expires_at <= now()` using `FOR UPDATE SKIP LOCKED`,
    /// moving exhausted jobs to `dead_letter` and requeuing remaining ones with exponential backoff.
    pub async fn reap_expired_leases(
        &self,
        backoff: &BackoffPolicy,
    ) -> Result<ReapReport, AppError> {
        self.reap_expired_leases_with_delay(None, backoff).await
    }

    /// Same as [`Self::reap_expired_leases`], optionally overriding the requeue delay
    /// (useful for deterministic crash-recovery tests or immediate failover).
    pub async fn reap_expired_leases_with_delay(
        &self,
        override_delay: Option<Duration>,
        backoff: &BackoffPolicy,
    ) -> Result<ReapReport, AppError> {
        let mut tx = self.db.pool().begin().await.map_err(|err| {
            AppError::Internal(format!("failed starting lease reaper transaction: {err}"))
        })?;

        let expired_rows = sqlx::query(
            r#"
            SELECT id, attempts, max_attempts
            FROM background_jobs
            WHERE status = 'running'
              AND lease_expires_at <= now()
            ORDER BY lease_expires_at ASC
            FOR UPDATE SKIP LOCKED
            "#,
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed scanning expired leases: {err}")))?;

        let mut report = ReapReport::default();

        for row in expired_rows {
            let job_id: Uuid = row
                .try_get("id")
                .map_err(|err| AppError::Internal(format!("failed reading job id: {err}")))?;
            let attempts: i32 = row
                .try_get("attempts")
                .map_err(|err| AppError::Internal(format!("failed reading attempts: {err}")))?;
            let max_attempts: i32 = row
                .try_get("max_attempts")
                .map_err(|err| AppError::Internal(format!("failed reading max_attempts: {err}")))?;

            if attempts >= max_attempts {
                sqlx::query(
                    r#"
                    UPDATE background_jobs
                    SET status = 'dead_letter',
                        locked_by = NULL,
                        lease_expires_at = NULL,
                        last_error = 'lease expired: max attempts exhausted',
                        updated_at = now()
                    WHERE id = $1
                    "#,
                )
                .bind(job_id)
                .execute(&mut *tx)
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed dead-lettering expired job: {err}"))
                })?;
                report.dead_lettered += 1;
            } else {
                let delay =
                    override_delay.unwrap_or_else(|| compute_backoff_delay(attempts, backoff));
                let delay_ms = duration_to_non_negative_pg_millis(delay)?;
                sqlx::query(
                    r#"
                    UPDATE background_jobs
                    SET status = 'queued',
                        locked_by = NULL,
                        lease_expires_at = NULL,
                        run_at = now() + ($2::bigint * INTERVAL '1 millisecond'),
                        last_error = COALESCE(last_error, 'lease expired: requeued for retry'),
                        updated_at = now()
                    WHERE id = $1
                    "#,
                )
                .bind(job_id)
                .bind(delay_ms)
                .execute(&mut *tx)
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed requeuing expired job: {err}"))
                })?;
                report.requeued += 1;
            }
        }

        tx.commit().await.map_err(|err| {
            AppError::Internal(format!("failed committing lease reaper transaction: {err}"))
        })?;

        Ok(report)
    }

    /// Fetches a single job by `job_id` scoped to `org_id`.
    pub async fn get_job(&self, org_id: OrgId, job_id: Uuid) -> Result<JobRecord, AppError> {
        let sql = format!(
            r#"
            SELECT {JOB_COLUMNS}
            FROM background_jobs
            WHERE id = $1 AND org_id = $2
            "#
        );

        let row = sqlx::query(&sql)
            .bind(job_id)
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed to fetch job: {err}")))?
            .ok_or_else(|| AppError::NotFound(format!("job '{job_id}' not found")))?;

        row_to_job_record(&row)
    }

    /// Lists jobs belonging to `filter.org_id`, optionally narrowed by queue, status, or job type.
    pub async fn list_jobs(&self, filter: &ListJobsFilter) -> Result<Vec<JobRecord>, AppError> {
        let limit = filter.limit.clamp(1, MAX_LIST_LIMIT);
        let offset = filter.offset.max(0);

        let sql = format!(
            r#"
            SELECT {JOB_COLUMNS}
            FROM background_jobs
            WHERE org_id = $1
              AND ($2::text IS NULL OR queue = $2)
              AND ($3::text IS NULL OR status = $3)
              AND ($4::text IS NULL OR job_type = $4)
            ORDER BY created_at DESC
            LIMIT $5 OFFSET $6
            "#
        );

        let rows = sqlx::query(&sql)
            .bind(filter.org_id.as_uuid())
            .bind(filter.queue.as_deref())
            .bind(filter.status.map(|s| s.as_str()))
            .bind(filter.job_type.as_deref())
            .bind(limit)
            .bind(offset)
            .fetch_all(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed to list jobs: {err}")))?;

        rows.iter().map(row_to_job_record).collect()
    }

    /// Cancels a `queued` job belonging to `org_id`.
    ///
    /// Returns [`AppError::NotFound`] if the job does not exist in `org_id`, or
    /// [`AppError::Conflict`] if the job is no longer in `queued` state.
    pub async fn cancel_job(&self, org_id: OrgId, job_id: Uuid) -> Result<JobRecord, AppError> {
        let sql = format!(
            r#"
            UPDATE background_jobs
            SET status = 'cancelled',
                updated_at = now()
            WHERE id = $1
              AND org_id = $2
              AND status = 'queued'
            RETURNING {JOB_COLUMNS}
            "#
        );

        if let Some(row) = sqlx::query(&sql)
            .bind(job_id)
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed to cancel job: {err}")))?
        {
            return row_to_job_record(&row);
        }

        let existing = self.get_job(org_id, job_id).await?;
        Err(AppError::Conflict(format!(
            "cannot cancel job '{job_id}' in status '{}'",
            existing.status
        )))
    }

    /// Manually re-queues a `dead_letter` job belonging to `org_id` for immediate execution,
    /// resetting `attempts` to `0` and clearing `last_error`.
    pub async fn retry_dead_letter(
        &self,
        org_id: OrgId,
        job_id: Uuid,
    ) -> Result<JobRecord, AppError> {
        let sql = format!(
            r#"
            UPDATE background_jobs
            SET status = 'queued',
                attempts = 0,
                run_at = now(),
                locked_by = NULL,
                lease_expires_at = NULL,
                heartbeat_at = NULL,
                last_error = NULL,
                updated_at = now()
            WHERE id = $1
              AND org_id = $2
              AND status = 'dead_letter'
            RETURNING {JOB_COLUMNS}
            "#
        );

        if let Some(row) = sqlx::query(&sql)
            .bind(job_id)
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed to retry dead-letter job: {err}")))?
        {
            return row_to_job_record(&row);
        }

        let existing = self.get_job(org_id, job_id).await?;
        Err(AppError::Conflict(format!(
            "cannot retry job '{job_id}' in status '{}' (expected 'dead_letter')",
            existing.status
        )))
    }
}

/// Spawns a structured lease-renewal task that stops immediately when `cancel` is triggered
/// or when the worker loses ownership of the lease.
#[must_use]
pub fn spawn_heartbeat_task(
    queue: JobQueue,
    job_id: Uuid,
    worker_id: String,
    lease_duration: Duration,
    heartbeat_interval: Duration,
    cancel: CancellationToken,
) -> JoinHandle<()> {
    let effective_interval = if heartbeat_interval.is_zero() {
        Duration::from_millis(50)
    } else {
        heartbeat_interval
    };

    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(effective_interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        // First tick completes immediately; consume it so we wait one full interval before renewing.
        ticker.tick().await;

        loop {
            tokio::select! {
                () = cancel.cancelled() => {
                    debug!(%job_id, worker_id = %worker_id, "stopping job heartbeat task");
                    break;
                }
                _ = ticker.tick() => {
                    match queue.heartbeat(job_id, &worker_id, lease_duration).await {
                        Ok(true) => {
                            debug!(%job_id, worker_id = %worker_id, "renewed job lease");
                        }
                        Ok(false) => {
                            warn!(%job_id, worker_id = %worker_id, "job lease lost during heartbeat; stopping renewal");
                            break;
                        }
                        Err(err) => {
                            warn!(%job_id, worker_id = %worker_id, error = %err, "job heartbeat query failed");
                        }
                    }
                }
            }
        }
    })
}

/// Structured polling worker loop with automatic lease heartbeating and graceful cancellation.
#[derive(Debug, Clone)]
pub struct JobWorkerLoop {
    queue: JobQueue,
    claim_config: ClaimConfig,
    backoff: BackoffPolicy,
    poll_interval: Duration,
    heartbeat_interval: Duration,
}

impl JobWorkerLoop {
    /// Creates a new worker loop with sensible heartbeat (`lease_duration / 3`) and poll intervals.
    #[must_use]
    pub fn new(queue: JobQueue, claim_config: ClaimConfig, backoff: BackoffPolicy) -> Self {
        let heartbeat_interval = (claim_config.lease_duration / 3).max(Duration::from_millis(50));
        Self {
            queue,
            claim_config,
            backoff,
            poll_interval: Duration::from_millis(200),
            heartbeat_interval,
        }
    }

    #[must_use]
    pub const fn with_poll_interval(mut self, poll_interval: Duration) -> Self {
        self.poll_interval = poll_interval;
        self
    }

    #[must_use]
    pub const fn with_heartbeat_interval(mut self, heartbeat_interval: Duration) -> Self {
        self.heartbeat_interval = heartbeat_interval;
        self
    }

    /// Claims and executes at most one runnable job, maintaining its lease via a scoped
    /// heartbeat task that is guaranteed to be cancelled and joined before returning.
    ///
    /// Returns `Ok(true)` if a job was claimed and processed, or `Ok(false)` if the queue was empty.
    pub async fn run_once<F, Fut>(&self, handler: F) -> Result<bool, AppError>
    where
        F: FnOnce(JobRecord) -> Fut,
        Fut: Future<Output = Result<Option<Value>, String>>,
    {
        let Some(job) = self.queue.claim_next(&self.claim_config).await? else {
            return Ok(false);
        };

        let job_id = job.id;
        let hb_cancel = CancellationToken::new();
        let hb_handle = spawn_heartbeat_task(
            self.queue.clone(),
            job_id,
            self.claim_config.worker_id.clone(),
            self.claim_config.lease_duration,
            self.heartbeat_interval,
            hb_cancel.clone(),
        );

        let outcome = handler(job).await;

        // Always terminate and join the heartbeat task so no orphan background task can outlive the job.
        hb_cancel.cancel();
        let _ = hb_handle.await;

        match outcome {
            Ok(result_json) => {
                self.queue
                    .complete(job_id, &self.claim_config.worker_id, result_json)
                    .await?;
            }
            Err(error_message) => {
                self.queue
                    .fail(
                        job_id,
                        &self.claim_config.worker_id,
                        &error_message,
                        &self.backoff,
                    )
                    .await?;
            }
        }

        Ok(true)
    }

    /// Continuously drains jobs until `cancel` is triggered, returning the total number of
    /// processed jobs.
    pub async fn run_until_cancelled<F, Fut>(
        &self,
        cancel: CancellationToken,
        mut handler: F,
    ) -> Result<u64, AppError>
    where
        F: FnMut(JobRecord) -> Fut,
        Fut: Future<Output = Result<Option<Value>, String>>,
    {
        let mut processed = 0u64;

        while !cancel.is_cancelled() {
            match self.run_once(&mut handler).await {
                Ok(true) => {
                    processed += 1;
                }
                Ok(false) => {
                    tokio::select! {
                        () = cancel.cancelled() => break,
                        () = tokio::time::sleep(self.poll_interval) => {}
                    }
                }
                Err(err) => {
                    warn!(
                        worker_id = %self.claim_config.worker_id,
                        queue = %self.claim_config.queue,
                        error = %err,
                        "worker loop iteration failed"
                    );
                    tokio::select! {
                        () = cancel.cancelled() => break,
                        () = tokio::time::sleep(self.poll_interval) => {}
                    }
                }
            }
        }

        Ok(processed)
    }
}

fn validate_non_empty<'a>(raw: &'a str, field: &str) -> Result<&'a str, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(format!("{field} must not be empty")));
    }
    Ok(trimmed)
}

fn duration_to_positive_pg_millis(duration: Duration, field: &str) -> Result<i64, AppError> {
    if duration.is_zero() {
        return Err(AppError::BadRequest(format!(
            "{field} must be greater than zero"
        )));
    }
    let millis = duration.as_millis().max(1);
    i64::try_from(millis)
        .map_err(|_| AppError::BadRequest(format!("{field} exceeds supported PostgreSQL range")))
}

fn duration_to_non_negative_pg_millis(duration: Duration) -> Result<i64, AppError> {
    i64::try_from(duration.as_millis()).map_err(|_| {
        AppError::BadRequest("backoff delay exceeds supported PostgreSQL range".into())
    })
}

fn row_to_job_record(row: &PgRow) -> Result<JobRecord, AppError> {
    let id: Uuid = row
        .try_get("id")
        .map_err(|err| AppError::Internal(format!("invalid background_jobs.id: {err}")))?;
    let org_uuid: Uuid = row
        .try_get("org_id")
        .map_err(|err| AppError::Internal(format!("invalid background_jobs.org_id: {err}")))?;
    let space_uuid: Option<Uuid> = row
        .try_get("space_id")
        .map_err(|err| AppError::Internal(format!("invalid background_jobs.space_id: {err}")))?;
    let job_type: String = row
        .try_get("job_type")
        .map_err(|err| AppError::Internal(format!("invalid background_jobs.job_type: {err}")))?;
    let queue: String = row
        .try_get("queue")
        .map_err(|err| AppError::Internal(format!("invalid background_jobs.queue: {err}")))?;
    let idempotency_key: Option<String> = row.try_get("idempotency_key").map_err(|err| {
        AppError::Internal(format!("invalid background_jobs.idempotency_key: {err}"))
    })?;
    let payload_json: Value = row.try_get("payload_json").map_err(|err| {
        AppError::Internal(format!("invalid background_jobs.payload_json: {err}"))
    })?;
    let status_raw: String = row
        .try_get("status")
        .map_err(|err| AppError::Internal(format!("invalid background_jobs.status: {err}")))?;
    let status = JobStatus::parse(&status_raw)?;
    let priority: i32 = row
        .try_get("priority")
        .map_err(|err| AppError::Internal(format!("invalid background_jobs.priority: {err}")))?;
    let attempts: i32 = row
        .try_get("attempts")
        .map_err(|err| AppError::Internal(format!("invalid background_jobs.attempts: {err}")))?;
    let max_attempts: i32 = row.try_get("max_attempts").map_err(|err| {
        AppError::Internal(format!("invalid background_jobs.max_attempts: {err}"))
    })?;
    let run_at: DateTime<Utc> = row
        .try_get("run_at")
        .map_err(|err| AppError::Internal(format!("invalid background_jobs.run_at: {err}")))?;
    let locked_by: Option<String> = row
        .try_get("locked_by")
        .map_err(|err| AppError::Internal(format!("invalid background_jobs.locked_by: {err}")))?;
    let lease_expires_at: Option<DateTime<Utc>> =
        row.try_get("lease_expires_at").map_err(|err| {
            AppError::Internal(format!("invalid background_jobs.lease_expires_at: {err}"))
        })?;
    let heartbeat_at: Option<DateTime<Utc>> = row.try_get("heartbeat_at").map_err(|err| {
        AppError::Internal(format!("invalid background_jobs.heartbeat_at: {err}"))
    })?;
    let last_error: Option<String> = row
        .try_get("last_error")
        .map_err(|err| AppError::Internal(format!("invalid background_jobs.last_error: {err}")))?;
    let result_json: Option<Value> = row
        .try_get("result_json")
        .map_err(|err| AppError::Internal(format!("invalid background_jobs.result_json: {err}")))?;
    let started_at: Option<DateTime<Utc>> = row
        .try_get("started_at")
        .map_err(|err| AppError::Internal(format!("invalid background_jobs.started_at: {err}")))?;
    let completed_at: Option<DateTime<Utc>> = row.try_get("completed_at").map_err(|err| {
        AppError::Internal(format!("invalid background_jobs.completed_at: {err}"))
    })?;
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(|err| AppError::Internal(format!("invalid background_jobs.created_at: {err}")))?;
    let updated_at: DateTime<Utc> = row
        .try_get("updated_at")
        .map_err(|err| AppError::Internal(format!("invalid background_jobs.updated_at: {err}")))?;

    Ok(JobRecord {
        id,
        org_id: OrgId::from_uuid(org_uuid),
        space_id: space_uuid.map(SpaceId::from_uuid),
        job_type,
        queue,
        idempotency_key,
        payload_json,
        status,
        priority,
        attempts,
        max_attempts,
        run_at,
        locked_by,
        lease_expires_at,
        heartbeat_at,
        last_error,
        result_json,
        started_at,
        completed_at,
        created_at,
        updated_at,
    })
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::path::PathBuf;
    use std::sync::Arc;

    use serde_json::json;
    use tokio::sync::Mutex;

    use super::*;
    use crate::db::DbPool;

    async fn setup_test_db_and_org() -> Result<Option<(DbPool, OrgId)>, Box<dyn std::error::Error>>
    {
        let Some(database_url) = crate::db::resolve_test_database_url() else {
            return Ok(None);
        };

        let db = DbPool::connect(&database_url, 12).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        db.run_migrations(&migrations_dir, "0.1.0").await?;

        let org_id = OrgId::new();
        let slug = format!("test-jobs-{}", Uuid::new_v4().simple());
        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(&slug)
            .bind("Jobs Test Org")
            .execute(db.pool())
            .await?;

        Ok(Some((db, org_id)))
    }

    async fn cleanup_org(db: &DbPool, org_id: OrgId) -> Result<(), Box<dyn std::error::Error>> {
        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(org_id.as_uuid())
            .execute(db.pool())
            .await?;
        Ok(())
    }

    #[test]
    fn job_status_parses_and_roundtrips() -> Result<(), Box<dyn std::error::Error>> {
        let cases = [
            (JobStatus::Queued, "queued"),
            (JobStatus::Running, "running"),
            (JobStatus::Completed, "completed"),
            (JobStatus::DeadLetter, "dead_letter"),
            (JobStatus::Cancelled, "cancelled"),
        ];

        for (variant, expected) in cases {
            assert_eq!(variant.as_str(), expected);
            assert_eq!(JobStatus::parse(expected)?, variant);
            assert_eq!(expected.to_ascii_uppercase().parse::<JobStatus>()?, variant);
            let encoded = serde_json::to_string(&variant)?;
            assert_eq!(encoded, format!("\"{expected}\""));
            let decoded: JobStatus = serde_json::from_str(&encoded)?;
            assert_eq!(decoded, variant);
        }

        assert!(matches!(
            JobStatus::parse("unknown_state"),
            Err(AppError::BadRequest(_))
        ));
        Ok(())
    }

    #[test]
    fn compute_backoff_delay_scales_exponentially_and_caps_without_overflow() {
        let policy = BackoffPolicy::default();
        assert_eq!(compute_backoff_delay(0, &policy), Duration::from_secs(2));
        assert_eq!(compute_backoff_delay(-3, &policy), Duration::from_secs(2));
        assert_eq!(compute_backoff_delay(1, &policy), Duration::from_secs(2));
        assert_eq!(compute_backoff_delay(2, &policy), Duration::from_secs(4));
        assert_eq!(compute_backoff_delay(3, &policy), Duration::from_secs(8));
        assert_eq!(compute_backoff_delay(4, &policy), Duration::from_secs(16));
        assert_eq!(compute_backoff_delay(8, &policy), Duration::from_secs(256));
        assert_eq!(compute_backoff_delay(9, &policy), Duration::from_secs(300));
        assert_eq!(
            compute_backoff_delay(i32::MAX, &policy),
            Duration::from_secs(300)
        );

        let extreme = BackoffPolicy {
            base_delay: Duration::from_secs(10),
            max_delay: Duration::from_secs(60),
            multiplier: u32::MAX,
        };
        assert_eq!(
            compute_backoff_delay(100, &extreme),
            Duration::from_secs(60)
        );

        let zero = BackoffPolicy {
            base_delay: Duration::ZERO,
            max_delay: Duration::from_secs(60),
            multiplier: 2,
        };
        assert_eq!(compute_backoff_delay(5, &zero), Duration::ZERO);
    }

    #[tokio::test]
    async fn cancellation_token_notifies_waiters_and_handles_precancel() {
        let token = CancellationToken::new();
        assert!(!token.is_cancelled());

        let waiter = token.clone();
        let handle = tokio::spawn(async move {
            waiter.cancelled().await;
            true
        });

        token.cancel();
        assert!(token.is_cancelled());
        assert!(handle.await.unwrap());

        // Calling cancelled() after cancel must return immediately.
        token.cancelled().await;
    }

    #[tokio::test]
    async fn pg17_enqueue_idempotency_priority_heartbeat_and_fencing()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some((db, org_id)) = setup_test_db_and_org().await? else {
            return Ok(());
        };
        let queue_name = format!("q-fencing-{}", Uuid::new_v4().simple());
        let jobs = JobQueue::new(db.clone());

        // 1. Idempotent enqueue must return the exact same job record without duplicating.
        let req_a = EnqueueJobRequest::new(org_id, "sync.docs", json!({ "doc": 1 }))
            .with_queue(&queue_name)
            .with_idempotency_key("idem-key-1")
            .with_priority(1);
        let first = jobs.enqueue(&req_a).await?;
        let duplicate = jobs.enqueue(&req_a).await?;
        assert_eq!(first.id, duplicate.id);

        // 2. Enqueue a higher-priority job and a lower-priority job.
        let high = jobs
            .enqueue(
                &EnqueueJobRequest::new(org_id, "sync.urgent", json!({ "urgent": true }))
                    .with_queue(&queue_name)
                    .with_priority(50),
            )
            .await?;
        let low = jobs
            .enqueue(
                &EnqueueJobRequest::new(org_id, "sync.low", json!({ "low": true }))
                    .with_queue(&queue_name)
                    .with_priority(-10),
            )
            .await?;

        // Cancel the low-priority queued job before claiming.
        let cancelled = jobs.cancel_job(org_id, low.id).await?;
        assert_eq!(cancelled.status, JobStatus::Cancelled);

        // List jobs for org must contain exactly 3 jobs (not 4, confirming idempotency).
        let listed = jobs.list_jobs(&ListJobsFilter::for_org(org_id)).await?;
        assert_eq!(listed.len(), 3);

        // 3. Priority claim must return `high` first.
        let claim_cfg = ClaimConfig::new("worker-alpha", &queue_name, Duration::from_secs(5));
        let claimed = jobs
            .claim_next(&claim_cfg)
            .await?
            .expect("expected high-priority job");
        assert_eq!(claimed.id, high.id);
        assert_eq!(claimed.status, JobStatus::Running);
        assert_eq!(claimed.attempts, 1);
        assert_eq!(claimed.locked_by.as_deref(), Some("worker-alpha"));

        let initial_lease = claimed.lease_expires_at.expect("lease_expires_at set");

        // 4. Heartbeat succeeds for active owner and extends lease; fails for wrong worker.
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(
            jobs.heartbeat(claimed.id, "worker-alpha", Duration::from_secs(15))
                .await?
        );
        assert!(
            !jobs
                .heartbeat(claimed.id, "worker-zombie", Duration::from_secs(15))
                .await?
        );

        let refreshed = jobs.get_job(org_id, claimed.id).await?;
        assert!(
            refreshed.lease_expires_at.expect("refreshed lease") > initial_lease,
            "heartbeat should extend lease_expires_at"
        );

        // 5. Fencing: zombie worker cannot complete or fail a job it does not own.
        assert!(matches!(
            jobs.complete(claimed.id, "worker-zombie", Some(json!({"ok": false})))
                .await,
            Err(AppError::Conflict(_))
        ));
        assert!(matches!(
            jobs.fail(
                claimed.id,
                "worker-zombie",
                "stale error",
                &BackoffPolicy::default()
            )
            .await,
            Err(AppError::Conflict(_))
        ));

        // Active owner completes cleanly.
        let done = jobs
            .complete(claimed.id, "worker-alpha", Some(json!({"ok": true})))
            .await?;
        assert_eq!(done.status, JobStatus::Completed);
        assert!(done.locked_by.is_none());
        assert!(done.lease_expires_at.is_none());
        assert!(done.completed_at.is_some());
        assert_eq!(done.result_json, Some(json!({"ok": true})));

        // Cannot cancel an already completed job.
        assert!(matches!(
            jobs.cancel_job(org_id, done.id).await,
            Err(AppError::Conflict(_))
        ));

        cleanup_org(&db, org_id).await?;
        Ok(())
    }

    #[tokio::test]
    async fn pg17_concurrent_workers_execute_40_jobs_exactly_once()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some((db, org_id)) = setup_test_db_and_org().await? else {
            return Ok(());
        };
        let queue_name = format!("q-concurrent-{}", Uuid::new_v4().simple());
        let jobs = JobQueue::new(db.clone());

        let mut expected_ids = HashSet::new();
        for idx in 0..40 {
            let rec = jobs
                .enqueue(
                    &EnqueueJobRequest::new(org_id, "batch.item", json!({ "idx": idx }))
                        .with_queue(&queue_name)
                        .with_priority(idx % 5),
                )
                .await?;
            expected_ids.insert(rec.id);
        }

        let executed = Arc::new(Mutex::new(Vec::<Uuid>::new()));
        let mut handles = Vec::new();

        for worker_idx in 0..4 {
            let worker_queue = jobs.clone();
            let q_name = queue_name.clone();
            let executed_ref = Arc::clone(&executed);
            handles.push(tokio::spawn(async move {
                let worker_loop = JobWorkerLoop::new(
                    worker_queue,
                    ClaimConfig::new(
                        format!("worker-{worker_idx}"),
                        q_name,
                        Duration::from_secs(10),
                    ),
                    BackoffPolicy::default(),
                )
                .with_poll_interval(Duration::from_millis(10));

                loop {
                    let exec_clone = Arc::clone(&executed_ref);
                    let claimed_any = worker_loop
                        .run_once(move |job| async move {
                            exec_clone.lock().await.push(job.id);
                            Ok(Some(json!({ "processed": true })))
                        })
                        .await?;
                    if !claimed_any {
                        break;
                    }
                }
                Ok::<(), AppError>(())
            }));
        }

        for handle in handles {
            handle.await??;
        }

        let recorded = executed.lock().await.clone();
        assert_eq!(recorded.len(), 40, "all 40 jobs must be processed once");
        let unique: HashSet<Uuid> = recorded.into_iter().collect();
        assert_eq!(unique, expected_ids, "0 duplicates and 0 missed jobs");

        cleanup_org(&db, org_id).await?;
        Ok(())
    }

    #[tokio::test]
    async fn pg17_reap_expired_leases_and_surviving_worker_takeover()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some((db, org_id)) = setup_test_db_and_org().await? else {
            return Ok(());
        };
        let queue_name = format!("q-reaper-{}", Uuid::new_v4().simple());
        let jobs = JobQueue::new(db.clone());

        let enqueued = jobs
            .enqueue(
                &EnqueueJobRequest::new(org_id, "crash.recovery", json!({ "step": 1 }))
                    .with_queue(&queue_name)
                    .with_max_attempts(3),
            )
            .await?;

        // Worker-1 claims with a short 80ms lease and "crashes" without heartbeating.
        let crashed_cfg =
            ClaimConfig::new("worker-crashed", &queue_name, Duration::from_millis(80));
        let claimed_by_1 = jobs
            .claim_next(&crashed_cfg)
            .await?
            .expect("worker-1 should claim job");
        assert_eq!(claimed_by_1.id, enqueued.id);
        assert_eq!(claimed_by_1.attempts, 1);

        tokio::time::sleep(Duration::from_millis(160)).await;

        // Reaper reclaims the expired lease and makes it immediately runnable.
        let report = jobs
            .reap_expired_leases_with_delay(Some(Duration::ZERO), &BackoffPolicy::default())
            .await?;
        assert!(report.requeued >= 1);

        let after_reap = jobs.get_job(org_id, enqueued.id).await?;
        assert_eq!(after_reap.status, JobStatus::Queued);
        assert!(after_reap.locked_by.is_none());
        assert!(after_reap.lease_expires_at.is_none());

        // Surviving worker-2 takes over and completes the job.
        let survivor_cfg = ClaimConfig::new("worker-survivor", &queue_name, Duration::from_secs(5));
        let claimed_by_2 = jobs
            .claim_next(&survivor_cfg)
            .await?
            .expect("worker-2 should take over requeued job");
        assert_eq!(claimed_by_2.id, enqueued.id);
        assert_eq!(claimed_by_2.attempts, 2);
        assert_eq!(claimed_by_2.locked_by.as_deref(), Some("worker-survivor"));

        // If crashed worker-1 wakes up late, fencing must reject its complete call.
        assert!(matches!(
            jobs.complete(enqueued.id, "worker-crashed", Some(json!({"stale": true})))
                .await,
            Err(AppError::Conflict(_))
        ));

        let completed = jobs
            .complete(
                enqueued.id,
                "worker-survivor",
                Some(json!({ "recovered_by": "worker-survivor" })),
            )
            .await?;
        assert_eq!(completed.status, JobStatus::Completed);
        assert_eq!(
            completed.result_json,
            Some(json!({ "recovered_by": "worker-survivor" }))
        );

        cleanup_org(&db, org_id).await?;
        Ok(())
    }

    #[tokio::test]
    async fn pg17_dead_letter_after_max_attempts_and_manual_retry()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some((db, org_id)) = setup_test_db_and_org().await? else {
            return Ok(());
        };
        let queue_name = format!("q-dlq-{}", Uuid::new_v4().simple());
        let jobs = JobQueue::new(db.clone());
        let zero_backoff = BackoffPolicy {
            base_delay: Duration::ZERO,
            max_delay: Duration::ZERO,
            multiplier: 2,
        };

        let enqueued = jobs
            .enqueue(
                &EnqueueJobRequest::new(org_id, "webhook.deliver", json!({ "event": "x" }))
                    .with_queue(&queue_name)
                    .with_max_attempts(2),
            )
            .await?;

        let cfg = ClaimConfig::new("worker-dlq", &queue_name, Duration::from_secs(5));

        // Attempt 1 fails -> requeued.
        let a1 = jobs.claim_next(&cfg).await?.expect("attempt 1");
        assert_eq!(a1.id, enqueued.id);
        assert_eq!(a1.attempts, 1);
        let f1 = jobs
            .fail(a1.id, "worker-dlq", "upstream 503", &zero_backoff)
            .await?;
        assert_eq!(f1.status, JobStatus::Queued);
        assert_eq!(f1.last_error.as_deref(), Some("upstream 503"));
        assert!(f1.locked_by.is_none());

        // Attempt 2 fails -> reaches max_attempts (2) -> dead_letter.
        let a2 = jobs.claim_next(&cfg).await?.expect("attempt 2");
        assert_eq!(a2.id, enqueued.id);
        assert_eq!(a2.attempts, 2);
        let f2 = jobs
            .fail(a2.id, "worker-dlq", "upstream timeout", &zero_backoff)
            .await?;
        assert_eq!(f2.status, JobStatus::DeadLetter);
        assert_eq!(f2.last_error.as_deref(), Some("upstream timeout"));
        assert!(f2.locked_by.is_none());

        // Dead-letter job is no longer claimable.
        assert!(jobs.claim_next(&cfg).await?.is_none());

        // Manual retry_dead_letter resets attempts and re-queues for execution.
        let retried = jobs.retry_dead_letter(org_id, enqueued.id).await?;
        assert_eq!(retried.status, JobStatus::Queued);
        assert_eq!(retried.attempts, 0);
        assert!(retried.last_error.is_none());

        let recovered = jobs.claim_next(&cfg).await?.expect("recovered attempt");
        assert_eq!(recovered.id, enqueued.id);
        assert_eq!(recovered.attempts, 1);
        let finished = jobs
            .complete(recovered.id, "worker-dlq", Some(json!({ "retried": true })))
            .await?;
        assert_eq!(finished.status, JobStatus::Completed);

        cleanup_org(&db, org_id).await?;
        Ok(())
    }
}
