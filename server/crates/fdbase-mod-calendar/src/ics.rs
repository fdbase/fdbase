//! Pure RFC 5545 iCalendar (`.ics`) exporter, persistence normalizer, and parser facade.
//!
//! Parsing is delegated to the thin `calcard-next` isolation layer in [`crate::ics_parser`].

use std::collections::{BTreeSet, HashMap, HashSet};

use chrono::{DateTime, Duration, NaiveDate, Utc};
use fdbase_proto::dto::calendar::{
    CalendarEventSummary, CalendarEventTransparency, CalendarSummary,
};
use fdbase_proto::{AppError, CalendarEventStatus};

use crate::domain::{CalendarTimezone, parse_timezone, resolve_timezone};
use crate::ics_parser::parse_ics_document;

/// Deterministic suffix separating a master `UID` from an RFC 5545 `RECURRENCE-ID`
/// when persisted before the `0049` schema migration adds a dedicated `recurrence_id` column.
pub(crate) const RECURRENCE_UID_MARKER: &str = "#recurrence:";

/// Parsed event record extracted from an RFC 5545 `VEVENT` block.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedIcsEvent {
    pub external_uid: Option<String>,
    pub recurrence_id: Option<String>,
    pub sequence: Option<i32>,
    pub last_modified: Option<DateTime<Utc>>,
    pub title: String,
    pub description: String,
    pub location: String,
    pub starts_at: DateTime<Utc>,
    pub ends_at: DateTime<Utc>,
    pub all_day: bool,
    pub timezone: String,
    pub rrule: Option<String>,
    pub rdates: Vec<String>,
    pub status: CalendarEventStatus,
    pub transparency: CalendarEventTransparency,
    pub exdates: Vec<String>,
    pub attendees: Vec<String>,
    pub linked_uris: Vec<String>,
}

/// Folds a single RFC 5545 content line so no physical line exceeds 75 octets (UTF-8 safe).
#[must_use]
pub fn fold_ics_line(line: &str) -> String {
    const MAX_OCTETS: usize = 75;
    if line.len() <= MAX_OCTETS {
        return line.to_string();
    }
    let mut out = String::with_capacity(line.len() + (line.len() / 74) * 3);
    let mut current_octets = 0usize;
    for ch in line.chars() {
        let ch_len = ch.len_utf8();
        if current_octets > 0 && current_octets + ch_len > MAX_OCTETS {
            out.push_str("\r\n ");
            current_octets = 1; // leading continuation space octet
        }
        out.push(ch);
        current_octets += ch_len;
    }
    out
}

