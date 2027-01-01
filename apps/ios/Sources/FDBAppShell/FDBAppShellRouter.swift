import FDBCore
import FDBDiagnostics
import FDBNetworking
import FDBPersistence
import FDBSecurity
import FDBSystemIntegrations
import FeatureOnboarding
import SwiftUI
import ToneIR
import ToneUI

public enum FDBMainTab: String, Sendable, CaseIterable, Hashable {
    case hub
    case approvals
    case spaces
    case settings

    public var title: String {
        switch self {
        case .hub: return "指挥中心"
        case .approvals: return "审批"
        case .spaces: return "空间"
        case .settings: return "设置"
        }
    }

    public var systemImage: String {
        switch self {
        case .hub: return "square.grid.2x2"
        case .approvals: return "checkmark.square"
        case .spaces: return "folder"
        case .settings: return "slider.horizontal.3"
        }
    }
}

/// Space-scoped file deep-link destination (`fdb://<space>/vfs/file/<path>`).
public struct DeepLinkedSpaceFileTarget: Sendable, Equatable, Hashable {
    public let slug: String
    public let path: String

    public init(slug: String, path: String) {
        self.slug = slug
        self.path = path
    }
}

/// Identifiable validated HTTPS URL presented inside an isolated in-app `SFSafariViewController`.
public struct PresentedExternalURL: Identifiable, Sendable, Equatable, Hashable {
    public var id: String { url.absoluteString }
    public let url: URL

    public init(url: URL) {
        self.url = url
    }
}

/// Pending Siri / Action Button Quick Ask prompt bound to a newly opened conversation.
public struct PendingChatAutoPrompt: Sendable, Equatable, Hashable {
    public let conversationID: String
    public let prompt: String

    public init(conversationID: String, prompt: String) {
        self.conversationID = conversationID
        self.prompt = prompt
    }
}

/// Active M2 expanded workspace module destination routed via canonical `fdb://` deep links.
public enum FDBWorkspaceModuleDestination: Sendable, Equatable, Hashable, Identifiable {
    case kb(spaceSlug: String? = nil, path: String? = nil)
    case tables(spaceSlug: String? = nil, tableID: String? = nil)
    case calendar(eventID: String? = nil)
    case ontology(spaceSlug: String? = nil, namespace: String? = nil, objectType: String? = nil, objectID: String? = nil)
    case bots(spaceID: String? = nil, threadID: String? = nil, botID: String? = nil)
    case memory(spaceSlug: String? = nil, entryID: String? = nil)

    public var id: String {
        switch self {
        case let .kb(spaceSlug, path):
            return "kb::\(spaceSlug ?? "")::\(path ?? "")"
        case let .tables(spaceSlug, tableID):
            return "tables::\(spaceSlug ?? "")::\(tableID ?? "")"
        case let .calendar(eventID):
            return "calendar::\(eventID ?? "")"
        case let .ontology(spaceSlug, namespace, objectType, objectID):
            return "ontology::\(spaceSlug ?? "")::\(namespace ?? "")::\(objectType ?? "")::\(objectID ?? "")"
        case let .bots(spaceID, threadID, botID):
            return "bots::\(spaceID ?? "")::\(threadID ?? "")::\(botID ?? "")"
        case let .memory(spaceSlug, entryID):
            return "memory::\(spaceSlug ?? "")::\(entryID ?? "")"
        }
    }
}

/// Composition root router & lifecycle coordinator for `FDBAppShell`.
@Observable
@MainActor
public final class FDBAppShellRouter {
    public var activeDeepLink: FDBDeepLink?
    public var pendingDeepLink: FDBDeepLink?
    public var isRestoringSession: Bool = true
    public var activeServer: ServerProfile?
    public var isAddingServer: Bool = false
    public var selectedTab: FDBMainTab = .hub
    public var activeChatConversationID: String?
    public var activeWorkspaceModule: FDBWorkspaceModuleDestination?
    public var deepLinkedApprovalID: String?
    public var deepLinkedSpaceSlug: String?
    public var deepLinkedSpaceFile: DeepLinkedSpaceFileTarget?
    public var spacesSearchFocusTrigger: Int = 0
    public var brandConfig: BrandConfig? {
        didSet {
            if brandConfig != oldValue {
                cachedToneTheme = ToneTheme(brandOverride: brandConfig?.palette?.toToneBrandOverride())
            }
        }
    }
    public private(set) var cachedToneTheme: ToneTheme
    public var themeMode: ThemeMode = .system
    public var orgMode: String?
    public var pendingApprovalsCount: Int = 0
    public var allowedEntryOrigins: [String] = []
    public var activeVersionSkew: VersionSkewState?
    public var serverCapabilities: ServerCapabilities?
    public var skewWarningDismissed: Bool = false
    public var mustChangePasswordRequired: Bool = false
    public var workspaceMeetingsAvailable: Bool = false
    public var presentedExternalURL: PresentedExternalURL?
    public var pendingCrashReport: PendingCrashReport?
    public var isSendingCrashReport: Bool = false
    public var crashRecoveryError: HumanError?
    public var pendingVoiceStartRequest: Bool = false
    public var pendingQuickAskPrompt: String?
    public var pendingChatAutoPrompt: PendingChatAutoPrompt?
    public var isCommandPalettePresented: Bool = false
    public var commandPaletteQuery: String = ""
    public var commandPaletteResults: [CommandPaletteEntry] = CommandPaletteEntry.defaultQuickActions
    public var foregroundRefreshTrigger: Int = 0
    public var osLayout: OSLayoutEnvelope?
    public var osLayoutRevision: Int = 0
    public var osLayoutRefreshTrigger: Int = 0

    @ObservationIgnored private var snoozedCrashReportIDs: Set<String> = []
    @ObservationIgnored private var isSceneActive: Bool = true
    @ObservationIgnored private var outboxReplayTask: Task<Void, Never>?
    @ObservationIgnored private var pendingReplayPassRequested: Bool = false
    @ObservationIgnored private var lastAuthEventID: String?
    @ObservationIgnored private var authEventStreamServerID: String?
    @ObservationIgnored private var authEventsTask: Task<Void, Never>?
    @ObservationIgnored private var workspaceBootstrapTask: Task<Void, Never>?
    @ObservationIgnored private var workspaceGeneration: UInt64 = 0
    @ObservationIgnored private var endingServerID: String?
    @ObservationIgnored private var networkWakeupTask: Task<Void, Never>?
    @ObservationIgnored private var hydratedControlPlaneServerID: String?

    public var isPersonalMode: Bool {
        orgMode?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "opc"
    }

    /// Suppresses the Approvals tab in personal (`opc`) mode when there are zero pending
    /// approvals; automatically surfaces it as soon as pending approvals arrive or the
    /// organization upgrades to enterprise mode.
    public var shouldShowApprovalsTab: Bool {
        !(isPersonalMode && pendingApprovalsCount <= 0)
    }

    public var visibleTabs: [FDBMainTab] {
        FDBMainTab.allCases.filter { tab in
            if tab == .approvals {
                return shouldShowApprovalsTab
            }
            return true
        }
    }

    public var isHardBlockedByVersionSkew: Bool {
        if case .hardBlock = activeVersionSkew {
            return true
        }
        return false
    }

    /// Evaluates dynamic plugin availability against the latest `/api/v1/capabilities` snapshot.
    public func isPluginEnabled(_ pluginID: String) -> Bool {
        guard let caps = serverCapabilities else {
            return true
        }
        if caps.enabledPlugins.isEmpty && caps.features.isEmpty {
            return true
        }
        return caps.isPluginEnabled(pluginID)
    }

