package com.fdbase.mobile.core.toneir

import com.fdbase.mobile.core.model.ToneIrBinding
import com.fdbase.mobile.core.model.ToneIrBlock
import com.fdbase.mobile.core.model.ToneIrChartPoint
import com.fdbase.mobile.core.model.ToneIrChartSpec
import com.fdbase.mobile.core.model.ToneIrColumn
import com.fdbase.mobile.core.model.ToneIrDocument
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ToneIrDocumentExporterTest {

    private fun sampleDocument(): ToneIrDocument = ToneIrDocument(
        title = "季度经营汇总",
        description = "华东与华南区核心指标",
        root = ToneIrBlock(
            id = "page_export",
            type = "AppPage",
            title = "经营总览",
            children = listOf(
                ToneIrBlock(
                    id = "metrics_1",
                    type = "MetricStrip",
                    title = "关键指标",
                    items = listOf(
                        buildJsonObject {
                            put("label", "成交额")
                            put("value", "¥284万")
                            put("delta", "+12.4%")
                        },
                    ),
                ),
                ToneIrBlock(
                    id = "props_1",
                    type = "PropertyDrawer",
                    title = "客户档案",
                    items = listOf(
                        buildJsonObject {
                            put("label", "主体名称")
                            put("value", "华东精密制造")
                        },
                    ),
                ),
                ToneIrBlock(
                    id = "grid_1",
                    type = "DataGridBlock",
                    title = "订单明细",
                    columns = listOf(
                        ToneIrColumn("fld_no", "单号"),
                        ToneIrColumn("fld_note", "备注"),
                        ToneIrColumn("fld_status", "状态"),
                    ),
                    rows = listOf(
                        listOf(
                            JsonPrimitive("PO-0841"),
                            JsonPrimitive("=CMD|' /C calc'!A0"),
                            JsonPrimitive("待审批"),
                        ),
                        listOf(
                            JsonPrimitive("PO-0842"),
                            JsonPrimitive("包含,逗号与\"引号\""),
                            JsonPrimitive("已放行"),
                        ),
                    ),
                ),
                ToneIrBlock(
                    id = "kanban_1",
                    type = "KanbanBlock",
                    title = "履约看板",
                    binding = ToneIrBinding(groupByFieldKey = "fld_status"),
                    columns = listOf(
                        ToneIrColumn("draft", "询价"),
                        ToneIrColumn("done", "完成"),
                    ),
                    items = listOf(
                        buildJsonObject {
                            put("title", "华东批次 #18")
                            put("subtitle", "优先级高")
                            put("fld_status", "draft")
                        },
                    ),
                ),
                ToneIrBlock(
                    id = "diff_1",
                    type = "DiffReviewBlock",
                    title = "变更核对",
                    items = listOf(
                        buildJsonObject {
                            put("label", "交付日期")
                            put("before", "2026-12-28")
                            put("after", "2027-01-05")
                        },
                    ),
                ),
                ToneIrBlock(
                    id = "chart_1",
                    type = "ChartBlock",
                    title = "季度趋势",
                    chart = ToneIrChartSpec(
                        chartType = "Bar",
                        data = listOf(
                            ToneIrChartPoint("Q1", 42.0),
                            ToneIrChartPoint("Q2", 68.5),
                        ),
                    ),
                ),
            ),
        ),
    )

    @Test
    fun sanitizeCsvCellNeutralizesAllFormulaInjectionPrefixesAndQuotesSafely() {
        assertEquals("'=SUM(A1:A2)", sanitizeCsvCell("=SUM(A1:A2)"))
        assertEquals("'+cmd", sanitizeCsvCell("+cmd"))
        assertEquals("'-1+1", sanitizeCsvCell("-1+1"))
        assertEquals("'@SUM(1)", sanitizeCsvCell("@SUM(1)"))
        assertEquals("'\t1+1", sanitizeCsvCell("\t1+1"))
        assertEquals("\"' =HYPERLINK(\"\"http://evil\"\")\"", sanitizeCsvCell(" =HYPERLINK(\"http://evil\")"))
        assertEquals("\"hello, \"\"world\"\"\"", sanitizeCsvCell("hello, \"world\""))
        assertEquals("PO-0841", sanitizeCsvCell("PO-0841"))
    }

    @Test
    fun exportsDeterministicCsvWithFormulaProtection() {
        val csv = ToneIrDocumentExporter.export(sampleDocument(), ToneIrExportFormat.CSV)
        assertTrue(csv.contains("指标,数值,变化"))
        assertTrue(csv.contains("成交额,¥284万,'+12.4%"))
        assertTrue(csv.contains("单号,备注,状态"))
        assertTrue(csv.contains("PO-0841,'=CMD|' /C calc'!A0,待审批"))
        assertTrue(csv.contains("PO-0842,\"包含,逗号与\"\"引号\"\"\",已放行"))
        assertTrue(csv.contains("询价,华东批次 #18,优先级高"))
        assertTrue(csv.contains("交付日期,2026-12-28,2027-01-05"))
        assertTrue(csv.contains("Q1,42"))
        assertTrue(csv.contains("Q2,68.5"))
    }

    @Test
    fun exportsCleanMarkdownAcrossAllSupportedBlocks() {
        val md = ToneIrDocumentExporter.export(sampleDocument(), "markdown")
        assertTrue(md.startsWith("# 季度经营汇总"))
        assertTrue(md.contains("## 关键指标"))
        assertTrue(md.contains("- **成交额**: ¥284万 (+12.4%)"))
        assertTrue(md.contains("## 订单明细"))
        assertTrue(md.contains("| 单号 | 备注 | 状态 |"))
        assertTrue(md.contains("## 履约看板"))
        assertTrue(md.contains("### 询价"))
        assertTrue(md.contains("- 华东批次 #18 — 优先级高"))
        assertTrue(md.contains("## 变更核对"))
        assertTrue(md.contains("| 交付日期 | 2026-12-28 | 2027-01-05 |"))
        assertTrue(md.contains("## 季度趋势"))
    }

    @Test
    fun exportsValidStructuredJson() {
        val jsonText = ToneIrDocumentExporter.export(sampleDocument(), "json")
        val parsed = Json.parseToJsonElement(jsonText).jsonObject
        assertEquals(ToneIrDocument.SCHEMA_VERSION, parsed["schema_version"]?.jsonPrimitive?.content)
        assertEquals("季度经营汇总", parsed["title"]?.jsonPrimitive?.content)
        val sections = parsed["sections"]?.jsonArray.orEmpty()
        assertEquals(6, sections.size)
        assertEquals("MetricStrip", sections[0].jsonObject["type"]?.jsonPrimitive?.content)
        assertEquals("DataGridBlock", sections[2].jsonObject["type"]?.jsonPrimitive?.content)
        assertEquals("ChartBlock", sections[5].jsonObject["type"]?.jsonPrimitive?.content)
    }
}
