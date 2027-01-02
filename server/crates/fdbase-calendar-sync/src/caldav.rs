//! Open-standard CalDAV connector (`libdav`, ISC) over [`SafeTowerConnector`] (`ring` TLS,
//! zero `aws-lc-rs`): RFC 6764 discovery, RFC 6578 `sync-collection` + `valid-sync-token` reset,
//! `PROPFIND getctag`/ETag graceful degradation, and `If-Match` write-back with echo protection.

use std::collections::{HashMap, HashSet};
use std::fmt::{self, Write as _};
use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use base64::{Engine as _, engine::general_purpose::STANDARD as B64};
use chrono::{DateTime, NaiveDate, Utc};
use fdbase_platform::netsec::{
    SafeTowerConnector, is_safe_connect_security_error, validate_outbound_url,
};
use fdbase_proto::AppError;
use http::header::{ACCEPT, AUTHORIZATION, CONTENT_LENGTH, HeaderValue, USER_AGENT};
use http::{Request, Response, StatusCode, Uri};
use http_body_util::Limited;
use hyper::body::Incoming;
use hyper_util::{client::legacy::Client, rt::TokioExecutor};
use libdav::caldav::{
    CalendarComponent, FindCalendarHomeSet, FindCalendars, GetCalendarResources,
    GetSupportedComponents,
};
use libdav::dav::{
    CheckSupport, Delete, FindCurrentUserPrincipalError, GetProperty, ListResources, Propfind,
    PutResource, RequestError, ResolveContextPathError, SyncCollection, WebDavClient, WebDavError,
};
use libdav::{CalDavClient, CheckSupportError, Depth, PropertyName, caldav_service_for_url, names};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tower_service::Service;
use url::Url;
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::RemoteWriteReceipt;
use crate::connector::{
    BoxFuture, CalendarConnector, CanonicalEvent, ConnectorCaps, ConnectorCtx, DeletedEventKey,
    DeltaBatch, DeltaMode, ItemParseError, RemoteCalendar, SyncCursor, SyncError,
};
use crate::ics_parser::parse_ics_feed_tolerant;

pub const DEFAULT_CALDAV_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
pub const DEFAULT_CALDAV_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
pub const MAX_CALDAV_RESPONSE_BYTES: usize = 10 * 1024 * 1024;
pub const FDBASE_SYNC_ORIGIN_PROP: &str = "X-FDBASE-SYNC-ORIGIN";
static GETCTAG: PropertyName = PropertyName::from_static(names::CALENDAR_SERVER, "getctag");

type DavClient = CalDavClient<CalDavHttpClient>;
type DavErr = WebDavError<HttpErr>;

/// Basic auth credentials for CalDAV (redacted in `Debug`, zeroized on drop).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
pub struct CalDavCredentials {
    pub username: String,
    pub password: String,
}

impl CalDavCredentials {
    #[must_use]
    pub fn new(u: impl Into<String>, p: impl Into<String>) -> Self {
        Self {
            username: u.into(),
            password: p.into(),
        }
    }
}

impl fmt::Debug for CalDavCredentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "CalDavCredentials {{ username: {:?}, password: \"[REDACTED]\" }}",
            self.username
        )
    }
}

/// Persisted CalDAV resource metadata for ETag diffing and deleted-href tombstone mapping.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CalDavKnownResource {
    pub href: String,
    pub etag: Option<String>,
    pub external_uid: String,
    pub recurrence_id: Option<String>,
}

/// Validates and normalizes `caldav://`, `caldavs://`, `http://`, or `https://` URLs via `netsec`.
pub fn validate_caldav_url(raw_url: &str, allow_private: bool) -> Result<Url, SyncError> {
    let t = raw_url.trim();
    if t.is_empty() {
        return Err(SyncError::Parse("CalDAV URL must not be empty".into()));
    }
    let low = t.to_ascii_lowercase();
    let norm = if low.starts_with("caldavs://") {
        format!("https://{}", &t[10..])
    } else if low.starts_with("caldav://") {
        format!("http://{}", &t[9..])
    } else {
        t.to_string()
    };
    validate_outbound_url(&norm, allow_private).map_err(|e| match e {
        AppError::Forbidden(m) => SyncError::SecurityBlocked(m),
        other => SyncError::Parse(other.to_string()),
    })
}

