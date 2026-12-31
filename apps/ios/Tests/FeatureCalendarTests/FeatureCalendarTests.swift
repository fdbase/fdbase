import FDBCore
import FeatureCalendar
import Foundation
import Testing

private actor MockCalendarAPIClient: FDBAPIClientProtocol {
    var calendarsResult: Result<[WorkspaceCalendarSummary], any Error> = .success([])
    var eventsResult: Result<[CalendarEventItem], any Error> = .success([])
    var freeBusyResult: Result<CalendarFreeBusyResult, any Error> = .success(CalendarFreeBusyResult())
    var findSlotsResult: CalendarFindSlotsResult = CalendarFindSlotsResult()
    var createdEvents: [CreateCalendarEventRequest] = []

    func configure(
        calendars: [WorkspaceCalendarSummary],
        events: [CalendarEventItem],
        freeBusy: CalendarFreeBusyResult = CalendarFreeBusyResult(),
        slots: CalendarFindSlotsResult = CalendarFindSlotsResult()
    ) {
        self.calendarsResult = .success(calendars)
        self.eventsResult = .success(events)
        self.freeBusyResult = .success(freeBusy)
        self.findSlotsResult = slots
    }

    func setPluginUnavailable() {
        let err = FDBAppError.pluginUnavailable(slug: FDBExtensionSlugs.workspaceCalendar, detail: "not_installed")
        self.calendarsResult = .failure(err)
        self.eventsResult = .failure(err)
        self.freeBusyResult = .failure(err)
    }

    func fetchHealth(baseURL: String) async throws -> ServerHealthResponse { ServerHealthResponse() }
    func fetchCapabilities(baseURL: String, ifNoneMatch: String?) async throws -> CachedResponse<ServerCapabilities> {
        CachedResponse(value: ServerCapabilities(), etag: nil, notModified: false)
    }
    func fetchShellBootstrap(endpoint: ServerEndpoint, ifNoneMatch: String?) async throws -> CachedResponse<ShellBootstrap> {
        CachedResponse(value: ShellBootstrap(), etag: nil, notModified: false)
    }
    func fetchBrand(endpoint: ServerEndpoint) async throws -> BrandConfig { BrandConfig() }
    func login(endpoint: ServerEndpoint, request: LoginRequest) async throws -> LoginResponse { LoginResponse() }
    func fetchAuthMe(endpoint: ServerEndpoint) async throws -> ShellAuthMe { ShellAuthMe(user: UserProfile(id: "u1", username: "alice")) }
    func listAuthSessions(endpoint: ServerEndpoint) async throws -> [SessionInfo] { [] }
    func revokeAuthSession(endpoint: ServerEndpoint, sessionID: String) async throws -> Bool { true }
    func logout(endpoint: ServerEndpoint) async throws -> Bool { true }
    func previewPairCode(baseURL: String, code: String) async throws -> PairCodePreview {
        PairCodePreview(orgName: "", origin: baseURL, username: "", displayName: "", expiresAt: "")
    }
    func redeemPairCode(baseURL: String, request: PairCodeRedeemRequest) async throws -> PairCodeRedeemResponse {
        PairCodeRedeemResponse(result: PairCodeRedeemResult(desktopToken: "", user: UserProfile(id: "u1", username: "a")))
    }
    func listOIDCProviders(baseURL: String) async throws -> [OIDCProvider] { [] }
    func exchangeDesktopOIDCCode(baseURL: String, request: DesktopExchangeRequest) async throws -> LoginResponse { LoginResponse() }
    func listSpaces(endpoint: ServerEndpoint) async throws -> [SpaceSummary] { [] }
    func fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?) async throws -> [FileTreeNode] { [] }
    func fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String) async throws -> FileContent { FileContent() }
    func search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?) async throws -> [SearchHit] { [] }
    func listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ConversationSummary] { [] }
    func createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest) async throws -> ConversationSummary {
        ConversationSummary(id: "c1", title: "对话")
    }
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
        try calendarsResult.get()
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
        try eventsResult.get()
    }

    func createCalendarEvent(endpoint: ServerEndpoint, request: CreateCalendarEventRequest) async throws -> CalendarEventItem {
        createdEvents.append(request)
        return CalendarEventItem(
            id: "ev_created",
            calendarID: request.calendarID,
            title: request.title,
            location: request.location,
            startUTC: request.start,
            endUTC: request.end
        )
    }

    func fetchCalendarFreeBusy(endpoint: ServerEndpoint, request: CalendarFreeBusyRequest) async throws -> CalendarFreeBusyResult {
        try freeBusyResult.get()
    }

    func findCalendarSlots(endpoint: ServerEndpoint, request: CalendarFindSlotsRequest) async throws -> CalendarFindSlotsResult {
        findSlotsResult
    }
}

@Suite("FeatureCalendar ViewModel")
struct FeatureCalendarTests {
    private let endpoint = ServerEndpoint(serverID: "srv_cal", baseURL: "https://cal.example.com")

