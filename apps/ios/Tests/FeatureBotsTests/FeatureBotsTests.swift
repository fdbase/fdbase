import FDBCore
import FeatureBots
import Foundation
import SwiftUI
import Testing

// MARK: - Deterministic Mock API Client for FeatureBots P1-3 Tests

private actor MockBotsAPIClient: FDBAPIClientProtocol {
    var spaces: [SpaceSummary] = [
        SpaceSummary(id: "space-ops", slug: "ops", name: "运维值班空间"),
    ]
    var bots: [FDBCore.BotSummary] = [
        FDBCore.BotSummary(
            id: "bot-ops",
            spaceID: "space-ops",
            slug: "ops-guard",
            name: "巡检卫士",
            description: "负责值班告警与自动排查",
            avatarEmoji: "🛡️",
            enabled: true
        ),
        FDBCore.BotSummary(
            id: "bot-fin",
            spaceID: "space-ops",
            slug: "fin-analyst",
            name: "财务分析官",
            description: "汇总日报与异常支出",
            avatarEmoji: "📊",
            enabled: true
        ),
        FDBCore.BotSummary(
            id: "bot-off",
            spaceID: "space-ops",
            slug: "retired-bot",
            name: "已停用成员",
            enabled: false
        ),
    ]
    var threads: [BotThreadSummary] = [
        BotThreadSummary(
            id: "thread-duty-01",
            spaceID: "space-ops",
            title: "核心值班频道",
            participantBotIDs: ["bot-ops", "bot-fin"],
            rev: 2
        ),
    ]
    var messagesByThread: [String: [BotThreadMessage]] = [
        "thread-duty-01": [
            BotThreadMessage(
                id: "msg-1",
                threadID: "thread-duty-01",
                senderType: "bot",
                senderBotID: "bot-ops",
                content: "晨间巡检已完成，暂无 P0 告警。",
                rev: 1
            ),
        ],
    ]
    var triggers: [BotTriggerSummary] = [
        BotTriggerSummary(
            id: "trig-1",
            spaceID: "space-ops",
            botID: "bot-ops",
            threadID: "thread-duty-01",
            name: "每小时健康巡检",
            kind: "cron",
            cronExpr: "0 * * * *",
            enabled: true,
            requireHITL: true,
            lastStatus: "succeeded"
        ),
    ]
    var models: [GatewayModelEntry] = [
        GatewayModelEntry(
            id: "claude-sonnet-4-5",
            displayName: "Claude Sonnet 4.5",
            providerID: "anthropic",
            providerName: "Anthropic",
            providerKind: "anthropic",
            capabilities: GatewayModelCapabilities(thinking: true, vision: true, toolUse: true),
            contextWindow: 200_000,
            supportedEffortLevels: ["low", "medium", "high"],
            defaultEffort: "medium",
            isDefault: true
        ),
        GatewayModelEntry(
            id: "gpt-4o-mini",
            displayName: "GPT-4o Mini",
            providerID: "openai",
            providerName: "OpenAI",
            providerKind: "openai",
            capabilities: GatewayModelCapabilities(thinking: false, vision: true, toolUse: true),
            contextWindow: 128_000,
            supportedEffortLevels: [],
            defaultEffort: nil,
            isDefault: false
        ),
        GatewayModelEntry(
            id: "o3-pro",
            displayName: "o3 Pro",
            providerID: "openai",
            providerName: "OpenAI",
            providerKind: "openai",
            capabilities: GatewayModelCapabilities(thinking: true, vision: true, toolUse: true),
            contextWindow: 200_000,
            supportedEffortLevels: ["high", "max"],
            defaultEffort: "high",
            isDefault: false
        ),
    ]
    var pendingApprovals: [ApprovalItem] = [
        ApprovalItem(
            id: "appr-bot-01",
            title: "重启缓存集群节点",
            contextSummary: "巡检卫士检测到内存占用超过 92%，申请滚动重启节点。",
            riskLevel: .l3,
            status: .pending,
            spaceSlug: "ops"
        ),
    ]

    var recordedMessages: [PostBotThreadMessageRequest] = []
    var recordedApprovalDecisions: [(approvalID: String, decision: ApprovalDecision, idempotencyKey: String)] = []

    // MARK: - BotsClientProtocol & GatewayModelsClientProtocol

    func listSpaces(endpoint: ServerEndpoint) async throws -> [SpaceSummary] {
        spaces
    }

    func listBots(endpoint: ServerEndpoint, spaceID: String) async throws -> [FDBCore.BotSummary] {
        bots.filter { $0.spaceID == spaceID }
    }

    func listBotThreads(endpoint: ServerEndpoint, spaceID: String) async throws -> [BotThreadSummary] {
        threads.filter { $0.spaceID == spaceID }
    }

    func createBotThread(endpoint: ServerEndpoint, spaceID: String, request: CreateBotThreadRequest) async throws -> BotThreadSummary {
        let created = BotThreadSummary(
            id: "thread-new-\(threads.count + 1)",
            spaceID: spaceID,
            title: request.title,
            participantBotIDs: request.participantBotIDs,
            rev: 1
        )
        threads.append(created)
        return created
    }

    func listBotThreadMessages(endpoint: ServerEndpoint, spaceID: String, threadID: String, sinceRev: Int64?) async throws -> [BotThreadMessage] {
        messagesByThread[threadID] ?? []
    }

    func postBotThreadMessage(
        endpoint: ServerEndpoint,
        spaceID: String,
        threadID: String,
        request: PostBotThreadMessageRequest
    ) async throws -> PostBotThreadMessageResponse {
        recordedMessages.append(request)
        let nextRev = Int64((messagesByThread[threadID]?.count ?? 0) + 1)
        let userMsg = BotThreadMessage(
            id: "msg-user-\(nextRev)",
            threadID: threadID,
            senderType: "user",
            content: request.content,
            mentionedBotSlugs: BotMentionParser.extractMentionedSlugs(from: request.content),
            rev: nextRev
        )
        let botReply = BotThreadMessage(
            id: "msg-bot-\(nextRev + 1)",
            threadID: threadID,
            senderType: "bot",
            senderBotID: "bot-ops",
            content: "收到，已启动排查。",
            rev: nextRev + 1
        )
        messagesByThread[threadID, default: []].append(contentsOf: [userMsg, botReply])
        return PostBotThreadMessageResponse(
            userMessage: userMsg,
            dispatchedBotReplies: [botReply],
            summaryMessage: nil,
            rev: nextRev + 1
        )
    }

    func listSpaceBotTriggers(endpoint: ServerEndpoint, spaceID: String) async throws -> [BotTriggerSummary] {
        triggers.filter { $0.spaceID == spaceID }
    }

    func runBotTrigger(endpoint: ServerEndpoint, spaceID: String, triggerID: String, request: RunBotTriggerRequest) async throws -> RunBotTriggerResponse {
        let trig = triggers.first { $0.id == triggerID } ?? triggers[0]
        let run = BotTriggerRun(
            id: "run-01",
            triggerID: trig.id,
            botID: trig.botID,
            threadID: trig.threadID,
            status: "succeeded",
            summary: "巡检通过"
        )
        let posted = BotThreadMessage(
            id: "msg-trigger-01",
            threadID: trig.threadID ?? "thread-duty-01",
            senderType: "bot",
            senderBotID: trig.botID,
            content: "自动巡检报告：所有服务健康。",
            rev: 99
        )
        return RunBotTriggerResponse(trigger: trig, run: run, postedMessages: [posted])
    }

    func listGatewayModels(endpoint: ServerEndpoint) async throws -> [GatewayModelEntry] {
        models
    }

    func listApprovals(endpoint: ServerEndpoint, status: String?, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ApprovalItem] {
        pendingApprovals
    }

    func decideApproval(
        endpoint: ServerEndpoint,
        approvalID: String,
        decision: ApprovalDecision,
        idempotencyKey: String
    ) async throws -> DecideApprovalResponse {
        recordedApprovalDecisions.append((approvalID, decision, idempotencyKey))
        let resolvedStatus: ApprovalStatus = decision.decision == .approve ? .approved : .rejected
        pendingApprovals.removeAll { $0.id == approvalID }
        return DecideApprovalResponse(id: approvalID, status: resolvedStatus, approval: nil)
    }

    // MARK: - Unused Protocol Requirements

    func fetchHealth(baseURL: String) async throws -> ServerHealthResponse {
        ServerHealthResponse(status: "ok", version: "1.0.0")
    }
    func fetchCapabilities(baseURL: String, ifNoneMatch: String?) async throws -> CachedResponse<ServerCapabilities> {
        CachedResponse(value: ServerCapabilities(), etag: nil, notModified: false)
    }
    func fetchShellBootstrap(endpoint: ServerEndpoint, ifNoneMatch: String?) async throws -> CachedResponse<ShellBootstrap> {
        throw FDBAppError.httpStatus(404, rawBody: "unused")
    }
    func fetchBrand(endpoint: ServerEndpoint) async throws -> BrandConfig {
        BrandConfig(brandName: "FDBase")
    }
    func fetchDashboardOverview(endpoint: ServerEndpoint, days: Int?, spaceSlug: String?) async throws -> DashboardOverview {
        DashboardOverview()
    }
    func fetchUIManifest(endpoint: ServerEndpoint) async throws -> UIManifest {
        UIManifest()
    }
    func login(endpoint: ServerEndpoint, request: LoginRequest) async throws -> LoginResponse {
        throw FDBAppError.httpStatus(404, rawBody: "unused")
    }
    func fetchAuthMe(endpoint: ServerEndpoint) async throws -> ShellAuthMe {
        throw FDBAppError.httpStatus(404, rawBody: "unused")
    }
    func listAuthSessions(endpoint: ServerEndpoint) async throws -> [SessionInfo] { [] }
    func revokeAuthSession(endpoint: ServerEndpoint, sessionID: String) async throws -> Bool { true }
    func logout(endpoint: ServerEndpoint) async throws -> Bool { true }
    func previewPairCode(baseURL: String, code: String) async throws -> PairCodePreview {
        throw FDBAppError.httpStatus(404, rawBody: "unused")
    }
    func redeemPairCode(baseURL: String, request: PairCodeRedeemRequest) async throws -> PairCodeRedeemResponse {
        throw FDBAppError.httpStatus(404, rawBody: "unused")
    }
    func listOIDCProviders(baseURL: String) async throws -> [OIDCProvider] { [] }
    func exchangeDesktopOIDCCode(baseURL: String, request: DesktopExchangeRequest) async throws -> LoginResponse {
        throw FDBAppError.httpStatus(404, rawBody: "unused")
    }
    func listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ConversationSummary] { [] }
    func createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest) async throws -> ConversationSummary {
        throw FDBAppError.httpStatus(404, rawBody: "unused")
    }
    func fetchUnreadSummary(endpoint: ServerEndpoint, spaceSlug: String?) async throws -> ConversationUnreadSummary {
        ConversationUnreadSummary()
    }
    func listMessages(endpoint: ServerEndpoint, conversationID: String, afterSeq: Int64?, limit: Int?) async throws -> [ChatMessage] { [] }
    func sendMessage(endpoint: ServerEndpoint, conversationID: String, request: SendMessageRequest) async throws -> SendMessageResult {
        SendMessageResult()
    }
    func stopConversation(endpoint: ServerEndpoint, conversationID: String) async throws -> Bool { true }
    func markConversationRead(endpoint: ServerEndpoint, conversationID: String, lastReadSeq: Int64) async throws -> Bool { true }
    func fetchApprovalCount(endpoint: ServerEndpoint, status: String?, spaceSlug: String?) async throws -> ApprovalCountSummary {
        ApprovalCountSummary(pending: pendingApprovals.count)
    }
    func fetchApproval(endpoint: ServerEndpoint, approvalID: String) async throws -> ApprovalItem {
        pendingApprovals[0]
    }
    func fetchApprovalTimeline(endpoint: ServerEndpoint, approvalID: String) async throws -> [ApprovalTimelineEntry] { [] }
    func fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?) async throws -> [FileTreeNode] { [] }
    func fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String) async throws -> FileContent {
        throw FDBAppError.httpStatus(404, rawBody: "unused")
    }
    func search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?) async throws -> [SearchHit] { [] }
}

