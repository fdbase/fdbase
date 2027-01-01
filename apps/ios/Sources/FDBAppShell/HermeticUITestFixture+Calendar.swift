#if DEBUG
import FDBCore
import Foundation

// MARK: - Core Calendar (/api/v1/calendar/*)

extension HermeticUITestAPIClient {
    public func listCalendars(
        endpoint: ServerEndpoint,
        spaceSlug: String?
    ) async throws -> [WorkspaceCalendarSummary] {
        _ = (endpoint, spaceSlug)
        return calendars
    }

    public func ensureDefaultCalendar(
        endpoint: ServerEndpoint,
        spaceID: String
    ) async throws -> WorkspaceCalendarSummary {
        _ = endpoint
        if let existing = calendars.first(where: \.isDefault) ?? calendars.first {
            return existing
        }
        let created = WorkspaceCalendarSummary(
            id: HermeticUITestFixture.calendarID,
            spaceID: spaceID,
            spaceSlug: HermeticUITestFixture.spaceSlug,
            name: "默认日历",
            timezone: TimeZone.current.identifier,
            isDefault: true
        )
        calendars.append(created)
        return created
    }

    public func listCalendarEvents(
        endpoint: ServerEndpoint,
        start: String?,
        end: String?,
        timezone: String?,
        calendarID: String?,
        spaceSlug: String?,
        query: String?,
        limit: Int?
    ) async throws -> [CalendarEventItem] {
        _ = (endpoint, start, end, timezone, spaceSlug, limit)
        var items = calendarEvents
        if let calendarID, !calendarID.isEmpty {
            items = items.filter { $0.calendarID == calendarID }
        }
        if let query = query?.trimmingCharacters(in: .whitespacesAndNewlines), !query.isEmpty {
            items = items.filter { $0.title.localizedCaseInsensitiveContains(query) }
        }
        return items
    }

    public func getCalendarEvent(
        endpoint: ServerEndpoint,
        eventID: String
    ) async throws -> CalendarEventItem {
        _ = endpoint
        guard let found = calendarEvents.first(where: { $0.eventID == eventID || $0.id == eventID }) else {
            throw FDBAppError.httpStatus(404, rawBody: "calendar_event_not_found")
        }
        return found
    }

    public func createCalendarEvent(
        endpoint: ServerEndpoint,
        request: CreateCalendarEventRequest
    ) async throws -> CalendarEventItem {
        _ = endpoint
        let nextID = "ev_demo_new_\(calendarEvents.count + 1)"
        let calName = calendars
            .first(where: { $0.id == request.calendarID })?.name ?? "工程研发日历"
        let created = CalendarEventItem(
            id: nextID,
            eventID: nextID,
            calendarID: request.calendarID,
            spaceID: HermeticUITestFixture.demoSpace.id,
            calendarName: calName,
            spaceSlug: HermeticUITestFixture.spaceSlug,
            title: request.title,
            description: request.description,
            location: request.location,
            startUTC: request.start,
            endUTC: request.end,
            startTZ: request.startTZ,
            endTZ: request.endTZ,
            isAllDay: request.isAllDay,
            isRecurring: request.rrule != nil,
            rrule: request.rrule,
            exdates: request.exdates ?? [],
            status: request.status ?? "confirmed",
            transparency: request.transparency ?? "opaque",
            attendees: (request.attendees ?? []).map { CalendarAttendee(email: $0) },
            linkedURIs: request.linkedURIs ?? []
        )
        calendarEvents.insert(created, at: 0)
        return created
    }

