import FDBCore
import FeatureTables
import Foundation
import Testing

private actor MockTablesAPIClient: FDBAPIClientProtocol {
    var spaces: [SpaceSummary] = []
    var tables: [TableSummary] = []
    var schemaByTableID: [String: TableWithSchema] = [:]
    var queryResult = TableQueryResult()
    var lastQueryRequest: TableQueryRequest?
    var createdRecords: [CreateTableRecordRequest] = []
    var createError: (any Error)?

    func configure(
        spaces: [SpaceSummary] = [],
        tables: [TableSummary],
        schemas: [String: TableWithSchema],
        queryResult: TableQueryResult
    ) {
        self.spaces = spaces
        self.tables = tables
        self.schemaByTableID = schemas
        self.queryResult = queryResult
    }

    func setCreateError(_ error: (any Error)?) {
        self.createError = error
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
    func listSpaces(endpoint: ServerEndpoint) async throws -> [SpaceSummary] { spaces }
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

    func listTables(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [TableSummary] {
        tables
    }

    func fetchTableSchema(endpoint: ServerEndpoint, tableID: String) async throws -> TableWithSchema {
        schemaByTableID[tableID] ?? TableWithSchema(table: TableSummary(id: tableID, name: tableID))
    }

    func queryTableRecords(endpoint: ServerEndpoint, tableID: String, request: TableQueryRequest) async throws -> TableQueryResult {
        lastQueryRequest = request
        return queryResult
    }

    func createTableRecord(endpoint: ServerEndpoint, tableID: String, request: CreateTableRecordRequest) async throws -> TableRecord {
        if let createError { throw createError }
        createdRecords.append(request)
        return TableRecord(id: "rec_new", tableID: tableID, autoNumber: 9, data: request.data)
    }
}

@Suite("FeatureTables ViewModel")
struct FeatureTablesTests {
    private let endpoint = ServerEndpoint(serverID: "srv_tbl", baseURL: "https://tables.example.com")

    @MainActor
    @Test("Loads tables, switches card/grid views, sorts records, and submits typed new records")
    func tablesCardGridSortAndCreate() async {
        let api = MockTablesAPIClient()
        let table = TableSummary(id: "tbl_deals", slug: "deals", name: "客户商机", primaryFieldID: "f_title")
        let fields = [
            TableField(id: "f_title", fieldKey: "title", name: "名称", type: "text", position: 1),
            TableField(id: "f_amount", fieldKey: "amount", name: "金额", type: "currency", position: 2),
            TableField(id: "f_tags", fieldKey: "tags", name: "标签", type: "multi_select", position: 3),
            TableField(id: "f_formula", fieldKey: "margin", name: "毛利率", type: "formula", position: 4),
        ]
        let record = TableRecord(
            id: "rec_1",
            tableID: "tbl_deals",
            autoNumber: 1,
            data: ["title": .string("华东大客户"), "amount": .int(120000)],
            computed: ["margin": .double(24.5)]
        )
        await api.configure(
            spaces: [SpaceSummary(id: "sp1", slug: "sales", name: "销售空间")],
            tables: [table],
            schemas: ["tbl_deals": TableWithSchema(table: table, fields: fields)],
            queryResult: TableQueryResult(items: [record], total: 1, fields: fields)
        )

        let vm = TablesViewModel(endpoint: endpoint, apiClient: api)
        await vm.loadTables()
        #expect(vm.tables.count == 1)

        await vm.openTable(table)
        #expect(vm.pane == .detail)
        #expect(vm.records.count == 1)
        #expect(vm.primaryDisplayTitle(for: record) == "华东大客户")
        #expect(vm.editableFields.count == 3) // formula column excluded from editable fields

        // Switch display mode card <-> compact grid
        vm.displayMode = .grid
        #expect(vm.displayMode == .grid)

        // Toggle sort ascending -> descending
        await vm.toggleSort(fieldKey: "amount")
        #expect(await api.lastQueryRequest?.sorts == [TableQuerySort(field: "amount", desc: false)])
        await vm.toggleSort(fieldKey: "amount")
        #expect(await api.lastQueryRequest?.sorts == [TableQuerySort(field: "amount", desc: true)])

        // Create typed record
        vm.presentCreateSheet()
        vm.draftFieldValues["title"] = "华南渠道合作"
        vm.draftFieldValues["amount"] = "85000"
        vm.draftFieldValues["tags"] = "重点, Q4"
        await vm.submitNewRecord()

        #expect(vm.isCreateSheetPresented == false)
        #expect(vm.records.count == 2)
        let sent = await api.createdRecords.first
        #expect(sent?.data["title"] == .string("华南渠道合作"))
        #expect(sent?.data["amount"] == .int(85000))
        #expect(sent?.data["tags"] == .array([.string("重点"), .string("Q4")]))
    }

    @MainActor
    @Test("Surfaces Huma 422 field-level HumanError when record creation fails validation")
    func tablesCreateValidationError() async {
        let api = MockTablesAPIClient()
        let table = TableSummary(id: "tbl_1", slug: "items", name: "台账")
        await api.configure(
            tables: [table],
            schemas: ["tbl_1": TableWithSchema(table: table, fields: [TableField(id: "f1", fieldKey: "name", name: "名称", type: "text")])],
            queryResult: TableQueryResult()
        )
        await api.setCreateError(
            FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    detail: "validation failed",
                    errors: [FieldValidationError(location: "body.name", message: "required")]
                )
            )
        )

        let vm = TablesViewModel(endpoint: endpoint, apiClient: api)
        await vm.openTable(table)
        vm.presentCreateSheet()
        await vm.submitNewRecord()

        #expect(vm.isCreateSheetPresented == true)
        #expect(vm.createRecordError != nil)
        #expect(vm.createRecordError?.fieldErrors.isEmpty == false)
    }

    @MainActor
    @Test("Native field control helpers format/parse dates, toggle checkboxes, and toggle multi-select choices cleanly")
    func nativeFieldControlHelpers() throws {
        #expect(TablesViewModel.isTruthyCheckbox("true") == true)
        #expect(TablesViewModel.isTruthyCheckbox("false") == false)
        #expect(TablesViewModel.coerceDraftValue("true", fieldType: "checkbox") == .bool(true))

        let toggled1 = TablesViewModel.toggleMultiSelectChoice("重点", in: "")
        #expect(toggled1 == "重点")
        let toggled2 = TablesViewModel.toggleMultiSelectChoice("Q4", in: toggled1)
        #expect(TablesViewModel.multiSelectValues(from: toggled2) == ["重点", "Q4"])
        let toggled3 = TablesViewModel.toggleMultiSelectChoice("重点", in: toggled2)
        #expect(TablesViewModel.multiSelectValues(from: toggled3) == ["Q4"])

        let date = try #require(TablesViewModel.parseDraftDate("2026-12-26"))
        #expect(TablesViewModel.formatDraftDate(date, includeTime: false) == "2026-12-26")
    }
}
