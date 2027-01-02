//! Thin isolated RFC 5545 ICS feed parser over `calcard-next` (MIT OR Apache-2.0)
//! with per-VEVENT fault isolation so one malformed event never aborts an entire feed sync.
//!
//! No `calcard_next` types leak outside this module.

use std::collections::HashMap;

use calcard_next::common::PartialDateTime;
use calcard_next::common::timezone::Tz as CalcardTz;
use calcard_next::icalendar::{
    ICalendar, ICalendarComponent, ICalendarComponentType, ICalendarEntry, ICalendarParameterName,
    ICalendarParameterValue, ICalendarProperty, ICalendarStatus, ICalendarTransparency,
    ICalendarValue, ICalendarValueType, timezone::TzResolver,
};
use calcard_next::{Entry, Parser};
use chrono::{
    DateTime, Duration, FixedOffset, LocalResult, NaiveDate, SecondsFormat, TimeZone, Utc,
};
use chrono_tz::Tz;
use fdbase_proto::CalendarEventStatus;
use fdbase_proto::dto::calendar::CalendarEventTransparency;

use crate::connector::{CanonicalEvent, ItemParseError, SyncError};

/// Result of fault-tolerant ICS feed parsing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedFeed {
    pub calendar_name: Option<String>,
    pub calendar_timezone: String,
    pub events: Vec<CanonicalEvent>,
    pub item_errors: Vec<ItemParseError>,
}

/// Parses an RFC 5545 ICS feed into [`CanonicalEvent`] records with per-item fault isolation.
///
/// Envelope-level failures (empty body or missing `BEGIN:VCALENDAR`) return `Err(SyncError::Parse)`.
/// Individual malformed `VEVENT` blocks are recorded in `ParsedFeed::item_errors` without aborting
/// the remaining valid events in the feed.
pub fn parse_ics_feed_tolerant(
    ics_content: &str,
    default_timezone: &str,
    sync_origin: &str,
) -> Result<ParsedFeed, SyncError> {
    if ics_content.trim().is_empty() {
        return Err(SyncError::Parse("empty ICS response body".into()));
    }

    let mut parser = Parser::new(ics_content);
    let mut saw_vcalendar = false;
    let mut calendar_name: Option<String> = None;
    let mut resolved_cal_tz = canonical_tz_label(default_timezone);
    let mut events = Vec::new();
    let mut item_errors = Vec::new();

    loop {
        match parser.entry() {
            Entry::ICalendar(cal) => {
                if let Some(root) = cal.components.first()
                    && root.component_type == ICalendarComponentType::VCalendar
                {
                    saw_vcalendar = true;
                    let (name_opt, tz_name) = extract_calendar_events_tolerant(
                        &cal,
                        root,
                        default_timezone,
                        sync_origin,
                        &mut events,
                        &mut item_errors,
                    );
                    if calendar_name.is_none() {
                        calendar_name = name_opt;
                    }
                    resolved_cal_tz = tz_name;
                }
            }
            Entry::Eof => break,
            Entry::TooManyComponents => {
                return Err(SyncError::Parse(
                    "ICS feed exceeds maximum nested component limit".into(),
                ));
            }
            Entry::VCard(_)
            | Entry::InvalidLine(_)
            | Entry::UnexpectedComponentEnd { .. }
            | Entry::UnterminatedComponent(_) => {}
            _ => {}
        }
    }

    if !saw_vcalendar {
        return Err(SyncError::Parse(
            "invalid ICS feed: missing BEGIN:VCALENDAR".into(),
        ));
    }

    Ok(ParsedFeed {
        calendar_name,
        calendar_timezone: resolved_cal_tz,
        events,
        item_errors,
    })
}

#[derive(Debug, Clone, Copy)]
enum ResolvedTz {
    Iana(Tz),
    Fixed(FixedOffset),
}

