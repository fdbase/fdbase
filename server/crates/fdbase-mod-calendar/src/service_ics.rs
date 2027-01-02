//! Transactional RFC 5545 ICS import and export methods for [`CalendarService`].

use chrono::{DateTime, Utc};
use fdbase_proto::dto::calendar::{
    CalendarEventTransparency, CalendarSummary, ImportIcsRequest, ImportIcsResponse,
};
use fdbase_proto::{AppError, CalendarEventStatus, CalendarId, Principal};

use crate::domain::{
    validate_attendees, validate_event_description, validate_event_location, validate_event_title,
    validate_exdates, validate_linked_uris, validate_time_range, validate_timezone,
};
use crate::ics::{
    export_calendar_ics, parse_ics_events, prepare_import_events_with_recurrence_column,
};
use crate::repo::InsertEventParams;
use crate::repo_events::{insert_event_with_executor, upsert_event_by_external_uid_with_executor};
use crate::rrule::validate_rrule;
use crate::service::{CalendarService, ensure_calendar_writable, is_org_admin};

struct ValidatedImportEvent {
    title: String,
    description: String,
    location: String,
    starts_at: DateTime<Utc>,
    ends_at: DateTime<Utc>,
    all_day: bool,
    timezone: String,
    rrule: Option<String>,
    status: CalendarEventStatus,
    transparency: CalendarEventTransparency,
    exdates: Vec<String>,
    attendees: Vec<String>,
    linked_uris: Vec<String>,
    external_uid: Option<String>,
    recurrence_id: Option<String>,
}

impl CalendarService {
    /// Transactionally imports an RFC 5545 `.ics` document into `req.calendar_id`,
    /// upserting by `(calendar_id, external_uid, COALESCE(recurrence_id, ''))`.
    pub async fn import_ics(
        &self,
        principal: &Principal,
        req: ImportIcsRequest,
    ) -> Result<ImportIcsResponse, AppError> {
        let calendar = self.get_calendar(principal, req.calendar_id).await?;
        ensure_calendar_writable(&calendar)?;

        let parsed_events =
            prepare_import_events_with_recurrence_column(parse_ics_events(&req.ics_content)?);

        let mut validated = Vec::with_capacity(parsed_events.len());
        for parsed in parsed_events {
            let title = validate_event_title(&parsed.title)?;
            let description = validate_event_description(&parsed.description)?;
            let location = validate_event_location(&parsed.location)?;
            validate_time_range(parsed.starts_at, parsed.ends_at)?;
            let timezone = match validate_timezone(Some(&parsed.timezone)) {
                Ok(tz) => tz,
                Err(_) => {
                    tracing::warn!(
                        raw_timezone = %parsed.timezone,
                        fallback_timezone = %calendar.timezone,
                        "unrecognized imported event timezone, falling back to calendar timezone"
                    );
                    calendar.timezone.clone()
                }
            };
            let rrule = match parsed.rrule.as_deref() {
                Some(raw) if !raw.trim().is_empty() => Some(validate_rrule(raw)?),
                _ => None,
            };
            let exdates = validate_exdates(parsed.exdates)?;
            let attendees = validate_attendees(parsed.attendees)?;
            let linked_uris = validate_linked_uris(parsed.linked_uris)?;

            validated.push(ValidatedImportEvent {
                title,
                description,
                location,
                starts_at: parsed.starts_at,
                ends_at: parsed.ends_at,
                all_day: parsed.all_day,
                timezone,
                rrule,
                status: parsed.status,
                transparency: parsed.transparency,
                exdates,
                attendees,
                linked_uris,
                external_uid: parsed.external_uid,
                recurrence_id: parsed.recurrence_id,
            });
        }

        let mut tx =
            self.repo.db().pool().begin().await.map_err(|err| {
                AppError::Internal(format!("failed starting ICS import tx: {err}"))
            })?;

        let mut imported_count = 0usize;
        let mut updated_count = 0usize;
        let mut events = Vec::with_capacity(validated.len());

        for item in &validated {
            let params = InsertEventParams {
                calendar_id: calendar.id,
                org_id: principal.org_id,
                space_id: calendar.space_id,
                title: &item.title,
                description: &item.description,
                location: &item.location,
                starts_at: item.starts_at,
                ends_at: item.ends_at,
                all_day: item.all_day,
                timezone: &item.timezone,
                rrule: item.rrule.as_deref(),
                status: item.status,
                transparency: item.transparency,
                exdates: &item.exdates,
                attendees: &item.attendees,
                linked_uris: &item.linked_uris,
                external_uid: item.external_uid.as_deref(),
                recurrence_id: item.recurrence_id.as_deref(),
                created_by: principal.user_id,
            };

            if params.external_uid.is_some() {
                let (summary, was_inserted) =
                    upsert_event_by_external_uid_with_executor(&mut *tx, &params).await?;
                if was_inserted {
                    imported_count += 1;
                } else {
                    updated_count += 1;
                }
                events.push(summary);
            } else {
                let summary = insert_event_with_executor(&mut *tx, &params).await?;
                imported_count += 1;
                events.push(summary);
            }
        }

        tx.commit()
            .await
            .map_err(|err| AppError::Internal(format!("failed committing ICS import tx: {err}")))?;

        Ok(ImportIcsResponse {
            imported_count,
            updated_count,
            events,
        })
    }

    /// Exports a calendar and its events (bounded to 5,000) as RFC 5545 `.ics` text.
    pub async fn export_ics(
        &self,
        principal: &Principal,
        calendar_id: CalendarId,
    ) -> Result<(CalendarSummary, String), AppError> {
        let calendar = self.get_calendar(principal, calendar_id).await?;
        let is_org_admin = is_org_admin(principal);
        let events = self
            .repo
            .list_events_for_calendar_export(
                principal.org_id,
                calendar_id,
                is_org_admin,
                principal.user_id,
            )
            .await?;
        let ics = export_calendar_ics(&calendar, &events);
        Ok((calendar, ics))
    }
}
