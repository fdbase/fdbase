import FDBCore
import FeatureCalendar
import Foundation
import Testing

private actor MockCalendarAPIClient: FDBAPIClientProtocol {
    var spacesResult: [SpaceSummary] = [SpaceSummary(id: "sp_eng_uuid", slug: "eng", name: "工程空间", role: "editor")]
    var calendarsResult: Result<[WorkspaceCalendarSummary], any Error> = .success([])
    var eventsResult: Result<[CalendarEventItem], any Error> = .success([])
    var freeBusyResult: Result<CalendarFreeBusyResult, any Error> = .success(CalendarFreeBusyResult())
    var findSlotsResult: CalendarFindSlotsResult = CalendarFindSlotsResult()
    var fullEventsByID: [String: CalendarEventItem] = [:]

    var listedCalendarSpaceIDs: [String?] = []
    var freeBusyRequests: [CalendarFreeBusyRequest] = []
    var findSlotsRequests: [CalendarFindSlotsRequest] = []
    var ensuredSpaceIDs: [String] = []
    var fetchedEventIDs: [String] = []
    var createdEvents: [CreateCalendarEventRequest] = []
    var updatedEvents: [(eventID: String, request: UpdateCalendarEventRequest)] = []
    var deletedEventIDs: [String] = []

    func configure(
        calendars: [WorkspaceCalendarSummary],
        events: [CalendarEventItem],
        freeBusy: CalendarFreeBusyResult = CalendarFreeBusyResult(),
        slots: CalendarFindSlotsResult = CalendarFindSlotsResult(),
        fullEvents: [CalendarEventItem] = []
    ) {
        calendarsResult = .success(calendars)
        eventsResult = .success(events)
        freeBusyResult = .success(freeBusy)
        findSlotsResult = slots
        fullEventsByID = Dictionary(uniqueKeysWithValues: fullEvents.map { ($0.eventID, $0) })
    }

    func setPluginUnavailable() {
        let err = FDBAppError.pluginUnavailable(slug: FDBExtensionSlugs.coreCalendar, detail: "not_installed")
        calendarsResult = .failure(err); eventsResult = .failure(err); freeBusyResult = .failure(err)
    }

    func fetchHealth(baseURL: String) async throws -> ServerHealthResponse { ServerHealthResponse() }
    func fetchCapabilities(baseURL: String, ifNoneMatch: String?) async throws -> CachedResponse<ServerCapabilities> { CachedResponse(value: ServerCapabilities(), etag: nil, notModified: false) }
    func fetchShellBootstrap(endpoint: ServerEndpoint, ifNoneMatch: String?) async throws -> CachedResponse<ShellBootstrap> { CachedResponse(value: ShellBootstrap(), etag: nil, notModified: false) }
    func fetchBrand(endpoint: ServerEndpoint) async throws -> BrandConfig { BrandConfig() }
    func login(endpoint: ServerEndpoint, request: LoginRequest) async throws -> LoginResponse { LoginResponse() }
    func fetchAuthMe(endpoint: ServerEndpoint) async throws -> ShellAuthMe { ShellAuthMe(user: UserProfile(id: "u1", username: "alice")) }
    func listAuthSessions(endpoint: ServerEndpoint) async throws -> [SessionInfo] { [] }
    func revokeAuthSession(endpoint: ServerEndpoint, sessionID: String) async throws -> Bool { true }
    func logout(endpoint: ServerEndpoint) async throws -> Bool { true }
    func previewPairCode(baseURL: String, code: String) async throws -> PairCodePreview { PairCodePreview(orgName: "", origin: baseURL, username: "", displayName: "", expiresAt: "") }
    func redeemPairCode(baseURL: String, request: PairCodeRedeemRequest) async throws -> PairCodeRedeemResponse { PairCodeRedeemResponse(result: PairCodeRedeemResult(desktopToken: "", user: UserProfile(id: "u1", username: "a"))) }
    func listOIDCProviders(baseURL: String) async throws -> [OIDCProvider] { [] }
    func exchangeDesktopOIDCCode(baseURL: String, request: DesktopExchangeRequest) async throws -> LoginResponse { LoginResponse() }
    func listSpaces(endpoint: ServerEndpoint) async throws -> [SpaceSummary] { spacesResult }
    func fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?) async throws -> [FileTreeNode] { [] }
    func fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String) async throws -> FileContent { FileContent() }
    func search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?) async throws -> [SearchHit] { [] }
    func listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ConversationSummary] { [] }
    func createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest) async throws -> ConversationSummary { ConversationSummary(id: "c1", title: "对话") }
    func fetchUnreadSummary(endpoint: ServerEndpoint, spaceSlug: String?) async throws -> ConversationUnreadSummary { ConversationUnreadSummary() }
    func listMessages(endpoint: ServerEndpoint, conversationID: String, afterSeq: Int64?, limit: Int?) async throws -> [ChatMessage] { [] }
    func sendMessage(endpoint: ServerEndpoint, conversationID: String, request: SendMessageRequest) async throws -> SendMessageResult { SendMessageResult() }
    func stopConversation(endpoint: ServerEndpoint, conversationID: String) async throws -> Bool { true }
    func markConversationRead(endpoint: ServerEndpoint, conversationID: String, lastReadSeq: Int64) async throws -> Bool { true }
    func listApprovals(endpoint: ServerEndpoint, status: String?, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ApprovalItem] { [] }
    func fetchApprovalCount(endpoint: ServerEndpoint, status: String?, spaceSlug: String?) async throws -> ApprovalCountSummary { ApprovalCountSummary() }
    func fetchApproval(endpoint: ServerEndpoint, approvalID: String) async throws -> ApprovalItem { ApprovalItem(id: approvalID, title: "审批") }
    func fetchApprovalTimeline(endpoint: ServerEndpoint, approvalID: String) async throws -> [ApprovalTimelineEntry] { [] }
    func decideApproval(endpoint: ServerEndpoint, approvalID: String, decision: ApprovalDecision, idempotencyKey: String) async throws -> DecideApprovalResponse { DecideApprovalResponse() }
    func fetchDashboardOverview(endpoint: ServerEndpoint, days: Int?, spaceSlug: String?) async throws -> DashboardOverview { DashboardOverview() }
    func fetchUIManifest(endpoint: ServerEndpoint) async throws -> UIManifest { UIManifest() }

    func listCalendars(endpoint: ServerEndpoint, spaceSlug: String?) async throws -> [WorkspaceCalendarSummary] {
        listedCalendarSpaceIDs.append(spaceSlug)
        return try calendarsResult.get()
    }

    func ensureDefaultCalendar(endpoint: ServerEndpoint, spaceID: String) async throws -> WorkspaceCalendarSummary {
        ensuredSpaceIDs.append(spaceID)
        let cal = WorkspaceCalendarSummary(id: "cal_default_created", spaceID: spaceID, name: "默认日历", timezone: "Asia/Shanghai", isDefault: true)
        calendarsResult = .success([cal])
        return cal
    }

    func listCalendarEvents(endpoint: ServerEndpoint, start: String?, end: String?, timezone: String?, calendarID: String?, spaceSlug: String?, query: String?, limit: Int?) async throws -> [CalendarEventItem] {
        try eventsResult.get()
    }

    func getCalendarEvent(endpoint: ServerEndpoint, eventID: String) async throws -> CalendarEventItem {
        fetchedEventIDs.append(eventID)
        if let found = fullEventsByID[eventID] { return found }
        if case let .success(list) = eventsResult, let matched = list.first(where: { $0.eventID == eventID || $0.id == eventID }) { return matched }
        throw FDBAppError.httpStatus(404, rawBody: "calendar_event_not_found")
    }

    func createCalendarEvent(endpoint: ServerEndpoint, request: CreateCalendarEventRequest) async throws -> CalendarEventItem {
        createdEvents.append(request)
        return CalendarEventItem(
            id: "ev_created", calendarID: request.calendarID, title: request.title, description: request.description,
            location: request.location, startUTC: request.start, endUTC: request.end, isAllDay: request.isAllDay,
            isRecurring: request.rrule != nil, rrule: request.rrule, transparency: request.transparency ?? "opaque"
        )
    }

    func updateCalendarEvent(endpoint: ServerEndpoint, eventID: String, request: UpdateCalendarEventRequest) async throws -> CalendarEventItem {
        updatedEvents.append((eventID: eventID, request: request))
        let existing = fullEventsByID[eventID]
        let nextRRule = request.clearRRule ? nil : (request.rrule ?? existing?.rrule)
        let updated = CalendarEventItem(
            id: eventID, eventID: eventID, calendarID: request.calendarID ?? existing?.calendarID ?? "cal_team",
            title: request.title ?? existing?.title ?? "", description: request.description ?? existing?.description,
            location: request.location ?? existing?.location,
            startUTC: request.startsAt ?? existing?.startUTC ?? "2026-12-26T02:00:00Z",
            endUTC: request.endsAt ?? existing?.endUTC ?? "2026-12-26T03:00:00Z",
            isAllDay: request.allDay ?? existing?.isAllDay ?? false,
            isRecurring: nextRRule != nil, rrule: nextRRule, transparency: request.transparency ?? existing?.transparency ?? "opaque"
        )
        fullEventsByID[eventID] = updated
        return updated
    }

    func deleteCalendarEvent(endpoint: ServerEndpoint, eventID: String) async throws -> Bool {
        deletedEventIDs.append(eventID)
        fullEventsByID.removeValue(forKey: eventID)
        if case let .success(fb) = freeBusyResult {
            freeBusyResult = .success(CalendarFreeBusyResult(
                spaceID: fb.spaceID, start: fb.start, end: fb.end, timezone: fb.timezone,
                occurrences: fb.occurrences.filter { $0.eventID != eventID },
                conflicts: fb.conflicts.filter { $0.eventA.eventID != eventID && $0.eventB.eventID != eventID },
                truncated: fb.truncated
            ))
        }
        return true
    }

    func fetchCalendarFreeBusy(endpoint: ServerEndpoint, request: CalendarFreeBusyRequest) async throws -> CalendarFreeBusyResult {
        freeBusyRequests.append(request)
        return try freeBusyResult.get()
    }

    func findCalendarSlots(endpoint: ServerEndpoint, request: CalendarFindSlotsRequest) async throws -> CalendarFindSlotsResult {
        findSlotsRequests.append(request)
        return findSlotsResult
    }
}

