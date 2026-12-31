import FDBAppShell
import FDBCore
import FDBPersistence
import FDBSecurity
import Foundation
import Testing

// MARK: - Deterministic Test Doubles

private actor MockBadgeUpdater: AppBadgeUpdating {
    private(set) var recordedCounts: [Int] = []

    func setBadgeCount(_ count: Int) async {
        recordedCounts.append(count)
    }

    func latestCount() -> Int? {
        recordedCounts.last
    }
}

private actor MockBackgroundAPIClient: FDBAPIClientProtocol {
    var approvalSummaryResult: Result<ApprovalCountSummary, any Error>
    var approvalDelayNanoseconds: UInt64 = 0
    var sendMessageResults: [String: Result<SendMessageResult, any Error>] = [:]
    private(set) var approvalFetchCalls = 0
    private(set) var sentMessages: [(conversationID: String, content: String)] = []

    init(approvalSummaryResult: Result<ApprovalCountSummary, any Error> = .success(ApprovalCountSummary(count: 4, pending: 4))) {
        self.approvalSummaryResult = approvalSummaryResult
    }

    func setApprovalDelay(_ nanoseconds: UInt64) {
        approvalDelayNanoseconds = nanoseconds
    }

    func setSendMessageResult(_ result: Result<SendMessageResult, any Error>, for conversationID: String) {
        sendMessageResults[conversationID] = result
    }

    func fetchApprovalCount(endpoint: ServerEndpoint, status: String?, spaceSlug: String?) async throws -> ApprovalCountSummary {
        approvalFetchCalls += 1
        if approvalDelayNanoseconds > 0 {
            try await Task.sleep(nanoseconds: approvalDelayNanoseconds)
        }
        return try approvalSummaryResult.get()
    }

    func sendMessage(endpoint: ServerEndpoint, conversationID: String, request: SendMessageRequest) async throws -> SendMessageResult {
        sentMessages.append((conversationID: conversationID, content: request.content))
        if let configured = sendMessageResults[conversationID] {
            return try configured.get()
        }
        return SendMessageResult(lastSeq: 1)
    }

    // Unused protocol requirements
    func fetchHealth(baseURL: String) async throws -> ServerHealthResponse { ServerHealthResponse() }
    func fetchCapabilities(baseURL: String, ifNoneMatch: String?) async throws -> CachedResponse<ServerCapabilities> {
        CachedResponse(value: ServerCapabilities(), etag: nil, notModified: false)
    }
    func fetchShellBootstrap(endpoint: ServerEndpoint, ifNoneMatch: String?) async throws -> CachedResponse<ShellBootstrap> {
        CachedResponse(value: nil, etag: nil, notModified: true)
    }
    func fetchBrand(endpoint: ServerEndpoint) async throws -> BrandConfig { BrandConfig() }
    func login(endpoint: ServerEndpoint, request: LoginRequest) async throws -> LoginResponse { LoginResponse() }
    func fetchAuthMe(endpoint: ServerEndpoint) async throws -> ShellAuthMe {
        ShellAuthMe(user: UserProfile(id: "u1", username: "u"), org: nil, authMethod: .bearer)
    }
    func listAuthSessions(endpoint: ServerEndpoint) async throws -> [SessionInfo] { [] }
    func revokeAuthSession(endpoint: ServerEndpoint, sessionID: String) async throws -> Bool { true }
    func logout(endpoint: ServerEndpoint) async throws -> Bool { true }
    func previewPairCode(baseURL: String, code: String) async throws -> PairCodePreview {
        PairCodePreview(orgName: "Org", origin: baseURL, username: "u", displayName: "U", expiresAt: "")
    }
    func redeemPairCode(baseURL: String, request: PairCodeRedeemRequest) async throws -> PairCodeRedeemResponse {
        PairCodeRedeemResponse(result: PairCodeRedeemResult(desktopToken: "t", user: UserProfile(id: "u1", username: "u")))
    }
    func listOIDCProviders(baseURL: String) async throws -> [OIDCProvider] { [] }
    func exchangeDesktopOIDCCode(baseURL: String, request: DesktopExchangeRequest) async throws -> LoginResponse { LoginResponse() }
    func listSpaces(endpoint: ServerEndpoint) async throws -> [SpaceSummary] { [] }
    func fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?) async throws -> [FileTreeNode] { [] }
    func fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String) async throws -> FileContent { FileContent() }
    func search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?) async throws -> [SearchHit] { [] }
    func listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ConversationSummary] { [] }
    func createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest) async throws -> ConversationSummary {
        ConversationSummary(id: "c1", title: "C1")
    }
    func fetchUnreadSummary(endpoint: ServerEndpoint, spaceSlug: String?) async throws -> ConversationUnreadSummary {
        ConversationUnreadSummary()
    }
    func listMessages(endpoint: ServerEndpoint, conversationID: String, afterSeq: Int64?, limit: Int?) async throws -> [ChatMessage] { [] }
    func stopConversation(endpoint: ServerEndpoint, conversationID: String) async throws -> Bool { true }
    func markConversationRead(endpoint: ServerEndpoint, conversationID: String, lastReadSeq: Int64) async throws -> Bool { true }
    func listApprovals(endpoint: ServerEndpoint, status: String?, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ApprovalItem] { [] }
    func fetchApproval(endpoint: ServerEndpoint, approvalID: String) async throws -> ApprovalItem {
        ApprovalItem(id: approvalID, title: "A")
    }
    func fetchApprovalTimeline(endpoint: ServerEndpoint, approvalID: String) async throws -> [ApprovalTimelineEntry] { [] }
    func decideApproval(endpoint: ServerEndpoint, approvalID: String, decision: ApprovalDecision, idempotencyKey: String) async throws -> DecideApprovalResponse {
        DecideApprovalResponse(id: approvalID, status: .approved)
    }
    func fetchDashboardOverview(endpoint: ServerEndpoint, days: Int?, spaceSlug: String?) async throws -> DashboardOverview {
        DashboardOverview()
    }
    func fetchUIManifest(endpoint: ServerEndpoint) async throws -> UIManifest { UIManifest() }
}

