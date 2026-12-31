import FDBCore
import FDBPersistence
import FeatureApprovals
import FeatureHub
import FeatureSettings
import FeatureSpaces
import SwiftUI
import ToneIR
import ToneUI

/// Per-server tab ViewModel holder created once per `server.id` so SwiftUI `View.body`
/// re-evaluations never allocate or reset any of the 4 feature ViewModels.
@MainActor
private final class WorkspaceSpaceSlugResolver {
    var resolve: @MainActor () -> String? = { nil }
}

@MainActor
final class WorkspaceTabCoordinator {
    let serverID: String
    let ontologyRuntime: ToneIROntologyRuntime
    let hubViewModel: HubViewModel
    let approvalsViewModel: ApprovalsViewModel
    let spacesViewModel: SpacesViewModel
    let settingsViewModel: SettingsViewModel
    let voiceController: VoiceCaptureShellController

    init(
        server: ServerProfile,
        router: FDBAppShellRouter,
        container: AppContainer,
        onRequestAddServer: @escaping @MainActor () -> Void,
        onOpenDeepLinkURI: @escaping @MainActor (String) -> Void,
        onOpenExternalCandidate: @escaping @MainActor (String) -> Void
    ) {
        self.serverID = server.id
        let endpoint = ServerEndpoint(serverID: server.id, baseURL: server.baseURL)
        let sessionExpiredHandler: @MainActor () -> Void = {
            Task { await router.handleSessionExpired(using: container) }
        }

        let spaceSlugResolver = WorkspaceSpaceSlugResolver()
        let sharedOntologyRuntime = ToneIROntologyRuntime(
            endpoint: endpoint,
            apiClient: container.apiClient,
            defaultSpaceSlugProvider: { spaceSlugResolver.resolve() }
        )
        self.ontologyRuntime = sharedOntologyRuntime

        self.hubViewModel = HubViewModel(
            endpoint: endpoint,
            apiClient: container.apiClient,
            offlineCacheStore: container.offlineCacheStore,
            fallbackWorkspaceName: server.name,
            onOpenConversation: { convID in
                router.activeWorkspaceModule = nil
                router.activeChatConversationID = convID
            },
            onOpenApprovals: {
                router.activeWorkspaceModule = nil
                router.selectedTab = .approvals
            },
            onOpenSpace: { slug in
                router.activeWorkspaceModule = nil
                router.deepLinkedSpaceFile = nil
                router.deepLinkedSpaceSlug = slug
                router.selectedTab = .spaces
            },
            onOpenDeepLink: onOpenDeepLinkURI,
            onOpenExternalURL: onOpenExternalCandidate,
            onBrandUpdated: { brand in
                router.brandConfig = brand
                container.themePreferenceStore.saveCachedBrandSync(brand, for: server.id)
            },
            onPendingApprovalsCountChanged: { count in
                router.updatePendingApprovalsCount(count)
            },
            onSessionExpired: sessionExpiredHandler,
            onOrgModeChanged: { mode in
                router.updateOrgMode(mode)
            },
            ontologyRuntime: sharedOntologyRuntime
        )

        self.approvalsViewModel = ApprovalsViewModel(
            endpoint: endpoint,
            apiClient: container.apiClient,
            offlineCacheStore: container.offlineCacheStore,
            biometricAuth: container.biometricAuth,
            onPendingCountChanged: { count in
                router.updatePendingApprovalsCount(count)
            },
            onSessionExpired: sessionExpiredHandler
        )

        self.spacesViewModel = SpacesViewModel(
            endpoint: endpoint,
            apiClient: container.apiClient,
            offlineCacheStore: container.offlineCacheStore,
            onOpenExternalURL: onOpenExternalCandidate,
            onSessionExpired: sessionExpiredHandler,
            onOpenDeepLink: onOpenDeepLinkURI,
            offlineSearch: { query in
                let hits = await container.searchOfflineWorkspace(
                    serverID: server.id,
                    query: query,
                    limit: 20
                )
                return hits.map { hit in
                    SpaceSearchHit(
                        id: "offline:\(hit.entityKind.rawValue):\(hit.entityID)",
                        spaceSlug: hit.spaceSlug ?? "",
                        path: hit.title,
                        title: hit.title,
                        snippet: hit.snippet,
                        score: hit.score
                    )
                }
            },
            ontologyRuntime: sharedOntologyRuntime
        )

        spaceSlugResolver.resolve = { [weak spacesVM = self.spacesViewModel, weak hubVM = self.hubViewModel] in
            spacesVM?.activeSpace?.slug ?? hubVM?.spaces.first?.slug
        }

        self.settingsViewModel = SettingsViewModel(
            endpoint: endpoint,
            apiClient: container.apiClient,
            credentialVault: container.credentialVault,
            offlineCacheStore: container.offlineCacheStore,
            themePreferenceStore: container.themePreferenceStore,
            diagnosticsService: container.diagnosticsService,
            appVersion: container.clientVersion,
            onThemeModeChanged: { mode in
                router.themeMode = mode
            },
            onServerSwitched: { switched in
                Task { await router.handleServerSwitched(switched, using: container) }
            },
            onAddServerRequested: {
                onRequestAddServer()
            },
            onLoggedOut: {
                Task { await router.handleLoggedOut(using: container) }
            },
            onSessionExpired: sessionExpiredHandler,
            pendingVoiceSegmentsCount: {
                await container.voiceCaptureEngine(for: server.id).snapshot().pendingUploadCount
            }
        )

        self.voiceController = VoiceCaptureShellController()
    }
}

