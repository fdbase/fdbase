//! Thin isolation adapter over `calcard-next` (MIT OR Apache-2.0) for RFC 5545 ICS parsing.
//!
//! No `calcard_next` types leak outside this module so the underlying parser can be swapped
//! cleanly without touching callers or `fdbase-proto`.

use std::collections::{BTreeSet, HashMap};

use calcard_next::common::PartialDateTime;
use calcard_next::common::timezone::Tz as CalcardTz;
use calcard_next::icalendar::{
    ICalendar, ICalendarComponent, ICalendarComponentType, ICalendarEntry, ICalendarParameterName,
    ICalendarParameterValue, ICalendarPeriod, ICalendarProperty, ICalendarStatus,
    ICalendarTransparency, ICalendarValue, ICalendarValueType, timezone::TzResolver,
};
use calcard_next::{Entry, Parser};
use chrono::{DateTime, Duration, FixedOffset, NaiveDate, SecondsFormat, TimeZone, Utc};
use fdbase_proto::dto::calendar::CalendarEventTransparency;
use fdbase_proto::{AppError, CalendarEventStatus};

use crate::domain::{
    CalendarTimezone, DEFAULT_TIMEZONE, MAX_ICS_BYTES, format_fixed_offset,
    normalize_windows_or_display_timezone, parse_timezone,
};
use crate::ics::ParsedIcsEvent;
use crate::rrule::validate_rrule;

