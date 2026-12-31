package com.fdbase.mobile.core.toneir

import com.fdbase.mobile.core.model.OsLayoutChangedEvent
import com.fdbase.mobile.core.model.OsLayoutEnvelope
import com.fdbase.mobile.core.model.ShellBootstrap
import com.fdbase.mobile.core.model.SseFrame
import com.fdbase.mobile.core.model.ToneIrBlock
import com.fdbase.mobile.core.model.ToneIrDocument
import com.fdbase.mobile.core.model.UiManifestSlot
import com.fdbase.mobile.core.model.UiManifestSlotMeta
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.File

class DesktopWidgetAndOsLayoutTest {

    private val json = Json {
        ignoreUnknownKeys = true
        coerceInputValues = true
        explicitNulls = false
    }

    private fun locateOsLayoutGoldenFile(): File {
        var dir = File(System.getProperty("user.dir") ?: ".").absoluteFile
        repeat(6) {
            val candidate = File(dir, "contracts/os-layout-contract-golden.json")
            if (candidate.isFile) return candidate
            dir = dir.parentFile ?: return@repeat
        }
        return File("contracts/os-layout-contract-golden.json")
    }

    @Test
    fun `STANDARD_UI_SLOTS contains all 13 standard UI slots including desktop widget`() {
        assertEquals(13, UiManifestMobileResolver.STANDARD_UI_SLOTS.size)
        assertTrue("desktop.widget" in UiManifestMobileResolver.STANDARD_UI_SLOTS)
    }

    @Test
    fun `desktop widget targeting only web and desktop skips gracefully with zero rejection`() {
        val slot = UiManifestSlot(
            id = "ext-ceo-cockpit:desktop-kpi",
            slot = "desktop.widget",
            extension = "ext-ceo-cockpit",
            title = "Executive KPI",
            renderTier = "l1_block",
            meta = UiManifestSlotMeta(
                platforms = listOf("web", "desktop"),
                toneIrEndpoint = "/api/v1/ext/routes/ext-ceo-cockpit/widgets/kpi",
            ),
        )

        val decision = UiManifestMobileResolver.resolve(slot)
        assertEquals(UiManifestSlotDecision.HideSlot, decision)
    }

    @Test
    fun `desktop widget targeting mobile with l1_block renders dynamic Tone IR from golden sample`() {
        val sampleJson = """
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
        """.trimIndent()

        val element = json.parseToJsonElement(sampleJson)
        val decision = UiManifestMobileResolver.resolveFromJsonElement(element)
        assertTrue(decision is UiManifestSlotDecision.RenderDynamicL1, "Expected RenderDynamicL1, got $decision")
        val rendered = decision as UiManifestSlotDecision.RenderDynamicL1
        assertEquals("desktop.widget", rendered.slot.slot)
        assertEquals("ext-approvals", rendered.pluginSlug)
        assertEquals("/api/v1/ext/routes/ext-approvals/widgets/pending-summary", rendered.toneIrEndpoint)
    }

    @Test
    fun `desktop widget targeting mobile with embedded Tone IR renders native L1`() {
        val doc = ToneIrDocument(
            blocks = listOf(ToneIrBlock(id = "m1", type = "MetricStrip", title = "KPI")),
        )
        val slot = UiManifestSlot(
            id = "ext-pm:sprint-widget",
            slot = "desktop.widget",
            extension = "ext-pm",
            title = "Sprint Progress",
            renderTier = "l1_block",
            meta = UiManifestSlotMeta(
                platforms = listOf("web", "desktop", "mobile"),
                toneIr = doc,
            ),
        )

        val decision = UiManifestMobileResolver.resolve(slot)
        assertEquals(UiManifestSlotDecision.RenderNativeL1(slot = slot, document = doc), decision)
    }