#[derive(Debug, Error)]
enum HttpErr {
    #[error("SSRF blocked: {0}")]
    Blocked(String),
    #[error("HTTP error: {0}")]
    Transport(String),
}

#[derive(Clone)]
struct CalDavHttpClient {
    inner: Client<SafeTowerConnector, String>,
    auth: Option<HeaderValue>,
    allow_priv: bool,
}

impl Service<Request<String>> for CalDavHttpClient {
    type Response = Response<Limited<Incoming>>;
    type Error = HttpErr;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, mut req: Request<String>) -> Self::Future {
        let (inner, auth, allow) = (self.inner.clone(), self.auth.clone(), self.allow_priv);
        Box::pin(async move {
            validate_outbound_url(&req.uri().to_string(), allow).map_err(|e| match e {
                AppError::Forbidden(m) => HttpErr::Blocked(m),
                other => HttpErr::Transport(other.to_string()),
            })?;
            let h = req.headers_mut();
            if let Some(val) = auth {
                h.insert(AUTHORIZATION, val);
            }
            h.entry(USER_AGENT)
                .or_insert(HeaderValue::from_static("FDBase-CalDAV/1.0"));
            h.entry(ACCEPT).or_insert(HeaderValue::from_static(
                "application/xml, text/calendar, */*",
            ));
            let resp = match tokio::time::timeout(
                DEFAULT_CALDAV_REQUEST_TIMEOUT,
                inner.request(req),
            )
            .await
            {
                Ok(Ok(r)) => r,
                Ok(Err(e)) if is_safe_connect_security_error(&e) => {
                    return Err(HttpErr::Blocked(e.to_string()));
                }
                Ok(Err(e)) => return Err(HttpErr::Transport(e.to_string())),
                Err(_) => return Err(HttpErr::Transport("CalDAV request timed out".into())),
            };
            let max = MAX_CALDAV_RESPONSE_BYTES;
            let cl = resp
                .headers()
                .get(CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok()?.parse::<usize>().ok());
            if cl.is_some_and(|n| n > max) {
                return Err(HttpErr::Transport(format!("response exceeds {max} bytes")));
            }
            let (parts, body) = resp.into_parts();
            Ok(Response::from_parts(parts, Limited::new(body, max)))
        })
    }
}

/// Open-standard CalDAV [`CalendarConnector`] built over `libdav` (ISC) and [`SafeTowerConnector`].
#[derive(Debug, Clone)]
pub struct CalDavConnector {
    credentials: CalDavCredentials,
    known_resources: Vec<CalDavKnownResource>,
}

impl CalDavConnector {
    #[must_use]
    pub fn new(credentials: CalDavCredentials) -> Self {
        Self::with_known_resources(credentials, Vec::new())
    }

    #[must_use]
    pub fn with_known_resources(
        credentials: CalDavCredentials,
        known_resources: Vec<CalDavKnownResource>,
    ) -> Self {
        Self {
            credentials,
            known_resources,
        }
    }

    fn build_client(&self, url: &Url, allow_priv: bool) -> Result<DavClient, SyncError> {
        let uri: Uri = url
            .as_str()
            .parse()
            .map_err(|e| SyncError::Parse(format!("URI: {e}")))?;
        let conn = SafeTowerConnector::new(allow_priv, DEFAULT_CALDAV_CONNECT_TIMEOUT)
            .map_err(|e| SyncError::Network(e.to_string()))?;
        let inner = Client::builder(TokioExecutor::new())
            .pool_max_idle_per_host(2)
            .build(conn);
        let (u, p) = (&self.credentials.username, &self.credentials.password);
        let auth = (!u.is_empty() || !p.is_empty())
            .then(|| HeaderValue::from_str(&format!("Basic {}", B64.encode(format!("{u}:{p}")))))
            .transpose()
            .map_err(|e| SyncError::Parse(e.to_string()))?;
        Ok(CalDavClient::new(WebDavClient::new(
            uri,
            CalDavHttpClient {
                inner,
                auth,
                allow_priv,
            },
        )))
    }

