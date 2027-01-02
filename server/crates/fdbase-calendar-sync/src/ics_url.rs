//! HTTP(S) / WebCal ICS URL subscription connector (`IcsUrlConnector`).
//!
//! Security & resilience guarantees (ADR-0011 §4.4):
//! - Outbound SSRF protection via `fdbase_platform::netsec` (no loopback, RFC 1918, IMDS,
//!   link-local, NAT64-private, or ambient proxy).
//! - Manual hop-by-hop redirect handling (max 3 hops), re-validating every redirect target.
//! - Streaming response body cap (`10 MiB`) preventing memory DoS.
//! - Conditional fetch (`If-None-Match` / `If-Modified-Since`) with `304 Not Modified` zero-parse.
//! - Multi-CDN fallback URL rotation on transient upstream errors.
//! - Stale-while-error: failures return `Err(SyncError)` so callers preserve existing snapshots.

use std::time::Duration;

use chrono::{DateTime, Utc};
use fdbase_platform::netsec::{safe_dns_resolver, validate_outbound_url};
use fdbase_proto::AppError;
use reqwest::StatusCode;
use reqwest::header::{
    ETAG, IF_MODIFIED_SINCE, IF_NONE_MATCH, LAST_MODIFIED, LOCATION, RETRY_AFTER,
};
use url::Url;

use crate::connector::{
    BoxFuture, CalendarConnector, ConnectorCaps, ConnectorCtx, DeltaBatch, DeltaMode,
    RemoteCalendar, SyncCursor, SyncError,
};
use crate::ics_parser::parse_ics_feed_tolerant;

/// Maximum streamed response body size for an ICS subscription feed (`10 MiB`).
pub const MAX_ICS_RESPONSE_BYTES: usize = 10 * 1024 * 1024;
/// Maximum number of manual HTTP redirect hops followed per feed request.
pub const MAX_REDIRECT_HOPS: usize = 3;
/// Default connect timeout for outbound ICS subscription requests.
pub const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Default total request timeout for outbound ICS subscription requests.
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Normalizes a subscription URL (`webcal://` / `webcals://` -> `https://`) and validates it
/// against `fdbase_platform::netsec` SSRF rules.
pub fn validate_subscription_url(raw_url: &str, allow_private: bool) -> Result<Url, SyncError> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err(SyncError::SecurityBlocked(
            "subscription URL cannot be empty".into(),
        ));
    }
    let normalized = if let Some(rest) = trimmed
        .strip_prefix("webcal://")
        .or_else(|| trimmed.strip_prefix("WEBCAL://"))
        .or_else(|| trimmed.strip_prefix("webcals://"))
        .or_else(|| trimmed.strip_prefix("WEBCALS://"))
    {
        format!("https://{rest}")
    } else {
        trimmed.to_string()
    };

    validate_outbound_url(&normalized, allow_private).map_err(|err| match err {
        AppError::Forbidden(msg) | AppError::BadRequest(msg) => SyncError::SecurityBlocked(msg),
        other => SyncError::SecurityBlocked(other.to_string()),
    })
}

/// Strips userinfo, query parameters, and fragments from a sync URL so secret tokens embedded
/// in private ICS links are never exposed in DTO responses or audit logs.
#[must_use]
pub fn sanitize_url_for_display(raw_url: &str) -> String {
    let Ok(mut url) = Url::parse(raw_url.trim()) else {
        return raw_url.trim().to_string();
    };
    let _ = url.set_username("");
    let _ = url.set_password(None);
    url.set_query(None);
    url.set_fragment(None);
    url.to_string()
}

/// HTTP(S) / WebCal ICS URL subscription connector implementing [`CalendarConnector`].
#[derive(Debug, Clone)]
pub struct IcsUrlConnector {
    connect_timeout: Duration,
    request_timeout: Duration,
    max_response_bytes: usize,
    max_redirects: usize,
}

impl Default for IcsUrlConnector {
    fn default() -> Self {
        Self::new()
    }
}