    public func updateOrgMode(_ mode: String?) {
        orgMode = mode
        if !shouldShowApprovalsTab && selectedTab == .approvals {
            selectedTab = .hub
        }
    }

    public func updatePendingApprovalsCount(_ count: Int) {
        pendingApprovalsCount = max(0, count)
        if !shouldShowApprovalsTab && selectedTab == .approvals {
            selectedTab = .hub
        }
    }

    public init(
        activeDeepLink: FDBDeepLink? = nil,
        themeStore: (any ThemePreferenceStoreProtocol)? = nil
    ) {
        self.activeDeepLink = activeDeepLink
        let initialBrand: BrandConfig?
        if let themeStore {
            self.themeMode = themeStore.loadThemeModeSync()
            initialBrand = themeStore.loadCachedBrandSync(for: nil)
        } else {
            initialBrand = nil
        }
        self.brandConfig = initialBrand
        self.cachedToneTheme = ToneTheme(brandOverride: initialBrand?.palette?.toToneBrandOverride())
    }

    /// Creates a Frame-1 Zero-FOUC router pre-populated with saved `ThemeMode` and cached `BrandConfig`.
    public static func bootstrapped(
        activeDeepLink: FDBDeepLink? = nil,
        themeStore: any ThemePreferenceStoreProtocol = UserDefaultsThemePreferenceStore()
    ) -> FDBAppShellRouter {
        FDBAppShellRouter(activeDeepLink: activeDeepLink, themeStore: themeStore)
    }

    @discardableResult
    public func handleIncomingURL(_ url: URL) -> Bool {
        guard let route = FDBSystemDeepLinkBridge.parseSystemURI(url.absoluteString) else {
            return false
        }
        switch route {
        case .startVoiceCapture:
            pendingVoiceStartRequest = true
            return true
        case let .deepLink(link, prompt):
            if let prompt {
                pendingQuickAskPrompt = prompt
            }
            activeDeepLink = link
            return true
        }
    }