    fn retarget(
        &self,
        base: &DavClient,
        target: &Uri,
        allow: bool,
    ) -> Result<DavClient, SyncError> {
        if target.authority().is_none() {
            return Ok(base.clone());
        }
        self.build_client(&validate_caldav_url(&target.to_string(), allow)?, allow)
    }

    async fn bootstrap(
        &self,
        mut client: DavClient,
        base: &Url,
        allow: bool,
    ) -> Result<DavClient, SyncError> {
        let Ok(svc) = caldav_service_for_url(client.base_url()) else {
            return Ok(client);
        };
        match client
            .request(CheckSupport::new(client.base_url(), svc.access_field()))
            .await
        {
            Ok(()) => return Ok(client),
            Err(CheckSupportError::BadStatusCode(StatusCode::UNAUTHORIZED)) => {
                return Err(SyncError::AuthRevoked("CalDAV 401".into()));
            }
            Err(CheckSupportError::Request(RequestError::Client(HttpErr::Blocked(m)))) => {
                return Err(SyncError::SecurityBlocked(m));
            }
            Err(_) => {}
        }
        if let Some(host) = base.host_str() {
            let port = base
                .port_or_known_default()
                .unwrap_or_else(|| svc.default_port());
            match client.find_context_path(svc, host, port).await {
                Ok(Some(res)) => {
                    validate_caldav_url(&res.to_string(), allow)?;
                    client.webdav_client.base_url = res;
                    return Ok(client);
                }
                Err(ResolveContextPathError::BadStatusCode(StatusCode::UNAUTHORIZED)) => {
                    return Err(SyncError::AuthRevoked("CalDAV 401".into()));
                }
                Err(ResolveContextPathError::Request(RequestError::Client(HttpErr::Blocked(
                    m,
                )))) => return Err(SyncError::SecurityBlocked(m)),
                Ok(None) | Err(_) => {}
            }
        }
        if matches!(base.host(), Some(url::Host::Domain(_)))
            && !allow
            && let Ok(b) =
                CalDavClient::bootstrap_via_service_discovery(client.webdav_client.clone()).await
        {
            validate_caldav_url(&b.base_url().to_string(), allow)?;
            return Ok(b);
        }
        Ok(client)
    }

