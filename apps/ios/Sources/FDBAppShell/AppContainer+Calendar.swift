import FDBCore
import Foundation

extension ShellBootstrapDeduplicatingAPIClient {
    func listCalendars(endpoint: ServerEndpoint, spaceSlug: String?) async throws -> [WorkspaceCalendarSummary] {
        try await underlying.listCalendars(endpoint: endpoint, spaceSlug: spaceSlug)
    }

    func ensureDefaultCalendar(endpoint: ServerEndpoint, spaceID: String) async throws -> WorkspaceCalendarSummary {
        try await underlying.ensureDefaultCalendar(endpoint: endpoint, spaceID: spaceID)
    }

    func listCalendarEvents(
        endpoint: ServerEndpoint,
        start: String?,
        end: String?,
        timezone: String?,
        calendarID: String?,
        spaceSlug: String?,
        query: String?,
        limit: Int?
    ) async throws -> [CalendarEventItem] {
        try await underlying.listCalendarEvents(
            endpoint: endpoint,
            start: start,
            end: end,
            timezone: timezone,
            calendarID: calendarID,
            spaceSlug: spaceSlug,
            query: query,
            limit: limit
        )
    }

    func getCalendarEvent(endpoint: ServerEndpoint, eventID: String) async throws -> CalendarEventItem {
        try await underlying.getCalendarEvent(endpoint: endpoint, eventID: eventID)
    }

    func createCalendarEvent(endpoint: ServerEndpoint, request: CreateCalendarEventRequest) async throws -> CalendarEventItem {
        try await underlying.createCalendarEvent(endpoint: endpoint, request: request)
    }

    func updateCalendarEvent(
        endpoint: ServerEndpoint,
        eventID: String,
        request: UpdateCalendarEventRequest
    ) async throws -> CalendarEventItem {
        try await underlying.updateCalendarEvent(endpoint: endpoint, eventID: eventID, request: request)
    }

    func deleteCalendarEvent(endpoint: ServerEndpoint, eventID: String) async throws -> Bool {
        try await underlying.deleteCalendarEvent(endpoint: endpoint, eventID: eventID)
    }

    func fetchCalendarFreeBusy(
        endpoint: ServerEndpoint,
        request: CalendarFreeBusyRequest
    ) async throws -> CalendarFreeBusyResult {
        try await underlying.fetchCalendarFreeBusy(endpoint: endpoint, request: request)
    }

    func findCalendarSlots(
        endpoint: ServerEndpoint,
        request: CalendarFindSlotsRequest
    ) async throws -> CalendarFindSlotsResult {
        try await underlying.findCalendarSlots(endpoint: endpoint, request: request)
    }
}