impl IcsUrlConnector {
    /// Creates an [`IcsUrlConnector`] with production security defaults (`10 MiB` cap, 3 redirects).
    #[must_use]
    pub const fn new() -> Self {
        Self {
            connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            max_response_bytes: MAX_ICS_RESPONSE_BYTES,
            max_redirects: MAX_REDIRECT_HOPS,
        }
    }

    /// Overrides the maximum response size (primarily for unit tests).
    #[must_use]
    pub const fn with_max_response_bytes(mut self, max_bytes: usize) -> Self {
        self.max_response_bytes = max_bytes;
        self
    }

    /// Overrides the request timeout (primarily for unit tests).
    #[must_use]
    pub const fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }

    fn build_client(&self, allow_private: bool) -> Result<reqwest::Client, SyncError> {
        reqwest::Client::builder()
            .no_proxy()
            .dns_resolver(safe_dns_resolver(allow_private))
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(self.connect_timeout)
            .timeout(self.request_timeout)
            .user_agent("FDBase-CalendarSync/1.0")
            .build()
            .map_err(|err| SyncError::Network(format!("failed building HTTP client: {err}")))
    }

    async fn fetch_single_url(
        &self,
        client: &reqwest::Client,
        raw_url: &str,
        allow_private: bool,
        cursor: Option<&SyncCursor>,
    ) -> Result<FetchedIcsResponse, SyncError> {
        let mut current_url = validate_subscription_url(raw_url, allow_private)?;
        let (etag_cond, last_mod_cond) = match cursor {
            Some(SyncCursor::HttpConditional {
                etag,
                last_modified,
            }) => (etag.as_deref(), last_modified.as_deref()),
            _ => (None, None),
        };

        for hop in 0..=self.max_redirects {
            let mut req = client.get(current_url.clone()).header(
                reqwest::header::ACCEPT,
                "text/calendar, text/plain;q=0.9, */*;q=0.1",
            );

            // Only attach conditional validators on the initial target URL (or same-origin redirects).
            if hop == 0 {
                if let Some(etag) = etag_cond.filter(|s| !s.trim().is_empty()) {
                    req = req.header(IF_NONE_MATCH, etag);
                }
                if let Some(lm) = last_mod_cond.filter(|s| !s.trim().is_empty()) {
                    req = req.header(IF_MODIFIED_SINCE, lm);
                }
            }

            let mut resp = req.send().await.map_err(|err| {
                if err.is_timeout() {
                    SyncError::Network(format!("ICS request timed out: {err}"))
                } else {
                    SyncError::Network(format!("ICS transport failure: {err}"))
                }
            })?;

            let status = resp.status();

            if status == StatusCode::NOT_MODIFIED {
                let next_etag =
                    header_string(&resp, ETAG).or_else(|| etag_cond.map(str::to_string));
                let next_lm = header_string(&resp, LAST_MODIFIED)
                    .or_else(|| last_mod_cond.map(str::to_string));
                return Ok(FetchedIcsResponse::NotModified {
                    final_url: current_url.to_string(),
                    cursor: SyncCursor::HttpConditional {
                        etag: next_etag,
                        last_modified: next_lm,
                    },
                });
            }

            if matches!(
                status,
                StatusCode::MOVED_PERMANENTLY
                    | StatusCode::FOUND
                    | StatusCode::SEE_OTHER
                    | StatusCode::TEMPORARY_REDIRECT
                    | StatusCode::PERMANENT_REDIRECT
            ) {
                if hop >= self.max_redirects {
                    return Err(SyncError::Network(format!(
                        "ICS subscription exceeded maximum of {} redirects",
                        self.max_redirects
                    )));
                }
                let loc = header_string(&resp, LOCATION).ok_or_else(|| {
                    SyncError::Network("redirect response missing Location header".into())
                })?;
                let next_url = current_url.join(loc.trim()).map_err(|err| {
                    SyncError::Network(format!("invalid redirect Location: {err}"))
                })?;
                current_url = validate_subscription_url(next_url.as_str(), allow_private)?;
                continue;
            }

            if status == StatusCode::TOO_MANY_REQUESTS || status == StatusCode::SERVICE_UNAVAILABLE
            {
                let retry_after = header_string(&resp, RETRY_AFTER)
                    .and_then(|v| parse_retry_after(&v))
                    .unwrap_or_else(|| Duration::from_secs(60));
                return Err(SyncError::RateLimited(retry_after));
            }

            if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                return Err(SyncError::AuthRevoked(format!(
                    "ICS feed returned HTTP {}",
                    status.as_u16()
                )));
            }

            if !status.is_success() {
                return Err(SyncError::Network(format!(
                    "ICS feed returned HTTP {}",
                    status.as_u16()
                )));
            }

            if let Some(len) = resp.content_length()
                && usize::try_from(len).is_ok_and(|n| n > self.max_response_bytes)
            {
                return Err(SyncError::Network(format!(
                    "ICS feed Content-Length ({len} bytes) exceeds maximum limit of {} bytes",
                    self.max_response_bytes
                )));
            }

            let next_etag = header_string(&resp, ETAG);
            let next_lm = header_string(&resp, LAST_MODIFIED);

            let mut body_bytes: Vec<u8> = Vec::new();
            while let Some(chunk) = resp
                .chunk()
                .await
                .map_err(|err| SyncError::Network(format!("error streaming ICS body: {err}")))?
            {
                if body_bytes.len().saturating_add(chunk.len()) > self.max_response_bytes {
                    return Err(SyncError::Network(format!(
                        "ICS feed response exceeded maximum limit of {} bytes",
                        self.max_response_bytes
                    )));
                }
                body_bytes.extend_from_slice(&chunk);
            }

            let text = String::from_utf8(body_bytes)
                .map_err(|err| SyncError::Parse(format!("ICS feed is not valid UTF-8: {err}")))?;

            return Ok(FetchedIcsResponse::Body {
                final_url: current_url.to_string(),
                text,
                cursor: SyncCursor::HttpConditional {
                    etag: next_etag,
                    last_modified: next_lm,
                },
            });
        }

        Err(SyncError::Network(
            "ICS redirect loop terminated unexpectedly".into(),
        ))
    }
}

