package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.HumanError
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
import com.fdbase.mobile.core.model.ToneIrEndpointValidationResult
import com.fdbase.mobile.core.model.ToneIrEndpointValidator
import com.fdbase.mobile.core.model.UiManifest
import com.fdbase.mobile.core.model.VersionSkewEvaluator
import com.fdbase.mobile.core.model.VersionSkewState

/**
 * Full FDBase L2 HTTP API client covering multi-server discovery, authentication,
 * spaces/search, AI conversations, HITL approvals, dashboard, and UI manifest.
 */
interface FdbaseApiClient : CapabilitiesApi {
    fun evaluateVersionSkew(
        clientVersion: String,
        capabilities: ServerCapabilities,
    ): VersionSkewState = VersionSkewEvaluator.evaluate(clientVersion, capabilities)

    // --- Discovery & Shell ---
    suspend fun fetchHealth(baseUrl: String): AppResult<ServerHealthResponse>

    suspend fun fetchCapabilitiesWithEtag(
        baseUrl: String,
        ifNoneMatch: String? = null,
    ): AppResult<CachedResponse<ServerCapabilities>>

    suspend fun fetchCapabilitiesForSpace(
        endpoint: ServerEndpoint,
        spaceId: String? = null,
        clientVersion: String? = null,
    ): AppResult<ServerCapabilities> = fetchCapabilities(endpoint.baseUrl)

    suspend fun fetchShellBootstrap(
        endpoint: ServerEndpoint,
        ifNoneMatch: String? = null,
    ): AppResult<CachedResponse<ShellBootstrap>>

    suspend fun fetchBrand(endpoint: ServerEndpoint): AppResult<BrandConfig>

    // --- Authentication & Sessions ---
    suspend fun login(
        endpoint: ServerEndpoint,
        request: LoginRequest,
    ): AppResult<LoginResponse>

    suspend fun fetchAuthMe(endpoint: ServerEndpoint): AppResult<ShellAuthMe>

    suspend fun listAuthSessions(endpoint: ServerEndpoint): AppResult<List<ActiveAuthSession>>

    suspend fun revokeAuthSession(
        endpoint: ServerEndpoint,
        sessionId: String,
    ): AppResult<Boolean>

    suspend fun logout(endpoint: ServerEndpoint): AppResult<Boolean>

    suspend fun previewPairCode(
        baseUrl: String,
        code: String,
    ): AppResult<PairCodePreview>

    suspend fun redeemPairCode(
        baseUrl: String,
        request: PairCodeRedeemRequest,
    ): AppResult<PairCodeRedeemResponse>

    suspend fun listOidcProviders(baseUrl: String): AppResult<List<OidcProvider>>

    suspend fun exchangeDesktopOidcCode(
        baseUrl: String,
        request: DesktopExchangeRequest,
    ): AppResult<LoginResponse>

    // --- Spaces, Files & Search ---
    suspend fun listSpaces(endpoint: ServerEndpoint): AppResult<List<SpaceSummary>>

    suspend fun fetchSpaceTree(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String? = null,
    ): AppResult<List<FileTreeNode>>

    suspend fun fetchSpaceFile(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String,
    ): AppResult<SpaceFileContent>

    suspend fun fetchSpaceFileBytes(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String,
        maxBytes: Int = DEFAULT_MAX_BINARY_FILE_BYTES,
    ): AppResult<SpaceFileBinary> = AppResult.Failure(
        HumanError(
            title = "当前环境暂不支持二进制文件预览",
            message = "请升级客户端或联系管理员确认服务配置。",
            recoveryAction = ErrorRecoveryAction.DISMISS,
        ),
    )

    companion object {
        const val DEFAULT_MAX_BINARY_FILE_BYTES: Int = 10 * 1024 * 1024
    }

    suspend fun search(
        endpoint: ServerEndpoint,
        query: String,
        spaceSlug: String? = null,
        limit: Int? = null,
    ): AppResult<List<SearchHit>>