struct AuthenticatedShellView: View {
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    let server: ServerProfile
    @Bindable var router: FDBAppShellRouter
    let container: AppContainer
    let onRequestAddServer: @MainActor () -> Void
    let onOpenDeepLinkURI: @MainActor (String) -> Void
    let onOpenExternalCandidate: @MainActor (String) -> Void
    let onOpenConferenceCandidate: @MainActor (String) -> Void

    @State private var coordinator: WorkspaceTabCoordinator?

    var body: some View {
        Group {
            if let tabs = coordinator, tabs.serverID == server.id {
                shellContent(tabs: tabs)
            } else {
                RestoringCanvasView()
            }
        }
        .task(id: server.id) {
            let tabs: WorkspaceTabCoordinator
            if let existing = coordinator, existing.serverID == server.id {
                tabs = existing
            } else {
                let created = WorkspaceTabCoordinator(
                    server: server,
                    router: router,
                    container: container,
                    onRequestAddServer: onRequestAddServer,
                    onOpenDeepLinkURI: onOpenDeepLinkURI,
                    onOpenExternalCandidate: onOpenExternalCandidate
                )
                coordinator = created
                tabs = created
            }
            await tabs.voiceController.refresh(
                for: server.id,
                workspaceName: server.name,
                using: container
            )
            await container.indexWorkspaceInSpotlight(
                server: server,
                workspaceDisplayName: tabs.hubViewModel.workspaceName
            )
            if router.pendingVoiceStartRequest {
                router.pendingVoiceStartRequest = false
                if router.workspaceMeetingsAvailable {
                    await tabs.voiceController.startRecording(
                        server: server,
                        preferredSpaceSlug: tabs.spacesViewModel.activeSpace?.slug,
                        using: container
                    )
                }
            }
            if let fileTarget = router.deepLinkedSpaceFile {
                await openDeepLinkedFile(fileTarget, spacesViewModel: tabs.spacesViewModel)
            }
            await consumePendingQuickAskIfNeeded(tabs: tabs)
        }
    }

