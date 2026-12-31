package com.fdbase.mobile.core.model

import kotlinx.serialization.json.Json
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class DynamicPluginContractTest {
    private val json = Json {
        ignoreUnknownKeys = true
        explicitNulls = false
        coerceInputValues = true
    }

    @Test
    fun `render_tier derivation recognizes render_mode iframe and preserves entry url`() {
        val rawSlot = """
            {
              "id": "pm-resource-drawer",
              "slot": "resource.drawer",
              "extension": "ext-pm",
              "title": "Project Details",
              "title_zh": "项目详情",
              "entry": "/apps/ext-pm/drawer.html",
              "meta": {
                "render_mode": "iframe",
                "platforms": ["web", "desktop"],
                "mobile_fallback": "summary_card",
                "tone_ir_endpoint": "/api/v1/ext/routes/ext-pm/mobile/summary"
              }
            }
        """.trimIndent()

        val slot = json.decodeFromString<UiManifestSlot>(rawSlot)
        assertNull(slot.renderTier)
        assertEquals("l2_iframe", slot.effectiveRenderTier())
        assertEquals("/apps/ext-pm/drawer.html", slot.effectiveEntryUrl())
        assertEquals("/api/v1/ext/routes/ext-pm/mobile/summary", slot.effectiveToneIrEndpoint())
        assertEquals(MobileFallbackMode.SUMMARY_CARD, slot.effectiveMobileFallback()?.mode)
    }

    @Test
    fun `mobile_fallback decodes hidden, hide, link, and summary_card forms`() {
        assertEquals(
            MobileFallbackMode.SUMMARY_CARD,
            json.decodeFromString<MobileFallbackPolicy>(""""summary_card"""").mode,
        )
        assertEquals(
            MobileFallbackMode.LINK,
            json.decodeFromString<MobileFallbackPolicy>(""""link"""").mode,
        )
        assertEquals(
            MobileFallbackMode.HIDE,
            json.decodeFromString<MobileFallbackPolicy>(""""hidden"""").mode,
        )
        assertEquals(
            MobileFallbackMode.HIDE,
            json.decodeFromString<MobileFallbackPolicy>("""{"mode":"hidden"}""").mode,
        )
        assertEquals(
            MobileFallbackMode.LINK,
            json.decodeFromString<MobileFallbackPolicy>("""{"mode":"link","title_zh":"打开页面"}""").mode,
        )
        assertEquals(
            MobileFallbackMode.TONE_IR_COMPACT,
            json.decodeFromString<MobileFallbackPolicy>(""""tone_ir_compact"""").mode,
        )
        assertEquals(
            MobileFallbackMode.TONE_IR_COMPACT,
            json.decodeFromString<MobileFallbackPolicy>("""{"mode":"tone_ir_compact","title_zh":"精简视图"}""").mode,
        )
        assertEquals(
            MobileFallbackMode.TONE_IR_COMPACT,
            json.decodeFromString<MobileFallbackPolicy>(""""tone_ir"""").mode,
        )
        assertEquals(
            MobileFallbackMode.TONE_IR_COMPACT,
            json.decodeFromString<MobileFallbackPolicy>("""{"mode":"tone_ir","title_zh":"原生视图"}""").mode,
        )
        val encodedCompact = json.encodeToString(
            MobileFallbackPolicy.serializer(),
            MobileFallbackPolicy(mode = MobileFallbackMode.TONE_IR_COMPACT, titleZh = "精简视图"),
        )
        assertTrue(encodedCompact.contains(""""tone_ir_compact""""))
    }

    @Test
    fun `ToneIrEndpointValidator allows same-plugin relative proxy paths and blocks unsafe or cross-plugin paths`() {
        val valid = ToneIrEndpointValidator.validate(
            "/api/v1/ext/routes/workspace-calendar/mobile/summary?days=7",
            expectedPluginSlug = "workspace-calendar",
        )
        assertTrue(valid is ToneIrEndpointValidationResult.Valid)
        val ok = valid as ToneIrEndpointValidationResult.Valid
        assertEquals("workspace-calendar", ok.pluginSlug)
        assertEquals("mobile/summary", ok.subpath)
        assertEquals(mapOf("days" to "7"), ok.queryParams)

        val blockedCases = listOf(
            "" to "ext-pm",
            "https://evil.example/api/v1/ext/routes/ext-pm/mobile/summary" to "ext-pm",
            "http://127.0.0.1:8080/api/v1/ext/routes/ext-pm/mobile/summary" to "ext-pm",
            "//evil.example/api/v1/ext/routes/ext-pm/mobile/summary" to "ext-pm",
            "/api/v1/ext/routes/ext-pm/../other/secret" to "ext-pm",
            "/api/v1/ext/routes/ext-pm/%2e%2e/other/secret" to "ext-pm",
            "/api/v1/ext/routes/ext-pm/%252e%252e/other/secret" to "ext-pm",
            "/api/v1/ext/routes/ext-pm//mobile/summary" to "ext-pm",
            "/api/v1/ext/routes/ext-pm/mobile\\summary" to "ext-pm",
            "/api/v1/ext/routes/ext-pm/mobile/summary#frag" to "ext-pm",
            "/api/v1/ext/routes/workspace-projects/mobile/summary" to "ext-pm",
            "/api/v1/spaces/ops/file" to "ext-pm",
            "/api/v1/ext/routes/ext-pm/" to "ext-pm",
            "/api/v1/ext/routes/ext-pm/mobile/summary?q=<script>alert(1)</script>" to "ext-pm",
        )
        for ((candidate, expectedSlug) in blockedCases) {
            val res = ToneIrEndpointValidator.validate(candidate, expectedPluginSlug = expectedSlug)
            assertTrue(
                res is ToneIrEndpointValidationResult.Invalid,
                "Expected '$candidate' (expectedSlug=$expectedSlug) to be REJECTED, got $res",
            )
        }
    }

    @Test
    fun `ToneActionUriParser distinguishes ontology action, extension proxy, deep link, and rejects unsafe targets`() {
        val ontology = ToneActionUriParser.parse("action://pm/reschedule_work_item_cycle")
        assertTrue(ontology is ParsedToneActionTarget.OntologyAction)
        assertEquals("pm", (ontology as ParsedToneActionTarget.OntologyAction).namespace)
        assertEquals("reschedule_work_item_cycle", ontology.actionType)

        val proxy = ToneActionUriParser.parse(
            "/api/v1/ext/routes/ext-pm/mobile/actions/complete",
            expectedPluginSlug = "ext-pm",
        )
        assertTrue(proxy is ParsedToneActionTarget.ExtensionProxyRoute)
        assertEquals("ext-pm", (proxy as ParsedToneActionTarget.ExtensionProxyRoute).pluginSlug)
        assertEquals("mobile/actions/complete", proxy.subpath)

        val crossPlugin = ToneActionUriParser.parse(
            "/api/v1/ext/routes/workspace-calendar/mobile/actions/sync",
            expectedPluginSlug = "ext-pm",
        )
        assertTrue(crossPlugin is ParsedToneActionTarget.Invalid)

        val deepLink = ToneActionUriParser.parse("fdb://approvals/apr_1")
        assertTrue(deepLink is ParsedToneActionTarget.DeepLink)

        assertTrue(ToneActionUriParser.parse("https://evil.example/action") is ParsedToneActionTarget.Invalid)
        assertTrue(ToneActionUriParser.parse("javascript:alert(1)") is ParsedToneActionTarget.Invalid)
        assertTrue(ToneActionUriParser.parse("action://pm/../admin") is ParsedToneActionTarget.Invalid)
    }

    @Test
    fun `ShellNavigationPolicy hides approvals tab in personal opc mode when pending is zero and restores otherwise`() {
        assertFalse(ShellNavigationPolicy.shouldShowApprovalsTab(orgMode = "opc", pendingApprovalsCount = 0))
        assertEquals(
            listOf(ShellTabKind.HUB, ShellTabKind.SPACES, ShellTabKind.SETTINGS),
            ShellNavigationPolicy.visibleTabs(orgMode = "opc", pendingApprovalsCount = 0),
        )

        // Pending approvals > 0 automatically reveals Approvals tab even in OPC mode
        assertTrue(ShellNavigationPolicy.shouldShowApprovalsTab(orgMode = "opc", pendingApprovalsCount = 1))
        assertEquals(
            listOf(ShellTabKind.HUB, ShellTabKind.APPROVALS, ShellTabKind.SPACES, ShellTabKind.SETTINGS),
            ShellNavigationPolicy.visibleTabs(orgMode = "opc", pendingApprovalsCount = 1),
        )

        // Enterprise or unknown mode always shows Approvals tab
        assertTrue(ShellNavigationPolicy.shouldShowApprovalsTab(orgMode = "enterprise", pendingApprovalsCount = 0))
        assertTrue(ShellNavigationPolicy.shouldShowApprovalsTab(orgMode = null, pendingApprovalsCount = 0))
        assertEquals(
            listOf(ShellTabKind.HUB, ShellTabKind.APPROVALS, ShellTabKind.SPACES, ShellTabKind.SETTINGS),
            ShellNavigationPolicy.visibleTabs(orgMode = "enterprise", pendingApprovalsCount = 0),
        )
    }

    @Test
    fun `InstalledPluginDiscovery lists active external plugins from ui-manifest and drops uninstalled or disabled ones`() {
        val manifest = UiManifest(
            extensions = listOf(
                UiManifestExtension(slug = "workspace-calendar", enabled = true, status = "ready"),
                UiManifestExtension(slug = "ext-pm", enabled = true, status = "ready"),
                UiManifestExtension(slug = "workspace-disabled", enabled = false, status = "stopped"),
            ),
            slots = listOf(
                UiManifestSlot(
                    id = "cal-nav",
                    slot = "nav.workspace",
                    extension = "workspace-calendar",
                    title = "Calendar",
                    titleZh = "日程",
                    order = 10,
                    renderTier = "l2_iframe",
                    entryUrl = "/apps/workspace-calendar/index.html",
                    meta = UiManifestSlotMeta(
                        platforms = listOf("web", "desktop"),
                        mobileFallback = MobileFallbackPolicy(mode = MobileFallbackMode.SUMMARY_CARD),
                        toneIrEndpoint = "/api/v1/ext/routes/workspace-calendar/mobile/summary",
                    ),
                ),
                UiManifestSlot(
                    id = "pm.milestones.timeline",
                    slot = "view.route",
                    extension = "ext-pm",
                    title = "Project Milestones",
                    titleZh = "项目里程碑",
                    order = 20,
                    renderTier = "l1_block",
                    meta = UiManifestSlotMeta(
                        platforms = listOf("web", "desktop", "mobile"),
                        toneIrEndpoint = "/api/v1/ext/routes/ext-pm/mobile/milestones",
                    ),
                ),
                UiManifestSlot(
                    id = "disabled-nav",
                    slot = "nav.workspace",
                    extension = "workspace-disabled",
                    title = "Disabled Plugin",
                    order = 5,
                    renderTier = "l2_iframe",
                    meta = UiManifestSlotMeta(
                        mobileFallback = MobileFallbackPolicy(mode = MobileFallbackMode.SUMMARY_CARD),
                        toneIrEndpoint = "/api/v1/ext/routes/workspace-disabled/mobile/summary",
                    ),
                ),
            ),
        )

        val discovered = InstalledPluginDiscovery.discover(manifest)
        assertEquals(listOf("workspace-calendar", "ext-pm"), discovered.map { it.slug })
        assertTrue(discovered.all { it.hasDynamicToneIr })
        assertEquals("日程", discovered[0].displayTitle(preferZh = true))
        assertEquals("项目里程碑", discovered[1].displayTitle(preferZh = true))

        // Deep link route for external plugin
        assertEquals(
            FdbRoute.ExtensionView(pluginSlug = "ext-pm", slotId = "pm.milestones.timeline"),
            FdbDeepLinkParser.parse("fdb://ext/ext-pm/pm.milestones.timeline"),
        )
    }

    @Test
    fun `UiManifest decodes trusted_esm descriptors and InstalledPluginDiscovery surfaces trusted_esm tone_ir_compact plugins`() {
        val rawManifest = """
            {
              "version": 12,
              "extensions": [
                { "slug": "plugin-tables-pro", "enabled": true, "status": "ready" }
              ],
              "trusted_esm": [
                {
                  "plugin_id": "plugin-tables-pro",
                  "version": "0.15.0",
                  "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                  "entry": "index.mjs",
                  "entry_url": "/api/v1/ext/trusted-esm/plugin-tables-pro/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/index.mjs",
                  "slots": ["table.view", "table.recordSidebar"],
                  "sdk_version": "1.0.0",
                  "mobile_fallback": "tone_ir_compact",
                  "official_signed": true,
                  "render_mode": "trusted_esm"
                }
              ],
              "slots": [
                {
                  "id": "tables-pro.nav",
                  "slot": "nav.workspace",
                  "extension": "fdbase.plugin-tables-pro",
                  "title": "Tables Pro",
                  "title_zh": "多维表格专业版",
                  "order": 5,
                  "entry_url": "/api/v1/ext/trusted-esm/plugin-tables-pro/deadbeef/index.mjs",
                  "meta": {
                    "render_mode": "trusted_esm",
                    "platforms": ["web", "desktop"],
                    "mobile_fallback": "tone_ir_compact"
                  }
                }
              ]
            }
        """.trimIndent()

        val manifest = json.decodeFromString<UiManifest>(rawManifest)
        assertEquals(1, manifest.trustedEsm.size)
        assertEquals("plugin-tables-pro", manifest.trustedEsm[0].pluginId)
        assertEquals(MobileFallbackMode.TONE_IR_COMPACT, manifest.trustedEsm[0].mobileFallback?.mode)
        assertTrue(manifest.trustedEsm[0].officialSigned)

        val slot = manifest.slots.single()
        assertEquals("trusted_esm", slot.effectiveRenderTier())
        assertEquals("plugin-tables-pro", slot.normalizedExtensionSlug())
        assertEquals("/api/v1/ext/routes/plugin-tables-pro/mobile/summary", slot.defaultCompactToneIrEndpoint())

        val discovered = InstalledPluginDiscovery.discover(manifest)
        assertEquals(listOf("plugin-tables-pro"), discovered.map { it.slug })
        assertTrue(discovered[0].hasDynamicToneIr)
    }

    @Test
    fun `OrgSummary decodes mode and evaluates isPersonalMode`() {
        val opc = json.decodeFromString<OrgSummary>("""{"id":"o1","name":"Personal","slug":"personal","mode":"opc"}""")
        assertTrue(opc.isPersonalMode)

        val ent = json.decodeFromString<OrgSummary>("""{"id":"o2","name":"Corp","slug":"corp","mode":"enterprise"}""")
        assertFalse(ent.isPersonalMode)
    }
}
