import FDBCore
import FeatureOntology
import Foundation
import Testing

private actor MockOntologyAPIClient: FDBAPIClientProtocol {
    var spaces: [SpaceSummary] = []
    var schemas: [OntologySchemaRecord] = []
    var queryResult = OntologyQueryObjectsResult()
    var objectsByID: [String: OntologyObjectInstance] = [:]
    var traverseResult = OntologyTraverseLinksResult()
    var actionResponse = OntologyActionExecuteResponse(executionID: "exec_1", status: "succeeded")
    var executions: [OntologyActionExecutionRecord] = []
    var capturedActionRequests: [(space: String, namespace: String, actionType: String, request: OntologyActionExecuteRequest)] = []

    func configure(
        spaces: [SpaceSummary],
        schemas: [OntologySchemaRecord],
        queryResult: OntologyQueryObjectsResult,
        objectsByID: [String: OntologyObjectInstance],
        traverseResult: OntologyTraverseLinksResult,
        actionResponse: OntologyActionExecuteResponse,
        executions: [OntologyActionExecutionRecord] = []
    ) {
        self.spaces = spaces
        self.schemas = schemas
        self.queryResult = queryResult
        self.objectsByID = objectsByID
        self.traverseResult = traverseResult
        self.actionResponse = actionResponse
        self.executions = executions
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

    func listOntologySchemas(endpoint: ServerEndpoint, spaceSlug: String) async throws -> [OntologySchemaRecord] {
        schemas
    }

    func queryOntologyObjects(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        objectType: String,
        request: OntologyQueryObjectsRequest
    ) async throws -> OntologyQueryObjectsResult {
        queryResult
    }

    func fetchOntologyObject(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        objectType: String,
        objectID: String
    ) async throws -> OntologyObjectInstance {
        objectsByID[objectID] ?? OntologyObjectInstance(namespace: namespace, objectType: objectType, id: objectID)
    }

    func traverseOntologyLinks(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        linkType: String,
        request: OntologyTraverseLinksRequest
    ) async throws -> OntologyTraverseLinksResult {
        traverseResult
    }

    func executeOntologyAction(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        actionType: String,
        request: OntologyActionExecuteRequest
    ) async throws -> OntologyActionExecuteResponse {
        capturedActionRequests.append((spaceSlug, namespace, actionType, request))
        return actionResponse
    }

    func listOntologyActionExecutions(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String?,
        limit: Int?
    ) async throws -> [OntologyActionExecutionRecord] {
        executions
    }
}

@Suite("FeatureOntology ViewModel")
struct FeatureOntologyTests {
    private let endpoint = ServerEndpoint(serverID: "srv_ont", baseURL: "https://ont.example.com")

    @MainActor
    @Test("Loads schemas, object detail with linked traversal, and executes dry-run + HITL pending approval action")
    func ontologyDetailLinksAndActionExecution() async {
        let api = MockOntologyAPIClient()
        let orderType = OntologyObjectTypeDef(
            id: "purchase_order",
            displayName: ["zh-CN": "采购订单"],
            properties: [
                OntologyPropertyDef(key: "amount", displayName: ["zh-CN": "金额"], type: "number"),
                OntologyPropertyDef(key: "status", displayName: ["zh-CN": "状态"], type: "string"),
            ]
        )
        let linkType = OntologyLinkTypeDef(
            id: "order_to_supplier",
            displayName: ["zh-CN": "对应供应商"],
            from: "purchase_order",
            to: "supplier"
        )
        let actionDef = OntologyActionTypeDef(
            id: "approve_order",
            displayName: ["zh-CN": "审批采购单"],
            riskLevel: "high",
            parameters: [
                OntologyActionParamDef(name: "order_id", displayName: ["zh-CN": "订单编号"], type: "string", objectType: "purchase_order", required: true),
                OntologyActionParamDef(name: "discount", displayName: ["zh-CN": "折扣比例"], type: "number", required: false),
            ],
            alwaysRequiresApproval: true
        )
        let schema = OntologySchemaRecord(
            id: "sch_1",
            spaceSlug: "supply",
            namespace: "procurement",
            effectiveSchema: OntologySchemaDefinition(
                namespace: "procurement",
                objectTypes: [orderType],
                linkTypes: [linkType],
                actionTypes: [actionDef]
            )
        )
        let order = OntologyObjectInstance(
            uri: "fdb://supply/ontology/purchase_order/procurement:po_101",
            namespace: "procurement",
            objectType: "purchase_order",
            id: "po_101",
            title: "PO-2026-101",
            properties: ["amount": .int(58000), "status": .string("pending")]
        )
        let supplier = OntologyObjectInstance(
            namespace: "procurement",
            objectType: "supplier",
            id: "sup_7",
            title: "华东精密制造"
        )

        await api.configure(
            spaces: [SpaceSummary(id: "sp_sup", slug: "supply", name: "供应链")],
            schemas: [schema],
            queryResult: OntologyQueryObjectsResult(namespace: "procurement", objectType: "purchase_order", items: [order], total: 1),
            objectsByID: ["po_101": order, "sup_7": supplier],
            traverseResult: OntologyTraverseLinksResult(
                namespace: "procurement",
                linkPath: ["order_to_supplier"],
                fromObjectType: "purchase_order",
                toObjectType: "supplier",
                items: [supplier]
            ),
            actionResponse: OntologyActionExecuteResponse(
                executionID: "exec_99",
                namespace: "procurement",
                actionType: "approve_order",
                status: "pending_approval",
                requiresApproval: true,
                approvalID: "apv_ont_99"
            ),
            executions: [
                OntologyActionExecutionRecord(id: "exec_99", namespace: "procurement", actionType: "approve_order", status: "pending_approval", approvalID: "apv_ont_99")
            ]
        )

        var openedLinks: [String] = []
        let vm = OntologyViewModel(
            endpoint: endpoint,
            apiClient: api,
            onOpenDeepLink: { uri in openedLinks.append(uri) }
        )

        await vm.load()
        #expect(vm.selectedSpaceSlug == "supply")
        #expect(vm.objects.count == 1)
        #expect(vm.propertyLabel(for: "amount", objectTypeID: "purchase_order") == "金额")

        // Open object detail & traverse linked supplier
        await vm.openObject(order)
        #expect(vm.pane == .objectDetail)
        #expect(vm.activeObject?.id == "po_101")
        #expect(vm.linkedGroups.count == 1)
        #expect(vm.linkedGroups.first?.objects.first?.title == "华东精密制造")

        // Present action sheet (auto-fills object_type parameter!)
        vm.presentActionSheet(actionDef)
        #expect(vm.actionParameterDrafts["order_id"] == "po_101")
        vm.actionParameterDrafts["discount"] = "0.05"

        // Execute live action -> HITL pending_approval -> deep-link handoff
        await vm.executeSelectedAction(dryRun: false)
        #expect(vm.actionResult?.isPendingApproval == true)
        #expect(vm.actionResult?.approvalID == "apv_ont_99")
        let captured = await api.capturedActionRequests.first
        #expect(captured?.actionType == "approve_order")
        #expect(captured?.request.parameters["order_id"] == .string("po_101"))
        #expect(captured?.request.parameters["discount"] == .double(0.05))

        vm.openApproval(id: vm.actionResult?.approvalID)
        #expect(openedLinks == ["fdb://approvals/apv_ont_99"])

        // Multi-hop linked object traversal pushes Object A onto history stack,
        // and navigateUp() returns from Object B -> Object A -> list!
        await vm.openObject(supplier)
        #expect(vm.activeObject?.id == "sup_7")
        #expect(vm.objectHistoryStack.map(\.id) == ["po_101"])

        #expect(vm.navigateUp() == true)
        #expect(vm.pane == .objectDetail)
        #expect(vm.activeObject?.id == "po_101")
        #expect(vm.objectHistoryStack.isEmpty)
        #expect(vm.linkedGroups.first?.objects.first?.id == "sup_7")

        #expect(vm.navigateUp() == true)
        #expect(vm.pane == .objects)
        #expect(vm.activeObject == nil)

        #expect(vm.navigateUp() == false)

        // L0 humanization helpers resolve friendly names instead of raw IDs
        #expect(vm.spaceDisplayName(for: "supply") == "供应链")
        #expect(vm.namespaceDisplayTitle(for: schema) == "采购模型")
        #expect(vm.objectTypeDisplayTitle(for: "purchase_order") == "采购订单")
        #expect(vm.actionDisplayTitle(for: "approve_order") == "审批采购单")
    }
}