    @ViewBuilder
    private func shellContent(tabs: WorkspaceTabCoordinator) -> some View {
        let hasFullscreenOverlay = (router.activeWorkspaceModule != nil)
            || (router.activeChatConversationID != nil)

        Group {
            if router.isHardBlockedByVersionSkew,
               case let .hardBlock(clientVer, requiredVer) = router.activeVersionSkew {
                VersionHardBlockView(
                    workspaceName: server.name,
                    clientVersion: clientVer,
                    requiredVersion: requiredVer,
                    onSwitchWorkspace: onRequestAddServer,
                    onSignOut: {
                        Task { await router.handleLoggedOut(using: container) }
                    }
                )
            } else {
                ZStack {
                    AdaptiveWorkspaceLayoutView(
                        isRegularWidth: horizontalSizeClass == .regular,
                        server: server,
                        router: router,
                        container: container,
                        tabs: tabs,
                        onOpenExternalCandidate: onOpenExternalCandidate
                    )
                    .opacity(hasFullscreenOverlay ? 0.0 : 1.0)
                    .allowsHitTesting(!hasFullscreenOverlay)
                    .accessibilityHidden(hasFullscreenOverlay)

                    if let moduleDestination = router.activeWorkspaceModule {
                        WorkspaceModuleHostView(
                            endpoint: ServerEndpoint(serverID: server.id, baseURL: server.baseURL),
                            destination: moduleDestination,
                            container: container,
                            onNavigateBack: {
                                router.activeWorkspaceModule = nil
                            },
                            onSessionExpired: {
                                Task { await router.handleSessionExpired(using: container) }
                            },
                            onOpenDeepLink: onOpenDeepLinkURI,
                            onOpenExternalURL: onOpenExternalCandidate,
                            onOpenConferenceURL: onOpenConferenceCandidate
                        )
                        .id("\(server.id)::\(moduleDestination.id)")
                    } else if let conversationID = router.activeChatConversationID, !conversationID.isEmpty {
                        ChatHostView(
                            endpoint: ServerEndpoint(serverID: server.id, baseURL: server.baseURL),
                            conversationID: conversationID,
                            router: router,
                            container: container,
                            ontologyRuntime: tabs.ontologyRuntime,
                            onNavigateBack: {
                                router.activeChatConversationID = nil
                            },
                            onSessionRevoked: {
                                Task { await router.handleSessionExpired(using: container) }
                            },
                            onOpenDeepLink: onOpenDeepLinkURI,
                            onOpenExternalURL: onOpenExternalCandidate
                        )
                        .id("\(server.id)::\(conversationID)")
                    }
                }
            }
        }
        .toneIROntologyRuntime(tabs.ontologyRuntime)
        .background(
            WorkspaceKeyboardShortcutsOverlay(
                router: router,
                container: container,
                tabs: tabs
            )
        )
        .onChange(of: router.pendingVoiceStartRequest) { _, requested in
            guard requested else { return }
            router.pendingVoiceStartRequest = false
            guard router.workspaceMeetingsAvailable else { return }
            Task {
                await tabs.voiceController.startRecording(
                    server: server,
                    preferredSpaceSlug: tabs.spacesViewModel.activeSpace?.slug,
                    using: container
                )
            }
        }
        .onChange(of: router.pendingQuickAskPrompt) { _, nextPrompt in
            guard nextPrompt != nil else { return }
            Task {
                await consumePendingQuickAskIfNeeded(tabs: tabs)
            }
        }
        .onChange(of: router.activeChatConversationID) { oldConvID, newConvID in
            if oldConvID != nil && newConvID == nil {
                Task {
                    await tabs.hubViewModel.refreshOnForegroundIfNeeded()
                    await container.indexWorkspaceInSpotlight(
                        server: server,
                        workspaceDisplayName: tabs.hubViewModel.workspaceName
                    )
                }
            }
        }
        .onChange(of: router.foregroundRefreshTrigger) { _, _ in
            Task {
                await tabs.hubViewModel.refreshOnForegroundIfNeeded()
                await container.indexWorkspaceInSpotlight(
                    server: server,
                    workspaceDisplayName: tabs.hubViewModel.workspaceName
                )
            }
        }
        .onChange(of: router.osLayoutRefreshTrigger) { _, _ in
            Task {
                await tabs.hubViewModel.refreshManifest()
            }
        }
        .onChange(of: router.deepLinkedSpaceFile) { _, nextTarget in
            guard let nextTarget else { return }
            Task {
                await openDeepLinkedFile(nextTarget, spacesViewModel: tabs.spacesViewModel)
            }
        }
        .onChange(of: tabs.spacesViewModel.pane) { oldPane, newPane in
            if oldPane != .list && newPane == .list && router.deepLinkedSpaceSlug != nil {
                router.clearDeepLinkedSpaceSelection()
            }
        }
        .onChange(of: router.selectedTab) { oldTab, newTab in
            if oldTab == .spaces && newTab != .spaces && tabs.spacesViewModel.pane == .list {
                router.clearDeepLinkedSpaceSelection()
            }
            if newTab == .hub && oldTab != .hub {
                Task {
                    await tabs.hubViewModel.refreshOnForegroundIfNeeded()
                }
            }
        }
        .onChange(of: router.commandPaletteQuery) { _, nextQuery in
            guard router.isCommandPalettePresented else { return }
            Task {
                await router.updateCommandPaletteQuery(nextQuery, using: container)
            }
        }
        .onDisappear {
            tabs.voiceController.stopPolling()
        }
        .sheet(isPresented: $router.isCommandPalettePresented) {
            ShellCommandPaletteSheet(
                query: $router.commandPaletteQuery,
                entries: router.commandPaletteResults,
                onSelect: { entry in
                    router.executeCommandPaletteAction(entry.action) {
                        await tabs.hubViewModel.createNewConversation()
                    }
                },
                onClose: {
                    router.closeCommandPalette()
                }
            )
            .presentationDetents([.medium, .large])
        }
        .sheet(
            isPresented: Binding(
                get: { tabs.voiceController.isCockpitPresented },
                set: { tabs.voiceController.isCockpitPresented = $0 }
            )
        ) {
            let voice = tabs.voiceController
            let workspaceTitle = tabs.hubViewModel.workspaceName.isEmpty
                ? server.name
                : tabs.hubViewModel.workspaceName
            ToneVoiceCaptureCockpitView(
                model: VoiceCaptureToneBridge.cockpitModel(
                    from: voice.snapshot,
                    workspaceName: workspaceTitle,
                    pendingPromotion: voice.pendingPromotion,
                    isPromoting: voice.isPromoting,
                    promotionError: voice.promotionError
                ),
                promotionDraft: Binding(
                    get: { voice.promotionDraft },
                    set: { voice.promotionDraft = $0 }
                ),
                onStart: {
                    Task {
                        await voice.startRecording(
                            server: server,
                            preferredSpaceSlug: tabs.spacesViewModel.activeSpace?.slug,
                            using: container
                        )
                    }
                },
                onStop: {
                    Task {
                        let knownSpaces = tabs.spacesViewModel.spaces.isEmpty
                            ? tabs.hubViewModel.spaces
                            : tabs.spacesViewModel.spaces
                        await voice.stopAndFinalize(
                            server: server,
                            availableSpaces: knownSpaces,
                            using: container
                        )
                    }
                },
                onResume: {
                    Task {
                        await voice.resumeRecording(server: server, using: container)
                    }
                },
                onRetryUploads: {
                    Task {
                        await voice.retryPendingUploads(server: server, using: container)
                    }
                },
                onConfirmPromotion: {
                    Task {
                        await voice.confirmPromotion(server: server, using: container)
                    }
                },
                onCancelPromotion: {
                    voice.dismissPromotion()
                },
                onClose: {
                    voice.isCockpitPresented = false
                }
            )
            .presentationDetents([.large])
        }
        .sheet(
            item: Binding(
                get: { tabs.voiceController.isCockpitPresented ? nil : tabs.voiceController.pendingPromotion },
                set: { next in
                    if next == nil {
                        tabs.voiceController.dismissPromotion()
                    }
                }
            )
        ) { context in
            ToneSheet(
                title: "分享录音纪要",
                onClose: { tabs.voiceController.dismissPromotion() }
            ) {
                ScrollView {
                    ToneMeetingPromotionCard(
                        model: ToneMeetingPromotionCardModel(
                            meetingTitle: context.meetingTitle,
                            sourceSpaceName: "个人空间",
                            targetSpaces: context.targetSpaces,
                            isSubmitting: tabs.voiceController.isPromoting,
                            error: tabs.voiceController.promotionError.map { err in
                                ToneErrorUiModel(
                                    title: err.title,
                                    message: err.message,
                                    diagnostic: err.diagnostic
                                )
                            }
                        ),
                        draft: Binding(
                            get: { tabs.voiceController.promotionDraft },
                            set: { tabs.voiceController.promotionDraft = $0 }
                        ),
                        onConfirm: {
                            Task {
                                await tabs.voiceController.confirmPromotion(
                                    server: server,
                                    using: container
                                )
                            }
                        },
                        onCancel: {
                            tabs.voiceController.dismissPromotion()
                        }
                    )
                    .padding(ToneTokens.Spacing.space4)
                }
            }
            .presentationDetents([.medium, .large])
        }
    }

