//! Integration tests for [`crate::caldav::CalDavConnector`] against a local mock CalDAV server.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use chrono::{TimeZone, Utc};
use fdbase_proto::dto::calendar::CalendarEventTransparency;
use fdbase_proto::{CalendarEventStatus, CalendarId};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::*;

struct MockReq {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: String,
}

struct MockResp {
    status: u16,
    reason: &'static str,
    headers: Vec<(&'static str, String)>,
    body: String,
}

impl MockResp {
    fn xml(status: u16, reason: &'static str, body: impl Into<String>) -> Self {
        Self {
            status,
            reason,
            headers: vec![("Content-Type", "application/xml; charset=utf-8".to_string())],
            body: body.into(),
        }
    }

    fn empty(status: u16, reason: &'static str) -> Self {
        Self {
            status,
            reason,
            headers: Vec::new(),
            body: String::new(),
        }
    }
}

async fn spawn_mock_caldav<F>(
    handler: F,
) -> Result<(String, tokio::task::JoinHandle<()>), Box<dyn std::error::Error + Send + Sync>>
where
    F: Fn(MockReq) -> MockResp + Send + Sync + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let handler = Arc::new(handler);

    let join = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let handler = Arc::clone(&handler);
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                let header_end = loop {
                    let Ok(n) = stream.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos;
                    }
                };

                let header_str = String::from_utf8_lossy(&raw[..header_end]).to_string();
                let mut lines = header_str.split("\r\n");
                let req_line = lines.next().unwrap_or("");
                let mut parts = req_line.split_whitespace();
                let method = parts.next().unwrap_or("GET").to_string();
                let path = parts.next().unwrap_or("/").to_string();

                let mut headers = HashMap::new();
                for line in lines {
                    if let Some((k, v)) = line.split_once(':') {
                        headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
                    }
                }

                let content_len: usize = headers
                    .get("content-length")
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0);
                let mut body_bytes = raw[header_end + 4..].to_vec();
                while body_bytes.len() < content_len {
                    let Ok(n) = stream.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        break;
                    }
                    body_bytes.extend_from_slice(&buf[..n]);
                }
                let body =
                    String::from_utf8_lossy(&body_bytes[..content_len.min(body_bytes.len())])
                        .to_string();

                let resp = handler(MockReq {
                    method,
                    path,
                    headers,
                    body,
                });

                let mut out = format!(
                    "HTTP/1.1 {} {}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    resp.status,
                    resp.reason,
                    resp.body.len()
                );
                for (k, v) in resp.headers {
                    out.push_str(&format!("{k}: {v}\r\n"));
                }
                out.push_str("\r\n");
                out.push_str(&resp.body);
                let _ = stream.write_all(out.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });

    Ok((format!("http://{addr}"), join))
}

fn make_ctx(url: String, allow_private: bool) -> ConnectorCtx {
    ConnectorCtx {
        calendar_id: CalendarId::new(),
        primary_url: url,
        fallback_urls: Vec::new(),
        default_timezone: "UTC".to_string(),
        allow_private_network: allow_private,
    }
}

fn sample_ics_master_and_override() -> &'static str {
    concat!(
        "BEGIN:VCALENDAR\r\n",
        "VERSION:2.0\r\n",
        "BEGIN:VEVENT\r\n",
        "UID:evt-series-1\r\n",
        "DTSTART:20260601T090000Z\r\n",
        "DTEND:20260601T100000Z\r\n",
        "RRULE:FREQ=DAILY;COUNT=3\r\n",
        "SUMMARY:Standup\r\n",
        "END:VEVENT\r\n",
        "BEGIN:VEVENT\r\n",
        "UID:evt-series-1\r\n",
        "RECURRENCE-ID:20260602T090000Z\r\n",
        "DTSTART:20260602T110000Z\r\n",
        "DTEND:20260602T120000Z\r\n",
        "SUMMARY:Standup (Moved)\r\n",
        "END:VEVENT\r\n",
        "END:VCALENDAR\r\n"
    )
}

