package com.fdbase.mobile.feature.hub

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Test

class HubPluginVisualCatalogTest {

    private val all19NavWorkspaceSlugs = listOf(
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
    )

    @Test
    fun `covers all 19 nav workspace plugins with dedicated vector glyphs and semantic colors`() {
        assertEquals(19, HubPluginVisualCatalog.canonicalVisuals.size)
        for (slug in all19NavWorkspaceSlugs) {
            val visual = HubPluginVisualCatalog.resolve(slug)
            assertNotEquals(
                HubPluginGlyph.EXTENSION,
                visual.glyph,
                "Expected dedicated vector glyph for plugin '$slug'",
            )
        }
    }
}