private actor RecordingShareTransport: ShareDirectTransport {
    var sentPayloads: [ShareDirectPayload] = []

    func sendDirect(_ payload: ShareDirectPayload) async throws {
        sentPayloads.append(payload)
    }

    func count() -> Int {
        sentPayloads.count
    }

    func last() -> ShareDirectPayload? {
        sentPayloads.last
    }
}

// MARK: - FeatureBots P1-3 Tests

@Suite("FeatureBots P1-3")
struct FeatureBotsP13Tests {
    private let endpoint = ServerEndpoint(serverID: "srv-test", baseURL: "https://workspace.example.com")

    @Test("Bot list, triggers, and gateway models JSON decoding")
    func testBotAndGatewayModelsDecoding() throws {
        let botJSON = Data("""
        {
          "id": "b1",
          "org_id": "o1",
          "space_id": "s1",
          "slug": "ops-guard",
          "name": "巡检卫士",
          "description": "自动巡检集群状态",
          "avatar_emoji": "🛡️",
          "system_prompt": "Keep systems healthy",
          "harness_engine": "native",
          "model": "claude-sonnet-4-5",
          "enabled": true,
          "created_by": "u1",
          "created_at": "2026-12-31T08:00:00Z",
          "updated_at": "2026-12-31T08:00:00Z"
        }
        """.utf8)
        let bot = try JSONDecoder().decode(FDBCore.BotSummary.self, from: botJSON)
        #expect(bot.id == "b1")
        #expect(bot.slug == "ops-guard")
        #expect(bot.avatarEmoji == "🛡️")
        #expect(bot.enabled == true)

        let modelsJSON = Data("""
        {
          "models": [
            {
              "id": "claude-sonnet-4-5",
              "display_name": "Claude Sonnet 4.5",
              "provider_id": "prov-1",
              "provider_name": "Anthropic",
              "provider_kind": "anthropic",
              "capabilities": { "thinking": true, "vision": true, "tool_use": true },
              "context_window": 200000,
              "supported_effort_levels": ["low", "medium", "high"],
              "default_effort": "medium",
              "is_default": true
            }
          ]
        }
        """.utf8)
        let catalog = try JSONDecoder().decode(GatewayModelsResponse.self, from: modelsJSON)
        #expect(catalog.models.count == 1)
        #expect(catalog.models[0].capabilities.thinking == true)
        #expect(catalog.models[0].supportedEffortLevels == ["low", "medium", "high"])
        #expect(catalog.models[0].defaultEffort == "medium")
        #expect(catalog.models[0].isDefault == true)
    }

