//! PostgreSQL 17 synchronization state store and `calendar_sync_jobs` lease queue
//! for `fdbase-mod-calendar`.
//!
//! Strictly owns `calendar_calendars`, `calendar_events`, and `calendar_sync_jobs`.

use chrono::{DateTime, Duration, Utc};
use fdbase_calendar_sync::{
    BoxFuture, CalDavKnownResource, DeltaBatch, ExistingEventFingerprint, SyncApplyStats,
    SyncCursor, SyncError, SyncPlan, SyncStateStore, compute_sync_plan, sanitize_url_for_display,
    validate_subscription_url,
};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::calendar::{
    CalendarSourceKind, CalendarSummary, CalendarSyncStatus, CreateIcsSubscriptionRequest,
    TriggerCalendarSyncResponse,
};
use fdbase_proto::{AppError, CalendarId, OrgId, Principal, SecretId, SpaceId, UserId};
use serde_json::Value as JsonValue;
use uuid::Uuid;

use crate::domain::{
    validate_calendar_description, validate_calendar_name, validate_color, validate_timezone,
};
use crate::repo_events::{CALENDAR_SELECT_COLS, col, row_to_calendar_summary};
use crate::service::{CalendarService, is_org_admin, validate_sync_interval_secs};

/// Maximum number of fallback CDN URLs allowed per ICS subscription.
pub const MAX_FALLBACK_URLS: usize = 8;

/// Default manual sync debounce window in seconds.
pub const MANUAL_SYNC_DEBOUNCE_SECS: i64 = 5;

/// Claimed due calendar sync job handed off to `fdbase-server`'s background worker.
#[derive(Debug, Clone)]
pub struct ClaimedCalendarSyncJob {
    pub calendar_id: CalendarId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub source_kind: CalendarSourceKind,
    pub sync_url: String,
    pub fallback_urls: Vec<String>,
    pub sync_secret_id: Option<SecretId>,
    pub timezone: String,
    pub sync_interval_secs: i32,
    pub sync_etag: Option<String>,
    pub sync_token: Option<String>,
    pub sync_ctag: Option<String>,
    pub attempt: i32,
    pub consecutive_sync_failures: i32,
}

impl ClaimedCalendarSyncJob {
    /// Builds the persisted [`SyncCursor`] for this job based on its `source_kind`.
    #[must_use]
    pub fn current_cursor(&self) -> Option<SyncCursor> {
        match self.source_kind {
            CalendarSourceKind::IcsSubscription => {
                if self.sync_etag.is_some() || self.sync_token.is_some() {
                    Some(SyncCursor::HttpConditional {
                        etag: self.sync_etag.clone(),
                        last_modified: self.sync_token.clone(),
                    })
                } else {
                    None
                }
            }
            CalendarSourceKind::Caldav => {
                if self.sync_token.is_some() || self.sync_ctag.is_some() {
                    Some(SyncCursor::CalDav {
                        sync_token: self.sync_token.clone(),
                        ctag: self.sync_ctag.clone(),
                    })
                } else {
                    None
                }
            }
            _ => self.sync_token.clone().map(SyncCursor::OpaqueToken),
        }
    }
}

/// Parameters for creating an externally synced calendar (`ics_subscription` or `caldav`)
/// and enqueueing its initial sync job.
#[derive(Debug, Clone)]
pub(crate) struct InsertSyncedCalendarParams<'a> {
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) source_kind: CalendarSourceKind,
    pub(crate) read_only: bool,
    pub(crate) name: &'a str,
    pub(crate) description: &'a str,
    pub(crate) color: &'a str,
    pub(crate) timezone: &'a str,
    pub(crate) sync_url: &'a str,
    pub(crate) fallback_urls: &'a [String],
    pub(crate) sync_secret_id: Option<SecretId>,
    pub(crate) external_calendar_id: &'a str,
    pub(crate) sync_interval_secs: i32,
    pub(crate) created_by: UserId,
}

/// PostgreSQL 17 implementation of [`fdbase_calendar_sync::SyncStateStore`].
#[derive(Debug, Clone)]
pub struct PgCalendarSyncStore {
    db: DbPool,
}