    /// Consumes and clears any queued Siri / Action Button Quick Ask prompt.
    public func takePendingQuickAskPrompt() -> String? {
        guard let raw = pendingQuickAskPrompt?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            pendingQuickAskPrompt = nil
            return nil
        }
        pendingQuickAskPrompt = nil
        return raw
    }

    /// Consumes a queued chat auto-prompt if it belongs to `conversationID`.
    public func takePendingChatAutoPrompt(for conversationID: String) -> String? {
        guard let pending = pendingChatAutoPrompt, pending.conversationID == conversationID else {
            return nil
        }
        pendingChatAutoPrompt = nil
        return pending.prompt
    }

    /// Consumes a live ``FDBSystemRoute`` dispatched by Siri, Action Button, Shortcuts, or deep links.
    public func consumeSystemRoute(
        _ route: FDBSystemRoute,
        onboardingViewModel: OnboardingViewModel
    ) async {
        switch route {
        case .startVoiceCapture:
            pendingVoiceStartRequest = true
        case let .deepLink(link, prompt):
            if let prompt {
                pendingQuickAskPrompt = prompt
            }
            await consumeDeepLink(link, onboardingViewModel: onboardingViewModel)
        }
    }

    /// Resolves and routes a CoreSpotlight `NSUserActivity` continuation back to its owning workspace & deep link.
    @discardableResult
    public func handleIncomingUserActivity(
        _ activity: NSUserActivity,
        onboardingViewModel: OnboardingViewModel? = nil,
        using container: AppContainer? = nil
    ) async -> Bool {
        guard let selection = FDBSpotlightCodec.resolveSelection(from: activity) else {
            return false
        }
        if let targetServerID = selection.serverID,
           let container,
           activeServer?.id != targetServerID {
            let profiles = (try? await container.offlineCacheStore.listServerProfiles()) ?? []
            if let targetProfile = profiles.first(where: { $0.id == targetServerID }) {
                await container.hydrateSPKIPins(for: targetProfile.id, baseURL: targetProfile.baseURL)
                let creds = try? await container.credentialVault.readCredentials(for: targetProfile.id)
                if creds?.hasAuthSecret == true {
                    try? await container.offlineCacheStore.setActiveServer(serverID: targetProfile.id)
                    await handleServerSwitched(targetProfile, using: container)
                }
            }
        }
        if let onboardingViewModel {
            await consumeDeepLink(selection.deepLink, onboardingViewModel: onboardingViewModel)
        } else {
            activeDeepLink = selection.deepLink
        }
        return true
    }

    public func restoreSession(using container: AppContainer) async {
        await container.ensureTokenRotationHandlerReady()
        await container.seedHermeticFixtureIfNeeded()

        // Synchronously apply cached appearance before awaiting disk/Keychain I/O
        themeMode = container.themePreferenceStore.loadThemeModeSync()
        if brandConfig == nil {
            brandConfig = container.themePreferenceStore.loadCachedBrandSync(for: nil)
        }
        themeMode = await container.themePreferenceStore.loadThemeMode()

        let storedActive = try? await container.offlineCacheStore.getActiveServerProfile()
        let allProfiles = (try? await container.offlineCacheStore.listServerProfiles()) ?? []

        var orderedCandidates: [ServerProfile] = []
        if let storedActive {
            orderedCandidates.append(storedActive)
        }
        for profile in allProfiles where !orderedCandidates.contains(where: { $0.id == profile.id }) {
            orderedCandidates.append(profile)
        }

        var restoredServer: ServerProfile?
        for candidate in orderedCandidates {
            await container.hydrateSPKIPins(for: candidate.id, baseURL: candidate.baseURL)
            let creds = try? await container.credentialVault.readCredentials(for: candidate.id)
            if creds?.hasAuthSecret == true {
                restoredServer = candidate
                break
            }
        }

        if let server = restoredServer {
            if storedActive?.id != server.id {
                try? await container.offlineCacheStore.setActiveServer(serverID: server.id)
            }
            activeServer = server
            let cachedBrand = (try? await container.offlineCacheStore.readBrand(for: server.id))
                ?? container.themePreferenceStore.loadCachedBrandSync(for: server.id)
            brandConfig = cachedBrand
            if let cachedBrand {
                container.themePreferenceStore.saveCachedBrandSync(cachedBrand, for: server.id)
            }
            #if DEBUG
            if container.isHermeticUITest {
                orgMode = HermeticUITestFixture.demoOrg.mode
                pendingApprovalsCount = HermeticUITestFixture.demoApprovals.count
                workspaceMeetingsAvailable = true
            }
            #endif
        } else {
            activeServer = nil
            brandConfig = nil
        }

        let pendingCrashes = await container.diagnosticsService.listPendingCrashes()
        pendingCrashReport = pendingCrashes.first { !snoozedCrashReportIDs.contains($0.id) }
        isRestoringSession = false

        // P0-5 Privacy Gate: NEVER fire telemetry before user completes Onboarding & records consent.
        if let server = activeServer {
            await container.syncSharedExtensionSession(for: server)
            startWorkspaceBackgroundMonitors(for: server, using: container)
            let diagnostics = container.diagnosticsService
            let version = container.clientVersion
            let osVersion = ProcessInfo.processInfo.operatingSystemVersionString
            Task {
                let prefs = await diagnostics.loadPreferences()
                guard prefs.telemetryEnabled else { return }
                _ = await diagnostics.sendTelemetryIfDue(appVersion: version, osVersion: osVersion)
            }
            scheduleWorkspaceBootstrapAndReplay(for: server.id, using: container)
        } else {
            stopWorkspaceBackgroundMonitors()
        }
    }

    public func sendPendingCrash(userNote: String?, using container: AppContainer) async {
        guard let report = pendingCrashReport, !isSendingCrashReport else { return }
        isSendingCrashReport = true
        crashRecoveryError = nil
        do {
            try await container.diagnosticsService.sendPendingCrash(id: report.id, userNote: userNote)
            snoozedCrashReportIDs.remove(report.id)
            isSendingCrashReport = false
            let remaining = await container.diagnosticsService.listPendingCrashes()
            pendingCrashReport = remaining.first { !snoozedCrashReportIDs.contains($0.id) }
        } catch {
            isSendingCrashReport = false
            crashRecoveryError = HumanError.present(anyError: error)
        }
    }

    /// Explicitly discards and deletes the pending crash report from disk (invoked ONLY by the「忽略」CTA).
    public func discardPendingCrash(using container: AppContainer) async {
        guard let report = pendingCrashReport else { return }
        snoozedCrashReportIDs.remove(report.id)
        await container.diagnosticsService.discardPendingCrash(id: report.id)
        crashRecoveryError = nil
        let remaining = await container.diagnosticsService.listPendingCrashes()
        pendingCrashReport = remaining.first { !snoozedCrashReportIDs.contains($0.id) }
    }

    /// Snoozes the crash recovery sheet for the current app session when dismissed via `✕` or swipe-down,
    /// keeping the report safely on disk for future opt-in submission.
    public func snoozePendingCrashSheet() {
        guard let report = pendingCrashReport else { return }
        snoozedCrashReportIDs.insert(report.id)
        crashRecoveryError = nil
        pendingCrashReport = nil
    }

    public func beginAddingServer(
        onboardingViewModel: OnboardingViewModel? = nil,
        using container: AppContainer? = nil
    ) async {
        if let current = activeServer, let container {
            await container.abortActiveVoiceCapture(for: current.id, reason: "adding_server")
        }
        if let onboardingViewModel {
            Self.resetOnboardingState(onboardingViewModel)
        }
        isAddingServer = true
    }

    public func handleAuthenticated(_ profile: ServerProfile) {
        activeServer = profile
        brandConfig = nil
        orgMode = nil
        pendingApprovalsCount = 0
        allowedEntryOrigins = []
        activeVersionSkew = nil
        skewWarningDismissed = false
        mustChangePasswordRequired = false
        workspaceMeetingsAvailable = false
        osLayout = nil
        osLayoutRevision = 0
        hydratedControlPlaneServerID = nil
        isAddingServer = false
        activeChatConversationID = nil
        activeWorkspaceModule = nil
        deepLinkedApprovalID = nil
        deepLinkedSpaceSlug = nil
        deepLinkedSpaceFile = nil
        pendingChatAutoPrompt = nil
        selectedTab = .hub
    }

    public func completeAuthentication(
        _ profile: ServerProfile,
        previousServerID: String?,
        onboardingViewModel: OnboardingViewModel,
        using container: AppContainer
    ) async {
        if let previousServerID, previousServerID != profile.id {
            await container.abortActiveVoiceCapture(for: previousServerID, reason: "authenticated_new_server")
            await container.bootstrapCoalescer.invalidate(serverID: previousServerID)
        }
        Self.resetOnboardingState(onboardingViewModel)
        handleAuthenticated(profile)
        await container.hydrateSPKIPins(for: profile.id, baseURL: profile.baseURL)
        await container.syncSharedExtensionSession(for: profile)
        brandConfig = (try? await container.offlineCacheStore.readBrand(for: profile.id))
            ?? container.themePreferenceStore.loadCachedBrandSync(for: profile.id)
        startWorkspaceBackgroundMonitors(for: profile, using: container)

        if let queuedLink = pendingDeepLink {
            pendingDeepLink = nil
            await consumeDeepLink(queuedLink, onboardingViewModel: onboardingViewModel)
        }

        scheduleWorkspaceBootstrapAndReplay(for: profile.id, using: container)
    }

    public func handleServerSwitched(_ server: ServerProfile, using container: AppContainer) async {
        workspaceGeneration &+= 1
        workspaceBootstrapTask?.cancel()
        workspaceBootstrapTask = nil
        if let previous = activeServer, previous.id != server.id {
            await container.abortActiveVoiceCapture(for: previous.id, reason: "server_switched")
            await container.bootstrapCoalescer.invalidate(serverID: previous.id)
        }
        await container.bootstrapCoalescer.invalidate(serverID: server.id)
        await container.hydrateSPKIPins(for: server.id, baseURL: server.baseURL)
        await container.syncSharedExtensionSession(for: server)
        let cachedBrand = (try? await container.offlineCacheStore.readBrand(for: server.id))
            ?? container.themePreferenceStore.loadCachedBrandSync(for: server.id)
        brandConfig = cachedBrand
        if let cachedBrand {
            container.themePreferenceStore.saveCachedBrandSync(cachedBrand, for: server.id)
        }
        orgMode = nil
        pendingApprovalsCount = 0
        allowedEntryOrigins = []
        activeVersionSkew = nil
        skewWarningDismissed = false
        mustChangePasswordRequired = false
        workspaceMeetingsAvailable = false
        osLayout = nil
        osLayoutRevision = 0
        hydratedControlPlaneServerID = nil
        activeChatConversationID = nil
        activeWorkspaceModule = nil
        deepLinkedApprovalID = nil
        deepLinkedSpaceSlug = nil
        deepLinkedSpaceFile = nil
        pendingChatAutoPrompt = nil
        activeServer = server
        selectedTab = .hub
        startWorkspaceBackgroundMonitors(for: server, using: container)
        scheduleWorkspaceBootstrapAndReplay(for: server.id, using: container)
    }

    /// Clears revoked auth secrets (preserving SPKI pins if present) BEFORE selecting any
    /// remaining valid server or falling back cleanly to Onboarding.
    public func handleSessionExpired(using container: AppContainer) async {
        guard let endedServer = activeServer, endingServerID != endedServer.id else { return }
        endingServerID = endedServer.id
        defer {
            if endingServerID == endedServer.id {
                endingServerID = nil
            }
        }
        workspaceGeneration &+= 1
        workspaceBootstrapTask?.cancel()
        workspaceBootstrapTask = nil
        await container.bootstrapCoalescer.invalidate(serverID: endedServer.id)

        // Wipe revoked auth secrets immediately (preserving SPKI pins) before slower system cleanups.
        container.clearSharedExtensionSession(removingAPNsKeyFor: nil)
        if let keychain = container.credentialVault as? KeychainStore {
            try? await keychain.clearServer(endedServer.id)
        } else if let existing = try? await container.credentialVault.readCredentials(for: endedServer.id),
                  !existing.spkiPins.isEmpty {
            try? await container.credentialVault.saveCredentials(
                ServerCredentials(
                    bearerToken: nil,
                    sessionCookie: nil,
                    refreshHint: nil,
                    sessionID: nil,
                    tokenExpiresAt: nil,
                    spkiPins: existing.spkiPins
                ),
                for: endedServer.id
            )
        } else {
            try? await container.credentialVault.clearServer(endedServer.id)
        }

        await container.abortAndPurgeVoiceCapture(for: endedServer.id, reason: "session_expired")
        try? await container.spotlightIndexer.purgeServer(serverID: endedServer.id)
        await container.liveActivityController.endAllActivities(forServerID: endedServer.id)

        await transitionAfterServerEnded(endedServer, clearInMemorySPKIPins: false, using: container)
    }

    /// Full user-initiated logout: clears stored auth secrets, trust pins, Spotlight domain, Live Activities,
    /// SQLite cache & ServerProfile, and transitions cleanly to Onboarding.
    public func handleLoggedOut(using container: AppContainer) async {
        guard let endedServer = activeServer, endingServerID != endedServer.id else { return }
        endingServerID = endedServer.id
        defer {
            if endingServerID == endedServer.id {
                endingServerID = nil
            }
        }
        workspaceGeneration &+= 1
        workspaceBootstrapTask?.cancel()
        workspaceBootstrapTask = nil
        await container.abortAndPurgeVoiceCapture(for: endedServer.id, reason: "logout")
        try? await container.spotlightIndexer.purgeServer(serverID: endedServer.id)
        await container.liveActivityController.endAllActivities(forServerID: endedServer.id)
        container.themePreferenceStore.saveCachedBrandSync(nil, for: endedServer.id)
        container.clearSharedExtensionSession(removingAPNsKeyFor: endedServer.id)
        await container.deleteServerCredentialsCompletely(for: endedServer.id)
        try? await container.offlineCacheStore.clearServerCache(serverID: endedServer.id)
        try? await container.offlineCacheStore.removeServerProfile(serverID: endedServer.id)
        await transitionAfterServerEnded(endedServer, clearInMemorySPKIPins: true, using: container)
    }

    public func consumeDeepLink(
        _ link: FDBDeepLink,
        onboardingViewModel: OnboardingViewModel
    ) async {
        switch link {
        case let .pair(origin, code, spki):
            if activeServer != nil {
                isAddingServer = true
            }
            await onboardingViewModel.handlePairDeepLink(origin: origin, code: code, spki: spki)

        case .authCallback:
            // Guard `fdb://auth/callback` strictly behind an active pending OIDC session;
            // unsolicited auth callbacks are ignored silently for anti-CSRF safety.
            guard onboardingViewModel.hasPendingOIDCSession else {
                return
            }
            if activeServer != nil {
                isAddingServer = true
            }

        case .hub:
            guard activeServer != nil else {
                pendingDeepLink = link
                return
            }
            isAddingServer = false
            activeChatConversationID = nil
            activeWorkspaceModule = nil
            deepLinkedApprovalID = nil
            deepLinkedSpaceSlug = nil
            deepLinkedSpaceFile = nil
            selectedTab = .hub

        case let .chat(conversationID):
            guard activeServer != nil else {
                pendingDeepLink = link
                return
            }
            isAddingServer = false
            activeWorkspaceModule = nil
            selectedTab = .hub
            if let validConvID = Self.nonBlank(conversationID) {
                activeChatConversationID = validConvID
            } else {
                // Bare `fdb://chat` has no conversation ID; open Hub conversation list rather than a 404 "default" ID.
                activeChatConversationID = nil
            }

        case .approvals:
            guard activeServer != nil else {
                pendingDeepLink = link
                return
            }
            isAddingServer = false
            activeChatConversationID = nil
            activeWorkspaceModule = nil
            deepLinkedApprovalID = nil
            selectedTab = .approvals

        case let .approvalDetail(approvalID):
            guard activeServer != nil else {
                pendingDeepLink = link
                return
            }
            isAddingServer = false
            activeChatConversationID = nil
            activeWorkspaceModule = nil
            deepLinkedApprovalID = approvalID
            if !shouldShowApprovalsTab {
                pendingApprovalsCount = max(1, pendingApprovalsCount)
            }
            selectedTab = .approvals

        case .spaces:
            guard activeServer != nil else {
                pendingDeepLink = link
                return
            }
            isAddingServer = false
            activeChatConversationID = nil
            activeWorkspaceModule = nil
            deepLinkedSpaceSlug = nil
            deepLinkedSpaceFile = nil
            selectedTab = .spaces

        case let .spaceDetail(slug):
            guard activeServer != nil else {
                pendingDeepLink = link
                return
            }
            isAddingServer = false
            activeChatConversationID = nil
            activeWorkspaceModule = nil
            deepLinkedSpaceFile = nil
            deepLinkedSpaceSlug = slug
            selectedTab = .spaces

        case let .spaceFile(slug, path):
            guard activeServer != nil else {
                pendingDeepLink = link
                return
            }
            isAddingServer = false
            activeChatConversationID = nil
            activeWorkspaceModule = nil
            deepLinkedSpaceSlug = slug
            deepLinkedSpaceFile = DeepLinkedSpaceFileTarget(slug: slug, path: path)
            selectedTab = .spaces

        case let .spaceKB(slug, path):
            guard activeServer != nil else {
                pendingDeepLink = link
                return
            }
            isAddingServer = false
            activeChatConversationID = nil
            selectedTab = .hub
            activeWorkspaceModule = .kb(spaceSlug: slug, path: Self.nonBlank(path))

        case let .spaceTable(slug, tableID):
            guard activeServer != nil else {
                pendingDeepLink = link
                return
            }
            isAddingServer = false
            activeChatConversationID = nil
            selectedTab = .hub
            activeWorkspaceModule = .tables(spaceSlug: slug, tableID: Self.nonBlank(tableID))

        case let .spaceOntology(slug, subpath):
            guard activeServer != nil else {
                pendingDeepLink = link
                return
            }
            isAddingServer = false
            activeChatConversationID = nil
            selectedTab = .hub
            let parsed = Self.parseOntologySubpath(subpath)
            activeWorkspaceModule = .ontology(
                spaceSlug: slug,
                namespace: parsed.namespace,
                objectType: parsed.objectType,
                objectID: parsed.objectID
            )

        case let .spaceMemory(slug, entryID):
            guard activeServer != nil else {
                pendingDeepLink = link
                return
            }
            isAddingServer = false
            activeChatConversationID = nil
            selectedTab = .hub
            activeWorkspaceModule = .memory(spaceSlug: slug, entryID: Self.nonBlank(entryID))

        case let .kb(spaceSlug, path):
            guard activeServer != nil else {
                pendingDeepLink = link
                return
            }
            isAddingServer = false
            activeChatConversationID = nil
            selectedTab = .hub
            activeWorkspaceModule = .kb(spaceSlug: spaceSlug, path: path)

        case let .tables(spaceSlug, tableID):
            guard activeServer != nil else {
                pendingDeepLink = link
                return
            }
            isAddingServer = false
            activeChatConversationID = nil
            selectedTab = .hub
            activeWorkspaceModule = .tables(spaceSlug: spaceSlug, tableID: tableID)

        case let .calendar(eventID):
            guard activeServer != nil else {
                pendingDeepLink = link
                return
            }
            isAddingServer = false
            activeChatConversationID = nil
            selectedTab = .hub
            activeWorkspaceModule = .calendar(eventID: eventID)

        case let .ontology(spaceSlug, namespace, objectType, objectID):
            guard activeServer != nil else {
                pendingDeepLink = link
                return
            }
            isAddingServer = false
            activeChatConversationID = nil
            selectedTab = .hub
            activeWorkspaceModule = .ontology(
                spaceSlug: spaceSlug,
                namespace: namespace,
                objectType: objectType,
                objectID: objectID
            )

        case let .bots(spaceID, threadID, botID):
            guard activeServer != nil else {
                pendingDeepLink = link
                return
            }
            isAddingServer = false
            activeChatConversationID = nil
            selectedTab = .hub
            activeWorkspaceModule = .bots(
                spaceID: spaceID,
                threadID: threadID,
                botID: botID
            )

        case let .memory(spaceSlug, entryID):
            guard activeServer != nil else {
                pendingDeepLink = link
                return
            }
            isAddingServer = false
            activeChatConversationID = nil
            selectedTab = .hub
            activeWorkspaceModule = .memory(spaceSlug: Self.nonBlank(spaceSlug), entryID: Self.nonBlank(entryID))

        case .settings:
            guard activeServer != nil else {
                pendingDeepLink = link
                return
            }
            isAddingServer = false
            activeChatConversationID = nil
            activeWorkspaceModule = nil
            selectedTab = .settings
        }
    }

    public func clearDeepLinkedSpaceSelection() {
        deepLinkedSpaceSlug = nil
        deepLinkedSpaceFile = nil
    }

    public func focusSpacesSearch() {
        activeChatConversationID = nil
        activeWorkspaceModule = nil
        selectedTab = .spaces
        spacesSearchFocusTrigger &+= 1
    }

    /// Cleanly separates `.active`, `.inactive`, and `.background` SwiftUI `ScenePhase` transitions:
    /// - `.active`: resumes SSE lifecycle, triggers foreground refresh, starts monitors & replays outbox.
    /// - `.inactive`: preserves active SSE connections and skips heavy WAL/VACUUM maintenance (FaceID / Control Center).
    /// - `.background`: pauses SSE lifecycle, stops auth SSE, runs WAL checkpoint + disk quota, and schedules `BGAppRefreshTask`.
    public func handleScenePhase(_ phase: ScenePhase, using container: AppContainer) async {
        switch phase {
        case .active:
            isSceneActive = true
            await container.sseLifecycleController.setForeground(true)
            foregroundRefreshTrigger &+= 1
            if let server = activeServer {
                startWorkspaceBackgroundMonitors(for: server, using: container)
                await replayPendingOutboxAndVoiceUploads(using: container)
            }

        case .inactive:
            // Intentionally keep SSE streams alive and skip SQLite WAL/VACUUM maintenance during transient
            // system overlays such as FaceID biometric approval prompts, Notification Center, or Control Center.
            break

        case .background:
            isSceneActive = false
            await container.sseLifecycleController.setForeground(false)
            stopAuthEventStream()
            if let server = activeServer {
                await container.performBackgroundMaintenance(for: server.id)
                #if canImport(BackgroundTasks) && os(iOS)
                if !container.isHermeticUITest {
                    container.makeBackgroundSyncCoordinator(router: self).scheduleNextAppRefresh()
                }
                #endif
            }

        @unknown default:
            break
        }
    }

    /// Backward-compatible binary foreground/background entry point delegating to ``handleScenePhase(_:using:)``.
    public func handleScenePhase(isActive: Bool, using container: AppContainer) async {
        await handleScenePhase(isActive ? .active : .background, using: container)
    }

    // MARK: - Global Cmd+K Command Palette (Sub-Millisecond SQLite FTS5)

    public func openCommandPalette(using container: AppContainer) async {
        commandPaletteQuery = ""
        isCommandPalettePresented = true
        await updateCommandPaletteQuery("", using: container)
    }

    public func closeCommandPalette() {
        isCommandPalettePresented = false
    }

    public func updateCommandPaletteQuery(_ query: String, using container: AppContainer) async {
        commandPaletteQuery = query
        let availableActions = CommandPaletteEntry.defaultQuickActions.filter { entry in
            if case .startVoiceCapture = entry.action {
                return workspaceMeetingsAvailable
            }
            return true
        }

        guard let server = activeServer else {
            commandPaletteResults = availableActions
            return
        }

        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            var initial = availableActions
            let recentConvs = ((try? await container.offlineCacheStore.readConversations(for: server.id)) ?? []).prefix(4)
            for conv in recentConvs {
                initial.append(
                    CommandPaletteEntry(
                        id: "recent:conv:\(conv.id)",
                        title: conv.title.isEmpty ? "工作区对话" : conv.title,
                        subtitle: conv.lastMessagePreview ?? "最近工作区会话",
                        systemImage: "bubble.left.and.bubble.right",
                        categoryLabel: "对话",
                        action: .openConversation(conversationID: conv.id)
                    )
                )
            }
            let cachedSpaces = ((try? await container.offlineCacheStore.readSpaces(for: server.id)) ?? []).prefix(4)
            for space in cachedSpaces {
                initial.append(
                    CommandPaletteEntry(
                        id: "recent:space:\(space.slug)",
                        title: space.name,
                        subtitle: space.description ?? space.slug,
                        systemImage: "folder",
                        categoryLabel: "空间",
                        action: .openSpace(slug: space.slug)
                    )
                )
            }
            commandPaletteResults = initial
            return
        }

        let ftsHits = await container.searchOfflineWorkspace(
            serverID: server.id,
            query: trimmed,
            limit: 20
        )
        var results = ftsHits.map(CommandPaletteEntry.fromOfflineSearchHit)
        let matchingActions = availableActions.filter { $0.matches(query: trimmed) }
        results.append(contentsOf: matchingActions)
        commandPaletteResults = results
    }

    public func executeCommandPaletteAction(
        _ action: CommandPaletteActionKind,
        onCreateConversation: (@MainActor () async -> Void)? = nil
    ) {
        isCommandPalettePresented = false
        switch action {
        case let .openConversation(conversationID):
            activeWorkspaceModule = nil
            selectedTab = .hub
            activeChatConversationID = conversationID
        case let .openSpace(slug):
            activeChatConversationID = nil
            activeWorkspaceModule = nil
            deepLinkedSpaceFile = nil
            deepLinkedSpaceSlug = slug
            selectedTab = .spaces
        case let .openApproval(approvalID):
            activeChatConversationID = nil
            activeWorkspaceModule = nil
            deepLinkedApprovalID = approvalID
            if !shouldShowApprovalsTab {
                pendingApprovalsCount = max(1, pendingApprovalsCount)
            }
            selectedTab = .approvals
        case let .openWorkspaceModule(destination):
            activeChatConversationID = nil
            selectedTab = .hub
            activeWorkspaceModule = destination
        case .startVoiceCapture:
            pendingVoiceStartRequest = true
        case .createNewConversation:
            activeChatConversationID = nil
            activeWorkspaceModule = nil
            selectedTab = .hub
            if let onCreateConversation {
                Task { await onCreateConversation() }
            }
        case let .switchTab(tab):
            activeChatConversationID = nil
            activeWorkspaceModule = nil
            selectedTab = tab
        }
    }

    /// Refreshes `/api/v1/capabilities` (version skew & API major version gate) and
    /// `/api/v1/shell/bootstrap` (`mustChangePassword`, `allowedEntryOrigins`, `workspace-meetings`, `BrandConfig`),
    /// using SQLite `sync_cursors` ETags and `AppContainer.bootstrapCoalescer` to avoid redundant Hub double-fetches.
    public func refreshWorkspaceControlPlane(using container: AppContainer) async {
        await container.ensureTokenRotationHandlerReady()
        guard let server = activeServer else { return }
        let targetServerID = server.id
        let expectedGeneration = workspaceGeneration
        let endpoint = ServerEndpoint(serverID: server.id, baseURL: server.baseURL)
        let sqlStore = container.offlineCacheStore as? SQLiteOfflineCacheStore

        let capsETag: String?
        if activeVersionSkew != nil, let sqlStore {
            capsETag = (try? await sqlStore.readSyncCursor(resourceKey: "capabilities", for: targetServerID))?.etag
        } else {
            capsETag = nil
        }

        if let capsResp = try? await container.apiClient.fetchCapabilities(baseURL: server.baseURL, ifNoneMatch: capsETag),
           !Task.isCancelled,
           workspaceGeneration == expectedGeneration,
           activeServer?.id == targetServerID {
            if let etag = capsResp.etag, !etag.isEmpty, let sqlStore {
                try? await sqlStore.upsertSyncCursor(
                    resourceKey: "capabilities",
                    etag: etag,
                    lastSeq: nil,
                    for: targetServerID
                )
            }
            if let caps = capsResp.value {
                serverCapabilities = caps
                activeVersionSkew = VersionSkewEvaluator.evaluate(
                    clientVersion: container.clientVersion,
                    capabilities: caps
                )
            }
        }

        guard !Task.isCancelled,
              workspaceGeneration == expectedGeneration,
              activeServer?.id == targetServerID else {
            return
        }

        let bootETag: String?
        if hydratedControlPlaneServerID == targetServerID, let sqlStore {
            bootETag = (try? await sqlStore.readSyncCursor(resourceKey: "shell_bootstrap", for: targetServerID))?.etag
        } else {
            bootETag = nil
        }

        do {
            let bootResp = try await container.bootstrapCoalescer.fetchShellBootstrap(
                endpoint: endpoint,
                ifNoneMatch: bootETag,
                consumeSingleShot: false
            )
            guard !Task.isCancelled,
                  workspaceGeneration == expectedGeneration,
                  activeServer?.id == targetServerID,
                  let bootstrap = bootResp.value else {
                return
            }
            hydratedControlPlaneServerID = targetServerID
            brandConfig = bootstrap.brand
            container.themePreferenceStore.saveCachedBrandSync(bootstrap.brand, for: server.id)
            try? await container.offlineCacheStore.cacheBrand(bootstrap.brand, etag: bootResp.etag, for: server.id)
            guard !Task.isCancelled,
                  workspaceGeneration == expectedGeneration,
                  activeServer?.id == targetServerID else {
                return
            }
            updateOrgMode(bootstrap.me?.org?.mode ?? bootstrap.setup.mode)
            updatePendingApprovalsCount(bootstrap.pendingApprovalsCount)
            mustChangePasswordRequired = (bootstrap.me?.mustChangePassword == true)
            allowedEntryOrigins = bootstrap.uiManifest.allowedEntryOrigins
            workspaceMeetingsAvailable = bootstrap.uiManifest.isWorkspaceMeetingsAvailable(
                additionalCapabilities: bootstrap.capabilities
            )
            osLayout = bootstrap.osLayout
            osLayoutRevision = max(bootstrap.osLayoutRevision, bootstrap.osLayout?.revision ?? 0)
            let defaultSpaceID = bootstrap.spaces.first?.id
            await container.syncSharedExtensionSession(for: server, defaultSpaceID: defaultSpaceID)
            let resolvedBrandName = bootstrap.brand.brandNameZh ?? bootstrap.brand.brandName
            await syncApprovalsLiveActivity(
                workspaceName: resolvedBrandName.isEmpty ? server.name : resolvedBrandName,
                expectedGeneration: expectedGeneration,
                using: container
            )
            guard !Task.isCancelled,
                  workspaceGeneration == expectedGeneration,
                  activeServer?.id == targetServerID else {
                return
            }
            await container.indexWorkspaceInSpotlight(
                server: server,
                workspaceDisplayName: resolvedBrandName.isEmpty ? server.name : resolvedBrandName
            )
        } catch {
            guard !Task.isCancelled,
                  workspaceGeneration == expectedGeneration,
                  activeServer?.id == targetServerID else {
                return
            }
            let presented = HumanError.present(anyError: error)
            if presented.recoveryAction == .signInAgain {
                await handleSessionExpired(using: container)
            }
        }
    }

    /// Replays queued low-risk SQLite `OutboxMutation` drafts via ``UnifiedOutboxReplayer`` +
    /// ``DefaultOutboxMutationDispatcher`` and flushes pending per-server offline voice capture segments.
    /// Coalesces concurrent triggers into a single `@MainActor` `Task` with zero spin-loop yielding.
    public func replayPendingOutboxAndVoiceUploads(using container: AppContainer) async {
        guard activeServer != nil else { return }
        if let existingTask = outboxReplayTask {
            pendingReplayPassRequested = true
            await existingTask.value
            return
        }

        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            repeat {
                self.pendingReplayPassRequested = false
                await self.performSingleOutboxAndVoiceReplayPass(using: container)
            } while self.pendingReplayPassRequested && self.activeServer != nil && !Task.isCancelled
        }
        outboxReplayTask = task
        defer {
            outboxReplayTask = nil
            pendingReplayPassRequested = false
        }
        await task.value
    }

    private func performSingleOutboxAndVoiceReplayPass(using container: AppContainer) async {
        guard let server = activeServer else { return }
        let targetServerID = server.id
        let endpoint = ServerEndpoint(serverID: server.id, baseURL: server.baseURL)
        let dispatcher = DefaultOutboxMutationDispatcher(apiClient: container.apiClient)
        let config = BackgroundSyncConfig()

        let summary = await UnifiedOutboxReplayer.flushReadyMutations(
            for: server,
            offlineCacheStore: container.offlineCacheStore,
            dispatcher: dispatcher,
            maxBatchSize: config.maxOutboxBatchSize,
            maxAttempts: config.maxOutboxAttempts,
            logger: container.logger,
            shouldContinue: { [weak self] in
                await MainActor.run {
                    self?.activeServer?.id == targetServerID
                }
            },
            onDeferredMeetingChunk: { _, targetEndpoint in
                let engine = await MainActor.run {
                    container.voiceCaptureEngine(for: targetServerID)
                }
                let result = try await engine.flushPendingUploads(endpoint: targetEndpoint)
                return result.remainingCount == 0
            }
        )

        if summary.encounteredUnauthorized, activeServer?.id == targetServerID {
            await handleSessionExpired(using: container)
            return
        }

        if activeServer?.id == targetServerID {
            let voiceEngine = container.voiceCaptureEngine(for: targetServerID)
            _ = try? await voiceEngine.flushPendingUploads(endpoint: endpoint)
        }
    }

    /// Strictly sanitizes external URLs from `ui-manifest` / Tone IR callbacks against
    /// `serverBaseURL` and `UIManifest.allowedEntryOrigins` (`P0-1`).
    /// Never self-allowlists an arbitrary candidate origin; rejects protocol-relative `//`,
    /// userinfo `@`, backslashes, control characters, path traversal, and non-HTTPS schemes.
    public static func resolveExternalURL(
        serverBaseURL: String,
        candidate: String,
        allowedEntryOrigins: [String] = []
    ) -> URL? {
        let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 4096 else { return nil }
        guard !trimmed.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }) else {
            return nil
        }

        if trimmed.hasPrefix("/") {
            guard !trimmed.hasPrefix("//") else { return nil }
            guard case let .valid(normalizedPath) = SlotDegrader.validateUIEntryURL(trimmed, allowedEntryOrigins: []) else {
                return nil
            }
            guard let baseOrigin = FDBDeepLinkParser.normalizePairOrigin(serverBaseURL) else {
                return nil
            }
            let joined = baseOrigin + normalizedPath
            guard let comps = URLComponents(string: joined),
                  comps.user == nil,
                  comps.password == nil,
                  let host = comps.host,
                  !host.isEmpty else {
                return nil
            }
            return comps.url
        }

        guard let comps = URLComponents(string: trimmed),
              comps.scheme?.lowercased() == "https",
              comps.user == nil,
              comps.password == nil,
              let rawHost = comps.host,
              !rawHost.isEmpty else {
            return nil
        }
        if let port = comps.port, !(1...65_535).contains(port) {
            return nil
        }

        // Build strict trusted HTTPS origin set from serverBaseURL + explicit ui-manifest allowed_entry_origins.
        var trustedOrigins: [String] = []
        if let normalizedServerOrigin = FDBDeepLinkParser.normalizePairOrigin(serverBaseURL),
           normalizedServerOrigin.lowercased().hasPrefix("https://") {
            trustedOrigins.append(normalizedServerOrigin)
        }
        for rawAllowed in allowedEntryOrigins {
            if let normalizedAllowed = FDBDeepLinkParser.normalizePairOrigin(rawAllowed),
               normalizedAllowed.lowercased().hasPrefix("https://"),
               !trustedOrigins.contains(normalizedAllowed) {
                trustedOrigins.append(normalizedAllowed)
            }
        }
        guard !trustedOrigins.isEmpty else {
            return nil
        }

        guard case let .valid(normalized) = SlotDegrader.validateUIEntryURL(
            trimmed,
            allowedEntryOrigins: trustedOrigins
        ) else {
            return nil
        }
        return URL(string: normalized)
    }

    /// Validates an explicit user-tapped online conference link (e.g. Zoom / Meet / Teams)
    /// from Calendar's「加入线上会议」button without requiring it in `ui-manifest.allowedEntryOrigins`.
    /// Strictly requires `https://`, valid non-empty host, valid optional port, zero userinfo (`@`),
    /// zero backslashes, and zero ASCII control characters.
    public static func resolveExplicitConferenceURL(_ candidate: String) -> URL? {
        let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 4096 else { return nil }
        guard !trimmed.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }) else {
            return nil
        }
        guard !trimmed.contains("\\"), !trimmed.contains("@") else { return nil }
        guard let comps = URLComponents(string: trimmed),
              comps.scheme?.lowercased() == "https",
              comps.user == nil,
              comps.password == nil,
              let rawHost = comps.host,
              !rawHost.isEmpty else {
            return nil
        }
        if let port = comps.port, !(1...65_535).contains(port) {
            return nil
        }
        let canonicalHost = FDBDeepLinkParser.canonicalizeHost(rawHost)
        guard !canonicalHost.isEmpty else { return nil }
        return comps.url
    }

    public static func resetOnboardingState(_ viewModel: OnboardingViewModel) {
        viewModel.resetForNewServer()
        viewModel.authenticatedProfile = nil
    }

    private func syncApprovalsLiveActivity(
        workspaceName: String? = nil,
        expectedGeneration: UInt64? = nil,
        using container: AppContainer
    ) async {
        guard let server = activeServer else { return }
        let targetServerID = server.id
        let gen = expectedGeneration ?? workspaceGeneration
        let displayName = workspaceName ?? (brandConfig?.brandNameZh ?? brandConfig?.brandName) ?? server.name
        if pendingApprovalsCount > 0 {
            let cachedApprovals = (try? await container.offlineCacheStore.readApprovals(for: server.id)) ?? []
            guard !Task.isCancelled, workspaceGeneration == gen, activeServer?.id == targetServerID else {
                return
            }
            let highestRisk = cachedApprovals
                .filter { $0.status == .pending }
                .map { FDBApprovalRiskSummaryTier.from($0.riskLevel) }
                .max() ?? .medium
            await container.liveActivityController.syncApprovalCountdownActivity(
                serverID: server.id,
                workspaceName: displayName,
                state: FDBApprovalCountdownLiveState(
                    workspaceName: displayName,
                    pendingCount: pendingApprovalsCount,
                    highestRiskTier: highestRisk
                )
            )
        } else {
            guard !Task.isCancelled, workspaceGeneration == gen, activeServer?.id == targetServerID else {
                return
            }
            await container.liveActivityController.syncApprovalCountdownActivity(
                serverID: server.id,
                workspaceName: displayName,
                state: nil
            )
        }
    }

    // MARK: - Private Control-Plane Monitors & Helpers

    private func startWorkspaceBackgroundMonitors(for server: ServerProfile, using container: AppContainer) {
        if isSceneActive {
            startAuthEventStream(for: server, using: container)
        }
        startNetworkMonitorIfNeeded(using: container)
    }

    private func stopWorkspaceBackgroundMonitors() {
        workspaceBootstrapTask?.cancel()
        workspaceBootstrapTask = nil
        stopAuthEventStream()
        networkWakeupTask?.cancel()
        networkWakeupTask = nil
    }

    private func scheduleWorkspaceBootstrapAndReplay(for serverID: String, using container: AppContainer) {
        workspaceBootstrapTask?.cancel()
        workspaceBootstrapTask = Task { [weak self] in
            guard let self, !Task.isCancelled, self.activeServer?.id == serverID else { return }
            await self.refreshWorkspaceControlPlane(using: container)
            guard !Task.isCancelled, self.activeServer?.id == serverID else { return }
            await self.replayPendingOutboxAndVoiceUploads(using: container)
        }
    }

    private func startAuthEventStream(for server: ServerProfile, using container: AppContainer) {
        if authEventStreamServerID == server.id, authEventsTask != nil {
            return
        }
        stopAuthEventStream()
        authEventStreamServerID = server.id
        lastAuthEventID = nil
        let endpoint = ServerEndpoint(serverID: server.id, baseURL: server.baseURL)
        let targetServerID = server.id
        let expectedGeneration = workspaceGeneration

        authEventsTask = Task { [weak self] in
            defer {
                if let self,
                   self.authEventStreamServerID == targetServerID,
                   self.workspaceGeneration == expectedGeneration {
                    self.authEventsTask = nil
                    self.authEventStreamServerID = nil
                }
            }
            var backoffMs: UInt64 = 1_000
            while !Task.isCancelled {
                guard let self,
                      self.isSceneActive,
                      self.workspaceGeneration == expectedGeneration,
                      self.activeServer?.id == targetServerID else {
                    break
                }
                let resumeID = self.lastAuthEventID
                do {
                    let stream = container.sseClient.streamSystemEvents(
                        endpoint: endpoint,
                        sinceRev: resumeID.flatMap(Int64.init),
                        spaceID: nil
                    )
                    for try await frame in stream {
                        if Task.isCancelled { break }
                        if let eventID = frame.id, !eventID.isEmpty {
                            self.lastAuthEventID = eventID
                        }
                        backoffMs = 1_000
                        if Self.isSessionRevocationAuthEvent(frame) {
                            self.authEventsTask = nil
                            self.authEventStreamServerID = nil
                            await self.handleSessionExpired(using: container)
                            return
                        }
                        if let layoutEvent = Self.parseOSLayoutChangedEvent(frame) {
                            await self.handleOSLayoutChangedEvent(
                                layoutEvent,
                                for: targetServerID,
                                using: container
                            )
                        }
                    }
                } catch let appError as FDBAppError where appError == .httpStatus(404, rawBody: "events_stream_not_implemented") {
                    do {
                        let legacyStream = container.sseClient.streamAuthEvents(endpoint: endpoint, lastEventID: resumeID)
                        for try await frame in legacyStream {
                            if Task.isCancelled { break }
                            if let eventID = frame.id, !eventID.isEmpty {
                                self.lastAuthEventID = eventID
                            }
                            backoffMs = 1_000
                            if Self.isSessionRevocationAuthEvent(frame) {
                                self.authEventsTask = nil
                                self.authEventStreamServerID = nil
                                await self.handleSessionExpired(using: container)
                                return
                            }
                            if let layoutEvent = Self.parseOSLayoutChangedEvent(frame) {
                                await self.handleOSLayoutChangedEvent(
                                    layoutEvent,
                                    for: targetServerID,
                                    using: container
                                )
                            }
                        }
                    } catch {
                        if Task.isCancelled { break }
                        let presented = HumanError.present(anyError: error)
                        if presented.recoveryAction == .signInAgain, self.activeServer?.id == targetServerID {
                            self.authEventsTask = nil
                            self.authEventStreamServerID = nil
                            await self.handleSessionExpired(using: container)
                            return
                        }
                    }
                } catch {
                    if Task.isCancelled { break }
                    let presented = HumanError.present(anyError: error)
                    if presented.recoveryAction == .signInAgain, self.activeServer?.id == targetServerID {
                        self.authEventsTask = nil
                        self.authEventStreamServerID = nil
                        await self.handleSessionExpired(using: container)
                        return
                    }
                }
                if Task.isCancelled { break }
                try? await Task.sleep(for: .milliseconds(backoffMs))
                backoffMs = min(30_000, backoffMs * 2)
            }
        }
    }

    private func stopAuthEventStream() {
        authEventsTask?.cancel()
        authEventsTask = nil
        authEventStreamServerID = nil
    }

    /// Reuses ``AppContainer/networkPathObserver`` instead of spawning a redundant `NWPathMonitor`.
    private func startNetworkMonitorIfNeeded(using container: AppContainer) {
        guard networkWakeupTask == nil, let observer = container.networkPathObserver else { return }
        networkWakeupTask = Task { [weak self] in
            while !Task.isCancelled {
                let generation = observer.pathGeneration
                await observer.waitForPathChange(since: generation)
                guard !Task.isCancelled, let self else { break }
                if observer.isOnline, self.activeServer != nil {
                    await self.replayPendingOutboxAndVoiceUploads(using: container)
                }
            }
        }
    }

    private static func isSessionRevocationAuthEvent(_ frame: SSEFrame) -> Bool {
        let revocationTokens: Set<String> = [
            "session_revoked",
            "auth_revoked",
            "token_revoked",
            "session_expired",
            "user_disabled",
            "kill_switch",
            "force_logout",
        ]
        let rawEvent = frame.event.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if revocationTokens.contains(rawEvent) {
            return true
        }
        let trimmedData = frame.data.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedData.isEmpty,
           let jsonData = trimmedData.data(using: .utf8),
           let payload = try? JSONDecoder().decode([String: AnyJSONValue].self, from: jsonData) {
            for field in ["type", "event", "action", "reason"] {
                if let val = payload[field]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                   revocationTokens.contains(val) {
                    return true
                }
            }
        }
        return false
    }

    /// Parses an `os_layout_changed` SSE frame delivered over `/api/v1/auth/events`.
    public static func parseOSLayoutChangedEvent(_ frame: SSEFrame) -> OSLayoutChangedEvent? {
        let rawEvent = frame.event.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let trimmedData = frame.data.trimmingCharacters(in: .whitespacesAndNewlines)
        let dataBytes = trimmedData.data(using: .utf8)

        if rawEvent == "os_layout_changed" {
            if let dataBytes, !trimmedData.isEmpty,
               let decoded = try? JSONDecoder().decode(OSLayoutChangedEvent.self, from: dataBytes) {
                return decoded
            }
            return OSLayoutChangedEvent(revision: 0)
        }

        if let dataBytes, !trimmedData.isEmpty,
           let payload = try? JSONDecoder().decode([String: AnyJSONValue].self, from: dataBytes) {
            for field in ["type", "event"] {
                if payload[field]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "os_layout_changed" {
                    let rev = (try? JSONDecoder().decode(OSLayoutChangedEvent.self, from: dataBytes))
                        ?? OSLayoutChangedEvent(revision: 0)
                    return rev
                }
            }
        }
        return nil
    }

    private func handleOSLayoutChangedEvent(
        _ event: OSLayoutChangedEvent,
        for serverID: String,
        using container: AppContainer
    ) async {
        guard activeServer?.id == serverID else { return }
        if event.revision > 0 && event.revision <= osLayoutRevision {
            return
        }
        if event.revision > osLayoutRevision {
            osLayoutRevision = event.revision
        }
        hydratedControlPlaneServerID = nil
        await container.bootstrapCoalescer.invalidate(serverID: serverID)
        osLayoutRefreshTrigger &+= 1
        await refreshWorkspaceControlPlane(using: container)
    }

    private static func parseOntologySubpath(
        _ subpath: String?
    ) -> (namespace: String?, objectType: String?, objectID: String?) {
        guard let clean = nonBlank(subpath) else {
            return (nil, nil, nil)
        }
        let parts = clean.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard !parts.isEmpty else { return (nil, nil, nil) }
        if parts.count == 2 {
            let resource = parts[1].split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
            if resource.count == 2, !resource[0].isEmpty, !resource[1].isEmpty {
                return (String(resource[0]), parts[0], String(resource[1]))
            }
            return (parts[0], parts[1], nil)
        }
        if parts.count >= 3 {
            return (parts[0], parts[1], parts[2])
        }
        return (parts[0], nil, nil)
    }

    private static func nonBlank(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private func transitionAfterServerEnded(
        _ endedServer: ServerProfile,
        clearInMemorySPKIPins: Bool,
        using container: AppContainer
    ) async {
        stopAuthEventStream()
        if clearInMemorySPKIPins {
            await container.evictSPKIPins(for: endedServer.id)
        }

        let profiles = (try? await container.offlineCacheStore.listServerProfiles()) ?? []
        var nextServer: ServerProfile?
        for candidate in profiles where candidate.id != endedServer.id {
            await container.hydrateSPKIPins(for: candidate.id, baseURL: candidate.baseURL)
            let creds = try? await container.credentialVault.readCredentials(for: candidate.id)
            if creds?.hasAuthSecret == true {
                nextServer = candidate
                break
            }
        }

        orgMode = nil
        pendingApprovalsCount = 0
        allowedEntryOrigins = []
        activeVersionSkew = nil
        skewWarningDismissed = false
        mustChangePasswordRequired = false
        workspaceMeetingsAvailable = false
        osLayout = nil
        osLayoutRevision = 0
        hydratedControlPlaneServerID = nil
        isAddingServer = false
        activeChatConversationID = nil
        activeWorkspaceModule = nil
        deepLinkedApprovalID = nil
        deepLinkedSpaceSlug = nil
        deepLinkedSpaceFile = nil
        pendingChatAutoPrompt = nil
        selectedTab = .hub

        if let nextServer {
            try? await container.offlineCacheStore.setActiveServer(serverID: nextServer.id)
            brandConfig = (try? await container.offlineCacheStore.readBrand(for: nextServer.id))
                ?? container.themePreferenceStore.loadCachedBrandSync(for: nextServer.id)
            activeServer = nextServer
            startWorkspaceBackgroundMonitors(for: nextServer, using: container)
            scheduleWorkspaceBootstrapAndReplay(for: nextServer.id, using: container)
        } else {
            brandConfig = nil
            activeServer = nil
            stopWorkspaceBackgroundMonitors()
        }
    }
}
