package com.fdbase.mobile.core.model

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ExpandedWorkspaceModelsTest {
    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun `FdbDeepLinkParser parses expanded workspace routes and rejects traversal`() {
        assertEquals(
            FdbRoute.KnowledgeBase(spaceSlug = "engineering"),
            FdbDeepLinkParser.parse("fdb://kb/engineering"),
        )
        assertNull(FdbDeepLinkParser.parse("fdb://kb"))
        assertNull(FdbDeepLinkParser.parse("fdb://kb/engineering/extra"))
        assertNull(FdbDeepLinkParser.parse("fdb://kb/%2e%2e"))
        assertNull(FdbDeepLinkParser.parse("fdb://kb/%252e%252e"))

        assertEquals(
            FdbRoute.Tables(spaceSlug = "ops", tableId = null),
            FdbDeepLinkParser.parse("fdb://tables/ops"),
        )
        assertEquals(
            FdbRoute.Tables(spaceSlug = "ops", tableId = "tbl_42"),
            FdbDeepLinkParser.parse("fdb://tables/ops/tbl_42"),
        )
        assertNull(FdbDeepLinkParser.parse("fdb://tables"))
        assertNull(FdbDeepLinkParser.parse("fdb://tables/ops/.."))

        assertEquals(
            FdbRoute.Calendar(spaceSlug = null),
            FdbDeepLinkParser.parse("fdb://calendar"),
        )
        assertEquals(
            FdbRoute.Calendar(spaceSlug = "team-a"),
            FdbDeepLinkParser.parse("fdb://calendar/team-a"),
        )
        assertNull(FdbDeepLinkParser.parse("fdb://calendar/a/b"))

        assertEquals(
            FdbRoute.Ontology(spaceSlug = "sales", namespace = null),
            FdbDeepLinkParser.parse("fdb://ontology/sales"),
        )
        assertEquals(
            FdbRoute.Ontology(spaceSlug = "sales", namespace = "crm"),
            FdbDeepLinkParser.parse("fdb://ontology/sales/crm"),
        )
        assertNull(FdbDeepLinkParser.parse("fdb://ontology"))
        assertNull(FdbDeepLinkParser.parse("fdb://ontology/sales/%2e%2e"))

        assertEquals(
            FdbRoute.Memory(spaceSlug = "engineering"),
            FdbDeepLinkParser.parse("fdb://memory/engineering"),
        )
        assertNull(FdbDeepLinkParser.parse("fdb://memory"))
        assertNull(FdbDeepLinkParser.parse("fdb://memory/engineering/extra"))
        assertNull(FdbDeepLinkParser.parse("fdb://memory/%2e%2e"))
        assertNull(FdbDeepLinkParser.parse("fdb://memory/%252e%252e"))
    }

    @Test
    fun `expanded workspace models round-trip cleanly with kotlinx serialization`() {
        val health = KbHealthOverview(
            spaceSlug = "eng",
            totalDocs = 42,
            publishedDocs = 36,
            freshnessRate = 88,
            pendingProposalsCount = 3,
        )
        assertEquals(health, json.decodeFromString(KbHealthOverview.serializer(), json.encodeToString(health)))

        val field = WorkspaceTableField(id = "f1", fieldKey = "amount", name = "金额", type = "currency")
        assertTrue(field.isNumeric)
        val textField = WorkspaceTableField(id = "f2", fieldKey = "title", name = "标题", type = "text")
        assertFalse(textField.isNumeric)

        val record = WorkspaceTableRecord(id = "rec_1", cells = mapOf("amount" to "1280"))
        assertEquals("1280", record.valueFor(field))

        val highRiskAction = OntologyActionTypeDef(name = "close_deal", riskLevel = "l3")
        assertTrue(highRiskAction.isHighRisk)

        val outcome = OntologyActionOutcome(status = "pending_approval", approvalId = "apr_99")
        assertTrue(outcome.isPendingApproval)
    }
}