    @Test("@mention and @all parsing, autocomplete filtering, and candidate insertion")
    func testMentionParsingAndAutocomplete() {
        let bots = [
            FDBCore.BotSummary(id: "1", slug: "ops-guard", name: "巡检卫士", avatarEmoji: "🛡️", enabled: true),
            FDBCore.BotSummary(id: "2", slug: "fin-analyst", name: "财务分析官", avatarEmoji: "📊", enabled: true),
            FDBCore.BotSummary(id: "3", slug: "disabled-bot", name: "停用成员", enabled: false),
        ]

        // Trailing `@` surfaces @all + enabled bots only (excluding disabled)
        let allCandidates = BotMentionParser.autocompleteCandidates(for: "请帮忙看看 @", bots: bots)
        #expect(allCandidates.map(\.slug) == ["all", "ops-guard", "fin-analyst"])

        // Partial prefix filters accurately
        let opsCandidates = BotMentionParser.autocompleteCandidates(for: "检查日志 @ops", bots: bots)
        #expect(opsCandidates.map(\.slug) == ["ops-guard"])

        // Email address should NOT trigger mention autocomplete
        #expect(BotMentionParser.detectActiveMentionQuery(in: "contact admin@example.com") == nil)

        // Applying a candidate replaces trailing token cleanly
        let applied = BotMentionParser.applyCandidate(opsCandidates[0], to: "检查日志 @ops")
        #expect(applied == "检查日志 @ops-guard ")

        // Extracting mentioned slugs deduplicates and keeps @all
        let extracted = BotMentionParser.extractMentionedSlugs(
            from: "@all 请 @ops-guard 和 @ops-guard 协同检查 @unknown",
            knownSlugs: ["ops-guard", "fin-analyst"]
        )
        #expect(extracted == ["all", "ops-guard"])
    }

