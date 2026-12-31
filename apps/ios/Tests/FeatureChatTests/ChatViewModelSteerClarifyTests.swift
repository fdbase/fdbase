import FDBCore
import FeatureChat
import Foundation
import Testing
import ToneIR
import ToneUI

private actor MockInteractiveAPIClient: FDBAPIClientProtocol {
    var messagesResult: Result<[ChatMessage], any Error> = .success([])
    var sendResult: Result<SendMessageResult, any Error> = .success(SendMessageResult())
    var triggerRunResult: Result<TriggerAgentRunResult, any Error> = .failure(
        FDBAppError.pluginUnavailable(slug: FDBExtensionSlugs.workspaceHubChat)
    )
    var steerResult: Result<SteerRunResponse, any Error> = .success(
        SteerRunResponse(runID: "run_1", steerID: "st_1", status: "queued")
    )
    var clarifyResult: Result<ClarifyAnswerResponse, any Error> = .success(
        ClarifyAnswerResponse(runID: "run_1", questionID: "q_1", status: "answered")
    )

    var sendPayloads: [String] = []
    var steerCalls: [(runID: String, request: SteerRunRequest)] = []
    var clarifyCalls: [(runID: String, questionID: String, request: ClarifyAnswerRequest)] = []
    var markedReadSeqs: [Int64] = []
    var listMessagesCallCount = 0

    func setMessagesResult(_ result: Result<[ChatMessage], any Error>) {
        messagesResult = result
    }

    func setSendResult(_ result: Result<SendMessageResult, any Error>) {
        sendResult = result
    }

    func setSteerResult(_ result: Result<SteerRunResponse, any Error>) {
        steerResult = result
    }

    func setClarifyResult(_ result: Result<ClarifyAnswerResponse, any Error>) {
        clarifyResult = result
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
    func listSpaces(endpoint: ServerEndpoint) async throws -> [SpaceSummary] { [] }
    func fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?) async throws -> [FileTreeNode] { [] }
    func fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String) async throws -> FileContent { FileContent() }
    func downloadSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String, maxBytes: Int) async throws -> SpaceBinaryFile {
        throw FDBAppError.httpStatus(404, rawBody: nil)
    }
    func search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?) async throws -> [SearchHit] { [] }
    func listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ConversationSummary] { [] }
    func createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest) async throws -> ConversationSummary {
        ConversationSummary(id: "c1", title: "对话")
    }
    func fetchUnreadSummary(endpoint: ServerEndpoint, spaceSlug: String?) async throws -> ConversationUnreadSummary { ConversationUnreadSummary() }

    func listMessages(endpoint: ServerEndpoint, conversationID: String, afterSeq: Int64?, limit: Int?) async throws -> [ChatMessage] {
        listMessagesCallCount += 1
        return try messagesResult.get()
    }

    func sendMessage(endpoint: ServerEndpoint, conversationID: String, request: SendMessageRequest) async throws -> SendMessageResult {
        sendPayloads.append(request.content)
        return try sendResult.get()
    }

    func triggerConversationAgentRun(endpoint: ServerEndpoint, conversationID: String, request: TriggerAgentRunRequest) async throws -> TriggerAgentRunResult {
        try triggerRunResult.get()
    }

    func cancelAgentRun(endpoint: ServerEndpoint, runID: String, reason: String?) async throws -> CancelAgentRunResult {
        CancelAgentRunResult(run: HeadlessAgentRun(id: runID, status: "aborted"), canceled: true)
    }

    func steerAgentRun(endpoint: ServerEndpoint, runID: String, request: SteerRunRequest) async throws -> SteerRunResponse {
        steerCalls.append((runID: runID, request: request))
        return try steerResult.get()
    }

    func answerAgentClarification(
        endpoint: ServerEndpoint,
        runID: String,
        questionID: String,
        request: ClarifyAnswerRequest
    ) async throws -> ClarifyAnswerResponse {
        clarifyCalls.append((runID: runID, questionID: questionID, request: request))
        return try clarifyResult.get()
    }

    func stopConversation(endpoint: ServerEndpoint, conversationID: String) async throws -> Bool { true }

    func markConversationRead(endpoint: ServerEndpoint, conversationID: String, lastReadSeq: Int64) async throws -> Bool {
        markedReadSeqs.append(lastReadSeq)
        return true
    }

    func listApprovals(endpoint: ServerEndpoint, status: String?, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ApprovalItem] { [] }
    func fetchApprovalCount(endpoint: ServerEndpoint, status: String?, spaceSlug: String?) async throws -> ApprovalCountSummary { ApprovalCountSummary() }
    func fetchApproval(endpoint: ServerEndpoint, approvalID: String) async throws -> ApprovalItem { ApprovalItem(id: approvalID, title: "审批") }
    func fetchApprovalTimeline(endpoint: ServerEndpoint, approvalID: String) async throws -> [ApprovalTimelineEntry] { [] }
    func decideApproval(endpoint: ServerEndpoint, approvalID: String, decision: ApprovalDecision, idempotencyKey: String) async throws -> DecideApprovalResponse { DecideApprovalResponse() }
    func fetchDashboardOverview(endpoint: ServerEndpoint, days: Int?, spaceSlug: String?) async throws -> DashboardOverview { DashboardOverview() }
    func fetchUIManifest(endpoint: ServerEndpoint) async throws -> UIManifest {
        UIManifest(extensions: [UIManifestExtension(slug: FDBExtensionSlugs.workspaceHubChat, enabled: true, status: "ready")])
    }
}