    // --- Workspace Hub Chat Plugin Proxy (`/api/v1/ext/routes/workspace-hub-chat/*`) ---
    suspend fun listConversations(
        endpoint: ServerEndpoint,
        spaceSlug: String? = null,
        limit: Int? = null,
        offset: Int? = null,
    ): AppResult<List<ConversationSummary>>

    suspend fun createConversation(
        endpoint: ServerEndpoint,
        request: CreateConversationRequest,
    ): AppResult<ConversationSummary>

    suspend fun fetchUnreadSummary(
        endpoint: ServerEndpoint,
        spaceSlug: String? = null,
    ): AppResult<ConversationUnreadSummary>

    suspend fun listMessages(
        endpoint: ServerEndpoint,
        conversationId: String,
        afterSeq: Long? = null,
        limit: Int? = null,
    ): AppResult<List<ChatMessage>>

    suspend fun sendMessage(
        endpoint: ServerEndpoint,
        conversationId: String,
        request: SendMessageRequest,
    ): AppResult<SendMessageResult>

    suspend fun sendMessage(
        endpoint: ServerEndpoint,
        conversationId: String,
        request: SendMessageRequest,
        idempotencyKey: String?,
    ): AppResult<SendMessageResult> = sendMessage(endpoint, conversationId, request)

    suspend fun triggerConversationRun(
        endpoint: ServerEndpoint,
        conversationId: String,
        request: TriggerConversationRunRequest,
    ): AppResult<TriggerConversationRunResult>

    suspend fun triggerConversationRun(
        endpoint: ServerEndpoint,
        conversationId: String,
        request: TriggerConversationRunRequest,
        idempotencyKey: String?,
    ): AppResult<TriggerConversationRunResult> = triggerConversationRun(endpoint, conversationId, request)

    suspend fun stopConversation(
        endpoint: ServerEndpoint,
        conversationId: String,
    ): AppResult<Boolean>

    suspend fun markConversationRead(
        endpoint: ServerEndpoint,
        conversationId: String,
        lastReadSeq: Long,
    ): AppResult<Boolean>

    // --- Host Headless Agent Run API (`/api/v1/agent/runs`) ---
    suspend fun createAgentRun(
        endpoint: ServerEndpoint,
        request: CreateAgentRunRequest,
    ): AppResult<StartAgentRunResult>

    suspend fun listAgentRuns(
        endpoint: ServerEndpoint,
        spaceSlug: String? = null,
        conversationId: String? = null,
        status: String? = null,
        limit: Int? = null,
        offset: Int? = null,
    ): AppResult<List<HeadlessAgentRun>>

    suspend fun getAgentRun(
        endpoint: ServerEndpoint,
        runId: String,
    ): AppResult<GetAgentRunResult>

    suspend fun cancelAgentRun(
        endpoint: ServerEndpoint,
        runId: String,
        reason: String? = null,
    ): AppResult<CancelAgentRunResult>

    suspend fun steerAgentRun(
        endpoint: ServerEndpoint,
        runId: String,
        request: SteerAgentRunRequest,
        idempotencyKey: String? = null,
    ): AppResult<SteerAgentRunResult> = AppResult.Failure(
        HumanError(
            title = "当前服务器暂不支持运行中追问",
            message = "请等待当前回复完成后再发送新消息。",
            recoveryAction = ErrorRecoveryAction.DISMISS,
            diagnostic = "status=404",
        ),
    )

    suspend fun submitAgentClarification(
        endpoint: ServerEndpoint,
        runId: String,
        questionId: String,
        request: SubmitClarificationRequest,
        idempotencyKey: String? = null,
    ): AppResult<SubmitClarificationResult> = AppResult.Failure(
        HumanError(
            title = "当前服务器暂不支持结构化澄清回复",
            message = "您可以直接在下方输入框补充说明。",
            recoveryAction = ErrorRecoveryAction.DISMISS,
            diagnostic = "status=404",
        ),
    )

    // --- HITL Approvals ---
    suspend fun listApprovals(
        endpoint: ServerEndpoint,
        status: String? = null,
        spaceSlug: String? = null,
        limit: Int? = null,
        offset: Int? = null,
    ): AppResult<List<ApprovalItem>>

