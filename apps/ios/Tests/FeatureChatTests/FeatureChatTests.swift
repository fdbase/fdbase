import FDBCore
import FeatureChat
import Foundation
import Testing
import ToneIR
import ToneUI

private actor MockChatAPIClient: FDBAPIClientProtocol {
    var messagesResult: Result<[ChatMessage], any Error> = .success([])
    var sendResult: Result<SendMessageResult, any Error> = .success(SendMessageResult())
    var triggerRunResult: Result<TriggerAgentRunResult, any Error> = .failure(
        FDBAppError.pluginUnavailable(slug: FDBExtensionSlugs.workspaceHubChat)
    )
    var manifestResult: UIManifest = UIManifest(
        extensions: [UIManifestExtension(slug: FDBExtensionSlugs.workspaceHubChat, enabled: true, status: "ready")]
    )
    var markedReadSeqs: [Int64] = []
    var stopCallCount = 0
    var sendPayloads: [String] = []
    var triggerRunPrompts: [String] = []
    var canceledRunIDs: [String] = []
    var binaryByKey: [String: SpaceBinaryFile] = [:]
    var downloadedPaths: [String] = []

    func setBinaryFiles(_ map: [String: SpaceBinaryFile]) {
        binaryByKey = map
    }

    func setMessagesResult(_ result: Result<[ChatMessage], any Error>) {
        messagesResult = result
    }

    func setSendResult(_ result: Result<SendMessageResult, any Error>) {
        sendResult = result
    }

    func setTriggerRunResult(_ result: Result<TriggerAgentRunResult, any Error>) {
        triggerRunResult = result
    }

    func setManifestResult(_ manifest: UIManifest) {
        manifestResult = manifest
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
    func downloadSpaceFile(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String,
        maxBytes: Int
    ) async throws -> SpaceBinaryFile {
        downloadedPaths.append("\(spaceSlug)::\(path)")
        if let file = binaryByKey["\(spaceSlug)::\(path)"] {
            return file
        }
        throw FDBAppError.httpStatus(404, rawBody: nil)
    }
    func search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?) async throws -> [SearchHit] { [] }
    func listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ConversationSummary] { [] }
    func createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest) async throws -> ConversationSummary {
        ConversationSummary(id: "c1", title: "对话")
    }
    func fetchUnreadSummary(endpoint: ServerEndpoint, spaceSlug: String?) async throws -> ConversationUnreadSummary { ConversationUnreadSummary() }

    func listMessages(endpoint: ServerEndpoint, conversationID: String, afterSeq: Int64?, limit: Int?) async throws -> [ChatMessage] {
        try messagesResult.get()
    }

    func sendMessage(endpoint: ServerEndpoint, conversationID: String, request: SendMessageRequest) async throws -> SendMessageResult {
        sendPayloads.append(request.content)
        return try sendResult.get()
    }

    func triggerConversationAgentRun(
        endpoint: ServerEndpoint,
        conversationID: String,
        request: TriggerAgentRunRequest
    ) async throws -> TriggerAgentRunResult {
        triggerRunPrompts.append(request.prompt)
        return try triggerRunResult.get()
    }

    func cancelAgentRun(
        endpoint: ServerEndpoint,
        runID: String,
        reason: String?
    ) async throws -> CancelAgentRunResult {
        canceledRunIDs.append(runID)
        return CancelAgentRunResult(run: HeadlessAgentRun(id: runID, status: "aborted"), canceled: true)
    }

    func stopConversation(endpoint: ServerEndpoint, conversationID: String) async throws -> Bool {
        stopCallCount += 1
        return true
    }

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
    func fetchUIManifest(endpoint: ServerEndpoint) async throws -> UIManifest { manifestResult }
}

