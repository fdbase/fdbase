import FDBCore
import Foundation
import Testing
import ToneIR

private actor MockToneIRAPIClient: FDBAPIClientProtocol {
    var toneIRResponses: [String: Result<Data, any Error>] = [:]
    var requestedToneIRPaths: [String] = []

    var ontologyResponse: Result<OntologyActionExecuteResponse, any Error> = .success(
        OntologyActionExecuteResponse(executionID: "exec_1", status: "succeeded")
    )
    var ontologyCalls: [(spaceSlug: String, namespace: String, actionType: String, request: OntologyActionExecuteRequest)] = []

    var extensionRouteResponse: Result<Data, any Error> = .success(Data(#"{"status":"ok"}"#.utf8))
    var extensionRouteCalls: [(slug: String, path: String, method: String, queryItems: [URLQueryItem], body: Data?, idempotencyKey: String?)] = []

    var decidedApprovals: [(approvalID: String, decision: ApprovalDecision)] = []

    func setToneIRResponse(_ result: Result<Data, any Error>, for path: String) {
        toneIRResponses[path] = result
    }

    func setOntologyResponse(_ result: Result<OntologyActionExecuteResponse, any Error>) {
        ontologyResponse = result
    }

    func setExtensionRouteResponse(_ result: Result<Data, any Error>) {
        extensionRouteResponse = result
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
    func fetchAuthMe(endpoint: ServerEndpoint) async throws -> ShellAuthMe {
        ShellAuthMe(user: UserProfile(id: "u1", username: "alice"))
    }
    func listAuthSessions(endpoint: ServerEndpoint) async throws -> [SessionInfo] { [] }
    func revokeAuthSession(endpoint: ServerEndpoint, sessionID: String) async throws -> Bool { true }
    func logout(endpoint: ServerEndpoint) async throws -> Bool { true }
    func previewPairCode(baseURL: String, code: String) async throws -> PairCodePreview {
        PairCodePreview(orgName: "", origin: baseURL, username: "", displayName: "", expiresAt: "")
    }
    func redeemPairCode(baseURL: String, request: PairCodeRedeemRequest) async throws -> PairCodeRedeemResponse {
        PairCodeRedeemResponse(result: PairCodeRedeemResult(desktopToken: "", user: UserProfile(id: "u1", username: "alice")))
    }
    func listOIDCProviders(baseURL: String) async throws -> [OIDCProvider] { [] }
    func exchangeDesktopOIDCCode(baseURL: String, request: DesktopExchangeRequest) async throws -> LoginResponse { LoginResponse() }
    func listSpaces(endpoint: ServerEndpoint) async throws -> [SpaceSummary] { [] }
    func fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?) async throws -> [FileTreeNode] { [] }
    func fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String) async throws -> FileContent { FileContent() }
    func search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?) async throws -> [SearchHit] { [] }
    func listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ConversationSummary] { [] }
    func createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest) async throws -> ConversationSummary {
        ConversationSummary(id: "c1", title: "新对话")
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
    func decideApproval(
        endpoint: ServerEndpoint,
        approvalID: String,
        decision: ApprovalDecision,
        idempotencyKey: String
    ) async throws -> DecideApprovalResponse {
        decidedApprovals.append((approvalID, decision))
        return DecideApprovalResponse(id: approvalID, status: decision.decision == .approve ? .approved : .rejected)
    }
    func fetchDashboardOverview(endpoint: ServerEndpoint, days: Int?, spaceSlug: String?) async throws -> DashboardOverview { DashboardOverview() }
    func fetchUIManifest(endpoint: ServerEndpoint) async throws -> UIManifest { UIManifest() }

    func fetchToneIRDocument(
        endpoint: ServerEndpoint,
        toneIREndpointPath: String,
        expectedExtensionID: String?
    ) async throws -> Data {
        requestedToneIRPaths.append(toneIREndpointPath)
        if let result = toneIRResponses[toneIREndpointPath] {
            return try result.get()
        }
        throw FDBAppError.httpStatus(404, rawBody: "not found")
    }

    func executeOntologyAction(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        actionType: String,
        request: OntologyActionExecuteRequest
    ) async throws -> OntologyActionExecuteResponse {
        ontologyCalls.append((spaceSlug, namespace, actionType, request))
        return try ontologyResponse.get()
    }

    func invokeExtensionRoute(
        endpoint: ServerEndpoint,
        slug: String,
        path: String,
        method: String,
        queryItems: [URLQueryItem],
        bodyData: Data?,
        idempotencyKey: String?,
        extraHeaders: [String: String]
    ) async throws -> Data {
        extensionRouteCalls.append((slug, path, method, queryItems, bodyData, idempotencyKey))
        return try extensionRouteResponse.get()
    }
}

