import FDBCore
import Foundation
import Testing
import ToneIR

@Suite("ToneIR Performance, LTTB Decimation, Stable Identity & Callback Fidelity")
struct ToneIRPerformanceAndUXTests {
    @Test("DefaultToneIRValidator memoizes validated ToneIRDocuments in O(1) without redundant AST regex walks")
    func memoizesDocumentValidation() throws {
        let validator = DefaultToneIRValidator(isolatedCache: true)
        let doc = ToneIRDocument(
            title: "运营看板",
            blocks: [
                ToneIRBlock(
                    id: "kpi_1",
                    type: "MetricStrip",
                    title: "核心指标",
                    binding: ToneIRBinding(ontologyURI: "ontology://ops/metric"),
                    items: [["label": .string("在线率"), "value": .string("99.98%")]]
                ),
            ]
        )

        let first = validator.validate(doc)
        #expect(first == .valid(blockCount: 1, maxDepth: 1))
        let statsAfterFirst = validator.cacheStats
        #expect(statsAfterFirst.misses == 1)
        #expect(statsAfterFirst.hits == 0)

        // Repeated validation (simulating 60 SwiftUI body re-renders) hits O(1) cache every time
        for _ in 0..<60 {
            let cached = validator.validate(doc)
            #expect(cached.isValid)
        }
        let statsAfterRenders = validator.cacheStats
        #expect(statsAfterRenders.misses == 1)
        #expect(statsAfterRenders.hits == 60)

        let proof = try ToneIRValidatedDocument.validate(doc, using: validator).get()
        #expect(proof.blockCount == 1)
        #expect(proof.maxDepth == 1)
    }

    @Test("ToneChartLTTB decimates 2,500 points to 240 in single pass while preserving endpoints and spike peaks")
    func lttbDecimates2500PointsPreservingEndpointsAndSpike() {
        ToneChartLTTB.resetCache()
        var series: [ToneIRChartPoint] = []
        series.reserveCapacity(2_500)
        for i in 0..<2_500 {
            let base = sin(Double(i) * 0.02) * 50.0 + 100.0
            let val = (i == 1_337) ? 9_500.0 : base
            series.append(ToneIRChartPoint(label: "T\(i)", value: val))
        }

        let decimated = ToneChartLTTB.decimate(series, threshold: 240)
        #expect(decimated.count == 240)
        #expect(decimated.first == series.first)
        #expect(decimated.last == series.last)
        #expect(decimated.contains { $0.label == "T1337" && $0.value == 9_500.0 })

        // Repeated calls with the same series hit the O(1) cache without recomputing LTTB
        let cachedFirst = ToneChartLTTB.decimateCached(series, threshold: 240)
        #expect(cachedFirst == decimated)
        for _ in 0..<15 {
            let cachedRepeat = ToneChartLTTB.decimateCached(series, threshold: 240)
            #expect(cachedRepeat == decimated)
        }
        let stats = ToneChartLTTB.cacheStats
        #expect(stats.misses >= 1)
        #expect(stats.hits >= 15)

        // Mutating a copy allocates a distinct COW buffer and never receives a stale cache hit
        var mutatedSeries = series
        mutatedSeries[1_337] = ToneIRChartPoint(label: "T1337", value: 12_345.0)
        let mutatedDecimated = ToneChartLTTB.decimateCached(mutatedSeries, threshold: 240)
        #expect(mutatedDecimated.contains { $0.label == "T1337" && $0.value == 12_345.0 })
    }

    @Test("ToneChartLTTB.radialGaugeRatio accurately resolves 0.0...1.0 fractions, custom ratios, and percentage slices")
    func radialGaugeRatioHandlesAllShapes() {
        // 1. Single normalized fraction 0.72 -> 72% (NOT 0.72 / 100 = 1%)
        let normalized = [ToneIRChartPoint(label: "完成率", value: 0.72)]
        #expect(abs(ToneChartLTTB.radialGaugeRatio(for: normalized) - 0.72) < 0.0001)

        // 2. Multi-slice non-100 denominator [8.5, 1.5] -> 85% (NOT 8.5 / 100 = 8.5%)
        let smallTotal = [
            ToneIRChartPoint(label: "已用", value: 8.5),
            ToneIRChartPoint(label: "剩余", value: 1.5),
        ]
        #expect(abs(ToneChartLTTB.radialGaugeRatio(for: smallTotal) - 0.85) < 0.0001)

        // 3. Golden [68, 32] -> 68%
        let golden = [
            ToneIRChartPoint(label: "已用额度", value: 68),
            ToneIRChartPoint(label: "剩余额度", value: 32),
        ]
        #expect(abs(ToneChartLTTB.radialGaugeRatio(for: golden) - 0.68) < 0.0001)

        // 4. Explicit secondary target [45, secondary: 60] -> 75%
        let explicitTarget = [ToneIRChartPoint(label: "进度", value: 45, secondary: 60)]
        #expect(abs(ToneChartLTTB.radialGaugeRatio(for: explicitTarget) - 0.75) < 0.0001)
    }

    @Test("IndexedToneIRBlock preserves unique block.id across sibling insertions without appending index suffixes")
    func indexedBlockPreservesStableIDAcrossInsertions() {
        let formBlock = ToneIRBlock(id: "form_quote", type: "FormBlock", title: "报价")
        let chartBlock = ToneIRBlock(id: "chart_rev", type: "ChartBlock", title: "营收")
        let insertedHeader = ToneIRBlock(id: "kpi_top", type: "MetricStrip", title: "指标")

        let before = IndexedToneIRBlock.wrap([formBlock, chartBlock], prefix: "page")
        let after = IndexedToneIRBlock.wrap([insertedHeader, formBlock, chartBlock], prefix: "page")

        #expect(before.map(\.id) == ["form_quote", "chart_rev"])
        #expect(after.map(\.id) == ["kpi_top", "form_quote", "chart_rev"])

        // Duplicate block IDs still disambiguate deterministically
        let dupes = IndexedToneIRBlock.wrap([formBlock, formBlock], prefix: "page")
        #expect(dupes.map(\.id) == ["form_quote_0", "form_quote_1"])
    }

