package com.fdbase.mobile.feature.spaces

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorCause
import com.fdbase.mobile.core.common.HumanErrorPresenter
import com.fdbase.mobile.core.database.OfflineCacheStore
import com.fdbase.mobile.core.database.OutboxMutation
import com.fdbase.mobile.core.model.ApprovalDecision
import com.fdbase.mobile.core.model.ApprovalItem
import com.fdbase.mobile.core.model.ApprovalTimelineEntry
import com.fdbase.mobile.core.model.BrandConfig
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ConversationSummary
import com.fdbase.mobile.core.model.DashboardOverview
import com.fdbase.mobile.core.model.FileTreeNode
import com.fdbase.mobile.core.model.FileTreeNodeKind
import com.fdbase.mobile.core.model.MobileFallbackMode
import com.fdbase.mobile.core.model.MobileFallbackPolicy
import com.fdbase.mobile.core.model.OidcProvider
import com.fdbase.mobile.core.model.PairCodePreview
import com.fdbase.mobile.core.model.SearchHit
import com.fdbase.mobile.core.model.ServerCapabilities
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.ShellAuthMe
import com.fdbase.mobile.core.model.ShellBootstrap
import com.fdbase.mobile.core.model.SpaceSummary
import com.fdbase.mobile.core.model.UiManifest
import com.fdbase.mobile.core.model.UiManifestSlot
import com.fdbase.mobile.core.model.UiManifestSlotMeta
import com.fdbase.mobile.core.network.ActiveAuthSession
import com.fdbase.mobile.core.network.ApprovalCountSummary
import com.fdbase.mobile.core.network.CachedResponse
import com.fdbase.mobile.core.network.CancelAgentRunResult
import com.fdbase.mobile.core.network.ConversationUnreadSummary
import com.fdbase.mobile.core.network.CreateAgentRunRequest
import com.fdbase.mobile.core.network.CreateConversationRequest
import com.fdbase.mobile.core.network.DecideApprovalResponse
import com.fdbase.mobile.core.network.DesktopExchangeRequest
import com.fdbase.mobile.core.network.FdbaseApiClient
import com.fdbase.mobile.core.network.GetAgentRunResult
import com.fdbase.mobile.core.network.HeadlessAgentRun
import com.fdbase.mobile.core.network.LoginRequest
import com.fdbase.mobile.core.network.LoginResponse
import com.fdbase.mobile.core.network.PairCodeRedeemRequest
import com.fdbase.mobile.core.network.PairCodeRedeemResponse
import com.fdbase.mobile.core.network.SendMessageRequest
import com.fdbase.mobile.core.network.SendMessageResult
import com.fdbase.mobile.core.network.ServerEndpoint
import com.fdbase.mobile.core.network.ServerHealthResponse
import com.fdbase.mobile.core.network.SpaceFileBinary
import com.fdbase.mobile.core.network.SpaceFileContent
import com.fdbase.mobile.core.network.StartAgentRunResult
import com.fdbase.mobile.core.network.TriggerConversationRunRequest
import com.fdbase.mobile.core.network.TriggerConversationRunResult
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

class SpacesViewModelTest {
    private val testDispatcher = StandardTestDispatcher()
    private val endpoint = ServerEndpoint(serverId = "srv_1", baseUrl = "https://spaces.example.com")

    @BeforeEach
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @AfterEach
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun `loadSpaces loads list and resolves desktop-only ui-manifest fallback summary cards`() = runTest {
        val api = FakeSpacesApiClient().apply {
            spacesList = listOf(SpaceSummary(id = "s1", slug = "finance", name = "财务资料库", fileCount = 12))
            manifest = UiManifest(
                slots = listOf(
                    UiManifestSlot(
                        id = "office_preview",
                        slot = "space.previewTab",
                        extension = "office.wopi",
                        title = "Office Editor",
                        renderTier = "l2_iframe",
                        entryUrl = "/ext/office/preview.html",
                        meta = UiManifestSlotMeta(
                            platforms = listOf("desktop"),
                            mobileFallback = MobileFallbackPolicy(
                                mode = MobileFallbackMode.SUMMARY_CARD,
                                titleZh = "复杂文档编辑",
                                hintZh = "请在桌面端打开编辑",
                            ),
                        ),
                    ),
                ),
            )
        }
        val cache = FakeSpacesCacheStore()
        val vm = SpacesViewModel(endpoint, api, cache)

        vm.loadSpaces()
        advanceUntilIdle()

        assertEquals(1, vm.uiState.value.spaces.size)
        assertEquals(1, vm.uiState.value.fallbackCards.size)
        assertEquals("office_preview", vm.uiState.value.fallbackCards.single().slot.id)
        assertEquals(1, cache.readSpaces(endpoint.serverId).size)
    }

