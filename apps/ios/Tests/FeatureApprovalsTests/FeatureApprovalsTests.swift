import FDBCore
import FeatureApprovals
import Foundation
import Testing

private actor MockApprovalsAPIClient: FDBAPIClientProtocol {
    var listResult: Result<[ApprovalItem], any Error> = .success([])
    var countSummary = ApprovalCountSummary()
    var detailResult: Result<ApprovalItem, any Error> = .failure(FDBAppError.httpStatus(404))
    var timelineResult: Result<[ApprovalTimelineEntry], any Error> = .success([])
    var decideResult: Result<DecideApprovalResponse, any Error> = .failure(FDBAppError.httpStatus(500))

    var lastDecision: ApprovalDecision?
    var lastIdempotencyKey: String?
    var decideCallCount = 0
    var fetchCountCalls = 0

    func setListResult(_ result: Result<[ApprovalItem], any Error>) { listResult = result }
    func setCountSummary(_ summary: ApprovalCountSummary) { countSummary = summary }
    func setDetailResult(_ result: Result<ApprovalItem, any Error>) { detailResult = result }
    func setTimelineResult(_ result: Result<[ApprovalTimelineEntry], any Error>) { timelineResult = result }
    func setDecideResult(_ result: Result<DecideApprovalResponse, any Error>) { decideResult = result }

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
    func search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?) async throws -> [SearchHit] { [] }
    func listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ConversationSummary] { [] }
    func createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest) async throws -> ConversationSummary {
        ConversationSummary(id: "c1", title: "对话")
    }
    func fetchUnreadSummary(endpoint: ServerEndpoint, spaceSlug: String?) async throws -> ConversationUnreadSummary { ConversationUnreadSummary() }
    func listMessages(endpoint: ServerEndpoint, conversationID: String, afterSeq: Int64?, limit: Int?) async throws -> [ChatMessage] { [] }
    func sendMessage(endpoint: ServerEndpoint, conversationID: String, request: SendMessageRequest) async throws -> SendMessageResult { SendMessageResult() }
    func stopConversation(endpoint: ServerEndpoint, conversationID: String) async throws -> Bool { true }
    func markConversationRead(endpoint: ServerEndpoint, conversationID: String, lastReadSeq: Int64) async throws -> Bool { true }

    func listApprovals(endpoint: ServerEndpoint, status: String?, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ApprovalItem] {
        try listResult.get()
    }
    func fetchApprovalCount(endpoint: ServerEndpoint, status: String?, spaceSlug: String?) async throws -> ApprovalCountSummary {
        fetchCountCalls += 1
        return countSummary
    }
    func fetchApproval(endpoint: ServerEndpoint, approvalID: String) async throws -> ApprovalItem {
        try detailResult.get()
    }
    func fetchApprovalTimeline(endpoint: ServerEndpoint, approvalID: String) async throws -> [ApprovalTimelineEntry] {
        try timelineResult.get()
    }
    func decideApproval(endpoint: ServerEndpoint, approvalID: String, decision: ApprovalDecision, idempotencyKey: String) async throws -> DecideApprovalResponse {
        decideCallCount += 1
        lastDecision = decision
        lastIdempotencyKey = idempotencyKey
        return try decideResult.get()
    }

    func fetchDashboardOverview(endpoint: ServerEndpoint, days: Int?, spaceSlug: String?) async throws -> DashboardOverview { DashboardOverview() }
    func fetchUIManifest(endpoint: ServerEndpoint) async throws -> UIManifest { UIManifest() }
}

private actor MockApprovalsCache: OfflineCacheStoreProtocol {
    var approvals: [ApprovalItem] = []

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
    func cacheApprovals(_ approvals: [ApprovalItem], for serverID: String) async throws { self.approvals = approvals }
    func readApprovals(for serverID: String) async throws -> [ApprovalItem] { approvals }
    func cacheBrand(_ brand: BrandConfig, etag: String?, for serverID: String) async throws {}
    func readBrand(for serverID: String) async throws -> BrandConfig? { nil }
    func enqueueOutboxMutation(_ mutation: OutboxMutation) async throws {}
    func listPendingOutboxMutations(for serverID: String) async throws -> [OutboxMutation] { [] }
    func recordOutboxFailure(idempotencyKey: String, lastError: String?) async throws {}
    func removeOutboxMutation(idempotencyKey: String) async throws {}
}