/// Exports a calendar and its events into a valid RFC 5545 `.ics` document with CRLF line endings
/// and 75-octet UTF-8-safe line folding.
///
/// Emits `DTSTART;TZID=...` / `DTEND;TZID=...` for non-UTC recurring events so DST wall-clock
/// semantics survive roundtrip, and restores `UID` + `RECURRENCE-ID` for overridden instances.
#[must_use]
pub fn export_calendar_ics(calendar: &CalendarSummary, events: &[CalendarEventSummary]) -> String {
    let mut lines = Vec::with_capacity(8 + events.len() * 14);
    lines.push("BEGIN:VCALENDAR".to_string());
    lines.push("VERSION:2.0".to_string());
    lines.push("PRODID:-//FDBase//Calendar//EN".to_string());
    lines.push("CALSCALE:GREGORIAN".to_string());
    lines.push(format!("X-WR-CALNAME:{}", escape_ics_text(&calendar.name)));
    lines.push(format!(
        "X-WR-TIMEZONE:{}",
        escape_ics_text(&calendar.timezone)
    ));

    for event in events {
        lines.push("BEGIN:VEVENT".to_string());
        let raw_uid = event
            .external_uid
            .as_deref()
            .filter(|v| !v.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("{}@fdbase.local", event.id));
        let (base_uid, embedded_rid) = split_recurrence_uid(&raw_uid);
        let effective_rid = event
            .recurrence_id
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .or(embedded_rid);
        lines.push(format!("UID:{}", escape_ics_text(base_uid)));
        lines.push(format!(
            "DTSTAMP:{}",
            event.updated_at.format("%Y%m%dT%H%M%SZ")
        ));

        if let Some(rid) = effective_rid
            && let Some(rid_line) = format_recurrence_id_line(rid)
        {
            lines.push(rid_line);
        }

        let has_rrule = event.rrule.as_deref().is_some_and(|r| !r.trim().is_empty());

        if event.all_day {
            let tz = resolve_timezone(&event.timezone);
            let start_date = tz.local_date(event.starts_at);
            let end_local = tz.local_date(event.ends_at);
            let end_date = if end_local > start_date {
                end_local
            } else {
                start_date + Duration::days(1)
            };
            lines.push(format!(
                "DTSTART;VALUE=DATE:{}",
                start_date.format("%Y%m%d")
            ));
            lines.push(format!("DTEND;VALUE=DATE:{}", end_date.format("%Y%m%d")));
        } else if has_rrule && let Some((tz_name, tz)) = non_utc_iana_timezone(&event.timezone) {
            let start_local = tz.local_datetime(event.starts_at);
            let end_local = tz.local_datetime(event.ends_at);
            lines.push(format!(
                "DTSTART;TZID={tz_name}:{}",
                start_local.format("%Y%m%dT%H%M%S")
            ));
            lines.push(format!(
                "DTEND;TZID={tz_name}:{}",
                end_local.format("%Y%m%dT%H%M%S")
            ));
        } else {
            lines.push(format!(
                "DTSTART:{}",
                event.starts_at.format("%Y%m%dT%H%M%SZ")
            ));
            lines.push(format!("DTEND:{}", event.ends_at.format("%Y%m%dT%H%M%SZ")));
        }

        lines.push(format!("SUMMARY:{}", escape_ics_text(&event.title)));
        if !event.description.is_empty() {
            lines.push(format!(
                "DESCRIPTION:{}",
                escape_ics_text(&event.description)
            ));
        }
        if !event.location.is_empty() {
            lines.push(format!("LOCATION:{}", escape_ics_text(&event.location)));
        }

        let status_str = match event.status {
            CalendarEventStatus::Confirmed => "CONFIRMED",
            CalendarEventStatus::Tentative => "TENTATIVE",
            CalendarEventStatus::Cancelled => "CANCELLED",
        };
        lines.push(format!("STATUS:{status_str}"));

        let transp_str = match event.transparency {
            CalendarEventTransparency::Opaque => "OPAQUE",
            CalendarEventTransparency::Transparent => "TRANSPARENT",
        };
        lines.push(format!("TRANSP:{transp_str}"));

        if let Some(rrule) = event.rrule.as_deref()
            && !rrule.trim().is_empty()
        {
            lines.push(format!("RRULE:{}", rrule.trim()));
        }

        for exdate in &event.exdates {
            let trimmed = exdate.trim();
            if trimmed.len() == 10
                && let Ok(date) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d")
            {
                lines.push(format!("EXDATE;VALUE=DATE:{}", date.format("%Y%m%d")));
            } else if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
                lines.push(format!(
                    "EXDATE:{}",
                    dt.with_timezone(&Utc).format("%Y%m%dT%H%M%SZ")
                ));
            }
        }

        for attendee in &event.attendees {
            let trimmed = attendee.trim();
            if trimmed.is_empty() {
                continue;
            }
            if trimmed.to_ascii_lowercase().starts_with("mailto:") {
                lines.push(format!("ATTENDEE:{trimmed}"));
            } else {
                lines.push(format!("ATTENDEE:mailto:{trimmed}"));
            }
        }

        for uri in &event.linked_uris {
            let trimmed = uri.trim();
            if !trimmed.is_empty() {
                lines.push(format!("X-FDBASE-LINKED-URI:{}", escape_ics_text(trimmed)));
            }
        }

        lines.push("END:VEVENT".to_string());
    }

    lines.push("END:VCALENDAR".to_string());
    let folded: Vec<String> = lines.into_iter().map(|l| fold_ics_line(&l)).collect();
    let mut out = folded.join("\r\n");
    out.push_str("\r\n");
    out
}

/// Parses an RFC 5545 `.ics` document into [`ParsedIcsEvent`] records.
/// Nested subcomponents inside `VEVENT` (such as `VALARM`) are isolated so their
/// `SUMMARY`/`DESCRIPTION`/`DURATION` properties never overwrite the parent `VEVENT`.
pub fn parse_ics_events(ics_content: &str) -> Result<Vec<ParsedIcsEvent>, AppError> {
    parse_ics_document(ics_content)
}

/// Normalizes a batch of parsed ICS events for persistence before `0049` adds a dedicated
/// `recurrence_id` column, preventing single-instance `RECURRENCE-ID` overrides/cancellations
/// from overwriting and destroying the parent recurring series on `(calendar_id, external_uid)`:
///
/// 1. Deduplicates identical `(external_uid, recurrence_id)` entries keeping the highest `SEQUENCE`
///    (breaking ties in favor of later entries).
/// 2. Merges overridden/cancelled `RECURRENCE-ID` timestamps into the matching master event's
///    `exdates` so the master series does not double-render or render cancelled instances.
/// 3. Assigns non-cancelled overrides (and orphan cancellations without a master in the batch) a
///    deterministic composite `external_uid` (`"{uid}#recurrence:{rid}"`) and strips `rrule`, so
///    re-imports remain 100% idempotent and the master event stays intact.
#[must_use]
pub fn prepare_import_events_for_persistence(events: Vec<ParsedIcsEvent>) -> Vec<ParsedIcsEvent> {
    // Deduplicate same (uid, recurrence_id) preferring highest SEQUENCE, preserving order.
    let mut deduped: Vec<ParsedIcsEvent> = Vec::with_capacity(events.len());
    let mut key_to_idx: HashMap<(String, Option<String>), usize> = HashMap::new();

    for ev in events {
        if let Some(uid) = ev.external_uid.as_ref() {
            let key = (uid.clone(), ev.recurrence_id.clone());
            if let Some(&existing_idx) = key_to_idx.get(&key) {
                let existing_seq = deduped[existing_idx].sequence.unwrap_or(0);
                let incoming_seq = ev.sequence.unwrap_or(0);
                if incoming_seq >= existing_seq {
                    deduped[existing_idx] = ev;
                }
                continue;
            }
            key_to_idx.insert(key, deduped.len());
        }
        deduped.push(ev);
    }

    let mut master_uids: HashSet<String> = HashSet::new();
    let mut overrides_by_uid: HashMap<String, Vec<String>> = HashMap::new();

    for ev in &deduped {
        let Some(uid) = ev.external_uid.as_ref() else {
            continue;
        };
        if let Some(rid) = ev.recurrence_id.as_ref() {
            overrides_by_uid
                .entry(uid.clone())
                .or_default()
                .push(rid.clone());
        } else {
            master_uids.insert(uid.clone());
        }
    }

    let mut out = Vec::with_capacity(deduped.len());
    for mut ev in deduped {
        match (ev.external_uid.clone(), ev.recurrence_id.clone()) {
            (Some(uid), None) => {
                if let Some(rids) = overrides_by_uid.get(&uid) {
                    let mut merged: BTreeSet<String> = ev.exdates.into_iter().collect();
                    for rid in rids {
                        merged.insert(rid.clone());
                    }
                    ev.exdates = merged.into_iter().collect();
                }
                out.push(ev);
            }
            (Some(uid), Some(rid)) => {
                if ev.status == CalendarEventStatus::Cancelled && master_uids.contains(&uid) {
                    // Already excluded from the master series via `exdates`; skip redundant row.
                    continue;
                }
                ev.external_uid = Some(format!("{uid}{RECURRENCE_UID_MARKER}{rid}"));
                ev.rrule = None;
                out.push(ev);
            }
            (None, Some(_)) => {
                ev.rrule = None;
                out.push(ev);
            }
            (None, None) => {
                out.push(ev);
            }
        }
    }

    out
}