    @Test("Streaming thinking chain and consecutive tool-call folding state machine")
    func testStreamingThinkingAndToolFoldingStateMachine() {
        var sm = BotStreamingStateMachine()
        let threadID = "thread-duty-01"

        // 1. Streaming thinking deltas accumulate and mark bot running
        sm.apply(.thinkingDelta(threadID: threadID, botID: "bot-ops", delta: "正在检查节点指标…", done: false, elapsedSeconds: 2), activeThreadID: threadID)
        sm.apply(.thinkingDelta(threadID: threadID, botID: "bot-ops", delta: "发现缓存热点。", done: false, elapsedSeconds: 4), activeThreadID: threadID)
        #expect(sm.thinkingByBot["bot-ops"]?.text == "正在检查节点指标…发现缓存热点。")
        #expect(sm.thinkingByBot["bot-ops"]?.isStreaming == true)
        #expect(sm.thinkingByBot["bot-ops"]?.elapsedSeconds == 4)
        #expect(sm.runningBotIDs.contains("bot-ops"))

        // User toggles thinking expanded
        sm.toggleThinkingExpanded(for: "bot-ops")
        #expect(sm.thinkingByBot["bot-ops"]?.isExpanded == true)

        // 2. Consecutive tool calls from the same bot fold into a single collapsible group
        sm.apply(.toolStep(threadID: threadID, botID: "bot-ops", stepID: "s1", toolName: "query_metrics", summary: "查询 Redis 内存", status: .running, outputPreview: nil), activeThreadID: threadID)
        sm.apply(.toolStep(threadID: threadID, botID: "bot-ops", stepID: "s1", toolName: "query_metrics", summary: "查询 Redis 内存", status: .completed, outputPreview: "92%"), activeThreadID: threadID)
        sm.apply(.toolStep(threadID: threadID, botID: "bot-ops", stepID: "s2", toolName: "inspect_logs", summary: "检索慢查询日志", status: .completed, outputPreview: "3 slow keys"), activeThreadID: threadID)

        #expect(sm.toolGroups.count == 1)
        #expect(sm.toolGroups[0].steps.count == 2)
        #expect(sm.toolGroups[0].completedCount == 2)
        #expect(sm.toolGroups[0].isExpanded == false)

        sm.toggleToolGroupExpanded(groupID: sm.toolGroups[0].id)
        #expect(sm.toolGroups[0].isExpanded == true)

        // 3. Reply delta auto-closes active thinking block and accumulates text
        sm.apply(.replyDelta(threadID: threadID, botID: "bot-ops", delta: "已完成诊断，建议重启节点。", done: true), activeThreadID: threadID)
        #expect(sm.thinkingByBot["bot-ops"]?.isStreaming == false)
        #expect(sm.thinkingByBot["bot-ops"]?.isExpanded == false)
        #expect(sm.streamingReplyByBot["bot-ops"] == "已完成诊断，建议重启节点。")
        #expect(!sm.runningBotIDs.contains("bot-ops"))

        // 4. Background thread attention priority: unread < failed < pendingApproval
        sm.apply(.activity(threadID: "thread-other", botID: nil, attention: .unread, isRunning: false), activeThreadID: threadID)
        #expect(sm.attentionByThread["thread-other"] == .unread)
        sm.apply(.activity(threadID: "thread-other", botID: nil, attention: .pendingApproval, isRunning: false), activeThreadID: threadID)
        #expect(sm.attentionByThread["thread-other"] == .pendingApproval)
        sm.apply(.activity(threadID: "thread-other", botID: nil, attention: .failed, isRunning: false), activeThreadID: threadID)
        #expect(sm.attentionByThread["thread-other"] == .pendingApproval)
    }