#[test]
fn credentials_debug_redacts_password() {
    let creds = CalDavCredentials::new("alice@example.com", "super-secret-pass");
    let rendered = format!("{creds:?}");
    assert!(rendered.contains("alice@example.com"));
    assert!(rendered.contains("REDACTED"));
    assert!(!rendered.contains("super-secret-pass"));
}

#[tokio::test]
async fn caldav_discover_follows_well_known_and_filters_vevent_calendars()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let expected_auth = format!("Basic {}", B64.encode("alice@example.com:app-pass-123"));
    let auth_check = expected_auth.clone();

    let (base, server) = spawn_mock_caldav(move |req| {
        if req.headers.get("authorization").map(String::as_str) != Some(auth_check.as_str()) {
            return MockResp::empty(401, "Unauthorized");
        }
        match (req.method.as_str(), req.path.as_str()) {
            ("OPTIONS", "/") => MockResp::empty(404, "Not Found"),
            ("GET", "/.well-known/caldav") => MockResp {
                status: 301,
                reason: "Moved Permanently",
                headers: vec![("Location", "/dav/".to_string())],
                body: String::new(),
            },
            ("GET", "/dav/") => MockResp::empty(200, "OK"),
            ("PROPFIND", "/dav/") if req.body.contains("current-user-principal") => MockResp::xml(
                207,
                "Multi-Status",
                r#"<?xml version="1.0"?>
                <D:multistatus xmlns:D="DAV:">
                  <D:response>
                    <D:href>/dav/</D:href>
                    <D:propstat>
                      <D:prop>
                        <D:current-user-principal><D:href>/dav/principals/alice/</D:href></D:current-user-principal>
                      </D:prop>
                      <D:status>HTTP/1.1 200 OK</D:status>
                    </D:propstat>
                  </D:response>
                </D:multistatus>"#,
            ),
            ("PROPFIND", "/dav/principals/alice/") if req.body.contains("calendar-home-set") => {
                MockResp::xml(
                    207,
                    "Multi-Status",
                    r#"<?xml version="1.0"?>
                    <D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
                      <D:response>
                        <D:href>/dav/principals/alice/</D:href>
                        <D:propstat>
                          <D:prop>
                            <C:calendar-home-set><D:href>/dav/calendars/alice/</D:href></C:calendar-home-set>
                          </D:prop>
                          <D:status>HTTP/1.1 200 OK</D:status>
                        </D:propstat>
                      </D:response>
                    </D:multistatus>"#,
                )
            }
            ("PROPFIND", "/dav/calendars/alice/") => MockResp::xml(
                207,
                "Multi-Status",
                r##"<?xml version="1.0"?>
                <D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:A="http://apple.com/ns/ical/">
                  <D:response>
                    <D:href>/dav/calendars/alice/work/</D:href>
                    <D:propstat>
                      <D:prop>
                        <D:resourcetype><D:collection/><C:calendar/></D:resourcetype>
                        <D:displayname>Work Calendar</D:displayname>
                        <A:calendar-color>#2563eb</A:calendar-color>
                        <C:calendar-description>Engineering schedule</C:calendar-description>
                      </D:prop>
                      <D:status>HTTP/1.1 200 OK</D:status>
                    </D:propstat>
                  </D:response>
                  <D:response>
                    <D:href>/dav/calendars/alice/tasks/</D:href>
                    <D:propstat>
                      <D:prop>
                        <D:resourcetype><D:collection/><C:calendar/></D:resourcetype>
                        <D:displayname>Tasks Only</D:displayname>
                      </D:prop>
                      <D:status>HTTP/1.1 200 OK</D:status>
                    </D:propstat>
                  </D:response>
                </D:multistatus>"##,
            ),
            ("PROPFIND", "/dav/calendars/alice/work/")
                if req.body.contains("supported-calendar-component-set") =>
            {
                MockResp::xml(
                    207,
                    "Multi-Status",
                    r#"<?xml version="1.0"?>
                    <D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
                      <D:response>
                        <D:href>/dav/calendars/alice/work/</D:href>
                        <D:propstat>
                          <D:prop>
                            <C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>
                          </D:prop>
                          <D:status>HTTP/1.1 200 OK</D:status>
                        </D:propstat>
                      </D:response>
                    </D:multistatus>"#,
                )
            }
            ("PROPFIND", "/dav/calendars/alice/tasks/")
                if req.body.contains("supported-calendar-component-set") =>
            {
                MockResp::xml(
                    207,
                    "Multi-Status",
                    r#"<?xml version="1.0"?>
                    <D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
                      <D:response>
                        <D:href>/dav/calendars/alice/tasks/</D:href>
                        <D:propstat>
                          <D:prop>
                            <C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set>
                          </D:prop>
                          <D:status>HTTP/1.1 200 OK</D:status>
                        </D:propstat>
                      </D:response>
                    </D:multistatus>"#,
                )
            }
            _ => MockResp::empty(404, "Not Found"),
        }
    })
    .await?;

    let connector =
        CalDavConnector::new(CalDavCredentials::new("alice@example.com", "app-pass-123"));
    let calendars = connector
        .discover_calendars(&make_ctx(base.clone(), true))
        .await?;
    assert_eq!(calendars.len(), 1);
    assert_eq!(calendars[0].name, "Work Calendar");
    assert_eq!(calendars[0].description, "Engineering schedule");
    assert_eq!(calendars[0].color.as_deref(), Some("#2563eb"));
    assert!(calendars[0].read_only);
    assert_eq!(
        calendars[0].external_calendar_id,
        format!("{base}/dav/calendars/alice/work/")
    );

    server.abort();
    Ok(())
}

