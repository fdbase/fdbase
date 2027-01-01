import FDBCore
import Foundation

public enum TablesDisplayMode: String, Sendable, CaseIterable, Hashable {
    case cards
    case grid

    public var title: String {
        switch self {
        case .cards: return "卡片"
        case .grid: return "紧凑表格"
        }
    }
}

public enum TablesPane: String, Sendable, Equatable, Hashable {
    case list
    case detail
}

@Observable
@MainActor
public final class TablesViewModel {
    public var pane: TablesPane = .list
    public var displayMode: TablesDisplayMode = .cards
    public var spaces: [SpaceSummary] = []
    public var selectedSpaceID: String?
    public var selectedSpaceSlug: String?
    public var tables: [TableSummary] = []
    public var activeSchema: TableWithSchema?
    public var records: [TableRecord] = []
    public var totalRecords: Int64 = 0
    public var pageSize: Int = 50
    public var nextCursor: String?
    public var searchQuery: String = ""
    public var sortFieldKey: String?
    public var sortDescending: Bool = false
    public var selectedRecord: TableRecord?

    // Create record sheet state
    public var isCreateSheetPresented: Bool = false
    public var draftFieldValues: [String: String] = [:]
    public var draftDateRangeEnds: [String: String] = [:]
    public var draftBodyMarkdown: String = ""
    public var isSavingRecord: Bool = false
    public var createRecordError: HumanError?

    // Edit & delete record state
    public var editingRecord: TableRecord?
    public var isEditSheetPresented: Bool = false
    public var editFieldValues: [String: String] = [:]
    public var editDateRangeEnds: [String: String] = [:]
    public var editBodyMarkdown: String = ""
    public var isUpdatingRecord: Bool = false
    public var updateRecordError: HumanError?
    public var recordPendingDeletion: TableRecord?
    public var isDeletingRecord: Bool = false
    public var deleteRecordError: HumanError?

    public var isLoading: Bool = false
    public var isLoadingMore: Bool = false
    public var error: HumanError?

    private var originalEditFieldValues: [String: String] = [:]
    private var originalEditDateRangeEnds: [String: String] = [:]
    private var originalEditBodyMarkdown: String = ""

    private let endpoint: ServerEndpoint
    private let apiClient: any FDBAPIClientProtocol
    private let onSessionExpired: (@MainActor () -> Void)?

    public init(
        endpoint: ServerEndpoint,
        apiClient: any FDBAPIClientProtocol,
        onSessionExpired: (@MainActor () -> Void)? = nil
    ) {
        self.endpoint = endpoint
        self.apiClient = apiClient
        self.onSessionExpired = onSessionExpired
    }

    public var orderedFields: [TableField] {
        (activeSchema?.fields ?? []).sorted { $0.position < $1.position }
    }

    public var editableFields: [TableField] {
        orderedFields.filter { !$0.isComputedOrReadOnly && !$0.sensitive }
    }

    public var hasMoreRecords: Bool { Int64(records.count) < totalRecords }

    public func isSpaceSelected(_ space: SpaceSummary) -> Bool {
        selectedSpaceID == space.id || selectedSpaceSlug == space.slug || selectedSpaceSlug == space.id
    }

    public func handleNavigationTarget(spaceSlug: String?, tableID: String?) async {
        let targetSpace = ResilientDecode.nonBlank(spaceSlug)
        let targetTableID = ResilientDecode.nonBlank(tableID)
        if tables.isEmpty && !isLoading {
            await loadTables(spaceSlug: targetSpace, initialTableID: targetTableID)
            return
        }
        if let targetTableID {
            if pane != .detail || activeSchema?.table.id != targetTableID {
                await openTable(id: targetTableID)
            }
            return
        }
        if let targetSpace, targetSpace != selectedSpaceID, targetSpace != selectedSpaceSlug {
            pane = .list
            await loadTables(spaceSlug: targetSpace)
        }
    }

    public func loadTables(spaceSlug: String? = nil, initialTableID: String? = nil) async {
        let requestedSpace = ResilientDecode.nonBlank(spaceSlug)
        isLoading = true
        error = nil

        let currentEndpoint = endpoint
        let client = apiClient
        let targetSpaceID: String?

        if let requestedSpace {
            if spaces.isEmpty {
                spaces = (try? await client.listSpaces(endpoint: currentEndpoint)) ?? []
            }
            let matched = spaces.first(where: { $0.id == requestedSpace || $0.slug == requestedSpace })
            targetSpaceID = matched?.id ?? requestedSpace
            selectedSpaceID = targetSpaceID
            selectedSpaceSlug = matched?.slug ?? requestedSpace
        } else {
            targetSpaceID = nil
            selectedSpaceID = nil
            selectedSpaceSlug = nil
        }

        do {
            if requestedSpace == nil {
                async let spacesTask: [SpaceSummary] = (try? await client.listSpaces(endpoint: currentEndpoint)) ?? []
                let items = try await client.listTables(endpoint: currentEndpoint, spaceSlug: nil, limit: 100, offset: 0)
                spaces = await spacesTask
                tables = items
            } else {
                tables = try await client.listTables(endpoint: currentEndpoint, spaceSlug: targetSpaceID, limit: 100, offset: 0)
            }
            isLoading = false
            if let tableID = ResilientDecode.nonBlank(initialTableID) {
                await openTable(id: tableID)
            }
        } catch {
            isLoading = false
            self.error = presentError(error)
        }
    }