impl PgCalendarSyncStore {
    /// Creates a new PG17-backed sync state store.
    #[must_use]
    pub const fn new(db: DbPool) -> Self {
        Self { db }
    }

    pub(crate) async fn insert_synced_calendar_and_enqueue(
        &self,
        params: InsertSyncedCalendarParams<'_>,
    ) -> Result<CalendarSummary, AppError> {
        let fallback_json = serde_json::to_value(params.fallback_urls).map_err(|err| {
            AppError::Internal(format!("failed serializing fallback URLs: {err}"))
        })?;

        let mut tx = self.db.pool().begin().await.map_err(|err| {
            AppError::Internal(format!("failed starting synced calendar create tx: {err}"))
        })?;

        let insert_sql = format!(
            "INSERT INTO calendar_calendars (
                 org_id, space_id, name, description, color, timezone, is_default,
                 source_kind, read_only, is_visible, sync_url, sync_fallback_urls_json,
                 sync_secret_id, external_calendar_id, sync_status, sync_interval_secs, created_by
             )
             VALUES (
                 $1, $2, $3, $4, $5, $6, FALSE,
                 $7, $8, TRUE, $9, $10,
                 $11, $12, 'idle', $13, $14
             )
             RETURNING {CALENDAR_SELECT_COLS}"
        );

        let row = sqlx::query(&insert_sql)
            .bind(params.org_id.as_uuid())
            .bind(params.space_id.as_uuid())
            .bind(params.name)
            .bind(params.description)
            .bind(params.color)
            .bind(params.timezone)
            .bind(params.source_kind.as_str())
            .bind(params.read_only)
            .bind(params.sync_url)
            .bind(fallback_json)
            .bind(params.sync_secret_id.map(|id| id.as_uuid()))
            .bind(params.external_calendar_id)
            .bind(params.sync_interval_secs)
            .bind(params.created_by.as_uuid())
            .fetch_one(&mut *tx)
            .await
            .map_err(|err| {
                if let sqlx::Error::Database(db_err) = &err
                    && db_err.code().as_deref() == Some("23505")
                {
                    return AppError::Conflict(
                        "a synced calendar with this URL already exists in the space".into(),
                    );
                }
                AppError::Internal(format!("failed creating synced calendar: {err}"))
            })?;

        let summary = row_to_calendar_summary(&row)?;