    @Test("Inline HITL approval interaction updates card state and sends idempotent decision")
    @MainActor
    func testInlineHITLApprovalInteraction() async {
        let mockClient = MockBotsAPIClient()
        let vm = BotsViewModel(endpoint: endpoint, apiClient: mockClient)

        await vm.loadInitial(initialSpaceID: "space-ops", initialThreadID: "thread-duty-01")
        #expect(vm.selectedThreadID == "thread-duty-01")
        #expect(vm.pendingApprovalCount == 1)
        #expect(vm.streamingState.inlineApprovals.count == 1)
        #expect(vm.streamingState.inlineApprovals[0].status == .pending)

        await vm.decideInlineApproval(approvalID: "appr-bot-01", approved: true, note: "同意滚动重启")

        #expect(vm.streamingState.inlineApprovals[0].status == .approved)
        #expect(vm.streamingState.inlineApprovals[0].isSubmitting == false)
        #expect(vm.pendingApprovalCount == 0)

        let decisions = await mockClient.recordedApprovalDecisions
        #expect(decisions.count == 1)
        #expect(decisions[0].approvalID == "appr-bot-01")
        #expect(decisions[0].decision.decision == .approve)
        #expect(!decisions[0].idempotencyKey.isEmpty)
    }

    @Test("Model and reasoning effort switching adapts to model capabilities and sends payload")
    @MainActor
    func testModelAndReasoningEffortSwitching() async {
        let mockClient = MockBotsAPIClient()
        let vm = BotsViewModel(endpoint: endpoint, apiClient: mockClient)

        await vm.loadInitial(initialSpaceID: "space-ops", initialThreadID: "thread-duty-01")

        // Default model is claude-sonnet-4-5 with thinking enabled & medium default effort
        #expect(vm.selectedModel?.id == "claude-sonnet-4-5")
        #expect(vm.isThinkingEffortSupported == true)
        #expect(vm.selectedEffort == .medium)

        // Switch to o3-pro which only supports ["high", "max"] -> auto-adjusts effort to .high
        vm.selectModel("o3-pro")
        #expect(vm.selectedModel?.id == "o3-pro")
        #expect(vm.selectedEffort == .high)
        vm.selectEffort(.max)
        #expect(vm.selectedEffort == .max)

        // Send message with thinking effort & model
        vm.composerText = "@ops-guard 深度排查缓存抖动"
        await vm.sendMessage()
        let sent1 = await mockClient.recordedMessages.last
        #expect(sent1?.model == "o3-pro")
        #expect(sent1?.reasoningEffort == "max")

        // Switch to non-thinking model gpt-4o-mini -> effort selector hides and reasoningEffort is nil
        vm.selectModel("gpt-4o-mini")
        #expect(vm.isThinkingEffortSupported == false)
        vm.composerText = "@fin-analyst 输出今日简报"
        await vm.sendMessage()
        let sent2 = await mockClient.recordedMessages.last
        #expect(sent2?.model == "gpt-4o-mini")
        #expect(sent2?.reasoningEffort == nil)
    }