    private func openDeepLinkedFile(
        _ target: DeepLinkedSpaceFileTarget,
        spacesViewModel: SpacesViewModel
    ) async {
        let syntheticHit = SearchHit(
            id: "deeplink:\(target.slug):\(target.path)",
            spaceSlug: target.slug,
            path: target.path,
            title: target.path,
            snippet: ""
        )
        await spacesViewModel.openSearchHit(syntheticHit)
        if router.deepLinkedSpaceFile == target {
            router.deepLinkedSpaceFile = nil
        }
    }

    private func consumePendingQuickAskIfNeeded(tabs: WorkspaceTabCoordinator) async {
        guard let prompt = router.takePendingQuickAskPrompt() else { return }
        if let activeID = router.activeChatConversationID, !activeID.isEmpty {
            router.pendingChatAutoPrompt = PendingChatAutoPrompt(conversationID: activeID, prompt: prompt)
            return
        }
        await tabs.hubViewModel.createNewConversation(title: String(prompt.prefix(32)))
        if let createdID = tabs.hubViewModel.lastOpenedConversationID, !createdID.isEmpty {
            router.pendingChatAutoPrompt = PendingChatAutoPrompt(conversationID: createdID, prompt: prompt)
            router.activeChatConversationID = createdID
        }
    }
}