enum FetchedIcsResponse {
    NotModified {
        final_url: String,
        cursor: SyncCursor,
    },
    Body {
        final_url: String,
        text: String,
        cursor: SyncCursor,
    },
}

impl CalendarConnector for IcsUrlConnector {
    fn kind(&self) -> &'static str {
        "ics_subscription"
    }

    fn capabilities(&self) -> ConnectorCaps {
        ConnectorCaps::PULL_FULL
    }

    fn discover_calendars<'a>(
        &'a self,
        ctx: &'a ConnectorCtx,
    ) -> BoxFuture<'a, Result<Vec<RemoteCalendar>, SyncError>> {
        Box::pin(async move {
            let client = self.build_client(ctx.allow_private_network)?;
            let fetched = self
                .fetch_single_url(&client, &ctx.primary_url, ctx.allow_private_network, None)
                .await?;
            let (name, timezone) = match fetched {
                FetchedIcsResponse::NotModified { .. } => {
                    ("ICS Subscription".to_string(), ctx.default_timezone.clone())
                }
                FetchedIcsResponse::Body { text, .. } => {
                    let parsed =
                        parse_ics_feed_tolerant(&text, &ctx.default_timezone, self.kind())?;
                    (
                        parsed
                            .calendar_name
                            .unwrap_or_else(|| "ICS Subscription".to_string()),
                        parsed.calendar_timezone,
                    )
                }
            };
            Ok(vec![RemoteCalendar {
                external_calendar_id: sanitize_url_for_display(&ctx.primary_url),
                name,
                description: String::new(),
                color: None,
                timezone,
                read_only: true,
            }])
        })
    }

    fn pull_changes<'a>(
        &'a self,
        ctx: &'a ConnectorCtx,
        cursor: Option<&'a SyncCursor>,
    ) -> BoxFuture<'a, Result<DeltaBatch, SyncError>> {
        Box::pin(async move {
            let client = self.build_client(ctx.allow_private_network)?;
            let mut candidates: Vec<&str> = Vec::with_capacity(1 + ctx.fallback_urls.len());
            candidates.push(ctx.primary_url.as_str());
            for fb in &ctx.fallback_urls {
                let trimmed = fb.trim();
                if !trimmed.is_empty() && trimmed != ctx.primary_url.trim() {
                    candidates.push(trimmed);
                }
            }

            let mut last_error: Option<SyncError> = None;

            for (idx, candidate_url) in candidates.iter().enumerate() {
                // Only send conditional validators to the primary URL; fallback mirrors have independent ETags.
                let effective_cursor = if idx == 0 { cursor } else { None };
                match self
                    .fetch_single_url(
                        &client,
                        candidate_url,
                        ctx.allow_private_network,
                        effective_cursor,
                    )
                    .await
                {
                    Ok(FetchedIcsResponse::NotModified { final_url, cursor }) => {
                        return Ok(DeltaBatch {
                            mode: DeltaMode::FullSnapshot,
                            not_modified: true,
                            upserts: Vec::new(),
                            deletions: Vec::new(),
                            item_errors: Vec::new(),
                            next_cursor: Some(cursor),
                            used_url: Some(sanitize_url_for_display(&final_url)),
                        });
                    }
                    Ok(FetchedIcsResponse::Body {
                        final_url,
                        text,
                        cursor,
                    }) => {
                        match parse_ics_feed_tolerant(&text, &ctx.default_timezone, self.kind()) {
                            Ok(parsed) => {
                                return Ok(DeltaBatch {
                                    mode: DeltaMode::FullSnapshot,
                                    not_modified: false,
                                    upserts: parsed.events,
                                    deletions: Vec::new(),
                                    item_errors: parsed.item_errors,
                                    next_cursor: Some(cursor),
                                    used_url: Some(sanitize_url_for_display(&final_url)),
                                });
                            }
                            Err(parse_err) => {
                                tracing::warn!(
                                    url = %sanitize_url_for_display(candidate_url),
                                    error = %parse_err,
                                    "ICS candidate URL returned unparseable payload; trying fallback if available"
                                );
                                last_error = Some(parse_err);
                            }
                        }
                    }
                    Err(err @ SyncError::SecurityBlocked(_)) => {
                        // Never silently ignore SSRF violations on primary when no fallback succeeds.
                        tracing::warn!(
                            url = %sanitize_url_for_display(candidate_url),
                            error = %err,
                            "ICS candidate URL blocked by SSRF policy"
                        );
                        last_error = Some(err);
                    }
                    Err(err) => {
                        tracing::warn!(
                            url = %sanitize_url_for_display(candidate_url),
                            error = %err,
                            "ICS candidate URL failed; trying next fallback URL if configured"
                        );
                        last_error = Some(err);
                    }
                }
            }

            Err(last_error.unwrap_or_else(|| SyncError::Network("no ICS URL configured".into())))
        })
    }
}

