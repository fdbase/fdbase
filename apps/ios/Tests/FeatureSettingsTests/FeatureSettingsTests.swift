import FDBCore
import FeatureSettings
import Foundation
import Testing

private actor MockSettingsAPIClient: FDBAPIClientProtocol {
    var sessions: [SessionInfo] = []
    var revokedSessionIDs: [String] = []
    var logoutCallCount = 0

    func setSessions(_ sessions: [SessionInfo]) { self.sessions = sessions }

    func fetchHealth(baseURL: String) async throws -> ServerHealthResponse { ServerHealthResponse() }
    func fetchCapabilities(baseURL: String, ifNoneMatch: String?) async throws -> CachedResponse<ServerCapabilities> {
        CachedResponse(value: ServerCapabilities(serverVersion: "0.4.2"), etag: nil, notModified: false)
    }
    func fetchShellBootstrap(endpoint: ServerEndpoint, ifNoneMatch: String?) async throws -> CachedResponse<ShellBootstrap> {
        CachedResponse(value: ShellBootstrap(), etag: nil, notModified: false)
    }
    func fetchBrand(endpoint: ServerEndpoint) async throws -> BrandConfig { BrandConfig() }
    func login(endpoint: ServerEndpoint, request: LoginRequest) async throws -> LoginResponse { LoginResponse() }
    func fetchAuthMe(endpoint: ServerEndpoint) async throws -> ShellAuthMe {
        ShellAuthMe(user: UserProfile(id: "u1", username: "alice"))
    }
    func listAuthSessions(endpoint: ServerEndpoint) async throws -> [SessionInfo] { sessions }
    func revokeAuthSession(endpoint: ServerEndpoint, sessionID: String) async throws -> Bool {
        revokedSessionIDs.append(sessionID)
        return true
    }
    func logout(endpoint: ServerEndpoint) async throws -> Bool {
        logoutCallCount += 1
        return true
    }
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
    func listApprovals(endpoint: ServerEndpoint, status: String?, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ApprovalItem] { [] }
    func fetchApprovalCount(endpoint: ServerEndpoint, status: String?, spaceSlug: String?) async throws -> ApprovalCountSummary { ApprovalCountSummary() }
    func fetchApproval(endpoint: ServerEndpoint, approvalID: String) async throws -> ApprovalItem { ApprovalItem(id: approvalID, title: "审批") }
    func fetchApprovalTimeline(endpoint: ServerEndpoint, approvalID: String) async throws -> [ApprovalTimelineEntry] { [] }
    func decideApproval(endpoint: ServerEndpoint, approvalID: String, decision: ApprovalDecision, idempotencyKey: String) async throws -> DecideApprovalResponse { DecideApprovalResponse() }
    func fetchDashboardOverview(endpoint: ServerEndpoint, days: Int?, spaceSlug: String?) async throws -> DashboardOverview { DashboardOverview() }
    func fetchUIManifest(endpoint: ServerEndpoint) async throws -> UIManifest { UIManifest() }
}

private actor MockSettingsVault: CredentialVaultProtocol {
    var clearedServers: [String] = []

    func saveCredentials(_ credentials: ServerCredentials, for serverID: String) async throws {}
    func readCredentials(for serverID: String) async throws -> ServerCredentials? { nil }
    func saveBearerToken(_ token: String, for serverID: String) async throws {}
    func readBearerToken(for serverID: String) async throws -> String? { nil }
    func saveSessionCookie(_ cookie: String, for serverID: String) async throws {}
    func readSessionCookie(for serverID: String) async throws -> String? { nil }
    func saveSPKIPins(_ pins: Set<String>, for serverID: String) async throws {}
    func readSPKIPins(for serverID: String) async throws -> Set<String> { [] }
    func clearServer(_ serverID: String) async throws { clearedServers.append(serverID) }
}

private actor MockSettingsCache: OfflineCacheStoreProtocol {
    var profiles: [ServerProfile] = []
    var pendingOutbox: [OutboxMutation] = []
    var clearedCaches: [String] = []
    var removedProfiles: [String] = []

    func seedProfiles(_ profiles: [ServerProfile]) { self.profiles = profiles }
    func seedOutbox(_ items: [OutboxMutation]) { self.pendingOutbox = items }

    func clearServerCache(serverID: String) async throws {
        clearedCaches.append(serverID)
        pendingOutbox.removeAll { $0.serverID == serverID }
    }
    func upsertServerProfile(_ profile: ServerProfile) async throws {}
    func listServerProfiles() async throws -> [ServerProfile] { profiles }
    func getActiveServerProfile() async throws -> ServerProfile? { profiles.first(where: \.isActive) }
    func setActiveServer(serverID: String) async throws {}
    func removeServerProfile(serverID: String) async throws { removedProfiles.append(serverID) }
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
        struct InvalidUUIDKeyError: Error {}
        guard UUID(uuidString: mutation.idempotencyKey) != nil else {
            throw InvalidUUIDKeyError()
        }
        pendingOutbox.append(mutation)
    }
    func listPendingOutboxMutations(for serverID: String) async throws -> [OutboxMutation] {
        pendingOutbox.filter { $0.serverID == serverID }
    }
    func recordOutboxFailure(idempotencyKey: String, lastError: String?) async throws {}
    func removeOutboxMutation(idempotencyKey: String) async throws {
        pendingOutbox.removeAll { $0.idempotencyKey == idempotencyKey }
    }
}