private actor MockInteractiveOfflineCache: OfflineCacheStoreProtocol {
    func clearServerCache(serverID: String) async throws {}
    func upsertServerProfile(_ profile: ServerProfile) async throws {}
    func listServerProfiles() async throws -> [ServerProfile] { [] }
    func getActiveServerProfile() async throws -> ServerProfile? { nil }
    func setActiveServer(serverID: String) async throws {}
    func removeServerProfile(serverID: String) async throws {}
    func cacheSpaces(_ spaces: [SpaceSummary], for serverID: String) async throws {}
    func readSpaces(for serverID: String) async throws -> [SpaceSummary] { [] }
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

private final class MockInteractiveSSEClient: FDBSSEClientProtocol, @unchecked Sendable {
    private let runEventsResult: Result<[SSEFrame], any Error>
    private let conversationFrames: [SSEFrame]
    private(set) var receivedRunIDs: [String] = []
    private(set) var receivedLastEventIDs: [String?] = []
    private(set) var conversationFallbackCallCount = 0

    init(
        runEventsResult: Result<[SSEFrame], any Error> = .success([]),
        conversationFrames: [SSEFrame] = []
    ) {
        self.runEventsResult = runEventsResult
        self.conversationFrames = conversationFrames
    }

    func streamAgentRunEvents(
        endpoint: ServerEndpoint,
        runID: String,
        lastEventID: String?,
        afterSeq: Int64?
    ) -> AsyncThrowingStream<SSEFrame, any Error> {
        receivedRunIDs.append(runID)
        receivedLastEventIDs.append(lastEventID)
        let result = runEventsResult
        return AsyncThrowingStream { continuation in
            switch result {
            case let .success(frames):
                for frame in frames {
                    continuation.yield(frame)
                }
                continuation.finish()
            case let .failure(error):
                continuation.finish(throwing: error)
            }
        }
    }

    func streamConversationEvents(
        endpoint: ServerEndpoint,
        conversationID: String,
        afterSeq: Int64?,
        runID: String?
    ) -> AsyncThrowingStream<SSEFrame, any Error> {
        conversationFallbackCallCount += 1
        let frames = conversationFrames
        return AsyncThrowingStream { continuation in
            for frame in frames {
                continuation.yield(frame)
            }
            continuation.finish()
        }
    }

    func streamAuthEvents(endpoint: ServerEndpoint, lastEventID: String?) -> AsyncThrowingStream<SSEFrame, any Error> {
        AsyncThrowingStream { $0.finish() }
    }
}

@Suite("ChatViewModel ADR-0017 Steer, Clarify, Resume & Degradation")
struct ChatViewModelSteerClarifyTests {
    private let endpoint = ServerEndpoint(serverID: "srv_1", baseURL: "https://team.example.com")

    @MainActor
    @Test("Resumes /agent/runs/{id}/events with Last-Event-ID and converges on buffer.gap + run.snapshot")
    func runEventsResumeAndBufferGapSnapshotConvergence() async throws {
        let api = MockInteractiveAPIClient()
        let cache = MockInteractiveOfflineCache()

        let frames: [SSEFrame] = [
            SSEFrame(id: "41", event: "text_delta", data: #"{"data":{"run_id":"run_42","delta":"部分片段"}}"#, seq: 41),
            SSEFrame(id: "45", event: "buffer.gap", data: #"{"data":{"run_id":"run_42"}}"#, seq: 45),
            SSEFrame(
                id: "46",
                event: "run.snapshot",
                data: #"{"data":{"run_id":"run_42","message_id":"m_42","seq":12,"status":"completed","content_md":"权威完整快照文本"}}"#,
                seq: 46
            ),
        ]
        let sse = MockInteractiveSSEClient(runEventsResult: .success(frames))
        let vm = ChatViewModel(
            endpoint: endpoint,
            conversationID: "conv_1",
            apiClient: api,
            sseClient: sse,
            offlineCacheStore: cache,
            readReceiptDebounceNanoseconds: 0,
            streamCoalesceNanoseconds: 0
        )

        vm.startSSEStream(runID: "run_42")
        await vm.waitForStreamCompletion()
        await vm.flushPendingReadReceipt()

        #expect(sse.receivedRunIDs == ["run_42"])
        #expect(vm.lastRunEventID == "46")
        #expect(await api.listMessagesCallCount == 1)
        let finalized = try #require(vm.messages.last?.message)
        #expect(finalized.id == "m_42")
        #expect(finalized.content == "权威完整快照文本")
        #expect(vm.isStreaming == false)
        #expect(await api.markedReadSeqs.last == 12)
    }

    @MainActor
    @Test("Steers active run with client_send_key, updates queued->folded, and falls back to sendMessage on 409")
    func steerLifecycleAnd409TerminalFallback() async throws {
        let api = MockInteractiveAPIClient()
        let cache = MockInteractiveOfflineCache()
        await api.setSteerResult(.success(SteerRunResponse(runID: "run_steer", steerID: "st_9", status: "queued")))

        let vm = ChatViewModel(
            endpoint: endpoint,
            conversationID: "conv_steer",
            apiClient: api,
            sseClient: MockInteractiveSSEClient(),
            offlineCacheStore: cache,
            readReceiptDebounceNanoseconds: 0,
            streamCoalesceNanoseconds: 0
        )

        await vm.handleSSEFrame(SSEFrame(id: "1", event: "agent.run.started", data: #"{"run_id":"run_steer"}"#, seq: 1))
        #expect(vm.canSteerActiveRun == true)

        vm.composerInput = "请优先列出财务风险"
        await vm.steerActiveRun()

        let steerCalls = await api.steerCalls
        #expect(steerCalls.count == 1)
        #expect(steerCalls[0].runID == "run_steer")
        #expect(steerCalls[0].request.content == "请优先列出财务风险")
        #expect(!steerCalls[0].request.clientSendKey.isEmpty)
        #expect(vm.streamingTurn?.steerQueue.first?.status == .queued)

        await vm.handleSSEFrame(
            SSEFrame(id: "2", event: "steer.folded", data: #"{"data":{"run_id":"run_steer","steer_id":"st_9"}}"#, seq: 2)
        )
        #expect(vm.streamingTurn?.steerQueue.first?.status == .folded)

        // Now simulate 409 Conflict (run already terminated) -> auto-fallback to standard sendMessage()
        await api.setSteerResult(.failure(FDBAppError.httpStatus(409, rawBody: nil)))
        await api.setSendResult(
            .success(
                SendMessageResult(
                    userMessage: ChatMessage(id: "u_fallback", conversationID: "conv_steer", role: .user, content: "补充新问题", seq: 20),
                    lastSeq: 20
                )
            )
        )

        vm.composerInput = "补充新问题"
        await vm.steerActiveRun()

        #expect(await api.sendPayloads == ["补充新问题"])
        #expect(vm.error == nil)
    }

    @MainActor
    @Test("Clarification card strips (Recommended)/(推荐) for display, submits raw option.value verbatim, and restores draft on abort")
    func clarificationOptionFormattingAndAbortDraftRecovery() async throws {
        let api = MockInteractiveAPIClient()
        let cache = MockInteractiveOfflineCache()
        let vm = ChatViewModel(
            endpoint: endpoint,
            conversationID: "conv_clarify",
            apiClient: api,
            sseClient: MockInteractiveSSEClient(),
            offlineCacheStore: cache,
            readReceiptDebounceNanoseconds: 0,
            streamCoalesceNanoseconds: 0
        )

        let clarifyPayload = """
        {"data":{"run_id":"run_c1","question_id":"q_100","prompt":"选择目标发布环境","multi_select":false,"allow_free_text":true,"options":[{"id":"opt_prod","label":"生产环境（推荐）","value":"prod_raw_token"},{"id":"opt_stage","label":"Staging (Recommended)","value":"stage_raw_token"}]}}
        """
        await vm.handleSSEFrame(SSEFrame(id: "10", event: "clarification.requested", data: clarifyPayload, seq: 10))

        let question = try #require(vm.streamingTurn?.pendingClarification)
        #expect(question.questionID == "q_100")
        #expect(question.options[0].displayLabel == "生产环境")
        #expect(question.options[0].isRecommended == true)
        #expect(question.options[0].value == "prod_raw_token")
        #expect(question.options[1].displayLabel == "Staging")
        #expect(question.options[1].isRecommended == true)

        await vm.submitClarificationAnswer(selectedValues: ["prod_raw_token"], freeText: "先灰度 10%")
        let calls = await api.clarifyCalls
        #expect(calls.count == 1)
        #expect(calls[0].questionID == "q_100")
        #expect(calls[0].request.selectedValues == ["prod_raw_token"])
        #expect(calls[0].request.freeText == "先灰度 10%")
        #expect(vm.streamingTurn?.pendingClarification == nil)

        // Second clarification: user types draft free-text, then run unexpectedly aborts -> draft returns to composerInput
        await vm.handleSSEFrame(SSEFrame(id: "11", event: "clarification.requested", data: clarifyPayload, seq: 11))
        vm.clarificationDraftFreeText = "请保留未提交的详细说明"
        await vm.handleSSEFrame(SSEFrame(id: "12", event: "run.aborted", data: #"{"data":{"run_id":"run_c1","code":"timeout"}}"#, seq: 12))

        #expect(vm.composerInput == "请保留未提交的详细说明")
        #expect(vm.clarificationDraftFreeText.isEmpty)
        #expect(vm.isStreaming == false)
    }

    @MainActor
    @Test("Cross-device approval.decided dismisses pendingApprovalPreview immediately without flicker")
    func crossDeviceApprovalDecidedDismissesPreview() async throws {
        let api = MockInteractiveAPIClient()
        let cache = MockInteractiveOfflineCache()
        let vm = ChatViewModel(
            endpoint: endpoint,
            conversationID: "conv_appr",
            apiClient: api,
            sseClient: MockInteractiveSSEClient(),
            offlineCacheStore: cache,
            streamCoalesceNanoseconds: 0
        )

        let reqPayload = """
        {"data":{"run_id":"run_a1","approval_id":"appr_77","title":"更新生产路由","summary":"将修改 2 条网关规则","risk_level":"L3","affected_resources":["gw/prod-1","gw/prod-2"]}}
        """
        await vm.handleSSEFrame(SSEFrame(id: "1", event: "approval.requested", data: reqPayload, seq: 1))
        let preview = try #require(vm.streamingTurn?.pendingApprovalPreview)
        #expect(preview.approvalID == "appr_77")
        #expect(preview.riskLevel == .l3)
        #expect(preview.affectedResources.count == 2)

        let started = ContinuousClock.now
        await vm.handleSSEFrame(
            SSEFrame(id: "2", event: "approval.decided", data: #"{"data":{"approval_id":"appr_77","decision":"approved"}}"#, seq: 2)
        )
        let elapsed = ContinuousClock.now - started

        #expect(vm.streamingTurn?.pendingApprovalPreview == nil)
        #expect(elapsed < .milliseconds(200))
    }

    @MainActor
    @Test("4-tuple ToolPartCompositeKey isolates repeated call_0 across distinct part_index steps")
    func compositeKeyIsolatesRepeatedToolCallZero() async throws {
        let api = MockInteractiveAPIClient()
        let cache = MockInteractiveOfflineCache()
        let vm = ChatViewModel(
            endpoint: endpoint,
            conversationID: "conv_tools",
            apiClient: api,
            sseClient: MockInteractiveSSEClient(),
            offlineCacheStore: cache,
            streamCoalesceNanoseconds: 0
        )

        await vm.handleSSEFrame(
            SSEFrame(
                id: "1",
                event: "tool_start",
                data: #"{"data":{"run_id":"run_t1","message_id":"m1","part_index":0,"step_id":"call_0","tool_name":"kb_search","payload":{"human_summary":"检索文档 A"}}}"#,
                seq: 1
            )
        )
        await vm.handleSSEFrame(
            SSEFrame(
                id: "2",
                event: "tool_start",
                data: #"{"data":{"run_id":"run_t1","message_id":"m1","part_index":1,"step_id":"call_0","tool_name":"table_query","payload":{"human_summary":"检索数据表 B"}}}"#,
                seq: 2
            )
        )
        await vm.handleSSEFrame(
            SSEFrame(
                id: "3",
                event: "tool_end",
                data: #"{"data":{"run_id":"run_t1","message_id":"m1","part_index":0,"step_id":"call_0","tool_name":"kb_search","payload":{"status":"completed","duration_ms":25}}}"#,
                seq: 3
            )
        )

        let calls = try #require(vm.streamingTurn?.toolCalls)
        #expect(calls.count == 2)
        #expect(calls[0].status == .completed)
        #expect(calls[0].durationMs == 25)
        #expect(calls[1].status == .running)
        #expect(calls[1].toolName == "table_query")
    }

    @MainActor
    @Test("Gracefully degrades on HTTP 404 for /events, /steer, and /clarify without error banners")
    func gracefulCapabilityDegradationOn404() async {
        let api = MockInteractiveAPIClient()
        let cache = MockInteractiveOfflineCache()
        await api.setSteerResult(.failure(FDBAppError.httpStatus(404, rawBody: nil)))
        await api.setClarifyResult(.failure(FDBAppError.httpStatus(404, rawBody: nil)))
        await api.setSendResult(
            .success(
                SendMessageResult(
                    userMessage: ChatMessage(id: "u_legacy", conversationID: "conv_deg", role: .user, content: "降级发送", seq: 3),
                    lastSeq: 3
                )
            )
        )

        let sse = MockInteractiveSSEClient(
            runEventsResult: .failure(FDBAppError.httpStatus(404, rawBody: nil)),
            conversationFrames: [
                SSEFrame(id: "5", event: "text_delta", data: #"{"data":{"run_id":"run_legacy","delta":"兼容旧端流式输出"}}"#, seq: 5),
                SSEFrame(id: "6", event: "run.completed", data: #"{"data":{"run_id":"run_legacy","seq":4}}"#, seq: 6),
            ]
        )

        let vm = ChatViewModel(
            endpoint: endpoint,
            conversationID: "conv_deg",
            apiClient: api,
            sseClient: sse,
            offlineCacheStore: cache,
            readReceiptDebounceNanoseconds: 0,
            streamCoalesceNanoseconds: 0
        )

        // 1. /events returns 404 -> falls back silently to streamConversationEvents
        vm.startSSEStream(runID: "run_legacy")
        await vm.waitForStreamCompletion()
        #expect(vm.supportsRunEventsStream == false)
        #expect(sse.conversationFallbackCallCount == 1)
        #expect(vm.messages.last?.message.content == "兼容旧端流式输出")
        #expect(vm.error == nil)

        // 2. /steer returns 404 -> disables supportsSteerEndpoint, falls back silently to sendMessage
        await vm.handleSSEFrame(SSEFrame(id: "7", event: "agent.run.started", data: #"{"run_id":"run_legacy_2"}"#, seq: 7))
        vm.composerInput = "降级发送"
        await vm.steerActiveRun()
        #expect(vm.supportsSteerEndpoint == false)
        #expect(vm.canSteerActiveRun == false)
        #expect(vm.error == nil)

        // 3. /clarify returns 404 -> disables supportsClarifyEndpoint, clears pending card with zero error banner
        await vm.handleSSEFrame(
            SSEFrame(
                id: "8",
                event: "clarification.requested",
                data: #"{"data":{"run_id":"run_legacy_2","question_id":"q_404","prompt":"确认？","options":[{"label":"是","value":"yes"}]}}"#,
                seq: 8
            )
        )
        await vm.submitClarificationAnswer(selectedValues: ["yes"], freeText: nil)
        #expect(vm.supportsClarifyEndpoint == false)
        #expect(vm.streamingTurn?.pendingClarification == nil)
        #expect(vm.error == nil)
    }

    @MainActor
    @Test("L-10: reason == reset suppresses turn-completion read-receipt side effects")
    func reasonResetSuppressesReadReceiptSideEffects() async {
        let api = MockInteractiveAPIClient()
        let cache = MockInteractiveOfflineCache()
        let vm = ChatViewModel(
            endpoint: endpoint,
            conversationID: "conv_reset",
            apiClient: api,
            sseClient: MockInteractiveSSEClient(),
            offlineCacheStore: cache,
            readReceiptDebounceNanoseconds: 0,
            streamCoalesceNanoseconds: 0
        )

        await vm.handleSSEFrame(SSEFrame(id: "1", event: "text_delta", data: #"{"data":{"run_id":"run_r1","delta":"同步中"}}"#, seq: 1))
        await vm.handleSSEFrame(
            SSEFrame(id: "2", event: "run.completed", data: #"{"data":{"run_id":"run_r1","seq":9,"reason":"reset"}}"#, seq: 2)
        )
        await vm.flushPendingReadReceipt()

        #expect(vm.isStreaming == false)
        #expect(await api.markedReadSeqs.isEmpty)
    }
}