private actor InMemoryOutboxTestCache: OfflineCacheStoreProtocol {
    var profiles: [ServerProfile] = []
    var outbox: [OutboxMutation] = []
    private(set) var recordedFailures: [(key: String, error: String?)] = []

    func clearServerCache(serverID: String) async throws {}
    func upsertServerProfile(_ profile: ServerProfile) async throws {
        profiles.removeAll { $0.id == profile.id }
        profiles.append(profile)
    }
    func listServerProfiles() async throws -> [ServerProfile] { profiles }
    func getActiveServerProfile() async throws -> ServerProfile? { profiles.first { $0.isActive } ?? profiles.first }
    func setActiveServer(serverID: String) async throws {
        profiles = profiles.map {
            ServerProfile(id: $0.id, name: $0.name, baseURL: $0.baseURL, isActive: $0.id == serverID)
        }
    }
    func removeServerProfile(serverID: String) async throws { profiles.removeAll { $0.id == serverID } }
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

    func enqueueOutboxMutation(_ mutation: OutboxMutation) async throws {
        outbox.append(mutation)
    }
    func listPendingOutboxMutations(for serverID: String) async throws -> [OutboxMutation] {
        outbox.filter { $0.serverID == serverID }
    }
    func recordOutboxFailure(idempotencyKey: String, lastError: String?) async throws {
        recordedFailures.append((key: idempotencyKey, error: lastError))
        if let idx = outbox.firstIndex(where: { $0.idempotencyKey == idempotencyKey }) {
            let old = outbox[idx]
            outbox[idx] = OutboxMutation(
                idempotencyKey: old.idempotencyKey,
                serverID: old.serverID,
                mutationType: old.mutationType,
                payloadJSON: old.payloadJSON,
                createdAtEpochMs: old.createdAtEpochMs,
                attemptCount: old.attemptCount + 1,
                lastError: lastError
            )
        }
    }
    func removeOutboxMutation(idempotencyKey: String) async throws {
        outbox.removeAll { $0.idempotencyKey == idempotencyKey }
    }
}

private actor RoutedEventsRecorder {
    private(set) var routed: [(serverID: String, deepLink: FDBDeepLink)] = []
    private(set) var badgeCallbacks: [(serverID: String, count: Int)] = []

    func recordRoute(serverID: String, deepLink: FDBDeepLink) {
        routed.append((serverID: serverID, deepLink: deepLink))
    }

    func recordBadge(serverID: String, count: Int) {
        badgeCallbacks.append((serverID: serverID, count: count))
    }
}

// MARK: - Test Suite