    @MainActor
    @Test("Loads calendars, events, free-busy blocks, recommended slots, and creates new event")
    func calendarEventsFreeBusyAndCreate() async {
        let api = MockCalendarAPIClient()
        let cal = WorkspaceCalendarSummary(id: "cal_team", spaceSlug: "eng", name: "团队日历", timezone: "Asia/Shanghai")
        let ev = CalendarEventItem(
            id: "occ_1",
            eventID: "ev_1",
            calendarID: "cal_team",
            calendarName: "团队日历",
            title: "季度技术评审",
            location: "会议室 A",
            startUTC: "2026-12-26T02:00:00Z",
            endUTC: "2026-12-26T03:00:00Z"
        )
        let freeBusy = CalendarFreeBusyResult(
            start: "2026-12-26T00:00:00Z",
            end: "2026-12-27T00:00:00Z",
            timezone: "Asia/Shanghai",
            calendars: ["cal_team": [CalendarBusyInterval(startUTC: "2026-12-26T02:00:00Z", endUTC: "2026-12-26T03:00:00Z")]],
            mergedBusy: [CalendarBusyInterval(startUTC: "2026-12-26T02:00:00Z", endUTC: "2026-12-26T03:00:00Z")]
        )
        let slots = CalendarFindSlotsResult(
            timezone: "Asia/Shanghai",
            durationMinutes: 30,
            slots: [
                CalendarAvailableSlot(
                    startUTC: "2026-12-26T06:00:00Z",
                    endUTC: "2026-12-26T06:30:00Z",
                    startLocal: "2026-12-26 14:00",
                    endLocal: "2026-12-26 14:30",
                    timezone: "Asia/Shanghai",
                    weekday: "Saturday"
                )
            ]
        )

        await api.configure(calendars: [cal], events: [ev], freeBusy: freeBusy, slots: slots)
        let vm = CalendarViewModel(endpoint: endpoint, apiClient: api, timeZoneIdentifier: "Asia/Shanghai")

        await vm.load(initialEventID: "ev_1")
        #expect(vm.isPluginUnavailable == false)
        #expect(vm.calendars.count == 1)
        #expect(vm.events.count == 1)
        #expect(vm.selectedEvent?.eventID == "ev_1")

        // Switch to Free-Busy view
        await vm.switchSection(.freeBusy)
        #expect(vm.freeBusy?.mergedBusy.count == 1)
        #expect(vm.availableSlots.count == 1)

        // Create new event
        vm.presentCreateEventSheet()
        vm.draftTitle = "上线复盘会"
        vm.draftLocation = "线上"
        await vm.createEvent()
        #expect(vm.isCreateSheetPresented == false)
        #expect(vm.events.count == 2)
        #expect(await api.createdEvents.first?.title == "上线复盘会")
    }

    @MainActor
    @Test("Handles workspace-calendar pluginUnavailable calmly without surfacing raw error banner")
    func calendarPluginUnavailableState() async {
        let api = MockCalendarAPIClient()
        await api.setPluginUnavailable()

        let vm = CalendarViewModel(endpoint: endpoint, apiClient: api)
        await vm.load()

        #expect(vm.isPluginUnavailable == true)
        #expect(vm.error == nil)
    }

    @MainActor
    @Test("1-tap free slot booking prefills start/duration, all-day toggle works, and L0 labels humanize attendee status and fdb:// URIs")
    func freeSlotBookingAllDayAndHumanizedLabels() async throws {
        let api = MockCalendarAPIClient()
        let cal = WorkspaceCalendarSummary(id: "cal_team", spaceSlug: "eng", name: "团队日历", timezone: "Asia/Shanghai")
        let slot = CalendarAvailableSlot(
            startUTC: "2026-12-26T06:00:00Z",
            endUTC: "2026-12-26T06:45:00Z",
            startLocal: "2026-12-26 14:00",
            endLocal: "2026-12-26 14:45",
            timezone: "Asia/Shanghai",
            weekday: "Saturday"
        )
        await api.configure(calendars: [cal], events: [])
        let vm = CalendarViewModel(endpoint: endpoint, apiClient: api, timeZoneIdentifier: "Asia/Shanghai")
        await vm.load()

        // 1-tap free slot booking prefills start date & 45 min duration
        vm.presentCreateEventSheet(for: slot)
        #expect(vm.isCreateSheetPresented == true)
        #expect(vm.draftDurationMinutes == 45)
        #expect(vm.draftIsAllDay == false)
        let expectedStart = try #require(HumanFormat.parseISO8601(slot.startUTC))
        #expect(vm.draftStartDate == expectedStart)

        // All-day toggle sends isAllDay = true cleanly
        vm.draftTitle = "全员复盘日"
        vm.draftIsAllDay = true
        await vm.createEvent()
        let createdReq = try #require(await api.createdEvents.last)
        #expect(createdReq.isAllDay == true)

        // Humanized L0 labels never leak raw technical status or fdb:// URI
        #expect(CalendarViewModel.attendeeStatusLabel("accepted") == "已接受")
        #expect(CalendarViewModel.attendeeStatusLabel("needs_action") == "待回复")
        #expect(CalendarViewModel.weekdayLabel("Saturday") == "周六")

        let approvalLinkLabel = CalendarViewModel.linkedURILabel("fdb://approvals/appr_42")
        #expect(!approvalLinkLabel.contains("fdb://"))
        #expect(approvalLinkLabel == "查看关联审批")

        let fileLinkLabel = CalendarViewModel.linkedURILabel("fdb://eng/vfs/file/docs/spec.md")
        #expect(!fileLinkLabel.contains("fdb://"))
        #expect(fileLinkLabel.contains("spec.md"))
    }
}
