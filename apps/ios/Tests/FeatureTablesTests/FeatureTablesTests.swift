import FDBCore
import FeatureTables
import Foundation
import Testing

private actor MockTablesAPIClient: FDBAPIClientProtocol {
    var spaces: [SpaceSummary] = []
    var tables: [TableSummary] = []
    var schemaByTableID: [String: TableWithSchema] = [:]
    var queryResult = TableQueryResult()
    var pagedQueryResults: [Int: TableQueryResult] = [:]
    var lastListTablesSpaceArg: String?
    var lastQueryRequest: TableQueryRequest?
    var queryRequests: [TableQueryRequest] = []
    var openedSchemaTableIDs: [String] = []
    var createdRecords: [CreateTableRecordRequest] = []
    var updatedRecords: [(tableID: String, recordID: String, request: UpdateTableRecordRequest)] = []
    var deletedRecordIDs: [(tableID: String, recordID: String)] = []
    var createError: (any Error)?
    var updateError: (any Error)?
    var deleteError: (any Error)?

    func configure(
        spaces: [SpaceSummary] = [],
        tables: [TableSummary],
        schemas: [String: TableWithSchema],
        queryResult: TableQueryResult,
        pagedQueryResults: [Int: TableQueryResult] = [:]
    ) {
        self.spaces = spaces
        self.tables = tables
        self.schemaByTableID = schemas
        self.queryResult = queryResult
        self.pagedQueryResults = pagedQueryResults
    }

    func setCreateError(_ error: (any Error)?) { self.createError = error }
    func setUpdateError(_ error: (any Error)?) { self.updateError = error }
    func setDeleteError(_ error: (any Error)?) { self.deleteError = error }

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
        lastListTablesSpaceArg = spaceSlug
        return tables
    }

    func fetchTableSchema(endpoint: ServerEndpoint, tableID: String) async throws -> TableWithSchema {
        openedSchemaTableIDs.append(tableID)
        return schemaByTableID[tableID] ?? TableWithSchema(table: TableSummary(id: tableID, name: tableID))
    }

    func queryTableRecords(endpoint: ServerEndpoint, tableID: String, request: TableQueryRequest) async throws -> TableQueryResult {
        lastQueryRequest = request
        queryRequests.append(request)
        if let paged = pagedQueryResults[request.offset] {
            return paged
        }
        return queryResult
    }

    func createTableRecord(endpoint: ServerEndpoint, tableID: String, request: CreateTableRecordRequest) async throws -> TableRecord {
        if let createError { throw createError }
        createdRecords.append(request)
        return TableRecord(
            id: "rec_new",
            tableID: tableID,
            autoNumber: 9,
            data: request.data,
            bodyMarkdown: request.bodyMarkdown ?? "",
            version: 1
        )
    }

    func updateTableRecord(endpoint: ServerEndpoint, tableID: String, recordID: String, request: UpdateTableRecordRequest) async throws -> TableRecord {
        if let updateError { throw updateError }
        updatedRecords.append((tableID: tableID, recordID: recordID, request: request))
        return TableRecord(id: recordID, tableID: tableID, data: request.data, bodyMarkdown: request.bodyMarkdown ?? "", version: (request.expectedVersion ?? 0) + 1)
    }

    func deleteTableRecord(endpoint: ServerEndpoint, tableID: String, recordID: String) async throws -> Bool {
        if let deleteError { throw deleteError }
        deletedRecordIDs.append((tableID: tableID, recordID: recordID))
        return true
    }
}

@Suite("FeatureTables Wire Parity & ViewModel")
struct FeatureTablesTests {
    private let endpoint = ServerEndpoint(serverID: "srv_tbl", baseURL: "https://tables.example.com")

    // MARK: - Rust Wire Payload Fixtures