private actor MockChatOfflineCache: OfflineCacheStoreProtocol {
    var cachedMessages: [ChatMessage] = []
    var outbox: [OutboxMutation] = []

    func clearServerCache(serverID: String) async throws {
        cachedMessages = []
        outbox.removeAll { $0.serverID == serverID }
    }
    func upsertServerProfile(_ profile: ServerProfile) async throws {}
    func listServerProfiles() async throws -> [ServerProfile] { [] }
    func getActiveServerProfile() async throws -> ServerProfile? { nil }
    func setActiveServer(serverID: String) async throws {}
    func removeServerProfile(serverID: String) async throws {}
    func cacheSpaces(_ spaces: [SpaceSummary], for serverID: String) async throws {}
    func readSpaces(for serverID: String) async throws -> [SpaceSummary] { [] }
    func cacheConversations(_ conversations: [ConversationSummary], for serverID: String) async throws {}
    func readConversations(for serverID: String) async throws -> [ConversationSummary] { [] }
    func cacheMessages(_ messages: [ChatMessage], conversationID: String, for serverID: String) async throws {
        cachedMessages = messages
    }
    func readMessages(conversationID: String, for serverID: String) async throws -> [ChatMessage] { cachedMessages }
    func cacheApprovals(_ approvals: [ApprovalItem], for serverID: String) async throws {}
    func readApprovals(for serverID: String) async throws -> [ApprovalItem] { [] }
    func cacheBrand(_ brand: BrandConfig, etag: String?, for serverID: String) async throws {}
    func readBrand(for serverID: String) async throws -> BrandConfig? { nil }
    func enqueueOutboxMutation(_ mutation: OutboxMutation) async throws {
        struct InvalidUUIDKeyError: Error {}
        guard UUID(uuidString: mutation.idempotencyKey) != nil else {
            throw InvalidUUIDKeyError()
        }
        outbox.removeAll { $0.idempotencyKey == mutation.idempotencyKey }
        outbox.append(mutation)
    }
    func listPendingOutboxMutations(for serverID: String) async throws -> [OutboxMutation] {
        outbox.filter { $0.serverID == serverID }
    }
    func recordOutboxFailure(idempotencyKey: String, lastError: String?) async throws {}
    func removeOutboxMutation(idempotencyKey: String) async throws {
        outbox.removeAll { $0.idempotencyKey == idempotencyKey }
    }
}

private final class MockChatSSEClient: FDBSSEClientProtocol, Sendable {
    private let frames: [SSEFrame]

    init(frames: [SSEFrame] = []) {
        self.frames = frames
    }

    func streamConversationEvents(
        endpoint: ServerEndpoint,
        conversationID: String,
        afterSeq: Int64?,
        runID: String?
    ) -> AsyncThrowingStream<SSEFrame, any Error> {
        let framesToEmit = frames
        return AsyncThrowingStream { continuation in
            for frame in framesToEmit {
                continuation.yield(frame)
            }
            continuation.finish()
        }
    }

    func streamAuthEvents(endpoint: ServerEndpoint, lastEventID: String?) -> AsyncThrowingStream<SSEFrame, any Error> {
        AsyncThrowingStream { $0.finish() }
    }
}

@Suite("FeatureChat ViewModel")
struct FeatureChatTests {
    private let endpoint = ServerEndpoint(serverID: "srv_1", baseURL: "https://team.example.com")

    @MainActor
    @Test("Loads messages and automatically calls markConversationRead with highest seq")
    func loadMessagesAndAutoReadReceipt() async {
        let api = MockChatAPIClient()
        let cache = MockChatOfflineCache()
        await api.setMessagesResult(
            .success([
                ChatMessage(id: "m1", conversationID: "conv_1", role: .user, content: "你好", seq: 4),
                ChatMessage(id: "m2", conversationID: "conv_1", role: .assistant, content: "你好，有什么可以帮你？", seq: 9),
            ])
        )

        let vm = ChatViewModel(
            endpoint: endpoint,
            conversationID: "conv_1",
            apiClient: api,
            sseClient: MockChatSSEClient(),
            offlineCacheStore: cache,
            readReceiptDebounceNanoseconds: 0
        )

        await vm.loadMessages()
        await vm.flushPendingReadReceipt()

        #expect(vm.messages.count == 2)
        #expect(vm.lastSeq == 9)
        #expect(await api.markedReadSeqs == [9])
        #expect(vm.lastMarkedReadSeq == 9)
    }

