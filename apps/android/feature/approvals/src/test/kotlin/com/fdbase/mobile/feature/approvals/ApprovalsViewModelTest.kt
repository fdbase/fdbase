package com.fdbase.mobile.feature.approvals

import app.cash.turbine.test
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorCause
import com.fdbase.mobile.core.common.HumanErrorPresenter
import com.fdbase.mobile.core.database.OfflineCacheStore
import com.fdbase.mobile.core.database.OutboxMutation
import com.fdbase.mobile.core.model.ApprovalDecision
import com.fdbase.mobile.core.model.ApprovalDecisionAction
import com.fdbase.mobile.core.model.ApprovalItem
import com.fdbase.mobile.core.model.ApprovalRiskLevel
import com.fdbase.mobile.core.model.ApprovalStatus
import com.fdbase.mobile.core.model.ApprovalTimelineEntry
import com.fdbase.mobile.core.model.BrandConfig
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ConversationSummary
import com.fdbase.mobile.core.model.DashboardOverview
import com.fdbase.mobile.core.model.FileTreeNode
import com.fdbase.mobile.core.model.OidcProvider
import com.fdbase.mobile.core.model.PairCodePreview
import com.fdbase.mobile.core.model.ProblemError
import com.fdbase.mobile.core.model.SearchHit
import com.fdbase.mobile.core.model.ServerCapabilities
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.ShellAuthMe
import com.fdbase.mobile.core.model.ShellBootstrap
import com.fdbase.mobile.core.model.SpaceSummary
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
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

class ApprovalsViewModelTest {
    private val testDispatcher = StandardTestDispatcher()
    private val endpoint = ServerEndpoint(serverId = "srv_1", baseUrl = "https://approvals.example.com")

    @BeforeEach
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @AfterEach
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun `loadApprovals populates list and emits pending count`() = runTest {
        val sample = ApprovalItem(
            id = "apr_1",
            title = "批准合同折扣 15%",
            contextSummary = "客户年度续约方案",
            riskLevel = ApprovalRiskLevel.L2,
            status = ApprovalStatus.PENDING,
        )
        val api = FakeApprovalsApiClient().apply {
            approvalsList = listOf(sample)
        }
        val cache = FakeApprovalsCacheStore()
        val vm = ApprovalsViewModel(endpoint, api, cache)

        vm.effects.test {
            vm.loadApprovals()
            advanceUntilIdle()

            assertEquals(ApprovalsEffect.PendingCountChanged(1), awaitItem())
            assertEquals(1, vm.uiState.value.items.size)
            assertEquals("apr_1", vm.uiState.value.items.single().id)
            assertEquals(1, cache.readApprovals(endpoint.serverId).size)
        }
    }

    @Test
    fun `decide approve and reject pass UUID idempotency key and update status`() = runTest {
        val sample = ApprovalItem(
            id = "apr_2",
            title = "发布生产配置变更",
            riskLevel = ApprovalRiskLevel.L2,
            status = ApprovalStatus.PENDING,
        )
        val api = FakeApprovalsApiClient().apply {
            approvalsList = listOf(sample)
            detailApproval = sample
            timelineEntries = listOf(
                ApprovalTimelineEntry(
                    id = "t1",
                    approvalId = "apr_2",
                    actorName = "系统",
                    event = "发起审批",
                    createdAt = "2026-12-25T10:00:00Z",
                ),
            )
            decideResult = AppResult.Success(
                DecideApprovalResponse(
                    id = "apr_2",
                    status = ApprovalStatus.APPROVED,
                    approval = sample.copy(status = ApprovalStatus.APPROVED),
                ),
            )
        }
        val vm = ApprovalsViewModel(
            endpoint = endpoint,
            apiClient = api,
            offlineCacheStore = FakeApprovalsCacheStore(),
            idempotencyKeyGenerator = { "uuid-key-001" },
        )

        vm.loadApprovals()
        vm.openApprovalDetail("apr_2")
        advanceUntilIdle()

        vm.onDecisionNoteChanged("已核对条款，同意执行")
        vm.requestDecision(ApprovalDecisionAction.APPROVE)
        advanceUntilIdle()

        assertEquals("uuid-key-001", api.lastIdempotencyKey)
        assertEquals(ApprovalDecisionAction.APPROVE, api.lastDecision?.decision)
        assertEquals("已核对条款，同意执行", api.lastDecision?.note)
        assertEquals(ApprovalStatus.APPROVED, vm.uiState.value.selectedApproval?.status)
        assertEquals("已批准该项申请", vm.uiState.value.feedbackMessage)
    }