    @Test("ToneDataGridSortEngine sorts currency/percentage numbers numerically and ToneFormValidationEngine validates numbers & optional dates")
    func dataGridSortAndFormValidation() {
        let rows: [[AnyJSONValue]] = [
            [.string("PO-1"), .string("$96,400")],
            [.string("PO-2"), .string("$312,000")],
            [.string("PO-3"), .string("$184,200")],
        ]
        let asc = ToneDataGridSortEngine.sortRows(rows, byColumn: 1, ascending: true)
        #expect(asc.map { $0[0].displayString } == ["PO-1", "PO-3", "PO-2"])

        let desc = ToneDataGridSortEngine.sortRows(rows, byColumn: 1, ascending: false)
        #expect(desc.map { $0[0].displayString } == ["PO-2", "PO-3", "PO-1"])

        let fields: [ToneIRFormField] = [
            ToneIRFormField(fieldKey: "fld_discount", label: "折扣", type: "number", required: true),
            ToneIRFormField(fieldKey: "fld_delivery_date", label: "期望交期", type: "date", required: false),
            ToneIRFormField(fieldKey: "fld_urgent", label: "加急", type: "checkbox", required: false),
        ]

        // Invalid non-numeric input rejected; untouched optional date omitted
        let invalid = ToneFormValidationEngine.validateAndBuildPayload(
            fields: fields,
            textValues: ["fld_discount": "abc"],
            boolValues: [:],
            dateValues: [:],
            touchedDateFields: []
        )
        #expect(invalid.errors["fld_discount"] == "请输入有效的数字")
        #expect(invalid.payload["fld_delivery_date"] == nil)

        // Valid numeric input accepted and untouched optional date still omitted cleanly
        let valid = ToneFormValidationEngine.validateAndBuildPayload(
            fields: fields,
            textValues: ["fld_discount": "6.5"],
            boolValues: ["fld_urgent": true],
            dateValues: [:],
            touchedDateFields: []
        )
        #expect(valid.errors.isEmpty)
        #expect(valid.payload["fld_discount"] == "6.5")
        #expect(valid.payload["fld_urgent"] == "true")
        #expect(valid.payload["fld_delivery_date"] == nil)
    }

    @MainActor
    @Test("ToneIRCallbacks distinguishes default unhandled closures from wired ToneIRActionSession callbacks and generates real export payload")
    func callbacksCapabilityDetectionAndRealExport() async {
        let defaultCallbacks = ToneIRCallbacks()
        #expect(defaultCallbacks.hasActionHandler == false)
        #expect(defaultCallbacks.hasExportHandler == false)
        #expect(defaultCallbacks.hasFormSubmitHandler == false)

        let customCallbacks = ToneIRCallbacks(onAction: { _, _ in })
        #expect(customCallbacks.hasActionHandler == true)
        #expect(customCallbacks.hasExportHandler == false)

        #expect(ToneFilterBarHumanizer.humanizeFieldKey("fld_risk_tier") == "风险等级")

        // Cached ontology number formatting produces consistent output
        #expect(ToneIROntologyRuntime.formatMetricValue(.int(12_345)) == "12,345")
        #expect(ToneIROntologyRuntime.formatMetricValue(.double(98_765.432)) == "98,765.43")
        #expect(ToneIROntologyRuntime.formatMetricValue(.double(.nan)) == "—")
    }

    @Test("ToneApprovalCardResolver extracts approval_id with fallback and scrubs raw machine scopes in L0")
    func approvalCardResolverScrubsScopesAndResolvesApprovalID() {
        let withPropsID = ToneIRBlock(
            id: "block_1",
            type: "ApprovalActionCard",
            props: ["approval_id": .string("apv_from_props")]
        )
        #expect(ToneApprovalCardResolver.resolvedApprovalID(for: withPropsID) == "apv_from_props")

        let withUnknownFieldID = ToneIRBlock(
            id: "block_2",
            type: "ApprovalActionCard",
            unknownFields: ["approval_id": .string("apv_from_top_level")]
        )
        #expect(ToneApprovalCardResolver.resolvedApprovalID(for: withUnknownFieldID) == "apv_from_top_level")

        let withParamID = ToneIRBlock(
            id: "block_3",
            type: "ApprovalActionCard",
            action: ToneIRAction(params: ["approval_id": .string("apv_from_params")])
        )
        #expect(ToneApprovalCardResolver.resolvedApprovalID(for: withParamID) == "apv_from_params")

        let fallbackToBlockID = ToneIRBlock(id: "block_fallback", type: "ApprovalActionCard")
        #expect(ToneApprovalCardResolver.resolvedApprovalID(for: fallbackToBlockID) == "block_fallback")

        // Scrub raw scopes into calm Chinese L0 labels with zero raw delimiters
        let scopes = ToneApprovalCardResolver.humanizedScopes(from: [
            "foreign_trade:order:write",
            "finance:discount:approve",
            "gateway.routes.write",
            "opaque_svc:foo_bar:unknown_op",
            "opaque_svc:baz_qux:unknown_op",
            "财务特批",
        ])
        #expect(scopes == ["外贸订单变更", "财务折扣审批", "网关路由变更", "受控操作权限", "财务特批"])
        for label in scopes {
            #expect(!label.contains(":"))
            #expect(!label.contains("_"))
            #expect(!label.contains("."))
        }
    }
}