    async fn discover_impl(&self, ctx: &ConnectorCtx) -> Result<Vec<RemoteCalendar>, SyncError> {
        let allow = ctx.allow_private_network;
        let base = validate_caldav_url(&ctx.primary_url, allow)?;
        let dav = self
            .bootstrap(self.build_client(&base, allow)?, &base, allow)
            .await?;

        let principal = match dav.find_current_user_principal().await {
            Ok(p) => p,
            Err(FindCurrentUserPrincipalError::RequestError(e)) => non_fatal(Err(e))?,
            Err(FindCurrentUserPrincipalError::InvalidInput(e)) => {
                return Err(SyncError::Parse(e.to_string()));
            }
        };
        let p_uri = principal.as_ref().unwrap_or_else(|| dav.base_url());
        let pc = self.retarget(&dav, p_uri, allow)?;
        let mut homes = non_fatal(pc.request(FindCalendarHomeSet::new(p_uri.path())).await)?
            .map(|r| r.home_sets)
            .unwrap_or_default();
        if homes.is_empty() {
            homes.push(dav.base_url().clone());
        }

        let (mut out, mut seen) = (Vec::new(), HashSet::new());
        let tz = if ctx.default_timezone.trim().is_empty() {
            "UTC"
        } else {
            &ctx.default_timezone
        };
        for h in homes {
            let hc = self.retarget(&dav, &h, allow)?;
            let Some(resp) = non_fatal(hc.request(FindCalendars::new(h.path())).await)? else {
                continue;
            };
            for col in resp.calendars {
                if let Ok(c) = hc.request(GetSupportedComponents::new(&col.href)).await
                    && !c.components.is_empty()
                    && !c
                        .components
                        .iter()
                        .any(|x| matches!(x, CalendarComponent::VEvent))
                {
                    continue;
                }
                let url = resolve_url(hc.base_url(), &col.href)?;
                validate_caldav_url(&url, allow)?;
                if !seen.insert(url.clone()) {
                    continue;
                }
                let prop = |k: &PropertyName| {
                    col.properties
                        .iter()
                        .find(|(n, _)| **n == *k)
                        .and_then(|(_, v)| v.clone())
                };
                let name = prop(&names::DISPLAY_NAME)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| tail_seg(&col.href).unwrap_or("CalDAV Calendar").into());
                out.push(RemoteCalendar {
                    external_calendar_id: url,
                    name,
                    description: prop(&names::CALENDAR_DESCRIPTION).unwrap_or_default(),
                    color: prop(&names::CALENDAR_COLOUR).filter(|c| !c.trim().is_empty()),
                    timezone: tz.into(),
                    read_only: true,
                });
            }
        }
        if out.is_empty() {
            let p = dav.base_url().path();
            let req = Propfind::new(p)
                .with_properties(&[&names::RESOURCETYPE])
                .with_depth(Depth::Zero);
            if let Ok(r) = dav.request(req).await
                && String::from_utf8_lossy(&r.body).contains("calendar")
            {
                let url = validate_caldav_url(&dav.base_url().to_string(), allow)?.to_string();
                let name = fetch_prop(&dav, p, &names::DISPLAY_NAME)
                    .await?
                    .unwrap_or_else(|| tail_seg(p).unwrap_or("CalDAV Calendar").into());
                out.push(RemoteCalendar {
                    external_calendar_id: url,
                    name,
                    description: String::new(),
                    color: None,
                    timezone: tz.into(),
                    read_only: true,
                });
            }
        }
        Ok(out)
    }

    async fn pull_impl(
        &self,
        ctx: &ConnectorCtx,
        cursor: Option<&SyncCursor>,
    ) -> Result<DeltaBatch, SyncError> {
        let cal_url = validate_caldav_url(&ctx.primary_url, ctx.allow_private_network)?;
        let client = self.build_client(&cal_url, ctx.allow_private_network)?;
        let col = cal_url.path().to_string();
        let (prev_tok, prev_ctag) = match cursor {
            Some(SyncCursor::CalDav { sync_token, ctag }) => {
                (sync_token.as_deref(), ctag.as_deref())
            }
            _ => (None, None),
        };
        let mut batch = DeltaBatch {
            mode: DeltaMode::Incremental,
            not_modified: true,
            upserts: Vec::new(),
            deletions: Vec::new(),
            item_errors: Vec::new(),
            next_cursor: None,
            used_url: Some(cal_url.to_string()),
        };
        let req = match prev_tok {
            Some(t) => SyncCollection::new(&col).with_sync_token(t),
            None => SyncCollection::new(&col),
        };
        let outcome = match client.request(req).await {
            Ok(r) => Some((r, prev_tok.is_some())),
            Err(e) if is_invalid_token(&e, prev_tok.is_some()) => {
                tracing::info!(calendar_id = %ctx.calendar_id, "CalDAV sync-token expired; resetting");
                non_fatal(client.request(SyncCollection::new(&col)).await)?.map(|r| (r, false))
            }
            Err(e) => {
                non_fatal::<()>(Err(e))?;
                None
            }
        };

        let (changed_hrefs, deleted_hrefs) = if let Some((resp, inc)) = outcome {
            let ctag = fetch_prop(&client, &col, &GETCTAG)
                .await
                .ok()
                .flatten()
                .or_else(|| prev_ctag.map(str::to_string));
            batch.next_cursor = Some(SyncCursor::CalDav {
                sync_token: Some(resp.new_sync_token),
                ctag,
            });
            if inc && resp.changed.is_empty() && resp.deleted.is_empty() {
                return Ok(batch);
            }
            batch.mode = if inc {
                DeltaMode::Incremental
            } else {
                DeltaMode::FullSnapshot
            };
            let hrefs = resp
                .changed
                .into_iter()
                .filter(|r| !r.resource_type.is_collection)
                .map(|r| r.href)
                .collect();
            (hrefs, resp.deleted)
        } else {
            let ctag = fetch_prop(&client, &col, &GETCTAG).await?;
            batch.next_cursor = Some(SyncCursor::CalDav {
                sync_token: None,
                ctag: ctag.clone(),
            });
            if let (Some(p), Some(c)) = (prev_ctag, ctag.as_deref())
                && !c.is_empty()
                && p == c
            {
                return Ok(batch);
            }
            let listed = client
                .request(ListResources::new(&col))
                .await
                .map_err(|e| classify_err(e).0)?;
            let known: HashMap<&str, Option<&str>> = self
                .known_resources
                .iter()
                .map(|r| (r.href.as_str(), r.etag.as_deref()))
                .collect();
            let (mut seen, mut changed) = (HashSet::new(), Vec::new());
            for r in listed
                .resources
                .into_iter()
                .filter(|r| !r.resource_type.is_collection)
            {
                if !known
                    .get(r.href.as_str())
                    .is_some_and(|k| k.is_some() && *k == r.etag.as_deref())
                {
                    changed.push(r.href.clone());
                }
                seen.insert(r.href);
            }
            let deleted = known
                .keys()
                .filter(|h| !seen.contains(**h))
                .map(|h| (*h).to_string())
                .collect();
            batch.mode = if self.known_resources.is_empty() {
                DeltaMode::FullSnapshot
            } else {
                DeltaMode::Incremental
            };
            (changed, deleted)
        };

        let (upserts, item_errors) = self
            .fetch_hrefs(&client, &col, &changed_hrefs, &ctx.default_timezone)
            .await?;
        batch.not_modified = false;
        batch.upserts = upserts;
        batch.deletions = self.resolve_deleted(&deleted_hrefs);
        batch.item_errors = item_errors;
        Ok(batch)
    }

    async fn fetch_hrefs(
        &self,
        client: &DavClient,
        col: &str,
        hrefs: &[String],
        tz: &str,
    ) -> Result<(Vec<CanonicalEvent>, Vec<ItemParseError>), SyncError> {
        let (mut upserts, mut errs) = (Vec::new(), Vec::new());
        for chunk in hrefs.chunks(50) {
            let resp = client
                .request(GetCalendarResources::new(col).with_hrefs(chunk))
                .await
                .map_err(|e| classify_err(e).0)?;
            for res in resp.resources {
                let err_msg = match res.content {
                    Ok(c) => match parse_ics_feed_tolerant(&c.data, tz, "caldav") {
                        Ok(p) => {
                            errs.extend(p.item_errors);
                            upserts.extend(p.events.into_iter().map(|mut ev| {
                                ev.remote_href = Some(res.href.clone());
                                ev.remote_etag = Some(c.etag.clone());
                                ev
                            }));
                            None
                        }
                        Err(e) => Some(format!("parse '{}': {e}", res.href)),
                    },
                    Err(StatusCode::NOT_FOUND) => None,
                    Err(s) => Some(format!("HTTP {s} for '{}'", res.href)),
                };
                if let Some(reason) = err_msg {
                    errs.push(ItemParseError {
                        external_uid: uid_from_href(&res.href),
                        recurrence_id: None,
                        reason,
                    });
                }
            }
        }
        Ok((upserts, errs))
    }

    fn resolve_deleted(&self, deleted_hrefs: &[String]) -> Vec<DeletedEventKey> {
        let mut keys = Vec::new();
        for href in deleted_hrefs {
            let n = keys.len();
            keys.extend(
                self.known_resources
                    .iter()
                    .filter(|k| k.href == *href)
                    .map(|k| DeletedEventKey {
                        external_uid: k.external_uid.clone(),
                        recurrence_id: k.recurrence_id.clone(),
                    }),
            );
            if keys.len() == n
                && let Some(external_uid) = uid_from_href(href)
            {
                keys.push(DeletedEventKey {
                    external_uid,
                    recurrence_id: None,
                });
            }
        }
        keys
    }

    async fn upsert_impl(
        &self,
        ctx: &ConnectorCtx,
        ev: &CanonicalEvent,
    ) -> Result<RemoteWriteReceipt, SyncError> {
        let cal_url = validate_caldav_url(&ctx.primary_url, ctx.allow_private_network)?;
        let client = self.build_client(&cal_url, ctx.allow_private_network)?;
        let href = non_empty(ev.remote_href.as_deref())
            .map(str::to_string)
            .unwrap_or_else(|| build_href(cal_url.path(), &ev.external_uid));
        let (body, ct) = (
            serialize_canonical_event_ics(ev),
            "text/calendar; charset=utf-8",
        );
        let res = match non_empty(ev.remote_etag.as_deref()) {
            Some(etag) => {
                client
                    .request(PutResource::new(&href).update(body, ct, etag))
                    .await
            }
            None => {
                client
                    .request(PutResource::new(&href).create(body, ct))
                    .await
            }
        };
        let r = map_write_err(res, ev.remote_etag.clone())?;
        Ok(RemoteWriteReceipt {
            external_uid: ev.external_uid.clone(),
            remote_href: Some(href),
            remote_etag: r.etag,
        })
    }

    async fn delete_impl(
        &self,
        ctx: &ConnectorCtx,
        href_or_id: &str,
        etag: Option<&str>,
    ) -> Result<(), SyncError> {
        let cal_url = validate_caldav_url(&ctx.primary_url, ctx.allow_private_network)?;
        let client = self.build_client(&cal_url, ctx.allow_private_network)?;
        let Some(tag) = non_empty(etag) else {
            return Err(SyncError::Conflict { remote_etag: None });
        };
        let href = if href_or_id.starts_with('/') {
            href_or_id.to_string()
        } else {
            build_href(cal_url.path(), href_or_id)
        };
        match client.request(Delete::new(&href).with_etag(tag)).await {
            Ok(_) | Err(WebDavError::BadStatusCode(StatusCode::NOT_FOUND)) => Ok(()),
            err => map_write_err(err, Some(tag.to_string())).map(|_| ()),
        }
    }
}