    @Test
    fun `decide failure surfaces calm HumanError without raw server detail`() = runTest {
        val sample = ApprovalItem(
            id = "apr_3",
            title = "采购申请",
            riskLevel = ApprovalRiskLevel.L1,
            status = ApprovalStatus.PENDING,
        )
        val api = FakeApprovalsApiClient().apply {
            detailApproval = sample
            decideResult = AppResult.Failure(
                HumanErrorPresenter.present(
                    ErrorCause.Problem(
                        ProblemError(
                            status = 409,
                            code = "approval.already_decided",
                            detail = "pg row version conflict at approvals_table",
                        ),
                    ),
                ),
            )
        }
        val vm = ApprovalsViewModel(endpoint, api, FakeApprovalsCacheStore())
        vm.openApprovalDetail("apr_3")
        advanceUntilIdle()

        vm.requestDecision(ApprovalDecisionAction.REJECT)
        advanceUntilIdle()

        val err = vm.uiState.value.error
        assertNotNull(err)
        assertEquals("该审批已被处理", err?.title)
        assertFalse(err?.message.orEmpty().contains("pg row"))
    }

    @Test
    fun `L3 high-risk approval triggers biometric confirmation effect before deciding`() = runTest {
        val l3 = ApprovalItem(
            id = "apr_l3",
            title = "核心数据导出",
            riskLevel = ApprovalRiskLevel.L3,
            status = ApprovalStatus.PENDING,
        )
        val api = FakeApprovalsApiClient().apply {
            detailApproval = l3
            decideResult = AppResult.Success(
                DecideApprovalResponse(
                    id = "apr_l3",
                    status = ApprovalStatus.APPROVED,
                    approval = l3.copy(status = ApprovalStatus.APPROVED),
                ),
            )
        }
        val vm = ApprovalsViewModel(endpoint, api, FakeApprovalsCacheStore())
        vm.openApprovalDetail("apr_l3")
        advanceUntilIdle()

        vm.effects.test {
            vm.requestDecision(ApprovalDecisionAction.APPROVE)
            advanceUntilIdle()

            val effect = awaitItem()
            assertTrue(effect is ApprovalsEffect.RequestBiometricConfirmation)
            assertEquals(0, api.decideCalls)

            vm.onBiometricVerificationResult(ApprovalDecisionAction.APPROVE, succeeded = true)
            advanceUntilIdle()
            assertEquals(1, api.decideCalls)
            awaitItem() // PendingCountChanged
        }
    }

    @Test
    fun `biometric failure surfaces fail-closed fallback state and never submits decision`() = runTest {
        val l3 = ApprovalItem(
            id = "apr_l3_fail",
            title = "核心数据删除",
            riskLevel = ApprovalRiskLevel.L3,
            status = ApprovalStatus.PENDING,
        )
        val api = FakeApprovalsApiClient().apply {
            detailApproval = l3
        }
        val vm = ApprovalsViewModel(endpoint, api, FakeApprovalsCacheStore())
        vm.openApprovalDetail("apr_l3_fail")
        advanceUntilIdle()

        vm.onBiometricVerificationResult(ApprovalDecisionAction.REJECT, succeeded = false)
        assertEquals(ApprovalDecisionAction.REJECT, vm.uiState.value.biometricFallbackAction)
        assertEquals(0, api.decideCalls)

        vm.dismissBiometricFallback()
        assertEquals(null, vm.uiState.value.biometricFallbackAction)
    }