        sqlx::query(
            "INSERT INTO calendar_sync_jobs (
                 calendar_id, org_id, space_id, trigger_kind, run_after, updated_at
             )
             VALUES ($1, $2, $3, 'manual', now(), now())
             ON CONFLICT (calendar_id) DO UPDATE SET
                 trigger_kind = 'manual',
                 run_after = LEAST(calendar_sync_jobs.run_after, now()),
                 updated_at = now()",
        )
        .bind(summary.id.as_uuid())
        .bind(summary.org_id.as_uuid())
        .bind(summary.space_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!(
                "failed enqueueing initial calendar sync job: {err}"
            ))
        })?;

        tx.commit().await.map_err(|err| {
            AppError::Internal(format!("failed committing subscription create tx: {err}"))
        })?;

        Ok(summary)
    }

    pub(crate) async fn enqueue_manual_sync(
        &self,
        calendar: &CalendarSummary,
        now: DateTime<Utc>,
    ) -> Result<TriggerCalendarSyncResponse, AppError> {
        if calendar.source_kind == CalendarSourceKind::Native {
            return Err(AppError::BadRequest(
                "native calendars do not support external sync".into(),
            ));
        }

        let existing = sqlx::query(
            "SELECT run_after, lease_expires_at, updated_at
             FROM calendar_sync_jobs
             WHERE calendar_id = $1",
        )
        .bind(calendar.id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed checking calendar sync job: {err}")))?;

        let debounce_cutoff = now - Duration::seconds(MANUAL_SYNC_DEBOUNCE_SECS);
        if let Some(row) = existing {
            let run_after: DateTime<Utc> = col(&row, "calendar_sync_jobs", "run_after")?;
            let lease_expires_at: Option<DateTime<Utc>> =
                col(&row, "calendar_sync_jobs", "lease_expires_at")?;
            let updated_at: DateTime<Utc> = col(&row, "calendar_sync_jobs", "updated_at")?;

            let actively_leased = lease_expires_at.is_some_and(|exp| exp > now);
            let recently_queued = run_after <= now + Duration::seconds(MANUAL_SYNC_DEBOUNCE_SECS)
                && updated_at >= debounce_cutoff;
            if actively_leased || recently_queued {
                return Ok(TriggerCalendarSyncResponse {
                    calendar_id: calendar.id,
                    sync_status: calendar.sync_status,
                    queued: false,
                    run_after,
                });
            }
        }

        let row = sqlx::query(
            "INSERT INTO calendar_sync_jobs (
                 calendar_id, org_id, space_id, trigger_kind, run_after, updated_at
             )
             VALUES ($1, $2, $3, 'manual', $4, $4)
             ON CONFLICT (calendar_id) DO UPDATE SET
                 trigger_kind = 'manual',
                 run_after = LEAST(calendar_sync_jobs.run_after, EXCLUDED.run_after),
                 updated_at = EXCLUDED.updated_at
             RETURNING run_after",
        )
        .bind(calendar.id.as_uuid())
        .bind(calendar.org_id.as_uuid())
        .bind(calendar.space_id.as_uuid())
        .bind(now)
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed enqueueing manual sync job: {err}")))?;

        let run_after: DateTime<Utc> = col(&row, "calendar_sync_jobs", "run_after")?;
        Ok(TriggerCalendarSyncResponse {
            calendar_id: calendar.id,
            sync_status: calendar.sync_status,
            queued: true,
            run_after,
        })
    }

    /// Idempotently seeds `calendar_sync_jobs` for any subscribed calendars missing a job row.
    pub async fn seed_missing_poll_jobs(&self) -> Result<u64, AppError> {
        let res = sqlx::query(
            "INSERT INTO calendar_sync_jobs (calendar_id, org_id, space_id, trigger_kind, run_after)
             SELECT id, org_id, space_id, 'poll', now()
             FROM calendar_calendars
             WHERE source_kind IN ('ics_subscription', 'caldav')
               AND sync_status <> 'paused'
             ON CONFLICT (calendar_id) DO NOTHING",
        )
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed seeding calendar sync jobs: {err}")))?;
        Ok(res.rows_affected())
    }

    /// Atomically claims up to `limit` due sync jobs using PG17 `FOR UPDATE SKIP LOCKED`
    /// and establishes a `lease_expires_at` lease.
    pub async fn claim_due_sync_jobs(
        &self,
        lease_owner: &str,
        lease_duration_secs: i64,
        limit: i64,
        now: DateTime<Utc>,
    ) -> Result<Vec<ClaimedCalendarSyncJob>, AppError> {
        let lease_until = now + Duration::seconds(lease_duration_secs.max(10));
        let mut tx = self.db.pool().begin().await.map_err(|err| {
            AppError::Internal(format!("failed starting claim_due_sync_jobs tx: {err}"))
        })?;

        let rows = sqlx::query(
            "WITH due AS (
                 SELECT j.calendar_id
                 FROM calendar_sync_jobs j
                 JOIN calendar_calendars c ON c.id = j.calendar_id
                 WHERE j.run_after <= $1
                   AND (j.lease_expires_at IS NULL OR j.lease_expires_at <= $1)
                   AND c.sync_status <> 'paused'
                   AND c.source_kind IN ('ics_subscription', 'caldav')
                   AND c.sync_url IS NOT NULL
                 ORDER BY j.run_after ASC
                 LIMIT $4
                 FOR UPDATE OF j SKIP LOCKED
             ),
             claimed AS (
                 UPDATE calendar_sync_jobs j
                 SET lease_owner = $2,
                     lease_expires_at = $3,
                     updated_at = $1
                 FROM due
                 WHERE j.calendar_id = due.calendar_id
                 RETURNING j.calendar_id, j.attempt
             )
             SELECT c.id, c.org_id, c.space_id, c.source_kind, c.sync_url,
                    c.sync_fallback_urls_json, c.sync_secret_id, c.timezone, c.sync_interval_secs,
                    c.sync_etag, c.sync_token, c.sync_ctag,
                    c.consecutive_sync_failures, claimed.attempt
             FROM claimed
             JOIN calendar_calendars c ON c.id = claimed.calendar_id",
        )
        .bind(now)
        .bind(lease_owner)
        .bind(lease_until)
        .bind(limit.clamp(1, 64))
        .fetch_all(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed claiming due calendar sync jobs: {err}"))
        })?;

        let mut jobs = Vec::with_capacity(rows.len());
        let mut claimed_ids: Vec<Uuid> = Vec::with_capacity(rows.len());

        for row in &rows {
            let cal_uuid: Uuid = col(row, "calendar_calendars", "id")?;
            let source_raw: String = col(row, "calendar_calendars", "source_kind")?;
            let fallback_json: JsonValue =
                col(row, "calendar_calendars", "sync_fallback_urls_json")?;
            let fallback_urls: Vec<String> =
                serde_json::from_value(fallback_json).unwrap_or_default();
            let sync_url: String = col(row, "calendar_calendars", "sync_url")?;
            let sync_secret_id = col::<Option<Uuid>>(row, "calendar_calendars", "sync_secret_id")?
                .map(SecretId::from_uuid);

            claimed_ids.push(cal_uuid);
            jobs.push(ClaimedCalendarSyncJob {
                calendar_id: CalendarId::from_uuid(cal_uuid),
                org_id: OrgId::from_uuid(col(row, "calendar_calendars", "org_id")?),
                space_id: SpaceId::from_uuid(col(row, "calendar_calendars", "space_id")?),
                source_kind: source_raw.parse::<CalendarSourceKind>()?,
                sync_url,
                fallback_urls,
                sync_secret_id,
                timezone: col(row, "calendar_calendars", "timezone")?,
                sync_interval_secs: col(row, "calendar_calendars", "sync_interval_secs")?,
                sync_etag: col(row, "calendar_calendars", "sync_etag")?,
                sync_token: col(row, "calendar_calendars", "sync_token")?,
                sync_ctag: col(row, "calendar_calendars", "sync_ctag")?,
                attempt: col(row, "calendar_sync_jobs", "attempt")?,
                consecutive_sync_failures: col(
                    row,
                    "calendar_calendars",
                    "consecutive_sync_failures",
                )?,
            });
        }

        if !claimed_ids.is_empty() {
            sqlx::query(
                "UPDATE calendar_calendars
                 SET sync_status = 'syncing', updated_at = $2
                 WHERE id = ANY($1)",
            )
            .bind(&claimed_ids)
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed marking calendars as syncing: {err}"))
            })?;
        }

        tx.commit().await.map_err(|err| {
            AppError::Internal(format!("failed committing claim_due_sync_jobs tx: {err}"))
        })?;

        Ok(jobs)
    }

    /// Releases the lease and schedules the next polling cycle after a successful sync.
    pub async fn mark_job_succeeded(
        &self,
        calendar_id: CalendarId,
        next_run_after: DateTime<Utc>,
    ) -> Result<(), AppError> {
        sqlx::query(
            "UPDATE calendar_sync_jobs
             SET trigger_kind = 'poll',
                 run_after = $2,
                 lease_owner = NULL,
                 lease_expires_at = NULL,
                 attempt = 0,
                 updated_at = now()
             WHERE calendar_id = $1",
        )
        .bind(calendar_id.as_uuid())
        .bind(next_run_after)
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed releasing succeeded sync job: {err}")))?;
        Ok(())
    }

    /// Records a sync failure while preserving all existing calendar events (Stale-while-error),
    /// increments `consecutive_sync_failures`, and schedules retry with backoff.
    pub async fn mark_job_failed(
        &self,
        calendar_id: CalendarId,
        error_msg: &str,
        reauth_required: bool,
        next_run_after: DateTime<Utc>,
    ) -> Result<(), AppError> {
        let truncated_err: String = error_msg.chars().take(500).collect();
        let next_status = if reauth_required {
            CalendarSyncStatus::ReauthRequired.as_str()
        } else {
            CalendarSyncStatus::Error.as_str()
        };

        let mut tx = self.db.pool().begin().await.map_err(|err| {
            AppError::Internal(format!("failed starting mark_job_failed tx: {err}"))
        })?;

        sqlx::query(
            "UPDATE calendar_calendars
             SET sync_status = $2,
                 last_sync_error = $3,
                 consecutive_sync_failures = consecutive_sync_failures + 1,
                 updated_at = now()
             WHERE id = $1",
        )
        .bind(calendar_id.as_uuid())
        .bind(next_status)
        .bind(&truncated_err)
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed recording calendar sync error: {err}"))
        })?;

        sqlx::query(
            "UPDATE calendar_sync_jobs
             SET run_after = $2,
                 lease_owner = NULL,
                 lease_expires_at = NULL,
                 attempt = attempt + 1,
                 updated_at = now()
             WHERE calendar_id = $1",
        )
        .bind(calendar_id.as_uuid())
        .bind(next_run_after)
        .execute(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed rescheduling failed sync job: {err}")))?;

        tx.commit().await.map_err(|err| {
            AppError::Internal(format!("failed committing mark_job_failed tx: {err}"))
        })?;
        Ok(())
    }

    /// Loads active CalDAV `(remote_href, remote_etag, external_uid, recurrence_id)` records
    /// for ETag diffing and deleted-href tombstone mapping.
    pub async fn load_caldav_known_resources(
        &self,
        calendar_id: CalendarId,
    ) -> Result<Vec<CalDavKnownResource>, AppError> {
        let rows = sqlx::query(
            "SELECT remote_href, remote_etag, external_uid, recurrence_id
             FROM calendar_events
             WHERE calendar_id = $1
               AND remote_href IS NOT NULL
               AND external_uid IS NOT NULL
               AND source_deleted_at IS NULL",
        )
        .bind(calendar_id.as_uuid())
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed loading CalDAV resources: {err}")))?;

        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            out.push(CalDavKnownResource {
                href: col(row, "calendar_events", "remote_href")?,
                etag: col(row, "calendar_events", "remote_etag")?,
                external_uid: col(row, "calendar_events", "external_uid")?,
                recurrence_id: col(row, "calendar_events", "recurrence_id")?,
            });
        }
        Ok(out)
    }

    /// Applies an externally produced [`DeltaBatch`] directly through the Sans-I/O planner
    /// and internal sync write path (bypassing the user-facing `read_only` guard).
    pub async fn apply_sync_batch(
        &self,
        calendar_id: CalendarId,
        batch: &DeltaBatch,
        synced_at: DateTime<Utc>,
    ) -> Result<SyncApplyStats, AppError> {
        let existing = self
            .load_existing_fingerprints(calendar_id)
            .await
            .map_err(|e| AppError::Internal(e.to_string()))?;
        let plan = compute_sync_plan(&existing, batch);
        self.apply_sync_plan(calendar_id, &plan, batch.next_cursor.as_ref(), synced_at)
            .await
            .map_err(|e| AppError::Internal(e.to_string()))
    }
}

