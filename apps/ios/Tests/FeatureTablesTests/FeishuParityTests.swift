import FDBCore
import FeatureTables
import Foundation
import Testing

private actor FeishuMockAPIClient: FDBAPIClientProtocol {
    var schema: TableWithSchema?
    var records: [TableRecord] = []
    var createdRequests: [CreateTableRecordRequest] = []
    var updatedRequests: [(recordID: String, request: UpdateTableRecordRequest)] = []
    var createdFields: [CreateTableFieldRequest] = []
    var triggeredButtons: [(tableID: String, recordID: String, fieldKey: String)] = []
    var aiFilled: [(tableID: String, recordID: String, fieldKey: String)] = []
    var aggregateRequests: [TableAggregateRequest] = []
    var buttonResponse = TriggerTableButtonResponse(ok: true, actionType: "open_url", resolvedURL: "https://example.com/item/1", message: "已打开")
    var aggregateResponse = TableAggregateResponse()

    func configure(schema: TableWithSchema, records: [TableRecord]) {
        self.schema = schema
        self.records = records
    }

    func setAggregateResponse(_ res: TableAggregateResponse) { aggregateResponse = res }

    func fetchHealth(baseURL: String) async throws -> ServerHealthResponse { ServerHealthResponse() }
    func fetchCapabilities(baseURL: String, ifNoneMatch: String?) async throws -> CachedResponse<ServerCapabilities> {
        CachedResponse(value: ServerCapabilities(), etag: nil, notModified: false)
    }
    func fetchShellBootstrap(endpoint: ServerEndpoint, ifNoneMatch: String?) async throws -> CachedResponse<ShellBootstrap> {
        CachedResponse(value: ShellBootstrap(), etag: nil, notModified: false)
    }
    func fetchBrand(endpoint: ServerEndpoint) async throws -> BrandConfig { BrandConfig() }
    func login(endpoint: ServerEndpoint, request: LoginRequest) async throws -> LoginResponse { LoginResponse() }
    func fetchAuthMe(endpoint: ServerEndpoint) async throws -> ShellAuthMe { ShellAuthMe(user: UserProfile(id: "u1", username: "a")) }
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

    func fetchTableSchema(endpoint: ServerEndpoint, tableID: String) async throws -> TableWithSchema {
        schema ?? TableWithSchema(table: TableSummary(id: tableID, name: tableID))
    }

    func createTableField(endpoint: ServerEndpoint, tableID: String, request: CreateTableFieldRequest) async throws -> TableField {
        createdFields.append(request)
        return TableField(
            id: "fld_new",
            tableID: tableID,
            fieldKey: request.key ?? "fld_new",
            name: request.name,
            type: request.fieldType,
            required: request.required ?? false,
            options: request.optionsJSON ?? [:],
            position: request.position ?? 0
        )
    }

    func queryTableRecords(endpoint: ServerEndpoint, tableID: String, request: TableQueryRequest) async throws -> TableQueryResult {
        TableQueryResult(records: records, total: Int64(records.count))
    }

    func createTableRecord(endpoint: ServerEndpoint, tableID: String, request: CreateTableRecordRequest) async throws -> TableRecord {
        createdRequests.append(request)
        return TableRecord(
            id: "rec_created",
            tableID: tableID,
            rowSeq: 99,
            parentRecordID: request.parentRecordID,
            data: request.data,
            bodyMarkdown: request.bodyMarkdown ?? "",
            version: 1
        )
    }

    func updateTableRecord(endpoint: ServerEndpoint, tableID: String, recordID: String, request: UpdateTableRecordRequest) async throws -> TableRecord {
        updatedRequests.append((recordID: recordID, request: request))
        let existing = records.first { $0.id == recordID }
        let nextParent: String? = (request.clearParent == true) ? nil : (request.parentRecordID ?? existing?.parentRecordID)
        var merged = existing?.data ?? [:]
        for (k, v) in request.data { merged[k] = v }
        return TableRecord(
            id: recordID,
            tableID: tableID,
            rowSeq: existing?.rowSeq,
            parentRecordID: nextParent,
            data: merged,
            bodyMarkdown: request.bodyMarkdown ?? existing?.bodyMarkdown ?? "",
            version: (request.expectedVersion ?? 0) + 1
        )
    }

    func triggerButton(
        endpoint: ServerEndpoint,
        tableID: String,
        recordID: String,
        fieldKey: String,
        request: TriggerTableButtonRequest
    ) async throws -> TriggerTableButtonResponse {
        triggeredButtons.append((tableID: tableID, recordID: recordID, fieldKey: fieldKey))
        return buttonResponse
    }

    func aiFillRecord(
        endpoint: ServerEndpoint,
        tableID: String,
        recordID: String,
        fieldKey: String
    ) async throws -> AiFillRecordResponse {
        aiFilled.append((tableID: tableID, recordID: recordID, fieldKey: fieldKey))
        var merged = records.first { $0.id == recordID }?.data ?? [:]
        merged[fieldKey] = .string("AI 生成摘要")
        let updated = TableRecord(id: recordID, tableID: tableID, data: merged, version: 2)
        return AiFillRecordResponse(record: updated, fieldKey: fieldKey, value: .string("AI 生成摘要"))
    }

    func aggregateTable(
        endpoint: ServerEndpoint,
        tableID: String,
        request: TableAggregateRequest
    ) async throws -> TableAggregateResponse {
        aggregateRequests.append(request)
        return aggregateResponse
    }
}