    @MainActor
    @Test("Streams live text_delta, tool_start/tool_end L0 summary, activeRunID filtering, and run.completed")
    func liveSSEStreamAndRunFiltering() async throws {
        let api = MockChatAPIClient()
        let cache = MockChatOfflineCache()
        await api.setSendResult(
            .success(
                SendMessageResult(
                    conversation: ConversationSummary(id: "conv_1", title: "季度分析"),
                    run: AgentRunSummary(id: "run_current", status: "running"),
                    userMessage: ChatMessage(id: "u_msg_1", conversationID: "conv_1", role: .user, content: "分析 Q4 营收", seq: 10),
                    lastSeq: 10
                )
            )
        )

        let sseFrames: [SSEFrame] = [
            // Stale frame from an older run MUST be filtered out
            SSEFrame(
                id: "11",
                event: "text_delta",
                data: #"{"seq":11,"data":{"run_id":"run_stale_old","delta":"STALE_NOISE"}}"#,
                seq: 11
            ),
            // Active run tool_start & tool_end with nested data.payload
            SSEFrame(
                id: "12",
                event: "tool_start",
                data: #"{"seq":12,"data":{"run_id":"run_current","step_id":"s1","tool_name":"kb_search","payload":{"human_summary":"检索财务资料库"}}}"#,
                seq: 12
            ),
            SSEFrame(
                id: "13",
                event: "tool_end",
                data: #"{"seq":13,"data":{"run_id":"run_current","step_id":"s1","tool_name":"kb_search","payload":{"status":"completed","duration_ms":42,"output_preview":"找到 3 份报表"}}}"#,
                seq: 13
            ),
            // Active run text deltas
            SSEFrame(
                id: "14",
                event: "text_delta",
                data: #"{"seq":14,"data":{"run_id":"run_current","delta":"Q4 营收增长 "}}"#,
                seq: 14
            ),
            SSEFrame(
                id: "15",
                event: "text_delta",
                data: #"{"seq":15,"data":{"run_id":"run_current","delta":"18%。"}}"#,
                seq: 15
            ),
            // Dotted completion event
            SSEFrame(
                id: "16",
                event: "run.completed",
                data: #"{"seq":16,"data":{"run_id":"run_current"}}"#,
                seq: 16
            ),
        ]

        let vm = ChatViewModel(
            endpoint: endpoint,
            conversationID: "conv_1",
            apiClient: api,
            sseClient: MockChatSSEClient(frames: sseFrames),
            offlineCacheStore: cache,
            readReceiptDebounceNanoseconds: 0
        )

        vm.composerInput = "分析 Q4 营收"
        await vm.sendMessage()
        await vm.waitForStreamCompletion()
        await vm.flushPendingReadReceipt()

        #expect(vm.title == "季度分析")
        #expect(vm.isStreaming == false)
        #expect(vm.streamingTurn == nil)
        #expect(vm.messages.count == 2)

        let assistant = try #require(vm.messages.last?.message)
        #expect(assistant.role == .assistant)
        #expect(assistant.content == "Q4 营收增长 18%。")
        #expect(!assistant.content.contains("STALE_NOISE"))
        #expect(assistant.toolCalls.count == 1)
        #expect(assistant.toolCalls[0].status == .completed)
        #expect(assistant.toolCalls[0].durationMs == 42)
        #expect(ChatViewModel.toolCallsSummaryText(for: assistant.toolCalls) == "已查阅 1 项资料")
        #expect(await api.markedReadSeqs.last == 16)
    }

    @MainActor
    @Test("Triggers onSessionRevoked on auth_revoked SSE event and supports stopRun")
    func authRevokedCallbackAndStopRun() async {
        let api = MockChatAPIClient()
        let cache = MockChatOfflineCache()
        var revokedCalled = false

        let vm = ChatViewModel(
            endpoint: endpoint,
            conversationID: "conv_1",
            apiClient: api,
            sseClient: MockChatSSEClient(),
            offlineCacheStore: cache,
            onSessionRevoked: { revokedCalled = true }
        )

        // Test stopRun while streaming
        vm.isStreaming = true
        await vm.stopRun()
        #expect(await api.stopCallCount == 1)
        #expect(vm.isStreaming == false)

        // Test auth_revoked terminal SSE event
        await vm.handleSSEFrame(SSEFrame(id: "20", event: "auth_revoked", data: "{}", seq: 20))
        #expect(vm.sessionRevoked == true)
        #expect(revokedCalled == true)
        #expect(vm.error?.recoveryAction == .signInAgain)
    }

