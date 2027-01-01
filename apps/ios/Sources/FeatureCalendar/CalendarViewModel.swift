import FDBCore
import Foundation

public enum CalendarSectionMode: String, Sendable, CaseIterable, Hashable {
    case events
    case freeBusy

    public var title: String { self == .events ? "日程" : "忙闲与空闲时段" }
}

public enum CalendarRangePreset: Int, Sendable, CaseIterable, Hashable {
    case today = 1
    case week = 7
    case twoWeeks = 14

    public var title: String {
        switch self {
        case .today: return "今天"
        case .week: return "未来 7 天"
        case .twoWeeks: return "未来 14 天"
        }
    }
}

public enum CalendarRecurrencePreset: String, Sendable, CaseIterable, Hashable {
    case none, daily, weekly, monthly, yearly

    public var title: String {
        switch self {
        case .none: return "不重复"
        case .daily: return "每天"
        case .weekly: return "每周"
        case .monthly: return "每月"
        case .yearly: return "每年"
        }
    }

    public var rrule: String? {
        switch self {
        case .none: return nil
        case .daily: return "FREQ=DAILY"
        case .weekly: return "FREQ=WEEKLY"
        case .monthly: return "FREQ=MONTHLY"
        case .yearly: return "FREQ=YEARLY"
        }
    }

    public static func fromRRule(_ raw: String?) -> CalendarRecurrencePreset {
        guard let upper = raw?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased(), !upper.isEmpty else { return .none }
        if upper.contains("FREQ=DAILY") { return .daily }
        if upper.contains("FREQ=WEEKLY") { return .weekly }
        if upper.contains("FREQ=MONTHLY") { return .monthly }
        if upper.contains("FREQ=YEARLY") { return .yearly }
        return .none
    }
}

@Observable
@MainActor
public final class CalendarViewModel {
    public var sectionMode: CalendarSectionMode = .events
    public var rangePreset: CalendarRangePreset = .week
    public var spaces: [SpaceSummary] = []
    public var selectedSpaceID: String?
    public var calendars: [WorkspaceCalendarSummary] = []
    public var selectedCalendarID: String?
    public var events: [CalendarEventItem] = []
    public var conflicts: [CalendarConflictItem] = []
    public var selectedEvent: CalendarEventItem?
    public var freeBusy: CalendarFreeBusyResult?
    public var availableSlots: [CalendarAvailableSlot] = []
    public var slotDurationMinutes: Int = 30
    public var isPluginUnavailable: Bool = false

    // Create / Edit event sheet
    public var isCreateSheetPresented: Bool = false
    public var editingEventID: String?
    public var draftCalendarID: String?
    public var draftTitle: String = ""
    public var draftLocation: String = ""
    public var draftDescription: String = ""
    public var draftStartDate: Date = CalendarViewModel.defaultNextHourDate()
    public var draftDurationMinutes: Int = 60
    public var draftIsAllDay: Bool = false
    public var draftRecurrence: CalendarRecurrencePreset = .none
    public var draftTransparency: CalendarEventTransparency = .opaque
    public var isCreatingEvent: Bool = false
    public var isLoadingEventForEdit: Bool = false
    public var createError: HumanError?

    public var pendingDeleteEvent: CalendarEventItem?
    public var isDeletingEvent: Bool = false
    public var isEnsuringDefaultCalendar: Bool = false
    public var isLoading: Bool = false
    public var isLoadingFreeBusy: Bool = false
    public var error: HumanError?

    @ObservationIgnored private var originalEditingRRule: String?
    @ObservationIgnored private var originalEditingPreset: CalendarRecurrencePreset = .none

    private let endpoint: ServerEndpoint
    private let apiClient: any FDBAPIClientProtocol
    private let initialSpaceID: String?
    private let timeZoneIdentifier: String
    private let referenceDateProvider: @Sendable () -> Date
    private let onOpenDeepLink: (@MainActor (String) -> Void)?
    private let onOpenExternalURL: (@MainActor (String) -> Void)?
    private let onSessionExpired: (@MainActor () -> Void)?