@Suite("Dynamic Plugins, SlotDegrader render_mode & Real ToneIRCallbacks")
struct DynamicPluginsAndActionsTests {
    private let endpoint = ServerEndpoint(serverID: "srv_dyn", baseURL: "https://workspace.example.com")

    @Test("SlotDegrader infers l2_iframe and preserves safeEntryURL when render_tier is missing but render_mode is iframe")
    func infersL2IframeFromRenderModeAndPreservesSafeEntryURL() throws {
        let json = """
        {
          "id": "pm-resource-drawer",
          "slot": "resource.drawer",
          "extension": "ext-pm",
          "title": "Project Drawer",
          "title_zh": "项目抽屉",
          "entry": "/apps/ext-pm/drawer.html",
          "props": {
            "render_mode": "iframe",
            "platforms": ["web", "desktop"],
            "mobile_fallback": "summary_card"
          }
        }
        """
        let slot = try JSONDecoder().decode(UIManifestSlot.self, from: Data(json.utf8))
        #expect(slot.renderTier == "l2_iframe")
        #expect(slot.effectiveRenderMode == "iframe")
        #expect(slot.effectiveEntryURL == "/apps/ext-pm/drawer.html")

        let decision = SlotDegrader.resolve(slot: slot)
        guard case let .renderSummaryCard(resolvedSlot, fallback, safeEntryURL) = decision else {
            Issue.record("Expected .renderSummaryCard with preserved entryURL, got \(decision)")
            return
        }
        #expect(resolvedSlot.id == "pm-resource-drawer")
        #expect(fallback.mode == .summaryCard)
        #expect(safeEntryURL == "/apps/ext-pm/drawer.html")
    }

    @Test("SlotDegrader resolves dynamic tone_ir_endpoint for both l1_block and l2_iframe summary_card slots")
    func resolvesDynamicToneIREndpointSlots() throws {
        // 1. l1_block without embedded meta.tone_ir, using tone_ir_endpoint (ext-pm milestones)
        let l1DynamicJSON = """
        {
          "id": "pm.milestones.timeline",
          "slot": "view.route",
          "extension": "ext-pm",
          "title": "Project Milestones",
          "title_zh": "项目里程碑",
          "render_tier": "l1_block",
          "meta": {
            "platforms": ["web", "desktop", "mobile"],
            "tone_ir_endpoint": "/api/v1/ext/routes/ext-pm/mobile/milestones"
          }
        }
        """
        let l1Slot = try JSONDecoder().decode(UIManifestSlot.self, from: Data(l1DynamicJSON.utf8))
        let l1Decision = SlotDegrader.resolve(slot: l1Slot)
        guard case let .renderDynamicToneIR(resolvedL1, l1Path, _, _) = l1Decision else {
            Issue.record("Expected l1_block with tone_ir_endpoint to resolve to .renderDynamicToneIR, got \(l1Decision)")
            return
        }
        #expect(resolvedL1.id == "pm.milestones.timeline")
        #expect(l1Path == "/api/v1/ext/plugins/ext-pm/http")

        // 2. l2_iframe (render_mode == "iframe", render_tier omitted) + summary_card + tone_ir_endpoint
        let l2DynamicJSON = """
        {
          "id": "workspace-calendar-nav",
          "slot": "nav.workspace",
          "extension": "workspace-calendar",
          "title": "Calendar",
          "title_zh": "日程",
          "entry_url": "/apps/workspace-calendar/index.html",
          "meta": {
            "render_mode": "iframe",
            "platforms": ["web", "desktop"],
            "mobile_fallback": "summary_card",
            "tone_ir_endpoint": "/api/v1/ext/routes/workspace-calendar/mobile/summary"
          }
        }
        """
        let l2Slot = try JSONDecoder().decode(UIManifestSlot.self, from: Data(l2DynamicJSON.utf8))
        #expect(l2Slot.renderTier == "l2_iframe")
        let l2Decision = SlotDegrader.resolve(slot: l2Slot)
        guard case let .renderDynamicToneIR(resolvedL2, l2Path, fallback, safeEntryURL) = l2Decision else {
            Issue.record("Expected l2_iframe + summary_card + tone_ir_endpoint to resolve to .renderDynamicToneIR, got \(l2Decision)")
            return
        }
        #expect(resolvedL2.extensionID == "workspace-calendar")
        #expect(l2Path == "/api/v1/ext/plugins/workspace-calendar/http")
        #expect(fallback?.mode == .summaryCard)
        #expect(safeEntryURL == "/apps/workspace-calendar/index.html")
    }