    @MainActor
    @Test("Separates live fdbased SSE event seq from message seq on message.created and run.completed")
    func separatesSSEEventSeqFromMessageSeqAndParsesIntegerID() async throws {
        let api = MockChatAPIClient()
        let cache = MockChatOfflineCache()
        await api.setSendResult(
            .success(
                SendMessageResult(
                    conversation: ConversationSummary(id: "conv_live", title: "新对话"),
                    run: AgentRunSummary(id: "run_live_1", status: "running"),
                    userMessage: ChatMessage(id: "1", conversationID: "conv_live", role: .user, content: "巡检", seq: 1),
                    lastSeq: 1
                )
            )
        )

        let sseFrames: [SSEFrame] = [
            SSEFrame(
                id: "8",
                event: "text_delta",
                data: #"{"seq":8,"data":{"run_id":"run_live_1","delta":"工作区正常。"}}"#,
                seq: 8
            ),
            SSEFrame(
                id: "9",
                event: "message.created",
                data: #"{"seq":9,"data":{"id":2,"seq":2,"sender_type":"agent","run_id":"run_live_1","content_md":"工作区正常。"}}"#,
                seq: 9
            ),
            SSEFrame(
                id: "10",
                event: "run.completed",
                data: #"{"seq":10,"data":{"message_id":2,"run_id":"run_live_1","seq":2}}"#,
                seq: 10
            ),
        ]

        let vm = ChatViewModel(
            endpoint: endpoint,
            conversationID: "conv_live",
            apiClient: api,
            sseClient: MockChatSSEClient(frames: sseFrames),
            offlineCacheStore: cache,
            readReceiptDebounceNanoseconds: 0
        )

        vm.composerInput = "巡检"
        await vm.sendMessage()
        await vm.waitForStreamCompletion()
        await vm.flushPendingReadReceipt()

        let assistant = try #require(vm.messages.last?.message)
        #expect(assistant.id == "2")
        #expect(assistant.seq == 2)
        #expect(vm.lastSeq == 10)
        #expect(vm.lastMessageSeq == 2)
        // Must send message seq (2), NOT inflated SSE event cursor (10)
        #expect(await api.markedReadSeqs.last == 2)
        #expect(vm.lastMarkedReadSeq == 2)
    }

    @MainActor
    @Test("workspace-hub-chat two-step sendMessage + triggerConversationAgentRun streams agent.run.completed and cancels active headless run on stop")
    func hubChatTwoStepTriggerRunAndCancel() async throws {
        let api = MockChatAPIClient()
        let cache = MockChatOfflineCache()

        // Step 1: POST /messages returns flat user Message with run == nil
        await api.setSendResult(
            .success(
                SendMessageResult(
                    conversation: nil,
                    run: nil,
                    userMessage: ChatMessage(id: "301", conversationID: "conv_hc", role: .user, content: "汇总里程碑", seq: 1),
                    lastSeq: 1
                )
            )
        )
        // Step 2: POST /trigger-run returns 202 with headless run_id
        await api.setTriggerRunResult(
            .success(
                TriggerAgentRunResult(
                    run: AgentRunSummary(id: "run_headless_88", status: "queued"),
                    visibilityScope: ConversationVisibilityScope(
                        conversationVisibility: "space",
                        guardPolicy: "dec20_public_channel_intersection",
                        effectivePrincipals: ["space:sp-1"],
                        strippedPrivateACL: true
                    ),
                    message: ChatMessage(id: "302", conversationID: "conv_hc", role: .assistant, content: "", runID: "run_headless_88", isStreaming: true, seq: 2)
                )
            )
        )

        let sseFrames: [SSEFrame] = [
            SSEFrame(
                id: "11",
                event: "agent.run.started",
                data: #"{"run_id":"run_headless_88","status":"running"}"#,
                seq: 11
            ),
            SSEFrame(
                id: "12",
                event: "agent.run.completed",
                data: #"{"id":302,"seq":2,"sender_type":"agent","run_id":"run_headless_88","content_md":"全部里程碑已完成验收。","status":"complete"}"#,
                seq: 12
            ),
        ]

        let vm = ChatViewModel(
            endpoint: endpoint,
            conversationID: "conv_hc",
            apiClient: api,
            sseClient: MockChatSSEClient(frames: sseFrames),
            offlineCacheStore: cache,
            readReceiptDebounceNanoseconds: 0
        )

        vm.composerInput = "汇总里程碑"
        await vm.sendMessage()
        await vm.waitForStreamCompletion()
        await vm.flushPendingReadReceipt()

        #expect(await api.triggerRunPrompts == ["汇总里程碑"])
        #expect(vm.isStreaming == false)
        let assistant = try #require(vm.messages.last?.message)
        #expect(assistant.role == .assistant)
        #expect(assistant.content == "全部里程碑已完成验收。")
        #expect(assistant.id == "302")
        #expect(await api.markedReadSeqs.last == 2)

        // Verify stopRun cancels active headless run via /api/v1/agent/runs/{run_id}/cancel
        vm.isStreaming = true
        vm.activeRunID = "run_headless_99"
        await vm.stopRun()
        #expect(await api.canceledRunIDs == ["run_headless_99"])
        #expect(await api.stopCallCount == 1)
    }

