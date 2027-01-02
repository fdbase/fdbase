//! Zero-IPC macOS native EventKit calendar bridge (`objc2-event-kit 0.3.2`).

use std::collections::HashMap;
use std::sync::Arc;

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use edge_core::ipc::{EdgeEvent, EdgeEventReplayRing};
use nsh_core::prelude::JsError;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

pub const MAX_EVENTKIT_WINDOW_DAYS: i64 = 4 * 366;
type EkErr = (String, String);

fn ek_err(code: &str, msg: impl Into<String>) -> EkErr {
    (code.to_string(), msg.into())
}
fn js_err(code: &str, msg: impl Into<String>) -> JsError {
    JsError::Error(msg.into()).with_code(code)
}
fn to_json(val: &impl Serialize) -> Result<String, JsError> {
    serde_json::to_string(val).map_err(|e| js_err("SERIALIZE_ERROR", e.to_string()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventKitAuthStatus {
    NotDetermined,
    Restricted,
    Denied,
    Authorized,
    WriteOnly,
    Unsupported,
}

impl EventKitAuthStatus {
    #[must_use]
    pub const fn is_read_authorized(self) -> bool {
        matches!(self, Self::Authorized)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventKitStatusResponse {
    pub status: EventKitAuthStatus,
    pub supported: bool,
    pub platform: String,
    pub authorized: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventKitRequestAccessResponse {
    pub granted: bool,
    pub status: EventKitAuthStatus,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventKitCalendarInfo {
    pub calendar_identifier: String,
    pub title: String,
    pub color_hex: Option<String>,
    pub source_title: String,
    pub allows_modify: bool,
    pub is_subscribed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventKitEventInfo {
    pub calendar_identifier: String,
    pub external_uid: String,
    pub recurrence_id: Option<String>,
    pub title: String,
    pub description: String,
    pub location: String,
    pub starts_at: String,
    pub ends_at: String,
    pub all_day: bool,
    pub timezone: String,
    pub status: String,
    pub transparency: String,
    pub attendees: Vec<String>,
    pub url: Option<String>,
    pub last_modified_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventKitPullWindowResponse {
    pub window_start: String,
    pub window_end: String,
    pub calendars: Vec<EventKitCalendarInfo>,
    pub events: Vec<EventKitEventInfo>,
}

pub fn parse_calendar_ids_filter(raw: Option<&str>) -> Result<Option<Vec<String>>, EkErr> {
    let Some(text) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let parsed: Vec<String> = if text.starts_with('[') {
        serde_json::from_str(text).map_err(|e| ek_err("INVALID_INPUT", e.to_string()))?
    } else {
        text.split(',').map(ToString::to_string).collect()
    };
    let mut out = Vec::new();
    for item in parsed {
        let t = item.trim();
        if !t.is_empty() && !out.iter().any(|x| x == t) {
            out.push(t.to_string());
        }
    }
    Ok((!out.is_empty()).then_some(out))
}

pub fn parse_window_bounds(
    start: &str,
    end: &str,
) -> Result<(DateTime<Utc>, DateTime<Utc>), EkErr> {
    let parse = |raw: &str| {
        DateTime::parse_from_rfc3339(raw.trim())
            .map(|dt| dt.with_timezone(&Utc))
            .map_err(|e| ek_err("INVALID_INPUT", e.to_string()))
    };
    let (s, e) = (parse(start)?, parse(end)?);
    if e <= s || e - s > Duration::days(MAX_EVENTKIT_WINDOW_DAYS) {
        return Err(ek_err("INVALID_INPUT", "invalid EventKit time window"));
    }
    Ok((s, e))
}

#[must_use]
pub fn rgba_components_to_hex(c: &[f64]) -> Option<String> {
    let (r, g, b) = match c.len() {
        0 => return None,
        1 | 2 => (c[0], c[0], c[0]),
        _ => (c[0], c[1], c[2]),
    };
    if !(r.is_finite() && g.is_finite() && b.is_finite()) {
        return None;
    }
    let u = |v: f64| (v.clamp(0.0, 1.0) * 255.0).round() as u8;
    Some(format!("#{:02x}{:02x}{:02x}", u(r), u(g), u(b)))
}

#[must_use]
pub fn resolve_event_identity(
    ext_id: Option<&str>,
    fallback: &str,
    starts_at: &str,
    occ: Option<&str>,
    recurring_or_detached: bool,
) -> (String, Option<String>) {
    let uid = ext_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback.trim())
        .into();
    let occ = occ.map(str::trim).filter(|s| !s.is_empty());
    let rid = if recurring_or_detached {
        Some(occ.unwrap_or(starts_at).into())
    } else {
        occ.filter(|o| *o != starts_at).map(Into::into)
    };
    (uid, rid)
}

pub fn disambiguate_duplicate_identities(events: &mut [EventKitEventInfo]) {
    let mut counts: HashMap<(String, String), usize> = HashMap::new();
    for ev in events.iter().filter(|e| e.recurrence_id.is_none()) {
        *counts
            .entry((ev.calendar_identifier.clone(), ev.external_uid.clone()))
            .or_insert(0) += 1;
    }
    for ev in events.iter_mut() {
        let key = (ev.calendar_identifier.clone(), ev.external_uid.clone());
        if ev.recurrence_id.is_none() && counts.get(&key).copied().unwrap_or(0) > 1 {
            ev.recurrence_id = Some(ev.starts_at.clone());
        }
    }
}

#[must_use]
pub fn normalize_attendee_value(url: Option<&str>, name: Option<&str>) -> Option<String> {
    if let Some(raw) = url.map(str::trim)
        && let Some(mail) = raw
            .strip_prefix("mailto:")
            .or_else(|| raw.strip_prefix("MAILTO:"))
            .map(str::trim)
        && !mail.is_empty()
    {
        return Some(mail.into());
    }
    name.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Into::into)
}

#[must_use]
pub fn normalize_event_bounds(
    s: DateTime<Utc>,
    e: DateTime<Utc>,
    all_day: bool,
) -> (DateTime<Utc>, DateTime<Utc>) {
    if e > s {
        (s, e)
    } else {
        (
            s,
            s + if all_day {
                Duration::days(1)
            } else {
                Duration::minutes(1)
            },
        )
    }
}

#[allow(dead_code)] // reason: used on macOS target
fn fmt_utc(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(SecondsFormat::Secs, true)
}

pub async fn status_json() -> Result<String, JsError> {
    to_json(&platform_impl::status())
}
pub async fn request_access_json() -> Result<String, JsError> {
    to_json(
        &platform_impl::request_access()
            .await
            .map_err(|(c, m)| js_err(&c, m))?,
    )
}
pub async fn list_calendars_json() -> Result<String, JsError> {
    to_json(
        &platform_impl::list_calendars()
            .await
            .map_err(|(c, m)| js_err(&c, m))?,
    )
}
pub async fn pull_window_json(
    cal_ids: Option<String>,
    start: String,
    end: String,
) -> Result<String, JsError> {
    let ids = parse_calendar_ids_filter(cal_ids.as_deref()).map_err(|(c, m)| js_err(&c, m))?;
    let (s, e) = parse_window_bounds(&start, &end).map_err(|(c, m)| js_err(&c, m))?;
    to_json(
        &platform_impl::pull_window(ids, s, e)
            .await
            .map_err(|(c, m)| js_err(&c, m))?,
    )
}

pub struct EventKitChangeObserverGuard {
    _inner: platform_impl::ObserverGuardInner,
}

#[must_use]
pub fn observe_store_changes(
    tx: broadcast::Sender<EdgeEvent>,
    replay: Arc<EdgeEventReplayRing>,
) -> EventKitChangeObserverGuard {
    EventKitChangeObserverGuard {
        _inner: platform_impl::register_store_changed_observer(tx, replay),
    }
}

#[cfg(target_os = "macos")]
mod platform_impl {
    use std::collections::{HashMap, HashSet};
    use std::ptr::NonNull;
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    use block2::RcBlock;
    use chrono::{DateTime, Utc};
    use edge_core::ipc::{EdgeEvent, EdgeEventReplayRing};
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, Bool, ProtocolObject};
    use objc2::sel;
    use objc2_core_graphics::{CGColor, CGColorRenderingIntent, CGColorSpace, kCGColorSpaceSRGB};
    use objc2_event_kit::{
        EKAuthorizationStatus, EKCalendar, EKEntityType, EKEvent, EKEventAvailability,
        EKEventStatus, EKEventStore, EKEventStoreChangedNotification,
    };
    use objc2_foundation::{
        NSArray, NSDate, NSError, NSNotification, NSNotificationCenter, NSObjectProtocol,
        NSTimeZone,
    };
    use tokio::sync::{broadcast, oneshot};

    use super::*;

    struct SendStore(Retained<EKEventStore>);
    // SAFETY: Serialized behind a process-wide `Mutex`.
    unsafe impl Send for SendStore {}

    fn with_store<F, R>(op: F) -> Result<R, EkErr>
    where
        F: FnOnce(&EKEventStore) -> Result<R, EkErr>,
    {
        static STORE: OnceLock<Mutex<Option<SendStore>>> = OnceLock::new();
        let mut g = STORE
            .get_or_init(|| Mutex::new(None))
            .lock()
            .map_err(|_| ek_err("EVENTKIT_LOCK", "poisoned"))?;
        // SAFETY: `EKEventStore::new` initializes the process-wide EventKit store.
        op(&g
            .get_or_insert_with(|| SendStore(unsafe { EKEventStore::new() }))
            .0)
    }

    fn auth_status() -> EventKitAuthStatus {
        // SAFETY: Class method inspecting TCC status without prompting.
        match unsafe { EKEventStore::authorizationStatusForEntityType(EKEntityType::Event) } {
            s if s == EKAuthorizationStatus::NotDetermined => EventKitAuthStatus::NotDetermined,
            s if s == EKAuthorizationStatus::Restricted => EventKitAuthStatus::Restricted,
            s if s == EKAuthorizationStatus::Denied => EventKitAuthStatus::Denied,
            s if s == EKAuthorizationStatus::FullAccess => EventKitAuthStatus::Authorized,
            s if s == EKAuthorizationStatus::WriteOnly => EventKitAuthStatus::WriteOnly,
            _ => EventKitAuthStatus::Denied,
        }
    }

    async fn run_store<R: Send + 'static>(
        op: impl FnOnce(&EKEventStore) -> Result<R, EkErr> + Send + 'static,
    ) -> Result<R, EkErr> {
        tokio::task::spawn_blocking(move || with_store(op))
            .await
            .map_err(|e| ek_err("EVENTKIT_TASK_FAILED", e.to_string()))?
    }

    fn require_auth() -> Result<(), EkErr> {
        let a = auth_status();
        a.is_read_authorized()
            .then_some(())
            .ok_or_else(|| ek_err("PERMISSION_DENIED", format!("{a:?}")))
    }

    pub fn status() -> EventKitStatusResponse {
        let status = auth_status();
        EventKitStatusResponse {
            status,
            supported: true,
            platform: "macos".into(),
            authorized: status.is_read_authorized(),
        }
    }

    pub async fn request_access() -> Result<EventKitRequestAccessResponse, EkErr> {
        let init = auth_status();
        let blocked = matches!(
            init,
            EventKitAuthStatus::Denied | EventKitAuthStatus::Restricted
        );
        if init.is_read_authorized() || blocked {
            return Ok(EventKitRequestAccessResponse {
                granted: init.is_read_authorized(),
                status: init,
                error: blocked.then(|| "Calendar access denied or restricted".into()),
            });
        }
        let (tx, rx) = oneshot::channel::<(bool, Option<String>)>();
        let slot = Arc::new(Mutex::new(Some(tx)));
        run_store(move |store| {
            let block = RcBlock::new(move |granted: Bool, err: *mut NSError| {
                // SAFETY: EventKit passes null or a valid NSError pointer.
                let msg =
                    (!err.is_null()).then(|| unsafe { (*err).localizedDescription().to_string() });
                if let Ok(mut g) = slot.lock()
                    && let Some(s) = g.take()
                {
                    let _ = s.send((granted.as_bool(), msg));
                }
            });
            let ptr = RcBlock::as_ptr(&block);
            if store.respondsToSelector(sel!(requestFullAccessToEventsWithCompletion:)) {
                // SAFETY: Verified via `respondsToSelector:` for macOS 14+.
                unsafe { store.requestFullAccessToEventsWithCompletion(ptr) };
            } else {
                // SAFETY: Legacy macOS < 14 authorization fallback.
                #[allow(deprecated)] // reason: runtime fallback for macOS < 14
                unsafe {
                    store.requestAccessToEntityType_completion(EKEntityType::Event, ptr)
                };
            }
            let _keep = block;
            Ok(())
        })
        .await?;
        let (granted, error) = tokio::time::timeout(Duration::from_secs(120), rx)
            .await
            .unwrap_or(Ok((false, Some("Calendar permission timed out".into()))))
            .unwrap_or((false, Some("EventKit callback dropped".into())));
        let status = auth_status();
        Ok(EventKitRequestAccessResponse {
            granted: granted && status.is_read_authorized(),
            status,
            error,
        })
    }

    fn cg_hex(color: &CGColor) -> Option<String> {
        // SAFETY: `kCGColorSpaceSRGB` is a static CoreGraphics CFString constant.
        let srgb =
            CGColorSpace::with_name(Some(unsafe { kCGColorSpaceSRGB })).and_then(|sp| unsafe {
                CGColor::new_copy_by_matching_to_color_space(
                    Some(&sp),
                    CGColorRenderingIntent::RenderingIntentDefault,
                    Some(color),
                    None,
                )
            });
        let target: &CGColor = srgb.as_deref().unwrap_or(color);
        let (n, ptr) = (
            CGColor::number_of_components(Some(target)),
            CGColor::components(Some(target)),
        );
        (n > 0 && !ptr.is_null()).then(|| {
            // SAFETY: `CGColorGetComponents` returns `n` valid `CGFloat` entries.
            rgba_components_to_hex(unsafe { std::slice::from_raw_parts(ptr, n) })
        })?
    }

    fn cal_info(cal: &EKCalendar) -> EventKitCalendarInfo {
        // SAFETY: `cal` is a live retained `EKCalendar`.
        unsafe {
            EventKitCalendarInfo {
                calendar_identifier: cal.calendarIdentifier().to_string(),
                title: cal.title().to_string(),
                color_hex: cal.CGColor().and_then(|c| cg_hex(&c)),
                source_title: cal
                    .source()
                    .map(|s| s.title().to_string())
                    .unwrap_or_default(),
                allows_modify: cal.allowsContentModifications(),
                is_subscribed: cal.isSubscribed(),
            }
        }
    }

    fn nsdate_utc(d: &NSDate) -> Option<DateTime<Utc>> {
        let s = d.timeIntervalSince1970();
        s.is_finite()
            .then(|| DateTime::from_timestamp_millis((s * 1000.0).round() as i64))
            .flatten()
    }

    fn map_event(ev: &EKEvent, default_tz: &str) -> Option<EventKitEventInfo> {
        // SAFETY: `ev` is a live retained `EKEvent`.
        unsafe {
            let calendar_identifier = ev.calendar()?.calendarIdentifier().to_string();
            let raw_s = nsdate_utc(&ev.startDate())?;
            let all_day = ev.isAllDay();
            let (s_dt, e_dt) =
                normalize_event_bounds(raw_s, nsdate_utc(&ev.endDate()).unwrap_or(raw_s), all_day);
            let (starts_at, ends_at) = (fmt_utc(s_dt), fmt_utc(e_dt));
            let ext_id = ev.calendarItemExternalIdentifier().map(|s| s.to_string());
            let occ = ev
                .occurrenceDate()
                .and_then(|d| nsdate_utc(&d))
                .map(fmt_utc);
            let (external_uid, recurrence_id) = resolve_event_identity(
                ext_id.as_deref(),
                &ev.calendarItemIdentifier().to_string(),
                &starts_at,
                occ.as_deref(),
                ev.hasRecurrenceRules() || ev.isDetached(),
            );
            if external_uid.is_empty() {
                return None;
            }
            let attendees = ev.attendees().map_or_else(Vec::new, |arr| {
                let mut out = Vec::new();
                for i in 0..arr.count() {
                    let p = arr.objectAtIndex(i);
                    let u = p.URL().absoluteString().map(|s| s.to_string());
                    let n = p.name().map(|s| s.to_string());
                    if let Some(v) = normalize_attendee_value(u.as_deref(), n.as_deref())
                        && !out.contains(&v)
                    {
                        out.push(v);
                    }
                }
                out
            });
            let tz = ev.timeZone().map(|z| z.name().to_string());
            let url = ev
                .URL()
                .and_then(|u| u.absoluteString())
                .map(|s| s.to_string());
            let status = match ev.status() {
                EKEventStatus::Canceled => "cancelled",
                EKEventStatus::Tentative => "tentative",
                _ => "confirmed",
            };
            let transparency = if ev.availability() == EKEventAvailability::Free {
                "transparent"
            } else {
                "opaque"
            };
            Some(EventKitEventInfo {
                calendar_identifier,
                external_uid,
                recurrence_id,
                title: ev.title().to_string(),
                description: ev.notes().map(|s| s.to_string()).unwrap_or_default(),
                location: ev.location().map(|s| s.to_string()).unwrap_or_default(),
                starts_at,
                ends_at,
                all_day,
                timezone: tz
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| default_tz.into()),
                status: status.into(),
                transparency: transparency.into(),
                attendees,
                url: url.filter(|s| !s.trim().is_empty()),
                last_modified_at: ev
                    .lastModifiedDate()
                    .and_then(|d| nsdate_utc(&d))
                    .map(fmt_utc),
            })
        }
    }

    pub async fn list_calendars() -> Result<Vec<EventKitCalendarInfo>, EkErr> {
        require_auth()?;
        run_store(|store| {
            // SAFETY: Authorization verified above.
            let raw = unsafe { store.calendarsForEntityType(EKEntityType::Event) };
            let mut out: Vec<_> = (0..raw.count())
                .map(|i| cal_info(&raw.objectAtIndex(i)))
                .collect();
            out.sort_by(|a, b| {
                a.source_title
                    .cmp(&b.source_title)
                    .then_with(|| a.title.cmp(&b.title))
            });
            Ok(out)
        })
        .await
    }

    pub async fn pull_window(
        cal_ids: Option<Vec<String>>,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
    ) -> Result<EventKitPullWindowResponse, EkErr> {
        require_auth()?;
        run_store(move |store| {
            // SAFETY: Store serialized under mutex and authorization verified.
            let all = unsafe { store.calendarsForEntityType(EKEntityType::Event) };
            let filter: Option<HashSet<String>> = cal_ids.map(|v| v.into_iter().collect());
            let (mut matched_ek, mut calendars) = (Vec::new(), Vec::new());
            for i in 0..all.count() {
                let cal = all.objectAtIndex(i);
                let info = cal_info(&cal);
                if filter
                    .as_ref()
                    .is_none_or(|s| s.contains(&info.calendar_identifier))
                {
                    calendars.push(info);
                    matched_ek.push(cal);
                }
            }
            let (window_start, window_end) = (fmt_utc(start), fmt_utc(end));
            let mut events = Vec::new();
            if !matched_ek.is_empty() {
                let refs: Vec<&EKCalendar> = matched_ek.iter().map(|c| &**c).collect();
                let ek_cals = NSArray::from_slice(&refs);
                let s_ns = NSDate::dateWithTimeIntervalSince1970(start.timestamp() as f64);
                let e_ns = NSDate::dateWithTimeIntervalSince1970(end.timestamp() as f64);
                let local_tz = NSTimeZone::localTimeZone().name().to_string();
                let tz = if local_tz.trim().is_empty() {
                    "UTC"
                } else {
                    &local_tz
                };
                // SAFETY: Predicate built by `store` and evaluated synchronously on `store`.
                let ek_events = unsafe {
                    let pred = store.predicateForEventsWithStartDate_endDate_calendars(
                        &s_ns,
                        &e_ns,
                        Some(&ek_cals),
                    );
                    store.eventsMatchingPredicate(&pred)
                };
                events = (0..ek_events.count())
                    .filter_map(|i| map_event(&ek_events.objectAtIndex(i), tz))
                    .collect();
                disambiguate_duplicate_identities(&mut events);
                events.sort_by(|a, b| {
                    a.starts_at
                        .cmp(&b.starts_at)
                        .then_with(|| a.external_uid.cmp(&b.external_uid))
                });
            }
            Ok(EventKitPullWindowResponse {
                window_start,
                window_end,
                calendars,
                events,
            })
        })
        .await
    }

    struct SendToken(Retained<ProtocolObject<dyn NSObjectProtocol>>);
    // SAFETY: `NSNotificationCenter` is thread-safe for observer registration and removal.
    unsafe impl Send for SendToken {}
    type Sink = (
        usize,
        broadcast::Sender<EdgeEvent>,
        Arc<EdgeEventReplayRing>,
    );
    type RegState = (Option<SendToken>, HashMap<usize, Sink>);
    fn obs_reg() -> &'static Mutex<RegState> {
        static REG: OnceLock<Mutex<RegState>> = OnceLock::new();
        REG.get_or_init(|| Mutex::new((None, HashMap::new())))
    }

    pub struct ObserverGuardInner(usize);
    impl Drop for ObserverGuardInner {
        fn drop(&mut self) {
            let removed = obs_reg().lock().ok().and_then(|mut g| {
                if let Some(entry) = g.1.get_mut(&self.0) {
                    if entry.0 > 1 {
                        entry.0 -= 1;
                    } else {
                        g.1.remove(&self.0);
                    }
                }
                g.1.is_empty().then(|| g.0.take()).flatten()
            });
            if let Some(tok) = removed {
                let obj: &AnyObject = tok.0.as_ref();
                // SAFETY: `tok.0` was returned by `addObserverForName:object:queue:usingBlock:`.
                unsafe { NSNotificationCenter::defaultCenter().removeObserver(obj) };
            }
        }
    }

    pub fn register_store_changed_observer(
        tx: broadcast::Sender<EdgeEvent>,
        replay: Arc<EdgeEventReplayRing>,
    ) -> ObserverGuardInner {
        let key = Arc::as_ptr(&replay) as usize;
        if let Ok(mut g) = obs_reg().lock() {
            g.1.entry(key)
                .and_modify(|e| e.0 += 1)
                .or_insert((1, tx, replay));
            if g.0.is_none() {
                let block = RcBlock::new(|_: NonNull<NSNotification>| {
                    let targets: Vec<_> = obs_reg()
                        .lock()
                        .map(|r| r.1.values().map(|v| (v.1.clone(), v.2.clone())).collect())
                        .unwrap_or_default();
                    let ts = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map_or(0, |d| d.as_millis() as u64);
                    let payload = serde_json::json!({ "source": "eventkit", "timestampMs": ts });
                    for (t, rp) in targets {
                        rp.emit(&t, "calendar_external_changed", payload.clone());
                    }
                });
                let center = NSNotificationCenter::defaultCenter();
                // SAFETY: Observes `EKEventStoreChangedNotification` without prompting TCC.
                let tok = unsafe {
                    center.addObserverForName_object_queue_usingBlock(
                        Some(EKEventStoreChangedNotification),
                        None,
                        None,
                        &block,
                    )
                };
                g.0 = Some(SendToken(tok));
            }
        }
        ObserverGuardInner(key)
    }
}

#[cfg(not(target_os = "macos"))]
mod platform_impl {
    use super::*;
    pub fn status() -> EventKitStatusResponse {
        EventKitStatusResponse {
            status: EventKitAuthStatus::Unsupported,
            supported: false,
            platform: std::env::consts::OS.into(),
            authorized: false,
        }
    }
    pub async fn request_access() -> Result<EventKitRequestAccessResponse, EkErr> {
        Ok(EventKitRequestAccessResponse {
            granted: false,
            status: EventKitAuthStatus::Unsupported,
            error: Some("EventKit requires macOS".into()),
        })
    }
    pub async fn list_calendars() -> Result<Vec<EventKitCalendarInfo>, EkErr> {
        Err(ek_err("UNSUPPORTED_PLATFORM", "EventKit requires macOS"))
    }
    pub async fn pull_window(
        _: Option<Vec<String>>,
        _: DateTime<Utc>,
        _: DateTime<Utc>,
    ) -> Result<EventKitPullWindowResponse, EkErr> {
        Err(ek_err("UNSUPPORTED_PLATFORM", "EventKit requires macOS"))
    }
    pub struct ObserverGuardInner;
    pub fn register_store_changed_observer(
        _: broadcast::Sender<EdgeEvent>,
        _: Arc<EdgeEventReplayRing>,
    ) -> ObserverGuardInner {
        ObserverGuardInner
    }
}

#[cfg(test)]
#[path = "eventkit_test.rs"]
mod tests;