impl CalendarConnector for CalDavConnector {
    fn kind(&self) -> &'static str {
        "caldav"
    }
    fn capabilities(&self) -> ConnectorCaps {
        ConnectorCaps::PULL_FULL | ConnectorCaps::PULL_DELTA | ConnectorCaps::WRITE_EVENTS
    }
    fn discover_calendars<'a>(
        &'a self,
        ctx: &'a ConnectorCtx,
    ) -> BoxFuture<'a, Result<Vec<RemoteCalendar>, SyncError>> {
        Box::pin(self.discover_impl(ctx))
    }
    fn pull_changes<'a>(
        &'a self,
        ctx: &'a ConnectorCtx,
        cursor: Option<&'a SyncCursor>,
    ) -> BoxFuture<'a, Result<DeltaBatch, SyncError>> {
        Box::pin(self.pull_impl(ctx, cursor))
    }
    fn upsert_event<'a>(
        &'a self,
        ctx: &'a ConnectorCtx,
        ev: &'a CanonicalEvent,
    ) -> BoxFuture<'a, Result<RemoteWriteReceipt, SyncError>> {
        Box::pin(self.upsert_impl(ctx, ev))
    }
    fn delete_event<'a>(
        &'a self,
        ctx: &'a ConnectorCtx,
        href_or_id: &'a str,
        etag: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), SyncError>> {
        Box::pin(self.delete_impl(ctx, href_or_id, etag))
    }
}