    @Test("Duty push deep links (fdb://bots/...) and APNs bot.duty payload routing")
    func testDutyPushDeepLinksAndAPNsRouting() throws {
        // Direct fdb://bots/<threadID>
        #expect(
            FDBDeepLinkParser.parse("fdb://bots/thread-duty-01?space=space-ops&bot=bot-ops")
                == .bots(spaceID: "space-ops", threadID: "thread-duty-01", botID: "bot-ops")
        )
        // Space-scoped fdb://<space>/bots/<threadID>
        #expect(
            FDBDeepLinkParser.parse("fdb://ops/bots/thread-duty-01")
                == .bots(spaceID: "ops", threadID: "thread-duty-01", botID: nil)
        )
        // APNs zero-content-leak bot.duty push
        let pushJSON = Data("""
        {
          "aps": { "content-available": 1, "badge": 2 },
          "server_id": "srv-01",
          "event_type": "bot.duty",
          "resource_id": "thread-duty-01"
        }
        """.utf8)
        let audit = try APNsZeroLeakParser.parse(jsonData: pushJSON)
        #expect(audit.payload.eventType == .botDuty)
        #expect(audit.payload.toDeepLink() == .bots(spaceID: nil, threadID: "thread-duty-01", botID: nil))
        #expect(audit.payload.canonicalDeepLinkURI() == "fdb://bots/thread-duty-01")
    }
}

// MARK: - FeatureBots C15 Share/Widget Isolation & Notification Tests