    public init(
        endpoint: ServerEndpoint,
        apiClient: any FDBAPIClientProtocol,
        initialSpaceID: String? = nil,
        timeZoneIdentifier: String = TimeZone.current.identifier,
        referenceDateProvider: @escaping @Sendable () -> Date = { Date() },
        onOpenDeepLink: (@MainActor (String) -> Void)? = nil,
        onOpenExternalURL: (@MainActor (String) -> Void)? = nil,
        onSessionExpired: (@MainActor () -> Void)? = nil
    ) {
        self.endpoint = endpoint
        self.apiClient = apiClient
        self.initialSpaceID = ResilientDecode.nonBlank(initialSpaceID)
        self.timeZoneIdentifier = timeZoneIdentifier
        self.referenceDateProvider = referenceDateProvider
        self.onOpenDeepLink = onOpenDeepLink
        self.onOpenExternalURL = onOpenExternalURL
        self.onSessionExpired = onSessionExpired
    }

    public var selectedSpace: SpaceSummary? {
        if let selectedSpaceID, let m = spaces.first(where: { $0.id == selectedSpaceID || $0.slug == selectedSpaceID }) { return m }
        return spaces.first
    }

    public var activeSpaceID: String? {
        ResilientDecode.nonBlank(selectedSpace?.id) ?? ResilientDecode.nonBlank(selectedSpaceID) ?? initialSpaceID
    }

    public var writableCalendars: [WorkspaceCalendarSummary] { calendars.filter { !$0.isReadOnly } }
    public var isEditingEvent: Bool { editingEventID != nil }

    public var conflictingOccurrenceKeys: Set<String> {
        Set(conflicts.flatMap { [$0.eventA.occurrenceKey, $0.eventB.occurrenceKey] })
    }

    public func isConflicting(_ event: CalendarEventItem) -> Bool {
        conflictingOccurrenceKeys.contains(event.occurrenceKey)
    }

    public func conflicts(for event: CalendarEventItem) -> [CalendarConflictItem] {
        conflicts.filter { $0.eventA.occurrenceKey == event.occurrenceKey || $0.eventB.occurrenceKey == event.occurrenceKey }
    }

    public func conflictBannerMessage() -> String? {
        guard let first = conflicts.first else { return nil }
        let a = first.eventA.title.isEmpty ? "未命名日程" : first.eventA.title
        let b = first.eventB.title.isEmpty ? "未命名日程" : first.eventB.title
        return conflicts.count == 1 ? "「\(a)」与「\(b)」时间重叠" : "「\(a)」与「\(b)」等 \(conflicts.count) 组日程存在时间重叠"
    }

    public func load(initialEventID: String? = nil) async {
        isLoading = true
        isPluginUnavailable = false
        error = nil

        let resolvedSpaceID = await ensureActiveSpaceID()
        let (windowStart, windowEnd) = currentWindowBounds()
        let ep = endpoint, client = apiClient, tz = timeZoneIdentifier
        let filterCalendarIDs: [String] = selectedCalendarID.map { [$0] } ?? []

        async let calendarsTask: Result<[WorkspaceCalendarSummary], any Error> = {
            do { return .success(try await client.listCalendars(endpoint: ep, spaceSlug: resolvedSpaceID)) }
            catch { return .failure(error) }
        }()
        async let freeBusyTask: Result<CalendarFreeBusyResult, any Error> = {
            do {
                let req = CalendarFreeBusyRequest(spaceID: resolvedSpaceID, calendarIDs: filterCalendarIDs, start: windowStart, end: windowEnd, timezone: tz)
                return .success(try await client.fetchCalendarFreeBusy(endpoint: ep, request: req))
            } catch {
                return .failure(error)
            }
        }()

        let calResult = await calendarsTask
        let fbResult = await freeBusyTask

        switch calResult {
        case let .success(fetchedCalendars):
            calendars = fetchedCalendars
            if let current = selectedCalendarID, !fetchedCalendars.contains(where: { $0.id == current }) {
                selectedCalendarID = nil
            }
            let namesByID = Dictionary(uniqueKeysWithValues: fetchedCalendars.map { ($0.id, $0.name) })
            switch fbResult {
            case let .success(fb):
                freeBusy = fb
                conflicts = fb.conflicts
                if !fb.occurrences.isEmpty {
                    events = fb.occurrences.map { $0.withCalendarName(namesByID[$0.calendarID]) }.sorted { $0.startUTC < $1.startUTC }
                } else if !(await loadEventsFallback(windowStart: windowStart, windowEnd: windowEnd, spaceID: resolvedSpaceID, namesByID: namesByID)) {
                    isLoading = false
                    return
                }
            case let .failure(fbErr):
                if let appErr = fbErr as? FDBAppError, case .pluginUnavailable = appErr {
                    handleFailure(fbErr); isLoading = false; return
                }
                conflicts = []
                if !(await loadEventsFallback(windowStart: windowStart, windowEnd: windowEnd, spaceID: resolvedSpaceID, namesByID: namesByID)) {
                    isLoading = false
                    return
                }
            }
            isLoading = false; isPluginUnavailable = false; error = nil
            if let targetID = ResilientDecode.nonBlank(initialEventID) {
                if let matched = events.first(where: { $0.eventID == targetID || $0.id == targetID }) {
                    selectedEvent = matched
                } else if let fetched = try? await client.getCalendarEvent(endpoint: ep, eventID: targetID) {
                    selectedEvent = fetched.withCalendarName(namesByID[fetched.calendarID])
                }
            }
            if sectionMode == .freeBusy { await loadFreeBusy() }
        case let .failure(err):
            handleFailure(err)
            isLoading = false
        }
    }

