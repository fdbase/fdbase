package com.fdbase.mobile.di

import android.content.Context
import com.fdbase.mobile.core.common.AppDispatchers
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.diagnostics.DiagnosticsWorkspaceServerConfig
import com.fdbase.mobile.core.model.ApprovalDecision
import com.fdbase.mobile.core.model.ApprovalItem
import com.fdbase.mobile.core.model.ApprovalTimelineEntry
import com.fdbase.mobile.core.model.BrandConfig
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ConversationSummary
import com.fdbase.mobile.core.model.DashboardOverview
import com.fdbase.mobile.core.model.FileTreeNode
import com.fdbase.mobile.core.model.OidcProvider
import com.fdbase.mobile.core.model.PairCodePreview
import com.fdbase.mobile.core.model.SearchHit
import com.fdbase.mobile.core.model.ServerCapabilities
import com.fdbase.mobile.core.model.ShellAuthMe
import com.fdbase.mobile.core.model.ShellBootstrap
import com.fdbase.mobile.core.model.SpaceSummary
import com.fdbase.mobile.core.model.UiManifest
import com.fdbase.mobile.core.model.VersionSkewEvaluator
import com.fdbase.mobile.core.model.VersionSkewState
import com.fdbase.mobile.core.network.ActiveAuthSession
import com.fdbase.mobile.core.network.ActiveServerSessionProvider
import com.fdbase.mobile.core.network.ApprovalCountSummary
import com.fdbase.mobile.core.network.CachedResponse
import com.fdbase.mobile.core.network.CancelAgentRunResult
import com.fdbase.mobile.core.network.CaptureSessionSyncClient
import com.fdbase.mobile.core.network.ConversationUnreadSummary
import com.fdbase.mobile.core.network.CreateAgentRunRequest
import com.fdbase.mobile.core.network.CreateConversationRequest
import com.fdbase.mobile.core.network.DecideApprovalResponse
import com.fdbase.mobile.core.model.CalendarFreeBusyResult
import com.fdbase.mobile.core.model.KbHealthOverview
import com.fdbase.mobile.core.model.KbProposalDecisionResult
import com.fdbase.mobile.core.model.KbProposalListResult
import com.fdbase.mobile.core.model.KbSearchHit
import com.fdbase.mobile.core.model.KbTaxonomyTerm
import com.fdbase.mobile.core.model.OntologyActionOutcome
import com.fdbase.mobile.core.model.OntologyObjectInstance
import com.fdbase.mobile.core.model.OntologyObjectQueryResult
import com.fdbase.mobile.core.model.OntologySchemaSummary
import com.fdbase.mobile.core.model.WorkspaceCalendarEvent
import com.fdbase.mobile.core.model.WorkspaceCalendarInfo
import com.fdbase.mobile.core.model.WorkspaceTableDetail
import com.fdbase.mobile.core.model.WorkspaceTableRecordQueryResult
import com.fdbase.mobile.core.model.WorkspaceTableSummary
import com.fdbase.mobile.core.network.DesktopExchangeRequest
import com.fdbase.mobile.core.network.ExecuteOntologyActionRequest
import com.fdbase.mobile.core.network.ExpandedWorkspaceApiClient
import com.fdbase.mobile.core.network.FdbHttpClientFactory
import com.fdbase.mobile.core.network.FdbSseClient
import com.fdbase.mobile.core.network.FdbSseClientProvider
import com.fdbase.mobile.core.network.FdbaseApiClient
import com.fdbase.mobile.core.network.OkHttpExpandedWorkspaceApiClient
import com.fdbase.mobile.core.network.GetAgentRunResult
import com.fdbase.mobile.core.network.HeadlessAgentRun
import com.fdbase.mobile.core.network.LoginRequest
import com.fdbase.mobile.core.network.LoginResponse
import com.fdbase.mobile.core.network.MutableAppForegroundState
import com.fdbase.mobile.core.network.OkHttpCaptureSessionSyncClient
import com.fdbase.mobile.core.network.OkHttpFdbaseApiClient
import com.fdbase.mobile.core.network.OntologyActionExecuteResponse
import com.fdbase.mobile.core.network.OntologyBatchQueryRequest
import com.fdbase.mobile.core.network.OntologyBatchQueryResponse
import com.fdbase.mobile.core.network.PairCodeRedeemRequest
import com.fdbase.mobile.core.network.PairCodeRedeemResponse
import com.fdbase.mobile.core.network.SendMessageRequest
import com.fdbase.mobile.core.network.SendMessageResult
import com.fdbase.mobile.core.network.ServerEndpoint
import com.fdbase.mobile.core.network.ServerHealthResponse
import com.fdbase.mobile.core.network.SpaceFileBinary
import com.fdbase.mobile.core.network.SpaceFileContent
import com.fdbase.mobile.core.network.StartAgentRunResult
import com.fdbase.mobile.core.network.SteerAgentRunRequest
import com.fdbase.mobile.core.network.SteerAgentRunResult
import com.fdbase.mobile.core.network.SubmitClarificationRequest
import com.fdbase.mobile.core.network.SubmitClarificationResult
import com.fdbase.mobile.core.network.TriggerConversationRunRequest
import com.fdbase.mobile.core.network.TriggerConversationRunResult
import com.fdbase.mobile.core.network.UnauthorizedHandler
import com.fdbase.mobile.core.security.CredentialVault
import com.fdbase.mobile.core.security.SpkiPinApprovalHandler
import com.fdbase.mobile.core.voicecapture.AndroidAudioFocusController
import com.fdbase.mobile.core.voicecapture.AndroidAudioRecordInputSource
import com.fdbase.mobile.core.voicecapture.AndroidAudioRouteMonitor
import com.fdbase.mobile.core.voicecapture.AndroidHardwareAudioEffectsController
import com.fdbase.mobile.core.voicecapture.AndroidMicrophoneForegroundController
import com.fdbase.mobile.core.voicecapture.AndroidPhoneCallStateObserver
import com.fdbase.mobile.core.voicecapture.VoiceCaptureEngine
import com.fdbase.mobile.core.voicecapture.VoiceCaptureEngineProvider
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import okhttp3.ConnectionPool
import okhttp3.OkHttpClient
import java.io.File
import java.net.URI
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/**
 * Hilt-managed per-origin (`scheme://host:port`) and per-server registry for OkHttp clients,
 * SPKI pins, SSE clients, capture sync clients, and voice capture engines.
 *
 * Strictly preserves explicit ports in bucket keys so two workspaces on the same host with
 * different ports never share TLS pin sets, connection pools, or API clients.
 */