@Suite("BGAppRefreshTask Sync & Zero-Leak APNs Push Coordinator")
struct BackgroundSyncAndAPNsTests {
    @Test("Refreshes pending approval badge and flushes valid outbox mutations while rejecting invalid OutboxGuard entries")
    func refreshesApprovalBadgeAndFlushesSafeOutbox() async throws {
        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let cache = InMemoryOutboxTestCache()
        let api = MockBackgroundAPIClient(approvalSummaryResult: .success(ApprovalCountSummary(count: 6, pending: 6)))
        let badge = MockBadgeUpdater()
        let recorder = RoutedEventsRecorder()

        let server = ServerProfile(id: "srv_main", name: "主工作区", baseURL: "https://workspace.example.com", isActive: true)
        try await cache.upsertServerProfile(server)
        try await vault.saveCredentials(ServerCredentials(bearerToken: "fdb_live_token"), for: server.id)

        // 1. Valid low-risk chat draft with UUID idempotency key
        let validKey = UUID().uuidString
        try await cache.enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey: validKey,
                serverID: server.id,
                mutationType: .chatMessageDraft,
                payloadJSON: #"{"conversation_id":"conv_100","content_md":"离线消息草稿"}"#,
                createdAtEpochMs: 1_700_000_000_000
            )
        )

        // 2. Corrupted mutation with non-UUID idempotency key -> MUST be rejected by OutboxGuard
        try await cache.enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey: "not-a-valid-uuid",
                serverID: server.id,
                mutationType: .chatMessageDraft,
                payloadJSON: #"{"conversation_id":"conv_bad","content_md":"should never send"}"#,
                createdAtEpochMs: 1_700_000_000_100
            )
        )

        // 3. Exhausted mutation (attemptCount >= maxOutboxAttempts) -> skipped cleanly
        let exhaustedKey = UUID().uuidString
        try await cache.enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey: exhaustedKey,
                serverID: server.id,
                mutationType: .chatMessageDraft,
                payloadJSON: #"{"conversation_id":"conv_exhausted","content_md":"already retried"}"#,
                createdAtEpochMs: 1_700_000_000_200,
                attemptCount: 5
            )
        )

        let coordinator = BackgroundSyncCoordinator(
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            badgeUpdater: badge,
            config: BackgroundSyncConfig(maxExecutionSeconds: 5.0, maxOutboxBatchSize: 10, maxOutboxAttempts: 5),
            onPendingApprovalsCountUpdated: { serverID, count in
                await recorder.recordBadge(serverID: serverID, count: count)
            }
        )

        let result = await coordinator.performRefresh()
        #expect(result.outcome == .completed)
        #expect(result.isSuccessForBGTask == true)
        #expect(result.serverID == server.id)
        #expect(result.pendingApprovalsCount == 6)
        #expect(result.outboxFlushedCount == 1)
        #expect(result.outboxRejectedByGuardCount == 1)
        #expect(result.outboxSkippedCount == 1)
        #expect(result.outboxFailedCount == 0)

        #expect(await badge.latestCount() == 6)
        let sent = await api.sentMessages
        #expect(sent.count == 1)
        #expect(sent.first?.conversationID == "conv_100")
        #expect(sent.first?.content == "离线消息草稿")

        let remaining = try await cache.listPendingOutboxMutations(for: server.id)
        #expect(remaining.map(\.idempotencyKey) == [exhaustedKey])

        let badgeEvents = await recorder.badgeCallbacks
        #expect(badgeEvents.count == 1)
        #expect(badgeEvents.first?.count == 6)
    }

    @Test("Skips background refresh cleanly without hitting network when unauthenticated")
    func skipsRefreshWhenUnauthenticated() async throws {
        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let cache = InMemoryOutboxTestCache()
        let api = MockBackgroundAPIClient()
        let badge = MockBadgeUpdater()

        let server = ServerProfile(id: "srv_logged_out", name: "未登录", baseURL: "https://workspace.example.com", isActive: true)
        try await cache.upsertServerProfile(server)

        let coordinator = BackgroundSyncCoordinator(
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            badgeUpdater: badge
        )

        let result = await coordinator.performRefresh()
        #expect(result.outcome == .skippedUnauthenticated)
        #expect(result.isSuccessForBGTask == true)
        #expect(await api.approvalFetchCalls == 0)
        #expect(await badge.latestCount() == nil)
    }

    @Test("Stops flushing early on transient offline error and honors strict background execution timeout")
    func respectsTransientStopAndBoundedTimeout() async throws {
        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let cache = InMemoryOutboxTestCache()
        let api = MockBackgroundAPIClient(approvalSummaryResult: .success(ApprovalCountSummary(count: 2, pending: 2)))
        let badge = MockBadgeUpdater()

        let server = ServerProfile(id: "srv_1", name: "工作区", baseURL: "https://workspace.example.com", isActive: true)
        try await cache.upsertServerProfile(server)
        try await vault.saveCredentials(ServerCredentials(bearerToken: "fdb_tok"), for: server.id)

        // Two mutations; first fails with offline -> second MUST NOT be attempted
        let k1 = UUID().uuidString
        let k2 = UUID().uuidString
        try await cache.enqueueOutboxMutation(
            OutboxMutation(idempotencyKey: k1, serverID: server.id, mutationType: .chatMessageDraft, payloadJSON: #"{"conversation_id":"c_fail","content":"m1"}"#, createdAtEpochMs: 1)
        )
        try await cache.enqueueOutboxMutation(
            OutboxMutation(idempotencyKey: k2, serverID: server.id, mutationType: .chatMessageDraft, payloadJSON: #"{"conversation_id":"c_second","content":"m2"}"#, createdAtEpochMs: 2)
        )
        await api.setSendMessageResult(.failure(FDBAppError.networkUnavailable()), for: "c_fail")

        let coordinator = BackgroundSyncCoordinator(
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            badgeUpdater: badge
        )
        let offlineResult = await coordinator.performRefresh()
        #expect(offlineResult.outboxFlushedCount == 0)
        #expect(offlineResult.outboxFailedCount == 1)
        #expect(await api.sentMessages.count == 1)

        // Now test strict bounded deadline timeout (< 10s budget enforcement)
        let slowAPI = MockBackgroundAPIClient()
        await slowAPI.setApprovalDelay(1_500_000_000) // 1.5s
        let fastTimeoutCoordinator = BackgroundSyncCoordinator(
            apiClient: slowAPI,
            credentialVault: vault,
            offlineCacheStore: cache,
            badgeUpdater: badge,
            config: BackgroundSyncConfig(maxExecutionSeconds: 0.1)
        )
        let timedOutResult = await fastTimeoutCoordinator.performRefresh()
        #expect(timedOutResult.outcome == .timedOut)
        #expect(timedOutResult.isSuccessForBGTask == false)
    }

    @Test("APNsPushHandler routes valid minimal payloads, rejects content leaks, and handles silent push refresh")
    func apnsPushHandlerEnforcesZeroLeakAndSafeRouting() async throws {
        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let cache = InMemoryOutboxTestCache()
        let api = MockBackgroundAPIClient(approvalSummaryResult: .success(ApprovalCountSummary(count: 9, pending: 9)))
        let badge = MockBadgeUpdater()
        let recorder = RoutedEventsRecorder()

        let server = ServerProfile(id: "srv_ent", name: "企业工作区", baseURL: "https://ent.example.com", isActive: true)
        try await cache.upsertServerProfile(server)
        try await vault.saveCredentials(ServerCredentials(bearerToken: "fdb_ent_tok"), for: server.id)

        let sync = BackgroundSyncCoordinator(
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            badgeUpdater: badge
        )
        let handler = APNsPushHandler(
            offlineCacheStore: cache,
            credentialVault: vault,
            backgroundSyncCoordinator: sync,
            onRouteDeepLink: { routedServer, link in
                await recorder.recordRoute(serverID: routedServer.id, deepLink: link)
            }
        )

        // 1. Valid minimal notification tap routes to approval detail
        let tapOutcome = await handler.handleNotificationTap(userInfo: [
            "aps": ["badge": 9],
            "server_id": "srv_ent",
            "event_type": "approval.created",
            "resource_id": "apr_777",
        ])
        #expect(tapOutcome == .routed(serverID: "srv_ent", deepLink: .approvalDetail(approvalID: "apr_777"), strippedLeakKeys: []))
        let routed = await recorder.routed
        #expect(routed.count == 1)
        #expect(routed.first?.deepLink == .approvalDetail(approvalID: "apr_777"))

        // 2. Content-leaking payload MUST be rejected without routing
        let leakOutcome = await handler.handleNotificationTap(userInfo: [
            "aps": ["alert": ["title": "Approval", "body": "Wire $500k to vendor"]],
            "server_id": "srv_ent",
            "event_type": "approval.created",
            "resource_id": "apr_888",
        ])
        if case let .rejected(.contentLeakDetected(keys)) = leakOutcome {
            #expect(keys.contains("aps.alert.body"))
        } else {
            Issue.record("Expected content leak rejection, got \(leakOutcome)")
        }
        #expect(await recorder.routed.count == 1)

        // 3. Unknown server_id fails closed
        let unknownOutcome = await handler.handleNotificationTap(userInfo: [
            "aps": ["content-available": 1],
            "server_id": "srv_unknown",
            "event_type": "approval.created",
            "resource_id": "apr_999",
        ])
        #expect(unknownOutcome == .ignoredUnknownServer(serverID: "srv_unknown"))

        // 4. Silent background push triggers bounded incremental approval badge refresh
        let silentOutcome = await handler.handleSilentRemoteNotification(userInfo: [
            "aps": ["content-available": 1],
            "server_id": "srv_ent",
            "event_type": "sync.requested",
        ])
        if case let .silentRefresh(refresh) = silentOutcome {
            #expect(refresh.outcome == .completed)
            #expect(refresh.pendingApprovalsCount == 9)
            #expect(await badge.latestCount() == 9)
        } else {
            Issue.record("Expected .silentRefresh, got \(silentOutcome)")
        }
    }
}