    public func selectSpace(_ spaceID: String) async {
        guard spaceID != selectedSpaceID else { return }
        selectedSpaceID = spaceID; selectedCalendarID = nil
        calendars = []; events = []; conflicts = []; freeBusy = nil; availableSlots = []
        await load()
    }

    public func selectRange(_ preset: CalendarRangePreset) async { rangePreset = preset; await load() }
    public func selectCalendar(id: String?) async { selectedCalendarID = id; await load() }

    public func switchSection(_ mode: CalendarSectionMode) async {
        sectionMode = mode
        if mode == .freeBusy && !isPluginUnavailable { await loadFreeBusy() }
    }

    public func loadFreeBusy() async {
        isLoadingFreeBusy = true
        error = nil

        let resolvedSpaceID = await ensureActiveSpaceID()
        let (windowStart, windowEnd) = currentWindowBounds()
        let targetIDs: [String] = selectedCalendarID.map { [$0] } ?? []
        let ep = endpoint, client = apiClient, tz = timeZoneIdentifier, duration = slotDurationMinutes

        async let fbTask: Result<CalendarFreeBusyResult, any Error> = {
            do {
                let req = CalendarFreeBusyRequest(spaceID: resolvedSpaceID, calendarIDs: targetIDs, start: windowStart, end: windowEnd, timezone: tz)
                return .success(try await client.fetchCalendarFreeBusy(endpoint: ep, request: req))
            } catch { return .failure(error) }
        }()
        async let slotsTask: CalendarFindSlotsResult? = {
            let req = CalendarFindSlotsRequest(spaceID: resolvedSpaceID, calendarIDs: targetIDs, start: windowStart, end: windowEnd, durationMinutes: duration, timezone: tz, maxResults: 12)
            return try? await client.findCalendarSlots(endpoint: ep, request: req)
        }()

        let fbResult = await fbTask
        let slotsResult = await slotsTask
        switch fbResult {
        case let .success(result):
            freeBusy = result
            conflicts = result.conflicts
            if !result.occurrences.isEmpty {
                let namesByID = Dictionary(uniqueKeysWithValues: calendars.map { ($0.id, $0.name) })
                events = result.occurrences.map { $0.withCalendarName(namesByID[$0.calendarID]) }.sorted { $0.startUTC < $1.startUTC }
            }
            availableSlots = slotsResult?.slots ?? []
            isLoadingFreeBusy = false; isPluginUnavailable = false; error = nil
        case let .failure(err):
            handleFailure(err)
            isLoadingFreeBusy = false
        }
    }

    public func ensureDefaultCalendar() async {
        guard !isEnsuringDefaultCalendar else { return }
        isEnsuringDefaultCalendar = true
        error = nil
        guard let spaceID = await ensureActiveSpaceID() else {
            isEnsuringDefaultCalendar = false
            error = HumanError(title: "未找到可用空间", message: "请先创建或加入工作空间后再初始化默认日历。", recoveryAction: .retry, diagnostic: "calendar_ensure_default_missing_space")
            return
        }
        do {
            let ensured = try await apiClient.ensureDefaultCalendar(endpoint: endpoint, spaceID: spaceID)
            if !calendars.contains(where: { $0.id == ensured.id }) { calendars.append(ensured) }
            selectedCalendarID = nil
            isEnsuringDefaultCalendar = false
            await load()
        } catch {
            isEnsuringDefaultCalendar = false
            handleFailure(error)
        }
    }

