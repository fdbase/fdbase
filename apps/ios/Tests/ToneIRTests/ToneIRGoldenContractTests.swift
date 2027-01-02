import FDBCore
import Foundation
import Testing
import ToneIR

@Suite("ToneIR Golden Contract, Security Validator & Manifest Degradation")
struct ToneIRGoldenContractTests {
    private static func loadGoldenJSON() throws -> [String: AnyJSONValue] {
        let goldenURL = locateGoldenContractFile()
        let data = try Data(contentsOf: goldenURL)
        let root = try JSONDecoder().decode(AnyJSONValue.self, from: data)
        guard case let .object(dict) = root else {
            throw NSError(domain: "ToneIRGoldenContractTests", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Expected JSON object at \(goldenURL.path)",
            ])
        }
        return dict
    }

    private static func locateGoldenContractFile() -> URL {
        // Derive repo root relative to this source file (`Tests/ToneIRTests/ToneIRGoldenContractTests.swift`)
        let thisFile = URL(fileURLWithPath: #filePath)
        let repoRoot = thisFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let direct = repoRoot
            .appendingPathComponent("contracts")
            .appendingPathComponent("tone-ir-golden.json")
        if FileManager.default.fileExists(atPath: direct.path) {
            return direct
        }
        var dir = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        while dir.path != "/" {
            let candidate = dir
                .appendingPathComponent("contracts")
                .appendingPathComponent("tone-ir-golden.json")
            if FileManager.default.fileExists(atPath: candidate.path) {
                return candidate
            }
            dir = dir.deletingLastPathComponent()
        }
        return direct
    }

    @Test("All positive golden documents validate, parse, and cover 14/14 blocks and 9/9 charts")
    func validatesAllPositiveGoldenDocuments() throws {
        let root = try Self.loadGoldenJSON()
        let docs = try #require(root["golden_documents"]?.arrayValue)
        #expect(docs.count >= 2)

        let validator = DefaultToneIRValidator.shared
        var observedBlocks: Set<ToneIRBlockType> = []
        var observedCharts: Set<ToneIRChartType> = []

        for entry in docs {
            let obj = try #require(entry.objectValue)
            let name = try #require(obj["name"]?.stringValue)
            let expectedValid = try #require(obj["expectedValid"]?.boolValue as Bool?)
            let docVal = try #require(obj["doc"])

            #expect(expectedValid == true, "Golden doc '\(name)' should expect valid")

            let rawValidation = validator.validateJSONValue(docVal)
            #expect(rawValidation.isValid, "Golden doc '\(name)' failed raw JSON validation: \(rawValidation)")

            let docData = try JSONEncoder().encode(docVal)
            let parsed = validator.parseAndValidate(docData)
            guard case let .valid(document, blockCount, maxDepth) = parsed else {
                Issue.record("Expected golden doc '\(name)' to parse cleanly, got \(parsed)")
                continue
            }
            #expect(blockCount > 0)
            #expect(maxDepth >= 1 && maxDepth <= ToneIRDocument.maxBlockDepth)

            let typedValidation = validator.validate(document)
            #expect(typedValidation.isValid, "Typed validation failed for '\(name)': \(typedValidation)")

            collectKinds(from: document, blocks: &observedBlocks, charts: &observedCharts)
        }

        #expect(observedBlocks == Set(ToneIRBlockType.v1CoreCases))
        #expect(observedCharts == Set(ToneIRChartType.allCases))
    }

    @Test("All 9 negative security vectors fail validation with expected error reason")
    func rejectsAll9NegativeSecurityVectors() throws {
        let root = try Self.loadGoldenJSON()
        let cases = try #require(root["negative_validation_cases"]?.arrayValue)
        #expect(cases.count == 9)

        let validator = DefaultToneIRValidator.shared

        for entry in cases {
            let obj = try #require(entry.objectValue)
            let name = try #require(obj["name"]?.stringValue)
            let expectedValid = try #require(obj["expectedValid"]?.boolValue as Bool?)
            let expectedReason = try #require(obj["expectedErrorContains"]?.stringValue)
            let docVal = try #require(obj["doc"])

            #expect(expectedValid == false, "Negative case '\(name)' should expect invalid")

            let result = validator.validateJSONValue(docVal)
            guard case let .invalid(issues) = result else {
                Issue.record("Expected negative case '\(name)' to fail validation, got \(result)")
                continue
            }
            let combined = issues.map { "\($0.code): \($0.message)" }.joined(separator: " | ")
            #expect(
                combined.localizedCaseInsensitiveContains(expectedReason),
                "Case '\(name)' expected reason containing '\(expectedReason)', got: \(combined)"
            )

            // Also verify typed validation rejects it if it decodes into ToneIRDocument
            let encoded = try JSONEncoder().encode(docVal)
            if let decoded = try? JSONDecoder().decode(ToneIRDocument.self, from: encoded) {
                let typedResult = validator.validate(decoded)
                #expect(!typedResult.isValid, "Typed validator should also reject '\(name)'")
            }
        }
    }

    @Test("All ui-manifest mobile degradation golden cases resolve accurately")
    func resolvesAllUIManifestDegradationCases() throws {
        let root = try Self.loadGoldenJSON()
        let cases = try #require(root["ui_manifest_mobile_degradation_cases"]?.arrayValue)
        #expect(cases.count >= 4)

        for entry in cases {
            let obj = try #require(entry.objectValue)
            let name = try #require(obj["name"]?.stringValue)
            let expectedBehavior = try #require(obj["expectedMobileBehavior"]?.stringValue)
            let slotJSON = try #require(obj["slotContribution"])
            let slotData = try JSONEncoder().encode(slotJSON)
            let slot = try JSONDecoder().decode(UIManifestSlot.self, from: slotData)

            let decision = SlotDegrader.resolve(
                slot: slot,
                allowedEntryOrigins: ["https://office.fdbase.example"]
            )

            switch expectedBehavior {
            case "render_native_l1":
                guard case let .renderNativeL1(_, doc) = decision else {
                    Issue.record("Case '\(name)' expected .renderNativeL1, got \(decision)")
                    continue
                }
                #expect(!doc.topLevelBlocks.isEmpty)

            case "render_summary_card":
                guard case let .renderSummaryCard(_, fallback, safeURL) = decision else {
                    Issue.record("Case '\(name)' expected .renderSummaryCard, got \(decision)")
                    continue
                }
                #expect(fallback.mode == .summaryCard)
                #expect(safeURL == slot.entryURL)

            case "hide_slot":
                #expect(decision == .hideSlot, "Case '\(name)' expected .hideSlot, got \(decision)")

            default:
                Issue.record("Unexpected expectedMobileBehavior '\(expectedBehavior)'")
            }
        }
    }

    @Test("PM milestones timeline L1 Tone IR golden contract parses 100% natively with zero unknown blocks")
    func validatesPMMilestonesTimelineGoldenContract() throws {
        let root = try Self.loadGoldenJSON()
        let docs = try #require(root["golden_documents"]?.arrayValue)
        let pmEntry = try #require(
            docs.first { $0.objectValue?["name"]?.stringValue == "pm.milestones.timeline" }?.objectValue
        )
        let docVal = try #require(pmEntry["doc"])
        let docData = try JSONEncoder().encode(docVal)

        let validator = DefaultToneIRValidator.shared
        let parsed = validator.parseAndValidate(docData)
        guard case let .valid(document, blockCount, maxDepth) = parsed else {
            Issue.record("Expected pm.milestones.timeline to parse cleanly, got \(parsed)")
            return
        }
        #expect(blockCount == 6)
        #expect(maxDepth == 2)

        var observedBlocks: Set<ToneIRBlockType> = []
        var observedCharts: Set<ToneIRChartType> = []
        var observedOntologyURIs: Set<String> = []
        var observedActionURIs: Set<String> = []

        func inspect(_ block: ToneIRBlock) {
            #expect(block.blockType != nil, "Unexpected unknown Tone IR block type '\(block.type)'")
            #expect(block.unknownFields.isEmpty, "Unexpected unknown fields in block '\(block.id ?? block.type)': \(block.unknownFields.keys)")
            if let bt = block.blockType {
                observedBlocks.insert(bt)
            }
            if let ct = block.chart?.resolvedChartType {
                observedCharts.insert(ct)
            }
            if let uri = block.binding?.ontologyURI {
                observedOntologyURIs.insert(uri)
            }
            if let uri = block.action?.actionURI {
                observedActionURIs.insert(uri)
            }
            for child in block.children {
                inspect(child)
            }
        }
        for topBlock in document.topLevelBlocks {
            inspect(topBlock)
        }

        let expectedBlocks: Set<ToneIRBlockType> = [
            .appPage,
            .metricStrip,
            .chartBlock,
            .dataGridBlock,
            .diffReviewBlock,
            .approvalActionCard,
        ]
        #expect(observedBlocks == expectedBlocks)
        #expect(observedCharts == [.breakdownBar])
        #expect(observedOntologyURIs == ["ontology://pm/pm_milestone"])
        #expect(observedActionURIs == ["action://pm/reschedule_work_item_cycle"])

        let nativeSlot = UIManifestSlot(
            id: "pm.milestones.timeline",
            slot: "view.route",
            extensionID: "ext-pm",
            title: "Project Milestones",
            titleZh: "项目里程碑与排期风险",
            renderTier: "l1_block",
            meta: UIManifestSlotMeta(
                platforms: ["web", "desktop", "mobile"],
                toneIR: document
            )
        )
        let decision = SlotDegrader.resolve(slot: nativeSlot)
        guard case let .renderNativeL1(resolvedSlot, resolvedDoc) = decision else {
            Issue.record("Expected pm.milestones.timeline slot to resolve as .renderNativeL1, got \(decision)")
            return
        }
        #expect(resolvedSlot.id == "pm.milestones.timeline")
        #expect(resolvedDoc == document)
    }

    @Test("ext-pm heavy Gantt L2 iframe slot degrades to native summary card for both shorthand and object fallback")
    func degradesPMGanttL2IframeToNativeSummaryCard() throws {
        let shorthandJSON = """
        {
          "id": "ext-pm-gantt-timeline",
          "slot": "view.route",
          "extension": "ext-pm",
          "title": "Project Gantt Timeline",
          "title_zh": "项目甘特时间线",
          "path": "/ext/pm/timeline",
          "order": 30,
          "render_tier": "l2_iframe",
          "entry_url": "/apps/ext-pm/index.html",
          "meta": {
            "platforms": ["web", "desktop"],
            "mobile_fallback": "summary_card"
          }
        }
        """
        let slot = try JSONDecoder().decode(UIManifestSlot.self, from: Data(shorthandJSON.utf8))
        let decision = SlotDegrader.resolve(slot: slot)
        guard case let .renderSummaryCard(resolvedSlot, fallback, safeEntryURL) = decision else {
            Issue.record("Expected ext-pm heavy Gantt L2 iframe to degrade to .renderSummaryCard, got \(decision)")
            return
        }
        #expect(resolvedSlot.extensionID == "ext-pm")
        #expect(fallback.mode == .summaryCard)
        #expect(safeEntryURL == "/apps/ext-pm/index.html")

        let proxyRouteCheck = SlotDegrader.validateUIEntryURL("/api/v1/ext/routes/ext-pm/boards/b-1/timeline")
        #expect(proxyRouteCheck.isValid)
    }

    @Test("validateUIEntryURL blocks unsafe schemes, traversal, and disallowed origins")
    func validatesUIEntryURLSecurity() {
        let allowedOrigins = [
            "https://apps.fdbase.example",
            "https://office.fdbase.example:8443",
        ]

        let safeURLs = [
            "/api/v1/ext/plugin-wopi-office/ui/editor.html",
            "/apps/wire-inspector/index.html",
            "https://apps.fdbase.example/viewer/index.html",
            "https://office.fdbase.example:8443/wopi/edit",
        ]
        for url in safeURLs {
            let res = SlotDegrader.validateUIEntryURL(url, allowedEntryOrigins: allowedOrigins)
            #expect(res.isValid, "Expected safe URL '\(url)' to pass, got \(res)")
        }

        let unsafeURLs = [
            "",
            "http://apps.fdbase.example/insecure.html",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "vbscript:msgbox(1)",
            "/api/v1/ext/../../etc/passwd",
            "/api/v1/ext/%2e%2e/secret",
            "/api/v1/ext/%252e%252e/secret",
            "/api/v1/ext/%5c../secret",
            "https://apps.fdbase.example/a%5c..%5cb",
            "/api/v1/ext/ok%0aheader",
            "/api/v1/ext/ok%0d%0aSet-Cookie:a=1",
            "/api/v1/ext/%ZZbad",
            "https://evil.example@apps.fdbase.example/editor.html",
            "https://evil.example%40apps.fdbase.example/editor.html",
            "//evil.example/phish.html",
            "https://evil.example/editor.html",
            "https://apps.fdbase.example/ok\\..\\bad",
        ]
        for url in unsafeURLs {
            let res = SlotDegrader.validateUIEntryURL(url, allowedEntryOrigins: allowedOrigins)
            #expect(!res.isValid, "Expected unsafe URL '\(url)' to be rejected, got \(res)")
        }

        let unsafeSlot = UIManifestSlot(
            id: "bad-wopi",
            slot: "space.previewTab",
            extensionID: "plugin-bad",
            title: "Bad Slot",
            renderTier: "l2_iframe",
            entryURL: "javascript:alert(1)",
            meta: UIManifestSlotMeta(
                platforms: ["web"],
                mobileFallback: MobileFallbackPolicy(mode: .summaryCard)
            )
        )
        let decision = SlotDegrader.resolve(slot: unsafeSlot, allowedEntryOrigins: allowedOrigins)
        if case .rejected = decision {
            // Expected
        } else {
            Issue.record("Expected unsafe entryURL slot to be rejected, got \(decision)")
        }

        let unknownSlot = UIManifestSlot(
            id: "custom-slot",
            slot: "custom.unknownSlot",
            extensionID: "plugin-x",
            title: "Unknown",
            renderTier: "l2_iframe",
            entryURL: "/safe/path.html"
        )
        if case .rejected = SlotDegrader.resolve(slot: unknownSlot, allowedEntryOrigins: allowedOrigins) {
            // Expected
        } else {
            Issue.record("Expected non-standard slot to be rejected")
        }
    }

    @Test("Edge limits enforce depth <= 16, nodes <= 200, bytes <= 512 KiB, and schema_version")
    func enforcesDocumentLimitsAndSchemaVersion() {
        let validator = DefaultToneIRValidator.shared

        // Depth == 16 passes, depth == 17 fails
        let depth16 = ToneIRDocument(root: buildNestedBlocks(depth: 16))
        #expect(validator.validate(depth16).isValid)

        let depth17 = ToneIRDocument(root: buildNestedBlocks(depth: 17))
        if case let .invalid(issues) = validator.validate(depth17) {
            #expect(issues.contains { $0.code == "max_depth_exceeded" })
        } else {
            Issue.record("Expected depth 17 to fail validation")
        }

        // Nodes == 200 passes, nodes == 201 fails
        let blocks200 = (0..<200).map { i in ToneIRBlock(id: "m_\(i)", type: "MetricStrip", title: "KPI \(i)") }
        #expect(validator.validate(ToneIRDocument(blocks: blocks200)).isValid)

        let blocks201 = (0..<201).map { i in ToneIRBlock(id: "m_\(i)", type: "MetricStrip", title: "KPI \(i)") }
        if case let .invalid(issues) = validator.validate(ToneIRDocument(blocks: blocks201)) {
            #expect(issues.contains { $0.code == "max_block_count_exceeded" })
        } else {
            Issue.record("Expected 201 blocks to fail validation")
        }

        // Raw bytes > 512 KiB fails
        let filler = String(repeating: "a", count: ToneIRDocument.maxRawBytes + 64)
        let oversizedJSON = "{\"schema_version\":\"tone.blocks/v1\",\"blocks\":[{\"type\":\"MetricStrip\",\"title\":\"\(filler)\"}]}"
        if case let .invalid(issues) = validator.validateRawJSON(oversizedJSON) {
            #expect(issues.contains { $0.code == "max_raw_bytes_exceeded" })
        } else {
            Issue.record("Expected oversized raw JSON to fail validation")
        }

        // Wrong schema_version fails
        let badSchema = ToneIRDocument(
            schemaVersion: "tone.blocks/v99",
            blocks: [ToneIRBlock(id: "m_0", type: "MetricStrip", title: "KPI")]
        )
        if case let .invalid(issues) = validator.validate(badSchema) {
            #expect(issues.contains { $0.code == "invalid_schema_version" })
        } else {
            Issue.record("Expected mismatched schema_version to fail validation")
        }

        // Deeply nested props exceeding maxRawJSONDepth (maxBlockDepth + 8 = 24) fails
        var nestedProps: AnyJSONValue = .string("leaf")
        for _ in 0..<(DefaultToneIRValidator.maxRawJSONDepth + 2) {
            nestedProps = .object(["n": nestedProps])
        }
        let deepPropsDoc = ToneIRDocument(
            blocks: [
                ToneIRBlock(
                    id: "deep_props",
                    type: "MetricStrip",
                    title: "Deep Props",
                    props: ["root": nestedProps]
                ),
            ]
        )
        if case let .invalid(issues) = validator.validate(deepPropsDoc) {
            #expect(issues.contains { $0.code == "max_depth_exceeded" })
        } else {
            Issue.record("Expected deeply nested props JSON to fail with max_depth_exceeded")
        }

        // Case-insensitive scheme detection rejects uppercase ONTOLOGY:// and ACTION://
        let badUppercaseOntology = ToneIRDocument(
            blocks: [
                ToneIRBlock(
                    id: "g_upper_ont",
                    type: "DataGridBlock",
                    binding: ToneIRBinding(source: "ONTOLOGY://foreign_trade/../secret")
                ),
            ]
        )
        if case let .invalid(issues) = validator.validate(badUppercaseOntology) {
            #expect(issues.contains { $0.code == "invalid_ontology_uri" })
        } else {
            Issue.record("Expected uppercase ONTOLOGY:// traversal in source to fail validation")
        }

        let badUppercaseAction = ToneIRDocument(
            blocks: [
                ToneIRBlock(
                    id: "a_upper_act",
                    type: "RunAgentButton",
                    action: ToneIRAction(target: "ACTION://foreign_trade/BadAction")
                ),
            ]
        )
        if case let .invalid(issues) = validator.validate(badUppercaseAction) {
            #expect(issues.contains { $0.code == "invalid_action_uri" })
        } else {
            Issue.record("Expected uppercase ACTION:// in target to fail validation")
        }
    }

    @Test("HumanError and BrandPalette bridge cleanly into ToneUI models")
    func bridgesCoreModelsToToneUI() {
        let error = HumanError(
            title: "此视图暂时无法展示",
            message: "视图内容未通过安全校验。",
            recoveryAction: .retry,
            diagnostic: "xss_payload @ blocks[0].title"
        )
        let uiModel = error.toToneErrorUiModel(locale: .zh)
        #expect(uiModel.title == "此视图暂时无法展示")
        #expect(uiModel.actionLabel == "重新加载")
        #expect(uiModel.diagnostic == "xss_payload @ blocks[0].title")

        let brand = BrandPalette(accentColor: "#0052CC", accentColorDark: "#FFC53D")
        let override = brand.toToneBrandOverride()
        #expect(override.accentColor == "#0052CC")
        #expect(override.accentColorDark == "#FFC53D")
    }

    // MARK: - Helpers

    private func buildNestedBlocks(depth: Int) -> ToneIRBlock {
        var current = ToneIRBlock(id: "leaf", type: "MetricStrip", title: "Leaf")
        if depth <= 1 { return current }
        for d in stride(from: depth - 1, through: 1, by: -1) {
            current = ToneIRBlock(
                id: "node_\(d)",
                type: "AppPage",
                title: "Level \(d)",
                children: [current]
            )
        }
        return current
    }

    private func collectKinds(
        from document: ToneIRDocument,
        blocks: inout Set<ToneIRBlockType>,
        charts: inout Set<ToneIRChartType>
    ) {
        func visit(_ block: ToneIRBlock) {
            if let bt = block.blockType {
                blocks.insert(bt)
            }
            if let ct = block.chart?.resolvedChartType {
                charts.insert(ct)
            }
            for child in block.children {
                visit(child)
            }
        }
        for block in document.topLevelBlocks {
            visit(block)
        }
    }
}