impl ResolvedTz {
    fn local_to_utc(self, naive: chrono::NaiveDateTime) -> Option<DateTime<Utc>> {
        match self {
            Self::Fixed(offset) => offset
                .from_local_datetime(&naive)
                .earliest()
                .map(|dt| dt.with_timezone(&Utc)),
            Self::Iana(tz) => match tz.from_local_datetime(&naive) {
                LocalResult::Single(dt) => Some(dt.with_timezone(&Utc)),
                LocalResult::Ambiguous(early, _) => Some(early.with_timezone(&Utc)),
                LocalResult::None => {
                    use chrono::Offset as _;
                    let before = naive - Duration::hours(2);
                    let pre_offset = tz
                        .from_local_datetime(&before)
                        .earliest()
                        .map(|dt| dt.offset().fix())?;
                    pre_offset
                        .from_local_datetime(&naive)
                        .single()
                        .map(|dt| dt.with_timezone(&Utc))
                }
            },
        }
    }
}

struct TzContext<'a> {
    resolver: &'a TzResolver<&'a str>,
    vtz_fallback: &'a HashMap<String, FixedOffset>,
    default_name: String,
    default_tz: ResolvedTz,
}

impl TzContext<'_> {
    fn resolve(&self, raw_tzid: &str) -> (String, ResolvedTz) {
        let cleaned = raw_tzid.trim().trim_matches('"').trim();
        if cleaned.is_empty() {
            return (self.default_name.clone(), self.default_tz);
        }
        if let Some(parsed) = parse_iana_or_fixed(cleaned) {
            return parsed;
        }
        if let Some(calcard_tz) = self.resolver.resolve(cleaned)
            && let Some(resolved) = calcard_tz_to_resolved(calcard_tz)
        {
            return resolved;
        }
        if let Some(&offset) = self.vtz_fallback.get(cleaned) {
            return (format_fixed_offset(offset), ResolvedTz::Fixed(offset));
        }
        (self.default_name.clone(), self.default_tz)
    }
}

fn extract_calendar_events_tolerant(
    cal: &ICalendar,
    root: &ICalendarComponent,
    fallback_tz_name: &str,
    sync_origin: &str,
    events: &mut Vec<CanonicalEvent>,
    item_errors: &mut Vec<ItemParseError>,
) -> (Option<String>, String) {
    let resolver = cal.build_tz_resolver();
    let vtz_fallback = extract_vtimezone_fallback_offsets(cal);
    let (base_name, base_tz) = parse_iana_or_fixed(fallback_tz_name)
        .unwrap_or_else(|| ("UTC".to_string(), ResolvedTz::Iana(chrono_tz::UTC)));

    let mut cal_name: Option<String> = None;
    let mut cal_tz_name = base_name.clone();
    let mut cal_tz = base_tz;

    let probe_ctx = TzContext {
        resolver: &resolver,
        vtz_fallback: &vtz_fallback,
        default_name: base_name,
        default_tz: base_tz,
    };

    for entry in &root.entries {
        if let ICalendarProperty::Other(name) = &entry.name {
            if name.eq_ignore_ascii_case("X-WR-CALNAME")
                && let Some(raw) = first_text(entry)
                && !raw.trim().is_empty()
            {
                cal_name = Some(raw.trim().to_string());
            } else if name.eq_ignore_ascii_case("X-WR-TIMEZONE")
                && let Some(raw) = first_text(entry)
                && !raw.trim().is_empty()
            {
                let (n, tz) = probe_ctx.resolve(&raw);
                cal_tz_name = n;
                cal_tz = tz;
            }
        }
    }

    let ctx = TzContext {
        resolver: &resolver,
        vtz_fallback: &vtz_fallback,
        default_name: cal_tz_name.clone(),
        default_tz: cal_tz,
    };

    for &comp_id in &root.component_ids {
        let Some(comp) = cal.component_by_id(comp_id) else {
            continue;
        };
        if comp.component_type != ICalendarComponentType::VEvent {
            continue;
        }
        match parse_vevent(comp, &ctx, sync_origin) {
            Ok(ev) => events.push(ev),
            Err(err) => item_errors.push(err),
        }
    }

    (cal_name, cal_tz_name)
}