@Suite("FeatureBots & Share/Widget Isolation Tests")
struct FeatureBotsTests {
    @Test("Filters bots by Needs you and Group chats, and updates 4-tier notification preferences")
    @MainActor
    func filtersBotsAndUpdatesNotificationTiers() {
        let vm = BotsViewModel(bots: [
            FeatureBots.BotSummary(
                id: "bot-ops",
                name: "发布守护机器人",
                roleDescription: "监控发布流水线",
                isGroup: false,
                status: .needsYou,
                notificationTier: .needsYou,
                pendingApprovalCount: 2
            ),
            FeatureBots.BotSummary(
                id: "group-arch",
                name: "架构协同群",
                roleDescription: "多机器人联合评审",
                isGroup: true,
                memberNames: ["代码审查", "安全审计"],
                status: .running,
                notificationTier: .passive,
                pendingApprovalCount: 0
            ),
            FeatureBots.BotSummary(
                id: "bot-digest",
                name: "日报汇总",
                roleDescription: "每日自动整理",
                isGroup: false,
                status: .idle,
                notificationTier: .muted,
                pendingApprovalCount: 0
            ),
        ])

        #expect(vm.needsYouBadgeCount == 2)

        vm.filter = .needsYou
        #expect(vm.filteredBots.map(\.id) == ["bot-ops"])

        vm.filter = .groups
        #expect(vm.filteredBots.map(\.id) == ["group-arch"])

        vm.setNotificationTier(.completed, for: "group-arch")
        let updated = vm.bots.first { $0.id == "group-arch" }
        #expect(updated?.notificationTier == .completed)
        // Changing a non-needsYou bot to .completed must not inflate Needs you badge count
        #expect(vm.needsYouBadgeCount == 2)
    }

    @Test("Resolves inline approval inside Bot thread and clears Needs you state")
    @MainActor
    func resolvesInlineApprovalAndClearsNeedsYou() {
        let approval = BotInlineApproval(
            id: "apr-bot-1",
            title: "执行生产构建",
            summary: "推送 v0.4.2 镜像至灰度集群",
            scopeLabel: "单次授权"
        )
        let bot = FeatureBots.BotSummary(
            id: "bot-release",
            name: "发布助手",
            roleDescription: "CI/CD 执行",
            status: .needsYou,
            notificationTier: .needsYou,
            pendingApprovalCount: 1
        )
        let msg = BotMessage(
            botID: bot.id,
            senderName: bot.name,
            isFromUser: false,
            text: "等待你确认发布窗口。",
            approval: approval
        )

        let vm = BotsViewModel(bots: [bot], messagesByBotID: [bot.id: [msg]])
        #expect(vm.needsYouBadgeCount == 1)

        vm.resolveApproval(botID: bot.id, approvalID: approval.id, approve: true)
        #expect(vm.needsYouBadgeCount == 0)
        #expect(vm.bots.first?.status == .running)
        #expect(vm.messagesByBotID[bot.id]?.first?.approval?.state == .approved)
    }

    @Test("Enforces clientNonce idempotency, pasted isolation, and dictation generation guard")
    @MainActor
    func enforcesIdempotencyPastedIsolationAndDictationGeneration() {
        let bot = FeatureBots.BotSummary(id: "bot-1", name: "研读助手", roleDescription: "文档问答")
        let vm = BotsViewModel(bots: [bot])

        let first = vm.sendMessage(to: bot.id, text: "请总结这份合同", clientNonce: "nonce-1", isPasted: true)
        let duplicate = vm.sendMessage(to: bot.id, text: "请总结这份合同", clientNonce: "nonce-1", isPasted: true)
        #expect(first == true)
        #expect(duplicate == false)
        #expect(vm.messagesByBotID[bot.id]?.count == 1)
        #expect(vm.messagesByBotID[bot.id]?.first?.isPastedContext == true)

        let gen1 = vm.beginDictation()
        vm.applyDictationResult("临时听写", generation: gen1, isFinal: false)
        #expect(vm.composerText == "临时听写")
        vm.cancelDictation()
        // Cancelling dictation restores pre-dictation draft and ignores late callbacks
        #expect(vm.composerText.isEmpty)
        vm.applyDictationResult("过期语音文本", generation: gen1, isFinal: true)
        #expect(vm.composerText.isEmpty)

        vm.composerText = "请处理："
        let gen2 = vm.beginDictation()
        vm.applyDictationResult("最新语音指令", generation: gen2, isFinal: true)
        #expect(vm.composerText == "请处理：最新语音指令")
        #expect(vm.dictationPhase == .idle)
    }

