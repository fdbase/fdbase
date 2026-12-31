//! Pure RFC 5545 iCalendar (`.ics`) exporter and parser.

use chrono::{DateTime, Duration, NaiveDate, NaiveDateTime, TimeZone, Utc};
use fdbase_proto::dto::calendar::{CalendarEventSummary, CalendarSummary};
use fdbase_proto::{AppError, CalendarEventStatus};

use crate::domain::{DEFAULT_TIMEZONE, MAX_ICS_BYTES, resolve_timezone_offset};
use crate::rrule::validate_rrule;

/// Parsed event record extracted from an RFC 5545 `VEVENT` block.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedIcsEvent {
    pub external_uid: Option<String>,
    pub title: String,
    pub description: String,
    pub location: String,
    pub starts_at: DateTime<Utc>,
    pub ends_at: DateTime<Utc>,
    pub all_day: bool,
    pub timezone: String,
    pub rrule: Option<String>,
    pub status: CalendarEventStatus,
    pub attendees: Vec<String>,
}

/// Exports a calendar and its events into a valid RFC 5545 `.ics` document with CRLF line endings.
#[must_use]
pub fn export_calendar_ics(calendar: &CalendarSummary, events: &[CalendarEventSummary]) -> String {
    let mut lines = Vec::with_capacity(8 + events.len() * 12);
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
        let uid = event
            .external_uid
            .as_deref()
            .filter(|v| !v.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("{}@fdbase.local", event.id));
        lines.push(format!("UID:{}", escape_ics_text(&uid)));
        lines.push(format!(
            "DTSTAMP:{}",
            event.updated_at.format("%Y%m%dT%H%M%SZ")
        ));

        if event.all_day {
            let start_date = event.starts_at.date_naive();
            let end_date = if event.ends_at.date_naive() > start_date {
                event.ends_at.date_naive()
            } else {
                start_date + Duration::days(1)
            };
            lines.push(format!(
                "DTSTART;VALUE=DATE:{}",
                start_date.format("%Y%m%d")
            ));
            lines.push(format!("DTEND;VALUE=DATE:{}", end_date.format("%Y%m%d")));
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

        if let Some(rrule) = event.rrule.as_deref()
            && !rrule.trim().is_empty()
        {
            lines.push(format!("RRULE:{}", rrule.trim()));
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

        lines.push("END:VEVENT".to_string());
    }

    lines.push("END:VCALENDAR".to_string());
    let mut out = lines.join("\r\n");
    out.push_str("\r\n");
    out
}

/// Parses an RFC 5545 `.ics` document into [`ParsedIcsEvent`] records.
pub fn parse_ics_events(ics_content: &str) -> Result<Vec<ParsedIcsEvent>, AppError> {
    if ics_content.len() > MAX_ICS_BYTES {
        return Err(AppError::BadRequest(format!(
            "ICS payload exceeds maximum allowed size of {MAX_ICS_BYTES} bytes"
        )));
    }
    if ics_content.trim().is_empty() {
        return Err(AppError::BadRequest("ICS content cannot be empty".into()));
    }

    let unfolded = unfold_ics_lines(ics_content);
    let mut saw_vcalendar = false;
    let mut in_vevent = false;
    let mut calendar_tz = DEFAULT_TIMEZONE.to_string();
    let mut current = EventBuilder::default();
    let mut events = Vec::new();

    for line in unfolded {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let upper = trimmed.to_ascii_uppercase();
        if upper == "BEGIN:VCALENDAR" {
            saw_vcalendar = true;
            continue;
        }
        if upper == "END:VCALENDAR" {
            continue;
        }
        if upper == "BEGIN:VEVENT" {
            in_vevent = true;
            current = EventBuilder::default();
            continue;
        }
        if upper == "END:VEVENT" {
            if in_vevent {
                events.push(std::mem::take(&mut current).build(&calendar_tz)?);
                in_vevent = false;
            }
            continue;
        }

        let Some((prop_part, value_part)) = line.split_once(':') else {
            continue;
        };
        let (prop_name, params) = parse_property_header(prop_part);

        if !in_vevent {
            if prop_name == "X-WR-TIMEZONE" {
                let tz = unescape_ics_text(value_part.trim());
                if !tz.is_empty() {
                    calendar_tz = tz;
                }
            }
            continue;
        }

        match prop_name.as_str() {
            "UID" => {
                let val = unescape_ics_text(value_part.trim());
                if !val.is_empty() {
                    current.external_uid = Some(val);
                }
            }
            "SUMMARY" => {
                current.title = Some(unescape_ics_text(value_part.trim()));
            }
            "DESCRIPTION" => {
                current.description = unescape_ics_text(value_part);
            }
            "LOCATION" => {
                current.location = unescape_ics_text(value_part.trim());
            }
            "DTSTART" => {
                let (dt, all_day, tz) =
                    parse_ics_datetime(value_part.trim(), &params, &calendar_tz)?;
                current.starts_at = Some(dt);
                current.all_day = all_day;
                if let Some(tz_name) = tz {
                    current.timezone = Some(tz_name);
                }
            }
            "DTEND" => {
                let (dt, _, _) = parse_ics_datetime(value_part.trim(), &params, &calendar_tz)?;
                current.ends_at = Some(dt);
            }
            "DURATION" => {
                current.duration = Some(parse_ics_duration(value_part.trim())?);
            }
            "RRULE" => {
                let canonical = validate_rrule(value_part.trim())?;
                current.rrule = Some(canonical);
            }
            "STATUS" => {
                current.status = Some(match value_part.trim().to_ascii_uppercase().as_str() {
                    "TENTATIVE" => CalendarEventStatus::Tentative,
                    "CANCELLED" => CalendarEventStatus::Cancelled,
                    _ => CalendarEventStatus::Confirmed,
                });
            }
            "ATTENDEE" => {
                let raw_val = value_part.trim();
                let cleaned = raw_val
                    .strip_prefix("mailto:")
                    .or_else(|| raw_val.strip_prefix("MAILTO:"))
                    .unwrap_or(raw_val)
                    .trim();
                if !cleaned.is_empty() {
                    current.attendees.push(cleaned.to_string());
                }
            }
            _ => {}
        }
    }

    if !saw_vcalendar {
        return Err(AppError::BadRequest(
            "invalid ICS content: missing BEGIN:VCALENDAR".into(),
        ));
    }

    Ok(events)
}

#[derive(Default)]
struct EventBuilder {
    external_uid: Option<String>,
    title: Option<String>,
    description: String,
    location: String,
    starts_at: Option<DateTime<Utc>>,
    ends_at: Option<DateTime<Utc>>,
    duration: Option<Duration>,
    all_day: bool,
    timezone: Option<String>,
    rrule: Option<String>,
    status: Option<CalendarEventStatus>,
    attendees: Vec<String>,
}

impl EventBuilder {
    fn build(self, default_tz: &str) -> Result<ParsedIcsEvent, AppError> {
        let starts_at = self
            .starts_at
            .ok_or_else(|| AppError::BadRequest("ICS VEVENT is missing required DTSTART".into()))?;

        let ends_at = match self.ends_at {
            Some(end) if end > starts_at => end,
            Some(end) if end == starts_at => {
                if self.all_day {
                    starts_at + Duration::days(1)
                } else {
                    starts_at + Duration::hours(1)
                }
            }
            Some(_) => {
                return Err(AppError::BadRequest(
                    "ICS VEVENT has DTEND earlier than DTSTART".into(),
                ));
            }
            None => match self.duration {
                Some(dur) if dur > Duration::zero() => starts_at + dur,
                _ if self.all_day => starts_at + Duration::days(1),
                _ => starts_at + Duration::hours(1),
            },
        };

        let title = self
            .title
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| "(Untitled Event)".to_string());

        Ok(ParsedIcsEvent {
            external_uid: self.external_uid,
            title,
            description: self.description,
            location: self.location,
            starts_at,
            ends_at,
            all_day: self.all_day,
            timezone: self.timezone.unwrap_or_else(|| default_tz.to_string()),
            rrule: self.rrule,
            status: self.status.unwrap_or(CalendarEventStatus::Confirmed),
            attendees: self.attendees,
        })
    }
}