    @MainActor
    @Test("Degrades gracefully to unavailable state when workspace-hub-chat plugin is not installed")
    func degradesGracefullyWhenChatPluginUnavailable() async {
        let api = MockChatAPIClient()
        let cache = MockChatOfflineCache()
        await api.setManifestResult(UIManifest(profile: "fde", extensions: []))
        await api.setMessagesResult(.failure(FDBAppError.pluginUnavailable(slug: FDBExtensionSlugs.workspaceHubChat)))

        let vm = ChatViewModel(
            endpoint: endpoint,
            conversationID: "conv_missing",
            apiClient: api,
            sseClient: MockChatSSEClient(),
            offlineCacheStore: cache
        )

        await vm.loadMessages()
        #expect(vm.isChatPluginUnavailable == true)
        #expect(vm.isOffline == false)
        #expect(vm.error == nil)

        // Sending while unavailable is safely ignored
        vm.composerInput = "不会被发送"
        await vm.sendMessage()
        #expect(vm.messages.isEmpty)
        #expect(vm.composerInput == "不会被发送")
    }

    @MainActor
    @Test("120Hz StreamingTurnBuffer coalesces bursts of rapid deltas, freezes Markdown blocks, preserves stable uiID across message.created, and retains inlineToneIR across reload")
    func streamingTurnCoalescingStableIdentityAndToneIRPersistence() async throws {
        let api = MockChatAPIClient()
        let cache = MockChatOfflineCache()

        let vm = ChatViewModel(
            endpoint: endpoint,
            conversationID: "conv_120hz",
            apiClient: api,
            sseClient: MockChatSSEClient(),
            offlineCacheStore: cache,
            readReceiptDebounceNanoseconds: 0,
            streamCoalesceNanoseconds: 50_000_000
        )

        // Seed 1 historical message — its array MUST NOT mutate while 60 deltas arrive
        await api.setMessagesResult(
            .success([
                ChatMessage(id: "m_hist_1", conversationID: "conv_120hz", role: .user, content: "生成代码与指标", seq: 1),
            ])
        )
        await vm.loadMessages()
        #expect(vm.messages.count == 1)

        // Burst 60 rapid text deltas + thinking deltas synchronously inside a single frame window
        await vm.handleSSEFrame(
            SSEFrame(id: "2", event: "thinking_delta", data: #"{"data":{"run_id":"r_120","delta":"先整理结构，"}}"#, seq: 2)
        )
        await vm.handleSSEFrame(
            SSEFrame(id: "3", event: "thinking_delta", data: #"{"data":{"run_id":"r_120","delta":"再输出代码示例。"}}"#, seq: 3)
        )

        let turn = try #require(vm.streamingTurn)
        let initialTurnUUID = turn.turnUUID

        let markdownPieces: [String] = [
            "## 执行摘要\n\n",
            "核心服务运行平稳。\n\n",
            "```swift\n",
            "let status = 200\n",
            "```\n\n",
            "| 指标 | 数值 |\n",
            "| --- | ---: |\n",
            "| 延迟 | 12ms |\n",
        ] + Array(repeating: "补充说明。", count: 52)

        for (idx, piece) in markdownPieces.enumerated() {
            let escaped = piece
                .replacingOccurrences(of: "\\", with: "\\\\")
                .replacingOccurrences(of: "\n", with: "\\n")
            await vm.handleSSEFrame(
                SSEFrame(
                    id: "\(10 + idx)",
                    event: "text_delta",
                    data: #"{"data":{"run_id":"r_120","delta":"\#(escaped)"}}"#,
                    seq: Int64(10 + idx)
                )
            )
        }

        // Historical `messages` array untouched during active streaming
        #expect(vm.messages.count == 1)
        #expect(turn.rawDeltaIngressCount == 62)
        // Because all 62 deltas arrived inside the 50ms window, 0 or 1 flush has occurred so far
        #expect(turn.coalescedFlushCount <= 2)

        // Attach inline ToneIR card + server message.created ID transition
        let toneIRFrame = #"{"data":{"run_id":"r_120","document":{"schema_version":"tone.blocks/v1","blocks":[{"id":"ms_1","type":"MetricStrip","items":[{"label":"吞吐","value":"98%"}]}]}}}"#
        await vm.handleSSEFrame(SSEFrame(id: "80", event: "tone_ir", data: toneIRFrame, seq: 80))
        await vm.handleSSEFrame(
            SSEFrame(
                id: "81",
                event: "message.created",
                data: #"{"data":{"id":502,"seq":2,"sender_type":"agent","run_id":"r_120","content_md":"ignored_because_deltas_exist"}}"#,
                seq: 81
            )
        )
        #expect(vm.streamingTurn?.turnUUID == initialTurnUUID)
        #expect(vm.streamingTurn?.serverMessageID == "502")

        await vm.handleSSEFrame(
            SSEFrame(id: "82", event: "run.completed", data: #"{"data":{"message_id":502,"seq":2,"run_id":"r_120"}}"#, seq: 82)
        )

        #expect(vm.streamingTurn == nil)
        #expect(vm.messages.count == 2)
        let finalizedItem = try #require(vm.messages.last)
        // Stable SwiftUI bubble identity preserved across stream -> finalization
        #expect(finalizedItem.id == initialTurnUUID)
        #expect(finalizedItem.message.id == "502")
        #expect(finalizedItem.message.thinking == "先整理结构，再输出代码示例。")
        #expect(finalizedItem.validatedToneIR != nil)
        #expect(finalizedItem.markdownBlocks.contains {
            if case .codeBlock(language: "swift", code: "let status = 200") = $0.block {
                return true
            }
            return false
        })
        #expect(finalizedItem.markdownBlocks.contains {
            if case .table = $0.block { return true }
            return false
        })

