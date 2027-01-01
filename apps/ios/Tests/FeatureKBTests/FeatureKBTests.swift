import FDBCore
import FeatureKB
import Foundation
import Testing

actor MockKBAPIClient: FDBAPIClientProtocol {
    nonisolated let supportsTableCreation: Bool
    var spacesResult: Result<[SpaceSummary], any Error> = .success([])
    var treeByPath: [String: [FileTreeNode]] = [:]
    var fileByPath: [String: FileContent] = [:]
    var governanceByPath: [String: KBFileGovernance] = [:]
    var searchHits: [SearchHit] = []
    var requestedFilePaths: [String] = []
    var createOptionsResult: Result<WorkspaceCreateOptionsResponse, any Error> = .success(.defaultFallback())
    var createdDocuments: [CreateKBDocumentRequest] = []
    var updatedDocuments: [(documentID: String, request: UpdateKBDocumentRequest)] = []
    var createdWorkspaceNodes: [(spaceId: String, request: CreateWorkspaceNodeRequest)] = []
    var createdTables: [CreateTableRequest] = []

    init(supportsTableCreation: Bool = true) {
        self.supportsTableCreation = supportsTableCreation
    }

    func configure(
        spaces: [SpaceSummary],
        treeByPath: [String: [FileTreeNode]] = [:],
        fileByPath: [String: FileContent] = [:],
        governanceByPath: [String: KBFileGovernance] = [:],
        searchHits: [SearchHit] = [],
        createOptionsResult: Result<WorkspaceCreateOptionsResponse, any Error> = .success(.defaultFallback())
    ) {
        self.spacesResult = .success(spaces)
        self.treeByPath = treeByPath
        self.fileByPath = fileByPath
        self.governanceByPath = governanceByPath
        self.searchHits = searchHits
        self.createOptionsResult = createOptionsResult
    }

    func takeCreatedDocuments() -> [CreateKBDocumentRequest] { createdDocuments }
    func takeUpdatedDocuments() -> [(documentID: String, request: UpdateKBDocumentRequest)] { updatedDocuments }
    func takeCreatedWorkspaceNodes() -> [(spaceId: String, request: CreateWorkspaceNodeRequest)] { createdWorkspaceNodes }
    func takeCreatedTables() -> [CreateTableRequest] { createdTables }

    func listWorkspaceCreateOptions(endpoint: ServerEndpoint, spaceId: String) async throws -> WorkspaceCreateOptionsResponse {
        try createOptionsResult.get()
    }

    func createWorkspaceNode(endpoint: ServerEndpoint, spaceId: String, request: CreateWorkspaceNodeRequest) async throws -> WorkspaceNodeRecord {
        createdWorkspaceNodes.append((spaceId: spaceId, request: request))
        return WorkspaceNodeRecord(
            id: "node-created-\(createdWorkspaceNodes.count)", spaceID: spaceId, parentID: request.parentID,
            position: Double(createdWorkspaceNodes.count * 100), providerPlugin: request.providerPlugin,
            nodeKind: request.nodeKind, targetURI: request.targetURI, titleCache: request.titleCache ?? ""
        )
    }

    func createKBDocument(endpoint: ServerEndpoint, request: CreateKBDocumentRequest) async throws -> KBDocumentDetail {
        createdDocuments.append(request)
        let body = request.contentMD ?? ""
        return KBDocumentDetail(
            id: "doc-new-\(createdDocuments.count)", spaceID: request.spaceID, folderID: request.folderID,
            title: request.title, kind: "markdown", mimeType: "text/markdown",
            sizeBytes: Int64(body.utf8.count), contentMD: body
        )
    }

    func updateKBDocument(endpoint: ServerEndpoint, documentID: String, request: UpdateKBDocumentRequest) async throws -> KBDocumentDetail {
        updatedDocuments.append((documentID: documentID, request: request))
        let body = request.contentMD ?? ""
        return KBDocumentDetail(
            id: documentID, title: request.title ?? "", kind: "markdown", mimeType: "text/markdown",
            sizeBytes: Int64(body.utf8.count), contentMD: body
        )
    }

    func createTable(endpoint: ServerEndpoint, request: CreateTableRequest) async throws -> TableSummary {
        createdTables.append(request)
        return TableSummary(id: "tbl-new-\(createdTables.count)", spaceID: request.spaceID, slug: "table-\(createdTables.count)", name: request.name)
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
        requestedFilePaths.append(path)
        return fileByPath[path] ?? FileContent(path: path, name: path, content: "")
    }

    func takeRequestedFilePaths() -> [String] {
        requestedFilePaths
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

actor MockKBCache: OfflineCacheStoreProtocol {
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

    @MainActor
    @Test("Navigates workspace parent_id hierarchy, opens parent-page and leaf documents via backing doc ID, and handles memory_projection/table nodes safely without 404")
    func workspaceHierarchyAndNonKBNodesSafety() async {
        let api = MockKBAPIClient()
        let cache = MockKBCache()

        let space = SpaceSummary(id: "sp_ws", slug: "engineering", name: "工程工作区")
        let parentPage = FileTreeNode(
            path: "node-parent-page",
            name: "系统架构",
            kind: .directory,
            workspaceNodeID: "node-parent-page",
            position: 100,
            providerPlugin: "core.workspace",
            workspaceNodeKind: .page,
            targetURI: "fdb://sp_ws/page/doc-parent-uuid",
            backingDocumentID: "doc-parent-uuid",
            hasChildren: true
        )
        let leafPage = FileTreeNode(
            path: "doc-leaf-uuid",
            name: "接口规范",
            kind: .file,
            workspaceNodeID: "node-leaf-page",
            parentID: "node-parent-page",
            position: 100,
            providerPlugin: "core.workspace",
            workspaceNodeKind: .page,
            targetURI: "fdb://sp_ws/page/doc-leaf-uuid",
            backingDocumentID: "doc-leaf-uuid"
        )
        let tableNode = FileTreeNode(
            path: "fdb://sp_ws/table/tbl-roadmap",
            name: "Q1 Roadmap",
            kind: .file,
            workspaceNodeID: "node-table-1",
            parentID: "node-parent-page",
            position: 200,
            providerPlugin: "core.tables",
            workspaceNodeKind: .table,
            targetURI: "fdb://sp_ws/table/tbl-roadmap"
        )
        let unlinkedPage = FileTreeNode(
            path: "node-unlinked",
            name: "未关联草稿",
            kind: .file,
            workspaceNodeID: "node-unlinked",
            parentID: "node-parent-page",
            position: 300,
            providerPlugin: "core.workspace",
            workspaceNodeKind: .page,
            targetURI: nil,
            backingDocumentID: nil
        )
        let memFolder = FileTreeNode(
            path: "node-mem-root",
            name: "memory",
            kind: .directory,
            workspaceNodeID: "node-mem-root",
            position: 1000,
            providerPlugin: "core.workspace",
            workspaceNodeKind: .memoryProjectionFolder,
            targetURI: "fdb://sp_ws/memory-projection/memory",
            hasChildren: true
        )
        let memFile = FileTreeNode(
            path: "fdb://sp_ws/memory-projection/memory/MEMORY.md",
            name: "MEMORY.md",
            kind: .file,
            workspaceNodeID: "node-mem-hot",
            parentID: "node-mem-root",
            position: 1100,
            providerPlugin: "core.workspace",
            workspaceNodeKind: .memoryProjectionFile,
            targetURI: "fdb://sp_ws/memory-projection/memory/MEMORY.md"
        )

        await api.configure(
            spaces: [space],
            treeByPath: [
                "": [parentPage, memFolder],
                "node-parent-page": [leafPage, tableNode, unlinkedPage],
                "node-mem-root": [memFile],
            ],
            fileByPath: [
                "doc-parent-uuid": FileContent(path: "doc-parent-uuid", name: "系统架构", content: "# 系统架构总览", mimeType: "text/markdown"),
                "doc-leaf-uuid": FileContent(path: "doc-leaf-uuid", name: "接口规范", content: "# API Spec", mimeType: "text/markdown"),
            ]
        )

        var openedDeepLinks: [String] = []
        let vmWithRouter = KBViewModel(
            endpoint: endpoint,
            apiClient: api,
            offlineCacheStore: cache,
            onOpenDeepLink: { uri in openedDeepLinks.append(uri) }
        )

        await vmWithRouter.load()
        #expect(vmWithRouter.nodes.count == 2)

        // 1. Drill into page-with-children -> directory title shows readable name, NOT raw UUID
        await vmWithRouter.openNode(parentPage)
        #expect(vmWithRouter.pane == .tree)
        #expect(vmWithRouter.currentPath == "node-parent-page")
        #expect(vmWithRouter.currentDirectoryTitle == "系统架构")
        #expect(vmWithRouter.currentDirectoryNode?.resolvedKBDocumentID == "doc-parent-uuid")

        // 2. Open the parent page's own document without losing access
        await vmWithRouter.openCurrentDirectoryDocument()
        #expect(vmWithRouter.pane == .document)
        #expect(vmWithRouter.openedDocument?.content == "# 系统架构总览")
        #expect(await vmWithRouter.navigateUp() == true)
        #expect(vmWithRouter.pane == .tree)

        // 3. Open leaf page -> fetches real doc-leaf-uuid (NOT node-leaf-page)
        await vmWithRouter.openNode(leafPage)
        #expect(vmWithRouter.pane == .document)
        #expect(vmWithRouter.openedDocument?.content == "# API Spec")
        #expect(await vmWithRouter.navigateUp() == true)

        // 4. Tap table node -> routes to canonical tables deep link without firing fetchSpaceFile
        await vmWithRouter.openNode(tableNode)
        #expect(vmWithRouter.pane == .tree)
        #expect(openedDeepLinks == ["fdb://engineering/tables/tbl-roadmap"])

        // 5. Tap unlinked page -> shows calm notice without firing fetchSpaceFile
        await vmWithRouter.openNode(unlinkedPage)
        #expect(vmWithRouter.pane == .tree)
        #expect(vmWithRouter.nodeNotice != nil)

        // 6. Navigate up to root -> drill into memory_projection_folder -> tap memory_projection_file
        #expect(await vmWithRouter.navigateUp() == true)
        #expect(vmWithRouter.currentPath == "")
        #expect(vmWithRouter.currentDirectoryNode == nil)

        await vmWithRouter.openNode(memFolder)
        #expect(vmWithRouter.currentDirectoryTitle == "memory")
        await vmWithRouter.openNode(memFile)
        #expect(vmWithRouter.pane == .tree)
        #expect(openedDeepLinks == ["fdb://engineering/tables/tbl-roadmap", "fdb://engineering/memory"])

        // Only real KB document IDs were ever requested from fetchSpaceFile
        let fetched = await api.takeRequestedFilePaths()
        #expect(fetched == ["doc-parent-uuid", "doc-leaf-uuid"])

        // 7. Standalone VM without deep-link router handles non-KB nodes with calm notice & zero fetches
        let vmStandalone = KBViewModel(endpoint: endpoint, apiClient: api, offlineCacheStore: cache)
        await vmStandalone.load()
        await vmStandalone.openNode(memFolder)
        await vmStandalone.openNode(memFile)
        #expect(vmStandalone.pane == .tree)
        #expect(vmStandalone.error == nil)
        #expect(vmStandalone.nodeNotice?.contains("记忆") == true)
        #expect(await api.takeRequestedFilePaths() == ["doc-parent-uuid", "doc-leaf-uuid"])
    }
}
