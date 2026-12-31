package com.fdbase.mobile.feature.settings

import app.cash.turbine.test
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
import com.fdbase.mobile.core.model.PairCodePreview
import com.fdbase.mobile.core.model.SearchHit
import com.fdbase.mobile.core.model.ServerCapabilities
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.ShellAuthMe
import com.fdbase.mobile.core.model.ShellBootstrap
import com.fdbase.mobile.core.model.SpaceSummary
import com.fdbase.mobile.core.model.ThemeMode
import com.fdbase.mobile.core.model.UiManifest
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
import com.fdbase.mobile.core.security.ServerCredentials
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

class SettingsViewModelTest {
    private val testDispatcher = StandardTestDispatcher()
    private val endpoint = ServerEndpoint(serverId = "srv_active", baseUrl = "https://workspace.example.com")

    @BeforeEach
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @AfterEach
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun `theme switch updates preference store and UiState`() = runTest {
        val prefs = FakeThemePreferenceStore(ThemeMode.SYSTEM)
        val vm = SettingsViewModel(
            endpoint = endpoint,
            apiClient = FakeSettingsApiClient(),
            credentialVault = FakeSettingsVault(),
            offlineCacheStore = FakeSettingsCacheStore(),
            themePreferenceStore = prefs,
        )

        advanceUntilIdle()
        assertEquals(ThemeMode.SYSTEM, vm.uiState.value.themeMode)

        vm.selectThemeMode(ThemeMode.DARK)
        advanceUntilIdle()
        assertEquals(ThemeMode.DARK, vm.uiState.value.themeMode)
        assertEquals(ThemeMode.DARK, prefs.current)

        vm.selectThemeMode(ThemeMode.LIGHT)
        advanceUntilIdle()
        assertEquals(ThemeMode.LIGHT, vm.uiState.value.themeMode)
        assertEquals(ThemeMode.LIGHT, prefs.current)
    }

    @Test
    fun `load fetches active sessions and populates L2 diagnostic summary`() = runTest {
        val api = FakeSettingsApiClient().apply {
            sessions = listOf(
                ActiveAuthSession(id = "s_curr", deviceName = "Pixel 9", isCurrent = true),
                ActiveAuthSession(id = "s_other", deviceName = "MacBook Pro", isCurrent = false),
            )
        }
        val cache = FakeSettingsCacheStore().apply {
            upsertServerProfile(
                ServerProfile(
                    id = endpoint.serverId,
                    name = "星核工作区",
                    baseUrl = endpoint.baseUrl,
                    serverVersion = "0.5.2",
                    isActive = true,
                ),
            )
            setActiveServer(endpoint.serverId)
        }
        val vm = SettingsViewModel(
            endpoint = endpoint,
            apiClient = api,
            credentialVault = FakeSettingsVault(),
            offlineCacheStore = cache,
            themePreferenceStore = FakeThemePreferenceStore(),
            appVersion = "0.1.0",
        )

        vm.load()
        advanceUntilIdle()

        assertEquals(2, vm.uiState.value.sessions.size)
        assertEquals("0.5.2", vm.uiState.value.serverVersion)
        assertTrue(vm.uiState.value.diagnosticSummary.contains("app_version=0.1.0"))
        assertTrue(vm.uiState.value.diagnosticSummary.contains("server_version=0.5.2"))

        vm.revokeSession("s_other")
        advanceUntilIdle()
        assertEquals(1, vm.uiState.value.sessions.size)
        assertEquals("s_curr", vm.uiState.value.sessions.single().id)
    }

    @Test
    fun `logout calls API logout, wipes credential vault and offline cache, and emits LoggedOut`() = runTest {
        val api = FakeSettingsApiClient()
        val vault = FakeSettingsVault().apply {
            saveCredentials(endpoint.serverId, ServerCredentials(bearerToken = "fdb_secret_to_wipe"))
        }
        val cache = FakeSettingsCacheStore().apply {
            upsertServerProfile(
                ServerProfile(
                    id = endpoint.serverId,
                    name = "星核工作区",
                    baseUrl = endpoint.baseUrl,
                    isActive = true,
                ),
            )
            setActiveServer(endpoint.serverId)
        }
        val vm = SettingsViewModel(
            endpoint = endpoint,
            apiClient = api,
            credentialVault = vault,
            offlineCacheStore = cache,
            themePreferenceStore = FakeThemePreferenceStore(),
        )

        vm.effects.test {
            vm.logout()
            advanceUntilIdle()

            assertEquals(SettingsEffect.LoggedOut, awaitItem())
            assertEquals(1, api.logoutCalls)
            assertNull(vault.readCredentials(endpoint.serverId))
            assertTrue(cache.wipedServers.contains(endpoint.serverId))
            assertTrue(cache.removedServers.contains(endpoint.serverId))
        }
    }

