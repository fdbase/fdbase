package com.fdbase.mobile.core.model

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.File

class CoreModelSerializationTest {
    private val json = Json {
        ignoreUnknownKeys = true
        explicitNulls = false
        coerceInputValues = true
    }

    @Test
    fun `capabilities and version skew evaluation handles compatible warn and hardBlock`() {
        val raw = """
            {
              "server_version": "0.5.0",
              "api_version": "v1",
              "ws_protocol_version": 2,
              "min_desktop_version": "0.4.0",
              "hard_block_below": "0.2.0",
              "setup_required": false,
              "password_login_enabled": true,
              "oidc_enabled": true,
              "features": ["capabilities", "pair_codes"],
              "unknown_future_field": "kept_safe"
            }
        """.trimIndent()

        val caps = json.decodeFromString<ServerCapabilities>(raw)
        assertEquals("0.5.0", caps.serverVersion)
        assertTrue(caps.oidcEnabled)
        assertEquals(listOf("capabilities", "pair_codes"), caps.features)

        assertEquals(VersionSkewState.Compatible, VersionSkewEvaluator.evaluate("0.4.0", caps))
        assertEquals(VersionSkewState.Compatible, VersionSkewEvaluator.evaluate("1.0.0", caps))
        assertTrue(VersionSkewEvaluator.evaluate("0.3.9", caps) is VersionSkewState.Warn)
        assertTrue(VersionSkewEvaluator.evaluate("0.1.9", caps) is VersionSkewState.HardBlock)
    }

    @Test
    fun `BrandConfig decodes real camelCase api v1 brand payload`() {
        val raw = """
            {
              "brandName": "Northwind Workspace",
              "brandNameZh": "北风协作空间",
              "tagline": "Calm operations for distributed teams",
              "defaultLocale": "zh-CN",
              "palette": {
                "canvasLight": "#ffffff",
                "canvasDark": "#0a0a0b",
                "accentColor": "#1a7e64",
                "accentColorDark": "#1fd8a4"
              },
              "assets": {
                "logoUrl": "https://cdn.example.com/logo.svg",
                "logoDarkUrl": "https://cdn.example.com/logo-dark.svg",
                "faviconUrl": "https://cdn.example.com/favicon.ico"
              }
            }
        """.trimIndent()

        val brand = json.decodeFromString<BrandConfig>(raw)
        assertEquals("Northwind Workspace", brand.brandName)
        assertEquals("北风协作空间", brand.brandNameZh)
        assertEquals("zh-CN", brand.defaultLocale)
        assertEquals("#1a7e64", brand.palette?.accentColor)
        assertEquals("https://cdn.example.com/logo.svg", brand.assets?.logoUrl)
    }

    @Test
    fun `ShellBootstrap decodes real authenticated api v1 shell bootstrap envelope`() {
        val raw = """
            {
              "setup": {
                "initialized": true,
                "setup_token_required": false,
                "mode": "team",
                "default_locale": "zh-CN"
              },
              "brand": {
                "brandName": "Northwind",
                "brandNameZh": "北风"
              },
              "me": {
                "user": {
                  "id": "usr_01",
                  "username": "lin",
                  "display_name": "Lin Chen",
                  "email": "lin@example.com",
                  "roles": ["admin"]
                },
                "org": {
                  "id": "org_01",
                  "name": "Northwind Corp",
                  "slug": "northwind"
                },
                "auth_method": "bearer",
                "session_id": "sess_01",
                "has_password": true,
                "must_change_password": false,
                "scopes": ["spaces:read", "approvals:decide"]
              },
              "spaces": [
                {
                  "id": "sp_01",
                  "slug": "sales",
                  "name": "Sales Operations",
                  "file_count": 42
                }
              ],
              "pending_approvals_count": 3,
              "capabilities": {
                "approvals": true,
                "workspace": true,
                "meetings": false
              },
              "profile": "team",
              "ui_manifest": {
                "slots": [],
                "allowed_entry_origins": ["https://fdbase.example.com"]
              }
            }
        """.trimIndent()

        val bootstrap = json.decodeFromString<ShellBootstrap>(raw)
        assertTrue(bootstrap.setup.initialized)
        assertEquals("team", bootstrap.setup.mode)
        assertEquals("Northwind", bootstrap.brand.brandName)
        assertEquals("lin", bootstrap.me?.user?.username)
        assertEquals("Northwind Corp", bootstrap.me?.org?.name)
        assertEquals(AuthMethod.BEARER, bootstrap.me?.authMethod)
        assertEquals(listOf("spaces:read", "approvals:decide"), bootstrap.me?.scopes)
        assertEquals(1, bootstrap.spaces.size)
        assertEquals(3, bootstrap.pendingApprovalsCount)
        assertEquals(true, bootstrap.capabilities["approvals"])
        assertEquals(false, bootstrap.capabilities["meetings"])
        assertEquals("team", bootstrap.profile)
    }