fn parse_vevent(
    comp: &ICalendarComponent,
    ctx: &TzContext<'_>,
    sync_origin: &str,
) -> Result<CanonicalEvent, ItemParseError> {
    let mut external_uid: Option<String> = None;
    let mut recurrence_id: Option<String> = None;
    let mut sequence: Option<i32> = None;
    let mut title: Option<String> = None;
    let mut description = String::new();
    let mut location = String::new();
    let mut starts_at: Option<DateTime<Utc>> = None;
    let mut ends_at: Option<DateTime<Utc>> = None;
    let mut duration: Option<Duration> = None;
    let mut all_day = false;
    let mut timezone: Option<String> = None;
    let mut rrule: Option<String> = None;
    let mut status = CalendarEventStatus::Confirmed;
    let mut transparency = CalendarEventTransparency::Opaque;
    let mut exdates: Vec<String> = Vec::new();
    let mut attendees: Vec<String> = Vec::new();
    let mut linked_uris: Vec<String> = Vec::new();

    // First scan UID so any subsequent item error reports the offending UID.
    for entry in &comp.entries {
        if matches!(entry.name, ICalendarProperty::Uid)
            && let Some(val) = first_text(entry)
        {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                external_uid = Some(trimmed.to_string());
            }
        }
    }

    let make_err = |rid: Option<String>, reason: String| ItemParseError {
        external_uid: external_uid.clone(),
        recurrence_id: rid,
        reason,
    };

    for entry in &comp.entries {
        match &entry.name {
            ICalendarProperty::RecurrenceId => {
                if let Some(parsed) = parse_entry_datetime(entry, ctx)
                    .map_err(|reason| make_err(recurrence_id.clone(), reason))?
                {
                    recurrence_id = Some(format_recurrence_stamp(parsed.dt, parsed.is_date));
                }
            }
            ICalendarProperty::Sequence => {
                if let Some(val) = entry.values.first() {
                    sequence = match val {
                        ICalendarValue::Integer(n) => i32::try_from(*n).ok(),
                        ICalendarValue::Text(s) => s.trim().parse::<i32>().ok(),
                        _ => sequence,
                    };
                }
            }
            ICalendarProperty::Summary => {
                if let Some(val) = first_text(entry) {
                    title = Some(val.trim().to_string());
                }
            }
            ICalendarProperty::Description => {
                if let Some(val) = first_text(entry) {
                    description = val;
                }
            }
            ICalendarProperty::Location => {
                if let Some(val) = first_text(entry) {
                    location = val.trim().to_string();
                }
            }
            ICalendarProperty::Dtstart => {
                if let Some(parsed) = parse_entry_datetime(entry, ctx)
                    .map_err(|reason| make_err(recurrence_id.clone(), reason))?
                {
                    starts_at = Some(parsed.dt);
                    all_day = parsed.is_date;
                    if let Some(tz_name) = parsed.tz_name {
                        timezone = Some(tz_name);
                    }
                }
            }
            ICalendarProperty::Dtend => {
                if let Some(parsed) = parse_entry_datetime(entry, ctx)
                    .map_err(|reason| make_err(recurrence_id.clone(), reason))?
                {
                    ends_at = Some(parsed.dt);
                }
            }
            ICalendarProperty::Duration => {
                if let Some(ICalendarValue::Duration(d)) = entry.values.first() {
                    let secs = d.as_seconds();
                    if secs <= 0 {
                        return Err(make_err(
                            recurrence_id.clone(),
                            "ICS DURATION must be positive".into(),
                        ));
                    }
                    duration = Some(Duration::seconds(secs));
                }
            }
            ICalendarProperty::Rrule => {
                if let Some(val) = entry.values.first() {
                    let raw = match val {
                        ICalendarValue::RecurrenceRule(rule) => rule.to_string(),
                        ICalendarValue::Text(s) => s.trim().to_string(),
                        _ => String::new(),
                    };
                    if !raw.is_empty() {
                        rrule = Some(raw);
                    }
                }
            }
            ICalendarProperty::Status => {
                if let Some(val) = entry.values.first() {
                    status = match val {
                        ICalendarValue::Status(ICalendarStatus::Tentative) => {
                            CalendarEventStatus::Tentative
                        }
                        ICalendarValue::Status(ICalendarStatus::Cancelled) => {
                            CalendarEventStatus::Cancelled
                        }
                        ICalendarValue::Status(_) => CalendarEventStatus::Confirmed,
                        ICalendarValue::Text(s) => match s.trim().to_ascii_uppercase().as_str() {
                            "TENTATIVE" => CalendarEventStatus::Tentative,
                            "CANCELLED" => CalendarEventStatus::Cancelled,
                            _ => CalendarEventStatus::Confirmed,
                        },
                        _ => CalendarEventStatus::Confirmed,
                    };
                }
            }
            ICalendarProperty::Transp => {
                if let Some(val) = entry.values.first() {
                    transparency = match val {
                        ICalendarValue::Transparency(ICalendarTransparency::Transparent) => {
                            CalendarEventTransparency::Transparent
                        }
                        ICalendarValue::Text(s) if s.trim().eq_ignore_ascii_case("TRANSPARENT") => {
                            CalendarEventTransparency::Transparent
                        }
                        _ => CalendarEventTransparency::Opaque,
                    };
                }
            }
            ICalendarProperty::Exdate => {
                let is_date_param = has_date_value_param(entry);
                let tzid = entry.tz_id();
                for val in &entry.values {
                    if let ICalendarValue::PartialDateTime(pdt) = val
                        && let Ok(parsed) = convert_partial_datetime(pdt, is_date_param, tzid, ctx)
                    {
                        exdates.push(format_recurrence_stamp(parsed.dt, parsed.is_date));
                    }
                }
            }
            ICalendarProperty::Attendee => {
                if let Some(addr) = entry.calendar_address() {
                    let cleaned = addr.trim();
                    if !cleaned.is_empty() {
                        attendees.push(cleaned.to_string());
                    }
                }
            }
            ICalendarProperty::Other(name) if name.eq_ignore_ascii_case("X-FDBASE-LINKED-URI") => {
                if let Some(uri) = first_text(entry) {
                    let trimmed = uri.trim();
                    if !trimmed.is_empty() {
                        linked_uris.push(trimmed.to_string());
                    }
                }
            }
            _ => {}
        }
    }

    let uid = external_uid
        .clone()
        .ok_or_else(|| make_err(recurrence_id.clone(), "VEVENT missing required UID".into()))?;
    let starts_at = starts_at
        .ok_or_else(|| make_err(recurrence_id.clone(), "VEVENT missing DTSTART".into()))?;
    let ends_at = match ends_at {
        Some(end) if end > starts_at => end,
        Some(end) if end == starts_at => {
            if all_day {
                starts_at + Duration::days(1)
            } else {
                starts_at + Duration::hours(1)
            }
        }
        Some(_) => {
            return Err(make_err(
                recurrence_id.clone(),
                "VEVENT DTEND is earlier than DTSTART".into(),
            ));
        }
        None => match duration {
            Some(dur) if dur > Duration::zero() => starts_at + dur,
            _ if all_day => starts_at + Duration::days(1),
            _ => starts_at + Duration::hours(1),
        },
    };

    Ok(CanonicalEvent {
        external_uid: uid,
        recurrence_id,
        title: title
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| "(Untitled Event)".to_string()),
        description,
        location,
        starts_at,
        ends_at,
        all_day,
        timezone: timezone.unwrap_or_else(|| ctx.default_name.clone()),
        rrule,
        status,
        transparency,
        exdates,
        attendees,
        linked_uris,
        remote_etag: None,
        remote_href: None,
        sync_origin: Some(sync_origin.to_string()),
        sequence,
    })
}

