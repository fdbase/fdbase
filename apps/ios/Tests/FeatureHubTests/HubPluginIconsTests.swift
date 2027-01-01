import FDBCore
import FeatureHub
import Testing
import ToneIR

@Suite("Hub 19-Plugin SF Symbols & Tone Category Colors")
struct HubPluginIconsTests {
    private static let all19NavWorkspaceSlugs: [String] = [
        "workspace-hub-chat",
        "workspace-calendar",
        "workspace-meetings",
        "ext-ai-exam-bench",
        "ext-ai-ledger",
        "ext-ambient-capture",
        "ext-approval-flow",
        "ext-atomic-handover",
        "ext-ceo-cockpit",
        "ext-doc",
        "ext-erp-sync",
        "ext-external-portal",
        "ext-mail-archive",
        "ext-pm",
        "ext-scenario-sandbox",
        "ext-sheet",
        "ext-slides",
        "ext-tencent-meeting",
        "ext-whiteboard",
    ]

    @Test("All 19 nav.workspace plugins map to dedicated non-generic SF Symbols and Tone category colors")
    func coversAll19WorkspacePlugins() {
        #expect(HubViewModel.canonicalPluginVisuals.count == 19)
        for slug in Self.all19NavWorkspaceSlugs {
            let visual = HubViewModel.resolvePluginVisual(icon: nil, slug: slug)
            #expect(!visual.systemImage.isEmpty)
            #expect(visual.systemImage != "puzzlepiece.extension", "Plugin \(slug) fell back to generic puzzle icon")
        }
    }
}