private actor MockBiometricAuth: BiometricAuthProtocol {
    var shouldSucceed: Bool
    var authenticateCalls = 0

    init(shouldSucceed: Bool) {
        self.shouldSucceed = shouldSucceed
    }

    func capability() async -> BiometricCapability { .faceID }

    func authenticate(reason: String) async throws -> Bool {
        authenticateCalls += 1
        return shouldSucceed
    }
}

@Suite("FeatureApprovals ViewModel")
struct FeatureApprovalsTests {
    private let endpoint = ServerEndpoint(serverID: "srv_1", baseURL: "https://team.example.com")

    @MainActor
    @Test("Loads approvals list, opens detail + timeline, and submits online decision with UUID Idempotency-Key")
    func listDetailAndOnlineDecision() async throws {
        let api = MockApprovalsAPIClient()
        let cache = MockApprovalsCache()
        let biometric = MockBiometricAuth(shouldSucceed: true)
        var lastPendingCount: Int?

        let item = ApprovalItem(
            id: "appr_1",
            title: "批准客户 15% 折扣",
            contextSummary: "季度重点合同折扣申请",
            riskLevel: .l3,
            status: .pending,
            requestedByName: "陈明"
        )
        let approvedItem = ApprovalItem(
            id: "appr_1",
            title: "批准客户 15% 折扣",
            contextSummary: "季度重点合同折扣申请",
            riskLevel: .l3,
            status: .approved,
            requestedByName: "陈明"
        )
        let timeline = [
            ApprovalTimelineEntry(id: "t1", approvalID: "appr_1", actorName: "陈明", action: "approval.created"),
        ]

        await api.setListResult(.success([item]))
        await api.setDetailResult(.success(item))
        await api.setTimelineResult(.success(timeline))
        await api.setDecideResult(.success(DecideApprovalResponse(id: "appr_1", status: .approved, approval: approvedItem)))

        let vm = ApprovalsViewModel(
            endpoint: endpoint,
            apiClient: api,
            offlineCacheStore: cache,
            biometricAuth: biometric,
            idempotencyKeyGenerator: { "idem-uuid-1234" },
            onPendingCountChanged: { lastPendingCount = $0 }
        )

        await vm.loadApprovals()
        #expect(vm.items.count == 1)
        #expect(lastPendingCount == 1)

        await vm.openApprovalDetail(approvalID: "appr_1")
        #expect(vm.selectedApproval?.id == "appr_1")
        #expect(vm.timeline.first?.humanAction == "发起审批申请")

        vm.decisionNote = "同意按季度政策执行"
        await vm.requestDecision(.approve)

        // High-risk L3 requires biometric check before online submission
        #expect(await biometric.authenticateCalls == 1)
        #expect(await api.decideCallCount == 1)
        #expect(await api.lastIdempotencyKey == "idem-uuid-1234")
        #expect(await api.lastDecision?.decision == .approve)
        #expect(await api.lastDecision?.note == "同意按季度政策执行")
        #expect(vm.selectedApproval?.status == .approved)
        #expect(vm.feedbackMessage == "已批准该项申请")
        #expect(vm.completedDecisionCounter == 1)
        #expect(vm.lastCompletedDecisionAction == .approve)
        #expect(lastPendingCount == 0)
    }

    @MainActor
    @Test("Blocks offline decision and maps approval.already_decided error to calm HumanError")
    func offlineGuardAndHumanError() async {
        let api = MockApprovalsAPIClient()
        let cache = MockApprovalsCache()
        let item = ApprovalItem(id: "appr_2", title: "导出财务报表", riskLevel: .l1, status: .pending)

        let vm = ApprovalsViewModel(
            endpoint: endpoint,
            apiClient: api,
            offlineCacheStore: cache
        )
        vm.selectedApproval = item
        vm.isOffline = true

        await vm.requestDecision(.approve)
        #expect(await api.decideCallCount == 0)
        #expect(vm.error?.title == "离线状态下无法审批拍板")

        // Now online, server returns 409 approval.already_decided
        vm.isOffline = false
        await api.setDecideResult(
            .failure(
                FDBAppError.problem(
                    ProblemDetail(code: "approval.already_decided", status: 409, title: "Already decided")
                )
            )
        )
        await vm.requestDecision(.reject)

        #expect(vm.error?.title == "该审批已被处理")
        #expect(vm.selectedApproval?.status == .pending)
    }

