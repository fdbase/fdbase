package com.fdbase.mobile.core.toneir

import com.fdbase.mobile.core.model.ToneIrBlock
import com.fdbase.mobile.core.model.ToneIrChartPoint
import com.fdbase.mobile.core.model.ToneIrChartSpec
import com.fdbase.mobile.core.model.ToneIrColumn
import com.fdbase.mobile.core.model.ToneIrDocument
import com.fdbase.mobile.core.model.ToneIrFormField
import com.fdbase.mobile.core.model.ToneIrValidationResult
import com.fdbase.mobile.core.tone.ToneContrast
import com.fdbase.mobile.core.tone.ToneSemanticTone
import com.fdbase.mobile.core.tone.tokens.ToneTokens
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ToneIrSecurityAndMathHardeningTest {

    private val json = Json {
        ignoreUnknownKeys = true
        coerceInputValues = true
    }

    @Test
    fun `deeply nested JSON fails with max_depth_exceeded without StackOverflowError`() {
        val deepProps = buildString {
            append("""{"schema_version":"tone.blocks/v1","blocks":[{"type":"MetricStrip","props":""")
            repeat(60) { append("""{"n":""") }
            append("1")
            repeat(60) { append("}") }
            append("}]}")
        }
        val res = DefaultToneIrValidator.validateRawJson(deepProps)
        assertTrue(res is ToneIrValidationResult.Invalid, "Expected deep JSON to be rejected")
        assertTrue(
            (res as ToneIrValidationResult.Invalid).issues.any { it.code == "max_depth_exceeded" },
            "Expected max_depth_exceeded, got ${res.issues}",
        )

        // Direct JsonElement walk at depth 30 must also fail cleanly without StackOverflowError
        var nested: kotlinx.serialization.json.JsonElement = JsonPrimitive("leaf")
        repeat(30) {
            nested = buildJsonObject { put("nested", nested) }
        }
        val rootEl = buildJsonObject {
            put("schema_version", "tone.blocks/v1")
            put(
                "blocks",
                kotlinx.serialization.json.JsonArray(
                    listOf(
                        buildJsonObject {
                            put("type", "MetricStrip")
                            put("props", nested)
                        },
                    ),
                ),
            )
        }
        val elRes = DefaultToneIrValidator.validateJsonElement(rootEl)
        assertTrue(elRes is ToneIrValidationResult.Invalid)
        assertTrue((elRes as ToneIrValidationResult.Invalid).issues.any { it.code == "max_depth_exceeded" })

        // Extreme nesting (4000 levels) must be rejected in linear time before recursive JSON parser runs
        val extreme = "{".repeat(4000) + "}".repeat(4000)
        val extremeRes = DefaultToneIrValidator.validateRawJson(extreme)
        assertTrue(extremeRes is ToneIrValidationResult.Invalid)
        assertTrue((extremeRes as ToneIrValidationResult.Invalid).issues.any { it.code == "max_depth_exceeded" })
    }

    @Test
    fun `tone_ir wrapper unwraps up to 4 layers and rejects 5 layers or outer XSS`() {
        val inner = """{"schema_version":"tone.blocks/v1","blocks":[{"id":"m1","type":"MetricStrip","title":"KPI"}]}"""

        fun wrap(body: String, layers: Int): String =
            """{"tone_ir":""".repeat(layers) + body + "}".repeat(layers)

        val valid4 = DefaultToneIrValidator.parseAndValidate(wrap(inner, 4))
        assertTrue(valid4 is ToneIrParseResult.Valid, "4 wrapper layers should pass, got $valid4")
        assertEquals(1, (valid4 as ToneIrParseResult.Valid).document.blocks.size)

        val invalid5 = DefaultToneIrValidator.parseAndValidate(wrap(inner, 5))
        assertTrue(invalid5 is ToneIrParseResult.Invalid, "5 wrapper layers must fail")
        assertTrue(
            (invalid5 as ToneIrParseResult.Invalid).validation.issues.any { it.code == "wrapper_depth_exceeded" },
        )

        val nonObjWrapper = DefaultToneIrValidator.validateRawJson("""{"tone_ir":"not-an-object"}""")
        assertTrue(nonObjWrapper is ToneIrValidationResult.Invalid)

        val outerXss = DefaultToneIrValidator.validateRawJson(
            """{"evil":"<script>alert(1)</script>","tone_ir":$inner}""",
        )
        assertTrue(outerXss is ToneIrValidationResult.Invalid)
        assertTrue((outerXss as ToneIrValidationResult.Invalid).issues.any { it.code == "xss_payload" })
    }

    @Test
    fun `case-insensitive props key validation catches Field_Key, fieldKey, ChartType, OntologyUri, ActionUri`() {
        val badPayloads = listOf(
            """{"blocks":[{"type":"MetricStrip","props":{"Field_Key":"not_fld"}}]}""",
            """{"blocks":[{"type":"MetricStrip","props":{"fieldKey":"customer_name"}}]}""",
            """{"blocks":[{"type":"MetricStrip","props":{"VALUE_FIELD_KEY":"amount"}}]}""",
            """{"blocks":[{"type":"MetricStrip","props":{"FieldKeys":["fld_ok","bad_key"]}}]}""",
            """{"blocks":[{"type":"MetricStrip","props":{"ChartType":"Pie3D"}}]}""",
            """{"blocks":[{"type":"MetricStrip","props":{"OntologyUri":"ontology://bad/../secret"}}]}""",
            """{"blocks":[{"type":"MetricStrip","props":{"ActionURI":"action://bad/UpperCase"}}]}""",
            """{"blocks":[{"type":"MetricStrip","props":{"Paper_Size":"B5"}}]}""",
        )
        for (payload in badPayloads) {
            val res = DefaultToneIrValidator.validateRawJson(payload)
            assertTrue(res is ToneIrValidationResult.Invalid, "Expected rejection for payload: $payload")
        }
    }

    @Test
    fun `non-finite chart values NaN and Infinity are rejected in both typed and raw JSON validation`() {
        val nanDoc = ToneIrDocument(
            blocks = listOf(
                ToneIrBlock(
                    id = "c1",
                    type = "ChartBlock",
                    chart = ToneIrChartSpec(
                        chartType = "Bar",
                        data = listOf(ToneIrChartPoint(label = "A", value = Double.NaN)),
                    ),
                ),
            ),
        )
        val nanRes = DefaultToneIrValidator.validate(nanDoc)
        assertTrue(nanRes is ToneIrValidationResult.Invalid)
        assertTrue((nanRes as ToneIrValidationResult.Invalid).issues.any { it.code == "invalid_chart_value" })

        val infSecondaryDoc = ToneIrDocument(
            blocks = listOf(
                ToneIrBlock(
                    id = "c2",
                    type = "ChartBlock",
                    chart = ToneIrChartSpec(
                        chartType = "Combo",
                        data = listOf(ToneIrChartPoint(label = "A", value = 10.0, secondary = Double.POSITIVE_INFINITY)),
                    ),
                ),
            ),
        )
        val infRes = DefaultToneIrValidator.validate(infSecondaryDoc)
        assertTrue(infRes is ToneIrValidationResult.Invalid)
        assertTrue((infRes as ToneIrValidationResult.Invalid).issues.any { it.code == "invalid_chart_value" })

        val overflowRaw = """{"blocks":[{"type":"ChartBlock","chart":{"chart_type":"Bar","data":[{"label":"X","value":1e309}]}}]}"""
        val rawRes = DefaultToneIrValidator.validateRawJson(overflowRaw)
        assertTrue(rawRes is ToneIrValidationResult.Invalid)
        assertTrue((rawRes as ToneIrValidationResult.Invalid).issues.any { it.code == "invalid_chart_value" })
    }

    @Test
    fun `validateUiEntryUrl blocks all 4 upstream ui_url bypass classes`() {
        val allowed = listOf("https://apps.fdbase.example", "https://office.fdbase.example:8443")

        val bypassVectors = listOf(
            // 1. URLDecoder fallback bypass with invalid %ZZ alongside %2e / %5c / %00
            "/apps/ext/%2e%2e/%ZZ/secret",
            "/api/v1/ext/p/%5c%ZZ/file",
            "/apps/ext/index%00.html",
            "/apps/ext/%2E%2E/secret",
            // 2. Whitespace, C0, DEL, C1 controls
            " /apps/ext/index.html",
            "/apps/ext/index.html ",
            "/apps/ext/my page.html",
            "/apps/ext/a\u0085b",
            "/apps/ext/a\u009Fb",
            "/apps/ext/a\u007Fb",
            // 3. Disallowed relative prefixes (must be /apps/ or /api/v1/ext/)
            "/admin/settings",
            "/api/v1/auth/logout",
            "/static/index.html",
            "/apps",
            // 4. Single-dot '.' and double-dot '..' segments on both relative and HTTPS
            "/apps/./index.html",
            "/apps/ext/./page.html",
            "/api/v1/ext/plugin/../other",
            "https://apps.fdbase.example/./index.html",
            "https://apps.fdbase.example/viewer/../secret",
            // 5. Absolute HTTPS userinfo@
            "https://attacker@apps.fdbase.example/index.html",
            "https://user:pass@apps.fdbase.example/index.html",
            "https://apps.fdbase.example@evil.example/index.html",
        )
        for (url in bypassVectors) {
            val res = UiManifestMobileResolver.validateUiEntryUrl(url, allowed)
            assertTrue(res is UiEntryUrlValidationResult.Invalid, "Expected bypass vector rejected: '$url', got $res")
        }

        // Empty allowed origins rejects external HTTPS
        val noAllowedRes = UiManifestMobileResolver.validateUiEntryUrl("https://apps.fdbase.example/index.html", emptyList())
        assertTrue(noAllowedRes is UiEntryUrlValidationResult.Invalid)

        // Default :443 normalization still matches https://apps.fdbase.example
        val port443 = UiManifestMobileResolver.validateUiEntryUrl("https://apps.fdbase.example:443/viewer/index.html", allowed)
        assertTrue(port443 is UiEntryUrlValidationResult.Valid)

        // Unlisted relative path fails validateUiEntryUrl and is stripped to safeEntryUrl=null on SUMMARY_CARD
        assertTrue(UiManifestMobileResolver.validateUiEntryUrl("/ext/office/preview.html", allowed) is UiEntryUrlValidationResult.Invalid)
        val legacySlot = com.fdbase.mobile.core.model.UiManifestSlot(
            id = "legacy_office",
            slot = "space.previewTab",
            extension = "office.wopi",
            title = "Office",
            renderTier = "l2_iframe",
            entryUrl = "/ext/office/preview.html",
            meta = com.fdbase.mobile.core.model.UiManifestSlotMeta(
                platforms = listOf("desktop"),
                mobileFallback = com.fdbase.mobile.core.model.MobileFallbackPolicy(
                    mode = com.fdbase.mobile.core.model.MobileFallbackMode.SUMMARY_CARD,
                ),
            ),
        )
        val degraded = UiManifestMobileResolver.resolve(legacySlot, allowed)
        assertTrue(degraded is UiManifestSlotDecision.RenderSummaryCard)
        assertEquals(null, (degraded as UiManifestSlotDecision.RenderSummaryCard).safeEntryUrl)

        // Traversal inside unlisted relative path is still hard-rejected
        val traversalSlot = legacySlot.copy(entryUrl = "/ext/office/../secret.html")
        assertTrue(UiManifestMobileResolver.resolve(traversalSlot, allowed) is UiManifestSlotDecision.Rejected)
    }

    @Test
    fun `UiManifestMobileResolver resolveFromJsonElement catches raw-key XSS in meta tone_ir`() {
        val maliciousSlotJson = """
            {
              "id": "bad-raw-key",
              "slot": "view.route",
              "extension": "ext-pm",
              "title": "Bad",
              "render_tier": "l1_block",
              "meta": {
                "platforms": ["mobile"],
                "tone_ir": {
                  "schema_version": "tone.blocks/v1",
                  "blocks": [
                    {
                      "type": "MetricStrip",
                      "title": "Safe Title",
                      "<script>alert(1)</script>": "sneaky"
                    }
                  ]
                }
              }
            }
        """.trimIndent()

        val decision = UiManifestMobileResolver.resolveFromJsonElement(json.parseToJsonElement(maliciousSlotJson))
        assertTrue(decision is UiManifestSlotDecision.Rejected, "Raw JSON object-key XSS must be rejected, got $decision")
    }

    @Test
    fun `chart math helpers sanitize non-finite values, cap funnel, support zero baseline, and avoid BreakdownBar overflow`() {
        val raw = listOf(
            ToneIrChartPoint("ok", 10.0, secondary = Double.NaN),
            ToneIrChartPoint("nan", Double.NaN),
            ToneIrChartPoint("inf", Double.POSITIVE_INFINITY),
            ToneIrChartPoint("neg", -25.0, secondary = 0.5),
        )
        val clean = sanitizeChartPoints(raw)
        assertEquals(2, clean.size)
        assertEquals(null, clean[0].secondary)
        assertEquals(0.5, clean[1].secondary)

        val hugeFunnel = List(5_000) { i -> ToneIrChartPoint("S$i", (5_000 - i).toDouble()) }
        val capped = capFunnelStages(hugeFunnel, MAX_FUNNEL_STAGES)
        assertEquals(MAX_FUNNEL_STAGES, capped.size)
        assertTrue(capped.last().label.contains("其余"))

        val mixedScale = ZeroBaselineScale.fromValues(listOf(-50.0, 150.0))
        assertEquals(0.75f, mixedScale.zeroFractionFromTop, 1e-4f)
        assertEquals(0f, mixedScale.yFractionFromTop(150.0), 1e-4f)
        assertEquals(1f, mixedScale.yFractionFromTop(-50.0), 1e-4f)

        val widths = computeBreakdownSegmentWidths(
            values = List(50) { 1.0 } + listOf(10_000.0),
            usableWidth = 200f,
            minSegmentWidth = 8f,
        )
        assertTrue(widths.sum() <= 200.01f, "BreakdownBar widths sum ${widths.sum()} must never overflow usableWidth 200")
        assertTrue(widths.all { it > 0f })

        // Verify MatrixHeatmap contrast invariant across all Light & Dark sequential fills
        listOf(ToneTokens.LightColors, ToneTokens.DarkColors).forEach { p ->
            listOf(p.chartSeq1, p.chartSeq2, p.chartSeq3, p.chartSeq4, p.chartSeq5).forEach { fill ->
                val ink = ToneContrast.bestInkOn(fill)
                assertTrue(ToneContrast.contrastRatio(ink, fill) >= ToneContrast.MIN_TEXT_CONTRAST)
            }
        }
    }

    @Test
    fun `block helper functions handle Kanban groupByFieldKey, Form number validation, Approval risk & status, and Metric polarity`() {
        val lane = ToneIrColumn(fieldKey = "fld_lane_approval", label = "特批审核")
        val itemByFldStatus: JsonObject = buildJsonObject {
            put("title", "订单 PO-0841")
            put("fld_status", "fld_lane_approval")
        }
        assertTrue(matchKanbanItemToLane(itemByFldStatus, lane, groupByFieldKey = "fld_status"))
        assertFalse(matchKanbanItemToLane(itemByFldStatus, lane, groupByFieldKey = "fld_other"))

        val fields = listOf(
            ToneIrFormField(fieldKey = "fld_discount", label = "折扣", type = "number", required = true),
            ToneIrFormField(fieldKey = "fld_note", label = "说明", type = "textarea", required = true),
        )
        val errs = validateFormFieldValues(fields, mapOf("fld_discount" to "abc", "fld_note" to ""))
        assertTrue(errs["fld_discount"]?.contains("有效数字") == true)
        assertTrue(errs["fld_note"]?.contains("请填写") == true)

        assertEquals("低风险" to ToneSemanticTone.Info, mapApprovalRiskDisplay("low"))
        assertEquals("中风险" to ToneSemanticTone.Warning, mapApprovalRiskDisplay("medium"))
        assertEquals("高风险" to ToneSemanticTone.Danger, mapApprovalRiskDisplay("high"))
        assertEquals("已批准" to ToneSemanticTone.Success, mapApprovalStatusDisplay("approved"))
        assertEquals("已拒绝" to ToneSemanticTone.Danger, mapApprovalStatusDisplay("rejected"))
        assertEquals(null, mapApprovalStatusDisplay("pending"))

        assertEquals(ToneSemanticTone.Danger, resolveMetricDeltaTone("+1", "inverse"))
        assertEquals(ToneSemanticTone.Success, resolveMetricDeltaTone("-2", "inverse"))
        assertEquals(ToneSemanticTone.Success, resolveMetricDeltaTone("+12%", "positive"))
        assertEquals(ToneSemanticTone.Danger, resolveMetricDeltaTone("-5%", "higher_is_better"))
        assertEquals(ToneSemanticTone.Neutral, resolveMetricDeltaTone("+5", "neutral"))
        assertEquals(ToneSemanticTone.Neutral, resolveMetricDeltaTone("+1", "risk"))
        assertEquals(ToneSemanticTone.Neutral, resolveMetricDeltaTone("+1", "warning"))
        assertEquals(ToneSemanticTone.Neutral, resolveMetricDeltaTone("+12%", null))
        assertEquals(ToneSemanticTone.Warning, resolveMetricDeltaTone("+1", null, explicitTone = "warning"))

        // Numeric filter rejects letters and duplicate dots/dashes
        assertEquals("", filterNumericInput("chartclarify"))
        assertEquals("-12.34", filterNumericInput("-12.3.4abc"))
        assertEquals("98.5", filterNumericInput("98.5-"))

        // RunAgentButton approval deep links resolve cleanly in FdbDeepLinkParser
        val detailUri = buildApprovalDeepLink("apr-42")
        assertEquals("fdb://approvals/apr-42", detailUri)
        assertEquals(
            com.fdbase.mobile.core.model.FdbRoute.ApprovalDetail("apr-42"),
            com.fdbase.mobile.core.model.FdbDeepLinkParser.parse(detailUri),
        )
        val listUri = buildApprovalDeepLink(null)
        assertEquals("fdb://approvals", listUri)
        assertEquals(
            com.fdbase.mobile.core.model.FdbRoute.Approvals,
            com.fdbase.mobile.core.model.FdbDeepLinkParser.parse(listUri),
        )
    }
}
