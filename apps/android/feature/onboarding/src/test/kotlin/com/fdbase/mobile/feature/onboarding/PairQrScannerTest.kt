package com.fdbase.mobile.feature.onboarding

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
import com.fdbase.mobile.core.model.OidcProvider
import com.fdbase.mobile.core.model.OrgSummary
import com.fdbase.mobile.core.model.PairCodePreview
import com.fdbase.mobile.core.model.PairCodeRedeemResult
import com.fdbase.mobile.core.model.SearchHit
import com.fdbase.mobile.core.model.ServerCapabilities
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.ShellAuthMe
import com.fdbase.mobile.core.model.ShellBootstrap
import com.fdbase.mobile.core.model.SpaceSummary
import com.fdbase.mobile.core.model.UiManifest
import com.fdbase.mobile.core.model.UserProfile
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
import com.fdbase.mobile.core.network.SpaceFileContent
import com.fdbase.mobile.core.network.StartAgentRunResult
import com.fdbase.mobile.core.network.TriggerConversationRunRequest
import com.fdbase.mobile.core.network.TriggerConversationRunResult
import com.fdbase.mobile.core.security.CredentialVault
import com.fdbase.mobile.core.security.OidcPkceSession
import com.fdbase.mobile.core.security.ServerCredentials
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.net.URLEncoder
import java.nio.ByteBuffer
import java.nio.charset.StandardCharsets

class PairQrScannerTest {
    private val testDispatcher = StandardTestDispatcher()
    private val decoder = ZxingQrCodeFrameDecoder()

    @BeforeEach
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @AfterEach
    fun tearDown() {
        Dispatchers.resetMain()
    }

    private fun buildUri(scheme: String, host: String, pathAndQuery: String = ""): String =
        scheme + ":" + "//" + host + pathAndQuery

    @Test
    fun `zxing decoder decodes real generated QR frame and validates fdb pair URI`() {
        val origin = buildUri("https", "team.example.com")
        val encodedOrigin = URLEncoder.encode(origin, StandardCharsets.UTF_8.name())
        val payload = buildUri("fdb", "pair", "?origin=$encodedOrigin&code=PAIR_QR_998877")
        val size = 240
        val luminance = renderQrToLuminance(payload, size)

        val decoded = decoder.decodeLuminance(luminance, size, size)
        assertEquals(payload, decoded)

        val outcome = PairQrPayloadValidator.parseAndValidate(decoded.orEmpty())
        assertTrue(outcome is PairQrScanOutcome.ValidPair)
        val valid = outcome as PairQrScanOutcome.ValidPair
        assertEquals(origin, valid.origin)
        assertEquals("PAIR_QR_998877", valid.code)
    }

    @Test
    fun `zxing decoder returns null on blank frame`() {
        val blank = ByteArray(120 * 120) { 0xFF.toByte() }
        assertNull(decoder.decodeLuminance(blank, 120, 120))
    }

    @Test
    fun `extractYPlaneLuminance handles padded rowStride cleanly`() {
        val width = 4
        val height = 2
        val rowStride = 6
        val raw = byteArrayOf(
            1, 2, 3, 4, 99, 99,
            5, 6, 7, 8, 99, 99,
        )
        val extracted = extractYPlaneLuminance(
            buffer = ByteBuffer.wrap(raw),
            width = width,
            height = height,
            rowStride = rowStride,
            pixelStride = 1,
        )
        assertEquals(listOf<Byte>(1, 2, 3, 4, 5, 6, 7, 8), extracted.toList())
    }

    @Test
    fun `validator rejects non-pair schemes, insecure http origins, and malformed codes`() {
        val insecureOrigin = URLEncoder.encode(buildUri("http", "team.example.com"), StandardCharsets.UTF_8.name())
        val validOrigin = URLEncoder.encode(buildUri("https", "team.example.com"), StandardCharsets.UTF_8.name())

        val cases = listOf(
            "javascript" + ":alert(1)",
            buildUri("https", "team.example.com", "/pair?code=PAIR_123456"),
            buildUri("fdb", "hub"),
            buildUri("fdb", "pair", "?origin=$insecureOrigin&code=PAIR_123456"),
            buildUri("fdb", "pair", "?origin=$validOrigin&code=bad"),
            buildUri("fdb", "pair", "?origin=$validOrigin"),
            "",
        )

        for (raw in cases) {
            val outcome = PairQrPayloadValidator.parseAndValidate(raw, allowDebugLoopbackHttp = false)
            assertTrue(outcome is PairQrScanOutcome.InvalidPairLink, "Expected rejection for: $raw")
        }
    }