/// Serializes a [`CanonicalEvent`] into RFC 5545 `VCALENDAR` with `X-FDBASE-SYNC-ORIGIN`.
#[must_use]
pub fn serialize_canonical_event_ics(ev: &CanonicalEvent) -> String {
    let esc = |s: &str| {
        s.replace('\\', "\\\\")
            .replace(';', "\\;")
            .replace(',', "\\,")
            .replace('\n', "\\n")
            .replace('\r', "")
    };
    let utc = |d: DateTime<Utc>| d.format("%Y%m%dT%H%M%SZ");
    let mut out = format!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//FDBase//CalendarSync//EN\r\nBEGIN:VEVENT\r\nUID:{}\r\nDTSTAMP:{}\r\n",
        esc(&ev.external_uid),
        utc(Utc::now())
    );
    if let Some(r) = non_empty(ev.recurrence_id.as_deref()) {
        write_stamp(&mut out, "RECURRENCE-ID", r);
    }
    if ev.all_day {
        let s = ev.starts_at.date_naive();
        let e = ev.ends_at.date_naive().max(s + chrono::Duration::days(1));
        let _ = write!(
            out,
            "DTSTART;VALUE=DATE:{}\r\nDTEND;VALUE=DATE:{}\r\n",
            s.format("%Y%m%d"),
            e.format("%Y%m%d")
        );
    } else {
        let _ = write!(
            out,
            "DTSTART:{}\r\nDTEND:{}\r\n",
            utc(ev.starts_at),
            utc(ev.ends_at)
        );
    }
    let _ = write!(
        out,
        "SUMMARY:{}\r\nSTATUS:{}\r\nTRANSP:{}\r\n",
        esc(&ev.title),
        ev.status.as_str().to_ascii_uppercase(),
        ev.transparency.as_str().to_ascii_uppercase()
    );
    for (k, v) in [
        ("DESCRIPTION", ev.description.as_str()),
        ("LOCATION", ev.location.as_str()),
    ] {
        if !v.is_empty() {
            let _ = write!(out, "{k}:{}\r\n", esc(v));
        }
    }
    if let Some(r) = non_empty(ev.rrule.as_deref()) {
        let _ = write!(out, "RRULE:{r}\r\n");
    }
    for ex in &ev.exdates {
        write_stamp(&mut out, "EXDATE", ex.trim());
    }
    for a in ev.attendees.iter().filter_map(|s| non_empty(Some(s))) {
        let p = if a.to_ascii_lowercase().starts_with("mailto:") {
            ""
        } else {
            "mailto:"
        };
        let _ = write!(out, "ATTENDEE:{p}{a}\r\n");
    }
    for u in ev.linked_uris.iter().filter_map(|s| non_empty(Some(s))) {
        let _ = write!(out, "X-FDBASE-LINKED-URI:{}\r\n", esc(u));
    }
    let orig = non_empty(ev.sync_origin.as_deref()).unwrap_or("fdbase");
    let _ = write!(
        out,
        "{FDBASE_SYNC_ORIGIN_PROP}:{}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
        esc(orig)
    );
    out
}