    @Test
    fun `tree drill-down and file preview navigate cleanly up and down`() = runTest {
        val financeSpace = SpaceSummary(id = "s1", slug = "finance", name = "财务资料库")
        val docsDir = FileTreeNode(path = "reports", name = "reports", kind = FileTreeNodeKind.DIRECTORY)
        val q4File = FileTreeNode(path = "reports/q4.md", name = "q4.md", kind = FileTreeNodeKind.FILE, sizeBytes = 2048)

        val api = FakeSpacesApiClient().apply {
            spacesList = listOf(financeSpace)
            treeByPath[""] = listOf(docsDir)
            treeByPath["reports"] = listOf(q4File)
            fileByPath["reports/q4.md"] = SpaceFileContent(
                path = "reports/q4.md",
                name = "q4.md",
                content = "# Q4 季度报告\n收入增长 20%",
                sizeBytes = 2048,
            )
        }
        val vm = SpacesViewModel(endpoint, api, FakeSpacesCacheStore())

        vm.loadSpaces()
        advanceUntilIdle()

        vm.openSpace(financeSpace)
        advanceUntilIdle()
        assertEquals(SpacesPane.TREE, vm.uiState.value.pane)
        assertEquals(listOf(docsDir), vm.uiState.value.treeNodes)

        vm.openTreeNode(docsDir)
        advanceUntilIdle()
        assertEquals("reports", vm.uiState.value.currentPath)
        assertEquals(listOf(q4File), vm.uiState.value.treeNodes)

        vm.openTreeNode(q4File)
        advanceUntilIdle()
        assertEquals(SpacesPane.FILE_PREVIEW, vm.uiState.value.pane)
        assertTrue(vm.uiState.value.previewFile?.content.orEmpty().contains("Q4 季度报告"))

        // Navigate back up: FILE_PREVIEW -> TREE(reports) -> TREE("") -> LIST
        assertTrue(vm.navigateUp())
        assertEquals(SpacesPane.TREE, vm.uiState.value.pane)
        assertTrue(vm.navigateUp())
        advanceUntilIdle()
        assertEquals("", vm.uiState.value.currentPath)
        assertTrue(vm.navigateUp())
        assertEquals(SpacesPane.LIST, vm.uiState.value.pane)
        assertFalse(vm.navigateUp())
    }

    @Test
    fun `submitSearch queries backend and displays hits`() = runTest {
        val api = FakeSpacesApiClient().apply {
            searchHits = listOf(
                SearchHit(
                    id = "h1",
                    spaceSlug = "finance",
                    path = "reports/q4.md",
                    title = "Q4 季度报告",
                    snippet = "收入增长 20%",
                ),
            )
        }
        val vm = SpacesViewModel(endpoint, api, FakeSpacesCacheStore())

        vm.onSearchQueryChanged("季度报告")
        vm.submitSearch()
        advanceUntilIdle()

        assertEquals(SpacesPane.SEARCH, vm.uiState.value.pane)
        assertEquals(1, vm.uiState.value.searchHits.size)
        assertEquals("Q4 季度报告", vm.uiState.value.searchHits.single().title)
    }