    @Test("Decodes Rust TableDetail with table.views, key, field_type, options_json ({label,color} & legacy choices), and W20 semantic_type")
    func rustTableDetailWireParity() throws {
        let json = """
        {
          "table": {
            "id": "11111111-1111-1111-1111-111111111111", "org_id": "22222222-2222-2222-2222-222222222222",
            "space_id": "33333333-3333-3333-3333-333333333333", "slug": "crm-deals", "name": "客户商机",
            "description": "华东区重点线索", "icon": "table", "record_count": 42, "field_count": 7,
            "views": [
              { "id": "v_grid", "name": "全部商机", "kind": "grid", "sort_field": "amount", "sort_dir": "desc" },
              { "id": "v_dash", "name": "概览看板", "kind": "dashboard" }
            ],
            "views_json": [{ "id": "v_grid", "name": "全部商机", "kind": "grid" }],
            "created_at": "2026-05-01T00:00:00Z", "updated_at": "2026-05-02T12:00:00Z"
          },
          "fields": [
            { "id": "aaaa0001", "table_id": "11111111-1111-1111-1111-111111111111", "key": "status", "name": "阶段", "field_type": "select", "required": true, "options_json": { "options": [{ "label": "跟进中", "color": "blue" }, { "label": "已赢单", "color": "green" }] }, "position": 1, "width_px": 150 },
            { "id": "aaaa0002", "table_id": "11111111-1111-1111-1111-111111111111", "key": "tags", "name": "标签", "field_type": "multi_select", "required": false, "options_json": { "choices": ["大客户", "续费"], "option_colors": { "大客户": "amber" } }, "position": 2, "width_px": 180 },
            { "id": "aaaa0003", "table_id": "11111111-1111-1111-1111-111111111111", "key": "schedule", "name": "排期", "field_type": "date", "required": false, "options_json": { "semantic_type": "date_range", "include_time": false }, "position": 3, "width_px": 200 },
            { "id": "aaaa0004", "table_id": "11111111-1111-1111-1111-111111111111", "key": "owner", "name": "负责人", "field_type": "text", "required": false, "options_json": { "semantic_type": "member", "multiple": true }, "position": 4, "width_px": 140 },
            { "id": "aaaa0005", "table_id": "11111111-1111-1111-1111-111111111111", "key": "account", "name": "关联企业", "field_type": "text", "required": false, "options_json": { "semantic_type": "relation", "target_table_id": "99999999-9999-9999-9999-999999999999" }, "position": 5, "width_px": 180 },
            { "id": "aaaa0006", "table_id": "11111111-1111-1111-1111-111111111111", "key": "total_tasks", "name": "关联任务数", "field_type": "text", "required": false, "options_json": { "semantic_type": "rollup", "relation_field": "account", "agg": "count" }, "position": 6, "width_px": 120 },
            { "id": "aaaa0007", "table_id": "11111111-1111-1111-1111-111111111111", "key": "weighted_amount", "name": "加权金额", "field_type": "text", "required": false, "options_json": { "semantic_type": "formula", "expression": "{amount} * 0.8" }, "position": 7, "width_px": 140 }
          ]
        }
        """

        let detail = try JSONDecoder().decode(TableWithSchema.self, from: Data(json.utf8))
        #expect(detail.table.id == "11111111-1111-1111-1111-111111111111")
        #expect(detail.table.recordCount == 42)
        #expect(detail.views.count == 2)
        #expect(detail.views.first?.id == "v_grid")
        #expect(detail.views.last?.kind == "dashboard")
        #expect(detail.fields.count == 7)

        let statusField = try #require(detail.fields.first { $0.key == "status" })
        #expect(statusField.fieldType == "select" && statusField.required && statusField.widthPx == 150)
        #expect(statusField.selectOptions == [TableSelectOption(label: "跟进中", color: "blue"), TableSelectOption(label: "已赢单", color: "green")])
        #expect(statusField.selectChoices == ["跟进中", "已赢单"])

        let tagsField = try #require(detail.fields.first { $0.key == "tags" })
        #expect(tagsField.selectOptions == [TableSelectOption(label: "大客户", color: "amber"), TableSelectOption(label: "续费", color: nil)])
        #expect(try #require(detail.fields.first { $0.key == "schedule" }).semanticType == "date_range")
        #expect(try #require(detail.fields.first { $0.key == "total_tasks" }).isComputedOrReadOnly == true)
        #expect(try #require(detail.fields.first { $0.key == "weighted_amount" }).isComputedOrReadOnly == true)
    }

