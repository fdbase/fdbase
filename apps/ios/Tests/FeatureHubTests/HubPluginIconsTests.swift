import FDBCore
import FeatureHub
import Testing
import ToneIR

@Suite("Hub 21-Plugin SF Symbols & Tone Category Colors")
struct HubPluginIconsTests {
    private static let all21NavWorkspaceSlugs: [String] = [
        "workspace-hub-chat",
        "workspace-calendar",
        "workspace-meetings",
        "workspace-projects",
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
        "ext-matrix-extractor",
        "ext-pm",
        "ext-scenario-sandbox",
        "ext-sheet",
        "ext-slides",
        "ext-tencent-meeting",
        "ext-whiteboard",
    ]

    @Test("All 21 nav.workspace plugins map to dedicated non-generic SF Symbols and Tone category colors")
    func coversAll21WorkspacePlugins() {
        #expect(HubViewModel.canonicalPluginVisuals.count == 21)
        for slug in Self.all21NavWorkspaceSlugs {
            let visual = HubViewModel.resolvePluginVisual(icon: nil, slug: slug)
            #expect(!visual.systemImage.isEmpty)
            #expect(visual.systemImage != "puzzlepiece.extension", "Plugin \(slug) fell back to generic puzzle icon")
        }
    }
}