    public func updateCalendarEvent(
        endpoint: ServerEndpoint,
        eventID: String,
        request: UpdateCalendarEventRequest
    ) async throws -> CalendarEventItem {
        _ = endpoint
        guard let idx = calendarEvents.firstIndex(where: { $0.eventID == eventID || $0.id == eventID }) else {
            throw FDBAppError.httpStatus(404, rawBody: "calendar_event_not_found")
        }
        let old = calendarEvents[idx]
        let nextCalendarID = request.calendarID ?? old.calendarID
        let nextCalendarName = calendars.first(where: { $0.id == nextCalendarID })?.name ?? old.calendarName
        let nextRRule: String? = request.clearRRule ? nil : (request.rrule ?? old.rrule)
        let updated = CalendarEventItem(
            id: old.id,
            eventID: old.eventID,
            calendarID: nextCalendarID,
            orgID: old.orgID,
            spaceID: old.spaceID,
            calendarName: nextCalendarName,
            colorToken: old.colorToken,
            spaceSlug: old.spaceSlug,
            title: request.title ?? old.title,
            description: request.description ?? old.description,
            location: request.location ?? old.location,
            conferenceURL: old.conferenceURL,
            startUTC: request.startsAt ?? old.startUTC,
            endUTC: request.endsAt ?? old.endUTC,
            startLocal: old.startLocal,
            endLocal: old.endLocal,
            startDate: old.startDate,
            endDate: old.endDate,
            startTZ: request.timezone ?? old.startTZ,
            endTZ: request.timezone ?? old.endTZ,
            isAllDay: request.allDay ?? old.isAllDay,
            isRecurring: nextRRule != nil,
            rrule: nextRRule,
            exdates: request.exdates ?? old.exdates,
            status: request.status ?? old.status,
            transparency: request.transparency ?? old.transparency,
            attendees: request.attendees.map { $0.map { CalendarAttendee(email: $0) } } ?? old.attendees,
            linkedURIs: request.linkedURIs ?? old.linkedURIs,
            externalUID: old.externalUID,
            createdAt: old.createdAt,
            updatedAt: old.updatedAt,
            uri: old.uri
        )
        calendarEvents[idx] = updated
        return updated
    }

    public func deleteCalendarEvent(
        endpoint: ServerEndpoint,
        eventID: String
    ) async throws -> Bool {
        _ = endpoint
        let before = calendarEvents.count
        calendarEvents.removeAll { $0.eventID == eventID || $0.id == eventID }
        return calendarEvents.count < before
    }

    public func fetchCalendarFreeBusy(
        endpoint: ServerEndpoint,
        request: CalendarFreeBusyRequest
    ) async throws -> CalendarFreeBusyResult {
        _ = endpoint
        var filtered = calendarEvents
        if request.calendarIDs.count == 1, let singleCal = request.calendarIDs.first {
            filtered = filtered.filter { $0.calendarID == singleCal }
        }
        return CalendarFreeBusyResult(
            spaceID: request.spaceID ?? HermeticUITestFixture.demoSpace.id,
            start: request.start,
            end: request.end,
            timezone: request.timezone,
            occurrences: filtered,
            conflicts: [],
            truncated: false
        )
    }

    public func findCalendarSlots(
        endpoint: ServerEndpoint,
        request: CalendarFindSlotsRequest
    ) async throws -> CalendarFindSlotsResult {
        _ = endpoint
        let formatter = ISO8601DateFormatter()
        let slot1Start = Date().addingTimeInterval(7200)
        let slot1End = slot1Start.addingTimeInterval(TimeInterval(request.durationMinutes * 60))
        let slot2Start = Date().addingTimeInterval(14_400)
        let slot2End = slot2Start.addingTimeInterval(TimeInterval(request.durationMinutes * 60))
        return CalendarFindSlotsResult(
            spaceID: request.spaceID ?? HermeticUITestFixture.demoSpace.id,
            timezone: request.timezone,
            durationMinutes: request.durationMinutes,
            slots: [
                CalendarAvailableSlot(
                    startUTC: formatter.string(from: slot1Start),
                    endUTC: formatter.string(from: slot1End),
                    startLocal: "今天 14:00 - 14:30",
                    endLocal: "14:30",
                    timezone: request.timezone,
                    weekday: "工作日"
                ),
                CalendarAvailableSlot(
                    startUTC: formatter.string(from: slot2Start),
                    endUTC: formatter.string(from: slot2End),
                    startLocal: "今天 16:00 - 16:30",
                    endLocal: "16:30",
                    timezone: request.timezone,
                    weekday: "工作日"
                ),
            ]
        )
    }
}
#endif
