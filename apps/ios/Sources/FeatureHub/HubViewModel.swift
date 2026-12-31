import FDBCore
import Foundation
import ToneIR
import ToneUI

public struct HubNativeWidgetItem: Sendable, Equatable, Hashable, Identifiable {
    public var id: String { slot.id }
    public let slot: UIManifestSlot
    public let document: ToneIRDocument

    public init(slot: UIManifestSlot, document: ToneIRDocument) {
        self.slot = slot
        self.document = document
    }
}

public struct HubDynamicWidgetItem: Sendable, Equatable, Hashable, Identifiable {
    public var id: String { slot.id }
    public let slot: UIManifestSlot
    public let endpointPath: String
    public let fallback: MobileFallbackPolicy
    public let safeEntryURL: String?

    public init(
        slot: UIManifestSlot,
        endpointPath: String,
        fallback: MobileFallbackPolicy = MobileFallbackPolicy(mode: .summaryCard),
        safeEntryURL: String? = nil
    ) {
        self.slot = slot
        self.endpointPath = endpointPath
        self.fallback = fallback
        self.safeEntryURL = safeEntryURL
    }
}

public struct HubFallbackCardItem: Sendable, Equatable, Hashable, Identifiable {
    public var id: String { slot.id }
    public let slot: UIManifestSlot
    public let fallback: MobileFallbackPolicy
    public let safeEntryURL: String?

    public init(slot: UIManifestSlot, fallback: MobileFallbackPolicy, safeEntryURL: String?) {
        self.slot = slot
        self.fallback = fallback
        self.safeEntryURL = safeEntryURL
    }
}

/// Semantic native SF Symbol + Tone category color pair for `nav.workspace` plugins.
public struct HubPluginVisualSpec: Sendable, Equatable, Hashable {
    public let systemImage: String
    public let categoryTone: ToneSemanticTone

    public init(systemImage: String, categoryTone: ToneSemanticTone) {
        self.systemImage = systemImage
        self.categoryTone = categoryTone
    }
}

/// Dynamic external plugin entry discovered from `ui-manifest` `nav.workspace` slots.
public struct HubExtensionAppItem: Sendable, Equatable, Identifiable {
    public var id: String { slot.id }
    public let slot: UIManifestSlot
    public let extensionSlug: String
    public let title: String
    public let subtitle: String?
    public let systemImage: String
    public let categoryTone: ToneSemanticTone
    public let decision: UIManifestSlotDecision
    public let relatedDynamicSlots: [HubDynamicWidgetItem]
    public let relatedNativeWidgets: [HubNativeWidgetItem]

    public init(
        slot: UIManifestSlot,
        extensionSlug: String,
        title: String,
        subtitle: String? = nil,
        systemImage: String = "puzzlepiece.extension",
        categoryTone: ToneSemanticTone = .neutral,
        decision: UIManifestSlotDecision,
        relatedDynamicSlots: [HubDynamicWidgetItem] = [],
        relatedNativeWidgets: [HubNativeWidgetItem] = []
    ) {
        self.slot = slot
        self.extensionSlug = extensionSlug
        self.title = title
        self.subtitle = subtitle
        self.systemImage = systemImage
        self.categoryTone = categoryTone
        self.decision = decision
        self.relatedDynamicSlots = relatedDynamicSlots
        self.relatedNativeWidgets = relatedNativeWidgets
    }

    public var modeBadgeTitle: String {
        switch decision {
        case .renderNativeL1:
            return "原生视图"
        case .renderDynamicToneIR:
            return "实时视图"
        case .renderSummaryCard:
            return "摘要"
        case .hideSlot, .rejected:
            return ""
        }
    }
}

@Observable
@MainActor
public final class HubViewModel {
    private static let hubSlots: Set<String> = [
        "nav.workspace",
        "hub.contextProvider",
        "view.route",
    ]