private actor MockThemeStore: ThemePreferenceStoreProtocol {
    var mode: ThemeMode = .system

    func loadThemeMode() async -> ThemeMode { mode }
    func saveThemeMode(_ mode: ThemeMode) async { self.mode = mode }
}

@Suite("FeatureSettings ViewModel")
struct FeatureSettingsTests {
    private let endpoint = ServerEndpoint(serverID: "srv_1", baseURL: "https://team.example.com:8443")

    @MainActor
    @Test("Switches theme mode, loads/revokes sessions, and wipes vault & SQLite cache on logout")
    func themeSessionsAndCleanLogout() async {
        let api = MockSettingsAPIClient()
        let vault = MockSettingsVault()
        let cache = MockSettingsCache()
        let themeStore = MockThemeStore()
        var reportedTheme: ThemeMode?
        var loggedOutCalled = false

        await cache.seedProfiles([
            ServerProfile(id: "srv_1", name: "生产工作区", baseURL: "https://team.example.com:8443", serverVersion: "0.4.2", isActive: true),
        ])
        await api.setSessions([
            SessionInfo(id: "sess_current", clientLabel: "iPhone 17", current: true),
            SessionInfo(id: "sess_other", clientLabel: "MacBook Pro", current: false),
        ])

        let vm = SettingsViewModel(
            endpoint: endpoint,
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            themePreferenceStore: themeStore,
            onThemeModeChanged: { reportedTheme = $0 },
            onLoggedOut: { loggedOutCalled = true }
        )

        await vm.load()
        #expect(vm.sessions.count == 2)
        #expect(vm.serverVersion == "0.4.2")
        #expect(vm.activeServerHostDisplay == "team.example.com")
        #expect(vm.diagnosticSummary.contains("server_version=0.4.2"))

        // Theme switch persists non-secret ThemeMode
        await vm.selectThemeMode(.dark)
        #expect(vm.themeMode == .dark)
        #expect(await themeStore.loadThemeMode() == .dark)
        #expect(reportedTheme == .dark)

        // Revoke non-current session
        await vm.revokeSession("sess_other")
        #expect(await api.revokedSessionIDs == ["sess_other"])
        #expect(vm.revokingSessionIDs.isEmpty)
        #expect(vm.sessions.count == 1)
        #expect(vm.sessions[0].id == "sess_current")

        // Logout wipes Keychain vault + SQLite WAL cache + ServerProfile
        await vm.logout()
        #expect(await api.logoutCallCount == 1)
        #expect(await vault.clearedServers == ["srv_1"])
        #expect(await cache.clearedCaches == ["srv_1"])
        #expect(await cache.removedProfiles == ["srv_1"])
        #expect(loggedOutCalled == true)
    }

    @MainActor
    @Test("Two-step logout confirmation detects unsynced offline drafts, supports cancel, and executes logout only on confirm")
    func twoStepLogoutConfirmationWithPendingOfflineDrafts() async {
        let api = MockSettingsAPIClient()
        let vault = MockSettingsVault()
        let cache = MockSettingsCache()
        let themeStore = MockThemeStore()
        var loggedOutCalled = false

        await cache.seedOutbox([
            OutboxMutation(
                idempotencyKey: "00000000-0000-4000-8000-000000000001",
                serverID: "srv_1",
                mutationType: .chatMessageDraft,
                payloadJSON: #"{"conversation_id":"conv_1","content":"待发送草稿"}"#,
                createdAtEpochMs: 1_000
            ),
            OutboxMutation(
                idempotencyKey: "00000000-0000-4000-8000-000000000002",
                serverID: "srv_1",
                mutationType: .noteDraft,
                payloadJSON: "{}",
                createdAtEpochMs: 2_000
            ),
        ])

        let vm = SettingsViewModel(
            endpoint: endpoint,
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            themePreferenceStore: themeStore,
            onLoggedOut: { loggedOutCalled = true }
        )

        await vm.requestLogout()
        #expect(vm.isShowingLogoutConfirmation == true)
        #expect(vm.pendingOfflineDraftCount == 2)
        #expect(await api.logoutCallCount == 0)
        #expect(loggedOutCalled == false)

        vm.cancelLogout()
        #expect(vm.isShowingLogoutConfirmation == false)
        #expect(await vault.clearedServers.isEmpty)

        await vm.requestLogout()
        await vm.confirmLogout()
        #expect(vm.isShowingLogoutConfirmation == false)
        #expect(vm.pendingOfflineDraftCount == 0)
        #expect(await api.logoutCallCount == 1)
        #expect(await vault.clearedServers == ["srv_1"])
        #expect(loggedOutCalled == true)
    }