    @Test
    fun `PairCodeRedeemResult redacts desktopToken in toString`() {
        val result = PairCodeRedeemResult(
            desktopToken = "fdb_super_secret_token_12345",
            desktopTokenId = "tok_1",
            user = UserProfile(id = "u1", username = "alice", displayName = "Alice"),
            org = OrgSummary(id = "o1", name = "Northwind", slug = "northwind"),
        )
        val rendered = result.toString()
        assertFalse(rendered.contains("fdb_super_secret_token_12345"))
        assertTrue(rendered.contains("[REDACTED]"))
    }

    @Test
    fun `ProblemError deserializes RFC 9457 and Huma 422 non-string JSON field values`() {
        val raw = """
            {
              "type": "about:blank",
              "code": "validation_failed",
              "status": 422,
              "title": "Unprocessable Entity",
              "detail": "validation failed",
              "errors": [
                { "location": "body.discount_pct", "message": "must be <= 15", "value": 25 },
                { "location": "body.enabled", "message": "invalid flag", "value": true },
                { "location": "body.tags", "message": "too many items", "value": ["a", "b"] },
                { "location": "body.meta", "message": "invalid object", "value": { "limit": 15 } }
              ]
            }
        """.trimIndent()

        val problem = json.decodeFromString<ProblemError>(raw)
        assertEquals(422, problem.status)
        assertEquals("validation_failed", problem.code)
        assertEquals(4, problem.errors.size)
        assertEquals(JsonPrimitive(25), problem.errors[0].value)
        assertEquals(JsonPrimitive(true), problem.errors[1].value)
        assertTrue(problem.errors[2].value is JsonArray)
        assertTrue(problem.errors[3].value is JsonObject)
    }