impl SyncStateStore for PgCalendarSyncStore {
    fn load_existing_fingerprints<'a>(
        &'a self,
        calendar_id: CalendarId,
    ) -> BoxFuture<'a, Result<Vec<ExistingEventFingerprint>, SyncError>> {
        Box::pin(async move {
            let rows = sqlx::query(
                "SELECT external_uid, recurrence_id, sync_hash, remote_etag,
                        (source_deleted_at IS NOT NULL) AS is_deleted
                 FROM calendar_events
                 WHERE calendar_id = $1
                   AND external_uid IS NOT NULL",
            )
            .bind(calendar_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|err| SyncError::Storage(format!("failed loading fingerprints: {err}")))?;

            let mut out = Vec::with_capacity(rows.len());
            for row in &rows {
                let external_uid: String = col(row, "calendar_events", "external_uid")
                    .map_err(|e| SyncError::Storage(e.to_string()))?;
                let recurrence_id: Option<String> = col(row, "calendar_events", "recurrence_id")
                    .map_err(|e| SyncError::Storage(e.to_string()))?;
                let sync_hash: Option<String> = col(row, "calendar_events", "sync_hash")
                    .map_err(|e| SyncError::Storage(e.to_string()))?;
                let remote_etag: Option<String> = col(row, "calendar_events", "remote_etag")
                    .map_err(|e| SyncError::Storage(e.to_string()))?;
                let is_deleted: bool = col(row, "calendar_events", "is_deleted")
                    .map_err(|e| SyncError::Storage(e.to_string()))?;
                out.push(ExistingEventFingerprint {
                    external_uid,
                    recurrence_id,
                    sync_hash,
                    remote_etag,
                    is_deleted,
                });
            }
            Ok(out)
        })
    }

    fn apply_sync_plan<'a>(
        &'a self,
        calendar_id: CalendarId,
        plan: &'a SyncPlan,
        next_cursor: Option<&'a SyncCursor>,
        synced_at: DateTime<Utc>,
    ) -> BoxFuture<'a, Result<SyncApplyStats, SyncError>> {
        Box::pin(async move {
            let mut tx = self.db.pool().begin().await.map_err(|err| {
                SyncError::Storage(format!("failed starting sync commit tx: {err}"))
            })?;

            let cal_meta = sqlx::query(
                "SELECT org_id, space_id FROM calendar_calendars WHERE id = $1 FOR UPDATE",
            )
            .bind(calendar_id.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(|err| SyncError::Storage(format!("failed locking calendar row: {err}")))?;

            let Some(cal_row) = cal_meta else {
                return Err(SyncError::Storage(format!(
                    "calendar '{calendar_id}' no longer exists"
                )));
            };
            let org_id: Uuid = col(&cal_row, "calendar_calendars", "org_id")
                .map_err(|e| SyncError::Storage(e.to_string()))?;
            let space_id: Uuid = col(&cal_row, "calendar_calendars", "space_id")
                .map_err(|e| SyncError::Storage(e.to_string()))?;

            if !plan.not_modified {
                for item in &plan.upserts {
                    let ev = &item.event;
                    let exdates_json = serde_json::to_value(&ev.exdates)
                        .map_err(|e| SyncError::Storage(e.to_string()))?;
                    let attendees_json = serde_json::to_value(&ev.attendees)
                        .map_err(|e| SyncError::Storage(e.to_string()))?;
                    let linked_uris_json = serde_json::to_value(&ev.linked_uris)
                        .map_err(|e| SyncError::Storage(e.to_string()))?;

                    sqlx::query(
                        "INSERT INTO calendar_events (
                             calendar_id, org_id, space_id, title, description, location,
                             starts_at, ends_at, all_day, timezone, rrule, status,
                             transparency, exdates_json, attendees_json, linked_uris_json,
                             external_uid, recurrence_id, remote_etag, remote_href,
                             sync_hash, sync_origin, source_deleted_at
                         )
                         VALUES (
                             $1, $2, $3, $4, $5, $6,
                             $7, $8, $9, $10, $11, $12,
                             $13, $14, $15, $16,
                             $17, $18, $19, $20,
                             $21, $22, NULL
                         )
                         ON CONFLICT (calendar_id, external_uid, COALESCE(recurrence_id, ''))
                             WHERE external_uid IS NOT NULL
                         DO UPDATE SET
                             title = EXCLUDED.title,
                             description = EXCLUDED.description,
                             location = EXCLUDED.location,
                             starts_at = EXCLUDED.starts_at,
                             ends_at = EXCLUDED.ends_at,
                             all_day = EXCLUDED.all_day,
                             timezone = EXCLUDED.timezone,
                             rrule = EXCLUDED.rrule,
                             status = EXCLUDED.status,
                             transparency = EXCLUDED.transparency,
                             exdates_json = EXCLUDED.exdates_json,
                             attendees_json = EXCLUDED.attendees_json,
                             linked_uris_json = EXCLUDED.linked_uris_json,
                             remote_etag = EXCLUDED.remote_etag,
                             remote_href = EXCLUDED.remote_href,
                             sync_hash = EXCLUDED.sync_hash,
                             sync_origin = EXCLUDED.sync_origin,
                             source_deleted_at = NULL,
                             updated_at = now()",
                    )
                    .bind(calendar_id.as_uuid())
                    .bind(org_id)
                    .bind(space_id)
                    .bind(&ev.title)
                    .bind(&ev.description)
                    .bind(&ev.location)
                    .bind(ev.starts_at)
                    .bind(ev.ends_at)
                    .bind(ev.all_day)
                    .bind(&ev.timezone)
                    .bind(ev.rrule.as_deref())
                    .bind(ev.status.as_str())
                    .bind(ev.transparency.as_str())
                    .bind(exdates_json)
                    .bind(attendees_json)
                    .bind(linked_uris_json)
                    .bind(&ev.external_uid)
                    .bind(ev.recurrence_id.as_deref())
                    .bind(ev.remote_etag.as_deref())
                    .bind(ev.remote_href.as_deref())
                    .bind(&item.sync_hash)
                    .bind(ev.sync_origin.as_deref())
                    .execute(&mut *tx)
                    .await
                    .map_err(|err| {
                        SyncError::Storage(format!(
                            "failed upserting synced event '{}': {err}",
                            ev.external_uid
                        ))
                    })?;
                }

                for del in &plan.soft_deletes {
                    sqlx::query(
                        "UPDATE calendar_events
                         SET source_deleted_at = $4, updated_at = now()
                         WHERE calendar_id = $1
                           AND external_uid = $2
                           AND COALESCE(recurrence_id, '') = $3
                           AND source_deleted_at IS NULL",
                    )
                    .bind(calendar_id.as_uuid())
                    .bind(&del.external_uid)
                    .bind(del.recurrence_id.as_deref().unwrap_or(""))
                    .bind(synced_at)
                    .execute(&mut *tx)
                    .await
                    .map_err(|err| {
                        SyncError::Storage(format!(
                            "failed soft-deleting event '{}': {err}",
                            del.external_uid
                        ))
                    })?;
                }
            }

            let (sync_etag, sync_token, sync_ctag) = match next_cursor {
                Some(SyncCursor::HttpConditional {
                    etag,
                    last_modified,
                }) => (etag.as_deref(), last_modified.as_deref(), None),
                Some(SyncCursor::CalDav { sync_token, ctag }) => {
                    (None, sync_token.as_deref(), ctag.as_deref())
                }
                Some(SyncCursor::OpaqueToken(tok)) => (None, Some(tok.as_str()), None),
                None => (None, None, None),
            };
            let replace_caldav_cursor = matches!(next_cursor, Some(SyncCursor::CalDav { .. }));

            let warning_summary = if plan.item_errors.is_empty() {
                None
            } else {
                Some(format!(
                    "synced with {} skipped malformed event(s)",
                    plan.item_errors.len()
                ))
            };

            sqlx::query(
                "UPDATE calendar_calendars
                 SET sync_status = 'ok',
                     sync_etag = COALESCE($2, sync_etag),
                     sync_token = CASE WHEN $7 THEN $3 ELSE COALESCE($3, sync_token) END,
                     sync_ctag = CASE WHEN $7 THEN $4 ELSE COALESCE($4, sync_ctag) END,
                     last_synced_at = $5,
                     last_sync_error = $6,
                     consecutive_sync_failures = 0,
                     updated_at = now()
                 WHERE id = $1",
            )
            .bind(calendar_id.as_uuid())
            .bind(sync_etag)
            .bind(sync_token)
            .bind(sync_ctag)
            .bind(synced_at)
            .bind(warning_summary.as_deref())
            .bind(replace_caldav_cursor)
            .execute(&mut *tx)
            .await
            .map_err(|err| {
                SyncError::Storage(format!("failed updating calendar sync cursor: {err}"))
            })?;

            tx.commit().await.map_err(|err| {
                SyncError::Storage(format!("failed committing sync plan tx: {err}"))
            })?;

            Ok(SyncApplyStats {
                upserted: plan.upserts.len(),
                unchanged: plan.unchanged_count,
                soft_deleted: plan.soft_deletes.len(),
                item_errors: plan.item_errors.len(),
                not_modified: plan.not_modified,
            })
        })
    }

    fn gc_tombstones<'a>(
        &'a self,
        older_than: DateTime<Utc>,
    ) -> BoxFuture<'a, Result<u64, SyncError>> {
        Box::pin(async move {
            let res = sqlx::query(
                "DELETE FROM calendar_events
                 WHERE source_deleted_at IS NOT NULL
                   AND source_deleted_at < $1",
            )
            .bind(older_than)
            .execute(self.db.pool())
            .await
            .map_err(|err| {
                SyncError::Storage(format!("failed GCing calendar tombstones: {err}"))
            })?;
            Ok(res.rows_affected())
        })
    }
}

