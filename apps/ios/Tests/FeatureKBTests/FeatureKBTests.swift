import FDBCore
import FeatureKB
import Foundation
import Testing

private actor MockKBAPIClient: FDBAPIClientProtocol {
    var spacesResult: Result<[SpaceSummary], any Error> = .success([])
    var treeByPath: [String: [FileTreeNode]] = [:]
    var fileByPath: [String: FileContent] = [:]
    var governanceByPath: [String: KBFileGovernance] = [:]
    var searchHits: [SearchHit] = []

    func configure(
        spaces: [SpaceSummary],
        treeByPath: [String: [FileTreeNode]] = [:],
        fileByPath: [String: FileContent] = [:],
        governanceByPath: [String: KBFileGovernance] = [:],
        searchHits: [SearchHit] = []
    ) {
        self.spacesResult = .success(spaces)
        self.treeByPath = treeByPath
        self.fileByPath = fileByPath
        self.governanceByPath = governanceByPath
        self.searchHits = searchHits
    }

    func setSpacesFailure(_ error: any Error) {
        self.spacesResult = .failure(error)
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
    func listSpaces(endpoint: ServerEndpoint) async throws -> [SpaceSummary] { try spacesResult.get() }
    func fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?) async throws -> [FileTreeNode] {
        treeByPath[path ?? ""] ?? []
    }
    func fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String) async throws -> FileContent {
        fileByPath[path] ?? FileContent(path: path, name: path, content: "")
    }
    func fetchFileGovernance(endpoint: ServerEndpoint, spaceSlug: String, path: String) async throws -> KBFileGovernance? {
        governanceByPath[path]
    }
    func search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?) async throws -> [SearchHit] {
        searchHits
    }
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
}

private actor MockKBCache: OfflineCacheStoreProtocol {
    var spaces: [SpaceSummary] = []

    func clearServerCache(serverID: String) async throws {}
    func upsertServerProfile(_ profile: ServerProfile) async throws {}
    func listServerProfiles() async throws -> [ServerProfile] { [] }
    func getActiveServerProfile() async throws -> ServerProfile? { nil }
    func setActiveServer(serverID: String) async throws {}
    func removeServerProfile(serverID: String) async throws {}
    func cacheSpaces(_ spaces: [SpaceSummary], for serverID: String) async throws { self.spaces = spaces }
    func readSpaces(for serverID: String) async throws -> [SpaceSummary] { spaces }
    func cacheConversations(_ conversations: [ConversationSummary], for serverID: String) async throws {}
    func readConversations(for serverID: String) async throws -> [ConversationSummary] { [] }
    func cacheMessages(_ messages: [ChatMessage], conversationID: String, for serverID: String) async throws {}
    func readMessages(conversationID: String, for serverID: String) async throws -> [ChatMessage] { [] }
    func cacheApprovals(_ approvals: [ApprovalItem], for serverID: String) async throws {}
    func readApprovals(for serverID: String) async throws -> [ApprovalItem] { [] }
    func cacheBrand(_ brand: BrandConfig, etag: String?, for serverID: String) async throws {}
    func readBrand(for serverID: String) async throws -> BrandConfig? { nil }
    func enqueueOutboxMutation(_ mutation: OutboxMutation) async throws {}
    func listPendingOutboxMutations(for serverID: String) async throws -> [OutboxMutation] { [] }
    func recordOutboxFailure(idempotencyKey: String, lastError: String?) async throws {}
    func removeOutboxMutation(idempotencyKey: String) async throws {}
}

@Suite("FeatureKB ViewModel")
struct FeatureKBTests {
    private let endpoint = ServerEndpoint(serverID: "srv_kb", baseURL: "https://kb.example.com")

    @MainActor
    @Test("Loads KB spaces, sorts folders before files, opens document with governance, and navigates up cleanly")
    func kbTreeGovernanceAndNavigation() async {
        let api = MockKBAPIClient()
        let cache = MockKBCache()

        let space = SpaceSummary(id: "sp_eng", slug: "engineering", name: "工程知识库")
        let readme = FileTreeNode(path: "README.md", name: "README.md", kind: .file, sizeBytes: 512, mimeType: "text/markdown")
        let docsDir = FileTreeNode(path: "docs", name: "docs", kind: .directory)
        let archDoc = FileTreeNode(path: "docs/arch.md", name: "arch.md", kind: .file, sizeBytes: 2048, mimeType: "text/markdown")
        let content = FileContent(path: "docs/arch.md", name: "arch.md", content: "# 架构规范", mimeType: "text/markdown", sizeBytes: 2048)
        let gov = KBFileGovernance(path: "docs/arch.md", status: "published", tags: ["架构", "核心"])

        await api.configure(
            spaces: [space],
            treeByPath: ["": [readme, docsDir], "docs": [archDoc]],
            fileByPath: ["docs/arch.md": content],
            governanceByPath: ["docs/arch.md": gov],
            searchHits: [SearchHit(id: "h1", spaceSlug: "engineering", path: "docs/arch.md", title: "架构规范", snippet: "纯原生 Swift 6")]
        )

        let vm = KBViewModel(endpoint: endpoint, apiClient: api, offlineCacheStore: cache)
        await vm.load()

        #expect(vm.selectedSpace?.slug == "engineering")
        #expect(vm.nodes.first?.kind == .directory)
        #expect(vm.nodes.last?.name == "README.md")

        // Drill into docs directory
        await vm.openNode(docsDir)
        #expect(vm.currentPath == "docs")
        #expect(vm.nodes.count == 1)

        // Open file & verify governance metadata + pre-parsed Markdown blocks
        await vm.openNode(archDoc)
        #expect(vm.pane == .document)
        #expect(vm.openedDocument?.content == "# 架构规范")
        #expect(!vm.openedMarkdownBlocks.isEmpty)
        #expect(vm.openedGovernance?.status == "published")
        #expect(KBViewModel.governanceStatusLabel("published") == "已发布")
        #expect(vm.spaceDisplayName(for: "engineering") == "工程知识库")
        #expect(vm.spaceDisplayName(for: "unknown_slug") == "工作空间")

        // Navigate up: document -> docs tree -> root tree -> exit (false)
        #expect(await vm.navigateUp() == true)
        #expect(vm.pane == .tree)
        #expect(vm.openedMarkdownBlocks.isEmpty)
        #expect(vm.currentPath == "docs")

        #expect(await vm.navigateUp() == true)
        #expect(vm.currentPath == "")

        #expect(await vm.navigateUp() == false)

        // Search and open hit
        vm.searchQuery = "架构"
        await vm.submitSearch()
        #expect(vm.pane == .search)
        #expect(vm.searchHits.count == 1)
        await vm.openSearchHit(vm.searchHits[0])
        #expect(vm.pane == .document)
        #expect(vm.openedDocument?.path == "docs/arch.md")
    }

    @MainActor
    @Test("Falls back to cached spaces when offline without surfacing raw error")
    func kbOfflineFallback() async throws {
        let api = MockKBAPIClient()
        let cache = MockKBCache()
        try await cache.cacheSpaces([SpaceSummary(id: "sp_1", slug: "ops", name: "运维手册")], for: endpoint.serverID)
        await api.setSpacesFailure(FDBAppError.networkUnavailable(detail: "offline"))

        let vm = KBViewModel(endpoint: endpoint, apiClient: api, offlineCacheStore: cache)
        await vm.load()

        #expect(vm.isOffline == true)
        #expect(vm.spaces.count == 1)
        #expect(vm.error == nil)
    }
}