    public var workspaceName: String
    public var userDisplayName: String = ""
    public var orgMode: String?
    public var pendingApprovalsCount: Int = 0
    public var conversations: [ConversationSummary] = []
    public var spaces: [SpaceSummary] = []
    public var extensionApps: [HubExtensionAppItem] = []
    public var nativeWidgets: [HubNativeWidgetItem] = []
    public var dynamicWidgets: [HubDynamicWidgetItem] = []
    public var fallbackCards: [HubFallbackCardItem] = []
    public var selectedExtensionApp: HubExtensionAppItem?

    public var isLoading: Bool = false
    public var isCreatingConversation: Bool = false
    public var isChatAvailable: Bool = false
    public var isOffline: Bool = false
    public var error: HumanError?

    public var lastOpenedConversationID: String?
    public private(set) var lastSuccessfulLoadEpochMs: Int64?
    public let ontologyRuntime: ToneIROntologyRuntime
    public let toneIRActionSession: ToneIRActionSession

    public var isPersonalMode: Bool {
        orgMode?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "opc"
    }

    /// Suppresses approvals UI noise in personal (`opc`) mode when there are zero pending approvals.
    public var shouldShowApprovalsCard: Bool {
        !(isPersonalMode && pendingApprovalsCount <= 0)
    }

    private let endpoint: ServerEndpoint
    private let apiClient: any FDBAPIClientProtocol
    private let offlineCacheStore: any OfflineCacheStoreProtocol
    private let fallbackWorkspaceName: String
    private let foregroundRefreshIntervalMs: Int64
    private let clockEpochMs: @Sendable () -> Int64
    private let onOpenConversation: (@MainActor (String) -> Void)?
    private let onOpenApprovals: (@MainActor () -> Void)?
    private let onOpenSpace: (@MainActor (String) -> Void)?
    private let onOpenDeepLink: (@MainActor (String) -> Void)?
    private let onOpenExternalURL: (@MainActor (String) -> Void)?
    private let onBrandUpdated: (@MainActor (BrandConfig) -> Void)?
    private let onPendingApprovalsCountChanged: (@MainActor (Int) -> Void)?
    private let onOrgModeChanged: (@MainActor (String?) -> Void)?
    private let onSessionExpired: (@MainActor () -> Void)?

    @ObservationIgnored
    private var lastBootstrapETag: String?
    @ObservationIgnored
    private var dynamicControllers: [String: DynamicToneIRSlotController] = [:]

