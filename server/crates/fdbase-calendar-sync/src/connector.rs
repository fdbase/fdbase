//! Clean-room calendar synchronization connector contract, capability flags, cursors,
//! canonical event representation, and storage abstraction.
//!
//! Strictly protocol & Sans-I/O: no database (`sqlx`) or `fdbase-mod-*` dependencies.

use std::future::Future;
use std::ops::{BitAnd, BitOr};
use std::pin::Pin;
use std::time::Duration;

use chrono::{DateTime, Utc};
use fdbase_proto::dto::calendar::CalendarEventTransparency;
use fdbase_proto::{CalendarEventStatus, CalendarId};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::state_machine::{ExistingEventFingerprint, SyncApplyStats, SyncPlan};

/// Boxed `Send` future used by dyn-compatible async traits in `fdbase-calendar-sync`.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Capability bitmask advertised by a [`CalendarConnector`] implementation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
pub struct ConnectorCaps(u32);

impl ConnectorCaps {
    /// Empty capability set.
    pub const NONE: Self = Self(0);
    /// Supports full snapshot pull (e.g. HTTP ICS feed).
    pub const PULL_FULL: Self = Self(1 << 0);
    /// Supports incremental delta pull (e.g. RFC 6578 `sync-collection`).
    pub const PULL_DELTA: Self = Self(1 << 1);
    /// Supports writing/deleting events back to the remote source.
    pub const WRITE_EVENTS: Self = Self(1 << 2);
    /// Supports push webhook notifications.
    pub const PUSH_WEBHOOK: Self = Self(1 << 3);
    /// Supports remote free/busy queries.
    pub const FREE_BUSY: Self = Self(1 << 4);

    /// Returns raw bitmask bits.
    #[must_use]
    pub const fn bits(self) -> u32 {
        self.0
    }

    /// Returns `true` if all bits in `other` are present in `self`.
    #[must_use]
    pub const fn contains(self, other: Self) -> bool {
        (self.0 & other.0) == other.0
    }

    /// Returns the bitwise union of `self` and `other`.
    #[must_use]
    pub const fn union(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }

    /// Returns `true` if no capability flags are set.
    #[must_use]
    pub const fn is_empty(self) -> bool {
        self.0 == 0
    }
}

impl BitOr for ConnectorCaps {
    type Output = Self;

    fn bitor(self, rhs: Self) -> Self::Output {
        self.union(rhs)
    }
}

impl BitAnd for ConnectorCaps {
    type Output = Self;

    fn bitand(self, rhs: Self) -> Self::Output {
        Self(self.0 & rhs.0)
    }
}

/// Protocol-specific cursor persisted across sync cycles.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SyncCursor {
    /// HTTP conditional fetch validators (`If-None-Match` / `If-Modified-Since`).
    HttpConditional {
        etag: Option<String>,
        last_modified: Option<String>,
    },
    /// CalDAV RFC 6578 `sync-token` and fallback `getctag`.
    CalDav {
        sync_token: Option<String>,
        ctag: Option<String>,
    },
    /// Opaque provider cursor (e.g. external delta link or token).
    OpaqueToken(String),
}

/// Semantic error taxonomy returned by connectors and state stores.
#[derive(Debug, Error)]
pub enum SyncError {
    /// Upstream sync token expired (`403/409 DAV:valid-sync-token`); caller should reset and run full pull.
    #[error("upstream sync token expired")]
    TokenExpired,
    /// Upstream rate-limited (`429`/`503`); caller should apply Full-Jitter backoff respecting `Retry-After`.
    #[error("upstream rate limited (retry after {0:?})")]
    RateLimited(Duration),
    /// Upstream rejected credentials (`401`/`403` / `invalid_grant`); user re-authentication required.
    #[error("upstream authentication revoked or unauthorized: {0}")]
    AuthRevoked(String),
    /// Optimistic concurrency conflict (`412 Precondition Failed`).
    #[error("remote concurrency conflict (remote_etag={remote_etag:?})")]
    Conflict { remote_etag: Option<String> },
    /// Outbound request rejected by SSRF / network security policy.
    #[error("outbound URL blocked by security policy: {0}")]
    SecurityBlocked(String),
    /// Transient transport, HTTP 5xx, timeout, or size-limit failure.
    #[error("network or upstream failure: {0}")]
    Network(String),
    /// Malformed payload that prevented decoding the remote feed envelope.
    #[error("calendar payload parse failure: {0}")]
    Parse(String),
    /// Operation not supported by this connector's [`ConnectorCaps`].
    #[error("operation not supported by this calendar connector")]
    UnsupportedCapability,
    /// Persistence error raised by [`SyncStateStore`].
    #[error("sync state store failure: {0}")]
    Storage(String),
}

/// Remote calendar descriptor returned by [`CalendarConnector::discover_calendars`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteCalendar {
    pub external_calendar_id: String,
    pub name: String,
    pub description: String,
    pub color: Option<String>,
    pub timezone: String,
    pub read_only: bool,
}

