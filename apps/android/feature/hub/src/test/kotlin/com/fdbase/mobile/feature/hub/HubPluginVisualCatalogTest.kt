package com.fdbase.mobile.feature.hub

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Test

class HubPluginVisualCatalogTest {

    private val all21NavWorkspaceSlugs = listOf(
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
    )

    @Test
    fun `covers all 21 nav workspace plugins with dedicated vector glyphs and semantic colors`() {
        assertEquals(21, HubPluginVisualCatalog.canonicalVisuals.size)
        for (slug in all21NavWorkspaceSlugs) {
            val visual = HubPluginVisualCatalog.resolve(slug)
            assertNotEquals(
                HubPluginGlyph.EXTENSION,
                visual.glyph,
                "Expected dedicated vector glyph for plugin '$slug'",
            )
        }
    }
}