    @Test("Decodes Rust QueryRecordsResponse (records/total), optional version, body_markdown, and formats W20 strong field values cleanly")
    func rustQueryRecordsAndW20Formatting() throws {
        let json = """
        {
          "records": [
            {
              "id": "rec_w20_1", "table_id": "tbl_1", "space_id": "sp_1", "version": 4,
              "data": {
                "schedule": { "start": "2026-06-01", "end": "2026-06-15", "reminder_at": "2026-06-01T09:00:00Z" },
                "owner": [{ "id": "u_alice", "name": "林知行" }, { "id": "u_bob", "display_name": "周明远" }],
                "account": { "id": "acc_1", "label": "星河科技" },
                "legacy_rel": "青云集团|fdb://sales/tables/t1/records/rec_99",
                "total_tasks": 8, "weighted_amount": 96000.5
              },
              "body_markdown": "## 跟进纪要\\n下周二安排技术方案评审。",
              "created_at": "2026-05-01T10:00:00Z", "updated_at": "2026-05-03T11:30:00Z"
            },
            {
              "id": "rec_older_server", "table_id": "tbl_1", "space_id": "sp_1",
              "data": { "schedule": { "start": "2026-07-01" } }, "body_markdown": "",
              "created_at": "2026-05-01T10:00:00Z", "updated_at": "2026-05-01T10:00:00Z"
            }
          ],
          "total": 15
        }
        """

        let result = try JSONDecoder().decode(TableQueryResult.self, from: Data(json.utf8))
        #expect(result.records.count == 2 && result.items.count == 2 && result.total == 15)
        let rec1 = try #require(result.records.first)
        let rec2 = try #require(result.records.last)
        #expect(rec1.version == 4 && rec1.dataVersion == 4 && rec1.bodyMarkdown.contains("技术方案评审"))
        #expect(rec2.version == nil)

        let fSched = TableField(id: "f1", fieldKey: "schedule", name: "排期", type: "date", options: ["semantic_type": .string("date_range")])
        let fOwner = TableField(id: "f2", fieldKey: "owner", name: "负责人", type: "text", options: ["semantic_type": .string("member")])
        let fAcc = TableField(id: "f3", fieldKey: "account", name: "企业", type: "text", options: ["semantic_type": .string("relation")])
        let fLegacyRel = TableField(id: "f4", fieldKey: "legacy_rel", name: "旧关联", type: "text", options: ["semantic_type": .string("relation")])
        let fRollup = TableField(id: "f5", fieldKey: "total_tasks", name: "任务数", type: "text", options: ["semantic_type": .string("rollup")])
        let fFormula = TableField(id: "f6", fieldKey: "weighted_amount", name: "加权金额", type: "text", options: ["semantic_type": .string("formula")])

        #expect(rec1.formattedValue(for: fSched) == "2026-06-01 ~ 2026-06-15")
        #expect(rec2.formattedValue(for: fSched) == "2026-07-01")
        #expect(rec1.formattedValue(for: fOwner) == "林知行、周明远")
        #expect(rec1.formattedValue(for: fAcc) == "星河科技")
        #expect(rec1.formattedValue(for: fLegacyRel) == "青云集团")
        #expect(rec1.formattedValue(for: fRollup) == "8")
        #expect(rec1.formattedValue(for: fFormula) == "96000.50")
    }

    @Test("Encodes UpdateTableRecordRequest with expected_version and body_markdown, omitting nil fields")
    func updateRequestWireEncoding() throws {
        let withVersion = UpdateTableRecordRequest(data: ["title": .string("新标题")], bodyMarkdown: "# 详情", expectedVersion: 5)
        let encodedWith = try JSONSerialization.jsonObject(with: JSONEncoder().encode(withVersion)) as? [String: Any]
        #expect(encodedWith?["expected_version"] as? Int == 5 && encodedWith?["body_markdown"] as? String == "# 详情")

        let withoutVersion = UpdateTableRecordRequest(data: ["title": .string("旧服务兼容")])
        let encodedWithout = try JSONSerialization.jsonObject(with: JSONEncoder().encode(withoutVersion)) as? [String: Any]
        #expect(encodedWithout?["expected_version"] == nil && encodedWithout?["body_markdown"] == nil)
    }

    // MARK: - ViewModel Workflows

