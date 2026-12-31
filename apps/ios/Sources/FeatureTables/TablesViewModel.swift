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
    public var selectedSpaceSlug: String?
    public var tables: [TableSummary] = []
    public var activeSchema: TableWithSchema?
    public var records: [TableRecord] = []
    public var totalRecords: Int64 = 0
    public var nextCursor: String?
    public var searchQuery: String = ""
    public var sortFieldKey: String?
    public var sortDescending: Bool = false
    public var selectedRecord: TableRecord?

    // Create record sheet state
    public var isCreateSheetPresented: Bool = false
    public var draftFieldValues: [String: String] = [:]
    public var isSavingRecord: Bool = false
    public var createRecordError: HumanError?

    public var isLoading: Bool = false
    public var isLoadingMore: Bool = false
    public var error: HumanError?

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

    public func loadTables(spaceSlug: String? = nil, initialTableID: String? = nil) async {
        selectedSpaceSlug = ResilientDecode.nonBlank(spaceSlug)
        isLoading = true
        error = nil

        let currentEndpoint = endpoint
        let client = apiClient
        let targetSpace = selectedSpaceSlug

        async let spacesTask: [SpaceSummary] = (try? await client.listSpaces(endpoint: currentEndpoint)) ?? []
        async let tablesTask: Result<[TableSummary], any Error> = {
            do {
                return .success(try await client.listTables(endpoint: currentEndpoint, spaceSlug: targetSpace, limit: 100, offset: 0))
            } catch {
                return .failure(error)
            }
        }()

        spaces = await spacesTask
        let tablesResult = await tablesTask

        switch tablesResult {
        case let .success(items):
            tables = items
            isLoading = false
            error = nil
            if let tableID = ResilientDecode.nonBlank(initialTableID) {
                await openTable(id: tableID)
            }
        case let .failure(err):
            let presented = HumanError.present(anyError: err)
            isLoading = false
            error = presented
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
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
        nextCursor = nil
        selectedRecord = nil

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
            limit: 50,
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
            records = result.items
            totalRecords = result.total
            nextCursor = ResilientDecode.nonBlank(result.nextCursor)
            if !result.fields.isEmpty, let existing = activeSchema {
                activeSchema = TableWithSchema(
                    table: existing.table,
                    fields: result.fields,
                    views: existing.views
                )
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
              let cursor = ResilientDecode.nonBlank(nextCursor),
              !isLoadingMore else {
            return
        }
        isLoadingMore = true

        var sorts: [TableQuerySort] = []
        if let key = ResilientDecode.nonBlank(sortFieldKey) {
            sorts.append(TableQuerySort(field: key, desc: sortDescending))
        }

        do {
            let result = try await apiClient.queryTableRecords(
                endpoint: endpoint,
                tableID: tableID,
                request: TableQueryRequest(
                    limit: 50,
                    cursor: cursor,
                    search: ResilientDecode.nonBlank(searchQuery),
                    sorts: sorts
                )
            )
            let existingIDs = Set(records.map(\.id))
            let fresh = result.items.filter { !existingIDs.contains($0.id) }
            records.append(contentsOf: fresh)
            totalRecords = result.total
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
            payload[field.fieldKey] = Self.coerceDraftValue(raw, fieldType: field.type)
        }

        do {
            let created = try await apiClient.createTableRecord(
                endpoint: endpoint,
                tableID: tableID,
                request: CreateTableRecordRequest(data: payload)
            )
            records.insert(created, at: 0)
            totalRecords += 1
            isSavingRecord = false
            isCreateSheetPresented = false
            draftFieldValues = [:]
        } catch {
            let presented = HumanError.present(anyError: error)
            isSavingRecord = false
            createRecordError = presented
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
        }
    }

    @discardableResult
    public func navigateUp() -> Bool {
        if pane == .detail {
            pane = .list
            activeSchema = nil
            records = []
            searchQuery = ""
            sortFieldKey = nil
            selectedRecord = nil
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
        default:
            return .string(raw)
        }
    }

    public func clearError() {
        error = nil
    }
}