fn first_text(entry: &ICalendarEntry) -> Option<String> {
    entry.values.first().and_then(|v| match v {
        ICalendarValue::Text(s) => Some(s.clone()),
        other => other.as_text().map(str::to_string),
    })
}

fn has_date_value_param(entry: &ICalendarEntry) -> bool {
    entry.parameters(&ICalendarParameterName::Value).any(|v| {
        matches!(v, ICalendarParameterValue::Value(ICalendarValueType::Date))
            || v.as_text().is_some_and(|s| s.eq_ignore_ascii_case("DATE"))
    })
}

struct ParsedDateTime {
    dt: DateTime<Utc>,
    is_date: bool,
    tz_name: Option<String>,
}

fn parse_entry_datetime(
    entry: &ICalendarEntry,
    ctx: &TzContext<'_>,
) -> Result<Option<ParsedDateTime>, String> {
    let Some(val) = entry.values.first() else {
        return Ok(None);
    };
    let is_date_param = has_date_value_param(entry);
    let tzid = entry.tz_id();
    match val {
        ICalendarValue::PartialDateTime(pdt) => {
            convert_partial_datetime(pdt, is_date_param, tzid, ctx).map(Some)
        }
        ICalendarValue::Text(raw) => Err(format!("invalid ICS datetime '{raw}'")),
        _ => Ok(None),
    }
}

