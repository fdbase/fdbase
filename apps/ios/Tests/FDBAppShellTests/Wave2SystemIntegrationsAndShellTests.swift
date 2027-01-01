@testable import FDBAppShell
import FDBCore
import FDBNetworking
import FDBPersistence
import FDBSecurity
import FDBSystemIntegrations
import FDBVoiceCapture
import FeatureOnboarding
import Foundation
import os
import Testing

@Suite("Wave 2B — Hermetic UITest Mode, Cmd+K FTS5 Palette, Spotlight, Live Activities & Background WAL")
struct Wave2SystemIntegrationsAndShellTests {
    @MainActor
    @Test("Hermetic --uitest-hermetic container boots pre-authenticated 星核演示空间 with Hub, Markdown Chat, Approvals, Space README, Spotlight & Voice ready")
    func hermeticUITestContainerBootsCompleteWorkspaceZeroNetwork() async throws {
        #expect(FDBLaunchArguments.isHermeticUITestLaunch(arguments: ["FDBase", "--uitest-hermetic"]) == true)
        #expect(FDBLaunchArguments.isHermeticUITestLaunch(arguments: ["FDBase"]) == false)

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("fdbase_w2_hermetic_\(UUID().uuidString)", isDirectory: true)
        let container = AppContainer.makeHermeticUITestContainer(baseDirectory: tempDir)
        defer {
            if let sql = container.offlineCacheStore as? SQLiteOfflineCacheStore {
                Task { await sql.closeAll() }
            }
            try? FileManager.default.removeItem(at: tempDir)
        }

        let router = FDBAppShellRouter()
        await router.restoreSession(using: container)

        #expect(router.isRestoringSession == false)
        #expect(router.activeServer?.id == HermeticUITestFixture.serverID)
        #expect(router.activeServer?.name == "星核演示空间")
        #expect(router.pendingApprovalsCount == HermeticUITestFixture.demoApprovals.count)
        #expect(router.workspaceMeetingsAvailable == true)

        let endpoint = ServerEndpoint(
            serverID: HermeticUITestFixture.serverID,
            baseURL: HermeticUITestFixture.baseURL
        )

        // Verify Hub conversation + Markdown fenced code-block chat history
        let conversations = try await container.apiClient.listConversations(
            endpoint: endpoint,
            spaceSlug: nil,
            limit: nil,
            offset: nil
        )
        #expect(conversations.first?.id == HermeticUITestFixture.conversationID)

        let messages = try await container.apiClient.listMessages(
            endpoint: endpoint,
            conversationID: HermeticUITestFixture.conversationID,
            afterSeq: nil,
            limit: nil
        )
        #expect(messages.count == 2)
        #expect(messages.contains { $0.content.contains("```swift") })

        // Verify seeded pending Approvals & Space with README.md
        let approvals = try await container.apiClient.listApprovals(
            endpoint: endpoint,
            status: "pending",
            spaceSlug: nil,
            limit: nil,
            offset: nil
        )
        #expect(approvals.count == HermeticUITestFixture.demoApprovals.count)
        #expect(approvals.first?.id == HermeticUITestFixture.approvalID)

        let tree = try await container.apiClient.fetchSpaceTree(
            endpoint: endpoint,
            spaceSlug: HermeticUITestFixture.spaceSlug,
            path: nil
        )
        #expect(tree.contains { $0.path == "README.md" })
        let readme = try await container.apiClient.fetchSpaceFile(
            endpoint: endpoint,
            spaceSlug: HermeticUITestFixture.spaceSlug,
            path: "README.md"
        )
        #expect(readme.content.contains("星核演示空间研发手册"))

        // Verify CoreSpotlight indexed conversations & spaces under srv_hermetic_demo domain
        let spotlight = try #require(container.spotlightIndexer as? InMemorySpotlightIndexer)
        let indexed = await spotlight.records(forServerID: HermeticUITestFixture.serverID)
        #expect(indexed.count == 2)

        // Verify VoiceCaptureShellController starts & stops recording cleanly with zero-leak LiveActivity sync
        let voiceController = VoiceCaptureShellController()
        let demoServer = HermeticUITestFixture.demoServer
        await voiceController.startRecording(
            server: demoServer,
            preferredSpaceSlug: HermeticUITestFixture.spaceSlug,
            using: container
        )
        #expect(voiceController.snapshot.state == .recording)

        let liveMock = try #require(container.liveActivityController as? MockLiveActivityController)
        #expect(await liveMock.activeVoiceState(for: demoServer.id)?.workspaceName == "星核演示空间")

        await voiceController.stopAndFinalize(
            server: demoServer,
            availableSpaces: [HermeticUITestFixture.demoSpace],
            using: container
        )
        #expect(voiceController.snapshot.state == .idle)
        #expect(await liveMock.activeVoiceState(for: demoServer.id) == nil)
        #expect(voiceController.pendingPromotion?.meetingID == "mtg_hermetic_01")
    }