@Suite("Feishu Bitable 1:1 iOS Parity")
struct FeishuParityTests {
    private let endpoint = ServerEndpoint(serverID: "srv_feishu", baseURL: "https://feishu.example.com")

    @Test("All 31 StrongFieldTypes encode/decode cleanly and classify the 9 read-only types accurately")
    func all31StrongFieldTypesAndReadOnlyClassification() throws {
        #expect(StrongFieldType.allCases.count == 31)
        let expectedReadOnly: Set<StrongFieldType> = [
            .rollup, .formula, .lookup,
            .createdTime, .updatedTime, .createdBy, .updatedBy,
            .autoNumber, .button,
        ]
        for fieldType in StrongFieldType.allCases {
            let encoded = try JSONEncoder().encode(fieldType)
            let decoded = try JSONDecoder().decode(StrongFieldType.self, from: encoded)
            #expect(decoded == fieldType)
            #expect(fieldType.isReadOnly == expectedReadOnly.contains(fieldType))
            #expect(!fieldType.displayName.isEmpty)
            #expect(!fieldType.systemImage.isEmpty)
            #expect(!fieldType.storageFieldType.isEmpty)
        }
    }

    @Test("All 7 TableViewKinds and extended TableViewConfig properties decode/encode with full fidelity")
    func all7ViewsAndViewConfigWireParity() throws {
        #expect(TableViewKind.allCases.count == 7)
        let json = """
        [
          { "id": "v1", "name": "树形网格", "kind": "grid", "hierarchy_enabled": true, "locked": true, "owner_user_id": "u_me", "hidden_fields": ["internal_id"], "field_widths": { "title": 240 } },
          { "id": "v2", "name": "阶段看板", "kind": "kanban", "group_by_field": "stage" },
          { "id": "v3", "name": "排期日历", "kind": "calendar", "date_field": "start_date" },
          { "id": "v4", "name": "素材画册", "kind": "gallery", "cover_field": "files" },
          { "id": "v5", "name": "项目甘特", "kind": "gantt", "date_field": "start_date", "end_date_field": "end_date" },
          { "id": "v6", "name": "外部收集表单", "kind": "form", "form_config": { "title": "提交需求", "description": "请填写核心信息", "visible_field_keys": ["title", "budget"], "required_field_keys": ["title"], "submit_label": "立即提交", "success_message": "已收到需求" } },
          { "id": "v7", "name": "经营驾驶舱", "kind": "dashboard", "dashboard_config": { "widgets": [{ "id": "w_kpi", "kind": "kpi", "title": "总商机数", "metric_op": "count" }, { "id": "w_scatter", "kind": "scatter", "title": "金额与评分", "x_field": "budget", "y_field": "rating" }, { "id": "w_wc", "kind": "wordcloud", "title": "热词", "text_field": "title" }] } }
        ]
        """
        let decoded = try JSONDecoder().decode([TableViewSpec].self, from: Data(json.utf8))
        #expect(decoded.map(\.viewKind) == [.grid, .kanban, .calendar, .gallery, .gantt, .form, .dashboard])
        #expect(decoded[0].isHierarchyEnabled && decoded[0].isLocked && decoded[0].isPersonal)
        #expect(decoded[0].hiddenFields == ["internal_id"])
        #expect(decoded[0].fieldWidths?["title"] == 240)
        #expect(decoded[4].endDateField == "end_date")

        let formCfg = TableFormConfig.parse(from: decoded[5].formConfig)
        #expect(formCfg.title == "提交需求" && formCfg.visibleFieldKeys == ["title", "budget"] && formCfg.requiredFieldKeys == ["title"])
        #expect(formCfg.submitLabel == "立即提交" && formCfg.successMessage == "已收到需求")

        let widgets = TableDashboardWidgetSpec.parseList(from: decoded[6])
        #expect(widgets.count == 3)
        #expect(widgets[1].kind == "scatter" && widgets[1].xField == "budget" && widgets[1].yField == "rating")
        #expect(widgets[2].kind == "wordcloud" && widgets[2].textField == "title")

        // Round-trip re-encode preserves snake_case wire keys
        let reencoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(decoded[0])) as? [String: Any]
        #expect(reencoded?["hierarchy_enabled"] as? Bool == true)
        #expect(reencoded?["locked"] as? Bool == true)
        #expect(reencoded?["owner_user_id"] as? String == "u_me")
    }

    @Test("Decodes parent_record_id/row_seq and encodes create/update hierarchy payloads with clear_parent")
    func recordHierarchyWireParity() throws {
        let json = """
        {
          "id": "rec_child", "table_id": "t1", "space_id": "s1",
          "row_seq": 42, "parent_record_id": "rec_root",
          "data": { "title": "子任务", "budget": 12500.5, "progress": 80, "rating": 4, "loc": { "address": "上海市浦东新区", "lat": 31.23, "lng": 121.47 }, "files": [{ "name": "cover.png", "url": "https://cdn.example.com/cover.png", "mime_type": "image/png" }] },
          "created_by": "u_creator", "updated_by": "u_editor",
          "created_at": "2026-08-01T10:30:00Z", "updated_at": "2026-08-02T14:45:00Z", "version": 2
        }
        """
        let rec = try JSONDecoder().decode(TableRecord.self, from: Data(json.utf8))
        #expect(rec.rowSeq == 42 && rec.autoNumber == 42 && rec.parentRecordID == "rec_root")
        #expect(rec.createdBy == "u_creator" && rec.updatedBy == "u_editor")

        let fCurrency = TableField(id: "f1", fieldKey: "budget", name: "预算", type: "number", options: ["semantic_type": .string("currency"), "currency_code": .string("CNY"), "precision": .int(2)])
        let fProgress = TableField(id: "f2", fieldKey: "progress", name: "进度", type: "number", options: ["semantic_type": .string("progress")])
        let fRating = TableField(id: "f3", fieldKey: "rating", name: "评分", type: "number", options: ["semantic_type": .string("rating"), "max": .int(5)])
        let fLocation = TableField(id: "f4", fieldKey: "loc", name: "地址", type: "text", options: ["semantic_type": .string("location")])
        let fAttachment = TableField(id: "f5", fieldKey: "files", name: "附件", type: "text", options: ["semantic_type": .string("attachment")])
        let fAuto = TableField(id: "f6", fieldKey: "code", name: "编号", type: "text", options: ["semantic_type": .string("auto_number"), "prefix": .string("ORD-"), "digits": .int(4)])
        let fCreated = TableField(id: "f7", fieldKey: "ctime", name: "创建时间", type: "date", options: ["semantic_type": .string("created_time")])

        #expect(rec.formattedValue(for: fCurrency) == "¥12500.50")
        #expect(rec.formattedValue(for: fProgress) == "80%")
        #expect(rec.formattedValue(for: fRating) == "4/5")
        #expect(rec.formattedValue(for: fLocation) == "上海市浦东新区")
        #expect(rec.formattedValue(for: fAttachment) == "cover.png")
        #expect(rec.formattedValue(for: fAuto) == "ORD-0042")
        #expect(rec.formattedValue(for: fCreated) == "2026-08-01 10:30")
        #expect(rec.firstImageAttachmentURL(fields: [fAttachment], coverFieldKey: nil)?.absoluteString == "https://cdn.example.com/cover.png")

        let createReq = CreateTableRecordRequest(data: ["title": .string("子项")], parentRecordID: "rec_root")
        let createObj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(createReq)) as? [String: Any]
        #expect(createObj?["parent_record_id"] as? String == "rec_root")

        let unnestReq = UpdateTableRecordRequest(data: [:], expectedVersion: 2, clearParent: true)
        let unnestObj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(unnestReq)) as? [String: Any]
        #expect(unnestObj?["clear_parent"] as? Bool == true)
    }

    @MainActor
    @Test("Sanitize strips all 9 read-only field types before PATCH so backend never returns 400")
    func stripsAllReadOnlyFieldsOnPatch() {
        let fields: [TableField] = [
            TableField(id: "1", fieldKey: "title", name: "标题", type: "text"),
            TableField(id: "2", fieldKey: "ai_summary", name: "AI摘要", type: "text", options: ["semantic_type": .string("ai_field")]),
            TableField(id: "3", fieldKey: "r_rollup", name: "汇总", type: "text", options: ["semantic_type": .string("rollup")]),
            TableField(id: "4", fieldKey: "r_formula", name: "公式", type: "text", options: ["semantic_type": .string("formula")]),
            TableField(id: "5", fieldKey: "r_lookup", name: "引用", type: "text", options: ["semantic_type": .string("lookup")]),
            TableField(id: "6", fieldKey: "r_ctime", name: "创建时间", type: "date", options: ["semantic_type": .string("created_time")]),
            TableField(id: "7", fieldKey: "r_utime", name: "更新时间", type: "date", options: ["semantic_type": .string("updated_time")]),
            TableField(id: "8", fieldKey: "r_cby", name: "创建人", type: "text", options: ["semantic_type": .string("created_by")]),
            TableField(id: "9", fieldKey: "r_uby", name: "修改人", type: "text", options: ["semantic_type": .string("updated_by")]),
            TableField(id: "10", fieldKey: "r_auto", name: "自动编号", type: "text", options: ["semantic_type": .string("auto_number")]),
            TableField(id: "11", fieldKey: "r_btn", name: "按钮", type: "text", options: ["semantic_type": .string("button")]),
        ]
        var dirty: [String: AnyJSONValue] = ["unknown_ghost": .string("bad")]
        for f in fields { dirty[f.fieldKey] = .string("val") }

        let cleaned = TablesViewModel.sanitizeWritablePayload(dirty, fields: fields)
        #expect(Set(cleaned.keys) == ["title", "ai_summary"])
    }

    @Test("Hierarchy builder flattens parent-child trees, collapses subtrees, and resists cycles")
    func hierarchyTreeSortingAndCollapse() {
        let rootA = TableRecord(id: "a", rowSeq: 1, parentRecordID: nil, data: ["title": .string("A")])
        let childA1 = TableRecord(id: "a1", rowSeq: 2, parentRecordID: "a", data: ["title": .string("A1")])
        let grandA1a = TableRecord(id: "a1a", rowSeq: 3, parentRecordID: "a1", data: ["title": .string("A1a")])
        let rootB = TableRecord(id: "b", rowSeq: 4, parentRecordID: nil, data: ["title": .string("B")])
        // Deliberately pass children before parents
        let flattened = TablesHierarchyBuilder.flatten(records: [grandA1a, rootA, rootB, childA1])
        #expect(flattened.map(\.id) == ["a", "a1", "a1a", "b"])
        #expect(flattened.map(\.depth) == [0, 1, 2, 0])
        #expect(flattened[0].hasChildren && flattened[0].childCount == 1)

        let collapsed = TablesHierarchyBuilder.flatten(records: [rootA, childA1, grandA1a, rootB], collapsedIDs: ["a"])
        #expect(collapsed.map(\.id) == ["a", "b"])
        #expect(collapsed[0].isExpanded == false)

        // Cycle resilience
        let cyc1 = TableRecord(id: "c1", parentRecordID: "c2")
        let cyc2 = TableRecord(id: "c2", parentRecordID: "c1")
        let cycleResult = TablesHierarchyBuilder.flatten(records: [cyc1, cyc2])
        #expect(cycleResult.count == 2)
    }

    @MainActor
    @Test("ViewModel triggers button, runs AI fill, adds child & unnests, and hides hidden_fields")
    func viewModelActionsAndHierarchyWorkflow() async throws {
        let api = FeishuMockAPIClient()
        let gridView = TableViewSpec(
            id: "v_grid",
            name: "树形主表",
            kind: "grid",
            hierarchyEnabled: true,
            hiddenFields: ["secret_col"]
        )
        let table = TableSummary(id: "tbl_p", slug: "proj", name: "项目表", views: [gridView])
        let fields = [
            TableField(id: "f1", fieldKey: "title", name: "名称", type: "text", position: 0),
            TableField(id: "f2", fieldKey: "secret_col", name: "隐藏列", type: "text", position: 1),
            TableField(id: "f3", fieldKey: "run_btn", name: "发起审批", type: "text", options: ["semantic_type": .string("button"), "label": .string("执行")], position: 2),
            TableField(id: "f4", fieldKey: "summary", name: "AI 摘要", type: "text", options: ["semantic_type": .string("ai_field"), "prompt": .string("总结")], position: 3),
        ]
        let rootRec = TableRecord(id: "r1", tableID: "tbl_p", rowSeq: 1, data: ["title": .string("Q3 发布")], version: 1)
        let childRec = TableRecord(id: "r2", tableID: "tbl_p", rowSeq: 2, parentRecordID: "r1", data: ["title": .string("iOS 适配")], version: 1)
        await api.configure(schema: TableWithSchema(table: table, fields: fields, views: [gridView]), records: [rootRec, childRec])

        let vm = TablesViewModel(endpoint: endpoint, apiClient: api)
        await vm.openTable(id: "tbl_p")
        #expect(vm.visibleFields.map(\.fieldKey) == ["title", "run_btn", "summary"])
        #expect(vm.editableFields.map(\.fieldKey) == ["title", "secret_col", "summary"])

        // Trigger button
        await vm.triggerButton(record: rootRec, field: fields[2])
        #expect(vm.pendingOpenURL?.absoluteString == "https://example.com/item/1")
        #expect(await api.triggeredButtons.count == 1)

        // AI fill
        await vm.aiFill(record: rootRec, field: fields[3])
        #expect(vm.records.first { $0.id == "r1" }?.value(for: "summary")?.stringValue == "AI 生成摘要")

        // Create child record with parent_record_id
        vm.presentCreateSheet(parentRecordID: "r1")
        vm.draftFieldValues["title"] = "Android 归档核对"
        await vm.submitNewRecord()
        #expect(await api.createdRequests.first?.parentRecordID == "r1")

        // Un-nest child record with clear_parent: true
        await vm.unnestRecord(childRec)
        #expect(await api.updatedRequests.last?.request.clearParent == true)
        #expect(vm.records.first { $0.id == "r2" }?.parentRecordID == nil)

        // Create field with strong semantic_type
        let added = await vm.createField(name: "星级评分", strongType: .rating)
        #expect(added)
        let sentField = await api.createdFields.first
        #expect(sentField?.fieldType == "number")
        #expect(sentField?.optionsJSON?["semantic_type"]?.stringValue == "rating")
    }
}
