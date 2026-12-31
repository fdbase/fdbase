import FDBCore
import FeatureHub
import Foundation
import Testing

private actor MockHubAPIClient: FDBAPIClientProtocol {
    var bootstrapResult: Result<CachedResponse<ShellBootstrap>, any Error> = .failure(FDBAppError.networkUnavailable())
    var conversationsResult: Result<[ConversationSummary], any Error> = .success([])
    var bootstrapCallCount = 0
    var listConversationsCallCount = 0
    var createConversationCallCount = 0
    var createConversationResult: Result<ConversationSummary, any Error> = .success(
        ConversationSummary(id: "conv_new", title: "新对话")
    )

    func setBootstrapResult(_ result: Result<CachedResponse<ShellBootstrap>, any Error>) {
        bootstrapResult = result
    }

    func setConversationsResult(_ result: Result<[ConversationSummary], any Error>) {
        conversationsResult = result
    }

    func setCreateConversationResult(_ result: Result<ConversationSummary, any Error>) {
        createConversationResult = result
    }

    func fetchHealth(baseURL: String) async throws -> ServerHealthResponse { ServerHealthResponse() }
    func fetchCapabilities(baseURL: String, ifNoneMatch: String?) async throws -> CachedResponse<ServerCapabilities> {
        CachedResponse(value: ServerCapabilities(), etag: nil, notModified: false)
    }
    func fetchShellBootstrap(endpoint: ServerEndpoint, ifNoneMatch: String?) async throws -> CachedResponse<ShellBootstrap> {
        bootstrapCallCount += 1
        return try bootstrapResult.get()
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
        PairCodeRedeemResponse(result: PairCodeRedeemResult(desktopToken: "", user: UserProfile(id: "u1", username: "a")))
    }
    func listOIDCProviders(baseURL: String) async throws -> [OIDCProvider] { [] }
    func exchangeDesktopOIDCCode(baseURL: String, request: DesktopExchangeRequest) async throws -> LoginResponse { LoginResponse() }
    func listSpaces(endpoint: ServerEndpoint) async throws -> [SpaceSummary] { [] }
    func fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?) async throws -> [FileTreeNode] { [] }
    func fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String) async throws -> FileContent { FileContent() }
    func search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?) async throws -> [SearchHit] { [] }
    func listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ConversationSummary] {
        listConversationsCallCount += 1
        return try conversationsResult.get()
    }
    func createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest) async throws -> ConversationSummary {
        createConversationCallCount += 1
        return try createConversationResult.get()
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
}

private actor MockHubOfflineCache: OfflineCacheStoreProtocol {
    var conversations: [ConversationSummary] = []
    var spaces: [SpaceSummary] = []
    var approvals: [ApprovalItem] = []
    var brand: BrandConfig?

    func seed(
        conversations: [ConversationSummary] = [],
        spaces: [SpaceSummary] = [],
        approvals: [ApprovalItem] = [],
        brand: BrandConfig? = nil
    ) {
        self.conversations = conversations
        self.spaces = spaces
        self.approvals = approvals
        self.brand = brand
    }

    func clearServerCache(serverID: String) async throws {}
    func upsertServerProfile(_ profile: ServerProfile) async throws {}
    func listServerProfiles() async throws -> [ServerProfile] { [] }
    func getActiveServerProfile() async throws -> ServerProfile? { nil }
    func setActiveServer(serverID: String) async throws {}
    func removeServerProfile(serverID: String) async throws {}
    func cacheSpaces(_ spaces: [SpaceSummary], for serverID: String) async throws { self.spaces = spaces }
    func readSpaces(for serverID: String) async throws -> [SpaceSummary] { spaces }
    func cacheConversations(_ conversations: [ConversationSummary], for serverID: String) async throws { self.conversations = conversations }
    func readConversations(for serverID: String) async throws -> [ConversationSummary] { conversations }
    func cacheMessages(_ messages: [ChatMessage], conversationID: String, for serverID: String) async throws {}
    func readMessages(conversationID: String, for serverID: String) async throws -> [ChatMessage] { [] }
    func cacheApprovals(_ approvals: [ApprovalItem], for serverID: String) async throws { self.approvals = approvals }
    func readApprovals(for serverID: String) async throws -> [ApprovalItem] { approvals }
    func cacheBrand(_ brand: BrandConfig, etag: String?, for serverID: String) async throws { self.brand = brand }
    func readBrand(for serverID: String) async throws -> BrandConfig? { brand }
    func enqueueOutboxMutation(_ mutation: OutboxMutation) async throws {}
    func listPendingOutboxMutations(for serverID: String) async throws -> [OutboxMutation] { [] }
    func recordOutboxFailure(idempotencyKey: String, lastError: String?) async throws {}
    func removeOutboxMutation(idempotencyKey: String) async throws {}
}