/// Normalizes a batch of parsed ICS events for persistence using the dedicated `0050`
/// `recurrence_id` column and `(calendar_id, external_uid, COALESCE(recurrence_id, ''))` index.
///
/// Deduplicates `(external_uid, recurrence_id)` keeping the highest `SEQUENCE`, merges override
/// recurrence stamps into the matching master event's `exdates`, and strips `rrule` on overrides.
#[must_use]
pub fn prepare_import_events_with_recurrence_column(
    events: Vec<ParsedIcsEvent>,
) -> Vec<ParsedIcsEvent> {
    let mut deduped: Vec<ParsedIcsEvent> = Vec::with_capacity(events.len());
    let mut key_to_idx: HashMap<(String, Option<String>), usize> = HashMap::new();

    for ev in events {
        if let Some(uid) = ev.external_uid.as_ref() {
            let key = (uid.clone(), ev.recurrence_id.clone());
            if let Some(&existing_idx) = key_to_idx.get(&key) {
                let existing_seq = deduped[existing_idx].sequence.unwrap_or(0);
                let incoming_seq = ev.sequence.unwrap_or(0);
                if incoming_seq >= existing_seq {
                    deduped[existing_idx] = ev;
                }
                continue;
            }
            key_to_idx.insert(key, deduped.len());
        }
        deduped.push(ev);
    }

    let mut overrides_by_uid: HashMap<String, Vec<String>> = HashMap::new();
    for ev in &deduped {
        if let (Some(uid), Some(rid)) = (ev.external_uid.as_ref(), ev.recurrence_id.as_ref()) {
            overrides_by_uid
                .entry(uid.clone())
                .or_default()
                .push(rid.clone());
        }
    }

    for ev in &mut deduped {
        if let Some(uid) = ev.external_uid.as_ref()
            && ev.recurrence_id.is_none()
            && let Some(rids) = overrides_by_uid.get(uid)
        {
            let mut merged: BTreeSet<String> = ev.exdates.iter().cloned().collect();
            for rid in rids {
                merged.insert(rid.clone());
            }
            ev.exdates = merged.into_iter().collect();
        } else if ev.recurrence_id.is_some() {
            ev.rrule = None;
        }
    }

    deduped
}

fn split_recurrence_uid(uid: &str) -> (&str, Option<&str>) {
    match uid.split_once(RECURRENCE_UID_MARKER) {
        Some((base, rid)) if !base.is_empty() && !rid.is_empty() => (base, Some(rid)),
        _ => (uid, None),
    }
}

fn format_recurrence_id_line(rid: &str) -> Option<String> {
    let trimmed = rid.trim();
    if trimmed.len() == 10
        && let Ok(date) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d")
    {
        return Some(format!(
            "RECURRENCE-ID;VALUE=DATE:{}",
            date.format("%Y%m%d")
        ));
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Some(format!(
            "RECURRENCE-ID:{}",
            dt.with_timezone(&Utc).format("%Y%m%dT%H%M%SZ")
        ));
    }
    None
}

fn non_utc_iana_timezone(raw: &str) -> Option<(String, CalendarTimezone)> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("UTC")
        || trimmed.eq_ignore_ascii_case("GMT")
        || trimmed.eq_ignore_ascii_case("Z")
        || trimmed.eq_ignore_ascii_case("Etc/UTC")
        || trimmed.eq_ignore_ascii_case("Etc/GMT")
    {
        return None;
    }
    match parse_timezone(trimmed) {
        Ok(tz @ CalendarTimezone::Iana(iana)) if iana != chrono_tz::UTC => {
            Some((iana.name().to_string(), tz))
        }
        _ => None,
    }
}