    public func presentCreateEventSheet() {
        editingEventID = nil; originalEditingRRule = nil; originalEditingPreset = .none
        draftCalendarID = selectedCalendarID ?? writableCalendars.first?.id ?? calendars.first?.id
        draftTitle = ""; draftLocation = ""; draftDescription = ""
        draftStartDate = Self.defaultNextHourDate(from: referenceDateProvider())
        draftDurationMinutes = 60; draftIsAllDay = false
        draftRecurrence = .none; draftTransparency = .opaque; createError = nil
        isCreateSheetPresented = true
    }

    /// Prefills quick event creation directly from a recommended free slot (1-tap booking).
    public func presentCreateEventSheet(for slot: CalendarAvailableSlot) {
        presentCreateEventSheet()
        if let parsedStart = HumanFormat.parseISO8601(slot.startUTC) {
            draftStartDate = parsedStart
            if let parsedEnd = HumanFormat.parseISO8601(slot.endUTC) {
                let mins = Int(round(parsedEnd.timeIntervalSince(parsedStart) / 60.0))
                draftDurationMinutes = mins >= 15 ? mins : slotDurationMinutes
            } else {
                draftDurationMinutes = slotDurationMinutes
            }
        }
        draftIsAllDay = false
    }

    /// Fetches full persisted event via `GET /api/v1/calendar/events/{id}` so recurring series metadata is never lost.
    public func beginEditing(event: CalendarEventItem) async {
        guard !isLoadingEventForEdit else { return }
        isLoadingEventForEdit = true
        createError = nil
        do {
            let full = try await apiClient.getCalendarEvent(endpoint: endpoint, eventID: event.eventID)
            editingEventID = full.eventID
            draftCalendarID = ResilientDecode.nonBlank(full.calendarID) ?? event.calendarID
            draftTitle = full.title
            draftLocation = full.location ?? ""
            draftDescription = full.description ?? ""
            draftIsAllDay = full.isAllDay
            if let parsedStart = HumanFormat.parseISO8601(full.startUTC) {
                draftStartDate = parsedStart
                draftDurationMinutes = HumanFormat.parseISO8601(full.endUTC)
                    .map { max(15, Int(round($0.timeIntervalSince(parsedStart) / 60.0))) } ?? 60
            } else {
                draftStartDate = Self.defaultNextHourDate(from: referenceDateProvider())
                draftDurationMinutes = 60
            }
            let preset = CalendarRecurrencePreset.fromRRule(full.rrule)
            draftRecurrence = preset; originalEditingPreset = preset; originalEditingRRule = full.rrule
            draftTransparency = CalendarEventTransparency.fromWire(full.transparency)
            isLoadingEventForEdit = false; selectedEvent = nil; isCreateSheetPresented = true
        } catch {
            isLoadingEventForEdit = false
            handleFailure(error)
        }
    }

    public func selectSlotDuration(_ minutes: Int) async {
        let clamped = max(15, minutes)
        guard slotDurationMinutes != clamped else { return }
        slotDurationMinutes = clamped
        if sectionMode == .freeBusy && !isPluginUnavailable { await loadFreeBusy() }
    }

    public func createEvent() async { await saveEvent() }