    @Test
    fun `scanned pair QR triggers preview ONLY and never auto-redeems before explicit confirm`() = runTest {
        val origin = buildUri("https", "workspace.example.com")
        val encodedOrigin = URLEncoder.encode(origin, StandardCharsets.UTF_8.name())
        val payload = buildUri("fdb", "pair", "?origin=$encodedOrigin&code=SCAN_PAIR_4455")
        val luminance = renderQrToLuminance(payload, 240)

        val decoded = requireNotNull(decoder.decodeLuminance(luminance, 240, 240))
        val valid = PairQrPayloadValidator.parseAndValidate(decoded) as PairQrScanOutcome.ValidPair

        val api = QrTestApiClient(origin = origin)
        val vault = QrTestVault()
        val cache = QrTestCache()
        val vm = OnboardingViewModel(
            apiClient = api,
            credentialVault = vault,
            offlineCacheStore = cache,
            deviceIdProvider = { "qr-device-01" },
        )

        vm.handlePairDeepLink(origin = valid.origin, code = valid.code)
        advanceUntilIdle()

        assertEquals(1, api.previewCalls)
        assertEquals(0, api.redeemCalls)
        assertNotNull(vm.uiState.value.pairConfirmation)
        assertEquals("扫码工作区", vm.uiState.value.pairConfirmation?.preview?.orgName)

        vm.confirmPairRedeem()
        advanceUntilIdle()

        assertEquals(1, api.redeemCalls)
        assertEquals(false, api.lastRedeemRequest?.enrollNode)
        assertNull(vm.uiState.value.pairConfirmation)
    }

    @Test
    fun `camera bind guard unbinds instead of binding when disposed or executor already shut down`() {
        val guard = CameraXBindGuard()
        var bindCalls = 0
        var unbindCalls = 0

        // Disposed before future completes -> must unbind and skip bind
        guard.markDisposed()
        val boundAfterDispose = guard.onProviderReady(
            isExecutorShutdown = false,
            getProvider = { "provider_1" },
            unbind = { unbindCalls++ },
            bind = { bindCalls++ },
        )
        assertEquals(false, boundAfterDispose)
        assertEquals(0, bindCalls)
        assertEquals(1, unbindCalls)

        // Executor shut down before future completes -> must unbind and skip bind
        val guard2 = CameraXBindGuard()
        val boundAfterShutdown = guard2.onProviderReady(
            isExecutorShutdown = true,
            getProvider = { "provider_2" },
            unbind = { unbindCalls++ },
            bind = { bindCalls++ },
        )
        assertEquals(false, boundAfterShutdown)
        assertEquals(0, bindCalls)
        assertEquals(2, unbindCalls)

        // Active guard + running executor -> binds normally
        val boundWhenActive = guard2.onProviderReady(
            isExecutorShutdown = false,
            getProvider = { "provider_3" },
            unbind = { unbindCalls++ },
            bind = { bindCalls++ },
        )
        assertTrue(boundWhenActive)
        assertEquals(1, bindCalls)
    }

    private fun renderQrToLuminance(content: String, size: Int): ByteArray {
        val matrix = QRCodeWriter().encode(content, BarcodeFormat.QR_CODE, size, size)
        val out = ByteArray(size * size)
        for (y in 0 until size) {
            val rowOffset = y * size
            for (x in 0 until size) {
                out[rowOffset + x] = if (matrix.get(x, y)) 0x10.toByte() else 0xF0.toByte()
            }
        }
        return out
    }
}

private class QrTestVault : CredentialVault {
    private val map = linkedMapOf<String, ServerCredentials>()
    override suspend fun saveCredentials(serverId: String, credentials: ServerCredentials) { map[serverId] = credentials }
    override suspend fun readCredentials(serverId: String): ServerCredentials? = map[serverId]
    override suspend fun saveBearerToken(serverId: String, token: String) = Unit
    override suspend fun readBearerToken(serverId: String): String? = map[serverId]?.bearerToken
    override suspend fun saveSessionCookie(serverId: String, cookie: String) = Unit
    override suspend fun readSessionCookie(serverId: String): String? = map[serverId]?.sessionCookie
    override suspend fun saveSpkiPins(serverId: String, pins: Set<String>) = Unit
    override suspend fun readSpkiPins(serverId: String): Set<String> = emptySet()
    override suspend fun clearServer(serverId: String) { map.remove(serverId) }
    override suspend fun savePendingOidcSession(session: OidcPkceSession) = Unit
    override suspend fun readPendingOidcSession(): OidcPkceSession? = null
    override suspend fun clearPendingOidcSession() = Unit
}