    public func openTable(_ table: TableSummary) async {
        await openTable(id: table.id)
    }

    public func openTable(id tableID: String) async {
        pane = .detail
        isLoading = true
        error = nil
        records = []
        totalRecords = 0
        nextCursor = nil
        selectedRecord = nil
        editingRecord = nil
        isEditSheetPresented = false
        recordPendingDeletion = nil
        deleteRecordError = nil

        do {
            let schema = try await apiClient.fetchTableSchema(endpoint: endpoint, tableID: tableID)
            activeSchema = schema
            await refreshRecords()
        } catch {
            let presented = HumanError.present(anyError: error)
            isLoading = false
            self.error = presented
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
        }
    }

    public func refreshRecords() async {
        guard let tableID = activeSchema?.table.id else { return }
        isLoading = true
        error = nil

        var sorts: [TableQuerySort] = []
        if let key = ResilientDecode.nonBlank(sortFieldKey) {
            sorts.append(TableQuerySort(field: key, desc: sortDescending))
        }

        let request = TableQueryRequest(
            limit: pageSize,
            offset: 0,
            search: ResilientDecode.nonBlank(searchQuery),
            sorts: sorts
        )

        do {
            let result = try await apiClient.queryTableRecords(
                endpoint: endpoint,
                tableID: tableID,
                request: request
            )
            records = result.records
            totalRecords = result.total
            nextCursor = ResilientDecode.nonBlank(result.nextCursor)
            if !result.fields.isEmpty, let existing = activeSchema {
                activeSchema = TableWithSchema(
                    table: existing.table,
                    fields: result.fields,
                    views: existing.views
                )
            }
            if let currentSelected = selectedRecord,
               let refreshed = records.first(where: { $0.id == currentSelected.id }) {
                selectedRecord = refreshed
            }
            isLoading = false
            error = nil
        } catch {
            let presented = HumanError.present(anyError: error)
            isLoading = false
            self.error = presented
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
        }
    }

    public func loadMoreRecords() async {
        guard let tableID = activeSchema?.table.id,
              hasMoreRecords,
              !isLoadingMore else {
            return
        }
        isLoadingMore = true

        var sorts: [TableQuerySort] = []
        if let key = ResilientDecode.nonBlank(sortFieldKey) {
            sorts.append(TableQuerySort(field: key, desc: sortDescending))
        }

        let nextOffset = records.count

        do {
            let result = try await apiClient.queryTableRecords(
                endpoint: endpoint,
                tableID: tableID,
                request: TableQueryRequest(
                    limit: pageSize,
                    offset: nextOffset,
                    cursor: ResilientDecode.nonBlank(nextCursor),
                    search: ResilientDecode.nonBlank(searchQuery),
                    sorts: sorts
                )
            )
            let existingIDs = Set(records.map(\.id))
            let fresh = result.records.filter { !existingIDs.contains($0.id) }
            records.append(contentsOf: fresh)
            totalRecords = result.records.isEmpty ? Int64(records.count) : result.total
            nextCursor = ResilientDecode.nonBlank(result.nextCursor)
            isLoadingMore = false
        } catch {
            let presented = HumanError.present(anyError: error)
            isLoadingMore = false
            self.error = presented
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
        }
    }

    public func toggleSort(fieldKey: String) async {
        if sortFieldKey == fieldKey {
            sortDescending.toggle()
        } else {
            sortFieldKey = fieldKey
            sortDescending = false
        }
        await refreshRecords()
    }

    public func presentCreateSheet() {
        draftFieldValues = [:]
        draftDateRangeEnds = [:]
        draftBodyMarkdown = ""
        createRecordError = nil
        isCreateSheetPresented = true
    }