fn convert_partial_datetime(
    pdt: &PartialDateTime,
    is_date_param: bool,
    tzid: Option<&str>,
    ctx: &TzContext<'_>,
) -> Result<ParsedDateTime, String> {
    let (Some(year), Some(month), Some(day)) = (pdt.year, pdt.month, pdt.day) else {
        return Err("missing year/month/day in ICS datetime".into());
    };
    let date = NaiveDate::from_ymd_opt(i32::from(year), u32::from(month), u32::from(day))
        .ok_or_else(|| format!("invalid ICS date {year:04}-{month:02}-{day:02}"))?;

    let is_date_only =
        is_date_param || (pdt.hour.is_none() && pdt.minute.is_none() && pdt.second.is_none());
    if is_date_only {
        let naive = date
            .and_hms_opt(0, 0, 0)
            .ok_or_else(|| "invalid midnight for ICS DATE".to_string())?;
        return Ok(ParsedDateTime {
            dt: DateTime::<Utc>::from_naive_utc_and_offset(naive, Utc),
            is_date: true,
            tz_name: tzid.map(|id| ctx.resolve(id).0),
        });
    }

    let hour = u32::from(pdt.hour.unwrap_or(0));
    let minute = u32::from(pdt.minute.unwrap_or(0));
    let second = u32::from(pdt.second.unwrap_or(0).min(59));
    let naive = date
        .and_hms_opt(hour, minute, second)
        .ok_or_else(|| format!("invalid ICS time {hour:02}:{minute:02}:{second:02}"))?;

    if let Some(fixed_offset) = partial_offset_to_fixed(pdt) {
        let utc_dt = fixed_offset
            .from_local_datetime(&naive)
            .earliest()
            .map(|dt| dt.with_timezone(&Utc))
            .ok_or_else(|| "ambiguous ICS offset timestamp".to_string())?;
        let tz_label = tzid
            .map(|id| ctx.resolve(id).0)
            .or_else(|| Some(format_fixed_offset(fixed_offset)));
        return Ok(ParsedDateTime {
            dt: utc_dt,
            is_date: false,
            tz_name: tz_label,
        });
    }

    let (tz_label, tz) = match tzid {
        Some(id) => {
            let (name, resolved) = ctx.resolve(id);
            (Some(name), resolved)
        }
        None => (None, ctx.default_tz),
    };
    let utc_dt = tz
        .local_to_utc(naive)
        .ok_or_else(|| format!("ambiguous ICS timestamp '{naive}'"))?;
    Ok(ParsedDateTime {
        dt: utc_dt,
        is_date: false,
        tz_name: tz_label,
    })
}