    @Test("validateToneIREndpoint and SlotDegrader fail-closed reject absolute URLs, //, traversal, control chars, and cross-plugin routes")
    func enforcesToneIREndpointSecurityBoundaries() {
        // Valid same-plugin paths
        let valid1 = SlotDegrader.validateToneIREndpoint(
            "/api/v1/ext/routes/workspace-calendar/mobile/summary",
            expectedExtensionID: "workspace-calendar"
        )
        #expect(valid1.isValid)
        #expect(valid1.validated?.slug == "workspace-calendar")
        #expect(valid1.validated?.subpath == "mobile/summary")

        // Valid fdbase.-prefixed extensionID normalization
        let valid2 = SlotDegrader.validateToneIREndpoint(
            "/api/v1/ext/routes/workspace-hub-chat/mobile/summary?limit=10",
            expectedExtensionID: "fdbase.workspace-hub-chat"
        )
        #expect(valid2.isValid)
        #expect(valid2.validated?.queryParams.first == ExtensionRouteQueryParam(name: "limit", value: "10"))

        // Malicious or non-compliant paths MUST fail
        let invalidCases: [(path: String, expectedExt: String)] = [
            ("", "ext-pm"),
            ("https://evil.example/api/v1/ext/routes/ext-pm/mobile/summary", "ext-pm"),
            ("http://127.0.0.1:8080/api/v1/ext/routes/ext-pm/mobile/summary", "ext-pm"),
            ("javascript:alert(1)", "ext-pm"),
            ("//evil.example/api/v1/ext/routes/ext-pm/mobile/summary", "ext-pm"),
            ("/api/v1/ext/routes/ext-pm/../other/summary", "ext-pm"),
            ("/api/v1/ext/routes/ext-pm/%2e%2e/other/summary", "ext-pm"),
            ("/api/v1/ext/routes/ext-pm/%252e%252e/other/summary", "ext-pm"),
            ("/api/v1/ext/routes/ext-pm/mobile\\summary", "ext-pm"),
            ("/api/v1/ext/routes/ext-pm/mobile%5csummary", "ext-pm"),
            ("/api/v1/ext/routes/ext-pm/mobile/summary%0d%0aX-Injected:1", "ext-pm"),
            ("/api/v1/ext/routes/ext-pm/mobile/summary#frag", "ext-pm"),
            ("/api/v1/ext/routes/ext-pm", "ext-pm"),
            ("/api/v1/auth/me", "ext-pm"),
            ("/apps/ext-pm/index.html", "ext-pm"),
            // Cross-plugin impersonation MUST be blocked
            ("/api/v1/ext/routes/workspace-projects/mobile/summary", "workspace-calendar"),
            ("/api/v1/ext/routes/ext-pm/mobile/summary", ""),
        ]

        for testCase in invalidCases {
            let res = SlotDegrader.validateToneIREndpoint(
                testCase.path,
                expectedExtensionID: testCase.expectedExt
            )
            #expect(!res.isValid, "Expected tone_ir_endpoint '\(testCase.path)' for '\(testCase.expectedExt)' to be rejected")

            let slot = UIManifestSlot(
                id: "bad-slot",
                slot: "nav.workspace",
                extensionID: testCase.expectedExt,
                title: "Bad",
                renderTier: "l2_iframe",
                entryURL: "/apps/ext-pm/index.html",
                meta: UIManifestSlotMeta(
                    platforms: ["web"],
                    mobileFallback: MobileFallbackPolicy(mode: .summaryCard),
                    toneIREndpoint: testCase.path
                )
            )
            if !testCase.path.isEmpty {
                let decision = SlotDegrader.resolve(slot: slot)
                if case .rejected = decision {
                    // Expected
                } else {
                    Issue.record("Expected SlotDegrader.resolve to reject '\(testCase.path)', got \(decision)")
                }
            }
        }
    }