// MARK: - Discrete Child Views (Minimal Stack Frame Depth)

private struct AdaptiveWorkspaceLayoutView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let isRegularWidth: Bool
    let server: ServerProfile
    @Bindable var router: FDBAppShellRouter
    let container: AppContainer
    let tabs: WorkspaceTabCoordinator
    let onOpenExternalCandidate: @MainActor (String) -> Void

    var body: some View {
        if isRegularWidth {
            NavigationSplitView {
                RegularWorkspaceSidebarView(
                    server: server,
                    router: router,
                    container: container,
                    tabs: tabs
                )
                .navigationSplitViewColumnWidth(min: 220, ideal: 248, max: 280)
                .hidePlatformNavigationBar()
            } detail: {
                VStack(spacing: 0) {
                    WorkspaceControlPlaneBannerBar(
                        isRegularWidth: true,
                        server: server,
                        router: router,
                        container: container,
                        tabs: tabs,
                        onOpenExternalCandidate: onOpenExternalCandidate
                    )
                    KeepAliveTabContentView(router: router, tabs: tabs)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(theme.colors.bg.color(for: colorScheme))
                .hidePlatformNavigationBar()
            }
        } else {
            VStack(spacing: 0) {
                WorkspaceControlPlaneBannerBar(
                    isRegularWidth: false,
                    server: server,
                    router: router,
                    container: container,
                    tabs: tabs,
                    onOpenExternalCandidate: onOpenExternalCandidate
                )
                KeepAliveTabContentView(router: router, tabs: tabs)
                CompactBottomTabBarView(router: router)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(theme.colors.bg.color(for: colorScheme))
        }
    }
}

private struct RegularWorkspaceSidebarView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let server: ServerProfile
    @Bindable var router: FDBAppShellRouter
    let container: AppContainer
    let tabs: WorkspaceTabCoordinator

    var body: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space0_5) {
                Text(tabs.hubViewModel.workspaceName.isEmpty ? server.name : tabs.hubViewModel.workspaceName)
                    .toneFont(.lg, weight: .semibold)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    .lineLimit(1)
                if !tabs.hubViewModel.userDisplayName.isEmpty {
                    Text(tabs.hubViewModel.userDisplayName)
                        .toneFont(.xs, weight: .regular)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, ToneTokens.Spacing.space3)
            .padding(.top, ToneTokens.Spacing.space4)

            let visible = router.visibleTabs
            VStack(spacing: ToneTokens.Spacing.space1) {
                ForEach(visible, id: \.rawValue) { tab in
                    let isSelected = router.selectedTab == tab
                    Button {
                        router.selectedTab = tab
                    } label: {
                        HStack(spacing: ToneTokens.Spacing.space2) {
                            Image(systemName: tab.systemImage)
                                .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                                .frame(width: ToneTokens.TouchTargets.iconLg)
                            Text(tab.title)
                                .toneFont(.sm, weight: isSelected ? .semibold : .regular)
                            Spacer()
                            if tab == .approvals && router.pendingApprovalsCount > 0 {
                                ToneBadge("\(router.pendingApprovalsCount)", tone: .warning)
                            }
                        }
                        .foregroundStyle(
                            isSelected
                                ? theme.colors.ink.color(for: colorScheme)
                                : theme.colors.inkSecondary.color(for: colorScheme)
                        )
                        .padding(.horizontal, ToneTokens.Spacing.space3)
                        .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                        .background(
                            isSelected
                                ? theme.colors.bgCard.color(for: colorScheme)
                                : Color.clear
                        )
                        .clipShape(.rect(cornerRadius: ToneTokens.Radii.md, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("fdb.tab.\(tab.rawValue)")
                }
            }
            .padding(.horizontal, ToneTokens.Spacing.space2)

            Spacer()

            VStack(spacing: ToneTokens.Spacing.space2) {
                ToneButton(
                    "搜索与指令",
                    systemImage: "magnifyingglass",
                    variant: .secondary,
                    accessibilityIdentifier: "fdb.command_palette.trigger"
                ) {
                    Task {
                        await router.openCommandPalette(using: container)
                    }
                }
                if router.workspaceMeetingsAvailable {
                    ToneButton(
                        "随手录音",
                        systemImage: "mic",
                        variant: .secondary,
                        accessibilityIdentifier: "voice_capture_sidebar_open_btn"
                    ) {
                        tabs.voiceController.statusFeedbackMessage = nil
                        tabs.voiceController.isPanelExpanded = true
                    }
                }
            }
            .padding(.horizontal, ToneTokens.Spacing.space3)
            .padding(.bottom, ToneTokens.Spacing.space4)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(theme.colors.bgSurface.color(for: colorScheme))
    }
}

private struct WorkspaceControlPlaneBannerBar: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let isRegularWidth: Bool
    let server: ServerProfile
    @Bindable var router: FDBAppShellRouter
    let container: AppContainer
    let tabs: WorkspaceTabCoordinator
    let onOpenExternalCandidate: @MainActor (String) -> Void

    var body: some View {
        let voice = tabs.voiceController
        let showVoice = router.workspaceMeetingsAvailable || voice.isActiveOrHasPendingWork

        VStack(spacing: ToneTokens.Spacing.space2) {
            if router.mustChangePasswordRequired {
                ToneInlineBanner(
                    title: "需要更新初始登录密码",
                    message: "管理员要求首次登录后修改初始密码，以确保工作区账号安全。",
                    tone: .warning,
                    actionTitle: "前往修改"
                ) {
                    onOpenExternalCandidate("/settings/security")
                }
                .padding(.horizontal, ToneTokens.Spacing.space4)
                .padding(.top, ToneTokens.Spacing.space2)
            }

            if !router.skewWarningDismissed,
               case let .warn(_, recommendedMin) = router.activeVersionSkew {
                ToneInlineBanner(
                    title: "建议升级至 v\(recommendedMin) 或更高版本",
                    message: "当前版本仍可正常使用，更新后可获得完整工作区新特性。",
                    tone: .info,
                    actionTitle: "知道了"
                ) {
                    router.skewWarningDismissed = true
                }
                .padding(.horizontal, ToneTokens.Spacing.space4)
                .padding(.top, ToneTokens.Spacing.space2)
            }

            if showVoice && (voice.isPanelExpanded || voice.isActiveOrHasPendingWork) {
                VStack(spacing: ToneTokens.Spacing.space2) {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        commandPaletteButton
                        Spacer()
                        ToneButton(
                            "全屏录音台",
                            systemImage: "waveform",
                            variant: .ghost,
                            accessibilityIdentifier: "voice_capture_cockpit_btn"
                        ) {
                            voice.isCockpitPresented = true
                        }
                        if voice.snapshot.state == .idle && voice.snapshot.pendingUploadCount == 0 {
                            ToneButton(
                                "收起录音面板",
                                variant: .ghost,
                                accessibilityIdentifier: "voice_capture_collapse_btn"
                            ) {
                                voice.isPanelExpanded = false
                            }
                        }
                    }

                    ToneVoiceCaptureStatusBar(
                        model: VoiceCaptureToneBridge.statusBarModel(from: voice.snapshot),
                        onStart: {
                            Task {
                                await voice.startRecording(
                                    server: server,
                                    preferredSpaceSlug: tabs.spacesViewModel.activeSpace?.slug,
                                    using: container
                                )
                            }
                        },
                        onStop: {
                            Task {
                                let knownSpaces = tabs.spacesViewModel.spaces.isEmpty
                                    ? tabs.hubViewModel.spaces
                                    : tabs.spacesViewModel.spaces
                                await voice.stopAndFinalize(
                                    server: server,
                                    availableSpaces: knownSpaces,
                                    using: container
                                )
                            }
                        },
                        onResume: {
                            Task {
                                await voice.resumeRecording(server: server, using: container)
                            }
                        },
                        onRetryUploads: {
                            Task {
                                await voice.retryPendingUploads(server: server, using: container)
                            }
                        }
                    )
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("fdb.voice.bar")
                }
                .padding(.horizontal, ToneTokens.Spacing.space4)
                .padding(.top, ToneTokens.Spacing.space2)
            } else if !isRegularWidth || showVoice {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    if !isRegularWidth {
                        commandPaletteButton
                    }
                    if showVoice {
                        ToneButton(
                            "随手录音",
                            systemImage: "mic",
                            variant: .secondary,
                            accessibilityIdentifier: "fdb.voice.bar"
                        ) {
                            voice.statusFeedbackMessage = nil
                            voice.isPanelExpanded = true
                        }
                    }
                    if let feedback = voice.statusFeedbackMessage {
                        Text(feedback)
                            .toneFont(.xs, weight: .regular)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                            .lineLimit(1)
                    }
                    Spacer()
                }
                .padding(.horizontal, ToneTokens.Spacing.space4)
                .padding(.top, ToneTokens.Spacing.space2)
            }
        }
    }

    private var commandPaletteButton: some View {
        ToneButton(
            "搜索与指令",
            systemImage: "magnifyingglass",
            variant: .secondary,
            accessibilityIdentifier: "fdb.command_palette.trigger"
        ) {
            Task {
                await router.openCommandPalette(using: container)
            }
        }
    }
}

