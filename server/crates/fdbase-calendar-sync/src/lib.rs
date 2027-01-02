//! Pure protocol & Sans-I/O multi-source calendar synchronization engine (`fdbase-calendar-sync`).
//!
//! Architecture boundaries (ADR-0011):
//! - Zero `sqlx` or `fdbase-mod-*` dependencies.
//! - Zero copyleft crates and zero `aws-lc-rs` TLS dependencies.
//! - `fdbase-mod-calendar` implements [`SyncStateStore`] on PostgreSQL 17.
//! - `fdbase-server` hosts the background PG17 `SKIP LOCKED` worker.

pub mod caldav;
pub mod connector;
pub mod ics_parser;
pub mod ics_url;
pub mod state_machine;

use chrono::{DateTime, Utc};

pub use caldav::{
    CalDavConnector, CalDavCredentials, CalDavKnownResource, DEFAULT_CALDAV_CONNECT_TIMEOUT,
    DEFAULT_CALDAV_REQUEST_TIMEOUT, FDBASE_SYNC_ORIGIN_PROP, MAX_CALDAV_RESPONSE_BYTES,
    serialize_canonical_event_ics, validate_caldav_url,
};
pub use connector::{
    BoxFuture, CalendarConnector, CanonicalEvent, ConnectorCaps, ConnectorCtx, DeletedEventKey,
    DeltaBatch, DeltaMode, ItemParseError, RemoteCalendar, RemoteWriteReceipt, SyncCursor,
    SyncError, SyncStateStore,
};
pub use ics_parser::{ParsedFeed, parse_ics_feed_tolerant};
pub use ics_url::{
    DEFAULT_CONNECT_TIMEOUT, DEFAULT_REQUEST_TIMEOUT, IcsUrlConnector, MAX_ICS_RESPONSE_BYTES,
    MAX_REDIRECT_HOPS, parse_retry_after, sanitize_url_for_display, validate_subscription_url,
};
pub use state_machine::{
    ExistingEventFingerprint, PlannedUpsert, SyncApplyStats, SyncPlan, compute_backoff_delay,
    compute_canonical_sync_hash, compute_sync_plan,
};

/// Executes a single end-to-end pull -> Sans-I/O diff -> atomic store commit cycle.
///
/// Guarantees Stale-while-error: if `connector.pull_changes` fails, `store.apply_sync_plan` is
/// never called and existing persisted events remain untouched.
pub async fn run_connector_sync<C, S>(
    connector: &C,
    store: &S,
    ctx: &ConnectorCtx,
    cursor: Option<&SyncCursor>,
    now: DateTime<Utc>,
) -> Result<(SyncApplyStats, Option<SyncCursor>), SyncError>
where
    C: CalendarConnector + ?Sized,
    S: SyncStateStore + ?Sized,
{
    let batch = connector.pull_changes(ctx, cursor).await?;
    let existing = store.load_existing_fingerprints(ctx.calendar_id).await?;
    let plan = compute_sync_plan(&existing, &batch);
    let next_cursor = batch.next_cursor.clone().or_else(|| cursor.cloned());
    let stats = store
        .apply_sync_plan(ctx.calendar_id, &plan, next_cursor.as_ref(), now)
        .await?;
    Ok((stats, next_cursor))
}