    @Test
    fun `decisionNote draft survives ViewModel recreation via SavedStateHandle, is isolated per approval, and clears on submit`() = runTest {
        val sharedHandle = androidx.lifecycle.SavedStateHandle()
        val apr1 = ApprovalItem(
            id = "apr_draft_1",
            title = "合同审批 1",
            riskLevel = ApprovalRiskLevel.L1,
            status = ApprovalStatus.PENDING,
        )
        val apr2 = ApprovalItem(
            id = "apr_draft_2",
            title = "合同审批 2",
            riskLevel = ApprovalRiskLevel.L1,
            status = ApprovalStatus.PENDING,
        )
        val api = FakeApprovalsApiClient().apply {
            approvalsList = listOf(apr1, apr2)
            detailApproval = apr1
            decideResult = AppResult.Success(
                DecideApprovalResponse(
                    id = "apr_draft_1",
                    status = ApprovalStatus.APPROVED,
                    approval = apr1.copy(status = ApprovalStatus.APPROVED),
                ),
            )
        }
        val cache = FakeApprovalsCacheStore()

        val vm1 = ApprovalsViewModel(endpoint, api, cache, savedStateHandle = sharedHandle)
        vm1.openApprovalDetail("apr_draft_1")
        advanceUntilIdle()
        vm1.onDecisionNoteChanged("待核对预算明细")
        assertEquals("待核对预算明细", vm1.uiState.value.decisionNote)

        // Switching to apr_draft_2 starts empty and keeps apr_draft_1 isolated
        api.detailApproval = apr2
        vm1.openApprovalDetail("apr_draft_2")
        advanceUntilIdle()
        assertEquals("", vm1.uiState.value.decisionNote)
        vm1.onDecisionNoteChanged("第二个审批备注")

        // Recreate ViewModel with same SavedStateHandle -> reopening apr_draft_1 restores its draft
        api.detailApproval = apr1
        val vm2 = ApprovalsViewModel(endpoint, api, cache, savedStateHandle = sharedHandle)
        vm2.openApprovalDetail("apr_draft_1")
        advanceUntilIdle()
        assertEquals("待核对预算明细", vm2.uiState.value.decisionNote)

        // Submitting decision clears draft from SavedStateHandle
        vm2.requestDecision(ApprovalDecisionAction.APPROVE)
        advanceUntilIdle()
        assertEquals("", vm2.uiState.value.decisionNote)

        val vm3 = ApprovalsViewModel(endpoint, api, cache, savedStateHandle = sharedHandle)
        vm3.openApprovalDetail("apr_draft_1")
        advanceUntilIdle()
        assertEquals("", vm3.uiState.value.decisionNote)

        // apr_draft_2 draft remains intact
        api.detailApproval = apr2
        vm3.openApprovalDetail("apr_draft_2")
        advanceUntilIdle()
        assertEquals("第二个审批备注", vm3.uiState.value.decisionNote)
    }
}

private class FakeApprovalsCacheStore : OfflineCacheStore {
    private val approvals = mutableMapOf<String, List<ApprovalItem>>()