fn non_empty(s: Option<&str>) -> Option<&str> {
    s.map(str::trim).filter(|v| !v.is_empty())
}

async fn fetch_prop(
    client: &DavClient,
    href: &str,
    prop: &PropertyName,
) -> Result<Option<String>, SyncError> {
    let val = non_fatal(client.request(GetProperty::new(href, prop)).await)?.and_then(|r| r.value);
    Ok(val.map(|v| v.trim().to_string()).filter(|v| !v.is_empty()))
}

fn write_stamp(out: &mut String, prop: &str, raw: &str) {
    if raw.len() == 10
        && let Ok(d) = NaiveDate::parse_from_str(raw, "%Y-%m-%d")
    {
        let _ = write!(out, "{prop};VALUE=DATE:{}\r\n", d.format("%Y%m%d"));
    } else if let Ok(dt) = DateTime::parse_from_rfc3339(raw) {
        let _ = write!(
            out,
            "{prop}:{}\r\n",
            dt.with_timezone(&Utc).format("%Y%m%dT%H%M%SZ")
        );
    }
}

fn is_invalid_token(err: &DavErr, had_token: bool) -> bool {
    matches!(err, WebDavError::PreconditionFailed(p) if *p.name() == names::VALID_SYNC_TOKEN)
        || (had_token && matches!(err, WebDavError::BadStatusCode(StatusCode::CONFLICT)))
}