class FdbServerRegistry(
    private val appContext: Context,
    private val credentialVault: CredentialVault,
    private val dispatchers: AppDispatchers,
    private val foregroundState: MutableAppForegroundState,
    private val activeServerSessionProvider: ActiveServerSessionProvider,
    private val clientVersion: String = FdbHttpClientFactory.DEFAULT_APP_VERSION,
) : FdbSseClientProvider, SpkiPinApprovalHandler, VoiceCaptureEngineProvider {

    val baseHttpClient: OkHttpClient by lazy {
        FdbHttpClientFactory.createBaseClient(appVersion = clientVersion)
    }

    private val approvedPinsByOrigin = ConcurrentHashMap<String, Set<String>>()
    private val httpClientsByOrigin = ConcurrentHashMap<String, OkHttpClient>()
    private val apiClientsByOrigin = ConcurrentHashMap<String, OkHttpFdbaseApiClient>()
    private val expandedApiClientsByOrigin = ConcurrentHashMap<String, OkHttpExpandedWorkspaceApiClient>()
    private val sseClientsByOrigin = ConcurrentHashMap<String, FdbSseClient>()
    private val captureSyncClientsByOrigin = ConcurrentHashMap<String, OkHttpCaptureSessionSyncClient>()
    private val voiceCaptureEnginesByServer = ConcurrentHashMap<String, VoiceCaptureEngine>()

    private val inFlightUnauthorizedServers = ConcurrentHashMap.newKeySet<String>()
    private val _unauthorizedEvents = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val unauthorizedEvents: SharedFlow<String> = _unauthorizedEvents.asSharedFlow()

    private val singleFlightUnauthorizedHandler = UnauthorizedHandler { serverId ->
        if (serverId.isNotBlank() && inFlightUnauthorizedServers.add(serverId)) {
            _unauthorizedEvents.tryEmit(serverId)
        }
        false
    }

    val apiClient: FdbaseApiClient by lazy {
        OriginRoutingFdbaseApiClient { baseUrl ->
            apiClientForBaseUrl(baseUrl)
        }
    }

    val expandedWorkspaceApiClient: ExpandedWorkspaceApiClient by lazy {
        OriginRoutingExpandedWorkspaceApiClient { baseUrl ->
            expandedApiClientForBaseUrl(baseUrl)
        }
    }

    override fun onSpkiPinApproved(originOrHost: String, spkiSha256: String, replace: Boolean) {
        registerSpkiPin(originOrHost = originOrHost, pin = spkiSha256, replace = replace)
    }

    fun registerSpkiPin(originOrHost: String, pin: String, replace: Boolean = false) {
        val originKey = normalizeOriginKey(originOrHost) ?: return
        val cleanPin = pin.trim()
        if (cleanPin.isEmpty()) return
        if (replace) {
            approvedPinsByOrigin[originKey] = setOf(cleanPin)
        } else {
            approvedPinsByOrigin.compute(originKey) { _, existing ->
                existing.orEmpty() + cleanPin
            }
        }
    }

    fun clearSpkiPinsForBaseUrl(baseUrl: String) {
        val originKey = normalizeOriginKey(baseUrl) ?: return
        approvedPinsByOrigin.remove(originKey)
    }

    suspend fun hydrateSpkiPinsForServer(serverId: String, baseUrl: String) {
        val originKey = normalizeOriginKey(baseUrl) ?: return
        val pins = credentialVault.readSpkiPins(serverId)
        if (pins.isNotEmpty()) {
            approvedPinsByOrigin[originKey] = pins
        }
    }

    fun resetUnauthorizedGate(serverId: String) {
        inFlightUnauthorizedServers.remove(serverId)
    }

    fun httpClientForBaseUrl(baseUrl: String): OkHttpClient {
        val originKey = normalizeOriginKey(baseUrl) ?: return baseHttpClient
        val host = extractHost(baseUrl) ?: return baseHttpClient
        return httpClientsByOrigin.computeIfAbsent(originKey) { key ->
            val dedicatedPool = ConnectionPool(5, 5, TimeUnit.MINUTES)
            FdbHttpClientFactory.forServerHost(
                baseClient = baseHttpClient.newBuilder().connectionPool(dedicatedPool).build(),
                host = host,
                approvedPinsProvider = { approvedPinsByOrigin[key].orEmpty() },
            )
        }
    }

    fun apiClientForBaseUrl(baseUrl: String): OkHttpFdbaseApiClient {
        val originKey = normalizeOriginKey(baseUrl) ?: DEFAULT_ORIGIN_KEY
        return apiClientsByOrigin.computeIfAbsent(originKey) {
            OkHttpFdbaseApiClient(
                httpClient = httpClientForBaseUrl(baseUrl),
                credentialVault = credentialVault,
                dispatchers = dispatchers,
                unauthorizedHandler = singleFlightUnauthorizedHandler,
            )
        }
    }

    fun expandedApiClientForBaseUrl(baseUrl: String): OkHttpExpandedWorkspaceApiClient {
        val originKey = normalizeOriginKey(baseUrl) ?: DEFAULT_ORIGIN_KEY
        return expandedApiClientsByOrigin.computeIfAbsent(originKey) {
            OkHttpExpandedWorkspaceApiClient(
                httpClient = httpClientForBaseUrl(baseUrl),
                credentialVault = credentialVault,
                dispatchers = dispatchers,
                unauthorizedHandler = singleFlightUnauthorizedHandler,
            )
        }
    }

    override fun sseClientFor(baseUrl: String): FdbSseClient {
        val originKey = normalizeOriginKey(baseUrl) ?: DEFAULT_ORIGIN_KEY
        return sseClientsByOrigin.computeIfAbsent(originKey) {
            FdbSseClient(
                baseHttpClient = httpClientForBaseUrl(baseUrl),
                credentialVault = credentialVault,
                dispatchers = dispatchers,
                foregroundState = foregroundState,
            )
        }
    }

    fun captureSessionSyncClient(baseUrl: String): CaptureSessionSyncClient {
        val originKey = normalizeOriginKey(baseUrl) ?: DEFAULT_ORIGIN_KEY
        return captureSyncClientsByOrigin.computeIfAbsent(originKey) {
            OkHttpCaptureSessionSyncClient(
                httpClient = httpClientForBaseUrl(baseUrl),
                credentialVault = credentialVault,
                dispatchers = dispatchers,
            )
        }
    }

    fun voiceCaptureStorageDir(serverId: String): File =
        VoiceCaptureEngine.serverStorageDir(File(appContext.filesDir, "voice-capture"), serverId)

    override fun engineFor(serverId: String, baseUrl: String): VoiceCaptureEngine {
        val safeId = serverId.ifBlank { DEFAULT_ORIGIN_KEY }
        return voiceCaptureEnginesByServer.computeIfAbsent(safeId) {
            VoiceCaptureEngine(
                storageRootDir = voiceCaptureStorageDir(safeId),
                foregroundController = AndroidMicrophoneForegroundController(appContext),
                audioFocusController = AndroidAudioFocusController(appContext),
                audioRouteMonitor = AndroidAudioRouteMonitor(appContext),
                hardwareEffectsController = AndroidHardwareAudioEffectsController(),
                audioInputSource = AndroidAudioRecordInputSource(),
                syncClient = captureSessionSyncClient(baseUrl),
                phoneCallObserver = AndroidPhoneCallStateObserver(appContext),
            )
        }
    }

    fun abortActiveVoiceCapture(serverId: String, reason: String = "server_switched") {
        voiceCaptureEnginesByServer[serverId]?.abortCapture(reason)
    }

    fun abortAndPurgeVoiceCapture(serverId: String, reason: String = "logout") {
        voiceCaptureEnginesByServer.remove(serverId)?.let { engine ->
            engine.abortAndPurgeStorage(reason)
            engine.close()
        }
        val serverDir = voiceCaptureStorageDir(serverId)
        runCatching {
            if (serverDir.exists()) {
                serverDir.deleteRecursively()
            }
        }
    }

    /**
     * P0-2 cross-account isolation: evicts OkHttp connection pools, clears per-origin HTTP/API/SSE/sync
     * clients and SPKI pins, and aborts/purges voice capture storage for the expired or logged-out server.
     */
    fun evictServerSession(
        serverId: String,
        baseUrl: String,
        reason: String = "session_expired",
    ) {
        abortAndPurgeVoiceCapture(serverId, reason = reason)
        inFlightUnauthorizedServers.remove(serverId)
        val originKey = normalizeOriginKey(baseUrl)
        if (originKey != null) {
            approvedPinsByOrigin.remove(originKey)
            apiClientsByOrigin.remove(originKey)
            expandedApiClientsByOrigin.remove(originKey)
            sseClientsByOrigin.remove(originKey)
            captureSyncClientsByOrigin.remove(originKey)
            httpClientsByOrigin.remove(originKey)?.connectionPool?.evictAll()
        }
        baseHttpClient.connectionPool.evictAll()
    }

    /**
     * Supplies active workspace server routing configuration to [DiagnosticsClient] (3B dual-channel).
     */
    fun workspaceDiagnosticsConfig(): DiagnosticsWorkspaceServerConfig? {
        val active = activeServerSessionProvider.activeServer.value ?: return null
        val client = httpClientForBaseUrl(active.baseUrl)
        val serverId = active.id
        return DiagnosticsWorkspaceServerConfig(
            baseUrl = active.baseUrl,
            httpClient = client,
            authHeadersProvider = {
                val creds = credentialVault.readCredentials(serverId)
                buildMap {
                    val bearer = creds?.bearerToken?.trim().orEmpty()
                    val cookie = creds?.sessionCookie?.trim().orEmpty()
                    if (bearer.isNotEmpty()) {
                        put("Authorization", "Bearer $bearer")
                    } else if (cookie.isNotEmpty()) {
                        val cookieHeader = if (cookie.contains("=")) cookie else "fdbase_session=$cookie"
                        put("Cookie", cookieHeader)
                    }
                }
            },
        )
    }

    companion object {
        private const val DEFAULT_ORIGIN_KEY = "_default"

        /**
         * Canonical origin bucket key preserving explicit port (`scheme://host:port`).
         * Falls back to lowercase host when given a bare hostname.
         */
        fun normalizeOriginKey(rawUrlOrHost: String): String? {
            val trimmed = rawUrlOrHost.trim()
            if (trimmed.isEmpty()) return null
            if (!trimmed.contains("://")) {
                return trimmed.lowercase().trimEnd('/')
            }
            val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
            val scheme = uri.scheme?.lowercase()?.takeIf { it.isNotBlank() } ?: return null
            val host = uri.host?.lowercase()?.takeIf { it.isNotBlank() } ?: return null
            val effectivePort = when {
                uri.port > 0 -> uri.port
                scheme == "https" -> 443
                scheme == "http" -> 80
                else -> -1
            }
            return if (effectivePort > 0) "$scheme://$host:$effectivePort" else "$scheme://$host"
        }

        internal fun extractHost(baseUrl: String): String? {
            val trimmed = baseUrl.trim()
            if (trimmed.isEmpty()) return null
            if (!trimmed.contains("://")) return trimmed.substringBefore(':').lowercase()
            return runCatching { URI(trimmed).host?.lowercase() }.getOrNull()
        }
    }
}