private class QrTestCache : OfflineCacheStore {
    private val servers = linkedMapOf<String, ServerProfile>()
    override suspend fun clearServerCache(serverId: String) = Unit
    override suspend fun upsertServerProfile(profile: ServerProfile) { servers[profile.id] = profile }
    override suspend fun listServerProfiles(): List<ServerProfile> = servers.values.toList()
    override suspend fun getActiveServerProfile(): ServerProfile? = servers.values.lastOrNull()
    override suspend fun setActiveServer(serverId: String) = Unit
    override suspend fun removeServerProfile(serverId: String) { servers.remove(serverId) }
    override suspend fun cacheSpaces(serverId: String, spaces: List<SpaceSummary>) = Unit
    override suspend fun readSpaces(serverId: String): List<SpaceSummary> = emptyList()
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

private class QrTestApiClient(private val origin: String) : FdbaseApiClient {
    var previewCalls: Int = 0
    var redeemCalls: Int = 0
    var lastRedeemRequest: PairCodeRedeemRequest? = null

    override suspend fun fetchCapabilities(baseUrl: String): AppResult<ServerCapabilities> =
        AppResult.Success(ServerCapabilities())
    override suspend fun fetchHealth(baseUrl: String): AppResult<ServerHealthResponse> =
        AppResult.Success(ServerHealthResponse())
    override suspend fun fetchCapabilitiesWithEtag(baseUrl: String, ifNoneMatch: String?): AppResult<CachedResponse<ServerCapabilities>> =
        AppResult.Success(CachedResponse(ServerCapabilities(), null, false))
    override suspend fun fetchShellBootstrap(endpoint: ServerEndpoint, ifNoneMatch: String?): AppResult<CachedResponse<ShellBootstrap>> =
        AppResult.Success(CachedResponse(ShellBootstrap(), null, false))
    override suspend fun fetchBrand(endpoint: ServerEndpoint): AppResult<BrandConfig> = AppResult.Success(BrandConfig())
    override suspend fun login(endpoint: ServerEndpoint, request: LoginRequest): AppResult<LoginResponse> =
        AppResult.Success(LoginResponse())
    override suspend fun fetchAuthMe(endpoint: ServerEndpoint): AppResult<ShellAuthMe> =
        AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
    override suspend fun listAuthSessions(endpoint: ServerEndpoint): AppResult<List<ActiveAuthSession>> = AppResult.Success(emptyList())
    override suspend fun revokeAuthSession(endpoint: ServerEndpoint, sessionId: String): AppResult<Boolean> = AppResult.Success(true)
    override suspend fun logout(endpoint: ServerEndpoint): AppResult<Boolean> = AppResult.Success(true)
    override suspend fun previewPairCode(baseUrl: String, code: String): AppResult<PairCodePreview> {
        previewCalls++
        return AppResult.Success(
            PairCodePreview(
                orgName = "扫码工作区",
                origin = origin,
                username = "alice",
                displayName = "Alice",
                expiresAt = "2026-12-26T23:59:59Z",
            ),
        )
    }
    override suspend fun redeemPairCode(baseUrl: String, request: PairCodeRedeemRequest): AppResult<PairCodeRedeemResponse> {
        redeemCalls++
        lastRedeemRequest = request
        return AppResult.Success(
            PairCodeRedeemResponse(
                result = PairCodeRedeemResult(
                    desktopToken = "fdb_qr_paired_token",
                    sessionId = "sess_qr",
                    user = UserProfile(id = "u1", username = "alice", displayName = "Alice"),
                    org = OrgSummary(id = "o1", name = "扫码工作区"),
                ),
            ),
        )
    }
    override suspend fun listOidcProviders(baseUrl: String): AppResult<List<OidcProvider>> = AppResult.Success(emptyList())
    override suspend fun exchangeDesktopOidcCode(baseUrl: String, request: DesktopExchangeRequest): AppResult<LoginResponse> =
        AppResult.Success(LoginResponse())
    override suspend fun listSpaces(endpoint: ServerEndpoint): AppResult<List<SpaceSummary>> = AppResult.Success(emptyList())
    override suspend fun fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?): AppResult<List<FileTreeNode>> =
        AppResult.Success(emptyList())
    override suspend fun fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String): AppResult<SpaceFileContent> =
        AppResult.Success(SpaceFileContent())
    override suspend fun search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?): AppResult<List<SearchHit>> =
        AppResult.Success(emptyList())
    override suspend fun listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?): AppResult<List<ConversationSummary>> =
        AppResult.Success(emptyList())
    override suspend fun createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest): AppResult<ConversationSummary> =
        AppResult.Success(ConversationSummary(id = "c1", title = "对话"))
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
        AppResult.Success(StartAgentRunResult(run = HeadlessAgentRun(id = "r1", status = "queued")))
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
    override suspend fun fetchUiManifest(endpoint: ServerEndpoint): AppResult<UiManifest> = AppResult.Success(UiManifest())
    override suspend fun invokeExtensionRoute(endpoint: ServerEndpoint, slug: String, path: String, method: String, queryParams: Map<String, String>, bodyJson: String?, idempotencyKey: String?, extraHeaders: Map<String, String>): AppResult<String> =
        AppResult.Success("{}")
}