fn extract_vtimezone_fallback_offsets(cal: &ICalendar) -> HashMap<String, FixedOffset> {
    let mut map = HashMap::new();
    for tz_comp in cal.timezones() {
        let Some(tzid) = tz_comp
            .property(&ICalendarProperty::Tzid)
            .and_then(|e| e.values.first())
            .and_then(|v| v.as_text())
            .map(|s| s.trim().trim_matches('"').to_string())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let mut std_off = None;
        let mut dst_off = None;
        for &child_id in &tz_comp.component_ids {
            let Some(child) = cal.component_by_id(child_id) else {
                continue;
            };
            let off = child
                .property(&ICalendarProperty::Tzoffsetto)
                .and_then(|e| e.values.first())
                .and_then(|v| v.as_partial_date_time())
                .and_then(partial_offset_to_fixed);
            match child.component_type {
                ICalendarComponentType::Standard if std_off.is_none() => std_off = off,
                ICalendarComponentType::Daylight if dst_off.is_none() => dst_off = off,
                _ => {}
            }
        }
        if let Some(off) = std_off.or(dst_off) {
            map.insert(tzid, off);
        }
    }
    map
}

fn partial_offset_to_fixed(pdt: &PartialDateTime) -> Option<FixedOffset> {
    let secs = i32::from(pdt.tz_hour?)
        .saturating_mul(3600)
        .saturating_add(i32::from(pdt.tz_minute.unwrap_or(0)).saturating_mul(60));
    FixedOffset::east_opt(if pdt.tz_minus { -secs } else { secs })
}

fn calcard_tz_to_resolved(tz: CalcardTz) -> Option<(String, ResolvedTz)> {
    match tz {
        CalcardTz::Floating => None,
        CalcardTz::Fixed(off) => {
            let fixed = FixedOffset::east_opt(off.seconds())?;
            Some((format_fixed_offset(fixed), ResolvedTz::Fixed(fixed)))
        }
        CalcardTz::Tz(iana) => {
            let label = canonical_tz_label(iana.name());
            parse_iana_or_fixed(&label)
        }
    }
}

fn parse_iana_or_fixed(raw: &str) -> Option<(String, ResolvedTz)> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("UTC")
        || trimmed.eq_ignore_ascii_case("GMT")
        || trimmed.eq_ignore_ascii_case("Z")
        || trimmed.eq_ignore_ascii_case("Etc/UTC")
    {
        return Some(("UTC".to_string(), ResolvedTz::Iana(chrono_tz::UTC)));
    }
    if let Ok(iana) = trimmed.parse::<Tz>() {
        return Some((canonical_tz_label(iana.name()), ResolvedTz::Iana(iana)));
    }
    None
}

fn canonical_tz_label(name: &str) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("UTC")
        || trimmed.eq_ignore_ascii_case("Etc/UTC")
        || trimmed.eq_ignore_ascii_case("Etc/GMT")
    {
        "UTC".to_string()
    } else {
        trimmed.to_string()
    }
}

fn format_fixed_offset(offset: FixedOffset) -> String {
    let total = offset.local_minus_utc();
    if total == 0 {
        return "UTC".to_string();
    }
    let sign = if total < 0 { '-' } else { '+' };
    let abs = total.abs();
    format!("{sign}{:02}:{:02}", abs / 3600, (abs % 3600) / 60)
}

fn format_recurrence_stamp(dt: DateTime<Utc>, is_date: bool) -> String {
    if is_date {
        dt.date_naive().format("%Y-%m-%d").to_string()
    } else {
        dt.to_rfc3339_opts(SecondsFormat::Secs, true)
    }
}