internal class OriginRoutingFdbaseApiClient(
    private val clientFor: (String) -> OkHttpFdbaseApiClient,
) : FdbaseApiClient {
    override fun evaluateVersionSkew(
        clientVersion: String,
        capabilities: ServerCapabilities,
    ): VersionSkewState = VersionSkewEvaluator.evaluate(clientVersion, capabilities)

    override suspend fun fetchHealth(baseUrl: String): AppResult<ServerHealthResponse> =
        clientFor(baseUrl).fetchHealth(baseUrl)

    override suspend fun fetchCapabilities(baseUrl: String): AppResult<ServerCapabilities> =
        clientFor(baseUrl).fetchCapabilities(baseUrl)

    override suspend fun fetchCapabilitiesWithEtag(
        baseUrl: String,
        ifNoneMatch: String?,
    ): AppResult<CachedResponse<ServerCapabilities>> =
        clientFor(baseUrl).fetchCapabilitiesWithEtag(baseUrl, ifNoneMatch)

    override suspend fun fetchCapabilitiesForSpace(
        endpoint: ServerEndpoint,
        spaceId: String?,
        clientVersion: String?,
    ): AppResult<ServerCapabilities> =
        clientFor(endpoint.baseUrl).fetchCapabilitiesForSpace(endpoint, spaceId, clientVersion)

    override suspend fun fetchShellBootstrap(
        endpoint: ServerEndpoint,
        ifNoneMatch: String?,
    ): AppResult<CachedResponse<ShellBootstrap>> =
        clientFor(endpoint.baseUrl).fetchShellBootstrap(endpoint, ifNoneMatch)

    override suspend fun fetchBrand(endpoint: ServerEndpoint): AppResult<BrandConfig> =
        clientFor(endpoint.baseUrl).fetchBrand(endpoint)

    override suspend fun login(endpoint: ServerEndpoint, request: LoginRequest): AppResult<LoginResponse> =
        clientFor(endpoint.baseUrl).login(endpoint, request)

    override suspend fun fetchAuthMe(endpoint: ServerEndpoint): AppResult<ShellAuthMe> =
        clientFor(endpoint.baseUrl).fetchAuthMe(endpoint)

    override suspend fun listAuthSessions(endpoint: ServerEndpoint): AppResult<List<ActiveAuthSession>> =
        clientFor(endpoint.baseUrl).listAuthSessions(endpoint)

    override suspend fun revokeAuthSession(endpoint: ServerEndpoint, sessionId: String): AppResult<Boolean> =
        clientFor(endpoint.baseUrl).revokeAuthSession(endpoint, sessionId)

    override suspend fun logout(endpoint: ServerEndpoint): AppResult<Boolean> =
        clientFor(endpoint.baseUrl).logout(endpoint)

    override suspend fun previewPairCode(baseUrl: String, code: String): AppResult<PairCodePreview> =
        clientFor(baseUrl).previewPairCode(baseUrl, code)

    override suspend fun redeemPairCode(
        baseUrl: String,
        request: PairCodeRedeemRequest,
    ): AppResult<PairCodeRedeemResponse> =
        clientFor(baseUrl).redeemPairCode(baseUrl, request)

    override suspend fun listOidcProviders(baseUrl: String): AppResult<List<OidcProvider>> =
        clientFor(baseUrl).listOidcProviders(baseUrl)

    override suspend fun exchangeDesktopOidcCode(
        baseUrl: String,
        request: DesktopExchangeRequest,
    ): AppResult<LoginResponse> =
        clientFor(baseUrl).exchangeDesktopOidcCode(baseUrl, request)

    override suspend fun listSpaces(endpoint: ServerEndpoint): AppResult<List<SpaceSummary>> =
        clientFor(endpoint.baseUrl).listSpaces(endpoint)

    override suspend fun fetchSpaceTree(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String?,
    ): AppResult<List<FileTreeNode>> =
        clientFor(endpoint.baseUrl).fetchSpaceTree(endpoint, spaceSlug, path)

    override suspend fun fetchSpaceFile(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String,
    ): AppResult<SpaceFileContent> =
        clientFor(endpoint.baseUrl).fetchSpaceFile(endpoint, spaceSlug, path)

    override suspend fun fetchSpaceFileBytes(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String,
        maxBytes: Int,
    ): AppResult<SpaceFileBinary> =
        clientFor(endpoint.baseUrl).fetchSpaceFileBytes(endpoint, spaceSlug, path, maxBytes)

    override suspend fun search(
        endpoint: ServerEndpoint,
        query: String,
        spaceSlug: String?,
        limit: Int?,
    ): AppResult<List<SearchHit>> =
        clientFor(endpoint.baseUrl).search(endpoint, query, spaceSlug, limit)

    override suspend fun listConversations(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        limit: Int?,
        offset: Int?,
    ): AppResult<List<ConversationSummary>> =
        clientFor(endpoint.baseUrl).listConversations(endpoint, spaceSlug, limit, offset)

    override suspend fun createConversation(
        endpoint: ServerEndpoint,
        request: CreateConversationRequest,
    ): AppResult<ConversationSummary> =
        clientFor(endpoint.baseUrl).createConversation(endpoint, request)

    override suspend fun fetchUnreadSummary(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
    ): AppResult<ConversationUnreadSummary> =
        clientFor(endpoint.baseUrl).fetchUnreadSummary(endpoint, spaceSlug)

    override suspend fun listMessages(
        endpoint: ServerEndpoint,
        conversationId: String,
        afterSeq: Long?,
        limit: Int?,
    ): AppResult<List<ChatMessage>> =
        clientFor(endpoint.baseUrl).listMessages(endpoint, conversationId, afterSeq, limit)

    override suspend fun sendMessage(
        endpoint: ServerEndpoint,
        conversationId: String,
        request: SendMessageRequest,
    ): AppResult<SendMessageResult> =
        clientFor(endpoint.baseUrl).sendMessage(endpoint, conversationId, request)

    override suspend fun sendMessage(
        endpoint: ServerEndpoint,
        conversationId: String,
        request: SendMessageRequest,
        idempotencyKey: String?,
    ): AppResult<SendMessageResult> =
        clientFor(endpoint.baseUrl).sendMessage(endpoint, conversationId, request, idempotencyKey)

    override suspend fun triggerConversationRun(
        endpoint: ServerEndpoint,
        conversationId: String,
        request: TriggerConversationRunRequest,
    ): AppResult<TriggerConversationRunResult> =
        clientFor(endpoint.baseUrl).triggerConversationRun(endpoint, conversationId, request)

    override suspend fun triggerConversationRun(
        endpoint: ServerEndpoint,
        conversationId: String,
        request: TriggerConversationRunRequest,
        idempotencyKey: String?,
    ): AppResult<TriggerConversationRunResult> =
        clientFor(endpoint.baseUrl).triggerConversationRun(endpoint, conversationId, request, idempotencyKey)

    override suspend fun stopConversation(endpoint: ServerEndpoint, conversationId: String): AppResult<Boolean> =
        clientFor(endpoint.baseUrl).stopConversation(endpoint, conversationId)

    override suspend fun markConversationRead(
        endpoint: ServerEndpoint,
        conversationId: String,
        lastReadSeq: Long,
    ): AppResult<Boolean> =
        clientFor(endpoint.baseUrl).markConversationRead(endpoint, conversationId, lastReadSeq)

    override suspend fun createAgentRun(
        endpoint: ServerEndpoint,
        request: CreateAgentRunRequest,
    ): AppResult<StartAgentRunResult> =
        clientFor(endpoint.baseUrl).createAgentRun(endpoint, request)

    override suspend fun listAgentRuns(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        conversationId: String?,
        status: String?,
        limit: Int?,
        offset: Int?,
    ): AppResult<List<HeadlessAgentRun>> =
        clientFor(endpoint.baseUrl).listAgentRuns(endpoint, spaceSlug, conversationId, status, limit, offset)

    override suspend fun getAgentRun(
        endpoint: ServerEndpoint,
        runId: String,
    ): AppResult<GetAgentRunResult> =
        clientFor(endpoint.baseUrl).getAgentRun(endpoint, runId)

    override suspend fun cancelAgentRun(
        endpoint: ServerEndpoint,
        runId: String,
        reason: String?,
    ): AppResult<CancelAgentRunResult> =
        clientFor(endpoint.baseUrl).cancelAgentRun(endpoint, runId, reason)

    override suspend fun steerAgentRun(
        endpoint: ServerEndpoint,
        runId: String,
        request: SteerAgentRunRequest,
        idempotencyKey: String?,
    ): AppResult<SteerAgentRunResult> =
        clientFor(endpoint.baseUrl).steerAgentRun(endpoint, runId, request, idempotencyKey)

    override suspend fun submitAgentClarification(
        endpoint: ServerEndpoint,
        runId: String,
        questionId: String,
        request: SubmitClarificationRequest,
        idempotencyKey: String?,
    ): AppResult<SubmitClarificationResult> =
        clientFor(endpoint.baseUrl).submitAgentClarification(endpoint, runId, questionId, request, idempotencyKey)

    override suspend fun listApprovals(
        endpoint: ServerEndpoint,
        status: String?,
        spaceSlug: String?,
        limit: Int?,
        offset: Int?,
    ): AppResult<List<ApprovalItem>> =
        clientFor(endpoint.baseUrl).listApprovals(endpoint, status, spaceSlug, limit, offset)

    override suspend fun fetchApprovalCount(
        endpoint: ServerEndpoint,
        status: String?,
        spaceSlug: String?,
    ): AppResult<ApprovalCountSummary> =
        clientFor(endpoint.baseUrl).fetchApprovalCount(endpoint, status, spaceSlug)

    override suspend fun fetchApproval(endpoint: ServerEndpoint, approvalId: String): AppResult<ApprovalItem> =
        clientFor(endpoint.baseUrl).fetchApproval(endpoint, approvalId)

    override suspend fun fetchApprovalTimeline(
        endpoint: ServerEndpoint,
        approvalId: String,
    ): AppResult<List<ApprovalTimelineEntry>> =
        clientFor(endpoint.baseUrl).fetchApprovalTimeline(endpoint, approvalId)

    override suspend fun decideApproval(
        endpoint: ServerEndpoint,
        approvalId: String,
        decision: ApprovalDecision,
        idempotencyKey: String,
    ): AppResult<DecideApprovalResponse> =
        clientFor(endpoint.baseUrl).decideApproval(endpoint, approvalId, decision, idempotencyKey)

    override suspend fun fetchDashboardOverview(
        endpoint: ServerEndpoint,
        days: Int?,
        spaceSlug: String?,
    ): AppResult<DashboardOverview> =
        clientFor(endpoint.baseUrl).fetchDashboardOverview(endpoint, days, spaceSlug)

    override suspend fun fetchUiManifest(endpoint: ServerEndpoint): AppResult<UiManifest> =
        clientFor(endpoint.baseUrl).fetchUiManifest(endpoint)

    override suspend fun invokeExtensionRoute(
        endpoint: ServerEndpoint,
        slug: String,
        path: String,
        method: String,
        queryParams: Map<String, String>,
        bodyJson: String?,
        idempotencyKey: String?,
        extraHeaders: Map<String, String>,
    ): AppResult<String> =
        clientFor(endpoint.baseUrl).invokeExtensionRoute(
            endpoint = endpoint,
            slug = slug,
            path = path,
            method = method,
            queryParams = queryParams,
            bodyJson = bodyJson,
            idempotencyKey = idempotencyKey,
            extraHeaders = extraHeaders,
        )

    override suspend fun fetchDynamicToneIrJson(
        endpoint: ServerEndpoint,
        toneIrEndpoint: String,
        expectedPluginSlug: String?,
    ): AppResult<String> =
        clientFor(endpoint.baseUrl).fetchDynamicToneIrJson(
            endpoint = endpoint,
            toneIrEndpoint = toneIrEndpoint,
            expectedPluginSlug = expectedPluginSlug,
        )

    override suspend fun executeOntologyAction(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        actionType: String,
        request: ExecuteOntologyActionRequest,
        idempotencyKey: String?,
    ): AppResult<OntologyActionExecuteResponse> =
        clientFor(endpoint.baseUrl).executeOntologyAction(
            endpoint = endpoint,
            spaceSlug = spaceSlug,
            namespace = namespace,
            actionType = actionType,
            request = request,
            idempotencyKey = idempotencyKey,
        )

    override suspend fun batchQueryOntology(
        endpoint: ServerEndpoint,
        request: OntologyBatchQueryRequest,
    ): AppResult<OntologyBatchQueryResponse> =
        clientFor(endpoint.baseUrl).batchQueryOntology(endpoint = endpoint, request = request)
}

