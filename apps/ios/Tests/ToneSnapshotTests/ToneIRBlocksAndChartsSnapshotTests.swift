import FDBCore
import Foundation
import SwiftUI
import Testing
import ToneIR
import ToneUI

@Suite("ToneIR 14 Blocks + 9 Charts Snapshot Regression (iPhone 17: Light, Dark & Accessibility XXL)")
struct ToneIRBlocksAndChartsSnapshotTests {
    private static func loadGoldenJSON() throws -> [String: AnyJSONValue] {
        let thisFile = URL(fileURLWithPath: #filePath)
        let repoRoot = thisFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let goldenURL = repoRoot
            .appendingPathComponent("contracts")
            .appendingPathComponent("tone-ir-golden.json")
        let data = try Data(contentsOf: goldenURL)
        let root = try JSONDecoder().decode(AnyJSONValue.self, from: data)
        guard case let .object(dict) = root else {
            throw NSError(domain: "ToneIRBlocksAndChartsSnapshotTests", code: 1)
        }
        return dict
    }

    private static func loadGoldenDocument(named targetName: String) throws -> ToneIRDocument {
        let root = try loadGoldenJSON()
        let docs = try #require(root["golden_documents"]?.arrayValue)
        let entry = try #require(
            docs.first { $0.objectValue?["name"]?.stringValue == targetName }?.objectValue
        )
        let docVal = try #require(entry["doc"])
        let docData = try JSONEncoder().encode(docVal)
        let parsed = DefaultToneIRValidator.shared.parseAndValidate(docData)
        guard case let .valid(document, _, _) = parsed else {
            throw NSError(domain: "ToneIRBlocksAndChartsSnapshotTests", code: 2)
        }
        return document
    }

    private static func collectRepresentativeBlocks(from document: ToneIRDocument) -> [ToneIRBlockType: ToneIRBlock] {
        var found: [ToneIRBlockType: ToneIRBlock] = [:]
        func visit(_ block: ToneIRBlock) {
            if let bt = block.blockType, found[bt] == nil {
                // Keep snapshot of layout containers compact and deterministic by taking
                // shallow children where needed while preserving full golden content.
                found[bt] = block
            }
            for child in block.children {
                visit(child)
            }
        }
        for top in document.topLevelBlocks {
            visit(top)
        }
        return found
    }

    @MainActor
    @Test("All 14 canonical L1 Tone IR blocks + mobile fallback card match committed baselines across Light, Dark & Accessibility XXL")
    func verifiesAll14ToneIRBlocks() throws {
        let workbenchDoc = try Self.loadGoldenDocument(named: "all_14_blocks_trade_ops_workbench")
        let blocksByType = Self.collectRepresentativeBlocks(from: workbenchDoc)

        // Guarantee 100% coverage of all 14 canonical v1 L1 Tone IR block kinds
        #expect(Set(blocksByType.keys) == Set(ToneIRBlockType.v1CoreCases))
        #expect(blocksByType.count == 14)

        var allRecords: [ToneSnapshotRecord] = []

        for blockType in ToneIRBlockType.v1CoreCases {
            let block = try #require(blocksByType[blockType])
            let fixtureName = "tone_ir_block_\(blockType.rawValue.lowercased())"
            var perTrait: [ToneSnapshotTrait: ToneSnapshotRecord] = [:]

            for trait in ToneSnapshotTrait.allCases {
                let record = try ToneSnapshotEngine.capture(name: fixtureName, trait: trait) {
                    ToneIRBlockView(block: block)
                }
                perTrait[trait] = record
                allRecords.append(record)
            }

            ToneSnapshotEngine.assertTraitMatrixCoherence(
                name: fixtureName,
                recordsByTrait: perTrait,
                expectA11yHeightGrowth: true
            )
        }

        // Also snapshot ui-manifest L2 iframe mobile degradation summary card
        let fallbackSlot = UIManifestSlot(
            id: "office-wopi-editor",
            slot: "space.previewTab",
            extensionID: "plugin-wopi-office",
            title: "Office Online Editor",
            titleZh: "在线表格编辑",
            renderTier: "l2_iframe",
            entryURL: "/api/v1/ext/plugin-wopi-office/ui/editor.html",
            meta: UIManifestSlotMeta(
                platforms: ["web", "desktop"],
                mobileFallback: MobileFallbackPolicy(
                    mode: .summaryCard,
                    titleZh: "复杂电子表格编辑仅支持桌面端或网页端",
                    hintZh: "当前可在移动端查看只读预览，或跳转桌面端继续编辑。",
                    actionLabelZh: "在浏览器中打开"
                )
            )
        )
        var fallbackPerTrait: [ToneSnapshotTrait: ToneSnapshotRecord] = [:]
        for trait in ToneSnapshotTrait.allCases {
            let record = try ToneSnapshotEngine.capture(name: "tone_ir_mobile_fallback_card", trait: trait) {
                ToneIRSlotView(slot: fallbackSlot, locale: .zh)
            }
            fallbackPerTrait[trait] = record
            allRecords.append(record)
        }
        ToneSnapshotEngine.assertTraitMatrixCoherence(
            name: "tone_ir_mobile_fallback_card",
            recordsByTrait: fallbackPerTrait,
            expectA11yHeightGrowth: true
        )

        try ToneSnapshotEngine.verifySuite(
            suiteFileName: "tone-ir-blocks.snapshots.json",
            records: allRecords
        )
    }

    @MainActor
    @Test("All 9 canonical Tone IR chart types match committed baselines across Light, Dark & Accessibility XXL")
    func verifiesAll9ToneIRCharts() throws {
        let chartsDoc = try Self.loadGoldenDocument(named: "all_9_chart_types_analytics_gallery")
        var chartsByType: [ToneIRChartType: ToneIRBlock] = [:]
        for block in chartsDoc.topLevelBlocks {
            if let ct = block.chart?.resolvedChartType {
                chartsByType[ct] = block
            }
        }

        // Guarantee 100% coverage of all 9 canonical Tone IR chart kinds
        #expect(Set(chartsByType.keys) == Set(ToneIRChartType.allCases))
        #expect(chartsByType.count == 9)

        var allRecords: [ToneSnapshotRecord] = []

        for chartType in ToneIRChartType.allCases {
            let chartBlock = try #require(chartsByType[chartType])
            let fixtureName = "tone_ir_chart_\(chartType.rawValue.lowercased())"
            var perTrait: [ToneSnapshotTrait: ToneSnapshotRecord] = [:]

            for trait in ToneSnapshotTrait.allCases {
                let record = try ToneSnapshotEngine.capture(name: fixtureName, trait: trait) {
                    ToneIRBlockView(block: chartBlock)
                }
                perTrait[trait] = record
                allRecords.append(record)
            }

            ToneSnapshotEngine.assertTraitMatrixCoherence(
                name: fixtureName,
                recordsByTrait: perTrait,
                expectA11yHeightGrowth: false
            )
        }

        try ToneSnapshotEngine.verifySuite(
            suiteFileName: "tone-ir-charts.snapshots.json",
            records: allRecords
        )
    }
}