#[tokio::test]
async fn caldav_sync_collection_incremental_valid_sync_token_reset_and_deletions()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let sync_calls = Arc::new(AtomicUsize::new(0));
    let sync_calls_srv = Arc::clone(&sync_calls);

    let (base, server) = spawn_mock_caldav(move |req| match (req.method.as_str(), req.path.as_str())
    {
        ("REPORT", "/cal/") if req.body.contains("sync-collection") => {
            sync_calls_srv.fetch_add(1, Ordering::SeqCst);
            if req.body.contains("<D:sync-token>tok-expired</D:sync-token>") {
                return MockResp::xml(
                    403,
                    "Forbidden",
                    r#"<?xml version="1.0"?><D:error xmlns:D="DAV:"><D:valid-sync-token/></D:error>"#,
                );
            }
            if req.body.contains("<D:sync-token>tok-1</D:sync-token>") {
                return MockResp::xml(
                    207,
                    "Multi-Status",
                    r#"<?xml version="1.0"?>
                    <D:multistatus xmlns:D="DAV:">
                      <D:response>
                        <D:href>/cal/deleted.ics</D:href>
                        <D:status>HTTP/1.1 404 Not Found</D:status>
                      </D:response>
                      <D:sync-token>tok-2</D:sync-token>
                    </D:multistatus>"#,
                );
            }
            if req.body.contains("<D:sync-token>tok-2</D:sync-token>") {
                return MockResp::xml(
                    207,
                    "Multi-Status",
                    r#"<?xml version="1.0"?>
                    <D:multistatus xmlns:D="DAV:">
                      <D:sync-token>tok-2</D:sync-token>
                    </D:multistatus>"#,
                );
            }
            MockResp::xml(
                207,
                "Multi-Status",
                r#"<?xml version="1.0"?>
                <D:multistatus xmlns:D="DAV:">
                  <D:response>
                    <D:href>/cal/series.ics</D:href>
                    <D:propstat>
                      <D:prop><D:getetag>"etag-series-1"</D:getetag></D:prop>
                      <D:status>HTTP/1.1 200 OK</D:status>
                    </D:propstat>
                  </D:response>
                  <D:sync-token>tok-1</D:sync-token>
                </D:multistatus>"#,
            )
        }
        ("REPORT", "/cal/") if req.body.contains("calendar-multiget") => {
            let ics = sample_ics_master_and_override();
            MockResp::xml(
                207,
                "Multi-Status",
                format!(
                    r#"<?xml version="1.0"?>
                    <D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
                      <D:response>
                        <D:href>/cal/series.ics</D:href>
                        <D:propstat>
                          <D:prop>
                            <D:getetag>"etag-series-1"</D:getetag>
                            <C:calendar-data>{ics}</C:calendar-data>
                          </D:prop>
                          <D:status>HTTP/1.1 200 OK</D:status>
                        </D:propstat>
                      </D:response>
                    </D:multistatus>"#
                ),
            )
        }
        ("PROPFIND", "/cal/") if req.body.contains("getctag") => MockResp::xml(
            207,
            "Multi-Status",
            r#"<?xml version="1.0"?>
            <D:multistatus xmlns:D="DAV:" xmlns:CS="http://calendarserver.org/ns/">
              <D:response>
                <D:href>/cal/</D:href>
                <D:propstat>
                  <D:prop><CS:getctag>ctag-100</CS:getctag></D:prop>
                  <D:status>HTTP/1.1 200 OK</D:status>
                </D:propstat>
              </D:response>
            </D:multistatus>"#,
        ),
        _ => MockResp::empty(404, "Not Found"),
    })
    .await?;

    let cal_url = format!("{base}/cal/");
    let ctx = make_ctx(cal_url, true);

    // 1. Stale sync-token -> 403 DAV:valid-sync-token -> auto-reset to full sync.
    let connector = CalDavConnector::new(CalDavCredentials::new("u", "p"));
    let expired_cursor = SyncCursor::CalDav {
        sync_token: Some("tok-expired".to_string()),
        ctag: None,
    };
    let full_batch = connector.pull_changes(&ctx, Some(&expired_cursor)).await?;
    assert_eq!(full_batch.mode, DeltaMode::FullSnapshot);
    assert!(!full_batch.not_modified);
    assert_eq!(full_batch.upserts.len(), 2);
    assert_eq!(
        full_batch.upserts[0].remote_href.as_deref(),
        Some("/cal/series.ics")
    );
    assert_eq!(
        full_batch.upserts[0].remote_etag.as_deref(),
        Some("\"etag-series-1\"")
    );
    assert_eq!(
        full_batch.upserts[1].recurrence_id.as_deref(),
        Some("2026-06-02T09:00:00Z")
    );
    assert_eq!(
        full_batch.next_cursor,
        Some(SyncCursor::CalDav {
            sync_token: Some("tok-1".to_string()),
            ctag: Some("ctag-100".to_string()),
        })
    );
    assert_eq!(sync_calls.load(Ordering::SeqCst), 2);

    // 2. Incremental pull with tok-1 -> deletion tombstone mapped via known_resources.
    let known = vec![CalDavKnownResource {
        href: "/cal/deleted.ics".to_string(),
        etag: Some("\"etag-old\"".to_string()),
        external_uid: "uid-removed-42".to_string(),
        recurrence_id: None,
    }];
    let inc_connector =
        CalDavConnector::with_known_resources(CalDavCredentials::new("u", "p"), known);
    let inc_batch = inc_connector
        .pull_changes(&ctx, full_batch.next_cursor.as_ref())
        .await?;
    assert_eq!(inc_batch.mode, DeltaMode::Incremental);
    assert!(!inc_batch.not_modified);
    assert!(inc_batch.upserts.is_empty());
    assert_eq!(
        inc_batch.deletions,
        vec![DeletedEventKey {
            external_uid: "uid-removed-42".to_string(),
            recurrence_id: None,
        }]
    );

    // 3. Incremental pull with tok-2 -> no changes -> not_modified = true.
    let noop_batch = inc_connector
        .pull_changes(&ctx, inc_batch.next_cursor.as_ref())
        .await?;
    assert!(noop_batch.not_modified);

    server.abort();
    Ok(())
}