    @Test
    fun `diagnostics defaults to opt-in disabled and WORKSPACE_SERVER route and emits SessionExpired on 401`() = runTest {
        val api = FakeSettingsApiClient().apply {
            listSessionsResult = AppResult.Failure(
                HumanErrorPresenter.present(ErrorCause.HttpStatus(401)),
            )
        }
        val vm = SettingsViewModel(
            endpoint = endpoint,
            apiClient = api,
            credentialVault = FakeSettingsVault(),
            offlineCacheStore = FakeSettingsCacheStore(),
            themePreferenceStore = FakeThemePreferenceStore(),
        )

        assertEquals(false, vm.uiState.value.crashReportingEnabled)
        assertEquals(false, vm.uiState.value.telemetryEnabled)
        assertEquals(
            com.fdbase.mobile.core.diagnostics.DiagnosticsRoute.WORKSPACE_SERVER,
            vm.uiState.value.diagnosticsRoute,
        )

        vm.effects.test {
            vm.load()
            advanceUntilIdle()
            assertEquals(SettingsEffect.SessionExpired, awaitItem())
        }
    }

    @Test
    fun `dismissFeedbackMessage clears active feedback banner cleanly`() = runTest {
        val vm = SettingsViewModel(
            endpoint = endpoint,
            apiClient = FakeSettingsApiClient(),
            credentialVault = FakeSettingsVault(),
            offlineCacheStore = FakeSettingsCacheStore(),
            themePreferenceStore = FakeThemePreferenceStore(),
        )
        vm.load()
        advanceUntilIdle()
        vm.copyDiagnosticSummary()
        advanceUntilIdle()
        assertEquals("已复制诊断摘要", vm.uiState.value.feedbackMessage)

        vm.dismissFeedbackMessage()
        assertNull(vm.uiState.value.feedbackMessage)
    }

    @Test
    fun `feedbackDescription draft survives ViewModel recreation via SavedStateHandle and clears on successful submit`() = runTest {
        val sharedHandle = androidx.lifecycle.SavedStateHandle()
        val diagnostics = FakeDiagnosticsService()

        val vm1 = SettingsViewModel(
            endpoint = endpoint,
            apiClient = FakeSettingsApiClient(),
            credentialVault = FakeSettingsVault(),
            offlineCacheStore = FakeSettingsCacheStore(),
            themePreferenceStore = FakeThemePreferenceStore(),
            diagnosticsService = diagnostics,
            savedStateHandle = sharedHandle,
        )
        vm1.onFeedbackDescriptionChanged("多维表加载更多后滚动位置略有跳动")
        assertEquals("多维表加载更多后滚动位置略有跳动", vm1.uiState.value.feedbackDescription)

        // Recreate ViewModel with same SavedStateHandle -> draft is restored immediately
        val vm2 = SettingsViewModel(
            endpoint = endpoint,
            apiClient = FakeSettingsApiClient(),
            credentialVault = FakeSettingsVault(),
            offlineCacheStore = FakeSettingsCacheStore(),
            themePreferenceStore = FakeThemePreferenceStore(),
            diagnosticsService = diagnostics,
            savedStateHandle = sharedHandle,
        )
        assertEquals("多维表加载更多后滚动位置略有跳动", vm2.uiState.value.feedbackDescription)

        // Submitting feedback clears draft from state & SavedStateHandle
        vm2.submitFeedback()
        advanceUntilIdle()
        assertEquals("", vm2.uiState.value.feedbackDescription)
        assertEquals("FB-1001", vm2.uiState.value.lastFeedbackTicketCode)

        val vm3 = SettingsViewModel(
            endpoint = endpoint,
            apiClient = FakeSettingsApiClient(),
            credentialVault = FakeSettingsVault(),
            offlineCacheStore = FakeSettingsCacheStore(),
            themePreferenceStore = FakeThemePreferenceStore(),
            diagnosticsService = diagnostics,
            savedStateHandle = sharedHandle,
        )
        assertEquals("", vm3.uiState.value.feedbackDescription)
    }
}

private class FakeDiagnosticsService : com.fdbase.mobile.core.diagnostics.DiagnosticsService {
    private var prefs = com.fdbase.mobile.core.diagnostics.DiagnosticsPreferencesSnapshot(installId = "inst_12345678")
    override suspend fun loadPreferences() = prefs
    override suspend fun setCrashReportingEnabled(enabled: Boolean) = prefs.copy(crashReportingEnabled = enabled).also { prefs = it }
    override suspend fun setTelemetryEnabled(enabled: Boolean) = prefs.copy(telemetryEnabled = enabled).also { prefs = it }
    override suspend fun setOnboardingConsent(enabled: Boolean) = prefs.copy(consentConfirmed = enabled).also { prefs = it }
    override suspend fun resetInstallId() = prefs.copy(installId = "inst_87654321").also { prefs = it }
    override suspend fun listPendingCrashes(): List<com.fdbase.mobile.core.diagnostics.PendingCrashReport> = emptyList()
    override suspend fun sendPendingCrash(id: String, userNote: String?) = AppResult.Success(Unit)
    override suspend fun discardPendingCrash(id: String) = Unit
    override suspend fun submitFeedback(submission: com.fdbase.mobile.core.diagnostics.FeedbackSubmission) =
        AppResult.Success(com.fdbase.mobile.core.diagnostics.FeedbackTicketReceipt(ticketCode = "FB-1001"))
    override suspend fun sendTelemetryIfDue(appVersion: String, osVersion: String) = false
}