    public func submitNewRecord() async {
        guard let tableID = activeSchema?.table.id, !isSavingRecord else { return }
        isSavingRecord = true
        createRecordError = nil

        var payload: [String: AnyJSONValue] = [:]
        for field in editableFields {
            let raw = (draftFieldValues[field.fieldKey] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !raw.isEmpty else { continue }
            payload[field.fieldKey] = Self.coerceDraftValue(raw, field: field, endDate: ResilientDecode.nonBlank(draftDateRangeEnds[field.fieldKey]))
        }

        do {
            let created = try await apiClient.createTableRecord(
                endpoint: endpoint,
                tableID: tableID,
                request: CreateTableRecordRequest(data: payload, bodyMarkdown: ResilientDecode.nonBlank(draftBodyMarkdown))
            )
            records.insert(created, at: 0)
            totalRecords += 1
            isSavingRecord = false
            isCreateSheetPresented = false
            draftFieldValues = [:]
            draftDateRangeEnds = [:]
            draftBodyMarkdown = ""
        } catch {
            isSavingRecord = false
            createRecordError = presentError(error)
        }
    }

    public func presentEditSheet(for record: TableRecord) {
        var values: [String: String] = [:]
        var rangeEnds: [String: String] = [:]
        for field in editableFields {
            let (primary, endDate) = Self.draftValues(for: field, from: record)
            values[field.fieldKey] = primary
            if let endDate { rangeEnds[field.fieldKey] = endDate }
        }
        editingRecord = record
        editFieldValues = values
        editDateRangeEnds = rangeEnds
        editBodyMarkdown = record.bodyMarkdown
        originalEditFieldValues = values
        originalEditDateRangeEnds = rangeEnds
        originalEditBodyMarkdown = record.bodyMarkdown
        updateRecordError = nil
        isEditSheetPresented = true
    }

    public func dismissEditSheet() {
        isEditSheetPresented = false
        editingRecord = nil
        updateRecordError = nil
    }

    public func submitEditRecord() async {
        guard let tableID = activeSchema?.table.id, let record = editingRecord, !isUpdatingRecord else { return }
        isUpdatingRecord = true
        updateRecordError = nil

        var patchedData: [String: AnyJSONValue] = [:]
        for field in editableFields {
            let key = field.fieldKey
            let currentRaw = (editFieldValues[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let originalRaw = (originalEditFieldValues[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let currentEnd = (editDateRangeEnds[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let originalEnd = (originalEditDateRangeEnds[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard currentRaw != originalRaw || currentEnd != originalEnd else { continue }
            patchedData[key] = currentRaw.isEmpty
                ? .null
                : Self.coerceDraftValue(currentRaw, field: field, endDate: currentEnd.isEmpty ? nil : currentEnd)
        }

        let patchedBody: String? = editBodyMarkdown != originalEditBodyMarkdown ? editBodyMarkdown : nil

        do {
            let updated = try await apiClient.updateTableRecord(
                endpoint: endpoint,
                tableID: tableID,
                recordID: record.id,
                request: UpdateTableRecordRequest(data: patchedData, bodyMarkdown: patchedBody, expectedVersion: record.version)
            )
            if let idx = records.firstIndex(where: { $0.id == updated.id }) { records[idx] = updated }
            if selectedRecord?.id == updated.id { selectedRecord = updated }
            isUpdatingRecord = false
            isEditSheetPresented = false
            editingRecord = nil
        } catch {
            isUpdatingRecord = false
            updateRecordError = presentError(error)
        }
    }

    public func requestDeleteRecord(_ record: TableRecord) {
        deleteRecordError = nil
        recordPendingDeletion = record
    }

    public func cancelDeleteRecord() { recordPendingDeletion = nil }

    public func confirmDeleteRecord() async {
        guard let tableID = activeSchema?.table.id, let target = recordPendingDeletion, !isDeletingRecord else { return }
        isDeletingRecord = true
        deleteRecordError = nil

        do {
            let deleted = try await apiClient.deleteTableRecord(endpoint: endpoint, tableID: tableID, recordID: target.id)
            if deleted {
                records.removeAll { $0.id == target.id }
                totalRecords = max(0, totalRecords - 1)
                if selectedRecord?.id == target.id { selectedRecord = nil }
                if editingRecord?.id == target.id { isEditSheetPresented = false; editingRecord = nil }
            }
            recordPendingDeletion = nil
            isDeletingRecord = false
        } catch {
            recordPendingDeletion = nil
            isDeletingRecord = false
            let presented = presentError(error)
            deleteRecordError = presented
            self.error = presented
        }
    }

    private func presentError(_ err: any Error) -> HumanError {
        let presented = HumanError.present(anyError: err)
        if presented.recoveryAction == .signInAgain { onSessionExpired?() }
        return presented
    }

    @discardableResult
    public func navigateUp() -> Bool {
        if pane == .detail {
            pane = .list
            activeSchema = nil
            records = []
            totalRecords = 0
            searchQuery = ""
            sortFieldKey = nil
            selectedRecord = nil
            editingRecord = nil
            isEditSheetPresented = false
            recordPendingDeletion = nil
            deleteRecordError = nil
            error = nil
            return true
        }
        return false
    }

    public func primaryDisplayTitle(for record: TableRecord) -> String {
        if let primaryID = activeSchema?.table.primaryFieldID,
           let primaryField = orderedFields.first(where: { $0.id == primaryID }) {
            let val = record.formattedValue(for: primaryField)
            if val != "—" { return val }
        }
        if let firstField = orderedFields.first {
            let val = record.formattedValue(for: firstField)
            if val != "—" { return val }
        }
        return record.autoNumber > 0 ? "记录 #\(record.autoNumber)" : "记录"
    }

    private static let draftDateOnlyFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone.current
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter
    }()

    private static let draftDateTimeFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    public static func formatDraftDate(_ date: Date, includeTime: Bool) -> String {
        if includeTime {
            return draftDateTimeFormatter.string(from: date)
        }
        return draftDateOnlyFormatter.string(from: date)
    }

    public static func parseDraftDate(_ raw: String?) -> Date? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        if let parsed = HumanFormat.parseISO8601(trimmed) {
            return parsed
        }
        return draftDateOnlyFormatter.date(from: trimmed)
    }

    public static func isTruthyCheckbox(_ raw: String?) -> Bool {
        let lower = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower == "true" || lower == "1" || lower == "是" || lower == "yes"
    }

    public static func multiSelectValues(from raw: String?) -> [String] {
        (raw ?? "")
            .split(whereSeparator: { $0 == "," || $0 == "、" || $0 == "，" })
            .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    public static func toggleMultiSelectChoice(_ choice: String, in raw: String?) -> String {
        var current = multiSelectValues(from: raw)
        if let idx = current.firstIndex(of: choice) {
            current.remove(at: idx)
        } else {
            current.append(choice)
        }
        return current.joined(separator: ", ")
    }

    public static func draftValues(for field: TableField, from record: TableRecord) -> (primary: String, endDate: String?) {
        guard let val = record.value(for: field.fieldKey) else { return ("", nil) }
        switch field.semanticType {
        case "date_range":
            if case let .object(dict) = val {
                return (ResilientDecode.nonBlank(dict["start"]?.stringValue) ?? "", ResilientDecode.nonBlank(dict["end"]?.stringValue))
            }
            return (val.displayString, nil)
        case "boolean", "checkbox", "bool":
            if case let .bool(flag) = val { return (flag ? "true" : "false", nil) }
            return (isTruthyCheckbox(val.displayString) ? "true" : "false", nil)
        case "multi_select":
            if case let .array(items) = val {
                return (items.compactMap { ResilientDecode.nonBlank($0.stringValue) }.joined(separator: ", "), nil)
            }
            return (val.displayString, nil)
        case "member", "relation":
            return (extractIdentifierDraft(from: val), nil)
        default:
            return (val.displayString, nil)
        }
    }

    private static func extractIdentifierDraft(from value: AnyJSONValue) -> String {
        switch value {
        case let .string(text): return text
        case let .object(dict):
            return ResilientDecode.nonBlank(dict["id"]?.stringValue)
                ?? ResilientDecode.nonBlank(dict["label"]?.stringValue)
                ?? ResilientDecode.nonBlank(dict["name"]?.stringValue) ?? ""
        case let .array(items):
            return items.compactMap { ResilientDecode.nonBlank(extractIdentifierDraft(from: $0)) }.joined(separator: ", ")
        default: return value.displayString
        }
    }

    public static func coerceDraftValue(_ raw: String, field: TableField, endDate: String? = nil) -> AnyJSONValue {
        switch field.semanticType {
        case "date_range":
            var dict: [String: AnyJSONValue] = ["start": .string(raw)]
            if let end = ResilientDecode.nonBlank(endDate) { dict["end"] = .string(end) }
            return .object(dict)
        case "member", "relation":
            let parts = multiSelectValues(from: raw)
            if !field.allowsMultipleValues || parts.count <= 1 { return .string(parts.first ?? raw) }
            return .array(parts.map { .string($0) })
        default:
            return coerceDraftValue(raw, fieldType: field.semanticType)
        }
    }

    public static func coerceDraftValue(_ raw: String, fieldType: String) -> AnyJSONValue {
        switch fieldType.lowercased() {
        case "number", "currency", "percent", "int", "integer", "float", "double", "decimal":
            if let intVal = Int64(raw) {
                return .int(intVal)
            }
            if let doubleVal = Double(raw) {
                return .double(doubleVal)
            }
            return .string(raw)
        case "checkbox", "bool", "boolean":
            return .bool(isTruthyCheckbox(raw))
        case "multi_select":
            return .array(multiSelectValues(from: raw).map { .string($0) })
        case "date_range":
            return .object(["start": .string(raw)])
        default:
            return .string(raw)
        }
    }

    public func clearError() {
        error = nil
    }
}