/// Escapes RFC 5545 text property characters (`\`, `;`, `,`, and newlines).
#[must_use]
pub fn escape_ics_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\\' => out.push_str("\\\\"),
            ';' => out.push_str("\\;"),
            ',' => out.push_str("\\,"),
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    let _ = chars.next();
                }
                out.push_str("\\n");
            }
            '\n' => out.push_str("\\n"),
            other => out.push(other),
        }
    }
    out
}

/// Unescapes RFC 5545 text property escape sequences (`\\`, `\;`, `\,`, `\n`, `\N`).
#[must_use]
pub fn unescape_ics_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            match chars.next() {
                Some('n' | 'N') => out.push('\n'),
                Some('\\') => out.push('\\'),
                Some(',') => out.push(','),
                Some(';') => out.push(';'),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => out.push('\\'),
            }
        } else {
            out.push(ch);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;
    use fdbase_proto::{CalendarEventId, CalendarId, OrgId, SpaceId};

    use super::*;

    fn utc(y: i32, m: u32, d: u32, hh: u32, mm: u32) -> Result<DateTime<Utc>, String> {
        Utc.with_ymd_and_hms(y, m, d, hh, mm, 0)
            .single()
            .ok_or_else(|| format!("invalid date {y}-{m}-{d} {hh}:{mm}"))
    }

    fn unfold_for_test(raw: &str) -> Vec<String> {
        let normalized = raw.replace("\r\n", "\n");
        let mut out: Vec<String> = Vec::new();
        for line in normalized.split('\n') {
            if let Some(rest) = line.strip_prefix(' ').or_else(|| line.strip_prefix('\t')) {
                if let Some(prev) = out.last_mut() {
                    prev.push_str(rest);
                } else {
                    out.push(rest.to_string());
                }
            } else {
                out.push(line.to_string());
            }
        }
        out
    }

    #[test]
    fn ics_export_and_reimport_roundtrip_is_lossless() -> Result<(), Box<dyn std::error::Error>> {
        let now = utc(2026, 5, 1, 8, 0)?;
        let cal = CalendarSummary {
            id: CalendarId::new(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            name: "研发团队日历, Q2".to_string(),
            description: String::new(),
            color: "accent".to_string(),
            timezone: "Asia/Shanghai".to_string(),
            is_default: true,
            source_kind: fdbase_proto::CalendarSourceKind::Native,
            read_only: false,
            is_visible: true,
            sync_status: fdbase_proto::CalendarSyncStatus::Idle,
            sync_interval_secs: 900,
            sync_url: None,
            last_synced_at: None,
            last_sync_error: None,
            created_by: None,
            created_at: now,
            updated_at: now,
        };

        let timed_event = CalendarEventSummary {
            id: CalendarEventId::new(),
            calendar_id: cal.id,
            org_id: cal.org_id,
            space_id: cal.space_id,
            title: "架构评审: 微核, 日历; 迭代".to_string(),
            description: "议题1: RRULE\n议题2: 路径 C:\\docs\\calendar".to_string(),
            location: "会议室 3F, 东区".to_string(),
            starts_at: utc(2026, 5, 4, 2, 0)?,
            ends_at: utc(2026, 5, 4, 3, 30)?,
            all_day: false,
            timezone: "UTC".to_string(),
            rrule: Some("FREQ=WEEKLY;COUNT=4;BYDAY=MO,WE".to_string()),
            status: CalendarEventStatus::Confirmed,
            transparency: CalendarEventTransparency::Transparent,
            exdates: vec!["2026-05-06".to_string(), "2026-05-11T02:00:00Z".to_string()],
            attendees: vec![
                "alice@fdbase.local".to_string(),
                "bob@fdbase.local".to_string(),
            ],
            linked_uris: vec![
                "fdb://kb/doc/architecture".to_string(),
                "https://docs.fdbase.local/calendar".to_string(),
            ],
            external_uid: Some("arch-review-001@fdbase.local".to_string()),
            recurrence_id: None,
            remote_etag: None,
            sync_origin: None,
            created_by: None,
            created_at: now,
            updated_at: now,
        };

        let all_day_event = CalendarEventSummary {
            id: CalendarEventId::new(),
            calendar_id: cal.id,
            org_id: cal.org_id,
            space_id: cal.space_id,
            title: "发布日 Release Day".to_string(),
            description: String::new(),
            location: String::new(),
            starts_at: utc(2026, 5, 10, 0, 0)?,
            ends_at: utc(2026, 5, 11, 0, 0)?,
            all_day: true,
            timezone: "UTC".to_string(),
            rrule: None,
            status: CalendarEventStatus::Tentative,
            transparency: CalendarEventTransparency::Opaque,
            exdates: Vec::new(),
            attendees: Vec::new(),
            linked_uris: Vec::new(),
            external_uid: Some("release-day@fdbase.local".to_string()),
            recurrence_id: None,
            remote_etag: None,
            sync_origin: None,
            created_by: None,
            created_at: now,
            updated_at: now,
        };

        let ics = export_calendar_ics(&cal, &[timed_event.clone(), all_day_event.clone()]);
        assert!(ics.contains("\r\n"));
        assert!(ics.contains("PRODID:-//FDBase//Calendar//EN"));
        assert!(ics.contains("DTSTART;VALUE=DATE:20260510"));
        assert!(ics.contains("TRANSP:TRANSPARENT"));
        assert!(ics.contains("EXDATE;VALUE=DATE:20260506"));
        assert!(ics.contains("EXDATE:20260511T020000Z"));
        assert!(ics.contains("X-FDBASE-LINKED-URI:fdb://kb/doc/architecture"));

        for physical_line in ics.split("\r\n") {
            assert!(
                physical_line.len() <= 75,
                "exported ICS line exceeded 75 octets ({} bytes): {physical_line:?}",
                physical_line.len()
            );
        }

        let parsed = parse_ics_events(&ics)?;
        assert_eq!(parsed.len(), 2);

        assert_eq!(parsed[0].external_uid, timed_event.external_uid);
        assert_eq!(parsed[0].title, timed_event.title);
        assert_eq!(parsed[0].description, timed_event.description);
        assert_eq!(parsed[0].location, timed_event.location);
        assert_eq!(parsed[0].starts_at, timed_event.starts_at);
        assert_eq!(parsed[0].ends_at, timed_event.ends_at);
        assert!(!parsed[0].all_day);
        assert_eq!(parsed[0].rrule, timed_event.rrule);
        assert_eq!(parsed[0].status, CalendarEventStatus::Confirmed);
        assert_eq!(
            parsed[0].transparency,
            CalendarEventTransparency::Transparent
        );
        assert_eq!(parsed[0].exdates, timed_event.exdates);
        assert_eq!(parsed[0].attendees, timed_event.attendees);
        assert_eq!(parsed[0].linked_uris, timed_event.linked_uris);

        assert_eq!(parsed[1].external_uid, all_day_event.external_uid);
        assert_eq!(parsed[1].title, all_day_event.title);
        assert!(parsed[1].all_day);
        assert_eq!(parsed[1].starts_at, all_day_event.starts_at);
        assert_eq!(parsed[1].ends_at, all_day_event.ends_at);
        assert_eq!(parsed[1].status, CalendarEventStatus::Tentative);
        assert_eq!(parsed[1].transparency, CalendarEventTransparency::Opaque);
        Ok(())
    }

    #[test]
    fn parse_ics_isolates_nested_valarm_from_parent_vevent()
    -> Result<(), Box<dyn std::error::Error>> {
        let raw = "BEGIN:VCALENDAR\r\n\
VERSION:2.0\r\n\
BEGIN:VEVENT\r\n\
UID:valarm-isolation-1@example.com\r\n\
SUMMARY:Executive Q2 Review\r\n\
DESCRIPTION:Quarterly roadmap alignment\r\n\
DTSTART:20260601T090000Z\r\n\
DURATION:PT1H\r\n\
BEGIN:VALARM\r\n\
ACTION:DISPLAY\r\n\
TRIGGER:-PT15M\r\n\
DURATION:PT15M\r\n\
SUMMARY:ALARM REMINDER SHOULD NOT OVERWRITE\r\n\
DESCRIPTION:ALARM DESC SHOULD NOT OVERWRITE\r\n\
END:VALARM\r\n\
END:VEVENT\r\n\
END:VCALENDAR\r\n";

        let parsed = parse_ics_events(raw)?;
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].title, "Executive Q2 Review");
        assert_eq!(parsed[0].description, "Quarterly roadmap alignment");
        assert_eq!(parsed[0].starts_at, utc(2026, 6, 1, 9, 0)?);
        assert_eq!(parsed[0].ends_at, utc(2026, 6, 1, 10, 0)?);
        Ok(())
    }

    #[test]
    fn export_all_day_event_converts_utc_to_event_timezone_date()
    -> Result<(), Box<dyn std::error::Error>> {
        let now = utc(2026, 6, 1, 0, 0)?;
        let cal = CalendarSummary {
            id: CalendarId::new(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            name: "APAC".to_string(),
            description: String::new(),
            color: "accent".to_string(),
            timezone: "Asia/Shanghai".to_string(),
            is_default: true,
            source_kind: fdbase_proto::CalendarSourceKind::Native,
            read_only: false,
            is_visible: true,
            sync_status: fdbase_proto::CalendarSyncStatus::Idle,
            sync_interval_secs: 900,
            sync_url: None,
            last_synced_at: None,
            last_sync_error: None,
            created_by: None,
            created_at: now,
            updated_at: now,
        };
        let ev = CalendarEventSummary {
            id: CalendarEventId::new(),
            calendar_id: cal.id,
            org_id: cal.org_id,
            space_id: cal.space_id,
            title: "上海全天活动".to_string(),
            description: String::new(),
            location: String::new(),
            starts_at: utc(2026, 6, 1, 16, 0)?,
            ends_at: utc(2026, 6, 2, 16, 0)?,
            all_day: true,
            timezone: "Asia/Shanghai".to_string(),
            rrule: None,
            status: CalendarEventStatus::Confirmed,
            transparency: CalendarEventTransparency::Opaque,
            exdates: Vec::new(),
            attendees: Vec::new(),
            linked_uris: Vec::new(),
            external_uid: None,
            recurrence_id: None,
            remote_etag: None,
            sync_origin: None,
            created_by: None,
            created_at: now,
            updated_at: now,
        };

        let ics = export_calendar_ics(&cal, &[ev]);
        assert!(ics.contains("DTSTART;VALUE=DATE:20260602\r\n"));
        assert!(ics.contains("DTEND;VALUE=DATE:20260603\r\n"));
        Ok(())
    }

    #[test]
    fn fold_ics_line_respects_75_octet_utf8_boundaries() {
        let long_cjk = format!("DESCRIPTION:{}", "日历同步测试说明".repeat(12));
        let folded = fold_ics_line(&long_cjk);
        assert!(folded.contains("\r\n "));
        for segment in folded.split("\r\n") {
            assert!(segment.len() <= 75);
        }
        let unfolded = unfold_for_test(&folded);
        assert_eq!(unfolded, vec![long_cjk]);
    }

    #[test]
    fn parse_ics_handles_folded_lines_tzid_and_duration() -> Result<(), Box<dyn std::error::Error>>
    {
        let raw = "BEGIN:VCALENDAR\r\n\
VERSION:2.0\r\n\
BEGIN:VEVENT\r\n\
UID:folded-1@example.com\r\n\
SUMMARY:Long Folded \r\n \
Title With Continuation\r\n\
DTSTART;TZID=Asia/Shanghai:20260601T100000\r\n\
DURATION:PT1H30M\r\n\
END:VEVENT\r\n\
END:VCALENDAR\r\n";

        let parsed = parse_ics_events(raw)?;
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].title, "Long Folded Title With Continuation");
        assert_eq!(parsed[0].starts_at, utc(2026, 6, 1, 2, 0)?);
        assert_eq!(parsed[0].ends_at, utc(2026, 6, 1, 3, 30)?);
        assert_eq!(parsed[0].timezone, "Asia/Shanghai");

        assert!(matches!(
            parse_ics_events("NOT A CALENDAR"),
            Err(AppError::BadRequest(_))
        ));
        Ok(())
    }

    #[test]
    fn parse_ics_handles_quoted_colons_outlook_windows_tzid_and_vtimezone()
    -> Result<(), Box<dyn std::error::Error>> {
        let raw = "BEGIN:VCALENDAR\r\n\
VERSION:2.0\r\n\
BEGIN:VTIMEZONE\r\n\
TZID:China Standard Time\r\n\
BEGIN:STANDARD\r\n\
DTSTART:16010101T000000\r\n\
TZOFFSETFROM:+0800\r\n\
TZOFFSETTO:+0800\r\n\
END:STANDARD\r\n\
END:VTIMEZONE\r\n\
BEGIN:VTIMEZONE\r\n\
TZID:Corp/Custom-HalfHour\r\n\
BEGIN:STANDARD\r\n\
DTSTART:19700101T000000\r\n\
TZOFFSETFROM:+0530\r\n\
TZOFFSETTO:+0530\r\n\
END:STANDARD\r\n\
END:VTIMEZONE\r\n\
BEGIN:VEVENT\r\n\
UID:outlook-quoted-colon@example.com\r\n\
SUMMARY:Outlook Quoted Colon & LDAP Attendee\r\n\
DTSTART;TZID=\"(UTC+08:00) Beijing\":20260601T100000\r\n\
DTEND;TZID=\"(UTC+08:00) Beijing\":20260601T110000\r\n\
ATTENDEE;CN=\"Alice Smith\";DIR=\"ldap://dir.example.com:389/o=FDBase\":mailto:alice@example.com\r\n\
SEQUENCE:2\r\n\
LAST-MODIFIED:20260520T083000Z\r\n\
RDATE:20260605T020000Z,20260608T020000Z\r\n\
END:VEVENT\r\n\
BEGIN:VEVENT\r\n\
UID:windows-tz-cst@example.com\r\n\
SUMMARY:China Standard Time Meeting\r\n\
DTSTART;TZID=\"China Standard Time\":20260602T090000\r\n\
DTEND;TZID=\"China Standard Time\":20260602T103000\r\n\
END:VEVENT\r\n\
BEGIN:VEVENT\r\n\
UID:windows-tz-pst@example.com\r\n\
SUMMARY:Pacific Standard Time DST Meeting\r\n\
DTSTART;TZID=\"Pacific Standard Time\":20260701T090000\r\n\
DTEND;TZID=\"Pacific Standard Time\":20260701T100000\r\n\
END:VEVENT\r\n\
BEGIN:VEVENT\r\n\
UID:custom-vtz@example.com\r\n\
SUMMARY:Custom VTIMEZONE Event\r\n\
DTSTART;TZID=Corp/Custom-HalfHour:20260603T113000\r\n\
DTEND;TZID=Corp/Custom-HalfHour:20260603T123000\r\n\
END:VEVENT\r\n\
END:VCALENDAR\r\n";

        let parsed = parse_ics_events(raw)?;
        assert_eq!(parsed.len(), 4);

        // 1. Quoted TZID="(UTC+08:00) Beijing" + quoted DIR="ldap://..."
        assert_eq!(parsed[0].starts_at, utc(2026, 6, 1, 2, 0)?);
        assert_eq!(parsed[0].ends_at, utc(2026, 6, 1, 3, 0)?);
        assert_eq!(parsed[0].timezone, "Asia/Shanghai");
        assert_eq!(parsed[0].attendees, vec!["alice@example.com".to_string()]);
        assert_eq!(parsed[0].sequence, Some(2));
        assert_eq!(parsed[0].last_modified, Some(utc(2026, 5, 20, 8, 30)?));
        assert_eq!(
            parsed[0].rdates,
            vec![
                "2026-06-05T02:00:00Z".to_string(),
                "2026-06-08T02:00:00Z".to_string()
            ]
        );

        // 2. Windows TZID "China Standard Time" -> Asia/Shanghai
        assert_eq!(parsed[1].starts_at, utc(2026, 6, 2, 1, 0)?);
        assert_eq!(parsed[1].ends_at, utc(2026, 6, 2, 2, 30)?);
        assert_eq!(parsed[1].timezone, "Asia/Shanghai");

        // 3. Windows TZID "Pacific Standard Time" -> America/Los_Angeles (July is PDT, UTC-7)
        assert_eq!(parsed[2].starts_at, utc(2026, 7, 1, 16, 0)?);
        assert_eq!(parsed[2].timezone, "America/Los_Angeles");

        // 4. Custom VTIMEZONE fallback (+05:30): 11:30 +05:30 == 06:00 UTC
        assert_eq!(parsed[3].starts_at, utc(2026, 6, 3, 6, 0)?);
        assert_eq!(parsed[3].timezone, "+05:30");

        // 5. Additional Windows TZIDs (Eastern, Tokyo, UTC) and RSCALE/COUNT=1000 ICS import resilience
        let ext_raw = "BEGIN:VCALENDAR\r\n\
VERSION:2.0\r\n\
BEGIN:VEVENT\r\n\
UID:win-est@example.com\r\n\
SUMMARY:NYC Sync\r\n\
DTSTART;TZID=\"Eastern Standard Time\":20260115T090000\r\n\
DTEND;TZID=\"Eastern Standard Time\":20260115T100000\r\n\
END:VEVENT\r\n\
BEGIN:VEVENT\r\n\
UID:win-tokyo@example.com\r\n\
SUMMARY:Tokyo Sync\r\n\
DTSTART;TZID=\"Tokyo Standard Time\":20260601T180000\r\n\
DTEND;TZID=\"Tokyo Standard Time\":20260601T190000\r\n\
END:VEVENT\r\n\
BEGIN:VEVENT\r\n\
UID:rscale-and-big-count@example.com\r\n\
SUMMARY:External Feed With RSCALE And Large Count\r\n\
DTSTART:20260101T080000Z\r\n\
DTEND:20260101T090000Z\r\n\
RRULE:FREQ=DAILY;RSCALE=GREGORIAN;COUNT=1000\r\n\
END:VEVENT\r\n\
END:VCALENDAR\r\n";
        let ext_parsed = parse_ics_events(ext_raw)?;
        assert_eq!(ext_parsed.len(), 3);
        assert_eq!(ext_parsed[0].timezone, "America/New_York");
        assert_eq!(ext_parsed[0].starts_at, utc(2026, 1, 15, 14, 0)?);
        assert_eq!(ext_parsed[1].timezone, "Asia/Tokyo");
        assert_eq!(ext_parsed[1].starts_at, utc(2026, 6, 1, 9, 0)?);
        assert_eq!(
            ext_parsed[2].rrule.as_deref(),
            Some("FREQ=DAILY;COUNT=1000")
        );
        Ok(())
    }

    #[test]
    fn recurrence_id_override_and_cancel_do_not_clobber_master_series()
    -> Result<(), Box<dyn std::error::Error>> {
        let raw = "BEGIN:VCALENDAR\r\n\
VERSION:2.0\r\n\
BEGIN:VEVENT\r\n\
UID:weekly-sync@example.com\r\n\
SUMMARY:Weekly Engineering Sync\r\n\
DTSTART:20260601T090000Z\r\n\
DTEND:20260601T093000Z\r\n\
RRULE:FREQ=DAILY;COUNT=5\r\n\
SEQUENCE:0\r\n\
END:VEVENT\r\n\
BEGIN:VEVENT\r\n\
UID:weekly-sync@example.com\r\n\
RECURRENCE-ID:20260603T090000Z\r\n\
SUMMARY:Weekly Sync (Moved to Afternoon)\r\n\
DTSTART:20260603T150000Z\r\n\
DTEND:20260603T160000Z\r\n\
SEQUENCE:1\r\n\
END:VEVENT\r\n\
BEGIN:VEVENT\r\n\
UID:weekly-sync@example.com\r\n\
RECURRENCE-ID:20260604T090000Z\r\n\
SUMMARY:Weekly Engineering Sync\r\n\
DTSTART:20260604T090000Z\r\n\
DTEND:20260604T093000Z\r\n\
STATUS:CANCELLED\r\n\
SEQUENCE:2\r\n\
END:VEVENT\r\n\
END:VCALENDAR\r\n";

        let parsed = parse_ics_events(raw)?;
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].recurrence_id, None);
        assert_eq!(
            parsed[1].recurrence_id.as_deref(),
            Some("2026-06-03T09:00:00Z")
        );
        assert_eq!(
            parsed[2].recurrence_id.as_deref(),
            Some("2026-06-04T09:00:00Z")
        );

        let prepared = prepare_import_events_for_persistence(parsed);
        // Master stays intact + moved override gets composite UID; cancelled override merged into master exdates.
        assert_eq!(prepared.len(), 2);

        let master = &prepared[0];
        assert_eq!(
            master.external_uid.as_deref(),
            Some("weekly-sync@example.com")
        );
        assert_eq!(master.rrule.as_deref(), Some("FREQ=DAILY;COUNT=5"));
        assert_eq!(
            master.exdates,
            vec![
                "2026-06-03T09:00:00Z".to_string(),
                "2026-06-04T09:00:00Z".to_string()
            ]
        );

        let moved = &prepared[1];
        assert_eq!(
            moved.external_uid.as_deref(),
            Some("weekly-sync@example.com#recurrence:2026-06-03T09:00:00Z")
        );
        assert_eq!(moved.title, "Weekly Sync (Moved to Afternoon)");
        assert_eq!(moved.rrule, None);
        assert_eq!(moved.starts_at, utc(2026, 6, 3, 15, 0)?);

        // Export restores DTSTART;TZID for non-UTC recurring events AND UID + RECURRENCE-ID for overrides.
        let now = utc(2026, 6, 1, 0, 0)?;
        let cal = CalendarSummary {
            id: CalendarId::new(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            name: "Eng".to_string(),
            description: String::new(),
            color: "accent".to_string(),
            timezone: "America/New_York".to_string(),
            is_default: true,
            source_kind: fdbase_proto::CalendarSourceKind::Native,
            read_only: false,
            is_visible: true,
            sync_status: fdbase_proto::CalendarSyncStatus::Idle,
            sync_interval_secs: 900,
            sync_url: None,
            last_synced_at: None,
            last_sync_error: None,
            created_by: None,
            created_at: now,
            updated_at: now,
        };
        let master_summary = CalendarEventSummary {
            id: CalendarEventId::new(),
            calendar_id: cal.id,
            org_id: cal.org_id,
            space_id: cal.space_id,
            title: "NY Standup".to_string(),
            description: String::new(),
            location: String::new(),
            starts_at: utc(2026, 3, 7, 14, 0)?, // 09:00 America/New_York (EST)
            ends_at: utc(2026, 3, 7, 14, 30)?,
            all_day: false,
            timezone: "America/New_York".to_string(),
            rrule: Some("FREQ=DAILY;COUNT=3".to_string()),
            status: CalendarEventStatus::Confirmed,
            transparency: CalendarEventTransparency::Opaque,
            exdates: Vec::new(),
            attendees: Vec::new(),
            linked_uris: Vec::new(),
            external_uid: Some("ny-standup@example.com".to_string()),
            recurrence_id: None,
            remote_etag: None,
            sync_origin: None,
            created_by: None,
            created_at: now,
            updated_at: now,
        };
        let override_summary = CalendarEventSummary {
            id: CalendarEventId::new(),
            calendar_id: cal.id,
            org_id: cal.org_id,
            space_id: cal.space_id,
            title: "NY Standup (Moved)".to_string(),
            description: String::new(),
            location: String::new(),
            starts_at: utc(2026, 3, 8, 15, 0)?,
            ends_at: utc(2026, 3, 8, 15, 30)?,
            all_day: false,
            timezone: "America/New_York".to_string(),
            rrule: None,
            status: CalendarEventStatus::Confirmed,
            transparency: CalendarEventTransparency::Opaque,
            exdates: Vec::new(),
            attendees: Vec::new(),
            linked_uris: Vec::new(),
            external_uid: Some(
                "ny-standup@example.com#recurrence:2026-03-08T13:00:00Z".to_string(),
            ),
            recurrence_id: None,
            remote_etag: None,
            sync_origin: None,
            created_by: None,
            created_at: now,
            updated_at: now,
        };

        let exported = export_calendar_ics(&cal, &[master_summary, override_summary]);
        assert!(exported.contains("DTSTART;TZID=America/New_York:20260307T090000\r\n"));
        assert!(exported.contains("DTEND;TZID=America/New_York:20260307T093000\r\n"));
        assert!(exported.contains("UID:ny-standup@example.com\r\n"));
        assert!(exported.contains("RECURRENCE-ID:20260308T130000Z\r\n"));

        let roundtripped = parse_ics_events(&exported)?;
        assert_eq!(roundtripped.len(), 2);
        assert_eq!(roundtripped[0].starts_at, utc(2026, 3, 7, 14, 0)?);
        assert_eq!(roundtripped[0].timezone, "America/New_York");
        assert_eq!(
            roundtripped[1].external_uid.as_deref(),
            Some("ny-standup@example.com")
        );
        assert_eq!(
            roundtripped[1].recurrence_id.as_deref(),
            Some("2026-03-08T13:00:00Z")
        );
        Ok(())
    }
}