    public func saveEvent() async {
        guard !isCreatingEvent else { return }
        let title = draftTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else {
            createError = HumanError(title: "请填写日程标题", message: "标题不能为空。", recoveryAction: .fixInput, diagnostic: "calendar_create_empty_title")
            return
        }
        let targetCalendarID = ResilientDecode.nonBlank(draftCalendarID) ?? selectedCalendarID ?? writableCalendars.first?.id ?? calendars.first?.id
        guard let calendarID = targetCalendarID, !calendarID.isEmpty else {
            createError = HumanError(title: "未找到可用日历", message: "当前工作区尚未配置可写入的日历。", recoveryAction: .contactAdmin, diagnostic: "calendar_create_missing_calendar")
            return
        }

        isCreatingEvent = true
        createError = nil
        let (startStr, endStr) = computeDraftTimeBounds()
        let namesByID = Dictionary(uniqueKeysWithValues: calendars.map { ($0.id, $0.name) })

        do {
            if let editID = editingEventID {
                let shouldClearRRule = draftRecurrence == .none && originalEditingRRule != nil
                let effectiveRRule: String? = draftRecurrence == .none
                    ? nil
                    : (draftRecurrence == originalEditingPreset ? (originalEditingRRule ?? draftRecurrence.rrule) : draftRecurrence.rrule)
                let req = UpdateCalendarEventRequest(
                    calendarID: calendarID, title: title,
                    description: draftDescription.trimmingCharacters(in: .whitespacesAndNewlines),
                    location: draftLocation.trimmingCharacters(in: .whitespacesAndNewlines),
                    startsAt: startStr, endsAt: endStr, allDay: draftIsAllDay, timezone: timeZoneIdentifier,
                    rrule: effectiveRRule, clearRRule: shouldClearRRule, transparency: draftTransparency.rawValue
                )
                let updated = try await apiClient.updateCalendarEvent(endpoint: endpoint, eventID: editID, request: req)
                events.removeAll { $0.eventID == editID }
                events.append(updated.withCalendarName(namesByID[updated.calendarID]))
            } else {
                let req = CreateCalendarEventRequest(
                    calendarID: calendarID, title: title,
                    description: ResilientDecode.nonBlank(draftDescription), location: ResilientDecode.nonBlank(draftLocation),
                    start: startStr, end: endStr, startTZ: timeZoneIdentifier, endTZ: timeZoneIdentifier,
                    isAllDay: draftIsAllDay, rrule: draftRecurrence.rrule, transparency: draftTransparency.rawValue
                )
                let created = try await apiClient.createCalendarEvent(endpoint: endpoint, request: req)
                events.append(created.withCalendarName(namesByID[created.calendarID]))
            }
            events.sort { $0.startUTC < $1.startUTC }
            editingEventID = nil; originalEditingRRule = nil; originalEditingPreset = .none
            isCreatingEvent = false; isCreateSheetPresented = false
            await refreshExpandedOccurrencesIfBackedByServer(namesByID: namesByID)
        } catch {
            let presented = HumanError.present(anyError: error)
            isCreatingEvent = false; createError = presented
            if presented.recoveryAction == .signInAgain { onSessionExpired?() }
        }
    }

    public func requestDelete(_ event: CalendarEventItem) { pendingDeleteEvent = event }
    public func cancelDelete() { pendingDeleteEvent = nil }

    public func confirmDeleteEvent() async {
        guard !isDeletingEvent, let target = pendingDeleteEvent else { return }
        isDeletingEvent = true; error = nil
        do {
            _ = try await apiClient.deleteCalendarEvent(endpoint: endpoint, eventID: target.eventID)
            events.removeAll { $0.eventID == target.eventID }
            conflicts.removeAll { $0.eventA.eventID == target.eventID || $0.eventB.eventID == target.eventID }
            pendingDeleteEvent = nil
            if selectedEvent?.eventID == target.eventID { selectedEvent = nil }
            isDeletingEvent = false
            let namesByID = Dictionary(uniqueKeysWithValues: calendars.map { ($0.id, $0.name) })
            await refreshExpandedOccurrencesIfBackedByServer(namesByID: namesByID)
        } catch {
            isDeletingEvent = false; pendingDeleteEvent = nil
            handleFailure(error)
        }
    }

    public func openDeepLink(_ uri: String) { onOpenDeepLink?(uri) }

    public func openExternalURL(_ url: String) {
        let trimmed = url.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        onOpenExternalURL?(trimmed)
    }

    public func clearError() { error = nil }

    public func formatEventWindow(_ event: CalendarEventItem) -> String {
        let tz = TimeZone(identifier: timeZoneIdentifier) ?? .current
        if event.isAllDay {
            if let date = ResilientDecode.nonBlank(event.startDate) { return "\(date) · 全天" }
            if let parsed = HumanFormat.parseISO8601(event.startUTC) { return "\(Self.dateOnlyString(parsed, timeZone: tz)) · 全天" }
            return "全天"
        }
        guard let start = HumanFormat.parseISO8601(event.startUTC) else { return event.startLocal ?? event.startUTC }
        let startLabel = HumanFormat.shortDateTime(start, locale: .zh, timeZone: tz)
        if let end = HumanFormat.parseISO8601(event.endUTC) { return "\(startLabel)–\(Self.timeOnlyString(end, timeZone: tz))" }
        return startLabel
    }