    @Test("Decodes BotTaskLiveActivityState from remote APNs enum updates without leaking content")
    func decodesBotTaskLiveActivityRemoteAPNsEnum() throws {
        let json = Data("""
        {
          "botName": "发布守护机器人",
          "phase": "needs_you",
          "completedSteps": 2,
          "totalSteps": 4,
          "updatedAt": 1735689600
        }
        """.utf8)
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        let state = try decoder.decode(BotTaskLiveActivityState.self, from: json)
        #expect(state.botName == "发布守护机器人")
        #expect(state.phase == .needsYou)
        #expect(state.phase.displayLabel == "需要你确认")
        #expect(state.phase.isTerminal == false)
        #expect(state.completedSteps == 2)
        #expect(state.totalSteps == 4)
        #expect(BotTaskActivityPhase.completed.isTerminal == true)
        #expect(BotTaskActivityPhase.failed.isTerminal == true)
    }

    @Test("Share engine caps Recent targets at 3, enforces clientNonce idempotency, and uses .mappedIfSafe with bounded chunks")
    func shareEngineRecentCapIdempotencyAndMappedIfSafe() async throws {
        let transport = RecordingShareTransport()
        let engine = BotShareEngine(transport: transport)

        // Create a temporary 2MB file to verify bounded-chunk .mappedIfSafe hashing (< 80MB ceiling)
        let tempURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("c15-share-\(UUID().uuidString).pdf")
        let sampleChunk = Data(repeating: 0x25, count: 512 * 1024)
        var combined = Data()
        for _ in 0..<4 {
            combined.append(sampleChunk)
        }
        try combined.write(to: tempURL)
        defer { try? FileManager.default.removeItem(at: tempURL) }

        let digest = try BotShareEngine.inspectFileMappedIfSafe(at: tempURL, chunkBytes: 256 * 1024)
        #expect(digest.byteCount == 2 * 1024 * 1024)
        #expect(digest.peakChunkBytes == 256 * 1024)
        #expect(digest.peakChunkBytes < 80 * 1024 * 1024)
        #expect(digest.sha256Hex.count == 64)

        let targets = [
            ShareTargetRef(id: "b1", displayName: "Bot 1"),
            ShareTargetRef(id: "b2", displayName: "Bot 2"),
            ShareTargetRef(id: "b3", displayName: "Bot 3"),
            ShareTargetRef(id: "b4", displayName: "Bot 4"),
        ]

        for (index, target) in targets.enumerated() {
            try await engine.submitDirect(
                serverID: "srv-1",
                target: target,
                text: "分享内容 \(index)",
                attachmentURL: index == 0 ? tempURL : nil,
                clientNonce: "share-nonce-\(index)",
                isPasted: true
            )
        }

        // Duplicate nonce must throw
        await #expect(throws: BotShareEngineError.duplicateClientNonce("share-nonce-0")) {
            _ = try await engine.submitDirect(
                serverID: "srv-1",
                target: targets[0],
                text: "重复提交",
                clientNonce: "share-nonce-0",
                isPasted: true
            )
        }

        let recent = await engine.currentRecentTargets()
        #expect(recent.count == 3)
        #expect(recent.map(\.id) == ["b4", "b3", "b2"])
        #expect(await transport.count() == 4)
        #expect(await transport.last()?.isPasted == true)
    }

    @Test("Switching server clears widget snapshot within 1s to prevent cross-server bleed")
    func serverSwitchClearsWidgetSnapshotWithinOneSecond() async {
        let coordinator = WidgetSnapshotCoordinator()
        await coordinator.publish(
            BotWidgetSnapshot(serverID: "srv-alpha", needsYouCount: 3, urgentBotName: "发布助手")
        )
        #expect(await coordinator.snapshot()?.serverID == "srv-alpha")

        let elapsed = await coordinator.handleServerSwitch(to: "srv-beta")
        #expect(elapsed < 1.0)
        #expect(await coordinator.snapshot() == nil)
    }
}