/// Parses an RFC 5545 `.ics` document into [`ParsedIcsEvent`] records using `calcard-next`.
///
/// Properly handles:
/// - Quoted property parameters containing colons (e.g. `TZID="(UTC+08:00) Beijing"`, `DIR="ldap://..."`)
/// - `VTIMEZONE` definitions and Outlook/Exchange Windows TZID mappings
/// - Nested `VALARM` isolation (only direct `VEVENT` children of `VCALENDAR` are extracted)
/// - `RECURRENCE-ID`, `SEQUENCE`, `LAST-MODIFIED`, `RDATE`, `EXDATE`, `RRULE`, `DURATION`
pub(crate) fn parse_ics_document(ics_content: &str) -> Result<Vec<ParsedIcsEvent>, AppError> {
    if ics_content.len() > MAX_ICS_BYTES {
        return Err(AppError::BadRequest(format!(
            "ICS payload exceeds maximum allowed size of {MAX_ICS_BYTES} bytes"
        )));
    }
    if ics_content.trim().is_empty() {
        return Err(AppError::BadRequest("ICS content cannot be empty".into()));
    }

    let mut parser = Parser::new(ics_content);
    let mut saw_vcalendar = false;
    let mut events = Vec::new();

    loop {
        match parser.entry() {
            Entry::ICalendar(cal) => {
                if let Some(root) = cal.components.first()
                    && root.component_type == ICalendarComponentType::VCalendar
                {
                    saw_vcalendar = true;
                    extract_calendar_events(&cal, root, &mut events)?;
                }
            }
            Entry::Eof => break,
            Entry::TooManyComponents => {
                return Err(AppError::BadRequest(
                    "ICS payload contains too many nested components".into(),
                ));
            }
            Entry::VCard(_)
            | Entry::InvalidLine(_)
            | Entry::UnexpectedComponentEnd { .. }
            | Entry::UnterminatedComponent(_) => {
                // Skip non-calendar lines or malformed preamble; validated via `saw_vcalendar`.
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

fn extract_calendar_events(
    cal: &ICalendar,
    root: &ICalendarComponent,
    out: &mut Vec<ParsedIcsEvent>,
) -> Result<(), AppError> {
    let tz_resolver = cal.build_tz_resolver();
    let vtz_fallback = extract_vtimezone_fallback_offsets(cal);

    let (calendar_tz_name, calendar_tz) =
        extract_calendar_default_tz(root, &tz_resolver, &vtz_fallback);

    let ctx = TzContext {
        resolver: &tz_resolver,
        vtz_fallback: &vtz_fallback,
        default_name: &calendar_tz_name,
        default_tz: calendar_tz,
    };

    for &comp_id in &root.component_ids {
        let Some(comp) = cal.component_by_id(comp_id) else {
            continue;
        };
        if comp.component_type != ICalendarComponentType::VEvent {
            continue;
        }
        out.push(parse_vevent(comp, &ctx)?);
    }

    Ok(())
}

struct TzContext<'a> {
    resolver: &'a TzResolver<&'a str>,
    vtz_fallback: &'a HashMap<String, FixedOffset>,
    default_name: &'a str,
    default_tz: CalendarTimezone,
}

impl TzContext<'_> {
    fn resolve(&self, raw_tzid: &str) -> (String, CalendarTimezone) {
        let cleaned = raw_tzid.trim().trim_matches('"').trim();
        if cleaned.is_empty() {
            return (self.default_name.to_string(), self.default_tz);
        }

        // 1. Direct Windows/display mapping (e.g. "China Standard Time", "(UTC+08:00) Beijing").
        if let Some(normalized) = normalize_windows_or_display_timezone(cleaned)
            && let Ok(parsed) = parse_timezone(&normalized)
        {
            return (normalized, parsed);
        }

        // 2. Direct IANA / UTC / fixed offset.
        if let Ok(parsed) = parse_timezone(cleaned) {
            return (canonical_tz_label(cleaned), parsed);
        }

        // 3. calcard-next VTIMEZONE + 300+ Windows/CDO/LIC registry resolver.
        if let Some(calcard_tz) = self.resolver.resolve(cleaned)
            && let Some(resolved) = calcard_tz_to_domain(calcard_tz)
        {
            return resolved;
        }

        // 4. Custom VTIMEZONE STANDARD/DAYLIGHT TZOFFSETTO fallback.
        if let Some(&offset) = self.vtz_fallback.get(cleaned) {
            return (format_fixed_offset(offset), CalendarTimezone::Fixed(offset));
        }

        tracing::warn!(
            tzid = %cleaned,
            fallback_tz = %self.default_name,
            "unrecognized ICS TZID, falling back to calendar timezone"
        );
        (self.default_name.to_string(), self.default_tz)
    }
}

fn extract_calendar_default_tz(
    root: &ICalendarComponent,
    resolver: &TzResolver<&str>,
    vtz_fallback: &HashMap<String, FixedOffset>,
) -> (String, CalendarTimezone) {
    let base_ctx = TzContext {
        resolver,
        vtz_fallback,
        default_name: DEFAULT_TIMEZONE,
        default_tz: CalendarTimezone::utc(),
    };
    for entry in &root.entries {
        if let ICalendarProperty::Other(name) = &entry.name
            && name.eq_ignore_ascii_case("X-WR-TIMEZONE")
            && let Some(raw) = entry.values.first().and_then(|v| v.as_text())
            && !raw.trim().is_empty()
        {
            return base_ctx.resolve(raw);
        }
    }
    (DEFAULT_TIMEZONE.to_string(), CalendarTimezone::utc())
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

        let mut standard_offset: Option<FixedOffset> = None;
        let mut daylight_offset: Option<FixedOffset> = None;

        for &child_id in &tz_comp.component_ids {
            let Some(child) = cal.component_by_id(child_id) else {
                continue;
            };
            let offset_opt = child
                .property(&ICalendarProperty::Tzoffsetto)
                .and_then(|e| e.values.first())
                .and_then(|v| v.as_partial_date_time())
                .and_then(partial_offset_to_fixed);
            match child.component_type {
                ICalendarComponentType::Standard if standard_offset.is_none() => {
                    standard_offset = offset_opt;
                }
                ICalendarComponentType::Daylight if daylight_offset.is_none() => {
                    daylight_offset = offset_opt;
                }
                _ => {}
            }
        }

        if let Some(offset) = standard_offset.or(daylight_offset) {
            map.insert(tzid, offset);
        }
    }
    map
}

fn partial_offset_to_fixed(pdt: &PartialDateTime) -> Option<FixedOffset> {
    let hours = i32::from(pdt.tz_hour?);
    let mins = i32::from(pdt.tz_minute.unwrap_or(0));
    let secs = hours
        .saturating_mul(3600)
        .saturating_add(mins.saturating_mul(60));
    let signed = if pdt.tz_minus { -secs } else { secs };
    FixedOffset::east_opt(signed)
}

fn calcard_tz_to_domain(tz: CalcardTz) -> Option<(String, CalendarTimezone)> {
    match tz {
        CalcardTz::Floating => None,
        CalcardTz::Fixed(offset) => {
            let fixed = FixedOffset::east_opt(offset.seconds())?;
            Some((format_fixed_offset(fixed), CalendarTimezone::Fixed(fixed)))
        }
        CalcardTz::Tz(iana) => {
            let raw_name = iana.name();
            let canonical = canonical_tz_label(raw_name);
            let parsed = parse_timezone(&canonical).ok()?;
            Some((canonical, parsed))
        }
    }
}

fn canonical_tz_label(name: &str) -> String {
    let trimmed = name.trim();
    if trimmed.eq_ignore_ascii_case("Etc/UTC")
        || trimmed.eq_ignore_ascii_case("Etc/GMT")
        || trimmed.eq_ignore_ascii_case("UTC")
    {
        DEFAULT_TIMEZONE.to_string()
    } else {
        trimmed.to_string()
    }
}

fn parse_vevent(
    comp: &ICalendarComponent,
    ctx: &TzContext<'_>,
) -> Result<ParsedIcsEvent, AppError> {
    let mut external_uid: Option<String> = None;
    let mut recurrence_id: Option<String> = None;
    let mut sequence: Option<i32> = None;
    let mut last_modified: Option<DateTime<Utc>> = None;
    let mut title: Option<String> = None;
    let mut description = String::new();
    let mut location = String::new();
    let mut starts_at: Option<DateTime<Utc>> = None;
    let mut ends_at: Option<DateTime<Utc>> = None;
    let mut duration: Option<Duration> = None;
    let mut all_day = false;
    let mut timezone: Option<String> = None;
    let mut rrule: Option<String> = None;
    let mut status: Option<CalendarEventStatus> = None;
    let mut transparency: Option<CalendarEventTransparency> = None;
    let mut exdates: Vec<String> = Vec::new();
    let mut rdates: BTreeSet<String> = BTreeSet::new();
    let mut attendees: Vec<String> = Vec::new();
    let mut linked_uris: Vec<String> = Vec::new();

    for entry in &comp.entries {
        match &entry.name {
            ICalendarProperty::Uid => {
                if let Some(val) = first_text(entry) {
                    let trimmed = val.trim();
                    if !trimmed.is_empty() {
                        external_uid = Some(trimmed.to_string());
                    }
                }
            }
            ICalendarProperty::RecurrenceId => {
                if let Some(parsed) = parse_entry_datetime(entry, ctx)? {
                    recurrence_id = Some(format_recurrence_stamp(parsed.dt, parsed.is_date));
                }
            }
            ICalendarProperty::Sequence => {
                if let Some(val) = entry.values.first() {
                    let parsed = match val {
                        ICalendarValue::Integer(n) => i32::try_from(*n).ok(),
                        ICalendarValue::Text(s) => s.trim().parse::<i32>().ok(),
                        _ => None,
                    };
                    if let Some(seq) = parsed {
                        sequence = Some(seq);
                    }
                }
            }
            ICalendarProperty::LastModified => {
                if let Some(parsed) = parse_entry_datetime(entry, ctx)? {
                    last_modified = Some(parsed.dt);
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
                if let Some(parsed) = parse_entry_datetime(entry, ctx)? {
                    starts_at = Some(parsed.dt);
                    all_day = parsed.is_date;
                    if let Some(tz_name) = parsed.tz_name {
                        timezone = Some(tz_name);
                    }
                }
            }
            ICalendarProperty::Dtend => {
                if let Some(parsed) = parse_entry_datetime(entry, ctx)? {
                    ends_at = Some(parsed.dt);
                }
            }
            ICalendarProperty::Duration => {
                if let Some(ICalendarValue::Duration(d)) = entry.values.first() {
                    let secs = d.as_seconds();
                    if secs <= 0 {
                        return Err(AppError::BadRequest("ICS DURATION must be positive".into()));
                    }
                    duration = Some(Duration::seconds(secs));
                } else if let Some(raw) = first_text(entry) {
                    return Err(AppError::BadRequest(format!(
                        "invalid ICS DURATION '{raw}'"
                    )));
                }
            }
            ICalendarProperty::Rrule => {
                if let Some(val) = entry.values.first() {
                    let raw_rule = match val {
                        ICalendarValue::RecurrenceRule(rule) => rule.to_string(),
                        ICalendarValue::Text(s) => s.trim().to_string(),
                        _ => String::new(),
                    };
                    if !raw_rule.is_empty() {
                        rrule = Some(validate_rrule(&raw_rule)?);
                    }
                }
            }
            ICalendarProperty::Status => {
                if let Some(val) = entry.values.first() {
                    status = Some(match val {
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
                    });
                }
            }
            ICalendarProperty::Transp => {
                if let Some(val) = entry.values.first() {
                    transparency = Some(match val {
                        ICalendarValue::Transparency(ICalendarTransparency::Transparent) => {
                            CalendarEventTransparency::Transparent
                        }
                        ICalendarValue::Transparency(ICalendarTransparency::Opaque) => {
                            CalendarEventTransparency::Opaque
                        }
                        ICalendarValue::Text(s) if s.trim().eq_ignore_ascii_case("TRANSPARENT") => {
                            CalendarEventTransparency::Transparent
                        }
                        _ => CalendarEventTransparency::Opaque,
                    });
                }
            }
            ICalendarProperty::Exdate => {
                let is_date_param = has_date_value_param(entry);
                let tzid = entry.tz_id();
                for val in &entry.values {
                    if let ICalendarValue::PartialDateTime(pdt) = val {
                        let parsed = convert_partial_datetime(pdt, is_date_param, tzid, ctx)?;
                        exdates.push(format_recurrence_stamp(parsed.dt, parsed.is_date));
                    }
                }
            }
            ICalendarProperty::Rdate => {
                let is_date_param = has_date_value_param(entry);
                let tzid = entry.tz_id();
                for val in &entry.values {
                    let pdt_opt = match val {
                        ICalendarValue::PartialDateTime(pdt) => Some(pdt.as_ref()),
                        ICalendarValue::Period(ICalendarPeriod::Range { start, .. })
                        | ICalendarValue::Period(ICalendarPeriod::Duration { start, .. }) => {
                            Some(start)
                        }
                        _ => None,
                    };
                    if let Some(pdt) = pdt_opt {
                        let parsed = convert_partial_datetime(pdt, is_date_param, tzid, ctx)?;
                        rdates.insert(format_recurrence_stamp(parsed.dt, parsed.is_date));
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

    let starts_at = starts_at
        .ok_or_else(|| AppError::BadRequest("ICS VEVENT is missing required DTSTART".into()))?;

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
            return Err(AppError::BadRequest(
                "ICS VEVENT has DTEND earlier than DTSTART".into(),
            ));
        }
        None => match duration {
            Some(dur) if dur > Duration::zero() => starts_at + dur,
            _ if all_day => starts_at + Duration::days(1),
            _ => starts_at + Duration::hours(1),
        },
    };

    let title = title
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| "(Untitled Event)".to_string());

    Ok(ParsedIcsEvent {
        external_uid,
        recurrence_id,
        sequence,
        last_modified,
        title,
        description,
        location,
        starts_at,
        ends_at,
        all_day,
        timezone: timezone.unwrap_or_else(|| ctx.default_name.to_string()),
        rrule,
        rdates: rdates.into_iter().collect(),
        status: status.unwrap_or(CalendarEventStatus::Confirmed),
        transparency: transparency.unwrap_or(CalendarEventTransparency::Opaque),
        exdates,
        attendees,
        linked_uris,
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
) -> Result<Option<ParsedDateTime>, AppError> {
    let Some(val) = entry.values.first() else {
        return Ok(None);
    };
    let is_date_param = has_date_value_param(entry);
    let tzid = entry.tz_id();

    match val {
        ICalendarValue::PartialDateTime(pdt) => {
            convert_partial_datetime(pdt, is_date_param, tzid, ctx).map(Some)
        }
        ICalendarValue::Text(raw) => Err(AppError::BadRequest(format!(
            "invalid ICS datetime value '{raw}'"
        ))),
        _ => Ok(None),
    }
}

fn convert_partial_datetime(
    pdt: &PartialDateTime,
    is_date_param: bool,
    tzid: Option<&str>,
    ctx: &TzContext<'_>,
) -> Result<ParsedDateTime, AppError> {
    let (Some(year), Some(month), Some(day)) = (pdt.year, pdt.month, pdt.day) else {
        return Err(AppError::BadRequest(
            "invalid ICS datetime: missing year/month/day".into(),
        ));
    };
    let date = NaiveDate::from_ymd_opt(i32::from(year), u32::from(month), u32::from(day))
        .ok_or_else(|| {
            AppError::BadRequest(format!("invalid ICS date {year:04}-{month:02}-{day:02}"))
        })?;

    let is_date_only =
        is_date_param || (pdt.hour.is_none() && pdt.minute.is_none() && pdt.second.is_none());
    if is_date_only {
        let Some(naive) = date.and_hms_opt(0, 0, 0) else {
            return Err(AppError::BadRequest("invalid ICS DATE midnight".into()));
        };
        let resolved_tz_name = tzid.map(|id| ctx.resolve(id).0);
        return Ok(ParsedDateTime {
            dt: DateTime::<Utc>::from_naive_utc_and_offset(naive, Utc),
            is_date: true,
            tz_name: resolved_tz_name,
        });
    }

    let hour = u32::from(pdt.hour.unwrap_or(0));
    let minute = u32::from(pdt.minute.unwrap_or(0));
    let second = u32::from(pdt.second.unwrap_or(0).min(59));
    let Some(naive) = date.and_hms_opt(hour, minute, second) else {
        return Err(AppError::BadRequest(format!(
            "invalid ICS time {hour:02}:{minute:02}:{second:02}"
        )));
    };

    if let Some(fixed_offset) = partial_offset_to_fixed(pdt) {
        let utc_dt = fixed_offset
            .from_local_datetime(&naive)
            .earliest()
            .map(|dt| dt.with_timezone(&Utc))
            .ok_or_else(|| AppError::BadRequest("ambiguous ICS UTC/offset timestamp".into()))?;
        let tz_label = if let Some(id) = tzid {
            Some(ctx.resolve(id).0)
        } else {
            Some(format_fixed_offset(fixed_offset))
        };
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

    let Some(utc_dt) = tz.local_to_utc(naive) else {
        return Err(AppError::BadRequest(format!(
            "ambiguous ICS timestamp '{naive}'"
        )));
    };
    Ok(ParsedDateTime {
        dt: utc_dt,
        is_date: false,
        tz_name: tz_label,
    })
}

fn format_recurrence_stamp(dt: DateTime<Utc>, is_date: bool) -> String {
    if is_date {
        dt.date_naive().format("%Y-%m-%d").to_string()
    } else {
        dt.to_rfc3339_opts(SecondsFormat::Secs, true)
    }
}