#[tokio::test]
async fn caldav_gracefully_degrades_to_getctag_and_etag_diff_when_sync_collection_unsupported()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let multiget_calls = Arc::new(AtomicUsize::new(0));
    let multiget_calls_srv = Arc::clone(&multiget_calls);

    let (base, server) =
        spawn_mock_caldav(move |req| match (req.method.as_str(), req.path.as_str()) {
            ("REPORT", "/legacy/") if req.body.contains("sync-collection") => {
                MockResp::empty(501, "Not Implemented")
            }
            ("PROPFIND", "/legacy/") if req.body.contains("getctag") => MockResp::xml(
                207,
                "Multi-Status",
                r#"<?xml version="1.0"?>
                <D:multistatus xmlns:D="DAV:" xmlns:CS="http://calendarserver.org/ns/">
                  <D:response>
                    <D:href>/legacy/</D:href>
                    <D:propstat>
                      <D:prop><CS:getctag>ctag-v2</CS:getctag></D:prop>
                      <D:status>HTTP/1.1 200 OK</D:status>
                    </D:propstat>
                  </D:response>
                </D:multistatus>"#,
            ),
            ("PROPFIND", "/legacy/") => MockResp::xml(
                207,
                "Multi-Status",
                r#"<?xml version="1.0"?>
                <D:multistatus xmlns:D="DAV:">
                  <D:response>
                    <D:href>/legacy/</D:href>
                    <D:propstat>
                      <D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>
                      <D:status>HTTP/1.1 200 OK</D:status>
                    </D:propstat>
                  </D:response>
                  <D:response>
                    <D:href>/legacy/unchanged.ics</D:href>
                    <D:propstat>
                      <D:prop>
                        <D:getetag>"e-same"</D:getetag>
                        <D:getcontenttype>text/calendar</D:getcontenttype>
                        <D:resourcetype/>
                      </D:prop>
                      <D:status>HTTP/1.1 200 OK</D:status>
                    </D:propstat>
                  </D:response>
                  <D:response>
                    <D:href>/legacy/updated.ics</D:href>
                    <D:propstat>
                      <D:prop>
                        <D:getetag>"e-new"</D:getetag>
                        <D:getcontenttype>text/calendar</D:getcontenttype>
                        <D:resourcetype/>
                      </D:prop>
                      <D:status>HTTP/1.1 200 OK</D:status>
                    </D:propstat>
                  </D:response>
                </D:multistatus>"#,
            ),
            ("REPORT", "/legacy/") if req.body.contains("calendar-multiget") => {
                multiget_calls_srv.fetch_add(1, Ordering::SeqCst);
                assert!(req.body.contains("/legacy/updated.ics"));
                assert!(!req.body.contains("/legacy/unchanged.ics"));
                MockResp::xml(
                    207,
                    "Multi-Status",
                    r#"<?xml version="1.0"?>
                    <D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
                      <D:response>
                        <D:href>/legacy/updated.ics</D:href>
                        <D:propstat>
                          <D:prop>
                            <D:getetag>"e-new"</D:getetag>
                            <C:calendar-data>BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:uid-updated
DTSTART:20260701T080000Z
DTEND:20260701T090000Z
SUMMARY:Updated Via CTag
END:VEVENT
END:VCALENDAR
</C:calendar-data>
                          </D:prop>
                          <D:status>HTTP/1.1 200 OK</D:status>
                        </D:propstat>
                      </D:response>
                    </D:multistatus>"#,
                )
            }
            _ => MockResp::empty(404, "Not Found"),
        })
        .await?;

    let ctx = make_ctx(format!("{base}/legacy/"), true);
    let known = vec![
        CalDavKnownResource {
            href: "/legacy/unchanged.ics".to_string(),
            etag: Some("\"e-same\"".to_string()),
            external_uid: "uid-unchanged".to_string(),
            recurrence_id: None,
        },
        CalDavKnownResource {
            href: "/legacy/updated.ics".to_string(),
            etag: Some("\"e-old\"".to_string()),
            external_uid: "uid-updated".to_string(),
            recurrence_id: None,
        },
        CalDavKnownResource {
            href: "/legacy/vanished.ics".to_string(),
            etag: Some("\"e-gone\"".to_string()),
            external_uid: "uid-vanished".to_string(),
            recurrence_id: None,
        },
    ];
    let connector = CalDavConnector::with_known_resources(CalDavCredentials::new("u", "p"), known);

    // 1. Matching ctag -> immediate not_modified without touching multiget.
    let same_cursor = SyncCursor::CalDav {
        sync_token: None,
        ctag: Some("ctag-v2".to_string()),
    };
    let noop = connector.pull_changes(&ctx, Some(&same_cursor)).await?;
    assert!(noop.not_modified);
    assert_eq!(multiget_calls.load(Ordering::SeqCst), 0);

    // 2. Changed ctag -> fetches ONLY updated.ics and tombstones vanished.ics.
    let old_cursor = SyncCursor::CalDav {
        sync_token: None,
        ctag: Some("ctag-v1".to_string()),
    };
    let delta = connector.pull_changes(&ctx, Some(&old_cursor)).await?;
    assert_eq!(delta.mode, DeltaMode::Incremental);
    assert!(!delta.not_modified);
    assert_eq!(multiget_calls.load(Ordering::SeqCst), 1);
    assert_eq!(delta.upserts.len(), 1);
    assert_eq!(delta.upserts[0].external_uid, "uid-updated");
    assert_eq!(delta.upserts[0].title, "Updated Via CTag");
    assert_eq!(
        delta.deletions,
        vec![DeletedEventKey {
            external_uid: "uid-vanished".to_string(),
            recurrence_id: None,
        }]
    );
    assert_eq!(
        delta.next_cursor,
        Some(SyncCursor::CalDav {
            sync_token: None,
            ctag: Some("ctag-v2".to_string()),
        })
    );

    server.abort();
    Ok(())
}