internal class OriginRoutingExpandedWorkspaceApiClient(
    private val clientFor: (String) -> OkHttpExpandedWorkspaceApiClient,
) : ExpandedWorkspaceApiClient {
    override suspend fun fetchKbHealth(endpoint: ServerEndpoint, spaceSlug: String): AppResult<KbHealthOverview> =
        clientFor(endpoint.baseUrl).fetchKbHealth(endpoint, spaceSlug)

    override suspend fun listKbTaxonomy(endpoint: ServerEndpoint, spaceSlug: String): AppResult<List<KbTaxonomyTerm>> =
        clientFor(endpoint.baseUrl).listKbTaxonomy(endpoint, spaceSlug)

    override suspend fun searchKb(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        query: String,
        limit: Int,
    ): AppResult<List<KbSearchHit>> =
        clientFor(endpoint.baseUrl).searchKb(endpoint, spaceSlug, query, limit)

    override suspend fun listKbProposals(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        status: String?,
        limit: Int,
    ): AppResult<KbProposalListResult> =
        clientFor(endpoint.baseUrl).listKbProposals(endpoint, spaceSlug, status, limit)

    override suspend fun decideKbProposal(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        proposalId: String,
        decision: String,
        note: String?,
    ): AppResult<KbProposalDecisionResult> =
        clientFor(endpoint.baseUrl).decideKbProposal(endpoint, spaceSlug, proposalId, decision, note)

    override suspend fun listTables(endpoint: ServerEndpoint, spaceSlug: String): AppResult<List<WorkspaceTableSummary>> =
        clientFor(endpoint.baseUrl).listTables(endpoint, spaceSlug)

    override suspend fun getTableDetail(endpoint: ServerEndpoint, tableId: String): AppResult<WorkspaceTableDetail> =
        clientFor(endpoint.baseUrl).getTableDetail(endpoint, tableId)

    override suspend fun queryTableRecords(
        endpoint: ServerEndpoint,
        tableId: String,
        search: String?,
        limit: Int,
        offset: Int,
    ): AppResult<WorkspaceTableRecordQueryResult> =
        clientFor(endpoint.baseUrl).queryTableRecords(endpoint, tableId, search, limit, offset)

    override suspend fun listCalendars(endpoint: ServerEndpoint, spaceSlug: String?): AppResult<List<WorkspaceCalendarInfo>> =
        clientFor(endpoint.baseUrl).listCalendars(endpoint, spaceSlug)

    override suspend fun listCalendarEvents(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        startIso: String,
        endIso: String,
        timezone: String,
        limit: Int,
    ): AppResult<List<WorkspaceCalendarEvent>> =
        clientFor(endpoint.baseUrl).listCalendarEvents(endpoint, spaceSlug, startIso, endIso, timezone, limit)

    override suspend fun queryCalendarFreeBusy(
        endpoint: ServerEndpoint,
        calendarIds: List<String>,
        startIso: String,
        endIso: String,
        timezone: String,
    ): AppResult<CalendarFreeBusyResult> =
        clientFor(endpoint.baseUrl).queryCalendarFreeBusy(endpoint, calendarIds, startIso, endIso, timezone)

    override suspend fun listOntologySchemas(endpoint: ServerEndpoint, spaceSlug: String): AppResult<List<OntologySchemaSummary>> =
        clientFor(endpoint.baseUrl).listOntologySchemas(endpoint, spaceSlug)

    override suspend fun queryOntologyObjects(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        objectType: String,
        limit: Int,
        offset: Int,
    ): AppResult<OntologyObjectQueryResult> =
        clientFor(endpoint.baseUrl).queryOntologyObjects(endpoint, spaceSlug, namespace, objectType, limit, offset)

    override suspend fun getOntologyObject(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        objectType: String,
        objectId: String,
    ): AppResult<OntologyObjectInstance> =
        clientFor(endpoint.baseUrl).getOntologyObject(endpoint, spaceSlug, namespace, objectType, objectId)

    override suspend fun executeOntologyAction(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        actionType: String,
        parameters: Map<String, String>,
        dryRun: Boolean,
        idempotencyKey: String?,
    ): AppResult<OntologyActionOutcome> =
        clientFor(endpoint.baseUrl).executeOntologyAction(
            endpoint = endpoint,
            spaceSlug = spaceSlug,
            namespace = namespace,
            actionType = actionType,
            parameters = parameters,
            dryRun = dryRun,
            idempotencyKey = idempotencyKey,
        )
}