    @Test
    fun `FdbRoute roundtrips, redacts PairConfirm code, and rejects malformed deep link encoding safely`() {
        val routes: List<FdbRoute> = listOf(
            FdbRoute.Onboarding,
            FdbRoute.Hub,
            FdbRoute.Chat(conversationId = "conv_42"),
            FdbRoute.Approvals,
            FdbRoute.ApprovalDetail(approvalId = "apr_99"),
            FdbRoute.Spaces,
            FdbRoute.SpaceDetail(slug = "sales"),
            FdbRoute.Settings,
            FdbRoute.VoiceCapture,
            FdbRoute.PairConfirm(origin = "https://fdbase.example.com", code = "PAIR123"),
            FdbRoute.AuthCallback(
                rawUri = "fdb://auth-callback?origin=https%3A%2F%2Ffdbase.example.com&code=abc+123",
                code = "abc+123",
                origin = "https://fdbase.example.com",
            ),
        )

        for (route in routes) {
            val encoded = json.encodeToString(FdbRoute.serializer(), route)
            val decoded = json.decodeFromString(FdbRoute.serializer(), encoded)
            assertEquals(route, decoded)
        }

        val pairRoute = FdbRoute.PairConfirm(origin = "https://fdbase.example.com", code = "PAIR_SECRET_999")
        assertFalse(pairRoute.toString().contains("PAIR_SECRET_999"))
        assertTrue(pairRoute.toString().contains("[REDACTED]"))

        val parsedPair = FdbDeepLinkParser.parse(
            "fdb://pair?origin=https%3A%2F%2Ffdbase.example.com&code=PAIR+123%2B456",
        )
        assertEquals(
            FdbRoute.PairConfirm(origin = "https://fdbase.example.com", code = "PAIR+123+456"),
            parsedPair,
        )
        assertEquals(
            FdbRoute.ApprovalDetail("apr_99"),
            FdbDeepLinkParser.parse("fdb://approvals/apr_99"),
        )
        assertEquals(
            FdbRoute.SpaceDetail("sales"),
            FdbDeepLinkParser.parse("fdb://spaces/sales"),
        )
        assertEquals(
            FdbRoute.VoiceCapture,
            FdbDeepLinkParser.parse("fdb://voice"),
        )

        // Upstream fdb://auth-callback and legacy fdb://auth/callback preserve literal '+' via RFC 3986
        val authCb = FdbDeepLinkParser.parse(
            "fdb://auth-callback?origin=https%3A%2F%2Ffdbase.example.com&code=tok+plus%2Bsign",
        ) as? FdbRoute.AuthCallback
        assertNotNull(authCb)
        assertEquals("https://fdbase.example.com", authCb?.origin)
        assertEquals("tok+plus+sign", authCb?.code)
        assertFalse(authCb.toString().contains("tok+plus+sign"))

        val legacyAuthCb = FdbDeepLinkParser.parse(
            "fdb://auth/callback?code=legacy+code&state=st_1",
        ) as? FdbRoute.AuthCallback
        assertNotNull(legacyAuthCb)
        assertEquals("legacy+code", legacyAuthCb?.code)
        assertEquals("st_1", legacyAuthCb?.state)

        // Path traversal (raw, percent-encoded, double-encoded) MUST be rejected fail-closed
        assertNull(FdbDeepLinkParser.parse("fdb://spaces/.."))
        assertNull(FdbDeepLinkParser.parse("fdb://spaces/."))
        assertNull(FdbDeepLinkParser.parse("fdb://spaces/../admin"))
        assertNull(FdbDeepLinkParser.parse("fdb://chat/%2e%2e"))
        assertNull(FdbDeepLinkParser.parse("fdb://approvals/%252e%252e"))
        assertNull(FdbDeepLinkParser.parse("fdb://ext/ext-pm/.."))
        assertNull(FdbDeepLinkParser.parse("fdb://auth/callback/.."))

        // Crafted malformed percent-encoding MUST return null instead of crashing exported MainActivity
        assertNull(FdbDeepLinkParser.parse("fdb://pair?origin=%ZZ&code=123"))
        assertNull(FdbDeepLinkParser.parse("fdb://pair?origin=https://example.com&code=%2"))
    }

    @Test
    fun `golden Tone IR fixture deserializes all 14 blocks, 9 charts, PM milestones, and ui-manifest cases`() {
        val goldenFile = locateGoldenFixture()
        assertTrue(goldenFile.isFile, "Expected tone-ir-golden.json at ${goldenFile.absolutePath}")

        val rootObj = json.parseToJsonElement(goldenFile.readText()).jsonObject
        val goldenDocs = rootObj.getValue("golden_documents").jsonArray

        val discoveredBlocks = mutableSetOf<ToneIrBlockKind>()
        val discoveredCharts = mutableSetOf<ToneIrChartKind>()

        fun walk(block: ToneIrBlock) {
            val kind = block.kind
            assertNotNull(kind, "Unknown Tone IR block type: ${block.type}")
            discoveredBlocks.add(requireNotNull(kind))
            block.chart?.let { spec ->
                val chartKind = spec.kind
                assertNotNull(chartKind, "Unknown Tone IR chart type: ${spec.chartType}")
                discoveredCharts.add(requireNotNull(chartKind))
            }
            block.children.forEach(::walk)
        }

        for (entry in goldenDocs) {
            val docElement = entry.jsonObject.getValue("doc")
            val doc = json.decodeFromJsonElement(ToneIrDocument.serializer(), docElement)
            assertTrue(
                doc.schemaVersion in ToneIrDocument.SUPPORTED_SCHEMA_VERSIONS,
                "Unexpected schema_version: ${doc.schemaVersion}",
            )
            doc.topLevelBlocks().forEach(::walk)
        }

        assertEquals(ToneIrBlockKind.entries.toSet(), discoveredBlocks)
        assertEquals(ToneIrChartKind.entries.toSet(), discoveredCharts)
        assertTrue(
            goldenDocs.any { it.jsonObject.getValue("name").jsonPrimitive.content == "pm.milestones.timeline" },
            "Expected pm.milestones.timeline in golden_documents",
        )

        val degradationCases = rootObj.getValue("ui_manifest_mobile_degradation_cases").jsonArray
        assertTrue(degradationCases.size >= 4, "Expected at least 4 ui-manifest degradation cases")
        for (item in degradationCases) {
            val slotElement = item.jsonObject.getValue("slotContribution")
            val slot = json.decodeFromJsonElement(UiManifestSlot.serializer(), slotElement)
            assertTrue(slot.id.isNotBlank())
            val expectedBehavior = item.jsonObject.getValue("expectedMobileBehavior").jsonPrimitive.content
            when (expectedBehavior) {
                "render_native_l1" -> assertEquals("l1_block", slot.renderTier)
                "render_summary_card" -> assertEquals(
                    MobileFallbackMode.SUMMARY_CARD,
                    slot.meta?.mobileFallback?.mode,
                )
                "hide_slot" -> assertEquals(
                    MobileFallbackMode.HIDE,
                    slot.meta?.mobileFallback?.mode,
                )
            }
        }
    }

