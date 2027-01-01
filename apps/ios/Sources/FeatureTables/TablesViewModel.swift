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
    public var activeViewID: String?
    public var records: [TableRecord] = []
    public var totalRecords: Int64 = 0
    public var pageSize: Int = 50
    public var nextCursor: String?
    public var searchQuery: String = ""
    public var sortFieldKey: String?
    public var sortDescending: Bool = false
    public var selectedRecord: TableRecord?

    // Hierarchy state
    public var collapsedParentIDs: Set<String> = []

    // Create record sheet state
    public var isCreateSheetPresented: Bool = false
    public var draftParentRecordID: String?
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

    // Add field sheet state
    public var isAddFieldSheetPresented: Bool = false
    public var isCreatingField: Bool = false
    public var createFieldError: HumanError?

    // Interactive Button & AI Fill state
    public var busyCellKeys: Set<String> = []
    public var actionFeedbackMessage: String?
    public var pendingOpenURL: URL?

    public var isLoading: Bool = false
    public var isLoadingMore: Bool = false
    public var error: HumanError?

    private var originalEditFieldValues: [String: String] = [:]
    private var originalEditDateRangeEnds: [String: String] = [:]
    private var originalEditBodyMarkdown: String = ""

    let endpoint: ServerEndpoint
    let apiClient: any FDBAPIClientProtocol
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

    public var views: [TableViewSpec] {
        let raw = activeSchema?.views ?? []
        if !raw.isEmpty { return raw }
        return [TableViewSpec(id: "default_grid", name: "默认表格", kind: TableViewKind.grid.rawValue)]
    }

    public var activeView: TableViewSpec {
        if let activeViewID, let matched = views.first(where: { $0.id == activeViewID }) {
            return matched
        }
        return views.first ?? TableViewSpec(id: "default_grid", name: "默认表格", kind: TableViewKind.grid.rawValue)
    }

    public var orderedFields: [TableField] {
        (activeSchema?.fields ?? []).sorted { $0.position < $1.position }
    }

    /// Fields visible in the active view, honoring `activeView.hiddenFields`.
    public var visibleFields: [TableField] {
        let hidden = Set(activeView.hiddenFields ?? [])
        guard !hidden.isEmpty else { return orderedFields }
        let filtered = orderedFields.filter { !hidden.contains($0.fieldKey) }
        return filtered.isEmpty ? orderedFields : filtered
    }

    /// Strictly excludes all 9 read-only strong field types and sensitive fields.
    public var editableFields: [TableField] {
        orderedFields.filter { !$0.isReadOnly && !$0.sensitive }
    }

    public var hierarchyNodes: [TableHierarchyNode] {
        TablesHierarchyBuilder.flatten(records: records, collapsedIDs: collapsedParentIDs)
    }

    public var hasMoreRecords: Bool { Int64(records.count) < totalRecords }

    public func isSpaceSelected(_ space: SpaceSummary) -> Bool {
        selectedSpaceID == space.id || selectedSpaceSlug == space.slug || selectedSpaceSlug == space.id
    }

    public func selectView(_ view: TableViewSpec) {
        activeViewID = view.id
        if let sortField = ResilientDecode.nonBlank(view.sortField) {
            sortFieldKey = sortField
            sortDescending = (view.sortDir ?? "").lowercased() == "desc"
        }
    }

    public func toggleHierarchyExpansion(_ recordID: String) {
        if collapsedParentIDs.contains(recordID) {
            collapsedParentIDs.remove(recordID)
        } else {
            collapsedParentIDs.insert(recordID)
        }
    }

    public func cellBusyKey(recordID: String, fieldKey: String) -> String {
        "\(recordID)::\(fieldKey)"
    }

    public func isCellBusy(recordID: String, fieldKey: String) -> Bool {
        busyCellKeys.contains(cellBusyKey(recordID: recordID, fieldKey: fieldKey))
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
        activeViewID = nil
        collapsedParentIDs = []
        selectedRecord = nil
        editingRecord = nil
        isEditSheetPresented = false
        recordPendingDeletion = nil
        deleteRecordError = nil
        actionFeedbackMessage = nil

        do {
            let schema = try await apiClient.fetchTableSchema(endpoint: endpoint, tableID: tableID)
            activeSchema = schema
            activeViewID = schema.views.first?.id
            await refreshRecords()
        } catch {
            let presented = HumanError.present(anyError: error)
            isLoading = false
            self.error = presented
            if presented.recoveryAction == .signInAgain { onSessionExpired?() }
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
            let result = try await apiClient.queryTableRecords(endpoint: endpoint, tableID: tableID, request: request)
            records = result.records
            totalRecords = result.total
            nextCursor = ResilientDecode.nonBlank(result.nextCursor)
            if !result.fields.isEmpty, let existing = activeSchema {
                activeSchema = TableWithSchema(table: existing.table, fields: result.fields, views: existing.views)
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
            if presented.recoveryAction == .signInAgain { onSessionExpired?() }
        }
    }

    public func loadMoreRecords() async {
        guard let tableID = activeSchema?.table.id, hasMoreRecords, !isLoadingMore else { return }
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
                    limit: pageSize,
                    offset: records.count,
                    cursor: ResilientDecode.nonBlank(nextCursor),
                    search: ResilientDecode.nonBlank(searchQuery),
                    sorts: sorts
                )
            )
            let existingIDs = Set(records.map(\.id))
            records.append(contentsOf: result.records.filter { !existingIDs.contains($0.id) })
            totalRecords = result.records.isEmpty ? Int64(records.count) : result.total
            nextCursor = ResilientDecode.nonBlank(result.nextCursor)
            isLoadingMore = false
        } catch {
            let presented = HumanError.present(anyError: error)
            isLoadingMore = false
            self.error = presented
            if presented.recoveryAction == .signInAgain { onSessionExpired?() }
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

    public func presentCreateSheet(parentRecordID: String? = nil) {
        draftParentRecordID = ResilientDecode.nonBlank(parentRecordID)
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

        var rawPayload: [String: AnyJSONValue] = [:]
        for field in editableFields {
            let raw = (draftFieldValues[field.fieldKey] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !raw.isEmpty else { continue }
            rawPayload[field.fieldKey] = Self.coerceDraftValue(
                raw,
                field: field,
                endDate: ResilientDecode.nonBlank(draftDateRangeEnds[field.fieldKey])
            )
        }
        let payload = Self.sanitizeWritablePayload(rawPayload, fields: orderedFields)

        do {
            let created = try await apiClient.createTableRecord(
                endpoint: endpoint,
                tableID: tableID,
                request: CreateTableRecordRequest(
                    data: payload,
                    bodyMarkdown: ResilientDecode.nonBlank(draftBodyMarkdown),
                    parentRecordID: draftParentRecordID
                )
            )
            records.insert(created, at: 0)
            totalRecords += 1
            if let pid = draftParentRecordID {
                collapsedParentIDs.remove(pid)
            }
            isSavingRecord = false
            isCreateSheetPresented = false
            draftParentRecordID = nil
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

        var rawPatched: [String: AnyJSONValue] = [:]
        for field in editableFields {
            let key = field.fieldKey
            let currentRaw = (editFieldValues[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let originalRaw = (originalEditFieldValues[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let currentEnd = (editDateRangeEnds[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let originalEnd = (originalEditDateRangeEnds[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard currentRaw != originalRaw || currentEnd != originalEnd else { continue }
            rawPatched[key] = currentRaw.isEmpty
                ? .null
                : Self.coerceDraftValue(currentRaw, field: field, endDate: currentEnd.isEmpty ? nil : currentEnd)
        }

        let patchedData = Self.sanitizeWritablePayload(rawPatched, fields: orderedFields)
        let patchedBody: String? = editBodyMarkdown != originalEditBodyMarkdown ? editBodyMarkdown : nil

        do {
            let updated = try await apiClient.updateTableRecord(
                endpoint: endpoint,
                tableID: tableID,
                recordID: record.id,
                request: UpdateTableRecordRequest(data: patchedData, bodyMarkdown: patchedBody, expectedVersion: record.version)
            )
            replaceRecord(updated)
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

    func syncOriginalEditDraft(fieldKey: String, value: String) {
        originalEditFieldValues[fieldKey] = value
    }

    func replaceRecord(_ updated: TableRecord) {
        if let idx = records.firstIndex(where: { $0.id == updated.id }) { records[idx] = updated }
        if selectedRecord?.id == updated.id { selectedRecord = updated }
        if editingRecord?.id == updated.id { editingRecord = updated }
    }

    func presentError(_ err: any Error) -> HumanError {
        let presented = HumanError.present(anyError: err)
        if presented.recoveryAction == .signInAgain { onSessionExpired?() }
        return presented
    }

    @discardableResult
    public func navigateUp() -> Bool {
        if pane == .detail {
            pane = .list
            activeSchema = nil
            activeViewID = nil
            records = []
            totalRecords = 0
            searchQuery = ""
            sortFieldKey = nil
            selectedRecord = nil
            editingRecord = nil
            isEditSheetPresented = false
            recordPendingDeletion = nil
            deleteRecordError = nil
            actionFeedbackMessage = nil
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

    public func clearError() { error = nil }
    public func clearActionFeedback() { actionFeedbackMessage = nil }
}
