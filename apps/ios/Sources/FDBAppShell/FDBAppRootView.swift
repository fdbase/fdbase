import FDBCore
import FDBSecurity
import FDBSystemIntegrations
import FeatureOnboarding
import SwiftUI
import ToneUI

/// Top-level SwiftUI root hosted by `App/FDBaseApp.swift`.
/// System `.onOpenURL` is handled once per window scene to avoid duplicate deep-link dispatch.
public struct FDBAppRootView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL

    private let router: FDBAppShellRouter
    private let injectedContainer: AppContainer?
    @State private var onboardingViewModel: OnboardingViewModel?
    @State private var cachedToneTheme: ToneTheme

    public init(router: FDBAppShellRouter, container: AppContainer? = nil) {
        self.router = router
        self.injectedContainer = container
        self._cachedToneTheme = State(
            initialValue: ToneTheme(brandOverride: router.brandConfig?.palette?.toToneBrandOverride())
        )
    }

    private var activeContainer: AppContainer {
        injectedContainer ?? AppContainer.sharedLive
    }

    public var body: some View {
        rootContent
            .toneTheme(cachedToneTheme)
            .preferredColorScheme(preferredColorScheme(for: router.themeMode))
            .onChange(of: router.brandConfig) { _, nextBrand in
                cachedToneTheme = ToneTheme(brandOverride: nextBrand?.palette?.toToneBrandOverride())
            }
            .task {
                let container = activeContainer
                let vm = getOrCreateOnboardingViewModel(using: container)
                await router.restoreSession(using: container)
                for queuedRoute in FDBSystemDeepLinkBridge.shared.drainPendingRoutes() {
                    await router.consumeSystemRoute(queuedRoute, onboardingViewModel: vm)
                }
                if let pending = router.activeDeepLink {
                    router.activeDeepLink = nil
                    await router.consumeDeepLink(pending, onboardingViewModel: vm)
                }
            }
            .task {
                let container = activeContainer
                for await route in FDBSystemDeepLinkBridge.shared.routesStream() {
                    let vm = getOrCreateOnboardingViewModel(using: container)
                    await router.consumeSystemRoute(route, onboardingViewModel: vm)
                }
            }
            .onChange(of: router.activeDeepLink) { _, nextLink in
                guard !router.isRestoringSession, let nextLink else { return }
                router.activeDeepLink = nil
                let container = activeContainer
                let vm = getOrCreateOnboardingViewModel(using: container)
                Task {
                    await router.consumeDeepLink(nextLink, onboardingViewModel: vm)
                }
            }
            .onChange(of: scenePhase) { _, newPhase in
                let container = activeContainer
                Task {
                    await router.handleScenePhase(newPhase, using: container)
                }
            }
            .sheet(
                item: Binding(
                    get: { router.pendingCrashReport },
                    set: { next in
                        if next == nil {
                            router.snoozePendingCrashSheet()
                        }
                    }
                )
            ) { report in
                let container = activeContainer
                CrashRecoverySheet(
                    report: report,
                    isSending: router.isSendingCrashReport,
                    error: router.crashRecoveryError,
                    onSend: { note in
                        Task { await router.sendPendingCrash(userNote: note, using: container) }
                    },
                    onDiscard: {
                        Task { await router.discardPendingCrash(using: container) }
                    },
                    onSnooze: {
                        router.snoozePendingCrashSheet()
                    }
                )
                .id(report.id)
                .presentationDetents([.medium, .large])
            }
            .sheet(
                item: Binding(
                    get: { router.presentedExternalURL },
                    set: { router.presentedExternalURL = $0 }
                )
            ) { item in
                ExternalWebContainerView(url: item.url)
                    .ignoresSafeArea()
            }
    }

    @ViewBuilder
    private var rootContent: some View {
        let container = activeContainer
        if router.isRestoringSession {
            RestoringCanvasView()
        } else if router.activeServer == nil || router.isAddingServer {
            if let vm = onboardingViewModel {
                OnboardingRootView(
                    viewModel: vm,
                    canNavigateBack: router.isAddingServer && router.activeServer != nil,
                    onNavigateBack: {
                        FDBAppShellRouter.resetOnboardingState(vm)
                        router.isAddingServer = false
                    }
                )
            } else {
                RestoringCanvasView()
                    .task {
                        _ = getOrCreateOnboardingViewModel(using: container)
                    }
            }
        } else if let server = router.activeServer {
            AuthenticatedShellView(
                server: server,
                router: router,
                container: container,
                onRequestAddServer: {
                    let vm = getOrCreateOnboardingViewModel(using: container)
                    Task {
                        await router.beginAddingServer(onboardingViewModel: vm, using: container)
                    }
                },
                onOpenDeepLinkURI: { uri in
                    if let parsed = FDBDeepLinkParser.parse(uri) {
                        let vm = getOrCreateOnboardingViewModel(using: container)
                        Task {
                            await router.consumeDeepLink(parsed, onboardingViewModel: vm)
                        }
                    }
                },
                onOpenExternalCandidate: { candidate in
                    openValidatedExternalCandidate(candidate, serverBaseURL: server.baseURL)
                },
                onOpenConferenceCandidate: { candidate in
                    openValidatedConferenceCandidate(candidate, serverBaseURL: server.baseURL)
                }
            )
            .id(server.id)
        }
    }

    @MainActor
    private func getOrCreateOnboardingViewModel(using container: AppContainer) -> OnboardingViewModel {
        if let existing = onboardingViewModel {
            return existing
        }
        let routerRef = router
        let lanBrowser: (any LANDiscoveryBrowserProtocol)? = container.isHermeticUITest
            ? nil
            : BonjourLANDiscoveryBrowser()

        let created = OnboardingViewModel(
            apiClient: container.apiClient,
            credentialVault: container.credentialVault,
            offlineCacheStore: container.offlineCacheStore,
            oidcLauncher: container.oidcAuthenticator,
            spkiPinRegistrar: container.spkiPinningDelegate,
            diagnosticsService: container.diagnosticsService,
            lanDiscoveryBrowser: lanBrowser,
            pairURIValidator: { rawURI, allowLoopback in
                switch PairCodeURIValidator.validate(rawURI, allowDebugLoopbackHTTP: allowLoopback) {
                case let .valid(parsed):
                    return .valid(origin: parsed.origin, code: parsed.code, spkiPin: parsed.spkiPin)
                case let .invalid(reason):
                    return .invalid(reason: reason.rawValue)
                }
            },
            clientVersion: container.clientVersion,
            allowLoopbackHTTP: container.allowLoopbackHTTP,
            deviceName: container.deviceName,
            onAuthenticated: { [weak routerRef] profile in
                guard let routerRef else { return }
                let previousID = routerRef.activeServer?.id
                routerRef.handleAuthenticated(profile)
                Task { @MainActor in
                    if let vm = self.onboardingViewModel {
                        await routerRef.completeAuthentication(
                            profile,
                            previousServerID: previousID,
                            onboardingViewModel: vm,
                            using: container
                        )
                    }
                }
            }
        )
        onboardingViewModel = created
        return created
    }

    private func openValidatedExternalCandidate(_ candidate: String, serverBaseURL: String) {
        guard let resolved = FDBAppShellRouter.resolveExternalURL(
            serverBaseURL: serverBaseURL,
            candidate: candidate,
            allowedEntryOrigins: router.allowedEntryOrigins
        ) else {
            return
        }
        presentResolvedExternalURL(resolved)
    }

    private func openValidatedConferenceCandidate(_ candidate: String, serverBaseURL: String) {
        let resolved = FDBAppShellRouter.resolveExplicitConferenceURL(candidate)
            ?? FDBAppShellRouter.resolveExternalURL(
                serverBaseURL: serverBaseURL,
                candidate: candidate,
                allowedEntryOrigins: router.allowedEntryOrigins
            )
        guard let resolved else { return }
        presentResolvedExternalURL(resolved)
    }

    private func presentResolvedExternalURL(_ url: URL) {
        #if canImport(SafariServices) && os(iOS)
        router.presentedExternalURL = PresentedExternalURL(url: url)
        #else
        openURL(url)
        #endif
    }

    private func preferredColorScheme(for mode: ThemeMode) -> ColorScheme? {
        switch mode {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }
}