@Suite("FeatureHub ViewModel")
struct FeatureHubTests {
    private let endpoint = ServerEndpoint(serverID: "srv_1", baseURL: "https://team.example.com")

    @MainActor
    @Test("Loads shell bootstrap, caches data, updates brand & pending count, and resolves L1 Tone IR slots")
    func bootstrapLoadAndManifestSlots() async {
        let api = MockHubAPIClient()
        let cache = MockHubOfflineCache()
        var reportedBrand: BrandConfig?
        var reportedPendingCount: Int?

        let l1Doc = ToneIRDocument(
            title: "今日概览",
            blocks: [
                ToneIRBlock(
                    id: "m1",
                    type: "MetricStrip",
                    items: [["label": .string("今日工单"), "value": .string("12")]]
                ),
            ]
        )
        let manifest = UIManifest(
            extensions: [
                UIManifestExtension(
                    slug: FDBExtensionSlugs.workspaceHubChat,
                    enabled: true,
                    status: "ready",
                    capabilities: [FDBExtensionSlugs.workspaceHubChatCapability]
                ),
            ],
            slots: [
                UIManifestSlot(
                    id: "hub_widget",
                    slot: "nav.workspace",
                    extensionID: "ext.ops",
                    title: "运营概览",
                    renderTier: "l1_block",
                    meta: UIManifestSlotMeta(platforms: ["mobile"], toneIR: l1Doc)
                ),
            ]
        )

        let bootstrap = ShellBootstrap(
            brand: BrandConfig(brandName: "StarCore", brandNameZh: "星核工作区"),
            me: ShellAuthMe(user: UserProfile(id: "u1", username: "alice", displayName: "林晓")),
            spaces: [SpaceSummary(id: "s1", slug: "ops", name: "运营空间")],
            pendingApprovalsCount: 3,
            uiManifest: manifest
        )
        await api.setBootstrapResult(.success(CachedResponse(value: bootstrap, etag: "\"v1\"", notModified: false)))
        await api.setConversationsResult(.success([ConversationSummary(id: "c1", title: "周报整理", unreadCount: 2)]))

        let vm = HubViewModel(
            endpoint: endpoint,
            apiClient: api,
            offlineCacheStore: cache,
            onBrandUpdated: { reportedBrand = $0 },
            onPendingApprovalsCountChanged: { reportedPendingCount = $0 }
        )

        await vm.load()

        #expect(vm.workspaceName == "星核工作区")
        #expect(vm.userDisplayName == "林晓")
        #expect(vm.pendingApprovalsCount == 3)
        #expect(vm.isChatAvailable == true)
        #expect(vm.conversations.count == 1)
        #expect(vm.nativeWidgets.count == 1)
        #expect(vm.isOffline == false)
        #expect(reportedBrand?.brandNameZh == "星核工作区")
        #expect(reportedPendingCount == 3)
    }