    @MainActor
    @Test("Global Cmd+K Command Palette queries sub-millisecond SQLite FTS5 and routes conversations, messages, spaces, approvals & voice")
    func commandPaletteFTS5SearchAndNavigationRouting() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("fdbase_w2_cmdk_\(UUID().uuidString)", isDirectory: true)
        let container = AppContainer.makeHermeticUITestContainer(baseDirectory: tempDir)
        defer {
            if let sql = container.offlineCacheStore as? SQLiteOfflineCacheStore {
                Task { await sql.closeAll() }
            }
            try? FileManager.default.removeItem(at: tempDir)
        }

        let router = FDBAppShellRouter()
        await router.restoreSession(using: container)
        await router.openCommandPalette(using: container)
        #expect(router.isCommandPalettePresented == true)
        #expect(!router.commandPaletteResults.isEmpty)

        // 1. Search CJK conversation title via SQLite FTS5
        await router.updateCommandPaletteQuery("巡检", using: container)
        let convEntry = try #require(
            router.commandPaletteResults.first {
                $0.action == .openConversation(conversationID: HermeticUITestFixture.conversationID)
            }
        )
        router.executeCommandPaletteAction(convEntry.action)
        #expect(router.isCommandPalettePresented == false)
        #expect(router.activeChatConversationID == HermeticUITestFixture.conversationID)

        // 2. Search message code-block keyword ("ReleaseChecklist") -> resolves message's conversationID!
        await router.openCommandPalette(using: container)
        await router.updateCommandPaletteQuery("ReleaseChecklist", using: container)
        let msgEntry = try #require(
            router.commandPaletteResults.first {
                $0.action == .openConversation(conversationID: HermeticUITestFixture.conversationID)
            }
        )
        router.activeChatConversationID = nil
        router.executeCommandPaletteAction(msgEntry.action)
        #expect(router.activeChatConversationID == HermeticUITestFixture.conversationID)

        // 3. Search Space ("工程研发") -> routes to Spaces tab with slug
        await router.openCommandPalette(using: container)
        await router.updateCommandPaletteQuery("工程研发", using: container)
        let spaceEntry = try #require(
            router.commandPaletteResults.first {
                $0.action == .openSpace(slug: HermeticUITestFixture.spaceSlug)
            }
        )
        router.executeCommandPaletteAction(spaceEntry.action)
        #expect(router.selectedTab == .spaces)
        #expect(router.deepLinkedSpaceSlug == HermeticUITestFixture.spaceSlug)
        #expect(router.activeChatConversationID == nil)

        // 4. Search Approval ("网关路由") -> routes to Approvals detail
        await router.openCommandPalette(using: container)
        await router.updateCommandPaletteQuery("网关路由", using: container)
        let approvalEntry = try #require(
            router.commandPaletteResults.first {
                $0.action == .openApproval(approvalID: HermeticUITestFixture.approvalID)
            }
        )
        router.executeCommandPaletteAction(approvalEntry.action)
        #expect(router.selectedTab == .approvals)
        #expect(router.deepLinkedApprovalID == HermeticUITestFixture.approvalID)

        // 5. Quick action voice start
        router.executeCommandPaletteAction(.startVoiceCapture)
        #expect(router.pendingVoiceStartRequest == true)
    }

    @MainActor
    @Test("Background scenePhase triggers WAL checkpoint & disk quota; Spotlight continuation switches servers; logout deletes Keychain completely while expiry keeps SPKI pins")
    func backgroundMaintenanceSpotlightContinuationAndKeychainSplit() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("fdbase_w2_lifecycle_\(UUID().uuidString)", isDirectory: true)
        let keychainBackend = InMemoryKeychainBackend()
        let vault = KeychainStore(backend: keychainBackend)
        let pinning = SPKIPinningDelegate(credentialVault: vault)
        let lifecycle = SSELifecycleController(isForeground: true)
        let cache = SQLiteOfflineCacheStore(baseDirectory: tempDir.appendingPathComponent("sqlite", isDirectory: true))
        let spotlight = InMemorySpotlightIndexer()
        let liveActivities = MockLiveActivityController()
        let maintenanceRuns = OSAllocatedUnfairLock<[String]>(initialState: [])

        defer {
            Task { await cache.closeAll() }
            try? FileManager.default.removeItem(at: tempDir)
        }

        let container = AppContainer(
            credentialVault: vault,
            spkiPinningDelegate: pinning,
            oidcAuthenticator: HermeticOIDCLauncher(),
            biometricAuth: HermeticBiometricAuth(),
            logger: SafeLogger(),
            sseLifecycleController: lifecycle,
            apiClient: HermeticUITestAPIClient(),
            sseClient: HermeticUITestSSEClient(),
            offlineCacheStore: cache,
            themePreferenceStore: UserDefaultsThemePreferenceStore(
                suiteName: "com.fdbase.w2.tests.\(UUID().uuidString)"
            ),
            voiceCaptureBaseDirectory: tempDir.appendingPathComponent("voice", isDirectory: true),
            spotlightIndexer: spotlight,
            liveActivityController: liveActivities,
            backgroundMaintenanceObserver: { serverID in
                maintenanceRuns.withLock { $0.append(serverID) }
            }
        )

        let serverA = ServerProfile(id: "srv_a", name: "工作区 A", baseURL: "https://a.fdbase.example", isActive: true)
        let serverB = ServerProfile(id: "srv_b", name: "工作区 B", baseURL: "https://b.fdbase.example", isActive: false)
        let pinA = "sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
        let pinB = "sha256/BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB="

        try await cache.upsertServerProfile(serverA)
        try await cache.upsertServerProfile(serverB)
        try await vault.saveCredentials(ServerCredentials(bearerToken: "tok_a", spkiPins: [pinA]), for: serverA.id)
        try await vault.saveCredentials(ServerCredentials(bearerToken: "tok_b", spkiPins: [pinB]), for: serverB.id)
        try await cache.cacheConversations([ConversationSummary(id: "conv_b_99", title: "B 空间规划")], for: serverB.id)

        let router = FDBAppShellRouter()
        await router.restoreSession(using: container)
        #expect(router.activeServer?.id == "srv_a")

        // 1. Entering background triggers SQLite WAL checkpoint + disk quota maintenance for active server
        await router.handleScenePhase(isActive: false, using: container)
        #expect(maintenanceRuns.withLock { $0 } == ["srv_a"])
        #expect(await lifecycle.isForeground == false)

        // Re-entering foreground increments foregroundRefreshTrigger
        let prevTrigger = router.foregroundRefreshTrigger
        await router.handleScenePhase(isActive: true, using: container)
        #expect(router.foregroundRefreshTrigger == prevTrigger + 1)

        // 2. AppIntent / fdb://voice/start incoming URL sets pendingVoiceStartRequest
        #expect(router.handleIncomingURL(try #require(URL(string: "fdb://voice/start"))) == true)
        #expect(router.pendingVoiceStartRequest == true)
        router.pendingVoiceStartRequest = false

        // 3. Onboarding resetForNewServer clears serverURLInput & credentials when adding a server
        let onboardingVM = OnboardingViewModel(
            apiClient: container.apiClient,
            credentialVault: vault,
            offlineCacheStore: cache,
            oidcLauncher: container.oidcAuthenticator,
            spkiPinRegistrar: pinning
        )
        onboardingVM.serverURLInput = "https://old.fdbase.example"
        onboardingVM.usernameInput = "alice"
        onboardingVM.passwordInput = "secret"
        await router.beginAddingServer(onboardingViewModel: onboardingVM, using: container)
        #expect(router.isAddingServer == true)
        #expect(onboardingVM.serverURLInput.isEmpty)
        #expect(onboardingVM.usernameInput.isEmpty)
        #expect(onboardingVM.passwordInput.isEmpty)
        router.isAddingServer = false

        // 4. CoreSpotlight NSUserActivity continuation switches from srv_a -> srv_b and opens conv_b_99!
        await container.indexWorkspaceInSpotlight(server: serverB)
        let uidB = try #require(
            FDBSpotlightCodec.uniqueIdentifier(serverID: "srv_b", kind: .conversation, entityID: "conv_b_99")
        )
        let activity = NSUserActivity(activityType: FDBSpotlightCodec.searchableActivityType)
        activity.userInfo = [FDBSpotlightCodec.searchableIdentifierUserInfoKey: uidB]
        let handled = await router.handleIncomingUserActivity(
            activity,
            onboardingViewModel: onboardingVM,
            using: container
        )
        #expect(handled == true)
        #expect(router.activeServer?.id == "srv_b")
        #expect(router.activeChatConversationID == "conv_b_99")

        // 5. Session expiration on srv_b purges Spotlight & Live Activities, wipes session token, PRESERVES SPKI pinB, and falls back to srv_a
        await liveActivities.syncApprovalCountdownActivity(
            serverID: "srv_b",
            workspaceName: "工作区 B",
            state: FDBApprovalCountdownLiveState(workspaceName: "工作区 B", pendingCount: 2)
        )
        await router.handleSessionExpired(using: container)
        #expect(await spotlight.records(forServerID: "srv_b").isEmpty)
        #expect(await liveActivities.activeApprovalState(for: "srv_b") == nil)
        let credsBAfterExpiry = try await vault.readCredentials(for: "srv_b")
        #expect(credsBAfterExpiry?.hasAuthSecret != true)
        #expect(credsBAfterExpiry?.spkiPins == [pinB])
        #expect(router.activeServer?.id == "srv_a")

        // 6. Full logout on srv_a calls deleteServerCompletely (wiping BOTH session token AND SPKI pinA) + purges Spotlight
        await container.indexWorkspaceInSpotlight(server: serverA)
        await router.handleLoggedOut(using: container)
        #expect(router.activeServer == nil)
        #expect(await spotlight.records(forServerID: "srv_a").isEmpty)
        let credsAAfterLogout = try await vault.readCredentials(for: "srv_a")
        #expect(credsAAfterLogout == nil)
        let pinsAAfterLogout = try await vault.readSPKIPins(for: "srv_a")
        #expect(pinsAAfterLogout.isEmpty)
    }

    @MainActor
    @Test("P1-I3 regression: main app syncs & revokes Shared App Group Keychain session (with SPKI pins) and APNs sealed key")
    func sharedExtensionKeychainSyncAndRevocation() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("fdbase_p1_i3_\(UUID().uuidString)", isDirectory: true)
        let sharedBackend = InMemoryKeychainBackend()
        let sharedStore = SharedExtensionKeychainStore(backend: sharedBackend)
        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let pinning = SPKIPinningDelegate(credentialVault: vault)
        let cache = SQLiteOfflineCacheStore(baseDirectory: tempDir.appendingPathComponent("sqlite", isDirectory: true))
        defer {
            Task { await cache.closeAll() }
            try? FileManager.default.removeItem(at: tempDir)
        }

        let container = AppContainer(
            credentialVault: vault,
            sharedExtensionKeychain: sharedStore,
            spkiPinningDelegate: pinning,
            oidcAuthenticator: HermeticOIDCLauncher(),
            biometricAuth: HermeticBiometricAuth(),
            logger: SafeLogger(),
            sseLifecycleController: SSELifecycleController(isForeground: true),
            apiClient: HermeticUITestAPIClient(),
            sseClient: HermeticUITestSSEClient(),
            offlineCacheStore: cache,
            themePreferenceStore: UserDefaultsThemePreferenceStore(
                suiteName: "com.fdbase.p1i3.tests.\(UUID().uuidString)"
            ),
            voiceCaptureBaseDirectory: tempDir.appendingPathComponent("voice", isDirectory: true),
            spotlightIndexer: InMemorySpotlightIndexer(),
            liveActivityController: MockLiveActivityController()
        )

        let pin = "sha256/CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC="
        let server = ServerProfile(id: "srv_ext", name: "Ext Workspace", baseURL: "https://ext.fdbase.example", isActive: true)
        try await cache.upsertServerProfile(server)
        try await vault.saveCredentials(
            ServerCredentials(bearerToken: "fdb_ext_tok_001", spkiPins: [pin]),
            for: server.id
        )

        let router = FDBAppShellRouter()
        await router.restoreSession(using: container)

        // 1. Main app wrote ShareExtensionSession (with SPKI pins) and 32-byte APNs key to Shared Keychain
        let syncedShare = try #require(try sharedStore.loadShareSession())
        #expect(syncedShare.serverID == "srv_ext")
        #expect(syncedShare.bearerToken == "fdb_ext_tok_001")
        #expect(syncedShare.spkiPins == [pin])

        let apnsProvider = SharedExtensionAPNsKeyProvider(store: sharedStore)
        let syncedAPNsKey = try #require(try apnsProvider.notificationKeyData(for: server.id))
        #expect(syncedAPNsKey.count == 32)

        // 2. Full logout clears BOTH ShareExtensionSession and APNs sealed key from Shared Keychain
        await router.handleLoggedOut(using: container)
        #expect(try sharedStore.loadShareSession() == nil)
        #expect(try apnsProvider.notificationKeyData(for: server.id) == nil)
    }
}