        // Simulate server reload where listMessages returns plain ChatMessage without inlineToneIR;
        // ChatViewModel restores cached inlineToneIR by message ID / seq
        await api.setMessagesResult(.success(vm.messages.map(\.message)))
        await vm.loadMessages()
        #expect(vm.messages.last?.inlineToneIR?.blocks.first?.id == "ms_1")
    }

    @MainActor
    @Test("Offline sendMessage enqueues chatMessageDraft into Outbox, supports withdrawal, and replays automatically on reconnect")
    func offlineOutboxDraftQueueCancelAndReplay() async throws {
        let api = MockChatAPIClient()
        let cache = MockChatOfflineCache()

        // Network down initially
        await api.setSendResult(.failure(FDBAppError.networkUnavailable()))

        let vm = ChatViewModel(
            endpoint: endpoint,
            conversationID: "conv_offline",
            apiClient: api,
            sseClient: MockChatSSEClient(),
            offlineCacheStore: cache,
            readReceiptDebounceNanoseconds: 0
        )

        vm.composerInput = "草稿一：稍后撤回"
        await vm.sendMessage()

        #expect(vm.isOffline == true)
        #expect(vm.error == nil)
        #expect(vm.pendingOfflineDraftCount == 1)
        let storedFirst = try await cache.listPendingOutboxMutations(for: "srv_1")
        #expect(storedFirst.count == 1)
        #expect(storedFirst[0].payloadJSON.contains("\"conversation_id\""))
        #expect(storedFirst[0].payloadJSON.contains("\"optimistic_message_id\""))

        // Withdraw first draft -> restores composer text when empty
        let firstKey = try #require(vm.messages.first?.outboxIdempotencyKey)
        #expect(UUID(uuidString: firstKey) != nil)
        await vm.cancelOfflineDraft(idempotencyKey: firstKey)
        #expect(vm.pendingOfflineDraftCount == 0)
        #expect(vm.composerInput == "草稿一：稍后撤回")
        #expect(try await cache.listPendingOutboxMutations(for: "srv_1").isEmpty)

        // Enqueue a second draft while offline + seed a minimal shell-compatible snake_case row without optimistic_message_id
        vm.composerInput = "草稿二：联网后自动发送"
        await vm.sendMessage()
        try await cache.enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey: "00000000-0000-4000-8000-000000000099",
                serverID: "srv_1",
                mutationType: .chatMessageDraft,
                payloadJSON: #"{"conversation_id":"conv_offline","content":"草稿三：跨模块格式兼容"}"#,
                createdAtEpochMs: Int64(Date().timeIntervalSince1970 * 1000.0) + 50
            )
        )
        #expect(vm.pendingOfflineDraftCount == 1)
        #expect(vm.messages.first?.isPendingOfflineOutbox == true)

        // Network recovers -> loadMessages replays pending outbox draft and clears outbox
        await api.setMessagesResult(.success([]))
        await api.setSendResult(
            .success(
                SendMessageResult(
                    userMessage: ChatMessage(
                        id: "srv_msg_99",
                        conversationID: "conv_offline",
                        role: .user,
                        content: "草稿二：联网后自动发送",
                        seq: 5
                    ),
                    lastSeq: 5
                )
            )
        )
        await vm.loadMessages()

        #expect(vm.isOffline == false)
        #expect(vm.pendingOfflineDraftCount == 0)
        #expect(try await cache.listPendingOutboxMutations(for: "srv_1").isEmpty)
        #expect(await api.sendPayloads.suffix(2) == ["草稿二：联网后自动发送", "草稿三：跨模块格式兼容"])
        #expect(vm.messages.last?.message.id == "srv_msg_99")
        #expect(vm.messages.last?.isPendingOfflineOutbox == false)
    }

    @MainActor
    @Test("ChatViewModel loads same-origin authenticated inline Markdown media and blocks unsafe origins/payloads")
    func chatInlineMarkdownMediaSecurity() async {
        let api = MockChatAPIClient()
        let cache = MockChatOfflineCache()

        let pngBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D])
        let spoofedHTML = Data("<!DOCTYPE html><html><script>alert(1)</script></html>".utf8)
        await api.setBinaryFiles([
            "eng::charts/q4.png": SpaceBinaryFile(path: "charts/q4.png", name: "q4.png", data: pngBytes, mimeType: "image/png"),
            "eng::charts/evil.png": SpaceBinaryFile(path: "charts/evil.png", name: "evil.png", data: spoofedHTML, mimeType: "image/png"),
        ])

        let vm = ChatViewModel(
            endpoint: endpoint,
            conversationID: "conv_media",
            apiClient: api,
            sseClient: MockChatSSEClient(),
            offlineCacheStore: cache
        )

        let allowed = await vm.loadInlineMarkdownMedia(
            rawSource: "/api/v1/spaces/eng/download?path=charts%2Fq4.png",
            altText: "Q4 Chart"
        )
        if case let .loaded(media) = allowed {
            #expect(media.kind == .image)
            #expect(media.title == "Q4 Chart")
            #expect(media.data == pngBytes)
        } else {
            Issue.record("Expected same-origin chart PNG to load")
        }

        // Spoofed HTML bytes returned for a PNG path must be blocked
        let spoofed = await vm.loadInlineMarkdownMedia(
            rawSource: "https://team.example.com/api/v1/spaces/eng/download?path=charts%2Fevil.png",
            altText: "Fake"
        )
        #expect(spoofed == .blocked)

        // Third-party host, file://, javascript:, data:, and SVG must be blocked with zero requests
        let countBefore = await api.downloadedPaths.count
        for bad in [
            "https://attacker.example.net/api/v1/spaces/eng/download?path=charts/q4.png",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:image/png;base64,AAA",
            "/api/v1/spaces/eng/download?path=evil.svg",
        ] {
            let outcome = await vm.loadInlineMarkdownMedia(rawSource: bad, altText: "Bad")
            #expect(outcome == .blocked, "Expected \(bad) to be blocked")
        }
        #expect(await api.downloadedPaths.count == countBefore)
    }
}