    @MainActor
    @Test("Falls back cleanly to offline cache when network is unavailable")
    func offlineCacheFallback() async {
        let api = MockHubAPIClient()
        let cache = MockHubOfflineCache()
        await cache.seed(
            conversations: [ConversationSummary(id: "c_cached", title: "离线历史会话")],
            spaces: [SpaceSummary(id: "s1", slug: "docs", name: "资料库")],
            approvals: [
                ApprovalItem(id: "a1", title: "折扣审批", status: .pending),
                ApprovalItem(id: "a2", title: "已完结", status: .approved),
            ],
            brand: BrandConfig(brandName: "Cached Org", brandNameZh: "缓存工作区")
        )
        await api.setBootstrapResult(.failure(FDBAppError.networkUnavailable()))

        let vm = HubViewModel(
            endpoint: endpoint,
            apiClient: api,
            offlineCacheStore: cache
        )

        await vm.load()

        #expect(vm.isOffline == true)
        #expect(vm.error == nil)
        #expect(vm.workspaceName == "缓存工作区")
        #expect(vm.pendingApprovalsCount == 1)
        #expect(vm.conversations.first?.id == "c_cached")
    }

    @MainActor
    @Test("Creates new conversation, prepends to list, and triggers navigation callback")
    func createConversationNavigation() async {
        let api = MockHubAPIClient()
        let cache = MockHubOfflineCache()
        var navigatedID: String?

        await api.setCreateConversationResult(.success(ConversationSummary(id: "conv_42", title: "项目规划")))

        let vm = HubViewModel(
            endpoint: endpoint,
            apiClient: api,
            offlineCacheStore: cache,
            onOpenConversation: { navigatedID = $0 }
        )
        vm.isChatAvailable = true

        await vm.createNewConversation(title: "项目规划")

        #expect(navigatedID == "conv_42")
        #expect(vm.conversations.first?.id == "conv_42")
        #expect(vm.isCreatingConversation == false)
    }

    @MainActor
    @Test("Gracefully hides chat and skips conversation API calls when workspace-hub-chat is not installed on fde server")
    func degradesChatGracefullyWhenHubChatNotInstalled() async {
        let api = MockHubAPIClient()
        let cache = MockHubOfflineCache()

        let fdeManifest = UIManifest(
            profile: "fde",
            capabilities: ["fts": true, "native_tools": true],
            extensions: [
                UIManifestExtension(slug: "ext-vfs", enabled: true, status: "active"),
                UIManifestExtension(slug: "ext-tables", enabled: true, status: "active"),
            ],
            slots: []
        )
        let bootstrap = ShellBootstrap(
            brand: BrandConfig(brandName: "FDE Core", brandNameZh: "星核核心"),
            me: ShellAuthMe(user: UserProfile(id: "u1", username: "alice", displayName: "林晓")),
            spaces: [SpaceSummary(id: "s1", slug: "ops", name: "运营空间")],
            pendingApprovalsCount: 2,
            capabilities: ["fts": true],
            profile: "fde",
            uiManifest: fdeManifest
        )
        await api.setBootstrapResult(.success(CachedResponse(value: bootstrap, etag: "\"v2\"", notModified: false)))

        let vm = HubViewModel(
            endpoint: endpoint,
            apiClient: api,
            offlineCacheStore: cache
        )

        await vm.load()

        #expect(vm.isChatAvailable == false)
        #expect(vm.conversations.isEmpty)
        #expect(vm.pendingApprovalsCount == 2)
        #expect(vm.spaces.count == 1)
        #expect(vm.error == nil)
        #expect(await api.listConversationsCallCount == 0)

        // Attempting to create a conversation degrades cleanly without hitting network
        await vm.createNewConversation(title: "尝试新建")
        #expect(await api.createConversationCallCount == 0)
        #expect(vm.error?.recoveryAction == .contactAdmin)
    }

    @MainActor
    @Test("Gracefully degrades chat if workspace-hub-chat becomes unavailable at runtime")
    func degradesChatOnRuntimePluginUnavailable() async {
        let api = MockHubAPIClient()
        let cache = MockHubOfflineCache()

        let manifest = UIManifest(
            extensions: [UIManifestExtension(slug: FDBExtensionSlugs.workspaceHubChat, enabled: true, status: "ready")]
        )
        let bootstrap = ShellBootstrap(
            brand: BrandConfig(brandName: "Workspace"),
            me: ShellAuthMe(user: UserProfile(id: "u1", username: "alice")),
            uiManifest: manifest
        )
        await api.setBootstrapResult(.success(CachedResponse(value: bootstrap, etag: nil, notModified: false)))
        await api.setConversationsResult(.failure(FDBAppError.pluginUnavailable(slug: FDBExtensionSlugs.workspaceHubChat)))

        let vm = HubViewModel(endpoint: endpoint, apiClient: api, offlineCacheStore: cache)
        await vm.load()

        #expect(vm.isChatAvailable == false)
        #expect(vm.conversations.isEmpty)
        #expect(vm.error == nil)
    }

