import FDBAppShell
import FDBCore
import FDBNetworking
import FDBPersistence
import FDBSecurity
import FDBSystemIntegrations
import FeatureOnboarding
import Foundation
import Testing

@MainActor
private func makeTestContainer(
    tempDirName: String,
    apiClient: (any FDBAPIClientProtocol)? = nil,
    sseClient: (any FDBSSEClientProtocol)? = nil,
    diagnosticsService: (any DiagnosticsServiceProtocol)? = nil
) -> (AppContainer, KeychainStore, SPKIPinningDelegate, SQLiteOfflineCacheStore, UserDefaultsThemePreferenceStore) {
    let vault = KeychainStore(backend: InMemoryKeychainBackend())
    let pinning = SPKIPinningDelegate(credentialVault: vault)
    let lifecycle = SSELifecycleController(isForeground: true)
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("fdbase_shell_tests_\(tempDirName)_\(UUID().uuidString)", isDirectory: true)
    let cacheStore = SQLiteOfflineCacheStore(baseDirectory: tempDir)
    let themeStore = UserDefaultsThemePreferenceStore(suiteName: "com.fdbase.tests.\(UUID().uuidString)")
    let resolvedAPIClient = apiClient ?? URLSessionFDBAPIClient(credentialVault: vault, pinningDelegate: pinning)
    let resolvedSSEClient = sseClient ?? URLSessionSSEClient(
        credentialVault: vault,
        pinningDelegate: pinning,
        lifecycleController: lifecycle
    )

    let container = AppContainer(
        credentialVault: vault,
        spkiPinningDelegate: pinning,
        oidcAuthenticator: OIDCAuthenticator(allowDebugLoopbackHTTP: true),
        biometricAuth: BiometricAuthHelper(),
        logger: SafeLogger(),
        sseLifecycleController: lifecycle,
        apiClient: resolvedAPIClient,
        sseClient: resolvedSSEClient,
        offlineCacheStore: cacheStore,
        themePreferenceStore: themeStore,
        diagnosticsService: diagnosticsService,
        voiceCaptureBaseDirectory: tempDir.appendingPathComponent("voice", isDirectory: true),
        spotlightIndexer: InMemorySpotlightIndexer(),
        liveActivityController: MockLiveActivityController()
    )
    return (container, vault, pinning, cacheStore, themeStore)
}

private actor SpyDiagnosticsService: DiagnosticsServiceProtocol {
    private var prefs = DiagnosticsPreferencesSnapshot(installID: "inst_test_1")
    private var crashes: [PendingCrashReport]
    private(set) var telemetryCallCount: Int = 0
    private(set) var discardedIDs: [String] = []

    init(crashes: [PendingCrashReport] = []) {
        self.crashes = crashes
    }

    func loadPreferences() async -> DiagnosticsPreferencesSnapshot { prefs }
    func setCrashReportingEnabled(_ enabled: Bool) async -> DiagnosticsPreferencesSnapshot {
        prefs = DiagnosticsPreferencesSnapshot(
            installID: prefs.installID,
            crashReportingEnabled: enabled,
            telemetryEnabled: prefs.telemetryEnabled,
            ingestBaseURL: prefs.ingestBaseURL
        )
        return prefs
    }
    func setTelemetryEnabled(_ enabled: Bool) async -> DiagnosticsPreferencesSnapshot {
        prefs = DiagnosticsPreferencesSnapshot(
            installID: prefs.installID,
            crashReportingEnabled: prefs.crashReportingEnabled,
            telemetryEnabled: enabled,
            ingestBaseURL: prefs.ingestBaseURL
        )
        return prefs
    }
    func setOnboardingConsent(enabled: Bool) async -> DiagnosticsPreferencesSnapshot {
        prefs = DiagnosticsPreferencesSnapshot(
            installID: prefs.installID,
            crashReportingEnabled: enabled,
            telemetryEnabled: enabled,
            ingestBaseURL: prefs.ingestBaseURL
        )
        return prefs
    }
    func resetInstallID() async -> DiagnosticsPreferencesSnapshot { prefs }
    func listPendingCrashes() async -> [PendingCrashReport] { crashes }
    func sendPendingCrash(id: String, userNote: String?) async throws {
        crashes.removeAll { $0.id == id }
    }
    func discardPendingCrash(id: String) async {
        discardedIDs.append(id)
        crashes.removeAll { $0.id == id }
    }
    func submitFeedback(_ submission: FeedbackSubmission) async throws -> FeedbackTicketReceipt {
        FeedbackTicketReceipt(ticketCode: "FB-1")
    }
    func sendTelemetryIfDue(appVersion: String, osVersion: String) async -> Bool {
        telemetryCallCount += 1
        return true
    }

    func recordedTelemetryCalls() -> Int { telemetryCallCount }
    func recordedDiscardedIDs() -> [String] { discardedIDs }
}

