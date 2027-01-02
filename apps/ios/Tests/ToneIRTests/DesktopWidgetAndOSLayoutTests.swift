import FDBCore
import Foundation
import Testing
import ToneIR

@Suite("13-Slot desktop.widget Acceptance & os_layout/v2 Decoding")
struct DesktopWidgetAndOSLayoutTests {
    private static func locateOSLayoutGoldenFile() -> URL {
        let thisFile = URL(fileURLWithPath: #filePath)
        let repoRoot = thisFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let direct = repoRoot
            .appendingPathComponent("contracts")
            .appendingPathComponent("os-layout-contract-golden.json")
        if FileManager.default.fileExists(atPath: direct.path) {
            return direct
        }
        var dir = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        while dir.path != "/" {
            let candidate = dir
                .appendingPathComponent("contracts")
                .appendingPathComponent("os-layout-contract-golden.json")
            if FileManager.default.fileExists(atPath: candidate.path) {
                return candidate
            }
            dir = dir.deletingLastPathComponent()
        }
        return direct
    }

    @Test("SlotDegrader standardUISlots includes all 13 standard slots with desktop.widget")
    func standardUISlotsHas13Entries() {
        #expect(SlotDegrader.standardUISlots.count == 13)
        #expect(SlotDegrader.standardUISlots.contains("desktop.widget"))
    }

    @Test("SlotDegrader supports all 9 canonical snake_case UiSlots and maps all 13 legacy aliases (ADR-0013 P0-3)")
    func canonicalUISlotsAlignmentAndLegacyAliasParity() {
        let expectedCanonical: Set<String> = [
            "context_action",
            "file_renderer",
            "table_view",
            "chat_artifact",
            "inspector",
            "standalone_page",
            "home_widget",
            "workspace_node",
            "editor_embed",
        ]
        #expect(SlotDegrader.canonicalUISlots == expectedCanonical)
        #expect(SlotDegrader.canonicalUISlots.count == 9)

        for canonical in expectedCanonical {
            #expect(SlotDegrader.canonicalSlot(for: canonical) == canonical)
        }
        for legacy in SlotDegrader.standardUISlots {
            let mapped = SlotDegrader.canonicalSlot(for: legacy)
            #expect(mapped != nil, "Expected legacy slot '\(legacy)' to map to a canonical UiSlot")
            if let mapped {
                #expect(expectedCanonical.contains(mapped))
            }
        }
        #expect(SlotDegrader.canonicalSlot(for: "desktop.widget") == "home_widget")
        #expect(SlotDegrader.canonicalSlot(for: "unknown.slot") == nil)

        let doc = ToneIRDocument(
            blocks: [
                ToneIRBlock(id: "m1", type: "MetricStrip", title: "Canonical Slot"),
            ]
        )
        for canonical in expectedCanonical {
            let slot = UIManifestSlot(
                id: "ext-grill:\(canonical)",
                slot: canonical,
                extensionID: "ext-grill",
                title: "Grill \(canonical)",
                renderTier: "l1_block",
                meta: UIManifestSlotMeta(
                    platforms: ["web", "desktop", "mobile"],
                    toneIR: doc
                )
            )
            #expect(SlotDegrader.resolve(slot: slot) == .renderNativeL1(slot: slot, document: doc))
        }
    }

    @Test("desktop.widget with platforms [web, desktop] gracefully skips without rejection")
    func desktopOnlyWidgetSkipsWithoutRejection() {
        let slot = UIManifestSlot(
            id: "ext-ceo-cockpit:desktop-kpi",
            slot: "desktop.widget",
            extensionID: "ext-ceo-cockpit",
            title: "Executive KPI",
            renderTier: "l1_block",
            meta: UIManifestSlotMeta(
                platforms: ["web", "desktop"],
                toneIREndpoint: "/api/v1/ext/routes/ext-ceo-cockpit/widgets/kpi"
            )
        )

        let decision = SlotDegrader.resolve(slot: slot)
        #expect(decision == .hideSlot)
    }

    @Test("desktop.widget with platforms [web, desktop, mobile] and l1_block renders dynamic Tone IR without rejection")
    func mobileEnabledL1WidgetRendersDynamicToneIR() throws {
        let sampleJSON = """
        {
          "id": "ext-approvals:pending-summary",
          "slot": "desktop.widget",
          "extension": "ext-approvals",
          "title": "Pending Approvals",
          "props": {
            "widget_id": "ext-approvals:pending-summary",
            "platforms": ["web", "desktop", "mobile"],
            "render_tier": "l1_block",
            "tone_ir_endpoint": "/api/v1/ext/routes/ext-approvals/widgets/pending-summary"
          }
        }
        """
        let slot = try JSONDecoder().decode(UIManifestSlot.self, from: Data(sampleJSON.utf8))
        let decision = SlotDegrader.resolve(slot: slot)

        guard case let .renderDynamicToneIR(resolvedSlot, endpointPath, _, _) = decision else {
            Issue.record("Expected .renderDynamicToneIR, got \(decision)")
            return
        }
        #expect(resolvedSlot.slot == "desktop.widget")
        #expect(endpointPath == "/api/v1/ext/plugins/ext-approvals/http")
    }

    @Test("desktop.widget with mobile platform and embedded Tone IR renders native L1")
    func mobileEnabledL1WidgetRendersNativeToneIR() {
        let doc = ToneIRDocument(
            blocks: [
                ToneIRBlock(id: "m1", type: "MetricStrip", title: "Today"),
            ]
        )
        let slot = UIManifestSlot(
            id: "ext-pm:sprint-widget",
            slot: "desktop.widget",
            extensionID: "ext-pm",
            title: "Sprint Progress",
            renderTier: "l1_block",
            meta: UIManifestSlotMeta(
                platforms: ["web", "desktop", "mobile"],
                toneIR: doc
            )
        )

        let decision = SlotDegrader.resolve(slot: slot)
        #expect(decision == .renderNativeL1(slot: slot, document: doc))
    }

    @Test("desktop.widget with non-l1_block tier gracefully skips without rejection")
    func nonL1DesktopWidgetSkipsWithoutRejection() {
        let slot = UIManifestSlot(
            id: "ext-whiteboard:canvas-widget",
            slot: "desktop.widget",
            extensionID: "ext-whiteboard",
            title: "Canvas Widget",
            renderTier: "l2_iframe",
            entryURL: "/apps/ext-whiteboard/widget.html",
            meta: UIManifestSlotMeta(
                platforms: ["web", "desktop", "mobile"]
            )
        )

        let decision = SlotDegrader.resolve(slot: slot)
        #expect(decision == .hideSlot)
    }

    @Test("Decodes os-layout-contract-golden.json v2 vectors and ShellBootstrap os_layout while ignoring stage_patch")
    func decodesGoldenOSLayoutV2Contract() throws {
        let goldenURL = Self.locateOSLayoutGoldenFile()
        let goldenData = try Data(contentsOf: goldenURL)
        let rootObj = try #require(
            try JSONSerialization.jsonObject(with: goldenData) as? [String: Any]
        )
        let vectors = try #require(rootObj["vectors"] as? [String: Any])

        // 1. empty_initial_response
        let emptyResp = try #require(vectors["empty_initial_response"] as? [String: Any])
        let emptyBodyData = try JSONSerialization.data(withJSONObject: try #require(emptyResp["body"]))
        let emptyEnvelope = try JSONDecoder().decode(OSLayoutEnvelope.self, from: emptyBodyData)
        #expect(emptyEnvelope.schemaVersion == "fdbase.os_layout/v2")
        #expect(emptyEnvelope.exists == false)
        #expect(emptyEnvelope.revision == 0)

        // 2. saved_response (contains desktop stage_patch & wallpaper; must decode cleanly and ignore desktop-only state)
        let savedResp = try #require(vectors["saved_response"] as? [String: Any])
        let savedBody = try #require(savedResp["body"] as? [String: Any])
        let savedBodyData = try JSONSerialization.data(withJSONObject: savedBody)
        let savedEnvelope = try JSONDecoder().decode(OSLayoutEnvelope.self, from: savedBodyData)
        #expect(savedEnvelope.schemaVersion == "fdbase.os_layout/v2")
        #expect(savedEnvelope.exists == true)
        #expect(savedEnvelope.revision == 7)
        #expect(savedEnvelope.updatedByDevice == "dev-macbook-01")
        #expect(savedEnvelope.baseRef?.fitoutSlug == "acme-base")
        #expect(savedEnvelope.home?.pages.count == 2)
        #expect(savedEnvelope.shellPrefs?.pinnedApps == ["workspace-calendar", "ext-notes"])
        #expect(savedEnvelope.orderedPinnedAppIDs.prefix(2) == ["workspace-calendar", "ext-notes"])
        #expect(savedEnvelope.orderedPinnedAppIDs.contains("spaces"))
        #expect(savedEnvelope.orderedPinnedAppIDs.contains("tables"))

        // 3. ShellBootstrap embedding os_layout & os_layout_revision
        let bootstrapPayload: [String: Any] = [
            "setup": ["initialized": true, "mode": "enterprise"],
            "brand": ["brandName": "FDBase"],
            "spaces": [],
            "pending_approvals_count": 2,
            "os_layout": savedBody,
            "os_layout_revision": 7,
        ]
        let bootstrapData = try JSONSerialization.data(withJSONObject: bootstrapPayload)
        let bootstrap = try JSONDecoder().decode(ShellBootstrap.self, from: bootstrapData)
        #expect(bootstrap.osLayoutRevision == 7)
        #expect(bootstrap.osLayout?.revision == 7)
        #expect(bootstrap.osLayout?.schemaVersion == "fdbase.os_layout/v2")

        // 4. deleted_ids tombstone filtering
        let tombstoneJSON = """
        {
          "schema_version": "fdbase.os_layout/v2",
          "exists": true,
          "revision": 9,
          "deleted_ids": ["ext-notes", "app-removed"],
          "home": {
            "pages": [
              {
                "id": "p1",
                "name": "Main",
                "items": [
                  { "id": "app-removed", "kind": "app", "app_id": "ext-pm" },
                  { "id": "app-keep", "kind": "app", "app_id": "workspace-meetings" }
                ]
              }
            ]
          },
          "shell_prefs": {
            "pinned_apps": ["ext-notes", "workspace-calendar"]
          }
        }
        """
        let tombEnvelope = try JSONDecoder().decode(OSLayoutEnvelope.self, from: Data(tombstoneJSON.utf8))
        #expect(tombEnvelope.orderedPinnedAppIDs == ["workspace-calendar", "workspace-meetings"])
    }
}