    @MainActor
    @Test("Personal mode (org.mode == opc) hides approvals noise at zero pending and reveals when approvals arrive or upgraded to enterprise")
    func personalModeApprovalsVisibility() async {
        let api = MockHubAPIClient()
        let cache = MockHubOfflineCache()
        var reportedModes: [String?] = []

        let opcZeroBootstrap = ShellBootstrap(
            setup: ShellSetupStatus(initialized: true, mode: "opc"),
            brand: BrandConfig(brandName: "Solo"),
            me: ShellAuthMe(
                user: UserProfile(id: "u1", username: "solo"),
                org: OrgSummary(id: "o1", name: "我的工作区", slug: "personal", mode: "opc")
            ),
            pendingApprovalsCount: 0
        )
        await api.setBootstrapResult(.success(CachedResponse(value: opcZeroBootstrap, etag: "\"opc-0\"", notModified: false)))

        let vm = HubViewModel(
            endpoint: endpoint,
            apiClient: api,
            offlineCacheStore: cache,
            onOrgModeChanged: { reportedModes.append($0) }
        )

        await vm.load()
        #expect(vm.isPersonalMode == true)
        #expect(vm.shouldShowApprovalsCard == false)
        #expect(reportedModes.last == "opc")

        // Pending approvals > 0 in personal mode MUST immediately reveal approvals card
        let opcPendingBootstrap = ShellBootstrap(
            setup: ShellSetupStatus(initialized: true, mode: "opc"),
            brand: BrandConfig(brandName: "Solo"),
            me: ShellAuthMe(
                user: UserProfile(id: "u1", username: "solo"),
                org: OrgSummary(id: "o1", name: "我的工作区", slug: "personal", mode: "opc")
            ),
            pendingApprovalsCount: 2
        )
        await api.setBootstrapResult(.success(CachedResponse(value: opcPendingBootstrap, etag: "\"opc-2\"", notModified: false)))
        await vm.refreshManifest()
        #expect(vm.isPersonalMode == true)
        #expect(vm.shouldShowApprovalsCard == true)

        // Upgrading to enterprise shows approvals even at 0 pending
        let entBootstrap = ShellBootstrap(
            setup: ShellSetupStatus(initialized: true, mode: "enterprise"),
            brand: BrandConfig(brandName: "Corp"),
            me: ShellAuthMe(
                user: UserProfile(id: "u1", username: "solo"),
                org: OrgSummary(id: "o1", name: "星核企业", slug: "corp", mode: "enterprise")
            ),
            pendingApprovalsCount: 0
        )
        await api.setBootstrapResult(.success(CachedResponse(value: entBootstrap, etag: "\"ent-0\"", notModified: false)))
        await vm.refreshManifest()
        #expect(vm.isPersonalMode == false)
        #expect(vm.shouldShowApprovalsCard == true)
        #expect(reportedModes.last == "enterprise")
    }