    @MainActor
    @Test("DynamicToneIRSlotController fetches live tone.blocks/v1, validates security, degrades on network failure, and recovers on retry")
    func dynamicSlotFetchValidateDegradeAndRetry() async throws {
        let api = MockToneIRAPIClient()
        let path = "/api/v1/ext/plugins/workspace-calendar/http"
        let slot = UIManifestSlot(
            id: "workspace-calendar-nav",
            slot: "nav.workspace",
            extensionID: "workspace-calendar",
            title: "Calendar",
            titleZh: "日程",
            renderTier: "l2_iframe",
            entryURL: "/apps/workspace-calendar/index.html",
            meta: UIManifestSlotMeta(
                platforms: ["web", "desktop"],
                mobileFallback: MobileFallbackPolicy(mode: .summaryCard, hintZh: "离线时展示日程摘要"),
                toneIREndpoint: path
            )
        )

        let controller = DynamicToneIRSlotController(
            slot: slot,
            endpointPath: path,
            endpoint: endpoint,
            apiClient: api
        )

        // 1. Offline/network error degrades gracefully to summary state with calm HumanError
        await api.setToneIRResponse(.failure(FDBAppError.networkUnavailable(detail: "offline")), for: path)
        await controller.load()
        guard case let .degraded(offlineErr) = controller.state else {
            Issue.record("Expected .degraded on network failure, got \(controller.state)")
            return
        }
        #expect(offlineErr.isRetryable == true)
        #expect(!offlineErr.title.isEmpty)

        // 2. Malicious XSS Tone IR response is blocked by DefaultToneIRValidator and stays degraded
        let xssJSON = """
        {
          "schema_version": "tone.blocks/v1",
          "blocks": [
            { "id": "b1", "type": "MetricStrip", "title": "<script>alert(1)</script>" }
          ]
        }
        """
        await api.setToneIRResponse(.success(Data(xssJSON.utf8)), for: path)
        await controller.load()
        if case .degraded = controller.state {
            // Expected fail-closed rejection
        } else {
            Issue.record("Expected XSS Tone IR payload to be rejected into .degraded, got \(controller.state)")
        }

        // 3. Retry after recovery loads and renders validated native tone.blocks/v1 document
        let validJSON = """
        {
          "schema_version": "tone.blocks/v1",
          "title": "今日日程",
          "blocks": [
            {
              "id": "cal_metrics",
              "type": "MetricStrip",
              "items": [
                { "label": "今日会议", "value": "3 场" },
                { "label": "待确认", "value": "1 项" }
              ]
            }
          ]
        }
        """
        await api.setToneIRResponse(.success(Data(validJSON.utf8)), for: path)
        await controller.load()
        guard case let .loaded(document, isRefreshing) = controller.state else {
            Issue.record("Expected .loaded after retry, got \(controller.state)")
            return
        }
        #expect(isRefreshing == false)
        #expect(document.title == "今日日程")
        #expect(document.blocks.count == 1)
        #expect(document.blocks.first?.blockType == .metricStrip)
    }