#[tokio::test]
async fn caldav_write_back_enforces_if_match_412_conflict_and_injects_sync_origin()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let (base, server) = spawn_mock_caldav(move |req| match req.method.as_str() {
        "PUT" => {
            if !req.body.contains("X-FDBASE-SYNC-ORIGIN:fdbase") {
                return MockResp::empty(400, "Bad Request");
            }
            if req.headers.get("if-none-match").map(String::as_str) == Some("*") {
                return MockResp {
                    status: 201,
                    reason: "Created",
                    headers: vec![("ETag", "\"etag-created\"".to_string())],
                    body: String::new(),
                };
            }
            if req.headers.get("if-match").map(String::as_str) == Some("\"etag-stale\"") {
                return MockResp::empty(412, "Precondition Failed");
            }
            MockResp {
                status: 204,
                reason: "No Content",
                headers: vec![("ETag", "\"etag-v2\"".to_string())],
                body: String::new(),
            }
        }
        "DELETE" => {
            if req.headers.get("if-match").map(String::as_str) == Some("\"etag-stale\"") {
                return MockResp::empty(412, "Precondition Failed");
            }
            if req.headers.get("if-match").map(String::as_str) == Some("\"etag-v2\"") {
                return MockResp::empty(204, "No Content");
            }
            MockResp::empty(412, "Precondition Failed")
        }
        _ => MockResp::empty(405, "Method Not Allowed"),
    })
    .await?;

    let ctx = make_ctx(format!("{base}/cal/"), true);
    let connector = CalDavConnector::new(CalDavCredentials::new("u", "p"));
    let starts_at = Utc
        .with_ymd_and_hms(2026, 8, 1, 10, 0, 0)
        .single()
        .ok_or("invalid start")?;
    let ends_at = Utc
        .with_ymd_and_hms(2026, 8, 1, 11, 0, 0)
        .single()
        .ok_or("invalid end")?;

    let mut ev = CanonicalEvent {
        external_uid: "write-test-1".to_string(),
        recurrence_id: None,
        title: "Design Review".to_string(),
        description: "Bidirectional sync".to_string(),
        location: "Room A".to_string(),
        starts_at,
        ends_at,
        all_day: false,
        timezone: "UTC".to_string(),
        rrule: None,
        status: CalendarEventStatus::Confirmed,
        transparency: CalendarEventTransparency::Opaque,
        exdates: Vec::new(),
        attendees: vec!["alice@example.com".to_string()],
        linked_uris: Vec::new(),
        remote_etag: None,
        remote_href: None,
        sync_origin: None,
        sequence: Some(0),
    };

    // 1. Create with If-None-Match: * + X-FDBASE-SYNC-ORIGIN:fdbase.
    let created = connector.upsert_event(&ctx, &ev).await?;
    assert_eq!(
        created.remote_href.as_deref(),
        Some("/cal/write-test-1.ics")
    );
    assert_eq!(created.remote_etag.as_deref(), Some("\"etag-created\""));

    // 2. Update with stale ETag -> 412 -> SyncError::Conflict.
    ev.remote_href = created.remote_href.clone();
    ev.remote_etag = Some("\"etag-stale\"".to_string());
    let conflict = connector.upsert_event(&ctx, &ev).await;
    assert!(matches!(conflict, Err(SyncError::Conflict { .. })));

    // 3. Delete without ETag -> refused with SyncError::Conflict.
    assert!(matches!(
        connector
            .delete_event(&ctx, "/cal/write-test-1.ics", None)
            .await,
        Err(SyncError::Conflict { .. })
    ));

    // 4. Delete with stale ETag -> 412 -> SyncError::Conflict.
    assert!(matches!(
        connector
            .delete_event(&ctx, "/cal/write-test-1.ics", Some("\"etag-stale\""))
            .await,
        Err(SyncError::Conflict { .. })
    ));

    // 5. Delete with matching ETag -> 204 OK.
    connector
        .delete_event(&ctx, "/cal/write-test-1.ics", Some("\"etag-v2\""))
        .await?;

    server.abort();
    Ok(())
}