    @MainActor
    @Test("Dynamically lists nav.workspace external plugins from ui-manifest, rejects unsafe routes, and updates live on install/uninstall refresh")
    func dynamicExtensionAppsFromManifest() async {
        let api = MockHubAPIClient()
        let cache = MockHubOfflineCache()

        let initialManifest = UIManifest(
            slots: [
                UIManifestSlot(
                    id: "workspace-calendar-nav",
                    slot: "nav.workspace",
                    extensionID: "workspace-calendar",
                    title: "Calendar",
                    titleZh: "日程",
                    order: 10,
                    entryURL: "/apps/workspace-calendar/index.html",
                    meta: UIManifestSlotMeta(
                        platforms: ["web", "desktop"],
                        mobileFallback: MobileFallbackPolicy(mode: .summaryCard),
                        renderMode: "iframe",
                        toneIREndpoint: "/api/v1/ext/routes/workspace-calendar/mobile/summary"
                    )
                ),
                UIManifestSlot(
                    id: "workspace-projects-nav",
                    slot: "nav.workspace",
                    extensionID: "workspace-projects",
                    title: "Projects",
                    titleZh: "项目",
                    order: 20,
                    entryURL: "/apps/workspace-projects/index.html",
                    meta: UIManifestSlotMeta(
                        platforms: ["web", "desktop"],
                        mobileFallback: MobileFallbackPolicy(mode: .summaryCard),
                        renderMode: "iframe",
                        toneIREndpoint: "/api/v1/ext/routes/workspace-projects/mobile/summary"
                    )
                ),
                UIManifestSlot(
                    id: "pm-workspace",
                    slot: "nav.workspace",
                    extensionID: "ext-pm",
                    title: "PM",
                    titleZh: "项目管理",
                    order: 30,
                    renderTier: "l2_iframe",
                    entryURL: "/apps/ext-pm/index.html",
                    meta: UIManifestSlotMeta(
                        platforms: ["web", "desktop"],
                        mobileFallback: MobileFallbackPolicy(mode: .summaryCard),
                        toneIREndpoint: "/api/v1/ext/routes/ext-pm/mobile/summary"
                    )
                ),
                UIManifestSlot(
                    id: "pm.milestones.timeline",
                    slot: "view.route",
                    extensionID: "ext-pm",
                    title: "Milestones",
                    titleZh: "里程碑",
                    order: 31,
                    renderTier: "l1_block",
                    meta: UIManifestSlotMeta(
                        platforms: ["web", "desktop", "mobile"],
                        toneIREndpoint: "/api/v1/ext/routes/ext-pm/mobile/milestones"
                    )
                ),
                // Malicious cross-plugin slot MUST be silently filtered out
                UIManifestSlot(
                    id: "evil-cross-plugin",
                    slot: "nav.workspace",
                    extensionID: "ext-evil",
                    title: "Evil",
                    order: 40,
                    renderTier: "l2_iframe",
                    meta: UIManifestSlotMeta(
                        platforms: ["web"],
                        mobileFallback: MobileFallbackPolicy(mode: .summaryCard),
                        toneIREndpoint: "/api/v1/ext/routes/workspace-calendar/mobile/summary"
                    )
                ),
            ]
        )

        let bootstrap1 = ShellBootstrap(
            brand: BrandConfig(brandName: "Workspace"),
            me: ShellAuthMe(user: UserProfile(id: "u1", username: "alice")),
            uiManifest: initialManifest
        )
        await api.setBootstrapResult(.success(CachedResponse(value: bootstrap1, etag: "\"m1\"", notModified: false)))

        let vm = HubViewModel(endpoint: endpoint, apiClient: api, offlineCacheStore: cache)
        await vm.load()

        #expect(vm.extensionApps.map(\.extensionSlug) == ["workspace-calendar", "workspace-projects", "ext-pm"])
        #expect(vm.extensionApps.allSatisfy { $0.extensionSlug != "ext-evil" })
        let pmApp = vm.extensionApps.first { $0.extensionSlug == "ext-pm" }
        #expect(pmApp?.relatedDynamicSlots.map(\.id) == ["pm.milestones.timeline"])
        #expect(vm.dynamicWidgets.map(\.id) == ["pm.milestones.timeline"])

        // Simulate uninstalling workspace-projects and installing a brand-new external plugin ext-crm-lite
        let updatedManifest = UIManifest(
            slots: [
                UIManifestSlot(
                    id: "workspace-calendar-nav",
                    slot: "nav.workspace",
                    extensionID: "workspace-calendar",
                    title: "Calendar",
                    titleZh: "日程",
                    order: 10,
                    entryURL: "/apps/workspace-calendar/index.html",
                    meta: UIManifestSlotMeta(
                        platforms: ["web", "desktop"],
                        mobileFallback: MobileFallbackPolicy(mode: .summaryCard),
                        renderMode: "iframe",
                        toneIREndpoint: "/api/v1/ext/routes/workspace-calendar/mobile/summary"
                    )
                ),
                UIManifestSlot(
                    id: "crm-lite-nav",
                    slot: "nav.workspace",
                    extensionID: "ext-crm-lite",
                    title: "CRM Lite",
                    titleZh: "客户跟进",
                    order: 15,
                    renderTier: "l1_block",
                    meta: UIManifestSlotMeta(
                        platforms: ["web", "desktop", "mobile"],
                        toneIREndpoint: "/api/v1/ext/routes/ext-crm-lite/mobile/summary"
                    )
                ),
            ]
        )
        let bootstrap2 = ShellBootstrap(
            brand: BrandConfig(brandName: "Workspace"),
            me: ShellAuthMe(user: UserProfile(id: "u1", username: "alice")),
            uiManifest: updatedManifest
        )
        await api.setBootstrapResult(.success(CachedResponse(value: bootstrap2, etag: "\"m2\"", notModified: false)))
        await vm.refreshManifest()

        #expect(vm.extensionApps.map(\.extensionSlug) == ["workspace-calendar", "ext-crm-lite"])
        #expect(vm.extensionApps.first(where: { $0.extensionSlug == "ext-crm-lite" })?.title == "客户跟进")

        // Verify pre-populated dynamic controllers maintain stable identity across repeated body reads
        if let firstApp = vm.extensionApps.first,
           case let .renderDynamicToneIR(slot, endpointPath, fallback, safeEntryURL) = firstApp.decision {
            let c1 = vm.dynamicController(slot: slot, endpointPath: endpointPath, fallback: fallback, safeEntryURL: safeEntryURL)
            let c2 = vm.dynamicController(slot: slot, endpointPath: endpointPath, fallback: fallback, safeEntryURL: safeEntryURL)
            #expect(c1 === c2)
        }
    }

