@testable import FDBAppShell
import FDBCore
import FDBDiagnostics
import FDBPersistence
import Foundation
import SwiftUI
import Testing

@Suite("Audit Hardening — Shell ScenePhase, Conference URL, Crash Snooze & Prompt Consumption")
struct AuditHardeningShellTests {
    @MainActor
    @Test("resolveExplicitConferenceURL accepts only valid https conference URLs")
    func resolveExplicitConferenceURLValidation() {
        let validHTTPS = HermeticUITestFixture.baseURL + "/fdb-arch-review"
        #expect(
            FDBAppShellRouter.resolveExplicitConferenceURL(validHTTPS)?.absoluteString == validHTTPS
        )
        let insecureScheme = validHTTPS.replacingOccurrences(of: "https:", with: "http:")
        #expect(FDBAppShellRouter.resolveExplicitConferenceURL(insecureScheme) == nil)
        let customScheme = validHTTPS.replacingOccurrences(of: "https:", with: "custom:")
        #expect(FDBAppShellRouter.resolveExplicitConferenceURL(customScheme) == nil)
        #expect(FDBAppShellRouter.resolveExplicitConferenceURL("   ") == nil)
        #expect(FDBAppShellRouter.resolveExplicitConferenceURL("3F 会议室 A") == nil)
    }

    @MainActor
    @Test("handleScenePhase(.inactive) preserves SSE foreground state while .background suspends and checkpoints")
    func handleScenePhaseDifferentiatesInactiveFromBackground() async {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("fdb-shell-phase-\(UUID().uuidString)", isDirectory: true)
        let container = AppContainer.makeHermeticUITestContainer(baseDirectory: tempDir)
        defer {
            if let sql = container.offlineCacheStore as? SQLiteOfflineCacheStore {
                Task { await sql.closeAll() }
            }
            try? FileManager.default.removeItem(at: tempDir)
        }

        let router = FDBAppShellRouter()
        await router.restoreSession(using: container)

        await router.handleScenePhase(.active, using: container)
        #expect(await container.sseLifecycleController.isForeground == true)

        // Transitioning to .inactive (e.g. Control Center / Face ID prompt) MUST NOT disconnect SSE
        await router.handleScenePhase(.inactive, using: container)
        #expect(await container.sseLifecycleController.isForeground == true)

        // Transitioning to .background MUST suspend SSE
        await router.handleScenePhase(.background, using: container)
        #expect(await container.sseLifecycleController.isForeground == false)

        // Returning to .active restores foreground state
        await router.handleScenePhase(.active, using: container)
        #expect(await container.sseLifecycleController.isForeground == true)
    }

    @MainActor
    @Test("snoozePendingCrashSheet hides sheet without deleting pending crash report")
    func snoozePendingCrashSheetPreservesReport() {
        let router = FDBAppShellRouter()
        router.pendingCrashReport = PendingCrashReport(
            id: "crash_test_1",
            occurredAtISO8601: "2026-12-26T09:00:00Z",
            platform: "ios",
            appVersion: "0.1.0",
            osVersion: "iOS 18.0",
            kind: "signal",
            summary: "Test signal",
            redactedPayloadJSON: "{\"frames\":[\"frame 0\"]}"
        )
        #expect(router.pendingCrashReport != nil)

        router.snoozePendingCrashSheet()
        #expect(router.pendingCrashReport == nil)
    }

    @MainActor
    @Test("takePendingQuickAskPrompt and takePendingChatAutoPrompt consume once")
    func pendingPromptsConsumeOnce() {
        let router = FDBAppShellRouter()
        router.pendingQuickAskPrompt = "汇总今日审批"
        #expect(router.takePendingQuickAskPrompt() == "汇总今日审批")
        #expect(router.takePendingQuickAskPrompt() == nil)

        router.pendingChatAutoPrompt = PendingChatAutoPrompt(
            conversationID: "conv_1",
            prompt: "检查指标"
        )
        #expect(router.takePendingChatAutoPrompt(for: "conv_other") == nil)
        #expect(router.takePendingChatAutoPrompt(for: "conv_1") == "检查指标")
        #expect(router.takePendingChatAutoPrompt(for: "conv_1") == nil)
    }
}