#[tokio::test]
async fn caldav_blocks_ssrf_private_targets_and_well_known_imds_redirects()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let connector = CalDavConnector::new(CalDavCredentials::new("u", "p"));
    for blocked in [
        "http://127.0.0.1:8080/dav/",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.2/dav/",
        "caldav://localhost:5232/",
    ] {
        let err = connector
            .discover_calendars(&make_ctx(blocked.to_string(), false))
            .await;
        assert!(
            matches!(err, Err(SyncError::SecurityBlocked(_))),
            "expected SecurityBlocked for '{blocked}', got: {err:?}"
        );
    }

    // Even with allow_private = true, a .well-known/caldav redirect to cloud IMDS must be blocked.
    let (base, server) = spawn_mock_caldav(|req| match (req.method.as_str(), req.path.as_str()) {
        ("OPTIONS", "/") => MockResp::empty(404, "Not Found"),
        ("GET", "/.well-known/caldav") => MockResp {
            status: 302,
            reason: "Found",
            headers: vec![(
                "Location",
                "http://169.254.169.254/latest/meta-data/".to_string(),
            )],
            body: String::new(),
        },
        _ => MockResp::empty(404, "Not Found"),
    })
    .await?;

    let redirect_err = connector.discover_calendars(&make_ctx(base, true)).await;
    assert!(
        matches!(redirect_err, Err(SyncError::SecurityBlocked(_))),
        "expected .well-known IMDS redirect to be blocked, got: {redirect_err:?}"
    );

    server.abort();
    Ok(())
}
