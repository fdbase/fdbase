import FDBCore
import FeatureSpaces
import Foundation
import Testing
import ToneUI

private actor MockSpacesAPIClient: FDBAPIClientProtocol {
    var spacesResult: Result<[SpaceSummary], any Error> = .success([])
    var treeByPath: [String: [FileTreeNode]] = [:]
    var fileByPath: [String: FileContent] = [:]
    var binaryByKey: [String: SpaceBinaryFile] = [:]
    var downloadedPaths: [String] = []
    var searchHits: [SearchHit] = []
    var searchResultOverride: Result<[SearchHit], any Error>?
    var searchCallCount: Int = 0
    var manifest = UIManifest()

    func setSearchFailure(_ error: any Error) {
        searchResultOverride = .failure(error)
    }

    func setSearchSuccess(_ hits: [SearchHit]) {
        searchResultOverride = .success(hits)
    }

    func configure(
        spaces: [SpaceSummary],
        treeByPath: [String: [FileTreeNode]] = [:],
        fileByPath: [String: FileContent] = [:],
        binaryByKey: [String: SpaceBinaryFile] = [:],
        searchHits: [SearchHit] = [],
        manifest: UIManifest = UIManifest()
    ) {
        self.spacesResult = .success(spaces)
        self.treeByPath = treeByPath
        self.fileByPath = fileByPath
        self.binaryByKey = binaryByKey
        self.downloadedPaths = []
        self.searchHits = searchHits
        self.searchResultOverride = nil
        self.searchCallCount = 0
        self.manifest = manifest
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
        PairCodeRedeemResponse(result: PairCodeRedeemResult(desktopToken: "", user: UserProfile(id: "u1", username: "a")))
    }
    func listOIDCProviders(baseURL: String) async throws -> [OIDCProvider] { [] }
    func exchangeDesktopOIDCCode(baseURL: String, request: DesktopExchangeRequest) async throws -> LoginResponse { LoginResponse() }

    func listSpaces(endpoint: ServerEndpoint) async throws -> [SpaceSummary] {
        try spacesResult.get()
    }
    func fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?) async throws -> [FileTreeNode] {
        treeByPath[path ?? ""] ?? []
    }
    func fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String) async throws -> FileContent {
        fileByPath[path] ?? FileContent(path: path, name: path, content: "")
    }
    func downloadSpaceFile(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String,
        maxBytes: Int
    ) async throws -> SpaceBinaryFile {
        downloadedPaths.append("\(spaceSlug)::\(path)")
        if let binary = binaryByKey["\(spaceSlug)::\(path)"] ?? binaryByKey[path] {
            return binary
        }
        throw FDBAppError.httpStatus(404, rawBody: nil)
    }
    func search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?) async throws -> [SearchHit] {
        searchCallCount += 1
        if let searchResultOverride {
            return try searchResultOverride.get()
        }
        return searchHits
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
    func fetchUIManifest(endpoint: ServerEndpoint) async throws -> UIManifest { manifest }
}