fn non_fatal<T>(res: Result<T, DavErr>) -> Result<Option<T>, SyncError> {
    match res {
        Ok(v) => Ok(Some(v)),
        Err(e) => match classify_err(e) {
            (err, true) => Err(err),
            (_, false) => Ok(None),
        },
    }
}

fn map_write_err<T>(res: Result<T, DavErr>, remote_etag: Option<String>) -> Result<T, SyncError> {
    res.map_err(|e| match e {
        WebDavError::BadStatusCode(StatusCode::PRECONDITION_FAILED)
        | WebDavError::PreconditionFailed(_) => SyncError::Conflict { remote_etag },
        other => classify_err(other).0,
    })
}

fn classify_err(err: DavErr) -> (SyncError, bool) {
    match err {
        WebDavError::Request(RequestError::Client(HttpErr::Blocked(m))) => {
            (SyncError::SecurityBlocked(m), true)
        }
        WebDavError::BadStatusCode(StatusCode::UNAUTHORIZED) => {
            (SyncError::AuthRevoked("CalDAV 401".into()), true)
        }
        WebDavError::BadStatusCode(StatusCode::TOO_MANY_REQUESTS) => {
            (SyncError::RateLimited(Duration::from_secs(60)), true)
        }
        WebDavError::BadStatusCode(StatusCode::SERVICE_UNAVAILABLE) => {
            (SyncError::RateLimited(Duration::from_secs(30)), true)
        }
        WebDavError::Request(e) => (SyncError::Network(e.to_string()), true),
        WebDavError::BadStatusCode(StatusCode::FORBIDDEN) => {
            (SyncError::AuthRevoked("CalDAV 403".into()), false)
        }
        WebDavError::BadStatusCode(StatusCode::PRECONDITION_FAILED)
        | WebDavError::PreconditionFailed(_) => (SyncError::Conflict { remote_etag: None }, false),
        WebDavError::BadStatusCode(s) => (SyncError::Network(format!("CalDAV HTTP {s}")), false),
        other => (SyncError::Parse(format!("CalDAV: {other}")), false),
    }
}

fn resolve_url(base: &Uri, href: &str) -> Result<String, SyncError> {
    if href.starts_with("http://") || href.starts_with("https://") {
        return Ok(href.to_string());
    }
    Url::parse(&base.to_string())
        .and_then(|b| b.join(href))
        .map(Into::into)
        .map_err(|e| SyncError::Parse(format!("invalid href '{href}': {e}")))
}

fn tail_seg(href: &str) -> Option<&str> {
    href.trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
}

fn uid_from_href(href: &str) -> Option<String> {
    let seg = tail_seg(href)?;
    non_empty(Some(seg.strip_suffix(".ics").unwrap_or(seg))).map(str::to_string)
}

fn build_href(col: &str, uid: &str) -> String {
    let safe: String = uid
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "-_.@".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let suf = if safe.ends_with(".ics") { "" } else { ".ics" };
    format!("{}/{safe}{suf}", col.trim_end_matches('/'))
}

#[cfg(test)]
#[path = "caldav_test.rs"]
mod tests;