fn header_string(resp: &reqwest::Response, name: reqwest::header::HeaderName) -> Option<String> {
    resp.headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// Parses an HTTP `Retry-After` header value (delta seconds or RFC 2822 / HTTP-date).
#[must_use]
pub fn parse_retry_after(raw: &str) -> Option<Duration> {
    let trimmed = raw.trim();
    if let Ok(secs) = trimmed.parse::<u64>() {
        return Some(Duration::from_secs(secs.max(1)));
    }
    if let Ok(dt) = DateTime::parse_from_rfc2822(trimmed) {
        let delta = dt.with_timezone(&Utc) - Utc::now();
        let secs = u64::try_from(delta.num_seconds().max(1)).unwrap_or(1);
        return Some(Duration::from_secs(secs));
    }
    None
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    use chrono::Utc;
    use fdbase_proto::CalendarId;
    use fdbase_proto::sync::LockExt as _;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;
    use crate::connector::SyncStateStore;
    use crate::run_connector_sync;
    use crate::state_machine::{ExistingEventFingerprint, SyncApplyStats, SyncPlan};

    const SAMPLE_ICS_V1: &str = "BEGIN:VCALENDAR\r\n\
VERSION:2.0\r\n\
PRODID:-//Test//EN\r\n\
X-WR-CALNAME:Holidays\r\n\
BEGIN:VEVENT\r\n\
UID:ev-1@test\r\n\
SUMMARY:Spring Festival\r\n\
DTSTART;VALUE=DATE:20260217\r\n\
DTEND;VALUE=DATE:20260218\r\n\
END:VEVENT\r\n\
BEGIN:VEVENT\r\n\
UID:ev-bad@test\r\n\
SUMMARY:Malformed Missing Start\r\n\
END:VEVENT\r\n\
BEGIN:VEVENT\r\n\
UID:ev-2@test\r\n\
SUMMARY:Daily Standup\r\n\
DTSTART:20260601T090000Z\r\n\
DTEND:20260601T093000Z\r\n\
RRULE:FREQ=DAILY;COUNT=3\r\n\
END:VEVENT\r\n\
BEGIN:VEVENT\r\n\
UID:ev-2@test\r\n\
RECURRENCE-ID:20260602T090000Z\r\n\
SUMMARY:Daily Standup (Moved)\r\n\
DTSTART:20260602T140000Z\r\n\
DTEND:20260602T143000Z\r\n\
END:VEVENT\r\n\
END:VCALENDAR\r\n";

    type SyncRowMap = HashMap<(String, Option<String>), (String, bool)>;

    #[derive(Default, Clone)]
    struct InMemorySyncStore {
        rows: Arc<Mutex<SyncRowMap>>,
        apply_calls: Arc<Mutex<usize>>,
    }

    impl SyncStateStore for InMemorySyncStore {
        fn load_existing_fingerprints<'a>(
            &'a self,
            _calendar_id: CalendarId,
        ) -> BoxFuture<'a, Result<Vec<ExistingEventFingerprint>, SyncError>> {
            Box::pin(async move {
                let guard = self.rows.locked();
                Ok(guard
                    .iter()
                    .map(|((uid, rid), (hash, deleted))| ExistingEventFingerprint {
                        external_uid: uid.clone(),
                        recurrence_id: rid.clone(),
                        sync_hash: Some(hash.clone()),
                        remote_etag: None,
                        is_deleted: *deleted,
                    })
                    .collect())
            })
        }

        fn apply_sync_plan<'a>(
            &'a self,
            _calendar_id: CalendarId,
            plan: &'a SyncPlan,
            _next_cursor: Option<&'a SyncCursor>,
            _synced_at: DateTime<Utc>,
        ) -> BoxFuture<'a, Result<SyncApplyStats, SyncError>> {
            Box::pin(async move {
                *self.apply_calls.locked() += 1;
                let mut guard = self.rows.locked();
                for u in &plan.upserts {
                    guard.insert(
                        (u.event.external_uid.clone(), u.event.recurrence_id.clone()),
                        (u.sync_hash.clone(), false),
                    );
                }
                for d in &plan.soft_deletes {
                    if let Some(entry) =
                        guard.get_mut(&(d.external_uid.clone(), d.recurrence_id.clone()))
                    {
                        entry.1 = true;
                    }
                }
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
            _older_than: DateTime<Utc>,
        ) -> BoxFuture<'a, Result<u64, SyncError>> {
            Box::pin(async { Ok(0) })
        }
    }

    async fn spawn_mock_http<F>(
        handler: F,
    ) -> Result<(String, tokio::task::JoinHandle<()>), Box<dyn std::error::Error>>
    where
        F: Fn(&str) -> String + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let handler = Arc::new(handler);
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let h = Arc::clone(&handler);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let resp = h(&req);
                    let _ = socket.write_all(resp.as_bytes()).await;
                    let _ = socket.shutdown().await;
                });
            }
        });
        Ok((format!("http://{addr}"), handle))
    }

    #[tokio::test]
    async fn supports_304_zero_parse_fault_isolation_and_stale_while_error()
    -> Result<(), Box<dyn std::error::Error>> {
        let mode = Arc::new(Mutex::new("v1"));
        let mode_clone = Arc::clone(&mode);
        let (base_url, server) = spawn_mock_http(move |req| {
            let current = *mode_clone.locked();
            if current == "500" {
                return "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 4\r\nConnection: close\r\n\r\nfail".to_string();
            }
            if current == "v2" {
                let v2 = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:ev-2@test\r\nSUMMARY:Daily Standup\r\nDTSTART:20260601T090000Z\r\nDTEND:20260601T093000Z\r\nRRULE:FREQ=DAILY;COUNT=3\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
                return format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/calendar\r\nETag: \"v2\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    v2.len(),
                    v2
                );
            }
            if req.to_ascii_lowercase().contains("if-none-match: \"v1\"") && current == "v1" {
                return "HTTP/1.1 304 Not Modified\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n".to_string();
            }
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/calendar\r\nETag: \"v1\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                SAMPLE_ICS_V1.len(),
                SAMPLE_ICS_V1
            )
        })
        .await?;

        let connector = IcsUrlConnector::new();
        let store = InMemorySyncStore::default();
        let ctx = ConnectorCtx {
            calendar_id: CalendarId::new(),
            primary_url: format!("{base_url}/cal.ics"),
            fallback_urls: Vec::new(),
            default_timezone: "UTC".to_string(),
            allow_private_network: true,
        };

        // 1. Initial pull: 3 valid events (including RECURRENCE-ID override) + 1 isolated bad VEVENT.
        let (stats1, cursor1) =
            run_connector_sync(&connector, &store, &ctx, None, Utc::now()).await?;
        assert!(!stats1.not_modified);
        assert_eq!(stats1.upserted, 3);
        assert_eq!(stats1.item_errors, 1);
        assert!(matches!(
            cursor1,
            Some(SyncCursor::HttpConditional { etag: Some(ref e), .. }) if e == "\"v1\""
        ));

        // 2. Conditional pull returns 304 Not Modified -> zero writes, zero deletions.
        let (stats2, _cursor2) =
            run_connector_sync(&connector, &store, &ctx, cursor1.as_ref(), Utc::now()).await?;
        assert!(stats2.not_modified);
        assert_eq!(stats2.upserted, 0);
        assert_eq!(stats2.soft_deleted, 0);
        assert_eq!(stats2.unchanged, 3);

        // 3. Upstream 500 -> returns Err, store retains existing 3 events (Stale-while-error!).
        *mode.locked() = "500";
        let err_res =
            run_connector_sync(&connector, &store, &ctx, cursor1.as_ref(), Utc::now()).await;
        assert!(matches!(err_res, Err(SyncError::Network(_))));
        let remaining = store.load_existing_fingerprints(ctx.calendar_id).await?;
        assert_eq!(remaining.iter().filter(|r| !r.is_deleted).count(), 3);

        // 4. Subsequent v2 feed removes ev-1 and ev-2 override -> soft-deleted tombstones created.
        *mode.locked() = "v2";
        let (stats4, _) = run_connector_sync(&connector, &store, &ctx, None, Utc::now()).await?;
        assert_eq!(stats4.soft_deleted, 2);
        let after_v2 = store.load_existing_fingerprints(ctx.calendar_id).await?;
        assert_eq!(after_v2.iter().filter(|r| !r.is_deleted).count(), 1);
        assert_eq!(after_v2.iter().filter(|r| r.is_deleted).count(), 2);

        server.abort();
        Ok(())
    }

    #[tokio::test]
    async fn rotates_to_fallback_cdn_when_primary_fails() -> Result<(), Box<dyn std::error::Error>>
    {
        let (primary_base, srv_primary) = spawn_mock_http(|_| {
            "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 3\r\nConnection: close\r\n\r\nbad"
                .to_string()
        })
        .await?;
        let (fallback_base, srv_fallback) = spawn_mock_http(|_| {
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/calendar\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                SAMPLE_ICS_V1.len(),
                SAMPLE_ICS_V1
            )
        })
        .await?;

        let connector = IcsUrlConnector::new();
        let ctx = ConnectorCtx {
            calendar_id: CalendarId::new(),
            primary_url: format!("{primary_base}/primary.ics"),
            fallback_urls: vec![format!("{fallback_base}/mirror.ics")],
            default_timezone: "UTC".to_string(),
            allow_private_network: true,
        };

        let batch = connector.pull_changes(&ctx, None).await?;
        assert_eq!(batch.upserts.len(), 3);
        assert_eq!(batch.item_errors.len(), 1);
        assert!(
            batch
                .used_url
                .as_deref()
                .is_some_and(|u| u.ends_with("/mirror.ics"))
        );

        srv_primary.abort();
        srv_fallback.abort();
        Ok(())
    }

    #[tokio::test]
    async fn blocks_ssrf_targets_imds_redirects_and_oversized_bodies()
    -> Result<(), Box<dyn std::error::Error>> {
        let connector = IcsUrlConnector::new().with_max_response_bytes(64);
        for blocked in [
            "http://127.0.0.1:8080/cal.ics",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/internal.ics",
            "http://localhost/cal.ics",
            "file:///etc/passwd",
        ] {
            let ctx = ConnectorCtx {
                calendar_id: CalendarId::new(),
                primary_url: blocked.to_string(),
                fallback_urls: Vec::new(),
                default_timezone: "UTC".to_string(),
                allow_private_network: false,
            };
            let res = connector.pull_changes(&ctx, None).await;
            assert!(
                matches!(res, Err(SyncError::SecurityBlocked(_))),
                "expected SSRF block for {blocked}, got {res:?}"
            );
        }

        // Redirect to IMDS must be blocked even when allow_private_network = true!
        let (redir_base, srv_redir) = spawn_mock_http(|_| {
            "HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_string()
        })
        .await?;
        let ctx_redir = ConnectorCtx {
            calendar_id: CalendarId::new(),
            primary_url: format!("{redir_base}/start.ics"),
            fallback_urls: Vec::new(),
            default_timezone: "UTC".to_string(),
            allow_private_network: true,
        };
        assert!(matches!(
            connector.pull_changes(&ctx_redir, None).await,
            Err(SyncError::SecurityBlocked(_))
        ));

        // Oversized response body (>64 bytes) must be rejected while streaming.
        let (big_base, srv_big) = spawn_mock_http(|_| {
            let body = "A".repeat(256);
            format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
        })
        .await?;
        let ctx_big = ConnectorCtx {
            calendar_id: CalendarId::new(),
            primary_url: format!("{big_base}/big.ics"),
            fallback_urls: Vec::new(),
            default_timezone: "UTC".to_string(),
            allow_private_network: true,
        };
        assert!(matches!(
            connector.pull_changes(&ctx_big, None).await,
            Err(SyncError::Network(_))
        ));

        srv_redir.abort();
        srv_big.abort();

        // Exceeding MAX_REDIRECT_HOPS (3) must fail even when allow_private_network = true.
        let (loop_base, srv_loop) = spawn_mock_http(|req| {
            let path = req
                .lines()
                .next()
                .and_then(|l| l.split_whitespace().nth(1))
                .unwrap_or("/0");
            let next = match path {
                "/0" => "/1",
                "/1" => "/2",
                "/2" => "/3",
                _ => "/4",
            };
            format!(
                "HTTP/1.1 302 Found\r\nLocation: {next}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
        })
        .await?;
        let ctx_loop = ConnectorCtx {
            calendar_id: CalendarId::new(),
            primary_url: format!("{loop_base}/0"),
            fallback_urls: Vec::new(),
            default_timezone: "UTC".to_string(),
            allow_private_network: true,
        };
        assert!(matches!(
            connector.pull_changes(&ctx_loop, None).await,
            Err(SyncError::Network(_))
        ));
        srv_loop.abort();
        Ok(())
    }

    #[test]
    fn sanitizes_secret_query_tokens_from_display_urls() {
        assert_eq!(
            sanitize_url_for_display(
                "https://user:pass@calendar.example.com/private.ics?token=secret123#frag"
            ),
            "https://calendar.example.com/private.ics"
        );
    }
}