/// Unfolds RFC 5545 folded continuation lines (`CRLF`/`LF` followed by single space or tab).
fn unfold_ics_lines(raw: &str) -> Vec<String> {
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

fn parse_property_header(header: &str) -> (String, Vec<(String, String)>) {
    let mut segments = header.split(';');
    let name = segments
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_uppercase();
    let mut params = Vec::new();
    for seg in segments {
        if let Some((k, v)) = seg.split_once('=') {
            params.push((
                k.trim().to_ascii_uppercase(),
                v.trim().trim_matches('"').to_string(),
            ));
        }
    }
    (name, params)
}

fn parse_ics_datetime(
    val: &str,
    params: &[(String, String)],
    default_tz: &str,
) -> Result<(DateTime<Utc>, bool, Option<String>), AppError> {
    let is_date_param = params
        .iter()
        .any(|(k, v)| k == "VALUE" && v.eq_ignore_ascii_case("DATE"));
    let tzid = params
        .iter()
        .find(|(k, _)| k == "TZID")
        .map(|(_, v)| v.clone());

    if is_date_param || (val.len() == 8 && val.chars().all(|c| c.is_ascii_digit())) {
        let date = NaiveDate::parse_from_str(val, "%Y%m%d")
            .map_err(|_| AppError::BadRequest(format!("invalid ICS DATE value '{val}'")))?;
        let Some(naive) = date.and_hms_opt(0, 0, 0) else {
            return Err(AppError::BadRequest(format!("invalid ICS DATE '{val}'")));
        };
        return Ok((
            DateTime::<Utc>::from_naive_utc_and_offset(naive, Utc),
            true,
            tzid,
        ));
    }

    if val.ends_with('Z') || val.ends_with('z') {
        let upper = val.to_ascii_uppercase();
        let naive = NaiveDateTime::parse_from_str(&upper, "%Y%m%dT%H%M%SZ")
            .map_err(|_| AppError::BadRequest(format!("invalid ICS UTC timestamp '{val}'")))?;
        return Ok((
            DateTime::<Utc>::from_naive_utc_and_offset(naive, Utc),
            false,
            Some(DEFAULT_TIMEZONE.to_string()),
        ));
    }

    let naive = NaiveDateTime::parse_from_str(val, "%Y%m%dT%H%M%S")
        .map_err(|_| AppError::BadRequest(format!("invalid ICS timestamp '{val}'")))?;
    let effective_tz = tzid.as_deref().unwrap_or(default_tz);
    let offset = resolve_timezone_offset(effective_tz);
    let Some(local_dt) = offset.from_local_datetime(&naive).earliest() else {
        return Err(AppError::BadRequest(format!(
            "ambiguous ICS timestamp '{val}'"
        )));
    };
    Ok((local_dt.with_timezone(&Utc), false, tzid))
}

/// Parses an ISO 8601 / RFC 5545 duration string such as `PT1H30M`, `P1D`, `PT45M`.
fn parse_ics_duration(raw: &str) -> Result<Duration, AppError> {
    let s = raw.trim().to_ascii_uppercase();
    let Some(rest) = s.strip_prefix('P').or_else(|| s.strip_prefix("+P")) else {
        return Err(AppError::BadRequest(format!(
            "invalid ICS DURATION '{raw}'"
        )));
    };

    let mut total_secs: i64 = 0;
    let mut in_time = false;
    let mut num_buf = String::new();

    for ch in rest.chars() {
        if ch == 'T' {
            in_time = true;
            continue;
        }
        if ch.is_ascii_digit() {
            num_buf.push(ch);
            continue;
        }
        let n = num_buf
            .parse::<i64>()
            .map_err(|_| AppError::BadRequest(format!("invalid ICS DURATION '{raw}'")))?;
        num_buf.clear();

        match (in_time, ch) {
            (false, 'W') => total_secs = total_secs.saturating_add(n.saturating_mul(7 * 86_400)),
            (false, 'D') => total_secs = total_secs.saturating_add(n.saturating_mul(86_400)),
            (true, 'H') => total_secs = total_secs.saturating_add(n.saturating_mul(3_600)),
            (true, 'M') => total_secs = total_secs.saturating_add(n.saturating_mul(60)),
            (true, 'S') => total_secs = total_secs.saturating_add(n),
            _ => {
                return Err(AppError::BadRequest(format!(
                    "unsupported ICS DURATION unit '{ch}' in '{raw}'"
                )));
            }
        }
    }

    if total_secs <= 0 {
        return Err(AppError::BadRequest(format!(
            "ICS DURATION must be positive: '{raw}'"
        )));
    }
    Ok(Duration::seconds(total_secs))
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
            attendees: vec![
                "alice@fdbase.local".to_string(),
                "bob@fdbase.local".to_string(),
            ],
            linked_uris: Vec::new(),
            external_uid: Some("arch-review-001@fdbase.local".to_string()),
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
            attendees: Vec::new(),
            linked_uris: Vec::new(),
            external_uid: Some("release-day@fdbase.local".to_string()),
            created_by: None,
            created_at: now,
            updated_at: now,
        };

        let ics = export_calendar_ics(&cal, &[timed_event.clone(), all_day_event.clone()]);
        assert!(ics.contains("\r\n"));
        assert!(ics.contains("PRODID:-//FDBase//Calendar//EN"));
        assert!(ics.contains("DTSTART;VALUE=DATE:20260510"));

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
        assert_eq!(parsed[0].attendees, timed_event.attendees);

        assert_eq!(parsed[1].external_uid, all_day_event.external_uid);
        assert_eq!(parsed[1].title, all_day_event.title);
        assert!(parsed[1].all_day);
        assert_eq!(parsed[1].starts_at, all_day_event.starts_at);
        assert_eq!(parsed[1].ends_at, all_day_event.ends_at);
        assert_eq!(parsed[1].status, CalendarEventStatus::Tentative);
        Ok(())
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
        // 10:00 Asia/Shanghai (+08:00) == 02:00 UTC
        assert_eq!(parsed[0].starts_at, utc(2026, 6, 1, 2, 0)?);
        assert_eq!(parsed[0].ends_at, utc(2026, 6, 1, 3, 30)?);
        assert_eq!(parsed[0].timezone, "Asia/Shanghai");

        assert!(matches!(
            parse_ics_events("NOT A CALENDAR"),
            Err(AppError::BadRequest(_))
        ));
        Ok(())
    }
}