private struct StubAuthEventsSSEClient: FDBSSEClientProtocol {
    let frames: [SSEFrame]

    func streamConversationEvents(
        endpoint: ServerEndpoint,
        conversationID: String,
        afterSeq: Int64?,
        runID: String?
    ) -> AsyncThrowingStream<SSEFrame, any Error> {
        AsyncThrowingStream { $0.finish() }
    }

    func streamAuthEvents(
        endpoint: ServerEndpoint,
        lastEventID: String?
    ) -> AsyncThrowingStream<SSEFrame, any Error> {
        let emitted = frames
        return AsyncThrowingStream { continuation in
            for frame in emitted {
                continuation.yield(frame)
            }
            continuation.finish()
        }
    }
}

private actor OutboxSpyAPIClient: FDBAPIClientProtocol {
    private(set) var sentMessages: [(conversationID: String, content: String)] = []
    var capabilitiesToReturn = ServerCapabilities(serverVersion: "1.2.0", apiVersion: "v1")
    var bootstrapToReturn = ShellBootstrap(
        setup: ShellSetupStatus(initialized: true, mode: "enterprise"),
        brand: BrandConfig(brandName: "AcmeLive", brandNameZh: "星核生产"),
        me: ShellAuthMe(
            user: UserProfile(id: "u_1", username: "lin"),
            mustChangePassword: true
        ),
        pendingApprovalsCount: 2,
        uiManifest: UIManifest(
            extensions: [UIManifestExtension(slug: FDBExtensionSlugs.workspaceMeetings, enabled: true)],
            allowedEntryOrigins: ["https://docs.example.com"]
        )
    )

    func recordedSentMessages() -> [(conversationID: String, content: String)] {
        sentMessages
    }

    func fetchHealth(baseURL: String) async throws -> ServerHealthResponse { ServerHealthResponse() }
    func fetchCapabilities(baseURL: String, ifNoneMatch: String?) async throws -> CachedResponse<ServerCapabilities> {
        CachedResponse(value: capabilitiesToReturn, etag: nil, notModified: false)
    }
    func fetchShellBootstrap(endpoint: ServerEndpoint, ifNoneMatch: String?) async throws -> CachedResponse<ShellBootstrap> {
        CachedResponse(value: bootstrapToReturn, etag: "W/\"1\"", notModified: false)
    }
    func fetchBrand(endpoint: ServerEndpoint) async throws -> BrandConfig { bootstrapToReturn.brand }
    func login(endpoint: ServerEndpoint, request: LoginRequest) async throws -> LoginResponse { LoginResponse() }
    func fetchAuthMe(endpoint: ServerEndpoint) async throws -> ShellAuthMe {
        ShellAuthMe(user: UserProfile(id: "u_1", username: "lin"))
    }
    func listAuthSessions(endpoint: ServerEndpoint) async throws -> [SessionInfo] { [] }
    func revokeAuthSession(endpoint: ServerEndpoint, sessionID: String) async throws -> Bool { true }
    func logout(endpoint: ServerEndpoint) async throws -> Bool { true }
    func previewPairCode(baseURL: String, code: String) async throws -> PairCodePreview {
        PairCodePreview(orgName: "Org", origin: baseURL, username: "u", displayName: "U", expiresAt: "")
    }
    func redeemPairCode(baseURL: String, request: PairCodeRedeemRequest) async throws -> PairCodeRedeemResponse {
        throw FDBAppError.cancelled
    }
    func listOIDCProviders(baseURL: String) async throws -> [OIDCProvider] { [] }
    func exchangeDesktopOIDCCode(baseURL: String, request: DesktopExchangeRequest) async throws -> LoginResponse { LoginResponse() }
    func listSpaces(endpoint: ServerEndpoint) async throws -> [SpaceSummary] { [] }
    func fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?) async throws -> [FileTreeNode] { [] }
    func fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String) async throws -> FileContent {
        FileContent(path: path, content: "")
    }
    func search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?) async throws -> [SearchHit] { [] }
    func listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ConversationSummary] { [] }
    func createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest) async throws -> ConversationSummary {
        ConversationSummary(id: "c_1", title: "Chat")
    }
    func fetchUnreadSummary(endpoint: ServerEndpoint, spaceSlug: String?) async throws -> ConversationUnreadSummary {
        ConversationUnreadSummary(totalUnread: 0)
    }
    func listMessages(endpoint: ServerEndpoint, conversationID: String, afterSeq: Int64?, limit: Int?) async throws -> [ChatMessage] { [] }
    func sendMessage(endpoint: ServerEndpoint, conversationID: String, request: SendMessageRequest) async throws -> SendMessageResult {
        sentMessages.append((conversationID, request.content))
        return SendMessageResult(
            userMessage: ChatMessage(id: "m_1", conversationID: conversationID, role: .user, content: request.content)
        )
    }
    func stopConversation(endpoint: ServerEndpoint, conversationID: String) async throws -> Bool { true }
    func markConversationRead(endpoint: ServerEndpoint, conversationID: String, lastReadSeq: Int64) async throws -> Bool { true }
    func listApprovals(endpoint: ServerEndpoint, status: String?, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ApprovalItem] { [] }
    func fetchApprovalCount(endpoint: ServerEndpoint, status: String?, spaceSlug: String?) async throws -> ApprovalCountSummary {
        ApprovalCountSummary(pending: 0)
    }
    func fetchApproval(endpoint: ServerEndpoint, approvalID: String) async throws -> ApprovalItem {
        ApprovalItem(id: approvalID, title: "T", riskLevel: .l1, status: .pending)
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

@Suite("FDBAppShell Router & Lifecycle")
struct FDBAppShellTests {
    @MainActor
    @Test("Routes valid fdb:// deep links and ignores malformed links")
    func routesIncomingDeepLinks() throws {
        let router = FDBAppShellRouter()
        let hubURL = try #require(URL(string: "fdb://hub"))
        #expect(router.handleIncomingURL(hubURL) == true)
        #expect(router.activeDeepLink == .hub)

        let invalidURL = try #require(URL(string: "https://example.com"))
        #expect(router.handleIncomingURL(invalidURL) == false)
        #expect(router.activeDeepLink == .hub)
    }

    @MainActor
    @Test("Session expiration clears revoked auth secrets while preserving SPKI pins and falls back cleanly")
    func sessionExpiredPreservesSPKIPinsAndSelectsValidFallback() async throws {
        let (container, vault, pinning, cache, _) = makeTestContainer(tempDirName: "session_expired")
        defer { Task { await cache.closeAll() } }

        let serverA = ServerProfile(id: "srv_a", name: "工作区 A", baseURL: "https://a.example.com", isActive: true)
        let serverB = ServerProfile(id: "srv_b", name: "工作区 B", baseURL: "https://b.example.com", isActive: false)
        let pinA = "sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
        let pinB = "sha256/BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB="

        try await cache.upsertServerProfile(serverA)
        try await cache.upsertServerProfile(serverB)
        try await cache.cacheBrand(BrandConfig(brandName: "OrgB", brandNameZh: "组织 B"), etag: nil, for: serverB.id)

        try await vault.saveCredentials(
            ServerCredentials(bearerToken: "fdb_a_expired", sessionCookie: "fdbase_session=a", spkiPins: [pinA]),
            for: serverA.id
        )
        try await vault.saveCredentials(
            ServerCredentials(bearerToken: "fdb_b_valid", spkiPins: [pinB]),
            for: serverB.id
        )

        let router = FDBAppShellRouter()
        await router.restoreSession(using: container)
        #expect(router.activeServer?.id == serverA.id)
        #expect(pinning.approvedPins(forHost: "a.example.com") == [pinA])

        router.pendingApprovalsCount = 5
        await router.handleSessionExpired(using: container)

        // Revoked server A MUST have auth secrets wiped while preserving SPKI pins
        let credsA = try await vault.readCredentials(for: serverA.id)
        #expect(credsA?.bearerToken == nil)
        #expect(credsA?.sessionCookie == nil)
        #expect(credsA?.spkiPins == [pinA])

        // Router transitions to remaining valid server B, hydrates B's pins & brand, resets badge
        #expect(router.activeServer?.id == serverB.id)
        #expect(router.brandConfig?.brandNameZh == "组织 B")
        #expect(router.pendingApprovalsCount == 0)
        #expect(pinning.approvedPins(forHost: "b.example.com") == [pinB])

        // Full logout on server B evicts in-memory SPKI pins and falls back to Onboarding
        try await vault.clearServer(serverB.id)
        try await cache.removeServerProfile(serverID: serverB.id)
        await router.handleLoggedOut(using: container)

        #expect(router.activeServer == nil)
        #expect(pinning.approvedPins(forHost: "b.example.com").isEmpty)
    }

    @MainActor
    @Test("ScenePhase foreground/background controls SSELifecycleController and unsolicited auth callback is ignored")
    func scenePhaseAndOIDCGuard() async {
        let (container, _, _, cache, themeStore) = makeTestContainer(tempDirName: "scene_oidc")
        defer { Task { await cache.closeAll() } }

        let router = FDBAppShellRouter()

        // Theme store persists only non-secret ThemeMode
        await themeStore.saveThemeMode(.dark)
        await router.restoreSession(using: container)
        #expect(router.themeMode == .dark)

        // ScenePhase transitions pause & resume SSELifecycleController
        await router.handleScenePhase(isActive: false, using: container)
        #expect(await container.sseLifecycleController.isForeground == false)

        await router.handleScenePhase(isActive: true, using: container)
        #expect(await container.sseLifecycleController.isForeground == true)

        // Unsolicited fdb://auth/callback MUST NOT trigger adding server when no pending OIDC session
        let onboardingVM = OnboardingViewModel(
            apiClient: container.apiClient,
            credentialVault: container.credentialVault,
            offlineCacheStore: container.offlineCacheStore
        )
        router.activeServer = ServerProfile(id: "srv_1", name: "工作区", baseURL: "https://team.example.com", isActive: true)
        await router.consumeDeepLink(.authCallback(code: "evil", state: "x", error: nil), onboardingViewModel: onboardingVM)
        #expect(router.isAddingServer == false)
    }

    @MainActor
    @Test("P0-1 resolveExternalURL strictly enforces serverBaseURL + allowedEntryOrigins and blocks arbitrary external HTTPS origins")
    func resolveExternalURLSanitization() {
        let base = "https://workspace.example.com"

        // Malicious inputs & non-allowlisted external origins MUST be rejected
        #expect(FDBAppShellRouter.resolveExternalURL(serverBaseURL: base, candidate: "//evil.com/phish") == nil)
        #expect(FDBAppShellRouter.resolveExternalURL(serverBaseURL: base, candidate: "https://user:pass@evil.com/path") == nil)
        #expect(FDBAppShellRouter.resolveExternalURL(serverBaseURL: base, candidate: "https://trusted.example.com@evil.com/path") == nil)
        #expect(FDBAppShellRouter.resolveExternalURL(serverBaseURL: base, candidate: "https://workspace.example.com/a/../secret") == nil)
        #expect(FDBAppShellRouter.resolveExternalURL(serverBaseURL: base, candidate: "https://workspace.example.com/%2e%2e/secret") == nil)
        #expect(FDBAppShellRouter.resolveExternalURL(serverBaseURL: base, candidate: "/api/v1/../../etc/passwd") == nil)
        #expect(FDBAppShellRouter.resolveExternalURL(serverBaseURL: base, candidate: "https://workspace.example.com/a\\b") == nil)
        #expect(FDBAppShellRouter.resolveExternalURL(serverBaseURL: base, candidate: "https://workspace.example.com/a\nb") == nil)
        #expect(FDBAppShellRouter.resolveExternalURL(serverBaseURL: base, candidate: "http://workspace.example.com/insecure") == nil)
        #expect(FDBAppShellRouter.resolveExternalURL(serverBaseURL: base, candidate: "javascript:alert(1)") == nil)

        // Arbitrary third-party HTTPS URL MUST be rejected when not in allowedEntryOrigins
        #expect(
            FDBAppShellRouter.resolveExternalURL(
                serverBaseURL: base,
                candidate: "https://docs.example.com/guide?tab=1",
                allowedEntryOrigins: []
            ) == nil
        )

        // Explicitly allowlisted HTTPS origin, same-origin HTTPS URL, and single-slash relative paths MUST pass
        #expect(
            FDBAppShellRouter.resolveExternalURL(
                serverBaseURL: base,
                candidate: "https://docs.example.com/guide?tab=1",
                allowedEntryOrigins: ["https://docs.example.com"]
            )?.absoluteString == "https://docs.example.com/guide?tab=1"
        )
        #expect(
            FDBAppShellRouter.resolveExternalURL(
                serverBaseURL: base,
                candidate: "https://workspace.example.com/guide?tab=1"
            )?.absoluteString == "https://workspace.example.com/guide?tab=1"
        )
        #expect(
            FDBAppShellRouter.resolveExternalURL(serverBaseURL: base, candidate: "/api/v1/ext/office/editor")?.absoluteString
                == "https://workspace.example.com/api/v1/ext/office/editor"
        )
    }

    @MainActor
    @Test("Personal mode (org.mode == opc) hides approvals tab when pendingApprovals == 0 and surfaces automatically when approvals arrive or upgraded to enterprise")
    func personalModeApprovalsTabVisibility() {
        let router = FDBAppShellRouter()

        #expect(router.shouldShowApprovalsTab == true)
        #expect(router.visibleTabs == [.hub, .approvals, .spaces, .settings])

        router.selectedTab = .approvals
        router.updateOrgMode("opc")
        router.updatePendingApprovalsCount(0)
        #expect(router.isPersonalMode == true)
        #expect(router.shouldShowApprovalsTab == false)
        #expect(router.visibleTabs == [.hub, .spaces, .settings])
        #expect(router.selectedTab == .hub)

        router.updatePendingApprovalsCount(1)
        #expect(router.shouldShowApprovalsTab == true)
        #expect(router.visibleTabs == [.hub, .approvals, .spaces, .settings])

        router.selectedTab = .approvals
        router.updatePendingApprovalsCount(0)
        #expect(router.shouldShowApprovalsTab == false)
        #expect(router.selectedTab == .hub)

        router.updateOrgMode("enterprise")
        #expect(router.isPersonalMode == false)
        #expect(router.shouldShowApprovalsTab == true)
        #expect(router.visibleTabs == [.hub, .approvals, .spaces, .settings])
    }

    @MainActor
    @Test("IPv6 SPKI hydration, Zero-FOUC Frame-1 bootstrap, unconsented telemetry gate, crash snooze, pre-login deep-link replay & bare fdb://chat safety")
    func ipv6PinningZeroFOUCPrivacyAndDeepLinkLifecycle() async throws {
        let crash = PendingCrashReport(
            id: "cr_01",
            occurredAtISO8601: "2026-12-26T00:00:00Z",
            platform: "ios",
            appVersion: "0.1.0",
            osVersion: "18.2",
            kind: "exception",
            summary: "Test crash",
            redactedPayloadJSON: "{}"
        )
        let spyDiag = SpyDiagnosticsService(crashes: [crash])
        let spyAPI = OutboxSpyAPIClient()
        let (container, vault, pinning, cache, themeStore) = makeTestContainer(
            tempDirName: "wave1_seams",
            apiClient: spyAPI,
            diagnosticsService: spyDiag
        )
        defer { Task { await cache.closeAll() } }

        // 1. Zero-FOUC Frame-1 synchronous theme & brand bootstrap BEFORE restoreSession
        await themeStore.saveThemeMode(.dark)
        let cachedBrand = BrandConfig(brandName: "ZeroFOUC", brandNameZh: "零闪烁品牌")
        themeStore.saveCachedBrandSync(cachedBrand, for: "srv_ipv6")
        let zeroFOUCRouter = FDBAppShellRouter.bootstrapped(themeStore: themeStore)
        #expect(zeroFOUCRouter.themeMode == .dark)
        #expect(zeroFOUCRouter.brandConfig?.brandNameZh == "零闪烁品牌")

        // 2. P0-5 Privacy Gate: cold start with NO authenticated server MUST NOT send telemetry
        await zeroFOUCRouter.restoreSession(using: container)
        try? await Task.sleep(for: .milliseconds(30))
        #expect(zeroFOUCRouter.activeServer == nil)
        #expect(await spyDiag.recordedTelemetryCalls() == 0)

        // 3. CrashRecoverySheet swipe-down snooze keeps report on disk instead of deleting it
        #expect(zeroFOUCRouter.pendingCrashReport?.id == "cr_01")
        zeroFOUCRouter.snoozePendingCrashSheet()
        #expect(zeroFOUCRouter.pendingCrashReport == nil)
        #expect(await spyDiag.recordedDiscardedIDs().isEmpty)
        #expect((await spyDiag.listPendingCrashes()).count == 1)

        // 4. Pre-login workspace deep link is queued in pendingDeepLink and replayed after authentication
        let onboardingVM = OnboardingViewModel(
            apiClient: container.apiClient,
            credentialVault: container.credentialVault,
            offlineCacheStore: container.offlineCacheStore
        )
        onboardingVM.passwordInput = "sensitive_temp_password"
        await zeroFOUCRouter.consumeDeepLink(
            .spaceFile(slug: "engineering", path: "docs/arch.md"),
            onboardingViewModel: onboardingVM
        )
        #expect(zeroFOUCRouter.pendingDeepLink == .spaceFile(slug: "engineering", path: "docs/arch.md"))

        // 5. IPv6 server authentication hydrates SPKI pins under bracket-stripped host (`2001:db8::42`)
        let ipv6Pin = "sha256/CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC="
        let ipv6Server = ServerProfile(
            id: "srv_ipv6",
            name: "IPv6 工作区",
            baseURL: "https://[2001:db8::42]:8443",
            isActive: true
        )
        try await cache.upsertServerProfile(ipv6Server)
        try await vault.saveCredentials(
            ServerCredentials(bearerToken: "fdb_ipv6_tok", spkiPins: [ipv6Pin]),
            for: ipv6Server.id
        )

        await zeroFOUCRouter.completeAuthentication(
            ipv6Server,
            previousServerID: nil,
            onboardingViewModel: onboardingVM,
            using: container
        )
        #expect(onboardingVM.passwordInput.isEmpty)
        #expect(pinning.approvedPins(forHost: "2001:db8::42") == [ipv6Pin])
        #expect(zeroFOUCRouter.pendingDeepLink == nil)
        #expect(zeroFOUCRouter.selectedTab == .spaces)
        #expect(zeroFOUCRouter.deepLinkedSpaceSlug == "engineering")
        #expect(zeroFOUCRouter.deepLinkedSpaceFile == DeepLinkedSpaceFileTarget(slug: "engineering", path: "docs/arch.md"))

        // 6. Bare `fdb://chat` routes cleanly to Hub without hardcoded "default" conversation 404
        await zeroFOUCRouter.consumeDeepLink(.chat(conversationID: nil), onboardingViewModel: onboardingVM)
        #expect(zeroFOUCRouter.activeChatConversationID == nil)
        #expect(zeroFOUCRouter.selectedTab == .hub)

        // 7. Control-plane refresh populates mustChangePassword, allowedEntryOrigins & workspaceMeetingsAvailable
        await zeroFOUCRouter.refreshWorkspaceControlPlane(using: container)
        #expect(zeroFOUCRouter.mustChangePasswordRequired == true)
        #expect(zeroFOUCRouter.allowedEntryOrigins == ["https://docs.example.com"])
        #expect(zeroFOUCRouter.workspaceMeetingsAvailable == true)

        // 8. Outbox replay worker replays queued chat draft and clears SQLite row
        try await cache.enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey: UUID().uuidString.lowercased(),
                serverID: ipv6Server.id,
                mutationType: .chatMessageDraft,
                payloadJSON: #"{"conversation_id":"conv_99","content":"离线消息自动补发"}"#,
                createdAtEpochMs: 1_000
            )
        )
        await zeroFOUCRouter.replayPendingOutboxAndVoiceUploads(using: container)
        let sent = await spyAPI.recordedSentMessages()
        #expect(sent.count == 1)
        #expect(sent.first?.conversationID == "conv_99")
        #expect(sent.first?.content == "离线消息自动补发")
        #expect((try await cache.listPendingOutboxMutations(for: ipv6Server.id)).isEmpty)
    }

    @MainActor
    @Test("Global /api/v1/auth/events stream revokes active session immediately on session_revoked SSE frame")
    func globalAuthEventsStreamRevokesActiveSession() async throws {
        let authRevokeSSE = StubAuthEventsSSEClient(
            frames: [SSEFrame(id: "evt_99", event: "session_revoked", data: #"{"reason":"session_revoked"}"#)]
        )
        let (container, vault, _, cache, _) = makeTestContainer(
            tempDirName: "auth_sse_revoke",
            apiClient: OutboxSpyAPIClient(),
            sseClient: authRevokeSSE
        )
        defer { Task { await cache.closeAll() } }

        let server = ServerProfile(id: "srv_rev", name: "工作区", baseURL: "https://rev.example.com", isActive: true)
        let pin = "sha256/DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD="
        try await cache.upsertServerProfile(server)
        try await vault.saveCredentials(
            ServerCredentials(bearerToken: "fdb_live_tok", spkiPins: [pin]),
            for: server.id
        )

        let router = FDBAppShellRouter()
        await router.restoreSession(using: container)

        // Deterministically poll up to 5.0s so parallel CI runner contention never flakes.
        let deadline = ContinuousClock.now + .seconds(5)
        while ContinuousClock.now < deadline {
            let currentCreds = try? await vault.readCredentials(for: server.id)
            if router.activeServer == nil && currentCreds?.bearerToken == nil {
                break
            }
            try? await Task.sleep(for: .milliseconds(20))
        }

        // Session revocation SSE event must have wiped auth secret while keeping SPKI pin and returning to Onboarding
        #expect(router.activeServer == nil)
        let creds = try await vault.readCredentials(for: server.id)
        #expect(creds?.bearerToken == nil)
        #expect(creds?.spkiPins == [pin])
    }

    @MainActor
    @Test("Direct handleLoggedOut (VersionHardBlockView sign-out) wipes auth secrets, ServerProfile, cache, and SPKI pins so restoreSession never auto-restores")
    func directHandleLoggedOutPurgesSecretsAndProfilePreventingPinlessRestore() async throws {
        let (container, vault, _, cache, _) = makeTestContainer(tempDirName: "direct_hardblock_logout")
        defer { Task { await cache.closeAll() } }

        let server = ServerProfile(id: "srv_blocked", name: "旧版节点", baseURL: "https://blocked.example.com", isActive: true)
        let pin = "sha256/EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE="
        try await cache.upsertServerProfile(server)
        try await vault.saveCredentials(
            ServerCredentials(bearerToken: "fdb_blocked_tok", sessionCookie: "fdbase_session=s1", spkiPins: [pin]),
            for: server.id
        )

        let router = FDBAppShellRouter()
        await router.restoreSession(using: container)
        #expect(router.activeServer?.id == server.id)

        // Simulate VersionHardBlockView "退出当前工作区" calling handleLoggedOut directly without SettingsViewModel.logout()
        await router.handleLoggedOut(using: container)
        #expect(router.activeServer == nil)

        let remainingCreds = try await vault.readCredentials(for: server.id)
        #expect(remainingCreds?.hasAuthSecret != true)
        let remainingPins = remainingCreds?.spkiPins ?? []
        #expect(remainingPins.isEmpty)
        let remainingProfiles = try await cache.listServerProfiles()
        #expect(!remainingProfiles.contains(where: { $0.id == server.id }))

        // Cold launch must NOT auto-restore the signed-out server
        let relaunchedRouter = FDBAppShellRouter()
        await relaunchedRouter.restoreSession(using: container)
        #expect(relaunchedRouter.activeServer == nil)
    }

    @MainActor
    @Test("Routes expanded M2 workspace deep links (KB, Tables, Calendar) cleanly without cross-feature coupling")
    func expandedWorkspaceDeepLinkRouting() async {
        let (container, _, _, cache, _) = makeTestContainer(tempDirName: "m2_deeplinks")
        defer { Task { await cache.closeAll() } }

        let router = FDBAppShellRouter()
        let onboardingVM = OnboardingViewModel(
            apiClient: container.apiClient,
            credentialVault: container.credentialVault,
            offlineCacheStore: container.offlineCacheStore
        )
        router.activeServer = ServerProfile(id: "srv_m2", name: "工作区", baseURL: "https://team.example.com", isActive: true)

        await router.consumeDeepLink(.kb(spaceSlug: "eng", path: "docs/arch.md"), onboardingViewModel: onboardingVM)
        #expect(router.activeWorkspaceModule == .kb(spaceSlug: "eng", path: "docs/arch.md"))

        await router.consumeDeepLink(.tables(spaceSlug: "sales", tableID: "tbl_1"), onboardingViewModel: onboardingVM)
        #expect(router.activeWorkspaceModule == .tables(spaceSlug: "sales", tableID: "tbl_1"))

        await router.consumeDeepLink(.calendar(eventID: "ev_9"), onboardingViewModel: onboardingVM)
        #expect(router.activeWorkspaceModule == .calendar(eventID: "ev_9"))

        // Returning to hub clears active workspace module
        await router.consumeDeepLink(.hub, onboardingViewModel: onboardingVM)
        #expect(router.activeWorkspaceModule == nil)
        #expect(router.selectedTab == .hub)
    }

    @MainActor
    @Test("ADR-0012 converges primary tabs to strict two-char Chinese titles and retains legacy command palette keywords")
    func twoCharMainTabsAndLegacyCommandPaletteKeywords() {
        #expect(FDBMainTab.hub.title == "主页")
        #expect(FDBMainTab.approvals.title == "审批")
        #expect(FDBMainTab.spaces.title == "空间")
        #expect(FDBMainTab.settings.title == "设置")
        for tab in FDBMainTab.allCases {
            #expect(tab.title.count == 2)
        }

        let actions = CommandPaletteEntry.defaultQuickActions
        #expect(actions.contains { $0.id == "action:hub" && $0.matches(query: "主页") && $0.matches(query: "指挥中心") })
        #expect(actions.contains { $0.id == "action:new_chat" && $0.matches(query: "沟通") && $0.matches(query: "对话") })
        #expect(actions.contains { $0.id == "action:kb" && $0.matches(query: "知识") && $0.matches(query: "知识库") && $0.matches(query: "资料库") })
        #expect(actions.contains { $0.id == "action:memory" && $0.matches(query: "记忆") })
        #expect(actions.contains { $0.id == "action:calendar" && $0.matches(query: "日历") && $0.matches(query: "日程") })
        #expect(actions.contains { $0.id == "action:voice_start" && $0.matches(query: "会议") })
        #expect(actions.contains { $0.id == "action:settings" && $0.matches(query: "插件") && $0.matches(query: "插件市场") })
    }
}