    suspend fun fetchApprovalCount(
        endpoint: ServerEndpoint,
        status: String? = null,
        spaceSlug: String? = null,
    ): AppResult<ApprovalCountSummary>

    suspend fun fetchApproval(
        endpoint: ServerEndpoint,
        approvalId: String,
    ): AppResult<ApprovalItem>

    suspend fun fetchApprovalTimeline(
        endpoint: ServerEndpoint,
        approvalId: String,
    ): AppResult<List<ApprovalTimelineEntry>>

    suspend fun decideApproval(
        endpoint: ServerEndpoint,
        approvalId: String,
        decision: ApprovalDecision,
        idempotencyKey: String,
    ): AppResult<DecideApprovalResponse>

    // --- Dashboard & Extensions ---
    suspend fun fetchDashboardOverview(
        endpoint: ServerEndpoint,
        days: Int? = null,
        spaceSlug: String? = null,
    ): AppResult<DashboardOverview>

    suspend fun fetchUiManifest(endpoint: ServerEndpoint): AppResult<UiManifest>

    suspend fun invokeExtensionRoute(
        endpoint: ServerEndpoint,
        slug: String,
        path: String,
        method: String = "GET",
        queryParams: Map<String, String> = emptyMap(),
        bodyJson: String? = null,
        idempotencyKey: String? = null,
        extraHeaders: Map<String, String> = emptyMap(),
    ): AppResult<String>

    /**
     * Fetches a live `tone.blocks/v1` JSON document from a strictly validated relative
     * `tone_ir_endpoint` (`/api/v1/ext/routes/<slug>/<subpath>`), enforcing single-plugin isolation.
     */
    suspend fun fetchDynamicToneIrJson(
        endpoint: ServerEndpoint,
        toneIrEndpoint: String,
        expectedPluginSlug: String? = null,
    ): AppResult<String> {
        return when (val checked = ToneIrEndpointValidator.validate(toneIrEndpoint, expectedPluginSlug)) {
            is ToneIrEndpointValidationResult.Valid -> invokeExtensionRoute(
                endpoint = endpoint,
                slug = checked.pluginSlug,
                path = checked.subpath,
                method = "GET",
                queryParams = checked.queryParams,
            )

            is ToneIrEndpointValidationResult.Invalid -> AppResult.Failure(
                HumanError(
                    title = "无法加载扩展视图",
                    message = "扩展视图地址未通过安全校验，已自动拦截。",
                    recoveryAction = ErrorRecoveryAction.DISMISS,
                    diagnostic = checked.reason,
                ),
            )
        }
    }

    /**
     * Executes a Kinetic Ontology ActionType (`POST /api/v1/ontology/spaces/{slug}/namespaces/{namespace}/actions/{actionType}/execute`).
     */
    suspend fun executeOntologyAction(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        actionType: String,
        request: ExecuteOntologyActionRequest = ExecuteOntologyActionRequest(),
        idempotencyKey: String? = null,
    ): AppResult<OntologyActionExecuteResponse> = AppResult.Failure(
        HumanError(
            title = "当前环境暂不支持执行此操作",
            message = "请升级客户端或联系管理员确认服务配置。",
            recoveryAction = ErrorRecoveryAction.DISMISS,
        ),
    )

    /**
     * Executes multiple semantic Ontology object queries concurrently in 1 HTTP RTT
     * (`POST /api/v1/ontology/batch-query`) with fail-closed server-side OSP/PSP enforcement.
     */
    suspend fun batchQueryOntology(
        endpoint: ServerEndpoint,
        request: OntologyBatchQueryRequest,
    ): AppResult<OntologyBatchQueryResponse> = AppResult.Failure(
        HumanError(
            title = "当前环境暂不支持本体批量查询",
            message = "请升级客户端或联系管理员确认服务配置。",
            recoveryAction = ErrorRecoveryAction.DISMISS,
        ),
    )
}