    @Test
    fun `retryCurrentPane dispatches reload matching active pane`() = runTest {
        val financeSpace = SpaceSummary(id = "s1", slug = "finance", name = "财务资料库")
        val q4File = FileTreeNode(path = "q4.md", name = "q4.md", kind = FileTreeNodeKind.FILE, sizeBytes = 512)
        val api = FakeSpacesApiClient().apply {
            spacesList = listOf(financeSpace)
            treeByPath[""] = listOf(q4File)
            fileByPath["q4.md"] = SpaceFileContent(path = "q4.md", name = "q4.md", content = "ok", sizeBytes = 2)
            searchHits = listOf(SearchHit(id = "h1", spaceSlug = "finance", path = "q4.md", title = "Q4", snippet = "ok"))
        }
        val vm = SpacesViewModel(endpoint, api, FakeSpacesCacheStore())

        // LIST pane
        vm.retryCurrentPane()
        advanceUntilIdle()
        assertEquals(1, api.listSpacesCalls)

        // TREE pane
        vm.openSpace(financeSpace)
        advanceUntilIdle()
        val treeBefore = api.fetchTreeCalls
        vm.retryCurrentPane()
        advanceUntilIdle()
        assertEquals(treeBefore + 1, api.fetchTreeCalls)

        // FILE_PREVIEW pane
        vm.openTreeNode(q4File)
        advanceUntilIdle()
        val fileBefore = api.fetchFileCalls
        vm.retryCurrentPane()
        advanceUntilIdle()
        assertEquals(fileBefore + 1, api.fetchFileCalls)

        // SEARCH pane
        vm.onSearchQueryChanged("Q4")
        vm.submitSearch()
        advanceUntilIdle()
        val searchBefore = api.searchCalls
        vm.retryCurrentPane()
        advanceUntilIdle()
        assertEquals(searchBefore + 1, api.searchCalls)
    }

    @Test
    fun `markdown preview detects extensions and mime, toggles raw mode, and filters unsafe links`() = runTest(testDispatcher) {
        assertTrue(SpaceFilePreviewSupport.isMarkdownFile("README.MD"))
        assertTrue(SpaceFilePreviewSupport.isMarkdownFile("notes/spec.markdown"))
        assertTrue(SpaceFilePreviewSupport.isMarkdownFile("notes/doc", "text/markdown; charset=utf-8"))
        assertFalse(SpaceFilePreviewSupport.isMarkdownFile("notes/code.kt", "text/plain"))

        val safeHttps = "${endpoint.baseUrl}/guide"
        val safeDeepLink = "fdb://spaces/engineering"
        val jsScheme = "javascript:" + "void(0)"
        val dataScheme = "data:" + "text/plain,abc"
        val fileScheme = "file:" + "//tmp/sample"
        val httpScheme = "http:" + "//example.invalid"

        assertEquals(
            SafeMarkdownLinkAction.OpenExternal(safeHttps),
            SpaceFilePreviewSupport.classifyMarkdownLink(safeHttps),
        )
        assertEquals(
            SafeMarkdownLinkAction.OpenDeepLink(safeDeepLink),
            SpaceFilePreviewSupport.classifyMarkdownLink(safeDeepLink),
        )
        assertEquals(SafeMarkdownLinkAction.Blocked, SpaceFilePreviewSupport.classifyMarkdownLink(jsScheme))
        assertEquals(SafeMarkdownLinkAction.Blocked, SpaceFilePreviewSupport.classifyMarkdownLink(dataScheme))
        assertEquals(SafeMarkdownLinkAction.Blocked, SpaceFilePreviewSupport.classifyMarkdownLink(fileScheme))
        assertEquals(SafeMarkdownLinkAction.Blocked, SpaceFilePreviewSupport.classifyMarkdownLink(httpScheme))

        val space = SpaceSummary(id = "s1", slug = "docs", name = "文档")
        val mdNode = FileTreeNode(path = "guide.markdown", name = "guide.markdown", kind = FileTreeNodeKind.FILE, sizeBytes = 128)
        val api = FakeSpacesApiClient().apply {
            spacesList = listOf(space)
            treeByPath[""] = listOf(mdNode)
            fileByPath["guide.markdown"] = SpaceFileContent(
                path = "guide.markdown",
                name = "guide.markdown",
                content = "# Title\n[Docs]($safeHttps)",
                mimeType = "text/markdown",
                sizeBytes = 128,
            )
        }
        val vm = SpacesViewModel(endpoint, api, FakeSpacesCacheStore())
        vm.openSpace(space)
        advanceUntilIdle()
        vm.openTreeNode(mdNode)
        advanceUntilIdle()

        assertEquals(SpacePreviewMediaKind.MARKDOWN, vm.uiState.value.previewMediaKind)
        assertEquals(MarkdownPreviewMode.RENDERED, vm.uiState.value.markdownPreviewMode)

        vm.setMarkdownPreviewMode(MarkdownPreviewMode.RAW)
        assertEquals(MarkdownPreviewMode.RAW, vm.uiState.value.markdownPreviewMode)

        vm.setMarkdownPreviewMode(MarkdownPreviewMode.RENDERED)
        assertEquals(MarkdownPreviewMode.RENDERED, vm.uiState.value.markdownPreviewMode)

        val collectedEffects = mutableListOf<SpacesEffect>()
        val job = backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) {
            vm.effects.collect { collectedEffects.add(it) }
        }
        vm.onMarkdownLinkClick(jsScheme)
        vm.onMarkdownLinkClick(dataScheme)
        vm.onMarkdownLinkClick(fileScheme)
        vm.onMarkdownLinkClick(safeHttps)
        vm.onMarkdownLinkClick("fdb://chat/conv_1")
        advanceUntilIdle()
        job.cancel()