    @Test
    fun `desktop widget with non l1_block render tier skips gracefully without rejection`() {
        val slot = UiManifestSlot(
            id = "ext-whiteboard:canvas-widget",
            slot = "desktop.widget",
            extension = "ext-whiteboard",
            title = "Canvas Widget",
            renderTier = "l2_iframe",
            entryUrl = "/apps/ext-whiteboard/widget.html",
            meta = UiManifestSlotMeta(platforms = listOf("web", "desktop", "mobile")),
        )

        val decision = UiManifestMobileResolver.resolve(slot)
        assertEquals(UiManifestSlotDecision.HideSlot, decision)
    }

    @Test
    fun `decodes golden os_layout v2 vectors and ShellBootstrap while ignoring desktop stage_patch`() {
        val goldenFile = locateOsLayoutGoldenFile()
        assertTrue(goldenFile.isFile, "Missing golden contract at ${goldenFile.absolutePath}")

        val root = json.parseToJsonElement(goldenFile.readText()).jsonObject
        val vectors = root["vectors"]?.jsonObject
        assertNotNull(vectors)

        // 1. empty_initial_response
        val emptyBody = vectors!!["empty_initial_response"]!!.jsonObject["body"]!!
        val emptyEnv = json.decodeFromJsonElement(OsLayoutEnvelope.serializer(), emptyBody)
        assertEquals("fdbase.os_layout/v2", emptyEnv.schemaVersion)
        assertFalse(emptyEnv.exists)
        assertEquals(0, emptyEnv.revision)

        // 2. saved_response (with desktop stage_patch & wallpaper ignored cleanly)
        val savedBody = vectors["saved_response"]!!.jsonObject["body"]!!
        val savedEnv = json.decodeFromJsonElement(OsLayoutEnvelope.serializer(), savedBody)
        assertEquals("fdbase.os_layout/v2", savedEnv.schemaVersion)
        assertTrue(savedEnv.exists)
        assertEquals(7, savedEnv.revision)
        assertEquals("dev-macbook-01", savedEnv.updatedByDevice)
        assertEquals("acme-base", savedEnv.baseRef?.fitoutSlug)
        assertEquals(2, savedEnv.home?.pages?.size)
        assertEquals(listOf("workspace-calendar", "ext-notes"), savedEnv.shellPrefs?.pinnedApps)
        val ordered = savedEnv.orderedPinnedAppIds()
        assertEquals(listOf("workspace-calendar", "ext-notes"), ordered.take(2))
        assertTrue("spaces" in ordered)
        assertTrue("tables" in ordered)

        // 3. ShellBootstrap decoding os_layout + os_layout_revision
        val bootstrapJson = buildJsonObject {
            put("pending_approvals_count", 1)
            put("os_layout", savedBody as JsonObject)
            put("os_layout_revision", 7)
        }
        val bootstrap = json.decodeFromJsonElement(ShellBootstrap.serializer(), bootstrapJson)
        assertEquals(7, bootstrap.osLayoutRevision)
        assertEquals(7, bootstrap.osLayout?.revision)
        assertEquals("fdbase.os_layout/v2", bootstrap.osLayout?.schemaVersion)

        // 4. deleted_ids tombstone filtering
        val tombstoneRaw = """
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
        """.trimIndent()
        val tombEnv = json.decodeFromString<OsLayoutEnvelope>(tombstoneRaw)
        assertEquals(listOf("workspace-calendar", "workspace-meetings"), tombEnv.orderedPinnedAppIds())

        // 5. os_layout_changed SSE frame parsing
        val sseFrame = SseFrame(
            id = "42",
            event = "os_layout_changed",
            data = """{"user_id":"u-1","revision":8,"updated_by_device":"dev-macbook-01"}""",
        )
        val parsedEvent = OsLayoutChangedEvent.parseOrNull(sseFrame)
        assertNotNull(parsedEvent)
        assertEquals(8, parsedEvent?.revision)
        assertEquals("dev-macbook-01", parsedEvent?.updatedByDevice)
    }
}