private class FakeThemePreferenceStore(initial: ThemeMode = ThemeMode.SYSTEM) : ThemePreferenceStore {
    private val state = MutableStateFlow(initial)
    val current: ThemeMode get() = state.value
    override val themeMode: Flow<ThemeMode> = state
    override suspend fun setThemeMode(mode: ThemeMode) {
        state.value = mode
    }
}

private class FakeSettingsVault : CredentialVault {
    private val store = mutableMapOf<String, ServerCredentials>()
    override suspend fun saveCredentials(serverId: String, credentials: ServerCredentials) { store[serverId] = credentials }
    override suspend fun readCredentials(serverId: String): ServerCredentials? = store[serverId]
    override suspend fun saveBearerToken(serverId: String, token: String) = Unit
    override suspend fun readBearerToken(serverId: String): String? = store[serverId]?.bearerToken
    override suspend fun saveSessionCookie(serverId: String, cookie: String) = Unit
    override suspend fun readSessionCookie(serverId: String): String? = store[serverId]?.sessionCookie
    override suspend fun saveSpkiPins(serverId: String, pins: Set<String>) = Unit
    override suspend fun readSpkiPins(serverId: String): Set<String> = emptySet()
    override suspend fun clearServer(serverId: String) { store.remove(serverId) }
}

private class FakeSettingsCacheStore : OfflineCacheStore {
    private val servers = linkedMapOf<String, ServerProfile>()
    private var activeId: String? = null
    val wipedServers = mutableListOf<String>()
    val removedServers = mutableListOf<String>()

    override suspend fun clearServerCache(serverId: String) { wipedServers.add(serverId) }
    override suspend fun upsertServerProfile(profile: ServerProfile) { servers[profile.id] = profile }
    override suspend fun listServerProfiles(): List<ServerProfile> = servers.values.toList()
    override suspend fun getActiveServerProfile(): ServerProfile? = activeId?.let { servers[it] }
    override suspend fun setActiveServer(serverId: String) { activeId = serverId }
    override suspend fun removeServerProfile(serverId: String) {
        removedServers.add(serverId)
        servers.remove(serverId)
        if (activeId == serverId) activeId = null
    }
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

private class FakeSettingsApiClient : FdbaseApiClient {
    var sessions: List<ActiveAuthSession> = emptyList()
    var listSessionsResult: AppResult<List<ActiveAuthSession>>? = null
    var logoutCalls: Int = 0

    override suspend fun fetchCapabilities(baseUrl: String): AppResult<ServerCapabilities> =
        AppResult.Success(ServerCapabilities(serverVersion = "0.5.0"))
    override suspend fun fetchHealth(baseUrl: String): AppResult<ServerHealthResponse> = AppResult.Success(ServerHealthResponse())
    override suspend fun fetchCapabilitiesWithEtag(baseUrl: String, ifNoneMatch: String?): AppResult<CachedResponse<ServerCapabilities>> =
        AppResult.Success(CachedResponse(ServerCapabilities(), null, false))
    override suspend fun fetchShellBootstrap(endpoint: ServerEndpoint, ifNoneMatch: String?): AppResult<CachedResponse<ShellBootstrap>> =
        AppResult.Success(CachedResponse(ShellBootstrap(), null, false))
    override suspend fun fetchBrand(endpoint: ServerEndpoint): AppResult<BrandConfig> = AppResult.Success(BrandConfig())
    override suspend fun login(endpoint: ServerEndpoint, request: LoginRequest): AppResult<LoginResponse> = AppResult.Success(LoginResponse())
    override suspend fun fetchAuthMe(endpoint: ServerEndpoint): AppResult<ShellAuthMe> =
        AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
    override suspend fun listAuthSessions(endpoint: ServerEndpoint): AppResult<List<ActiveAuthSession>> =
        listSessionsResult ?: AppResult.Success(sessions)
    override suspend fun revokeAuthSession(endpoint: ServerEndpoint, sessionId: String): AppResult<Boolean> = AppResult.Success(true)
    override suspend fun logout(endpoint: ServerEndpoint): AppResult<Boolean> {
        logoutCalls++
        return AppResult.Success(true)
    }
    override suspend fun previewPairCode(baseUrl: String, code: String): AppResult<PairCodePreview> =
        AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
    override suspend fun redeemPairCode(baseUrl: String, request: PairCodeRedeemRequest): AppResult<PairCodeRedeemResponse> =
        AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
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
    override suspend fun fetchUiManifest(endpoint: ServerEndpoint): AppResult<UiManifest> = AppResult.Success(UiManifest())
    override suspend fun invokeExtensionRoute(endpoint: ServerEndpoint, slug: String, path: String, method: String, queryParams: Map<String, String>, bodyJson: String?, idempotencyKey: String?, extraHeaders: Map<String, String>): AppResult<String> =
        AppResult.Success("{}")
}