    @MainActor
    @Test("ToneIRActionDispatcher and ToneIRActionSession execute real Ontology action://, controlled plugin routes, HITL approvals, and forms")
    func executesRealToneIRCallbacks() async {
        let api = MockToneIRAPIClient()
        let session = ToneIRActionSession(endpoint: endpoint, apiClient: api)
        var createdApprovalID: String?

        // 1. action:// hitting HITL approval gate
        await api.setOntologyResponse(
            .success(
                OntologyActionExecuteResponse(
                    executionID: "exec_hitl",
                    actionURI: "action://pm/reschedule_work_item_cycle",
                    namespace: "pm",
                    actionType: "reschedule_work_item_cycle",
                    status: "pending_approval",
                    requiresApproval: true,
                    approvalID: "apv_hitl_77"
                )
            )
        )
        let hitlOutcome = await session.runAction(
            actionURI: "action://pm/reschedule_work_item_cycle",
            params: ["cycle_id": "sprint-12"],
            defaultSpaceSlug: "engineering",
            onPendingApprovalCreated: { createdApprovalID = $0 }
        )
        if case let .pendingApproval(approvalID, message) = hitlOutcome {
            #expect(approvalID == "apv_hitl_77")
            #expect(message.contains("审批"))
        } else {
            Issue.record("Expected .pendingApproval outcome, got \(String(describing: hitlOutcome))")
        }
        #expect(createdApprovalID == "apv_hitl_77")
        let ontologyCalls = await api.ontologyCalls
        #expect(ontologyCalls.count == 1)
        #expect(ontologyCalls[0].spaceSlug == "engineering")
        #expect(ontologyCalls[0].namespace == "pm")
        #expect(ontologyCalls[0].actionType == "reschedule_work_item_cycle")
        #expect(ontologyCalls[0].request.parameters["cycle_id"] == .string("sprint-12"))

        // 2. Non-mobile write route /api/v1/ext/routes/<slug>/boards/sync keeps POST + JSON body + Idempotency-Key
        await api.setExtensionRouteResponse(.success(Data(#"{"status":"ok","message":"已同步最新项目状态"}"#.utf8)))
        let routeOutcome = await session.submitForm(
            blockID: "form_sync",
            actionURI: "/api/v1/ext/routes/ext-pm/boards/sync",
            values: ["fld_project": "apollo"],
            expectedExtensionID: "ext-pm"
        )
        #expect(routeOutcome == .succeeded(message: "已同步最新项目状态"))
        let routeCalls = await api.extensionRouteCalls
        #expect(routeCalls.count == 1)
        #expect(routeCalls[0].slug == "ext-pm")
        #expect(routeCalls[0].path == "boards/sync")
        #expect(routeCalls[0].method == "POST")
        #expect(routeCalls[0].body != nil)
        #expect(routeCalls[0].idempotencyKey != nil)

        // 3. Cross-plugin action route MUST be blocked without issuing HTTP call
        let crossPluginOutcome = await session.runAction(
            actionURI: "/api/v1/ext/routes/other-plugin/mobile/steal",
            expectedExtensionID: "ext-pm"
        )
        if case .failed = crossPluginOutcome {
            // Expected
        } else {
            Issue.record("Expected cross-plugin action route to fail, got \(String(describing: crossPluginOutcome))")
        }
        #expect(await api.extensionRouteCalls.count == 1)

        // 4. Direct ApprovalActionCard decision without custom URI invokes decideApproval
        let approveOutcome = await session.decideApproval(
            blockID: "apv_direct_9",
            actionURI: nil,
            approved: true,
            note: "确认无误"
        )
        if case .succeeded = approveOutcome {
            // Expected
        } else {
            Issue.record("Expected direct approval decision to succeed, got \(String(describing: approveOutcome))")
        }
        let approvals = await api.decidedApprovals
        #expect(approvals.count == 1)
        #expect(approvals[0].approvalID == "apv_direct_9")
        #expect(approvals[0].decision.decision == .approve)
        #expect(approvals[0].decision.note == "确认无误")

        // 5. ExportDocButton actionURI is forwarded through makeCallbacks().onExportWithAction instead of ignored
        await api.setExtensionRouteResponse(.success(Data(#"{"status":"ok","message":"已生成正式发票 PDF"}"#.utf8)))
        let exportOutcome = await session.exportDocument(
            blockID: "btn_export_pi",
            actionURI: "/api/v1/ext/routes/ext-pm/exports/pi",
            format: "pdf",
            paperSize: "A4",
            expectedExtensionID: "ext-pm"
        )
        #expect(exportOutcome == .succeeded(message: "已生成正式发票 PDF"))
        let exportCalls = await api.extensionRouteCalls
        #expect(exportCalls.count == 2)
        #expect(exportCalls.last?.slug == "ext-pm")
        #expect(exportCalls.last?.path == "exports/pi")
        #expect(exportCalls.last?.method == "POST")

        let wiredCallbacks = session.makeCallbacks(
            defaultSpaceSlug: { "engineering" },
            expectedExtensionID: "ext-pm"
        )
        #expect(wiredCallbacks.hasExportHandler == true)
        wiredCallbacks.onExportWithAction(
            "btn_export_cb",
            "/api/v1/ext/routes/ext-pm/exports/summary",
            "pdf",
            "A4"
        )
        for _ in 0..<20 {
            if await api.extensionRouteCalls.count >= 3 {
                break
            }
            try? await Task.sleep(for: .milliseconds(20))
        }
        let allRouteCalls = await api.extensionRouteCalls
        #expect(allRouteCalls.count == 3)
        #expect(allRouteCalls.last?.path == "exports/summary")
    }

    @MainActor
    @Test("Read-only /mobile/* routes and explicit method=GET use GET + Query and update DynamicToneIRSlotController in-place without stale overwrite")
    func mobileReadOnlyRoutesUseGETAndUpdateDynamicSlotInPlace() async {
        let api = MockToneIRAPIClient()
        let summaryPath = "/api/v1/ext/routes/ext-pm/mobile/summary"
        let summaryJSON = """
        {
          "schema_version": "tone.blocks/v1",
          "title": "项目概览",
          "blocks": [
            { "id": "m_sum", "type": "MetricStrip", "items": [{ "label": "活跃项目", "value": "4" }] }
          ]
        }
        """
        await api.setToneIRResponse(.success(Data(summaryJSON.utf8)), for: summaryPath)

        let slot = UIManifestSlot(
            id: "pm-workspace",
            slot: "nav.workspace",
            extensionID: "ext-pm",
            title: "PM",
            titleZh: "项目管理",
            renderTier: "l2_iframe",
            entryURL: "/apps/ext-pm/index.html",
            meta: UIManifestSlotMeta(
                platforms: ["web", "desktop"],
                mobileFallback: MobileFallbackPolicy(mode: .summaryCard),
                toneIREndpoint: summaryPath
            )
        )
        let controller = DynamicToneIRSlotController(
            slot: slot,
            endpointPath: summaryPath,
            endpoint: endpoint,
            apiClient: api
        )

        // Initial load fetches canonical Wire v2 plugin endpoint
        let canonicalPath = "/api/v1/ext/plugins/ext-pm/http"
        await api.setToneIRResponse(.success(Data(summaryJSON.utf8)), for: canonicalPath)
        await controller.load()
        #expect(controller.state.loadedDocument?.title == "项目概览")
        #expect(await api.requestedToneIRPaths == [canonicalPath])

        // 1. Triggering /mobile/milestones button MUST send GET with merged query items (no body, no Idempotency-Key)
        //    and replace the loaded document in-place without re-fetching /mobile/summary.
        let milestonesJSON = """
        {
          "schema_version": "tone.blocks/v1",
          "title": "里程碑时间轴",
          "root": {
            "id": "ext_pm_mobile_milestones",
            "type": "AppPage",
            "title": "里程碑时间轴",
            "children": [
              { "id": "ms_kpi", "type": "MetricStrip", "items": [{ "label": "里程碑总数", "value": "3" }] }
            ]
          }
        }
        """
        await api.setExtensionRouteResponse(.success(Data(milestonesJSON.utf8)))

        let milestonesOutcome = await controller.triggerAction(
            actionURI: "/api/v1/ext/routes/ext-pm/mobile/milestones?board_id=b-1",
            params: ["space_slug": "engineering", "empty": "   ", "method": "POST"]
        )
        if case let .loadedDocument(doc, _) = milestonesOutcome {
            #expect(doc.title == "里程碑时间轴")
        } else {
            Issue.record("Expected .loadedDocument for GET /mobile/milestones, got \(String(describing: milestonesOutcome))")
        }

        // Loaded document is updated in-place and initial endpoint was NOT re-fetched
        #expect(controller.state.loadedDocument?.title == "里程碑时间轴")
        #expect(await api.requestedToneIRPaths == [canonicalPath])

        let calls = await api.extensionRouteCalls
        #expect(calls.count == 1)
        #expect(calls[0].slug == "ext-pm")
        #expect(calls[0].path == "mobile/milestones")
        #expect(calls[0].method == "GET")
        #expect(calls[0].body == nil)
        #expect(calls[0].idempotencyKey == nil)
        #expect(calls[0].queryItems == [
            URLQueryItem(name: "board_id", value: "b-1"),
            URLQueryItem(name: "space_slug", value: "engineering"),
        ])

        // 2. GET returning XSS-tainted tone.blocks/v1 MUST fail-closed and preserve existing valid document
        let badDocJSON = """
        {
          "schema_version": "tone.blocks/v1",
          "title": "<script>evil()</script>",
          "blocks": [{ "id": "bad", "type": "MetricStrip" }]
        }
        """
        await api.setExtensionRouteResponse(.success(Data(badDocJSON.utf8)))
        let xssOutcome = await controller.triggerAction(
            actionURI: "/api/v1/ext/routes/ext-pm/mobile/summary"
        )
        if case .failed = xssOutcome {
            // Expected fail-closed rejection
        } else {
            Issue.record("Expected XSS GET response to fail-closed, got \(String(describing: xssOutcome))")
        }
        #expect(controller.state.loadedDocument?.title == "里程碑时间轴")

        // 3. Explicit params["method"] == "GET" on non-mobile route also uses GET without body
        await api.setExtensionRouteResponse(.success(Data(#"{"status":"ok","message":"已刷新"}"#.utf8)))
        let explicitGetOutcome = await controller.triggerAction(
            actionURI: "/api/v1/ext/routes/ext-pm/boards/overview",
            params: ["method": "GET", "filter": "active"]
        )
        #expect(explicitGetOutcome == .succeeded(message: "已刷新"))
        let allCalls = await api.extensionRouteCalls
        #expect(allCalls.last?.method == "GET")
        #expect(allCalls.last?.body == nil)
        #expect(allCalls.last?.queryItems == [URLQueryItem(name: "filter", value: "active")])
    }

    @Test("trusted_esm render_tier and tone_ir_compact mobile_fallback decode and route to native Tone IR instead of hiding")
    func trustedEsmAndToneIRCompactResolutionParity() throws {
        // 1. MobileFallbackMode decodes both shorthand and structured tone_ir_compact
        let shorthand = try JSONDecoder().decode(MobileFallbackPolicy.self, from: Data(#""tone_ir_compact""#.utf8))
        #expect(shorthand.mode == .toneIRCompact)
        let structured = try JSONDecoder().decode(
            MobileFallbackPolicy.self,
            from: Data(#"{"mode":"tone_ir_compact","title_zh":"高级表格摘要","hint_zh":"移动端展示精简指标视图"}"#.utf8)
        )
        #expect(structured.mode == .toneIRCompact)
        #expect(structured.titleZh == "高级表格摘要")

        // 2. UIManifest decodes top-level trusted_esm descriptors with tone_ir_compact fallback
        let manifestJSON = """
        {
          "version": 12,
          "trusted_esm": [
            {
              "plugin_id": "plugin-tables-pro",
              "version": "0.15.0",
              "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
              "entry": "index.mjs",
              "entry_url": "/api/v1/ext/trusted-esm/plugin-tables-pro/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/index.mjs",
              "slots": ["table.view", "table.recordSidebar"],
              "sdk_version": "1.0.0",
              "mobile_fallback": "tone_ir_compact",
              "official_signed": true,
              "render_mode": "trusted_esm"
            }
          ]
        }
        """
        let manifest = try JSONDecoder().decode(UIManifest.self, from: Data(manifestJSON.utf8))
        #expect(manifest.trustedESM.count == 1)
        #expect(manifest.trustedESM[0].pluginID == "plugin-tables-pro")
        #expect(manifest.trustedESM[0].mobileFallback?.mode == .toneIRCompact)
        #expect(manifest.trustedESM[0].officialSigned == true)

        // 3. trusted_esm slot (in-table slot `table.view`) with `tone_ir_compact` and NO explicit tone_ir_endpoint
        //    derives `/api/v1/ext/routes/<slug>/mobile/summary` and routes to `.renderDynamicToneIR` (never `.hideSlot`)
        let trustedSlotJSON = """
        {
          "id": "tables-pro.gantt",
          "slot": "table.view",
          "extension": "fdbase.plugin-tables-pro",
          "title": "Gantt View",
          "title_zh": "甘特图视图",
          "entry_url": "/api/v1/ext/trusted-esm/plugin-tables-pro/abc/index.mjs",
          "meta": {
            "render_mode": "trusted_esm",
            "platforms": ["web", "desktop"],
            "mobile_fallback": "tone_ir_compact"
          }
        }
        """
        let trustedSlot = try JSONDecoder().decode(UIManifestSlot.self, from: Data(trustedSlotJSON.utf8))
        #expect(trustedSlot.renderTier == "trusted_esm")
        let trustedDecision = SlotDegrader.resolve(slot: trustedSlot)
        guard case let .renderDynamicToneIR(resolvedTrusted, compactEndpoint, fallback, safeEntryURL) = trustedDecision else {
            Issue.record("Expected trusted_esm + tone_ir_compact to resolve to .renderDynamicToneIR, got \(trustedDecision)")
            return
        }
        #expect(resolvedTrusted.id == "tables-pro.gantt")
        #expect(compactEndpoint == "/api/v1/ext/plugins/plugin-tables-pro/http?path=/mobile/summary")
        #expect(fallback?.mode == .toneIRCompact)
        #expect(safeEntryURL == "/api/v1/ext/trusted-esm/plugin-tables-pro/abc/index.mjs")

        // 4. Explicit tone_ir_endpoint on trusted_esm + tone_ir_compact takes precedence over default /mobile/summary
        let customCompactSlot = UIManifestSlot(
            id: "tables-pro.sidebar",
            slot: "table.recordSidebar",
            extensionID: "plugin-tables-pro",
            title: "Record Insights",
            renderTier: "trusted_esm",
            entryURL: "/api/v1/ext/trusted-esm/plugin-tables-pro/abc/index.mjs",
            meta: UIManifestSlotMeta(
                platforms: ["web", "desktop"],
                mobileFallback: MobileFallbackPolicy(mode: .toneIRCompact, titleZh: "记录摘要"),
                toneIREndpoint: "/api/v1/ext/routes/plugin-tables-pro/mobile/compact-sidebar"
            )
        )
        let customDecision = SlotDegrader.resolve(slot: customCompactSlot)
        guard case let .renderDynamicToneIR(_, customPath, customFallback, _) = customDecision else {
            Issue.record("Expected explicit compact tone_ir_endpoint to resolve to .renderDynamicToneIR, got \(customDecision)")
            return
        }
        #expect(customPath == "/api/v1/ext/plugins/plugin-tables-pro/http")
        #expect(customFallback?.mode == .toneIRCompact)

        // 5. l2_iframe slot with tone_ir_compact also routes to /mobile/summary instead of hiding
        let l2CompactSlot = UIManifestSlot(
            id: "cockpit.nav",
            slot: "nav.workspace",
            extensionID: "ext-ceo-cockpit",
            title: "CEO Cockpit",
            renderTier: "l2_iframe",
            entryURL: "/apps/ext-ceo-cockpit/index.html",
            meta: UIManifestSlotMeta(
                platforms: ["web", "desktop"],
                mobileFallback: MobileFallbackPolicy(mode: .toneIRCompact)
            )
        )
        let l2Decision = SlotDegrader.resolve(slot: l2CompactSlot)
        guard case let .renderDynamicToneIR(_, l2Path, l2Fallback, l2Entry) = l2Decision else {
            Issue.record("Expected l2_iframe + tone_ir_compact to resolve to .renderDynamicToneIR, got \(l2Decision)")
            return
        }
        #expect(l2Path == "/api/v1/ext/plugins/ext-ceo-cockpit/http?path=/mobile/summary")
        #expect(l2Fallback?.mode == .toneIRCompact)
        #expect(l2Entry == "/apps/ext-ceo-cockpit/index.html")

        // 6. Fail-closed: unsafe entry_url or cross-plugin tone_ir_endpoint on trusted_esm MUST be rejected
        let badTrustedSlot = UIManifestSlot(
            id: "bad-esm",
            slot: "table.view",
            extensionID: "plugin-tables-pro",
            title: "Bad ESM",
            renderTier: "trusted_esm",
            entryURL: "javascript:alert(1)",
            meta: UIManifestSlotMeta(mobileFallback: MobileFallbackPolicy(mode: .toneIRCompact))
        )
        if case .rejected = SlotDegrader.resolve(slot: badTrustedSlot) {
            // Expected
        } else {
            Issue.record("Expected unsafe entry_url on trusted_esm to be rejected")
        }

        // 7. Non-trusted_esm slot (l2_iframe) MUST NOT be allowed to mount table.view
        let unauthorizedTableSlot = UIManifestSlot(
            id: "untrusted-table",
            slot: "table.view",
            extensionID: "third-party-app",
            title: "Untrusted",
            renderTier: "l2_iframe",
            meta: UIManifestSlotMeta(mobileFallback: MobileFallbackPolicy(mode: .summaryCard))
        )
        if case .rejected = SlotDegrader.resolve(slot: unauthorizedTableSlot) {
            // Expected
        } else {
            Issue.record("Expected l2_iframe on table.view to be rejected")
        }
    }

    @MainActor
    @Test("trusted_esm tone_ir_compact fetches /mobile/summary live and degrades cleanly to summary card when offline")
    func trustedEsmToneIRCompactFetchAndOfflineFallback() async throws {
        let api = MockToneIRAPIClient()
        let slot = UIManifestSlot(
            id: "tables-pro.gantt",
            slot: "table.view",
            extensionID: "plugin-tables-pro",
            title: "Tables Pro",
            titleZh: "多维表格专业版",
            renderTier: "trusted_esm",
            entryURL: "/api/v1/ext/trusted-esm/plugin-tables-pro/deadbeef/index.mjs",
            meta: UIManifestSlotMeta(
                platforms: ["web", "desktop"],
                mobileFallback: MobileFallbackPolicy(
                    mode: .toneIRCompact,
                    titleZh: "多维表格精简视图",
                    hintZh: "离线时展示摘要卡片"
                )
            )
        )

        let decision = SlotDegrader.resolve(slot: slot)
        guard case let .renderDynamicToneIR(resolvedSlot, endpointPath, fallback, safeEntryURL) = decision else {
            Issue.record("Expected .renderDynamicToneIR, got \(decision)")
            return
        }
        #expect(endpointPath == "/api/v1/ext/plugins/plugin-tables-pro/http?path=/mobile/summary")

        let controller = DynamicToneIRSlotController(
            slot: resolvedSlot,
            endpointPath: endpointPath,
            fallback: fallback,
            safeEntryURL: safeEntryURL,
            endpoint: endpoint,
            apiClient: api
        )

        // 1. Offline failure degrades cleanly to summary card state with retryable HumanError
        await api.setToneIRResponse(.failure(URLError(.notConnectedToInternet)), for: endpointPath)
        await controller.load()
        if case let .degraded(humanErr) = controller.state {
            #expect(humanErr.isRetryable)
        } else {
            Issue.record("Expected .degraded offline fallback state, got \(controller.state)")
        }

        // 2. Online recovery loads validated compact Tone IR document natively
        let compactDocJSON = """
        {
          "schema_version": "tone.blocks/v1",
          "title": "多维表格精简视图",
          "blocks": [
            { "id": "kpi", "type": "MetricStrip", "title": "关键指标" }
          ]
        }
        """
        await api.setToneIRResponse(.success(Data(compactDocJSON.utf8)), for: endpointPath)
        await controller.load()
        #expect(controller.state.loadedDocument?.title == "多维表格精简视图")
        #expect(await api.requestedToneIRPaths == [endpointPath, endpointPath])
    }
}