    public func formatBusyWindow(_ interval: CalendarBusyInterval) -> String {
        guard let start = HumanFormat.parseISO8601(interval.startUTC) else { return interval.startUTC }
        let tz = TimeZone(identifier: timeZoneIdentifier) ?? .current
        let startLabel = HumanFormat.shortDateTime(start, locale: .zh, timeZone: tz)
        if let end = HumanFormat.parseISO8601(interval.endUTC) { return "\(startLabel)–\(Self.timeOnlyString(end, timeZone: tz))" }
        return startLabel
    }

    public func formatConflictOverlap(_ conflict: CalendarConflictItem) -> String {
        formatBusyWindow(CalendarBusyInterval(startUTC: conflict.overlapStart, endUTC: conflict.overlapEnd))
    }

    public static func statusLabel(_ rawStatus: String) -> String {
        switch rawStatus.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "tentative": return "待定"
        case "cancelled", "canceled": return "已取消"
        default: return "已确认"
        }
    }

    /// Maps raw RFC 5545 / API attendee participation status into calm L0 Chinese copy.
    public static func attendeeStatusLabel(_ rawStatus: String?) -> String? {
        guard let norm = rawStatus?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !norm.isEmpty else { return nil }
        switch norm {
        case "accepted", "yes": return "已接受"
        case "declined", "rejected", "no": return "已拒绝"
        case "tentative", "maybe": return "待定"
        case "needs_action", "needs-action", "needsaction", "pending", "invited": return "待回复"
        case "delegated": return "已委派"
        case "organizer": return "组织者"
        default: return "待确认"
        }
    }

    /// Humanizes an internal `fdb://` deep link into a calm L0 action label (never showing raw URI syntax).
    public static func linkedURILabel(_ rawURI: String) -> String {
        guard let parsed = FDBDeepLinkParser.parse(rawURI) else { return "打开关联内容" }
        switch parsed {
        case .approvalDetail: return "查看关联审批"
        case .approvals: return "打开审批列表"
        case let .chat(cid): return cid == nil ? "打开对话" : "查看关联对话"
        case let .spaceFile(_, path):
            let name = path.split(separator: "/").last.map(String.init) ?? ""
            return name.isEmpty ? "查看关联文档" : "查看文档：\(name)"
        case let .spaceKB(_, path), let .kb(_, path):
            guard let path, !path.isEmpty else { return "打开资料库" }
            let name = path.split(separator: "/").last.map(String.init) ?? path
            return "查看资料：\(name)"
        case .spaceDetail, .spaces: return "打开关联空间"
        case .spaceTable, .tables: return "查看关联数据表"
        case .spaceMemory, .memory: return "查看关联记忆"
        case .calendar: return "查看关联日程"
        case .bots: return "打开智能体频道"
        case .hub: return "打开指挥中心"
        case .settings: return "打开设置"
        case .pair, .authCallback: return "打开关联内容"
        }
    }

    public static func weekdayLabel(_ rawWeekday: String) -> String {
        switch rawWeekday.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "monday", "mon": return "周一"
        case "tuesday", "tue": return "周二"
        case "wednesday", "wed": return "周三"
        case "thursday", "thu": return "周四"
        case "friday", "fri": return "周五"
        case "saturday", "sat": return "周六"
        case "sunday", "sun": return "周日"
        default: return rawWeekday
        }
    }

    // MARK: - Private Helpers

    private static var cachedTimeOnlyFormatters: [String: DateFormatter] = [:]
    private static var cachedDateOnlyFormatters: [String: DateFormatter] = [:]
    private static let cachedISO8601Formatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime]; return f
    }()

    private static func timeOnlyString(_ date: Date, timeZone: TimeZone) -> String {
        let key = timeZone.identifier
        let f = cachedTimeOnlyFormatters[key] ?? {
            let created = DateFormatter(); created.timeZone = timeZone; created.locale = Locale(identifier: "zh_CN")
            created.dateFormat = "HH:mm"; cachedTimeOnlyFormatters[key] = created; return created
        }()
        return f.string(from: date)
    }

    private static func dateOnlyString(_ date: Date, timeZone: TimeZone) -> String {
        let key = timeZone.identifier
        let f = cachedDateOnlyFormatters[key] ?? {
            let created = DateFormatter(); created.timeZone = timeZone; created.locale = Locale(identifier: "en_US_POSIX")
            created.dateFormat = "yyyy-MM-dd"; cachedDateOnlyFormatters[key] = created; return created
        }()
        return f.string(from: date)
    }

    private func ensureActiveSpaceID() async -> String? {
        if spaces.isEmpty, let fetched = try? await apiClient.listSpaces(endpoint: endpoint), !fetched.isEmpty {
            spaces = fetched
        }
        for candidate in [ResilientDecode.nonBlank(selectedSpaceID), initialSpaceID].compactMap({ $0 }) {
            if let matched = spaces.first(where: { $0.id == candidate || $0.slug == candidate }) {
                selectedSpaceID = matched.id; return matched.id
            }
            selectedSpaceID = candidate; return candidate
        }
        if let firstID = ResilientDecode.nonBlank(spaces.first?.id) {
            selectedSpaceID = firstID; return firstID
        }
        return nil
    }

    private func loadEventsFallback(windowStart: String, windowEnd: String, spaceID: String?, namesByID: [String: String]) async -> Bool {
        do {
            let fetched = try await apiClient.listCalendarEvents(
                endpoint: endpoint, start: windowStart, end: windowEnd, timezone: timeZoneIdentifier,
                calendarID: selectedCalendarID, spaceSlug: spaceID, query: nil, limit: 100
            )
            events = fetched.map { $0.withCalendarName(namesByID[$0.calendarID]) }.sorted { $0.startUTC < $1.startUTC }
            return true
        } catch {
            handleFailure(error)
            return false
        }
    }

    private func refreshExpandedOccurrencesIfBackedByServer(namesByID: [String: String]) async {
        guard let prev = freeBusy, !prev.occurrences.isEmpty else { return }
        let (windowStart, windowEnd) = currentWindowBounds()
        let req = CalendarFreeBusyRequest(spaceID: activeSpaceID, calendarIDs: selectedCalendarID.map { [$0] } ?? [], start: windowStart, end: windowEnd, timezone: timeZoneIdentifier)
        if let refreshed = try? await apiClient.fetchCalendarFreeBusy(endpoint: endpoint, request: req) {
            freeBusy = refreshed; conflicts = refreshed.conflicts
            if !refreshed.occurrences.isEmpty || events.isEmpty {
                events = refreshed.occurrences.map { $0.withCalendarName(namesByID[$0.calendarID]) }.sorted { $0.startUTC < $1.startUTC }
            }
        }
    }

    private func computeDraftTimeBounds() -> (String, String) {
        if draftIsAllDay {
            var cal = Calendar(identifier: .gregorian)
            cal.timeZone = TimeZone(identifier: timeZoneIdentifier) ?? .current
            let dayStart = cal.startOfDay(for: draftStartDate)
            let dayEnd = cal.date(byAdding: .day, value: 1, to: dayStart) ?? dayStart.addingTimeInterval(86_400)
            return (Self.cachedISO8601Formatter.string(from: dayStart), Self.cachedISO8601Formatter.string(from: dayEnd))
        }
        let endDate = draftStartDate.addingTimeInterval(TimeInterval(max(15, draftDurationMinutes) * 60))
        return (Self.cachedISO8601Formatter.string(from: draftStartDate), Self.cachedISO8601Formatter.string(from: endDate))
    }

    private func currentWindowBounds() -> (String, String) {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: timeZoneIdentifier) ?? .current
        let startOfDay = cal.startOfDay(for: referenceDateProvider())
        let endDate = cal.date(byAdding: .day, value: rangePreset.rawValue, to: startOfDay)
            ?? startOfDay.addingTimeInterval(TimeInterval(rangePreset.rawValue * 86_400))
        return (Self.cachedISO8601Formatter.string(from: startOfDay), Self.cachedISO8601Formatter.string(from: endDate))
    }

    private func handleFailure(_ err: any Error) {
        if let appError = err as? FDBAppError, case .pluginUnavailable = appError {
            isPluginUnavailable = true; error = nil; return
        }
        let presented = HumanError.present(anyError: err)
        error = presented
        if presented.recoveryAction == .signInAgain { onSessionExpired?() }
    }

    private static func defaultNextHourDate(from date: Date = Date()) -> Date {
        Date(timeIntervalSinceReferenceDate: ceil(date.timeIntervalSinceReferenceDate / 3600.0) * 3600.0)
    }
}