private actor MockSpacesCache: OfflineCacheStoreProtocol {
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

@Suite("FeatureSpaces ViewModel")
struct FeatureSpacesTests {
    private let endpoint = ServerEndpoint(serverID: "srv_1", baseURL: "https://team.example.com")

    @MainActor
    @Test("Loads spaces, resolves ui-manifest mobile fallback cards, drills down tree, and previews file")
    func spacesTreeAndFilePreview() async {
        let api = MockSpacesAPIClient()
        let cache = MockSpacesCache()

        let space = SpaceSummary(id: "sp1", slug: "eng", name: "工程知识库", fileCount: 12)
        let dirNode = FileTreeNode(path: "docs", name: "docs", kind: .directory)
        let fileNode = FileTreeNode(path: "docs/spec.md", name: "spec.md", kind: .file, sizeBytes: 2048)
        let fileContent = FileContent(path: "docs/spec.md", name: "spec.md", content: "# 架构文档", mimeType: "text/markdown", sizeBytes: 2048)
        let manifest = UIManifest(
            slots: [
                UIManifestSlot(
                    id: "office_tab",
                    slot: "space.previewTab",
                    extensionID: "ext.office",
                    title: "Online Sheet",
                    titleZh: "在线表格编辑",
                    renderTier: "l2_iframe",
                    entryURL: "/api/v1/ext/office/editor",
                    meta: UIManifestSlotMeta(
                        platforms: ["desktop"],
                        mobileFallback: MobileFallbackPolicy(mode: .summaryCard, hintZh: "请在电脑端编辑复杂表格")
                    )
                ),
            ]
        )

        await api.configure(
            spaces: [space],
            treeByPath: [
                "": [dirNode],
                "docs": [fileNode],
            ],
            fileByPath: ["docs/spec.md": fileContent],
            manifest: manifest
        )

        let vm = SpacesViewModel(endpoint: endpoint, apiClient: api, offlineCacheStore: cache)
        await vm.loadSpaces()

        #expect(vm.spaces.count == 1)
        #expect(vm.fallbackCards.count == 1)
        #expect(vm.fallbackCards[0].safeEntryURL == "/api/v1/ext/office/editor")

        await vm.openSpace(space)
        #expect(vm.pane == .tree)
        #expect(vm.treeNodes == [dirNode])

        await vm.openTreeNode(dirNode)
        #expect(vm.currentPath == "docs")
        #expect(vm.treeNodes == [fileNode])

        await vm.openTreeNode(fileNode)
        #expect(vm.pane == .filePreview)
        #expect(vm.previewFile?.content == "# 架构文档")
        #expect(vm.previewFile?.sizeBytes == 2048)
        #expect(!vm.previewMarkdownBlocks.isEmpty)

        let steppedBackToTree = await vm.navigateUp()
        #expect(steppedBackToTree == true)
        #expect(vm.pane == .tree)
        #expect(vm.previewMarkdownBlocks.isEmpty)
    }

    @MainActor
    @Test("Executes search and opens hit using resolved rel_path / route_hint")
    func searchAndOpenHit() async throws {
        let api = MockSpacesAPIClient()
        let cache = MockSpacesCache()

        // Verify SearchHit decoding from live route_hint / meta.rel_path
        let hitJSON = Data(#"{"id":"h1","space_slug":"eng","title":"发布清单","snippet":"上线前检查","route_hint":"/spaces/eng?file=docs%2Frelease.md"}"#.utf8)
        let decodedHit = try JSONDecoder().decode(SearchHit.self, from: hitJSON)
        let preview = FileContent(path: "docs/release.md", name: "release.md", content: "1. 跑全量单测", sizeBytes: 512)

        await api.configure(
            spaces: [SpaceSummary(id: "sp1", slug: "eng", name: "工程知识库")],
            fileByPath: ["docs/release.md": preview],
            searchHits: [decodedHit]
        )

        let vm = SpacesViewModel(endpoint: endpoint, apiClient: api, offlineCacheStore: cache)
        vm.searchQuery = "发布清单"
        await vm.submitSearch()

        #expect(vm.pane == .search)
        #expect(vm.searchHits.count == 1)

        await vm.openSearchHit(vm.searchHits[0])
        #expect(vm.pane == .filePreview)
        #expect(vm.previewFile?.path == "docs/release.md")
        #expect(vm.previewFile?.content == "1. 跑全量单测")
    }

    @MainActor
    @Test("Resolves human-readable spaceDisplayName and routes non-file search hits via resourceURI / routeHint deep links")
    func humanSpaceDisplayNameAndNonFileSearchHitRouting() async {
        let api = MockSpacesAPIClient()
        let cache = MockSpacesCache()
        var openedDeepLinks: [String] = []

        let approvalHit = SearchHit(
            id: "h_appr",
            spaceSlug: "eng",
            path: nil,
            title: "数据库变更审批",
            snippet: "待审批申请",
            resourceURI: "fdb://approvals/appr_77"
        )
        let chatRouteHit = SearchHit(
            id: "h_chat",
            spaceSlug: "eng",
            path: nil,
            title: "架构讨论记录",
            snippet: "上周会议纪要",
            routeHint: "/conversations/conv_88"
        )

        await api.configure(
            spaces: [SpaceSummary(id: "sp1", slug: "eng", name: "工程知识库")],
            searchHits: [approvalHit, chatRouteHit]
        )

        let vm = SpacesViewModel(
            endpoint: endpoint,
            apiClient: api,
            offlineCacheStore: cache,
            onOpenDeepLink: { openedDeepLinks.append($0) }
        )
        await vm.loadSpaces()
        #expect(vm.spaceDisplayName(for: "eng") == "工程知识库")

        await vm.openSearchHit(approvalHit)
        await vm.openSearchHit(chatRouteHit)
        #expect(openedDeepLinks == ["fdb://approvals/appr_77", "fdb://chat/conv_88"])
    }

    @MainActor
    @Test("Previews native PNG images and PDFs via downloadSpaceFile, blocks SVG/spoofed active files, and resolves safe inline Markdown media")
    func binaryImagePDFPreviewAndInlineMediaSecurity() async {
        let api = MockSpacesAPIClient()
        let cache = MockSpacesCache()

        let space = SpaceSummary(id: "sp1", slug: "eng", name: "工程知识库", fileCount: 5)
        let pngBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D])
        let pdfBytes = Data("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n".utf8)
        let spoofedSVGBytes = Data(#"<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>"#.utf8)

        let pngNode = FileTreeNode(path: "docs/assets/arch.png", name: "arch.png", kind: .file, sizeBytes: Int64(pngBytes.count), mimeType: "image/png")
        let pdfNode = FileTreeNode(path: "docs/q4.pdf", name: "q4.pdf", kind: .file, sizeBytes: Int64(pdfBytes.count), mimeType: "application/pdf")
        let svgNode = FileTreeNode(path: "docs/evil.svg", name: "evil.svg", kind: .file, sizeBytes: 128, mimeType: "image/svg+xml")
        let spoofedNode = FileTreeNode(path: "docs/fake.png", name: "fake.png", kind: .file, sizeBytes: Int64(spoofedSVGBytes.count), mimeType: "image/png")
        let mdNode = FileTreeNode(path: "docs/spec.md", name: "spec.md", kind: .file, sizeBytes: 256, mimeType: "text/markdown")

        let mdContent = FileContent(
            path: "docs/spec.md",
            name: "spec.md",
            content: "# Spec\n\n![Arch](assets/arch.png)\n",
            mimeType: "text/markdown",
            sizeBytes: 256
        )

        await api.configure(
            spaces: [space],
            treeByPath: ["": [pngNode, pdfNode, svgNode, spoofedNode, mdNode]],
            fileByPath: ["docs/spec.md": mdContent],
            binaryByKey: [
                "eng::docs/assets/arch.png": SpaceBinaryFile(path: "docs/assets/arch.png", name: "arch.png", data: pngBytes, mimeType: "image/png"),
                "eng::docs/q4.pdf": SpaceBinaryFile(path: "docs/q4.pdf", name: "q4.pdf", data: pdfBytes, mimeType: "application/pdf"),
                "eng::docs/fake.png": SpaceBinaryFile(path: "docs/fake.png", name: "fake.png", data: spoofedSVGBytes, mimeType: "image/png"),
            ]
        )

        let vm = SpacesViewModel(endpoint: endpoint, apiClient: api, offlineCacheStore: cache)
        await vm.loadSpaces()
        await vm.openSpace(space)

        // 1. Safe PNG preview
        await vm.openTreeNode(pngNode)
        #expect(vm.pane == .filePreview)
        #expect(vm.previewMedia?.kind == .image)
        #expect(vm.previewMedia?.data == pngBytes)
        #expect(vm.unsupportedPreviewMetadata == nil)

        // 2. Safe PDF preview
        await vm.openTreeNode(pdfNode)
        #expect(vm.previewMedia?.kind == .pdf)
        #expect(vm.previewMedia?.data == pdfBytes)

        // 3. Active SVG must be blocked without issuing any download call
        let downloadsBeforeSVG = await api.downloadedPaths.count
        await vm.openTreeNode(svgNode)
        #expect(vm.previewMedia == nil)
        #expect(vm.unsupportedPreviewMetadata?.isBlockedActiveType == true)
        #expect(await api.downloadedPaths.count == downloadsBeforeSVG)

        // 4. Spoofed SVG disguised as PNG must be blocked by magic-byte validation
        await vm.openTreeNode(spoofedNode)
        #expect(vm.previewMedia == nil)
        #expect(vm.unsupportedPreviewMetadata?.isBlockedActiveType == true)

        // 5. Markdown inline media resolves relative path safely & blocks external/unsafe URLs
        await vm.openTreeNode(mdNode)
        #expect(vm.previewFile?.path == "docs/spec.md")

        let loadedInline = await vm.loadInlineMarkdownMedia(rawSource: "assets/arch.png", altText: "Arch")
        if case let .loaded(media) = loadedInline {
            #expect(media.kind == .image)
            #expect(media.title == "Arch")
            #expect(media.data == pngBytes)
        } else {
            Issue.record("Expected inline relative PNG to load cleanly")
        }

        // Cached second load should not issue a duplicate download
        let downloadsAfterFirstInline = await api.downloadedPaths.count
        let cachedInline = await vm.loadInlineMarkdownMedia(rawSource: "assets/arch.png", altText: "Arch")
        if case .loaded = cachedInline {
            #expect(await api.downloadedPaths.count == downloadsAfterFirstInline)
        } else {
            Issue.record("Expected cached inline PNG load")
        }

        // Blocked targets must never trigger downloads
        let blockedRefs = [
            "https://evil.example.net/tracker.png",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "../../etc/passwd",
            "evil.svg",
        ]
        for ref in blockedRefs {
            let outcome = await vm.loadInlineMarkdownMedia(rawSource: ref, altText: "Bad")
            #expect(outcome == .blocked, "Expected \(ref) to be blocked")
        }
        #expect(await api.downloadedPaths.count == downloadsAfterFirstInline)

        // navigateUp clears previewMedia cleanly
        _ = await vm.navigateUp()
        #expect(vm.pane == .tree)
        #expect(vm.previewMedia == nil)
        #expect(vm.previewFile == nil)
    }

    @MainActor
    @Test("Offline search fallback immediately serves local FTS5 results when offline or on network failure with calm banner state")
    func offlineFTS5SearchFallbackAndScopedFiltering() async {
        @MainActor
        final class OfflineSearchQueryRecorder {
            var queries: [String] = []
        }

        let api = MockSpacesAPIClient()
        let cache = MockSpacesCache()

        let engSpace = SpaceSummary(id: "sp1", slug: "eng", name: "工程知识库", fileCount: 8)
        let opsSpace = SpaceSummary(id: "sp2", slug: "ops", name: "运维手册", fileCount: 4)
        await api.configure(spaces: [engSpace, opsSpace])
        await api.setSearchFailure(FDBAppError.networkUnavailable())

        let recorder = OfflineSearchQueryRecorder()
        let localIndex: [SpaceSearchHit] = [
            SpaceSearchHit(
                id: "fts_1",
                spaceSlug: "eng",
                path: "docs/offline-sync.md",
                title: "离线同步架构说明",
                snippet: "SQLite WAL 与幂等草稿队列设计"
            ),
            SpaceSearchHit(
                id: "fts_2",
                spaceSlug: "ops",
                path: "runbooks/offline-drill.md",
                title: "离线容灾演练",
                snippet: "断网应急恢复流程"
            ),
        ]

        let vm = SpacesViewModel(
            endpoint: endpoint,
            apiClient: api,
            offlineCacheStore: cache,
            offlineSearch: { query in
                recorder.queries.append(query)
                return localIndex.filter { $0.title.contains(query) || $0.snippet.contains(query) }
            }
        )
        await vm.loadSpaces()
        #expect(vm.isOffline == false)

        // 1. Network drops during global search -> automatically falls back to offlineSearch with zero error
        vm.searchQuery = "离线"
        await vm.submitSearch()
        #expect(await api.searchCallCount == 1)
        #expect(recorder.queries == ["离线"])
        #expect(vm.pane == .search)
        #expect(vm.isOffline == true)
        #expect(vm.isShowingOfflineSearchResults == true)
        #expect(vm.error == nil)
        #expect(vm.searchHits.count == 2)

        // 2. Subsequent search while already `isOffline == true` serves `<1ms` local FTS5 directly (0 network calls)
        //    and respects activeSpace scope filtering!
        vm.activeSpace = engSpace
        vm.searchQuery = "离线"
        await vm.submitSearch()
        #expect(await api.searchCallCount == 1)
        #expect(recorder.queries == ["离线", "离线"])
        #expect(vm.isShowingOfflineSearchResults == true)
        #expect(vm.error == nil)
        #expect(vm.searchHits.map(\.id) == ["fts_1"])

        // 3. When network recovers on retry/online search, clears offline indicator cleanly
        vm.isOffline = false
        await api.setSearchSuccess([
            SearchHit(id: "live_1", spaceSlug: "eng", path: "docs/live.md", title: "实时在线文档", snippet: "最新更新"),
        ])
        vm.searchQuery = "实时"
        await vm.submitSearch()
        #expect(vm.isOffline == false)
        #expect(vm.isShowingOfflineSearchResults == false)
        #expect(vm.searchHits.map(\.id) == ["live_1"])
    }
}