        assertEquals(
            listOf(
                SpacesEffect.OpenExternalUrl(safeHttps),
                SpacesEffect.OpenDeepLink("fdb://chat/conv_1"),
            ),
            collectedEffects,
        )
    }

    @Test
    fun `image and pdf previews use binary download, propagate 413 errors, and release state on navigateUp`() = runTest {
        assertEquals(SpacePreviewMediaKind.IMAGE, SpaceFilePreviewSupport.classifyMediaKind("photo.WEBP"))
        assertEquals(SpacePreviewMediaKind.IMAGE, SpaceFilePreviewSupport.classifyMediaKind("blob", "image/jpeg"))
        assertEquals(SpacePreviewMediaKind.PDF, SpaceFilePreviewSupport.classifyMediaKind("contract.PDF"))
        assertEquals(SpacePreviewMediaKind.PDF, SpaceFilePreviewSupport.classifyMediaKind("doc", "application/pdf"))
        assertEquals(1, SpaceFilePreviewSupport.computeInSampleSize(1024, 768, maxDimensionPx = 2048))
        assertEquals(2, SpaceFilePreviewSupport.computeInSampleSize(4000, 3000, maxDimensionPx = 2048))
        assertEquals(4, SpaceFilePreviewSupport.computeInSampleSize(8000, 6000, maxDimensionPx = 2048))

        val space = SpaceSummary(id = "s2", slug = "design", name = "设计")
        val imgNode = FileTreeNode(path = "assets/arch.png", name = "arch.png", kind = FileTreeNodeKind.FILE, sizeBytes = 4096)
        val pdfNode = FileTreeNode(path = "specs/oversized.pdf", name = "oversized.pdf", kind = FileTreeNodeKind.FILE, sizeBytes = 15_000_000)
        val api = FakeSpacesApiClient().apply {
            spacesList = listOf(space)
            treeByPath[""] = listOf(imgNode, pdfNode)
            binaryByPath["assets/arch.png"] = AppResult.Success(
                SpaceFileBinary(
                    path = "assets/arch.png",
                    name = "arch.png",
                    bytes = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47),
                    mimeType = "image/png",
                    sizeBytes = 4L,
                ),
            )
            binaryByPath["specs/oversized.pdf"] = AppResult.Failure(
                HumanErrorPresenter.present(ErrorCause.HttpStatus(413)),
            )
        }
        val vm = SpacesViewModel(endpoint, api, FakeSpacesCacheStore())
        vm.openSpace(space)
        advanceUntilIdle()

        vm.openTreeNode(imgNode)
        advanceUntilIdle()
        assertEquals(SpacesPane.FILE_PREVIEW, vm.uiState.value.pane)
        assertEquals(SpacePreviewMediaKind.IMAGE, vm.uiState.value.previewMediaKind)
        assertEquals(4L, vm.uiState.value.previewBinaryFile?.sizeBytes)
        assertEquals(1, api.fetchBinaryCalls)
        assertEquals(0, api.fetchFileCalls)

        assertTrue(vm.navigateUp())
        assertEquals(SpacesPane.TREE, vm.uiState.value.pane)
        assertEquals(null, vm.uiState.value.previewBinaryFile)

        vm.openTreeNode(pdfNode)
        advanceUntilIdle()
        assertEquals(SpacesPane.FILE_PREVIEW, vm.uiState.value.pane)
        assertEquals(SpacePreviewMediaKind.PDF, vm.uiState.value.previewMediaKind)
        assertEquals(null, vm.uiState.value.previewBinaryFile)
        assertTrue(vm.uiState.value.error != null)
    }

    @Test
    fun `search to preview and navigateUp returns to SEARCH with query and hits intact`() = runTest {
        val financeSpace = SpaceSummary(id = "s1", slug = "finance", name = "财务资料库")
        val hit = SearchHit(
            id = "h1",
            spaceSlug = "finance",
            path = "reports/q4.md",
            title = "Q4 季度报告",
            snippet = "收入增长 20%",
        )
        val api = FakeSpacesApiClient().apply {
            spacesList = listOf(financeSpace)
            searchHits = listOf(hit)
            fileByPath["reports/q4.md"] = SpaceFileContent(
                path = "reports/q4.md",
                name = "q4.md",
                content = "# Q4",
                sizeBytes = 4,
            )
        }
        val vm = SpacesViewModel(endpoint, api, FakeSpacesCacheStore())
        vm.loadSpaces()
        advanceUntilIdle()

        vm.onSearchQueryChanged("季度报告")
        vm.submitSearch()
        advanceUntilIdle()
        assertEquals(SpacesPane.SEARCH, vm.uiState.value.pane)
        assertEquals(1, vm.uiState.value.searchHits.size)

        vm.openSearchHit(hit)
        advanceUntilIdle()
        assertEquals(SpacesPane.FILE_PREVIEW, vm.uiState.value.pane)

        // Back from preview opened via search returns directly to SEARCH with query & hits intact
        assertTrue(vm.navigateUp())
        assertEquals(SpacesPane.SEARCH, vm.uiState.value.pane)
        assertEquals("季度报告", vm.uiState.value.searchQuery)
        assertEquals(1, vm.uiState.value.searchHits.size)

        // Next back from SEARCH returns to LIST (not an empty TREE)
        assertTrue(vm.navigateUp())
        assertEquals(SpacesPane.LIST, vm.uiState.value.pane)
    }
}