    @Test
    fun `WorkspaceCapabilityDiscovery detects workspace-hub-chat from ui-manifest and degrades when absent or disabled`() {
        val liveManifestJson = """
            {
              "version": 4,
              "profile": "full",
              "etag": "\"m-4\"",
              "capabilities": {"fts": true, "wire_v2": true},
              "extensions": [
                {
                  "slug": "workspace-hub-chat",
                  "enabled": true,
                  "status": "ready",
                  "capabilities": ["cap.workspace.hub-chat/v1", "nav.workspace"]
                }
              ],
              "slots": [
                {
                  "id": "workspace-hub-chat-nav",
                  "slot": "nav.workspace",
                  "extension": "workspace-hub-chat",
                  "title": "Hub Chat",
                  "title_zh": "协作频道",
                  "nav_key": "workspace-hub-chat",
                  "render_tier": "l2_iframe",
                  "entry_url": "/apps/workspace-hub-chat/index.html"
                }
              ]
            }
        """.trimIndent()
        val parsed = json.decodeFromString(UiManifest.serializer(), liveManifestJson)
        val discovered = WorkspaceCapabilityDiscovery.discoverHubChat(parsed)
        assertTrue(discovered.installed)
        assertEquals("workspace-hub-chat", discovered.pluginSlug)

        // Minimal fde server without workspace-hub-chat installed
        val minimalFde = UiManifest(
            version = 1,
            profile = "fde",
            capabilities = mapOf("fts" to true, "native_tools" to true),
            extensions = emptyList(),
            slots = emptyList(),
        )
        val absent = WorkspaceCapabilityDiscovery.discoverHubChat(minimalFde)
        assertFalse(absent.installed)
        assertNull(absent.pluginSlug)

        // Explicitly disabled / offline extension must degrade even if slot exists
        val disabledExt = UiManifest(
            extensions = listOf(
                UiManifestExtension(slug = "workspace-hub-chat", enabled = false, status = "stopped"),
            ),
            slots = parsed.slots,
        )
        assertFalse(WorkspaceCapabilityDiscovery.isHubChatInstalled(disabledExt))

        // Discovered via slot when extensions array is omitted
        val slotOnly = UiManifest(slots = parsed.slots)
        assertTrue(WorkspaceCapabilityDiscovery.isHubChatInstalled(slotOnly))

        // Discovered via capability flag
        assertTrue(
            WorkspaceCapabilityDiscovery.isHubChatInstalled(
                UiManifest(),
                bootstrapCapabilities = mapOf("cap.workspace.hub-chat/v1" to true),
            ),
        )

        // Traversal/invalid extension slug must be rejected fail-closed
        val evilSlug = UiManifest(
            extensions = listOf(
                UiManifestExtension(
                    slug = "../admin",
                    enabled = true,
                    capabilities = listOf("cap.workspace.hub-chat/v1"),
                ),
            ),
        )
        assertFalse(WorkspaceCapabilityDiscovery.isHubChatInstalled(evilSlug))
    }

    private fun locateGoldenFixture(): File {
        var dir: File? = File(System.getProperty("user.dir") ?: ".")
        while (dir != null) {
            val candidate = File(dir, "contracts/tone-ir-golden.json")
            if (candidate.isFile) return candidate
            dir = dir.parentFile
        }
        return File("contracts/tone-ir-golden.json")
    }
}