/// Renders the active tab cleanly while all 4 tab ViewModels stay alive in `WorkspaceTabCoordinator`,
/// preventing hidden-tab UIKit/VoiceOver/responder-chain interference while preserving tab state.
private struct KeepAliveTabContentView: View {
    @Bindable var router: FDBAppShellRouter
    let tabs: WorkspaceTabCoordinator

    var body: some View {
        Group {
            switch router.selectedTab {
            case .hub:
                HubRootView(viewModel: tabs.hubViewModel)
            case .approvals:
                if router.shouldShowApprovalsTab {
                    ApprovalsRootView(
                        viewModel: tabs.approvalsViewModel,
                        initialApprovalID: router.deepLinkedApprovalID,
                        onBackFromDeepLink: {
                            router.deepLinkedApprovalID = nil
                        }
                    )
                } else {
                    HubRootView(viewModel: tabs.hubViewModel)
                }
            case .spaces:
                SpacesRootView(
                    viewModel: tabs.spacesViewModel,
                    initialSpaceSlug: router.deepLinkedSpaceSlug
                )
            case .settings:
                SettingsRootView(viewModel: tabs.settingsViewModel)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct CompactBottomTabBarView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @Bindable var router: FDBAppShellRouter

    var body: some View {
        let visible = router.visibleTabs
        VStack(spacing: 0) {
            Rectangle()
                .fill(theme.colors.borderColor(subtle: true, for: colorScheme, contrast: colorSchemeContrast))
                .frame(height: 0.5)

            HStack(spacing: 0) {
                ForEach(visible, id: \.rawValue) { tab in
                    let isSelected = router.selectedTab == tab
                    let badgeCount = tab == .approvals ? router.pendingApprovalsCount : 0
                    Button {
                        ToneMotion.withToneAnimation(.snappy, reduceMotion: reduceMotion) {
                            router.selectedTab = tab
                        }
                    } label: {
                        VStack(spacing: ToneTokens.Spacing.space1) {
                            ZStack(alignment: .topTrailing) {
                                Image(systemName: tab.systemImage)
                                    .font(.system(size: ToneTokens.TouchTargets.iconLg, weight: isSelected ? .semibold : .regular))
                                    .frame(width: ToneTokens.TouchTargets.iconXl, height: ToneTokens.TouchTargets.iconXl)

                                if badgeCount > 0 {
                                    Text(badgeCount > 99 ? "99+" : "\(badgeCount)")
                                        .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                                        .foregroundStyle(theme.colors.inkOnDanger.color(for: colorScheme))
                                        .padding(.horizontal, ToneTokens.Spacing.space1)
                                        .background(theme.colors.dangerSolid.color(for: colorScheme))
                                        .toneClippedCapsule()
                                        .offset(x: 10, y: -6)
                                }
                            }
                            Text(tab.title)
                                .toneFont(.xs, weight: isSelected ? .semibold : .medium)
                                .lineLimit(1)
                        }
                        .foregroundStyle(
                            isSelected
                                ? theme.colors.ink.color(for: colorScheme)
                                : theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast)
                        )
                        .frame(maxWidth: .infinity, minHeight: ToneTokens.TouchTargets.mobileTabBarHeight)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(tab.title)
                    .accessibilityIdentifier("fdb.tab.\(tab.rawValue)")
                    .accessibilityAddTraits(isSelected ? [.isSelected] : [])
                }
            }
            .background(theme.colors.bgSurface.color(for: colorScheme))
        }
    }
}

private struct WorkspaceKeyboardShortcutsOverlay: View {
    let router: FDBAppShellRouter
    let container: AppContainer
    let tabs: WorkspaceTabCoordinator

    var body: some View {
        ZStack {
            Button("打开指令面板") {
                Task {
                    await router.openCommandPalette(using: container)
                }
            }
            .keyboardShortcut("k", modifiers: .command)

            Button("新建对话") {
                router.activeWorkspaceModule = nil
                router.activeChatConversationID = nil
                router.selectedTab = .hub
                Task { await tabs.hubViewModel.createNewConversation() }
            }
            .keyboardShortcut("n", modifiers: .command)

            Button("返回") {
                if router.isCommandPalettePresented {
                    router.closeCommandPalette()
                } else if tabs.voiceController.isCockpitPresented {
                    tabs.voiceController.isCockpitPresented = false
                } else if router.activeWorkspaceModule != nil {
                    router.activeWorkspaceModule = nil
                } else if router.activeChatConversationID != nil {
                    router.activeChatConversationID = nil
                } else if tabs.voiceController.isPanelExpanded && tabs.voiceController.snapshot.state == .idle {
                    tabs.voiceController.isPanelExpanded = false
                }
            }
            .keyboardShortcut(.cancelAction)
        }
        .opacity(0.0)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}