impl CalendarService {
    /// Creates a read-only ICS URL subscription calendar after SSRF-validating the primary
    /// and fallback URLs via `fdbase_platform::netsec`, and enqueues an immediate sync job.
    pub async fn create_ics_subscription(
        &self,
        principal: &Principal,
        req: CreateIcsSubscriptionRequest,
    ) -> Result<CalendarSummary, AppError> {
        let name = validate_calendar_name(&req.name)?;
        let description = validate_calendar_description(req.description.as_deref().unwrap_or(""))?;
        let color = validate_color(req.color.as_deref())?;
        let timezone = validate_timezone(req.timezone.as_deref())?;
        let sync_interval_secs =
            validate_sync_interval_secs(req.sync_interval_secs.unwrap_or(900))?;

        let primary_url =
            validate_subscription_url(&req.sync_url, false).map_err(|err| match err {
                SyncError::SecurityBlocked(msg) => AppError::Forbidden(msg),
                other => AppError::BadRequest(other.to_string()),
            })?;

        if req.fallback_urls.len() > MAX_FALLBACK_URLS {
            return Err(AppError::BadRequest(format!(
                "fallback_urls cannot exceed {MAX_FALLBACK_URLS} entries"
            )));
        }
        let mut validated_fallbacks = Vec::with_capacity(req.fallback_urls.len());
        for raw_fb in &req.fallback_urls {
            let trimmed = raw_fb.trim();
            if trimmed.is_empty() {
                continue;
            }
            let fb_url = validate_subscription_url(trimmed, false).map_err(|err| match err {
                SyncError::SecurityBlocked(msg) => AppError::Forbidden(msg),
                other => AppError::BadRequest(other.to_string()),
            })?;
            validated_fallbacks.push(fb_url.to_string());
        }

        let is_org_admin = is_org_admin(principal);
        self.repo
            .ensure_space_accessible(
                principal.org_id,
                req.space_id,
                is_org_admin,
                principal.user_id,
            )
            .await?;

        let external_id = sanitize_url_for_display(primary_url.as_str());
        self.sync_store
            .insert_synced_calendar_and_enqueue(InsertSyncedCalendarParams {
                org_id: principal.org_id,
                space_id: req.space_id,
                source_kind: CalendarSourceKind::IcsSubscription,
                read_only: true,
                name: &name,
                description: &description,
                color: &color,
                timezone: &timezone,
                sync_url: primary_url.as_str(),
                fallback_urls: &validated_fallbacks,
                sync_secret_id: None,
                external_calendar_id: &external_id,
                sync_interval_secs,
                created_by: principal.user_id,
            })
            .await
    }

    /// Manually triggers a calendar sync with 5-second debounce folding.
    pub async fn trigger_sync(
        &self,
        principal: &Principal,
        calendar_id: CalendarId,
    ) -> Result<TriggerCalendarSyncResponse, AppError> {
        let calendar = self.get_calendar(principal, calendar_id).await?;
        self.sync_store
            .enqueue_manual_sync(&calendar, Utc::now())
            .await
    }

    /// Controlled internal sync write path for background connectors and local bridges.
    pub async fn apply_sync_batch(
        &self,
        calendar_id: CalendarId,
        batch: &DeltaBatch,
        synced_at: DateTime<Utc>,
    ) -> Result<SyncApplyStats, AppError> {
        self.sync_store
            .apply_sync_batch(calendar_id, batch, synced_at)
            .await
    }
}