    public init(
        endpoint: ServerEndpoint,
        apiClient: any FDBAPIClientProtocol,
        offlineCacheStore: any OfflineCacheStoreProtocol,
        fallbackWorkspaceName: String = "",
        foregroundRefreshIntervalMs: Int64 = 15_000,
        clockEpochMs: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000.0) },
        onOpenConversation: (@MainActor (String) -> Void)? = nil,
        onOpenApprovals: (@MainActor () -> Void)? = nil,
        onOpenSpace: (@MainActor (String) -> Void)? = nil,
        onOpenDeepLink: (@MainActor (String) -> Void)? = nil,
        onOpenExternalURL: (@MainActor (String) -> Void)? = nil,
        onBrandUpdated: (@MainActor (BrandConfig) -> Void)? = nil,
        onPendingApprovalsCountChanged: (@MainActor (Int) -> Void)? = nil,
        onSessionExpired: (@MainActor () -> Void)? = nil,
        onOrgModeChanged: (@MainActor (String?) -> Void)? = nil,
        ontologyRuntime: ToneIROntologyRuntime? = nil
    ) {
        self.endpoint = endpoint
        self.apiClient = apiClient
        self.offlineCacheStore = offlineCacheStore
        self.fallbackWorkspaceName = fallbackWorkspaceName
        self.foregroundRefreshIntervalMs = foregroundRefreshIntervalMs
        self.clockEpochMs = clockEpochMs
        self.workspaceName = fallbackWorkspaceName
        self.onOpenConversation = onOpenConversation
        self.onOpenApprovals = onOpenApprovals
        self.onOpenSpace = onOpenSpace
        self.onOpenDeepLink = onOpenDeepLink
        self.onOpenExternalURL = onOpenExternalURL
        self.onBrandUpdated = onBrandUpdated
        self.onPendingApprovalsCountChanged = onPendingApprovalsCountChanged
        self.onSessionExpired = onSessionExpired
        self.onOrgModeChanged = onOrgModeChanged
        let resolvedRuntime = ontologyRuntime ?? ToneIROntologyRuntime(
            endpoint: endpoint,
            apiClient: apiClient
        )
        self.ontologyRuntime = resolvedRuntime
        self.toneIRActionSession = ToneIRActionSession(
            endpoint: endpoint,
            apiClient: apiClient,
            ontologyRuntime: resolvedRuntime
        )
    }

    public func load() async {
        isLoading = true
        error = nil

        let currentETag = lastBootstrapETag
        let currentEndpoint = endpoint
        let client = apiClient

        let bootstrapResult: Result<CachedResponse<ShellBootstrap>, any Error>
        do {
            bootstrapResult = .success(
                try await client.fetchShellBootstrap(endpoint: currentEndpoint, ifNoneMatch: currentETag)
            )
        } catch {
            bootstrapResult = .failure(error)
        }

        switch bootstrapResult {
        case let .success(cached):
            if let etag = cached.etag {
                lastBootstrapETag = etag
            }

            if let bootstrap = cached.value {
                try? await offlineCacheStore.cacheSpaces(bootstrap.spaces, for: endpoint.serverID)
                try? await offlineCacheStore.cacheBrand(bootstrap.brand, etag: cached.etag, for: endpoint.serverID)
                let resolved = Self.resolveHubManifest(bootstrap.uiManifest, osLayout: bootstrap.osLayout)
                let resolvedName = Self.firstNonEmpty([
                    bootstrap.me?.org?.name,
                    bootstrap.brand.brandNameZh,
                    bootstrap.brand.brandName,
                    fallbackWorkspaceName,
                ]) ?? "工作区"

                let chatSupported = bootstrap.isPluginEnabled("core.chat")
                    || bootstrap.uiManifest.isWorkspaceHubChatAvailable(
                        additionalCapabilities: bootstrap.capabilities
                    )
                let (resolvedChatAvailable, resolvedConversations) = await loadConversationsIfAvailable(
                    chatSupported: chatSupported
                )

                workspaceName = resolvedName
                userDisplayName = bootstrap.me?.user.displayName ?? ""
                orgMode = bootstrap.effectiveOrgMode
                pendingApprovalsCount = bootstrap.pendingApprovalsCount
                isChatAvailable = resolvedChatAvailable
                conversations = resolvedConversations
                spaces = bootstrap.spaces
                extensionApps = resolved.extensionApps
                nativeWidgets = resolved.nativeWidgets
                dynamicWidgets = resolved.dynamicWidgets
                fallbackCards = resolved.fallbackCards
                syncDynamicControllers(resolved: resolved)
                if let selected = selectedExtensionApp,
                   !resolved.extensionApps.contains(where: { $0.id == selected.id }) {
                    selectedExtensionApp = nil
                }
                lastSuccessfulLoadEpochMs = clockEpochMs()
                isLoading = false
                isOffline = false
                error = nil

                onBrandUpdated?(bootstrap.brand)
                onOrgModeChanged?(bootstrap.effectiveOrgMode)
                onPendingApprovalsCountChanged?(bootstrap.pendingApprovalsCount)
            } else {
                // 304 Not Modified: keep current workspace data and refresh conversations only if chat plugin is active.
                let (resolvedChatAvailable, resolvedConversations) = await loadConversationsIfAvailable(
                    chatSupported: isChatAvailable
                )
                isChatAvailable = resolvedChatAvailable
                conversations = resolvedConversations
                lastSuccessfulLoadEpochMs = clockEpochMs()
                isLoading = false
                isOffline = false
                error = nil
            }

        case let .failure(err):
            let presented = HumanError.present(anyError: err)
            if presented.recoveryAction == .signInAgain {
                isLoading = false
                error = presented
                onSessionExpired?()
                return
            }
            await loadOfflineFallback(networkError: presented)
        }
    }

    /// Throttled foreground / tab-return sync using ETag conditional `fetchShellBootstrap` so
    /// pending approval badges and unread conversation counts stay fresh without redundant double-loads.
    public func refreshOnForegroundIfNeeded() async {
        guard !isLoading, let lastLoad = lastSuccessfulLoadEpochMs else { return }
        if clockEpochMs() - lastLoad >= foregroundRefreshIntervalMs {
            await load()
        }
    }

    /// Forces a fresh `ui-manifest` fetch bypassing ETag caching (e.g. after installing/uninstalling plugins).
    public func refreshManifest() async {
        lastBootstrapETag = nil
        await load()
    }

    public func createNewConversation(title: String? = nil) async {
        guard !isCreatingConversation else { return }
        guard isChatAvailable else {
            error = HumanError.present(.pluginUnavailable(slug: FDBExtensionSlugs.workspaceHubChat))
            return
        }
        isCreatingConversation = true
        error = nil

        do {
            let trimmedTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedTitle = (trimmedTitle?.isEmpty == false) ? trimmedTitle : "新对话"
            let created = try await apiClient.createConversation(
                endpoint: endpoint,
                request: CreateConversationRequest(title: resolvedTitle)
            )
            let updatedList = [created] + conversations.filter { $0.id != created.id }
            try? await offlineCacheStore.cacheConversations(updatedList, for: endpoint.serverID)
            conversations = updatedList
            isCreatingConversation = false
            error = nil
            lastOpenedConversationID = created.id
            onOpenConversation?(created.id)
        } catch {
            isCreatingConversation = false
            if case .pluginUnavailable = error as? FDBAppError {
                isChatAvailable = false
                conversations = []
            }
            let presented = HumanError.present(anyError: error)
            self.error = presented
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
        }
    }

    public func dynamicController(
        slot: UIManifestSlot,
        endpointPath: String,
        fallback: MobileFallbackPolicy?,
        safeEntryURL: String?
    ) -> DynamicToneIRSlotController {
        let key = "\(slot.id)::\(endpointPath)"
        if let existing = dynamicControllers[key] {
            return existing
        }
        return makeDynamicController(
            slot: slot,
            endpointPath: endpointPath,
            fallback: fallback,
            safeEntryURL: safeEntryURL
        )
    }

    private func makeDynamicController(
        slot: UIManifestSlot,
        endpointPath: String,
        fallback: MobileFallbackPolicy?,
        safeEntryURL: String?
    ) -> DynamicToneIRSlotController {
        DynamicToneIRSlotController(
            slot: slot,
            endpointPath: endpointPath,
            fallback: fallback,
            safeEntryURL: safeEntryURL,
            endpoint: endpoint,
            apiClient: apiClient,
            defaultSpaceSlug: { [weak self] in
                self?.spaces.first?.slug
            },
            onOpenDeepLink: { [weak self] uri in
                self?.openDeepLink(uri)
            },
            onOpenExternalURL: { [weak self] url in
                self?.openExternalURL(url)
            },
            onPendingApprovalCreated: { [weak self] _ in
                guard let self else { return }
                self.pendingApprovalsCount = max(1, self.pendingApprovalsCount + 1)
                self.onPendingApprovalsCountChanged?(self.pendingApprovalsCount)
            },
            onSessionExpired: { [weak self] in
                self?.onSessionExpired?()
            }
        )
    }

    public func makeToneIRCallbacks(expectedExtensionID: String? = nil) -> ToneIRCallbacks {
        toneIRActionSession.makeCallbacks(
            defaultSpaceSlug: { [weak self] in
                self?.spaces.first?.slug
            },
            expectedExtensionID: expectedExtensionID,
            onOpenDeepLink: { [weak self] uri in
                self?.openDeepLink(uri)
            },
            onOpenExternalURL: { [weak self] url in
                self?.openExternalURL(url)
            },
            onActionSucceeded: { [weak self] in
                await self?.load()
            },
            onPendingApprovalCreated: { [weak self] _ in
                guard let self else { return }
                self.pendingApprovalsCount = max(1, self.pendingApprovalsCount + 1)
                self.onPendingApprovalsCountChanged?(self.pendingApprovalsCount)
            },
            onSessionExpired: { [weak self] in
                self?.onSessionExpired?()
            }
        )
    }

    public func selectExtensionApp(_ app: HubExtensionAppItem) {
        selectedExtensionApp = app
    }

    public func dismissExtensionApp() {
        selectedExtensionApp = nil
    }

    public func openConversation(_ conversationID: String) {
        lastOpenedConversationID = conversationID
        onOpenConversation?(conversationID)
    }

    public func openApprovals() {
        onOpenApprovals?()
    }

    public func openApprovalDetail(_ approvalID: String?) {
        if let approvalID, !approvalID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            onOpenDeepLink?("fdb://approvals/\(approvalID)")
        } else {
            onOpenApprovals?()
        }
    }

    public func openSpace(_ slug: String) {
        onOpenSpace?(slug)
    }

    public func openDeepLink(_ uri: String) {
        onOpenDeepLink?(uri)
    }

    public func openExternalURL(_ url: String) {
        onOpenExternalURL?(url)
    }

    public func clearError() {
        error = nil
    }

    // MARK: - Private Helpers

    private struct ResolvedHubManifest {
        let extensionApps: [HubExtensionAppItem]
        let nativeWidgets: [HubNativeWidgetItem]
        let dynamicWidgets: [HubDynamicWidgetItem]
        let fallbackCards: [HubFallbackCardItem]
    }

    private func syncDynamicControllers(resolved: ResolvedHubManifest) {
        var nextControllers: [String: DynamicToneIRSlotController] = [:]

        func retainOrCreate(
            slot: UIManifestSlot,
            endpointPath: String,
            fallback: MobileFallbackPolicy?,
            safeEntryURL: String?
        ) {
            let key = "\(slot.id)::\(endpointPath)"
            if let existing = dynamicControllers[key] {
                nextControllers[key] = existing
            } else {
                nextControllers[key] = makeDynamicController(
                    slot: slot,
                    endpointPath: endpointPath,
                    fallback: fallback,
                    safeEntryURL: safeEntryURL
                )
            }
        }

        for item in resolved.dynamicWidgets {
            retainOrCreate(
                slot: item.slot,
                endpointPath: item.endpointPath,
                fallback: item.fallback,
                safeEntryURL: item.safeEntryURL
            )
        }
        for app in resolved.extensionApps {
            if case let .renderDynamicToneIR(slot, endpointPath, fallback, safeEntryURL) = app.decision {
                retainOrCreate(
                    slot: slot,
                    endpointPath: endpointPath,
                    fallback: fallback,
                    safeEntryURL: safeEntryURL
                )
            }
            for related in app.relatedDynamicSlots {
                retainOrCreate(
                    slot: related.slot,
                    endpointPath: related.endpointPath,
                    fallback: related.fallback,
                    safeEntryURL: related.safeEntryURL
                )
            }
        }
        dynamicControllers = nextControllers
    }

    private func loadConversationsIfAvailable(
        chatSupported: Bool
    ) async -> (Bool, [ConversationSummary]) {
        guard chatSupported else {
            return (false, [])
        }
        do {
            let live = try await apiClient.listConversations(
                endpoint: endpoint,
                spaceSlug: nil,
                limit: 30,
                offset: nil
            )
            try? await offlineCacheStore.cacheConversations(live, for: endpoint.serverID)
            return (true, live)
        } catch let appError as FDBAppError {
            if case .pluginUnavailable = appError {
                return (false, [])
            }
            let cached = (try? await offlineCacheStore.readConversations(for: endpoint.serverID)) ?? []
            return (true, cached)
        } catch {
            let cached = (try? await offlineCacheStore.readConversations(for: endpoint.serverID)) ?? []
            return (true, cached)
        }
    }

    private func loadOfflineFallback(networkError: HumanError) async {
        let cachedConversations = (try? await offlineCacheStore.readConversations(for: endpoint.serverID)) ?? []
        let cachedSpaces = (try? await offlineCacheStore.readSpaces(for: endpoint.serverID)) ?? []
        let cachedApprovals = (try? await offlineCacheStore.readApprovals(for: endpoint.serverID)) ?? []
        let cachedBrand = try? await offlineCacheStore.readBrand(for: endpoint.serverID)

        let pendingCount = cachedApprovals.filter { $0.status == .pending }.count
        let hasCachedData = !cachedConversations.isEmpty || !cachedSpaces.isEmpty || cachedBrand != nil

        let resolvedName = Self.firstNonEmpty([
            cachedBrand?.brandNameZh,
            cachedBrand?.brandName,
            workspaceName,
            fallbackWorkspaceName,
        ]) ?? "指挥中心"

        workspaceName = resolvedName
        pendingApprovalsCount = pendingCount
        isChatAvailable = isChatAvailable || !cachedConversations.isEmpty
        conversations = cachedConversations
        spaces = cachedSpaces
        isLoading = false
        isOffline = true
        error = hasCachedData ? nil : networkError

        onPendingApprovalsCountChanged?(pendingCount)
    }

    /// Canonical semantic SF Symbol + Tone category color mapping covering all 21 official
    /// `nav.workspace` plugins (4 `workspace-*` + 17 `ext-*`) aligned with Web `CANONICAL_APP_CATALOG`.
    public nonisolated static let canonicalPluginVisuals: [String: HubPluginVisualSpec] = [
        // 4 core workspace-* plugins
        "workspace-hub-chat": HubPluginVisualSpec(systemImage: "bubble.left.and.bubble.right", categoryTone: .ai),
        "workspace-calendar": HubPluginVisualSpec(systemImage: "calendar", categoryTone: .danger),
        "workspace-meetings": HubPluginVisualSpec(systemImage: "person.2.wave.2", categoryTone: .info),
        "workspace-projects": HubPluginVisualSpec(systemImage: "folder.badge.gearshape", categoryTone: .success),
        // 17 official ext-* nav.workspace plugins
        "ext-ai-exam-bench": HubPluginVisualSpec(systemImage: "graduationcap", categoryTone: .ai),
        "ext-ai-ledger": HubPluginVisualSpec(systemImage: "chart.bar.doc.horizontal", categoryTone: .ai),
        "ext-ambient-capture": HubPluginVisualSpec(systemImage: "waveform.and.mic", categoryTone: .ai),
        "ext-approval-flow": HubPluginVisualSpec(systemImage: "checkmark.seal", categoryTone: .warning),
        "ext-atomic-handover": HubPluginVisualSpec(systemImage: "arrow.left.arrow.right.square", categoryTone: .warning),
        "ext-ceo-cockpit": HubPluginVisualSpec(systemImage: "gauge.with.dots.needle.67percent", categoryTone: .warning),
        "ext-doc": HubPluginVisualSpec(systemImage: "doc.richtext", categoryTone: .info),
        "ext-erp-sync": HubPluginVisualSpec(systemImage: "cylinder.split.1x2", categoryTone: .neutral),
        "ext-external-portal": HubPluginVisualSpec(systemImage: "globe", categoryTone: .info),
        "ext-mail-archive": HubPluginVisualSpec(systemImage: "envelope.badge.shield.half.filled", categoryTone: .info),
        "ext-matrix-extractor": HubPluginVisualSpec(systemImage: "tablecells.badge.ellipsis", categoryTone: .success),
        "ext-pm": HubPluginVisualSpec(systemImage: "checklist", categoryTone: .success),
        "ext-scenario-sandbox": HubPluginVisualSpec(systemImage: "slider.horizontal.below.square.and.square.filled", categoryTone: .ai),
        "ext-sheet": HubPluginVisualSpec(systemImage: "tablecells", categoryTone: .success),
        "ext-slides": HubPluginVisualSpec(systemImage: "rectangle.on.rectangle.angled", categoryTone: .warning),
        "ext-tencent-meeting": HubPluginVisualSpec(systemImage: "video", categoryTone: .info),
        "ext-whiteboard": HubPluginVisualSpec(systemImage: "scribble.variable", categoryTone: .ai),
    ]

    public nonisolated static func resolvePluginVisual(icon: String?, slug: String) -> HubPluginVisualSpec {
        let lowerSlug = UIManifestSlot.normalizeExtensionSlug(slug)
        if let canonical = canonicalPluginVisuals[lowerSlug] {
            return canonical
        }
        let lowerIcon = icon?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        if lowerSlug.contains("calendar") || lowerIcon.contains("calendar") {
            return HubPluginVisualSpec(systemImage: "calendar", categoryTone: .danger)
        }
        if lowerSlug.contains("meeting") || lowerIcon.contains("video") || lowerIcon.contains("mic") {
            return HubPluginVisualSpec(systemImage: "person.2.wave.2", categoryTone: .info)
        }
        if lowerSlug.contains("project") || lowerSlug.contains("pm") || lowerIcon.contains("kanban") || lowerIcon.contains("check") {
            return HubPluginVisualSpec(systemImage: "checklist", categoryTone: .success)
        }
        if lowerSlug.contains("chat") || lowerIcon.contains("message") || lowerIcon.contains("chat") {
            return HubPluginVisualSpec(systemImage: "bubble.left.and.bubble.right", categoryTone: .ai)
        }
        if lowerSlug.contains("approval") || lowerIcon.contains("seal") {
            return HubPluginVisualSpec(systemImage: "checkmark.seal", categoryTone: .warning)
        }
        if lowerSlug.contains("mail") || lowerIcon.contains("mail") || lowerIcon.contains("envelope") {
            return HubPluginVisualSpec(systemImage: "envelope", categoryTone: .info)
        }
        if lowerSlug.contains("slide") || lowerIcon.contains("presentation") {
            return HubPluginVisualSpec(systemImage: "rectangle.on.rectangle.angled", categoryTone: .warning)
        }
        if lowerSlug.contains("whiteboard") || lowerIcon.contains("board") {
            return HubPluginVisualSpec(systemImage: "scribble.variable", categoryTone: .ai)
        }
        if lowerSlug.contains("doc") || lowerSlug.contains("office") || lowerIcon.contains("file") {
            return HubPluginVisualSpec(systemImage: "doc.richtext", categoryTone: .info)
        }
        if lowerSlug.contains("table") || lowerSlug.contains("sheet") || lowerIcon.contains("table") {
            return HubPluginVisualSpec(systemImage: "tablecells", categoryTone: .success)
        }
        if lowerSlug.contains("ai") || lowerIcon.contains("sparkle") {
            return HubPluginVisualSpec(systemImage: "sparkles", categoryTone: .ai)
        }
        return HubPluginVisualSpec(systemImage: "puzzlepiece.extension", categoryTone: .neutral)
    }

    private static func resolveHubManifest(
        _ manifest: UIManifest,
        osLayout: OSLayoutEnvelope? = nil
    ) -> ResolvedHubManifest {
        var widgets: [HubNativeWidgetItem] = []
        var dynamics: [HubDynamicWidgetItem] = []
        var fallbacks: [HubFallbackCardItem] = []
        var navWorkspaceEntries: [(UIManifestSlot, UIManifestSlotDecision)] = []
        var relatedDynamicByExtension: [String: [HubDynamicWidgetItem]] = [:]
        var relatedNativeByExtension: [String: [HubNativeWidgetItem]] = [:]

        let sortedSlots = manifest.slots
            .filter { hubSlots.contains($0.slot) }
            .sorted {
                if $0.order != $1.order { return $0.order < $1.order }
                return $0.id < $1.id
            }

        for slot in sortedSlots {
            let decision = SlotDegrader.resolve(
                slot: slot,
                allowedEntryOrigins: manifest.allowedEntryOrigins
            )

            switch decision {
            case let .renderNativeL1(resolvedSlot, document):
                let widget = HubNativeWidgetItem(slot: resolvedSlot, document: document)
                widgets.append(widget)
                if resolvedSlot.slot == "nav.workspace" {
                    navWorkspaceEntries.append((resolvedSlot, decision))
                } else {
                    let slug = resolvedSlot.normalizedExtensionSlug
                    if !slug.isEmpty {
                        relatedNativeByExtension[slug, default: []].append(widget)
                    }
                }

            case let .renderDynamicToneIR(resolvedSlot, endpointPath, fallback, safeEntryURL):
                let dynamicItem = HubDynamicWidgetItem(
                    slot: resolvedSlot,
                    endpointPath: endpointPath,
                    fallback: fallback ?? MobileFallbackPolicy(mode: .summaryCard),
                    safeEntryURL: safeEntryURL
                )
                if resolvedSlot.slot == "nav.workspace" {
                    navWorkspaceEntries.append((resolvedSlot, decision))
                } else {
                    dynamics.append(dynamicItem)
                    let slug = resolvedSlot.normalizedExtensionSlug
                    if !slug.isEmpty {
                        relatedDynamicByExtension[slug, default: []].append(dynamicItem)
                    }
                }

            case let .renderSummaryCard(resolvedSlot, fallback, safeEntryURL):
                if resolvedSlot.slot == "nav.workspace" {
                    navWorkspaceEntries.append((resolvedSlot, decision))
                } else {
                    fallbacks.append(
                        HubFallbackCardItem(
                            slot: resolvedSlot,
                            fallback: fallback,
                            safeEntryURL: safeEntryURL
                        )
                    )
                }

            case .hideSlot, .rejected:
                break
            }
        }

        var seenAppIDs: Set<String> = []
        var apps: [HubExtensionAppItem] = []
        for (slot, decision) in navWorkspaceEntries {
            guard seenAppIDs.insert(slot.id).inserted else { continue }
            let slug = slot.normalizedExtensionSlug
            let fallback = slot.meta?.mobileFallback
            let title = firstNonEmpty([
                slot.titleZh,
                fallback?.titleZh,
                slot.title,
                fallback?.titleEn,
                slug,
            ]) ?? "扩展应用"
            let subtitle = firstNonEmpty([
                fallback?.hintZh,
                fallback?.hintEn,
            ])
            let visual = resolvePluginVisual(icon: slot.icon, slug: slug)
            apps.append(
                HubExtensionAppItem(
                    slot: slot,
                    extensionSlug: slug,
                    title: title,
                    subtitle: subtitle,
                    systemImage: visual.systemImage,
                    categoryTone: visual.categoryTone,
                    decision: decision,
                    relatedDynamicSlots: relatedDynamicByExtension[slug] ?? [],
                    relatedNativeWidgets: relatedNativeByExtension[slug] ?? []
                )
            )
        }

        if let pinnedOrder = osLayout?.orderedPinnedAppIDs, !pinnedOrder.isEmpty {
            let rankBySlug = Dictionary(
                pinnedOrder.enumerated().map { ($0.element, $0.offset) },
                uniquingKeysWith: { first, _ in first }
            )
            apps = apps.enumerated().sorted { lhs, rhs in
                let lhsRank = rankBySlug[lhs.element.extensionSlug] ?? Int.max
                let rhsRank = rankBySlug[rhs.element.extensionSlug] ?? Int.max
                if lhsRank != rhsRank {
                    return lhsRank < rhsRank
                }
                return lhs.offset < rhs.offset
            }.map(\.element)
        }

        return ResolvedHubManifest(
            extensionApps: apps,
            nativeWidgets: widgets,
            dynamicWidgets: dynamics,
            fallbackCards: fallbacks
        )
    }

    private static func resolveSystemImage(icon: String?, slug: String) -> String {
        resolvePluginVisual(icon: icon, slug: slug).systemImage
    }

    private static func firstNonEmpty(_ candidates: [String?]) -> String? {
        for candidate in candidates {
            if let trimmed = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
                return trimmed
            }
        }
        return nil
    }
}