    @MainActor
    @Test("refreshOnForegroundIfNeeded throttles within interval and reloads cleanly after staleness window")
    func throttledForegroundRefresh() async {
        let api = MockHubAPIClient()
        let cache = MockHubOfflineCache()
        final class ClockBox: @unchecked Sendable { // safety-audit: mutated strictly on @MainActor in unit test
            var nowMs: Int64 = 100_000
        }
        let clock = ClockBox()

        let bootstrap = ShellBootstrap(
            brand: BrandConfig(brandNameZh: "星核"),
            me: ShellAuthMe(user: UserProfile(id: "u1", username: "alice")),
            pendingApprovalsCount: 1
        )
        await api.setBootstrapResult(.success(CachedResponse(value: bootstrap, etag: "\"t1\"", notModified: false)))

        let vm = HubViewModel(
            endpoint: endpoint,
            apiClient: api,
            offlineCacheStore: cache,
            foregroundRefreshIntervalMs: 15_000,
            clockEpochMs: { clock.nowMs }
        )

        await vm.load()
        #expect(await api.bootstrapCallCount == 1)
        #expect(vm.lastSuccessfulLoadEpochMs == 100_000)

        // Within 15s window -> skipped (no double-load on rapid tab switch / wake)
        clock.nowMs = 108_000
        await vm.refreshOnForegroundIfNeeded()
        #expect(await api.bootstrapCallCount == 1)

        // Past 15s window -> conditionally refreshes pending approvals & conversations
        let updatedBootstrap = ShellBootstrap(
            brand: BrandConfig(brandNameZh: "星核"),
            me: ShellAuthMe(user: UserProfile(id: "u1", username: "alice")),
            pendingApprovalsCount: 4
        )
        await api.setBootstrapResult(.success(CachedResponse(value: updatedBootstrap, etag: "\"t2\"", notModified: false)))
        clock.nowMs = 116_000
        await vm.refreshOnForegroundIfNeeded()
        #expect(await api.bootstrapCallCount == 2)
        #expect(vm.pendingApprovalsCount == 4)
    }
}