    @MainActor
    @Test("Surfaces calm retryable HumanError when biometric verification fails, queries authoritative count on deep-linked decision, and extracts DiffReviewBlock")
    func biometricFailureFeedbackDeepLinkedCountAndDiffExtraction() async throws {
        let api = MockApprovalsAPIClient()
        let cache = MockApprovalsCache()
        let failingBiometric = MockBiometricAuth(shouldSucceed: false)
        var reportedPending: Int?

        let deepLinkedItem = ApprovalItem(
            id: "appr_deep_9",
            title: "调整合同信用额度",
            riskLevel: .l3,
            status: .pending,
            scope: ["finance:write", "contract:approve"],
            payload: [
                "before": .object(["credit_limit": .string("100,000"), "tier": .string("Standard")]),
                "after": .object(["credit_limit": .string("250,000"), "tier": .string("Enterprise")]),
            ],
            expiresAt: "2026-12-26T02:00:00Z"
        )

        // Check DiffReviewBlock & expiry extraction
        let diffBlock = try #require(ApprovalsViewModel.extractDiffReviewBlock(from: deepLinkedItem))
        #expect(diffBlock.blockType == .diffReviewBlock)
        #expect(diffBlock.items.count == 2)

        let refNow = try #require(HumanFormat.parseISO8601("2026-12-26T01:30:00Z"))
        let expiryBadge = try #require(ApprovalsViewModel.formattedExpiryBadge(expiresAt: deepLinkedItem.expiresAt, now: refNow))
        #expect(expiryBadge.isUrgent == true)
        #expect(expiryBadge.label.contains("30"))

        await api.setDetailResult(.success(deepLinkedItem))
        await api.setCountSummary(ApprovalCountSummary(count: 4, pending: 4))
        await api.setDecideResult(.success(DecideApprovalResponse(id: "appr_deep_9", status: .approved)))

        // 1. Biometric failure MUST surface calm retryable HumanError instead of silently returning
        let vmFailBio = ApprovalsViewModel(
            endpoint: endpoint,
            apiClient: api,
            offlineCacheStore: cache,
            biometricAuth: failingBiometric
        )
        await vmFailBio.openApprovalDetail(approvalID: "appr_deep_9")
        await vmFailBio.requestDecision(.approve)
        #expect(await api.decideCallCount == 0)
        #expect(vmFailBio.error?.title == "未完成身份验证")
        #expect(vmFailBio.error?.isRetryable == true)

        // 2. Deep-linked decision (list never loaded) queries fetchApprovalCount so remaining 4 pending items stay accurate
        let passingBiometric = MockBiometricAuth(shouldSucceed: true)
        let vmDeep = ApprovalsViewModel(
            endpoint: endpoint,
            apiClient: api,
            offlineCacheStore: cache,
            biometricAuth: passingBiometric,
            onPendingCountChanged: { reportedPending = $0 }
        )
        await vmDeep.openApprovalDetail(approvalID: "appr_deep_9")
        await vmDeep.requestDecision(.approve)
        #expect(await api.fetchCountCalls == 1)
        #expect(reportedPending == 4)
    }

    @Test("Humanizes raw technical approval scope strings into calm L0 labels without dot/colon codes")
    @MainActor
    func humanizesTechnicalScopesForL0() {
        let cases = [
            "gateway.routes.write",
            "finance:write",
            "contract:approve",
            "spaces.files.write",
            "tables.records.delete",
            "unknown.internal.scope",
        ]
        for raw in cases {
            let label = ApprovalsViewModel.humanizeScope(raw)
            #expect(!label.isEmpty)
            #expect(!label.contains("."))
            #expect(!label.contains(":"))
        }
        #expect(ApprovalsViewModel.humanizeScope("finance:write") == "财务修改")
        #expect(ApprovalsViewModel.humanizeScope("contract:approve") == "合同审批")
        #expect(ApprovalsViewModel.humanizeScope("gateway.routes.write") == "网关路由修改")
    }
}
