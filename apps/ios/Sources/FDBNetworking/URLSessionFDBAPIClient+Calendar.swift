import FDBCore
import Foundation

// MARK: - Native Built-In Calendar (/api/v1/calendar/*, core.calendar)

extension URLSessionFDBAPIClient {
    public func listCalendars(
        endpoint: ServerEndpoint,
        spaceSlug: String?
    ) async throws -> [WorkspaceCalendarSummary] {
        var items: [URLQueryItem] = []
        if let spaceSlug = Self.nonBlank(spaceSlug) {
            items.append(URLQueryItem(name: "space_id", value: spaceSlug))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "calendar", "calendars"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.decodeListEnvelope(
                WorkspaceCalendarSummary.self,
                from: data,
                envelopeKeys: ["calendars", "items"]
            )
        }
    }

    public func ensureDefaultCalendar(
        endpoint: ServerEndpoint,
        spaceID: String
    ) async throws -> WorkspaceCalendarSummary {
        let trimmedSpaceID = try Self.validateSinglePathSegment(spaceID, fieldName: "space_id")
        let bodyData = try Self.codecPool.encode(EnsureDefaultCalendarRequest(spaceID: trimmedSpaceID))
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "calendar", "calendars", "ensure-default"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(WorkspaceCalendarSummary.self, from: data)
        }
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
        var items: [URLQueryItem] = []
        if let spaceSlug = Self.nonBlank(spaceSlug) {
            items.append(URLQueryItem(name: "space_id", value: spaceSlug))
        }
        if let calendarID = Self.nonBlank(calendarID) {
            items.append(URLQueryItem(name: "calendar_id", value: calendarID))
        }
        if let start = Self.nonBlank(start) {
            items.append(URLQueryItem(name: "start", value: start))
        }
        if let end = Self.nonBlank(end) {
            items.append(URLQueryItem(name: "end", value: end))
        }
        _ = (timezone, query, limit)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "calendar", "events"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.decodeListEnvelope(
                CalendarEventItem.self,
                from: data,
                envelopeKeys: ["events", "items"]
            )
        }
    }

    public func getCalendarEvent(
        endpoint: ServerEndpoint,
        eventID: String
    ) async throws -> CalendarEventItem {
        let safeID = try Self.validateSinglePathSegment(eventID, fieldName: "event_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "calendar", "events", safeID],
            method: "GET"
        ) { data, _ in
            try Self.codecPool.decode(CalendarEventItem.self, from: data)
        }
    }

    public func createCalendarEvent(
        endpoint: ServerEndpoint,
        request: CreateCalendarEventRequest
    ) async throws -> CalendarEventItem {
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "calendar", "events"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(CalendarEventItem.self, from: data)
        }
    }

    public func updateCalendarEvent(
        endpoint: ServerEndpoint,
        eventID: String,
        request: UpdateCalendarEventRequest
    ) async throws -> CalendarEventItem {
        let safeID = try Self.validateSinglePathSegment(eventID, fieldName: "event_id")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "calendar", "events", safeID],
            method: "PATCH",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(CalendarEventItem.self, from: data)
        }
    }

    public func deleteCalendarEvent(
        endpoint: ServerEndpoint,
        eventID: String
    ) async throws -> Bool {
        let safeID = try Self.validateSinglePathSegment(eventID, fieldName: "event_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "calendar", "events", safeID],
            method: "DELETE"
        ) { data, _ in
            Self.parseAnyBooleanFlag(from: data, keys: ["deleted", "ok"], defaultValue: true)
        }
    }

    public func fetchCalendarFreeBusy(
        endpoint: ServerEndpoint,
        request: CalendarFreeBusyRequest
    ) async throws -> CalendarFreeBusyResult {
        var items: [URLQueryItem] = []
        if let spaceID = Self.nonBlank(request.spaceID) {
            items.append(URLQueryItem(name: "space_id", value: spaceID))
        }
        items.append(URLQueryItem(name: "start", value: request.start))
        items.append(URLQueryItem(name: "end", value: request.end))
        if request.calendarIDs.count == 1,
           let singleCalendarID = Self.nonBlank(request.calendarIDs.first) {
            items.append(URLQueryItem(name: "calendar_id", value: singleCalendarID))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "calendar", "freebusy"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.codecPool.decode(CalendarFreeBusyResult.self, from: data)
        }
    }

    public func findCalendarSlots(
        endpoint: ServerEndpoint,
        request: CalendarFindSlotsRequest
    ) async throws -> CalendarFindSlotsResult {
        var items: [URLQueryItem] = []
        if let spaceID = Self.nonBlank(request.spaceID) {
            items.append(URLQueryItem(name: "space_id", value: spaceID))
        }
        items.append(URLQueryItem(name: "start", value: request.start))
        items.append(URLQueryItem(name: "end", value: request.end))
        items.append(URLQueryItem(name: "duration_minutes", value: String(request.durationMinutes)))
        if request.calendarIDs.count == 1,
           let singleCalendarID = Self.nonBlank(request.calendarIDs.first) {
            items.append(URLQueryItem(name: "calendar_id", value: singleCalendarID))
        }
        if let tz = Self.nonBlank(request.timezone) {
            items.append(URLQueryItem(name: "timezone", value: tz))
        }
        items.append(URLQueryItem(name: "work_start_hour", value: String(request.workStartHour)))
        items.append(URLQueryItem(name: "work_end_hour", value: String(request.workEndHour)))
        items.append(URLQueryItem(name: "max_results", value: String(request.maxResults)))
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "calendar", "free-slots"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.codecPool.decode(CalendarFindSlotsResult.self, from: data)
        }
    }
}