@Suite("FeatureCalendar ViewModel & Wire Contracts")
struct FeatureCalendarTests {
    private let endpoint = ServerEndpoint(serverID: "srv_cal", baseURL: "https://cal.example.com")

    @Test("CreateCalendarEventRequest and UpdateCalendarEventRequest encode exact backend wire field names")
    func eventRequestsExactWireEncoding() throws {
        let createReq = CreateCalendarEventRequest(
            calendarID: "cal_1", title: "每周站会", description: "同步本周研发进度", location: "会议室 B",
            start: "2026-12-26T02:00:00Z", end: "2026-12-26T03:00:00Z", startTZ: "Asia/Shanghai",
            isAllDay: false, rrule: "FREQ=WEEKLY", status: "confirmed", transparency: "transparent",
            exdates: ["2027-01-02"], attendees: ["alice@example.com"], linkedURIs: ["fdb://eng/kb/spec.md"]
        )
        let createJSON = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(createReq)) as? [String: Any])
        #expect(createJSON["calendar_id"] as? String == "cal_1")
        #expect(createJSON["starts_at"] as? String == "2026-12-26T02:00:00Z")
        #expect(createJSON["ends_at"] as? String == "2026-12-26T03:00:00Z")
        #expect(createJSON["all_day"] as? Bool == false)
        #expect(createJSON["timezone"] as? String == "Asia/Shanghai")
        #expect(createJSON["rrule"] as? String == "FREQ=WEEKLY")
        #expect(createJSON["transparency"] as? String == "transparent")
        #expect(createJSON["exdates"] as? [String] == ["2027-01-02"])
        #expect(createJSON["attendees"] as? [String] == ["alice@example.com"])
        #expect(createJSON["linked_uris"] as? [String] == ["fdb://eng/kb/spec.md"])
        #expect(createJSON["start"] == nil && createJSON["end"] == nil && createJSON["is_all_day"] == nil && createJSON["start_tz"] == nil)

        let updateReq = UpdateCalendarEventRequest(
            calendarID: "cal_2", title: "改期评审", startsAt: "2026-12-27T04:00:00Z", endsAt: "2026-12-27T05:00:00Z",
            allDay: true, timezone: "Asia/Shanghai", clearRRule: true, transparency: "opaque"
        )
        let updateJSON = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(updateReq)) as? [String: Any])
        #expect(updateJSON["calendar_id"] as? String == "cal_2")
        #expect(updateJSON["starts_at"] as? String == "2026-12-27T04:00:00Z")
        #expect(updateJSON["ends_at"] as? String == "2026-12-27T05:00:00Z")
        #expect(updateJSON["all_day"] as? Bool == true)
        #expect(updateJSON["transparency"] as? String == "opaque")
        #expect(updateJSON["rrule"] is NSNull)
    }

    @Test("Decodes backend CalendarEventSummary, FreeBusyResponse (with mergedBusy derivation), and FindFreeSlotsResponse")
    func backendResponseDecodingParity() throws {
        let summaryJSON = #"{"id":"ev_summary_1","calendar_id":"cal_1","org_id":"org_1","space_id":"sp_1","title":"架构评审","description":"讨论升级","location":"会议室 A","starts_at":"2026-12-26T02:00:00Z","ends_at":"2026-12-26T03:00:00Z","all_day":false,"timezone":"Asia/Shanghai","rrule":"FREQ=WEEKLY","status":"confirmed","transparency":"opaque","exdates":["2027-01-02"],"attendees":["alice@example.com","bob@example.com"],"linked_uris":["fdb://eng/kb/calendar.md"]}"#
        let summary = try JSONDecoder().decode(CalendarEventItem.self, from: Data(summaryJSON.utf8))
        #expect(summary.id == "ev_summary_1" && summary.eventID == "ev_summary_1")
        #expect(summary.startUTC == "2026-12-26T02:00:00Z" && summary.endUTC == "2026-12-26T03:00:00Z")
        #expect(summary.startTZ == "Asia/Shanghai" && summary.isRecurring == true && summary.exdates == ["2027-01-02"])
        #expect(summary.attendees.map(\.email) == ["alice@example.com", "bob@example.com"])
        #expect(summary.linkedURIs == ["fdb://eng/kb/calendar.md"])

        let occA = #"{"event_id":"ev_rec","calendar_id":"cal_1","space_id":"sp_1","title":"每日站会","location":"线上","starts_at":"2026-12-26T02:00:00Z","ends_at":"2026-12-26T03:00:00Z","all_day":false,"status":"confirmed","transparency":"opaque","is_recurring":true,"rrule":"FREQ=DAILY"}"#
        let occB = #"{"event_id":"ev_conflict","calendar_id":"cal_1","space_id":"sp_1","title":"客户回访","location":"","starts_at":"2026-12-26T02:30:00Z","ends_at":"2026-12-26T03:30:00Z","all_day":false,"status":"confirmed","transparency":"opaque","is_recurring":false,"rrule":null}"#
        let occFree = #"{"event_id":"ev_free","calendar_id":"cal_1","space_id":"sp_1","title":"自由时间","location":"","starts_at":"2026-12-26T05:00:00Z","ends_at":"2026-12-26T06:00:00Z","all_day":false,"status":"confirmed","transparency":"transparent","is_recurring":false,"rrule":null}"#
        let occCancelled = #"{"event_id":"ev_can","calendar_id":"cal_1","space_id":"sp_1","title":"已取消","location":"","starts_at":"2026-12-26T07:00:00Z","ends_at":"2026-12-26T08:00:00Z","all_day":false,"status":"cancelled","transparency":"opaque","is_recurring":false,"rrule":null}"#
        let occDay2 = #"{"event_id":"ev_rec","calendar_id":"cal_1","space_id":"sp_1","title":"每日站会","location":"线上","starts_at":"2026-12-27T02:00:00Z","ends_at":"2026-12-27T03:00:00Z","all_day":false,"status":"confirmed","transparency":"opaque","is_recurring":true,"rrule":"FREQ=DAILY"}"#
        let fbJSON = "{\"space_id\":\"sp_1\",\"range_start\":\"2026-12-26T00:00:00Z\",\"range_end\":\"2026-12-28T00:00:00Z\",\"occurrences\":[\(occA),\(occB),\(occFree),\(occCancelled),\(occDay2)],\"conflicts\":[{\"event_a\":\(occA),\"event_b\":\(occB),\"overlap_start\":\"2026-12-26T02:30:00Z\",\"overlap_end\":\"2026-12-26T03:00:00Z\"}],\"truncated\":true}"
        let fb = try JSONDecoder().decode(CalendarFreeBusyResult.self, from: Data(fbJSON.utf8))
        #expect(fb.spaceID == "sp_1" && fb.occurrences.count == 5 && fb.conflicts.count == 1 && fb.truncated == true)
        let recOccs = fb.occurrences.filter { $0.eventID == "ev_rec" }
        #expect(recOccs.count == 2 && recOccs[0].id != recOccs[1].id)
        #expect(fb.mergedBusy.count == 2)
        #expect(fb.mergedBusy[0].startUTC == "2026-12-26T02:00:00Z" && fb.mergedBusy[0].endUTC == "2026-12-26T03:30:00Z")
        #expect(fb.mergedBusy[1].startUTC == "2026-12-27T02:00:00Z" && fb.mergedBusy[1].endUTC == "2026-12-27T03:00:00Z")

        let slotsJSON = #"{"space_id":"sp_1","timezone":"Asia/Shanghai","duration_minutes":45,"slots":[{"starts_at":"2026-12-26T06:00:00Z","ends_at":"2026-12-26T06:45:00Z"}]}"#
        let slots = try JSONDecoder().decode(CalendarFindSlotsResult.self, from: Data(slotsJSON.utf8))
        #expect(slots.spaceID == "sp_1" && slots.durationMinutes == 45 && slots.slots.count == 1)
        #expect(slots.slots[0].startUTC == "2026-12-26T06:00:00Z" && slots.slots[0].startLocal.contains("14:00") && slots.slots[0].weekday == "Saturday")
    }

    @MainActor
    @Test("Propagates active space_id across all calendar API calls and loads occurrences + per-occurrence conflicts")
    func spaceIDPropagationAndConflictDisplay() async {
        let api = MockCalendarAPIClient()
        let cal = WorkspaceCalendarSummary(id: "cal_team", spaceID: "sp_eng_uuid", name: "团队日历", timezone: "Asia/Shanghai")
        let occDay1 = CalendarEventItem(id: "ev_standup::2026-12-26T02:00:00Z", eventID: "ev_standup", calendarID: "cal_team", title: "每日站会", startUTC: "2026-12-26T02:00:00Z", endUTC: "2026-12-26T03:00:00Z", isRecurring: true, rrule: "FREQ=DAILY")
        let occDay2 = CalendarEventItem(id: "ev_standup::2026-12-27T02:00:00Z", eventID: "ev_standup", calendarID: "cal_team", title: "每日站会", startUTC: "2026-12-27T02:00:00Z", endUTC: "2026-12-27T03:00:00Z", isRecurring: true, rrule: "FREQ=DAILY")
        let occOverlap = CalendarEventItem(id: "ev_review::2026-12-26T02:30:00Z", eventID: "ev_review", calendarID: "cal_team", title: "设计评审", startUTC: "2026-12-26T02:30:00Z", endUTC: "2026-12-26T03:30:00Z")
        let conflict = CalendarConflictItem(eventA: occDay1, eventB: occOverlap, overlapStart: "2026-12-26T02:30:00Z", overlapEnd: "2026-12-26T03:00:00Z")
        let fb = CalendarFreeBusyResult(spaceID: "sp_eng_uuid", start: "2026-12-26T00:00:00Z", end: "2026-12-28T00:00:00Z", timezone: "Asia/Shanghai", occurrences: [occDay1, occOverlap, occDay2], conflicts: [conflict])
        let slots = CalendarFindSlotsResult(spaceID: "sp_eng_uuid", timezone: "Asia/Shanghai", durationMinutes: 30, slots: [CalendarAvailableSlot(startUTC: "2026-12-26T06:00:00Z", endUTC: "2026-12-26T06:30:00Z", startLocal: "2026-12-26 14:00", endLocal: "14:30", timezone: "Asia/Shanghai", weekday: "Saturday")])

        await api.configure(calendars: [cal], events: [], freeBusy: fb, slots: slots)
        let vm = CalendarViewModel(endpoint: endpoint, apiClient: api, timeZoneIdentifier: "Asia/Shanghai")
        await vm.load()

        #expect(vm.activeSpaceID == "sp_eng_uuid")
        #expect(await api.listedCalendarSpaceIDs == ["sp_eng_uuid"])
        #expect(await api.freeBusyRequests.first?.spaceID == "sp_eng_uuid")
        #expect(await api.freeBusyRequests.first?.calendarIDs.isEmpty == true)
        #expect(vm.events.count == 3 && vm.events.allSatisfy { $0.calendarName == "团队日历" })
        #expect(vm.conflicts.count == 1 && vm.isConflicting(occDay1) && vm.isConflicting(occOverlap) && !vm.isConflicting(occDay2))
        #expect(vm.conflictBannerMessage()?.contains("每日站会") == true)

        await vm.switchSection(.freeBusy)
        #expect(await api.findSlotsRequests.first?.spaceID == "sp_eng_uuid" && vm.availableSlots.count == 1)
    }

    @MainActor
    @Test("Edit flow fetches full event via getCalendarEvent to preserve recurring metadata, then updates and deletes cleanly")
    func editAndDeleteEventFlows() async throws {
        let api = MockCalendarAPIClient()
        let cal = WorkspaceCalendarSummary(id: "cal_team", spaceID: "sp_eng_uuid", name: "团队日历", timezone: "Asia/Shanghai")
        let occ = CalendarEventItem(id: "ev_series::2027-01-09T02:00:00Z", eventID: "ev_series", calendarID: "cal_team", title: "周会", startUTC: "2027-01-09T02:00:00Z", endUTC: "2027-01-09T03:00:00Z", isRecurring: true, rrule: "FREQ=WEEKLY")
        let fullSeries = CalendarEventItem(id: "ev_series", eventID: "ev_series", calendarID: "cal_team", title: "周会", description: "原始说明不可丢失", location: "主会议室", startUTC: "2026-12-26T02:00:00Z", endUTC: "2026-12-26T03:00:00Z", isRecurring: true, rrule: "FREQ=WEEKLY;BYDAY=SA", transparency: "transparent")
        let fb = CalendarFreeBusyResult(spaceID: "sp_eng_uuid", start: "2027-01-01T00:00:00Z", end: "2027-01-14T00:00:00Z", occurrences: [occ])

        await api.configure(calendars: [cal], events: [occ], freeBusy: fb, fullEvents: [fullSeries])
        let vm = CalendarViewModel(endpoint: endpoint, apiClient: api, timeZoneIdentifier: "Asia/Shanghai")
        await vm.load()

        await vm.beginEditing(event: occ)
        #expect(await api.fetchedEventIDs == ["ev_series"])
        #expect(vm.isEditingEvent && vm.isCreateSheetPresented && vm.draftDescription == "原始说明不可丢失" && vm.draftRecurrence == .weekly && vm.draftTransparency == .transparent)
        #expect(vm.draftStartDate == (try #require(HumanFormat.parseISO8601("2026-12-26T02:00:00Z"))))

        vm.draftTitle = "周会（改单次）"; vm.draftRecurrence = .none; vm.draftTransparency = .opaque
        await vm.saveEvent()
        let updateCall = try #require(await api.updatedEvents.last)
        #expect(updateCall.eventID == "ev_series" && updateCall.request.title == "周会（改单次）" && updateCall.request.clearRRule == true && updateCall.request.transparency == "opaque" && updateCall.request.description == "原始说明不可丢失")

        vm.requestDelete(occ)
        await vm.confirmDeleteEvent()
        #expect(await api.deletedEventIDs == ["ev_series"] && vm.pendingDeleteEvent == nil && vm.events.isEmpty)
    }

    @MainActor
    @Test("Cold-start empty calendars recovers via 1-click ensureDefaultCalendar with active space_id")
    func emptyCalendarRecoveryFlow() async {
        let api = MockCalendarAPIClient()
        await api.configure(calendars: [], events: [], freeBusy: CalendarFreeBusyResult())
        let vm = CalendarViewModel(endpoint: endpoint, apiClient: api, timeZoneIdentifier: "Asia/Shanghai")
        await vm.load()
        #expect(vm.calendars.isEmpty && !vm.isPluginUnavailable)

        await vm.ensureDefaultCalendar()
        #expect(await api.ensuredSpaceIDs == ["sp_eng_uuid"] && vm.calendars.count == 1 && vm.calendars.first?.isDefault == true)
    }

    @MainActor
    @Test("Loads calendars, events, free-busy blocks, recommended slots, and creates recurring event with transparency")
    func calendarEventsFreeBusyAndCreate() async throws {
        let api = MockCalendarAPIClient()
        let cal = WorkspaceCalendarSummary(id: "cal_team", spaceSlug: "eng", name: "团队日历", timezone: "Asia/Shanghai")
        let ev = CalendarEventItem(id: "occ_1", eventID: "ev_1", calendarID: "cal_team", calendarName: "团队日历", title: "季度技术评审", location: "会议室 A", startUTC: "2026-12-26T02:00:00Z", endUTC: "2026-12-26T03:00:00Z")
        let freeBusy = CalendarFreeBusyResult(start: "2026-12-26T00:00:00Z", end: "2026-12-27T00:00:00Z", timezone: "Asia/Shanghai", calendars: ["cal_team": [CalendarBusyInterval(startUTC: "2026-12-26T02:00:00Z", endUTC: "2026-12-26T03:00:00Z")]], mergedBusy: [CalendarBusyInterval(startUTC: "2026-12-26T02:00:00Z", endUTC: "2026-12-26T03:00:00Z")])
        let slots = CalendarFindSlotsResult(timezone: "Asia/Shanghai", durationMinutes: 30, slots: [CalendarAvailableSlot(startUTC: "2026-12-26T06:00:00Z", endUTC: "2026-12-26T06:30:00Z", startLocal: "2026-12-26 14:00", endLocal: "2026-12-26 14:30", timezone: "Asia/Shanghai", weekday: "Saturday")])

        await api.configure(calendars: [cal], events: [ev], freeBusy: freeBusy, slots: slots)
        let vm = CalendarViewModel(endpoint: endpoint, apiClient: api, timeZoneIdentifier: "Asia/Shanghai")
        await vm.load(initialEventID: "ev_1")
        #expect(!vm.isPluginUnavailable && vm.calendars.count == 1 && vm.events.count == 1 && vm.selectedEvent?.eventID == "ev_1")

        await vm.switchSection(.freeBusy)
        #expect(vm.freeBusy?.mergedBusy.count == 1 && vm.availableSlots.count == 1)

        vm.presentCreateEventSheet()
        vm.draftTitle = "上线复盘会"; vm.draftLocation = "线上"; vm.draftRecurrence = .monthly; vm.draftTransparency = .transparent
        await vm.createEvent()
        let createdReq = try #require(await api.createdEvents.first)
        #expect(!vm.isCreateSheetPresented && vm.events.count == 2 && createdReq.title == "上线复盘会" && createdReq.rrule == "FREQ=MONTHLY" && createdReq.transparency == "transparent")
    }

    @MainActor
    @Test("Handles core.calendar pluginUnavailable calmly without surfacing raw error banner")
    func calendarPluginUnavailableState() async {
        let api = MockCalendarAPIClient()
        await api.setPluginUnavailable()
        let vm = CalendarViewModel(endpoint: endpoint, apiClient: api)
        await vm.load()
        #expect(vm.isPluginUnavailable && vm.error == nil)
    }

    @MainActor
    @Test("1-tap free slot booking prefills start/duration, all-day toggle works, and L0 labels humanize attendee status and fdb:// URIs")
    func freeSlotBookingAllDayAndHumanizedLabels() async throws {
        let api = MockCalendarAPIClient()
        let cal = WorkspaceCalendarSummary(id: "cal_team", spaceSlug: "eng", name: "团队日历", timezone: "Asia/Shanghai")
        let slot = CalendarAvailableSlot(startUTC: "2026-12-26T06:00:00Z", endUTC: "2026-12-26T06:45:00Z", startLocal: "2026-12-26 14:00", endLocal: "2026-12-26 14:45", timezone: "Asia/Shanghai", weekday: "Saturday")
        await api.configure(calendars: [cal], events: [])
        let vm = CalendarViewModel(endpoint: endpoint, apiClient: api, timeZoneIdentifier: "Asia/Shanghai")
        await vm.load()

        vm.presentCreateEventSheet(for: slot)
        let expectedSlotStart = try #require(HumanFormat.parseISO8601(slot.startUTC))
        #expect(vm.isCreateSheetPresented && vm.draftDurationMinutes == 45 && !vm.draftIsAllDay && vm.draftStartDate == expectedSlotStart)

        vm.draftTitle = "全员复盘日"; vm.draftIsAllDay = true
        await vm.createEvent()
        #expect((try #require(await api.createdEvents.last)).isAllDay == true)

        #expect(CalendarViewModel.attendeeStatusLabel("accepted") == "已接受")
        #expect(CalendarViewModel.attendeeStatusLabel("needs_action") == "待回复")
        #expect(CalendarViewModel.weekdayLabel("Saturday") == "周六")
        #expect(CalendarViewModel.linkedURILabel("fdb://approvals/appr_42") == "查看关联审批")
        #expect(CalendarViewModel.linkedURILabel("fdb://eng/vfs/file/docs/spec.md").contains("spec.md"))
        #expect(FDBDeepLinkParser.parse("fdb://eng/calendar/event/ev_77") == .calendar(eventID: "ev_77"))
        #expect(FDBDeepLinkParser.parse("fdb://eng/calendar") == .calendar(eventID: nil))
    }
}