private class FakeSpacesCacheStore : OfflineCacheStore {
    private val spaces = mutableMapOf<String, List<SpaceSummary>>()

    override suspend fun clearServerCache(serverId: String) = Unit
    override suspend fun upsertServerProfile(profile: ServerProfile) = Unit
    override suspend fun listServerProfiles(): List<ServerProfile> = emptyList()
    override suspend fun getActiveServerProfile(): ServerProfile? = null
    override suspend fun setActiveServer(serverId: String) = Unit
    override suspend fun removeServerProfile(serverId: String) = Unit
    override suspend fun cacheSpaces(serverId: String, spaces: List<SpaceSummary>) { this.spaces[serverId] = spaces }
    override suspend fun readSpaces(serverId: String): List<SpaceSummary> = spaces[serverId].orEmpty()
    override fun observeSpaces(serverId: String): Flow<List<SpaceSummary>> = emptyFlow()
    override suspend fun cacheConversations(serverId: String, conversations: List<ConversationSummary>) = Unit
    override suspend fun readConversations(serverId: String): List<ConversationSummary> = emptyList()
    override fun observeConversations(serverId: String): Flow<List<ConversationSummary>> = emptyFlow()
    override suspend fun cacheMessages(serverId: String, conversationId: String, messages: List<ChatMessage>) = Unit
    override suspend fun readMessages(serverId: String, conversationId: String): List<ChatMessage> = emptyList()
    override fun observeMessages(serverId: String, conversationId: String): Flow<List<ChatMessage>> = emptyFlow()
    override suspend fun cacheApprovals(serverId: String, approvals: List<ApprovalItem>) = Unit
    override suspend fun readApprovals(serverId: String): List<ApprovalItem> = emptyList()
    override fun observeApprovals(serverId: String): Flow<List<ApprovalItem>> = emptyFlow()
    override suspend fun cacheBrand(serverId: String, brand: BrandConfig, etag: String?) = Unit
    override suspend fun readBrand(serverId: String): BrandConfig? = null
    override suspend fun enqueueOutboxMutation(mutation: OutboxMutation) = Unit
    override suspend fun listPendingOutboxMutations(serverId: String): List<OutboxMutation> = emptyList()
    override suspend fun recordOutboxFailure(idempotencyKey: String, lastError: String?) = Unit
    override suspend fun removeOutboxMutation(idempotencyKey: String) = Unit
}

