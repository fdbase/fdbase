import FDBAppShell
import FDBSystemIntegrations
import SwiftUI
#if canImport(CoreSpotlight)
import CoreSpotlight
#endif
#if canImport(UIKit)
import UIKit
import UserNotifications

@MainActor
final class FDBaseAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    private weak var primaryRouter: FDBAppShellRouter?
    private var backgroundCoordinator: BackgroundSyncCoordinator?
    private var apnsHandler: APNsPushHandler?

    private var isHermeticLaunch: Bool {
        #if DEBUG
        return FDBLaunchArguments.isHermeticUITestLaunch()
        #else
        return false
        #endif
    }

    private var activeContainer: AppContainer {
        #if DEBUG
        if FDBLaunchArguments.isHermeticUITestLaunch() {
            return AppContainer.sharedHermeticUITest
        }
        #endif
        return AppContainer.sharedLive
    }

    func attachPrimaryRouter(_ router: FDBAppShellRouter) {
        primaryRouter = router
        let container = activeContainer
        backgroundCoordinator = container.makeBackgroundSyncCoordinator(router: router)
        apnsHandler = container.makeAPNsPushHandler(router: router)
    }

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        let container = activeContainer
        backgroundCoordinator = container.makeBackgroundSyncCoordinator(router: primaryRouter)
        apnsHandler = container.makeAPNsPushHandler(router: primaryRouter)

        UNUserNotificationCenter.current().delegate = self

        #if canImport(BackgroundTasks) && os(iOS)
        if !isHermeticLaunch {
            BackgroundSyncCoordinator.registerAppRefreshTask { [weak self] in
                if let existing = self?.backgroundCoordinator {
                    return existing
                }
                let fallbackContainer = self?.activeContainer ?? AppContainer.sharedLive
                return fallbackContainer.makeBackgroundSyncCoordinator(router: self?.primaryRouter)
            }
        }
        #endif

        return true
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        #if canImport(BackgroundTasks) && os(iOS)
        if !isHermeticLaunch,
           primaryRouter?.activeServer != nil {
            backgroundCoordinator?.scheduleNextAppRefresh()
        }
        #endif
    }

    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any]
    ) async -> UIBackgroundFetchResult {
        let apnsHandler = resolveAPNsHandler()
        guard JSONSerialization.isValidJSONObject(userInfo),
              let data = try? JSONSerialization.data(withJSONObject: userInfo) else {
            return .failed
        }
        let outcome = await apnsHandler.handleSilentRemoteNotification(jsonData: data)
        switch outcome {
        case let .silentRefresh(result):
            return result.isSuccessForBGTask ? .newData : .failed
        case .routed:
            return .newData
        case .ignoredUnknownServer, .ignoredUnauthenticatedServer:
            return .noData
        case .rejected:
            return .failed
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let userInfo = response.notification.request.content.userInfo
        guard JSONSerialization.isValidJSONObject(userInfo),
              let data = try? JSONSerialization.data(withJSONObject: userInfo) else {
            return
        }
        await handleTapPayloadData(data)
    }

    private func handleTapPayloadData(_ data: Data) async {
        let apnsHandler = resolveAPNsHandler()
        _ = await apnsHandler.handleNotificationTap(jsonData: data)
    }

    private func resolveAPNsHandler() -> APNsPushHandler {
        if let apnsHandler {
            return apnsHandler
        }
        let handler = activeContainer.makeAPNsPushHandler(router: primaryRouter)
        apnsHandler = handler
        return handler
    }
}
#endif

@main
struct FDBaseApp: App {
    #if canImport(UIKit)
    @UIApplicationDelegateAdaptor(FDBaseAppDelegate.self) private var appDelegate
    #endif

    var body: some Scene {
        WindowGroup {
            #if canImport(UIKit)
            FDBWindowSceneView(onAttachRouter: { router in
                appDelegate.attachPrimaryRouter(router)
            })
            #else
            FDBWindowSceneView(onAttachRouter: nil)
            #endif
        }
    }
}

/// Per-scene root view giving each iPadOS `WindowGroup` scene its own independent
/// ``FDBAppShellRouter`` (Zero-FOUC Frame-1 bootstrapped) while selecting either the
/// deterministic `--uitest-hermetic` fixture container or ``AppContainer/sharedLive``.
private struct FDBWindowSceneView: View {
    let onAttachRouter: (@MainActor (FDBAppShellRouter) -> Void)?
    @State private var router = FDBAppShellRouter.bootstrapped()

    private var resolvedContainer: AppContainer {
        #if DEBUG
        if FDBLaunchArguments.isHermeticUITestLaunch() {
            return AppContainer.sharedHermeticUITest
        }
        #endif
        return AppContainer.sharedLive
    }

    var body: some View {
        let container = resolvedContainer

        FDBAppRootView(router: router, container: container)
            .onAppear {
                onAttachRouter?(router)
            }
            .onOpenURL { url in
                router.handleIncomingURL(url)
            }
            .onSpotlightContinuation(router: router, container: container)
    }
}

private extension View {
    @ViewBuilder
    func onSpotlightContinuation(router: FDBAppShellRouter, container: AppContainer) -> some View {
        #if canImport(CoreSpotlight)
        onContinueUserActivity(CSSearchableItemActionType) { activity in
            Task { @MainActor in
                _ = await router.handleIncomingUserActivity(activity, using: container)
            }
        }
        #else
        onContinueUserActivity(FDBSpotlightCodec.searchableActivityType) { activity in
            Task { @MainActor in
                _ = await router.handleIncomingUserActivity(activity, using: container)
            }
        }
        #endif
    }
}