    @MainActor
    @Test("Resolves space slug to UUID when listing tables, switches card/grid, sorts by field.key, and creates keyed records with body_markdown")
    func tablesCardGridSortAndCreate() async {
        let api = MockTablesAPIClient()
        let salesSpaceID = "33333333-3333-3333-3333-333333333333"
        let table = TableSummary(id: "tbl_deals", spaceID: salesSpaceID, slug: "deals", name: "客户商机", primaryFieldID: "f_title")
        let fields = [
            TableField(id: "uuid_f_title", fieldKey: "title", name: "名称", type: "text", position: 1),
            TableField(id: "uuid_f_amount", fieldKey: "amount", name: "金额", type: "number", position: 2),
            TableField(id: "uuid_f_tags", fieldKey: "tags", name: "标签", type: "multi_select", position: 3),
            TableField(id: "uuid_f_sched", fieldKey: "schedule", name: "排期", type: "date", options: ["semantic_type": .string("date_range")], position: 4),
            TableField(id: "uuid_f_formula", fieldKey: "margin", name: "毛利率", type: "text", options: ["semantic_type": .string("formula")], position: 5),
        ]
        let record = TableRecord(
            id: "rec_1",
            tableID: "tbl_deals",
            autoNumber: 1,
            data: ["title": .string("华东大客户"), "amount": .int(120000), "margin": .double(24.5)],
            version: 1
        )
        await api.configure(
            spaces: [SpaceSummary(id: salesSpaceID, slug: "sales", name: "销售空间")],
            tables: [table],
            schemas: ["tbl_deals": TableWithSchema(table: table, fields: fields)],
            queryResult: TableQueryResult(records: [record], total: 1)
        )

        let vm = TablesViewModel(endpoint: endpoint, apiClient: api)
        await vm.loadTables(spaceSlug: "sales")
        #expect(vm.tables.count == 1)
        #expect(await api.lastListTablesSpaceArg == salesSpaceID)
        #expect(vm.selectedSpaceID == salesSpaceID)

        await vm.openTable(table)
        #expect(vm.pane == .detail)
        #expect(vm.records.count == 1)
        #expect(vm.primaryDisplayTitle(for: record) == "华东大客户")
        #expect(vm.editableFields.count == 4) // formula column excluded from editable fields

        // Switch display mode card <-> compact grid
        vm.displayMode = .grid
        #expect(vm.displayMode == .grid)

        // Toggle sort ascending -> descending using field.key (NOT field.id UUID!)
        await vm.toggleSort(fieldKey: "amount")
        #expect(await api.lastQueryRequest?.sorts == [TableQuerySort(field: "amount", desc: false)])
        await vm.toggleSort(fieldKey: "amount")
        #expect(await api.lastQueryRequest?.sorts == [TableQuerySort(field: "amount", desc: true)])

        // Create typed record keyed by field.key + date_range + body_markdown
        vm.presentCreateSheet()
        vm.draftFieldValues["title"] = "华南渠道合作"
        vm.draftFieldValues["amount"] = "85000"
        vm.draftFieldValues["tags"] = "重点, Q4"
        vm.draftFieldValues["schedule"] = "2026-06-01"
        vm.draftDateRangeEnds["schedule"] = "2026-06-30"
        vm.draftBodyMarkdown = "初次沟通进展顺利"
        await vm.submitNewRecord()

        #expect(vm.isCreateSheetPresented == false)
        #expect(vm.records.count == 2)
        let sent = await api.createdRecords.first
        #expect(sent?.data["title"] == .string("华南渠道合作"))
        #expect(sent?.data["uuid_f_title"] == nil)
        #expect(sent?.data["amount"] == .int(85000))
        #expect(sent?.data["tags"] == .array([.string("重点"), .string("Q4")]))
        #expect(sent?.data["schedule"] == .object(["start": .string("2026-06-01"), "end": .string("2026-06-30")]))
        #expect(sent?.bodyMarkdown == "初次沟通进展顺利")
    }

    @MainActor
    @Test("Paginates records using offset/limit and total (hasMoreRecords = records.count < total)")
    func offsetLimitPagination() async {
        let api = MockTablesAPIClient()
        let table = TableSummary(id: "tbl_page", slug: "items", name: "分页表")
        let fields = [TableField(id: "f1", fieldKey: "name", name: "名称", type: "text", position: 1)]
        let page1 = TableQueryResult(records: [TableRecord(id: "r1", tableID: "tbl_page", data: ["name": .string("第1条")]), TableRecord(id: "r2", tableID: "tbl_page", data: ["name": .string("第2条")])], total: 3)
        let page2 = TableQueryResult(records: [TableRecord(id: "r3", tableID: "tbl_page", data: ["name": .string("第3条")])], total: 3)
        await api.configure(tables: [table], schemas: ["tbl_page": TableWithSchema(table: table, fields: fields)], queryResult: page1, pagedQueryResults: [0: page1, 2: page2])

        let vm = TablesViewModel(endpoint: endpoint, apiClient: api)
        vm.pageSize = 2
        await vm.openTable(table)
        #expect(vm.records.map(\.id) == ["r1", "r2"] && vm.totalRecords == 3 && vm.hasMoreRecords)

        await vm.loadMoreRecords()
        #expect(vm.records.map(\.id) == ["r1", "r2", "r3"] && !vm.hasMoreRecords)
        let reqs = await api.queryRequests
        #expect(reqs.count == 2 && reqs[0].offset == 0 && reqs[0].limit == 2 && reqs[1].offset == 2 && reqs[1].limit == 2)
    }