private class FakeSpacesApiClient : FdbaseApiClient {
    var spacesList: List<SpaceSummary> = emptyList()
    var manifest: UiManifest = UiManifest()
    val treeByPath = mutableMapOf<String, List<FileTreeNode>>()
    val fileByPath = mutableMapOf<String, SpaceFileContent>()
    val binaryByPath = mutableMapOf<String, AppResult<SpaceFileBinary>>()
    var searchHits: List<SearchHit> = emptyList()
    var listSpacesCalls: Int = 0
    var fetchTreeCalls: Int = 0
    var fetchFileCalls: Int = 0
    var fetchBinaryCalls: Int = 0
    var searchCalls: Int = 0

    override suspend fun fetchCapabilities(baseUrl: String): AppResult<ServerCapabilities> = AppResult.Success(ServerCapabilities())
    override suspend fun fetchHealth(baseUrl: String): AppResult<ServerHealthResponse> = AppResult.Success(ServerHealthResponse())
    override suspend fun fetchCapabilitiesWithEtag(baseUrl: String, ifNoneMatch: String?): AppResult<CachedResponse<ServerCapabilities>> =
        AppResult.Success(CachedResponse(ServerCapabilities(), null, false))
    override suspend fun fetchShellBootstrap(endpoint: ServerEndpoint, ifNoneMatch: String?): AppResult<CachedResponse<ShellBootstrap>> =
        AppResult.Success(CachedResponse(ShellBootstrap(), null, false))
    override suspend fun fetchBrand(endpoint: ServerEndpoint): AppResult<BrandConfig> = AppResult.Success(BrandConfig())
    override suspend fun login(endpoint: ServerEndpoint, request: LoginRequest): AppResult<LoginResponse> = AppResult.Success(LoginResponse())
    override suspend fun fetchAuthMe(endpoint: ServerEndpoint): AppResult<ShellAuthMe> =
        AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
    override suspend fun listAuthSessions(endpoint: ServerEndpoint): AppResult<List<ActiveAuthSession>> = AppResult.Success(emptyList())
    override suspend fun revokeAuthSession(endpoint: ServerEndpoint, sessionId: String): AppResult<Boolean> = AppResult.Success(true)
    override suspend fun logout(endpoint: ServerEndpoint): AppResult<Boolean> = AppResult.Success(true)
    override suspend fun previewPairCode(baseUrl: String, code: String): AppResult<PairCodePreview> =
        AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
    override suspend fun redeemPairCode(baseUrl: String, request: PairCodeRedeemRequest): AppResult<PairCodeRedeemResponse> =
        AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
    override suspend fun listOidcProviders(baseUrl: String): AppResult<List<OidcProvider>> = AppResult.Success(emptyList())
    override suspend fun exchangeDesktopOidcCode(baseUrl: String, request: DesktopExchangeRequest): AppResult<LoginResponse> =
        AppResult.Success(LoginResponse())
    override suspend fun listSpaces(endpoint: ServerEndpoint): AppResult<List<SpaceSummary>> {
        listSpacesCalls++
        return AppResult.Success(spacesList)
    }
    override suspend fun fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?): AppResult<List<FileTreeNode>> {
        fetchTreeCalls++
        return AppResult.Success(treeByPath[path.orEmpty()].orEmpty())
    }
    override suspend fun fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String): AppResult<SpaceFileContent> {
        fetchFileCalls++
        return fileByPath[path]?.let { AppResult.Success(it) }
            ?: AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
    }
    override suspend fun fetchSpaceFileBytes(endpoint: ServerEndpoint, spaceSlug: String, path: String, maxBytes: Int): AppResult<SpaceFileBinary> {
        fetchBinaryCalls++
        return binaryByPath[path]
            ?: AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
    }
    override suspend fun search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?): AppResult<List<SearchHit>> {
        searchCalls++
        return AppResult.Success(searchHits)
    }
    override suspend fun listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?): AppResult<List<ConversationSummary>> =
        AppResult.Success(emptyList())
    override suspend fun createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest): AppResult<ConversationSummary> =
        AppResult.Success(ConversationSummary(id = "c1", title = "新对话"))
    override suspend fun fetchUnreadSummary(endpoint: ServerEndpoint, spaceSlug: String?): AppResult<ConversationUnreadSummary> =
        AppResult.Success(ConversationUnreadSummary())
    override suspend fun listMessages(endpoint: ServerEndpoint, conversationId: String, afterSeq: Long?, limit: Int?): AppResult<List<ChatMessage>> =
        AppResult.Success(emptyList())
    override suspend fun sendMessage(endpoint: ServerEndpoint, conversationId: String, request: SendMessageRequest): AppResult<SendMessageResult> =
        AppResult.Success(SendMessageResult())
    override suspend fun triggerConversationRun(endpoint: ServerEndpoint, conversationId: String, request: TriggerConversationRunRequest): AppResult<TriggerConversationRunResult> =
        AppResult.Success(TriggerConversationRunResult())
    override suspend fun stopConversation(endpoint: ServerEndpoint, conversationId: String): AppResult<Boolean> = AppResult.Success(true)
    override suspend fun markConversationRead(endpoint: ServerEndpoint, conversationId: String, lastReadSeq: Long): AppResult<Boolean> =
        AppResult.Success(true)
    override suspend fun createAgentRun(endpoint: ServerEndpoint, request: CreateAgentRunRequest): AppResult<StartAgentRunResult> =
        AppResult.Success(StartAgentRunResult(run = HeadlessAgentRun(id = "run_1", status = "queued")))
    override suspend fun listAgentRuns(endpoint: ServerEndpoint, spaceSlug: String?, conversationId: String?, status: String?, limit: Int?, offset: Int?): AppResult<List<HeadlessAgentRun>> =
        AppResult.Success(emptyList())
    override suspend fun getAgentRun(endpoint: ServerEndpoint, runId: String): AppResult<GetAgentRunResult> =
        AppResult.Success(GetAgentRunResult(run = HeadlessAgentRun(id = runId, status = "completed")))
    override suspend fun cancelAgentRun(endpoint: ServerEndpoint, runId: String, reason: String?): AppResult<CancelAgentRunResult> =
        AppResult.Success(CancelAgentRunResult(canceled = true))
    override suspend fun listApprovals(endpoint: ServerEndpoint, status: String?, spaceSlug: String?, limit: Int?, offset: Int?): AppResult<List<ApprovalItem>> =
        AppResult.Success(emptyList())
    override suspend fun fetchApprovalCount(endpoint: ServerEndpoint, status: String?, spaceSlug: String?): AppResult<ApprovalCountSummary> =
        AppResult.Success(ApprovalCountSummary())
    override suspend fun fetchApproval(endpoint: ServerEndpoint, approvalId: String): AppResult<ApprovalItem> =
        AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
    override suspend fun fetchApprovalTimeline(endpoint: ServerEndpoint, approvalId: String): AppResult<List<ApprovalTimelineEntry>> =
        AppResult.Success(emptyList())
    override suspend fun decideApproval(endpoint: ServerEndpoint, approvalId: String, decision: ApprovalDecision, idempotencyKey: String): AppResult<DecideApprovalResponse> =
        AppResult.Success(DecideApprovalResponse())
    override suspend fun fetchDashboardOverview(endpoint: ServerEndpoint, days: Int?, spaceSlug: String?): AppResult<DashboardOverview> =
        AppResult.Success(DashboardOverview())
    override suspend fun fetchUiManifest(endpoint: ServerEndpoint): AppResult<UiManifest> = AppResult.Success(manifest)
    override suspend fun invokeExtensionRoute(endpoint: ServerEndpoint, slug: String, path: String, method: String, queryParams: Map<String, String>, bodyJson: String?, idempotencyKey: String?, extraHeaders: Map<String, String>): AppResult<String> =
        AppResult.Success("{}")
}