    @MainActor
    @Test("Two-step logout confirmation warns when unsynced voice recording segments exist (alone or combined with outbox drafts)")
    func logoutConfirmationWarnsOnPendingVoiceSegments() async {
        @MainActor
        final class VoiceSegmentCounterBox {
            var count: Int
            init(_ count: Int) { self.count = count }
        }

        let api = MockSettingsAPIClient()
        let vault = MockSettingsVault()
        let cache = MockSettingsCache()
        let themeStore = MockThemeStore()
        let segmentBox = VoiceSegmentCounterBox(3)

        let vm = SettingsViewModel(
            endpoint: endpoint,
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            themePreferenceStore: themeStore,
            pendingVoiceSegmentsCount: { segmentBox.count }
        )

        // 1. Only unsynced voice recording segments exist (0 outbox drafts)
        await vm.requestLogout()
        #expect(vm.isShowingLogoutConfirmation == true)
        #expect(vm.pendingOfflineDraftCount == 0)
        #expect(vm.pendingVoiceSegmentCount == 3)
        #expect(vm.hasUnsyncedDataBeforeLogout == true)
        #expect(vm.logoutUnsyncedWarningTitle == "尚有 3 段录音分片未同步")
        #expect(vm.logoutUnsyncedWarningMessage?.contains("录音分片") == true)
        vm.cancelLogout()

        // 2. Both outbox drafts AND unsynced voice recording segments exist
        await cache.seedOutbox([
            OutboxMutation(
                idempotencyKey: "00000000-0000-4000-8000-000000000010",
                serverID: "srv_1",
                mutationType: .chatMessageDraft,
                payloadJSON: #"{"conversation_id":"conv_1","content":"离线消息"}"#,
                createdAtEpochMs: 5_000
            ),
        ])
        segmentBox.count = 2
        await vm.requestLogout()
        #expect(vm.pendingOfflineDraftCount == 1)
        #expect(vm.pendingVoiceSegmentCount == 2)
        #expect(vm.logoutUnsyncedWarningTitle == "尚有 1 项离线草稿与 2 段录音分片未同步")
        #expect(vm.logoutUnsyncedWarningMessage?.contains("离线草稿与录音分片") == true)

        // 3. Confirming logout resets both counters cleanly
        await vm.confirmLogout()
        #expect(vm.pendingOfflineDraftCount == 0)
        #expect(vm.pendingVoiceSegmentCount == 0)
        #expect(vm.hasUnsyncedDataBeforeLogout == false)
        #expect(vm.logoutUnsyncedWarningTitle == nil)
    }

    @MainActor
    @Test("Diagnostics and telemetry toggles default to false (opt-in) before load()")
    func diagnosticsAndTelemetryDefaultOptInFalse() {
        let vm = SettingsViewModel(
            endpoint: endpoint,
            apiClient: MockSettingsAPIClient(),
            credentialVault: MockSettingsVault(),
            offlineCacheStore: MockSettingsCache(),
            themePreferenceStore: MockThemeStore()
        )
        #expect(vm.crashReportingEnabled == false)
        #expect(vm.telemetryEnabled == false)
    }

    @Test("Settings sections follow cross-platform ordering, terminology, and Tone SF Symbol anchors")
    func settingsSectionOrderingTerminologyAndIcons() {
        #expect(
            SettingsSection.allCases == [
                .workspace,
                .appearance,
                .sessions,
                .diagnosticsPrivacy,
                .diagnosticSnapshot,
                .helpFeedback,
                .logout,
            ]
        )

        #expect(
            SettingsSection.allCases.map(\.title) == [
                "当前工作区",
                "外观",
                "已登录设备",
                "诊断与隐私",
                "版本与诊断快照",
                "帮助与反馈",
                "退出当前工作区",
            ]
        )

        #expect(SettingsSection.workspace.systemImage == "server.rack")
        #expect(SettingsSection.appearance.systemImage == "paintpalette")
        #expect(SettingsSection.sessions.systemImage == "laptopcomputer.and.iphone")
        #expect(SettingsSection.diagnosticsPrivacy.systemImage == "waveform.path.ecg")
        #expect(SettingsSection.diagnosticSnapshot.systemImage == nil)
        #expect(SettingsSection.helpFeedback.systemImage == "bubble.left.and.exclamationmark.bubble.right")
        #expect(SettingsSection.logout.systemImage == "rectangle.portrait.and.arrow.right")
    }
}