    @MainActor
    @Test("Updates records with expected_version and body_markdown, and deletes records after confirmation")
    func editAndDeleteRecordWorkflows() async {
        let api = MockTablesAPIClient()
        let table = TableSummary(id: "tbl_ops", slug: "ops", name: "运维工单")
        let fields = [TableField(id: "f1", fieldKey: "title", name: "标题", type: "text", position: 1), TableField(id: "f2", fieldKey: "priority", name: "优先级", type: "select", position: 2)]
        let rec1 = TableRecord(id: "rec_1", tableID: "tbl_ops", data: ["title": .string("磁盘告警"), "priority": .string("高")], bodyMarkdown: "初始排查记录", version: 3)
        let rec2 = TableRecord(id: "rec_2", tableID: "tbl_ops", data: ["title": .string("证书续期"), "priority": .string("中")], bodyMarkdown: "", version: nil)
        await api.configure(tables: [table], schemas: ["tbl_ops": TableWithSchema(table: table, fields: fields)], queryResult: TableQueryResult(records: [rec1, rec2], total: 2))

        let vm = TablesViewModel(endpoint: endpoint, apiClient: api)
        await vm.openTable(table)
        vm.selectedRecord = rec1
        vm.presentEditSheet(for: rec1)
        #expect(vm.isEditSheetPresented && vm.editFieldValues["title"] == "磁盘告警" && vm.editBodyMarkdown == "初始排查记录")

        vm.editFieldValues["title"] = "磁盘告警（已扩容）"
        vm.editBodyMarkdown = "已扩容至 500GB，观察正常"
        await vm.submitEditRecord()
        #expect(!vm.isEditSheetPresented && vm.records.first?.version == 4 && vm.selectedRecord?.bodyMarkdown == "已扩容至 500GB，观察正常")
        let patch = await api.updatedRecords.first
        #expect(patch?.recordID == "rec_1" && patch?.request.data == ["title": .string("磁盘告警（已扩容）")] && patch?.request.bodyMarkdown == "已扩容至 500GB，观察正常" && patch?.request.expectedVersion == 3)

        vm.requestDeleteRecord(rec2)
        #expect(vm.recordPendingDeletion?.id == "rec_2")
        vm.cancelDeleteRecord()
        #expect(vm.recordPendingDeletion == nil)

        vm.requestDeleteRecord(rec2)
        await vm.confirmDeleteRecord()
        #expect(vm.recordPendingDeletion == nil && vm.records.map(\.id) == ["rec_1"] && vm.totalRecords == 1)
        let deleted = await api.deletedRecordIDs
        #expect(deleted.count == 1 && deleted.first?.recordID == "rec_2")
    }

    @MainActor
    @Test("Deep-link handleNavigationTarget opens a new initialTableID even when tables are already loaded")
    func deepLinkNavigationWhenAlreadyLoaded() async {
        let api = MockTablesAPIClient()
        let tableA = TableSummary(id: "tbl_a", slug: "a", name: "表 A")
        let tableB = TableSummary(id: "tbl_b", slug: "b", name: "表 B")
        await api.configure(tables: [tableA, tableB], schemas: ["tbl_a": TableWithSchema(table: tableA), "tbl_b": TableWithSchema(table: tableB)], queryResult: TableQueryResult())

        let vm = TablesViewModel(endpoint: endpoint, apiClient: api)
        await vm.handleNavigationTarget(spaceSlug: nil, tableID: "tbl_a")
        #expect(vm.pane == .detail && vm.activeSchema?.table.id == "tbl_a")
        await vm.handleNavigationTarget(spaceSlug: nil, tableID: "tbl_b")
        let openedIDs = await api.openedSchemaTableIDs
        #expect(vm.pane == .detail && vm.activeSchema?.table.id == "tbl_b" && openedIDs == ["tbl_a", "tbl_b"])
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