    override suspend fun clearServerCache(serverId: String) = Unit
    override suspend fun upsertServerProfile(profile: ServerProfile) = Unit
    override suspend fun listServerProfiles(): List<ServerProfile> = emptyList()
    override suspend fun getActiveServerProfile(): ServerProfile? = null
    override suspend fun setActiveServer(serverId: String) = Unit
    override suspend fun removeServerProfile(serverId: String) = Unit
    override suspend fun cacheSpaces(serverId: String, spaces: List<SpaceSummary>) = Unit
    override suspend fun readSpaces(serverId: String): List<SpaceSummary> = emptyList()
    override fun observeSpaces(serverId: String): Flow<List<SpaceSummary>> = emptyFlow()
    override suspend fun cacheConversations(serverId: String, conversations: List<ConversationSummary>) = Unit
    override suspend fun readConversations(serverId: String): List<ConversationSummary> = emptyList()
    override fun observeConversations(serverId: String): Flow<List<ConversationSummary>> = emptyFlow()
    override suspend fun cacheMessages(serverId: String, conversationId: String, messages: List<ChatMessage>) = Unit
    override suspend fun readMessages(serverId: String, conversationId: String): List<ChatMessage> = emptyList()
    override fun observeMessages(serverId: String, conversationId: String): Flow<List<ChatMessage>> = emptyFlow()
    override suspend fun cacheApprovals(serverId: String, approvals: List<ApprovalItem>) { this.approvals[serverId] = approvals }
    override suspend fun readApprovals(serverId: String): List<ApprovalItem> = approvals[serverId].orEmpty()
    override fun observeApprovals(serverId: String): Flow<List<ApprovalItem>> = emptyFlow()
    override suspend fun cacheBrand(serverId: String, brand: BrandConfig, etag: String?) = Unit
    override suspend fun readBrand(serverId: String): BrandConfig? = null
    override suspend fun enqueueOutboxMutation(mutation: OutboxMutation) = Unit
    override suspend fun listPendingOutboxMutations(serverId: String): List<OutboxMutation> = emptyList()
    override suspend fun recordOutboxFailure(idempotencyKey: String, lastError: String?) = Unit
    override suspend fun removeOutboxMutation(idempotencyKey: String) = Unit
}

private class FakeApprovalsApiClient : FdbaseApiClient {
    var approvalsList: List<ApprovalItem> = emptyList()
    var detailApproval: ApprovalItem? = null
    var timelineEntries: List<ApprovalTimelineEntry> = emptyList()
    var decideResult: AppResult<DecideApprovalResponse> = AppResult.Success(DecideApprovalResponse())
    var decideCalls: Int = 0
    var lastDecision: ApprovalDecision? = null
    var lastIdempotencyKey: String? = null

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
        AppResult.Success(approvalsList)
    override suspend fun fetchApprovalCount(endpoint: ServerEndpoint, status: String?, spaceSlug: String?): AppResult<ApprovalCountSummary> =
        AppResult.Success(ApprovalCountSummary(pending = approvalsList.size, count = approvalsList.size))
    override suspend fun fetchApproval(endpoint: ServerEndpoint, approvalId: String): AppResult<ApprovalItem> =
        detailApproval?.let { AppResult.Success(it) }
            ?: AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
    override suspend fun fetchApprovalTimeline(endpoint: ServerEndpoint, approvalId: String): AppResult<List<ApprovalTimelineEntry>> =
        AppResult.Success(timelineEntries)
    override suspend fun decideApproval(
        endpoint: ServerEndpoint,
        approvalId: String,
        decision: ApprovalDecision,
        idempotencyKey: String,
    ): AppResult<DecideApprovalResponse> {
        decideCalls++
        lastDecision = decision
        lastIdempotencyKey = idempotencyKey
        return decideResult
    }
    override suspend fun fetchDashboardOverview(endpoint: ServerEndpoint, days: Int?, spaceSlug: String?): AppResult<DashboardOverview> =
        AppResult.Success(DashboardOverview())
    override suspend fun fetchUiManifest(endpoint: ServerEndpoint): AppResult<UiManifest> = AppResult.Success(UiManifest())
    override suspend fun invokeExtensionRoute(endpoint: ServerEndpoint, slug: String, path: String, method: String, queryParams: Map<String, String>, bodyJson: String?, idempotencyKey: String?, extraHeaders: Map<String, String>): AppResult<String> =
        AppResult.Success("{}")
}