/// Normalized event representation produced by any connector and consumed by the Sans-I/O planner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CanonicalEvent {
    pub external_uid: String,
    pub recurrence_id: Option<String>,
    pub title: String,
    pub description: String,
    pub location: String,
    pub starts_at: DateTime<Utc>,
    pub ends_at: DateTime<Utc>,
    pub all_day: bool,
    pub timezone: String,
    pub rrule: Option<String>,
    pub status: CalendarEventStatus,
    pub transparency: CalendarEventTransparency,
    pub exdates: Vec<String>,
    pub attendees: Vec<String>,
    pub linked_uris: Vec<String>,
    pub remote_etag: Option<String>,
    pub remote_href: Option<String>,
    pub sync_origin: Option<String>,
    pub sequence: Option<i32>,
}

/// Single-item parse or validation failure captured for per-item fault isolation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ItemParseError {
    pub external_uid: Option<String>,
    pub recurrence_id: Option<String>,
    pub reason: String,
}

/// Composite external event identifier `(external_uid, recurrence_id)`.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct DeletedEventKey {
    pub external_uid: String,
    pub recurrence_id: Option<String>,
}

/// Semantics of a [`DeltaBatch`] returned by [`CalendarConnector::pull_changes`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DeltaMode {
    /// Complete snapshot of all active events; items absent from the batch are soft-deleted.
    FullSnapshot,
    /// Incremental change set; only explicit `deletions` are soft-deleted.
    Incremental,
}

/// Batch of normalized remote calendar changes pulled from a connector.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeltaBatch {
    pub mode: DeltaMode,
    /// True on HTTP `304 Not Modified` (or equivalent no-change signal): zero writes, zero deletions.
    pub not_modified: bool,
    pub upserts: Vec<CanonicalEvent>,
    pub deletions: Vec<DeletedEventKey>,
    pub item_errors: Vec<ItemParseError>,
    pub next_cursor: Option<SyncCursor>,
    pub used_url: Option<String>,
}

/// Receipt returned when writing an event back to a writable remote connector.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteWriteReceipt {
    pub external_uid: String,
    pub remote_href: Option<String>,
    pub remote_etag: Option<String>,
}

/// Runtime parameters passed to a [`CalendarConnector`] call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectorCtx {
    pub calendar_id: CalendarId,
    pub primary_url: String,
    pub fallback_urls: Vec<String>,
    pub default_timezone: String,
    /// Must remain `false` in production; set `true` only in local mock-server tests.
    pub allow_private_network: bool,
}

/// Unified pluggable calendar connector trait (ADR-0011 §4.2).
pub trait CalendarConnector: Send + Sync {
    /// Canonical connector kind string (e.g. `"ics_subscription"`, `"caldav"`).
    fn kind(&self) -> &'static str;

    /// Supported connector capabilities.
    fn capabilities(&self) -> ConnectorCaps;

    /// Discovers remote calendars available under `ctx`.
    fn discover_calendars<'a>(
        &'a self,
        ctx: &'a ConnectorCtx,
    ) -> BoxFuture<'a, Result<Vec<RemoteCalendar>, SyncError>>;

    /// Pulls a full snapshot or incremental delta using the optional previous `cursor`.
    fn pull_changes<'a>(
        &'a self,
        ctx: &'a ConnectorCtx,
        cursor: Option<&'a SyncCursor>,
    ) -> BoxFuture<'a, Result<DeltaBatch, SyncError>>;

    /// Upserts an event back to the remote source (unsupported by default for read-only sources).
    fn upsert_event<'a>(
        &'a self,
        _ctx: &'a ConnectorCtx,
        _ev: &'a CanonicalEvent,
    ) -> BoxFuture<'a, Result<RemoteWriteReceipt, SyncError>> {
        Box::pin(async { Err(SyncError::UnsupportedCapability) })
    }

    /// Deletes an event from the remote source (unsupported by default for read-only sources).
    fn delete_event<'a>(
        &'a self,
        _ctx: &'a ConnectorCtx,
        _href_or_id: &'a str,
        _etag: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), SyncError>> {
        Box::pin(async { Err(SyncError::UnsupportedCapability) })
    }
}

/// Persistence boundary implemented by `fdbase-mod-calendar` on PG17.
pub trait SyncStateStore: Send + Sync {
    /// Loads fingerprints of all persisted external events (including soft-deleted tombstones)
    /// for a calendar so the Sans-I/O planner can diff changes without touching SQL.
    fn load_existing_fingerprints<'a>(
        &'a self,
        calendar_id: CalendarId,
    ) -> BoxFuture<'a, Result<Vec<ExistingEventFingerprint>, SyncError>>;

    /// Atomically applies a [`SyncPlan`] and advances the calendar's persisted [`SyncCursor`].
    fn apply_sync_plan<'a>(
        &'a self,
        calendar_id: CalendarId,
        plan: &'a SyncPlan,
        next_cursor: Option<&'a SyncCursor>,
        synced_at: DateTime<Utc>,
    ) -> BoxFuture<'a, Result<SyncApplyStats, SyncError>>;

    /// Permanently deletes soft-deleted tombstones older than `older_than`.
    fn gc_tombstones<'a>(
        &'a self,
        older_than: DateTime<Utc>,
    ) -> BoxFuture<'a, Result<u64, SyncError>>;
}
