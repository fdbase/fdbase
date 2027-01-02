//! Unit tests for CalDAV route request redaction and error mapping.

use fdbase_calendar_sync::SyncError;
use fdbase_proto::dto::calendar::{CalDavConnectRequest, CalDavDiscoverRequest};
use fdbase_proto::{AppError, SpaceId};

use super::*;

#[test]
fn caldav_request_debug_redacts_password_and_maps_errors() {
    let discover = CalDavDiscoverRequest {
        space_id: SpaceId::new(),
        server_url: "https://caldav.example.com".to_string(),
        username: "alice@example.com".to_string(),
        password: "plain-password-secret".to_string(),
        timezone: None,
    };
    let discover_dbg = format!("{discover:?}");
    assert!(discover_dbg.contains("REDACTED"));
    assert!(!discover_dbg.contains("plain-password-secret"));

    let connect = CalDavConnectRequest {
        space_id: SpaceId::new(),
        calendar_url: "https://caldav.example.com/dav/work/".to_string(),
        username: "alice@example.com".to_string(),
        password: "plain-password-secret".to_string(),
        name: "Work".to_string(),
        description: None,
        color: None,
        timezone: None,
        sync_interval_secs: None,
        allow_write: false,
    };
    let connect_dbg = format!("{connect:?}");
    assert!(connect_dbg.contains("REDACTED"));
    assert!(!connect_dbg.contains("plain-password-secret"));
    assert!(!connect.allow_write);

    assert!(matches!(
        map_caldav_sync_error(SyncError::SecurityBlocked("ssrf".into())),
        AppError::Forbidden(_)
    ));
    assert!(matches!(
        map_caldav_sync_error(SyncError::AuthRevoked("401".into())),
        AppError::Unauthorized(_)
    ));
    assert!(matches!(
        map_caldav_sync_error(SyncError::Conflict { remote_etag: None }),
        AppError::Conflict(_)
    ));
}
