package com.fdbase.mobile.core.toneir

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.unit.Density
import com.fdbase.mobile.core.model.ThemeMode
import com.fdbase.mobile.core.model.ToneIrAction
import com.fdbase.mobile.core.model.ToneIrBinding
import com.fdbase.mobile.core.model.ToneIrBlock
import com.fdbase.mobile.core.model.ToneIrBlockKind
import com.fdbase.mobile.core.model.ToneIrChartKind
import com.fdbase.mobile.core.model.ToneIrChartPoint
import com.fdbase.mobile.core.model.ToneIrChartSpec
import com.fdbase.mobile.core.model.ToneIrColumn
import com.fdbase.mobile.core.model.ToneIrFormField
import com.fdbase.mobile.core.tone.ToneTheme
import com.github.takahirom.roborazzi.RoborazziOptions
import com.github.takahirom.roborazzi.captureRoboImage
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Golden screenshot regression suite covering ALL 14 canonical L1 Tone IR Blocks and ALL 9
 * canonical Charts across Light, Dark, and `fontScale = 1.5f`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w412dp-h2600dp-xxhdpi")
class ToneIrRoborazziTest {

    @get:Rule
    val composeRule = createComposeRule()

    private val crossPlatformOptions = RoborazziOptions(
        compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.03f),
    )

    @Test
    fun fixturesCoverAll14BlocksAndAll9Charts() {
        val observedBlocks = mutableSetOf<ToneIrBlockKind>()
        fun collectBlocks(block: ToneIrBlock) {
            block.kind?.let(observedBlocks::add)
            block.children.forEach(::collectBlocks)
        }
        (layoutAndDataBlocks() + interactiveAndActionBlocks()).forEach(::collectBlocks)
        assertEquals(ToneIrBlockKind.entries.toSet(), observedBlocks)

        val observedCharts = all9ChartSpecs().mapNotNull { it.second.kind }.toSet()
        assertEquals(ToneIrChartKind.entries.toSet(), observedCharts)
    }

    @Test
    fun toneIrLayoutAndDataBlocksLight() =
        captureBlocks(layoutAndDataBlocks(), ThemeMode.LIGHT, 1.0f, "toneir_blocks_layout_light.png")

    @Test
    fun toneIrLayoutAndDataBlocksDark() =
        captureBlocks(layoutAndDataBlocks(), ThemeMode.DARK, 1.0f, "toneir_blocks_layout_dark.png")

    @Test
    fun toneIrLayoutAndDataBlocksFontScale150() =
        captureBlocks(layoutAndDataBlocks(), ThemeMode.LIGHT, 1.5f, "toneir_blocks_layout_fontscale_1_5.png")

    @Test
    fun toneIrInteractiveBlocksLight() =
        captureBlocks(interactiveAndActionBlocks(), ThemeMode.LIGHT, 1.0f, "toneir_blocks_interactive_light.png")

    @Test
    fun toneIrInteractiveBlocksDark() =
        captureBlocks(interactiveAndActionBlocks(), ThemeMode.DARK, 1.0f, "toneir_blocks_interactive_dark.png")

    @Test
    fun toneIrInteractiveBlocksFontScale150() =
        captureBlocks(interactiveAndActionBlocks(), ThemeMode.LIGHT, 1.5f, "toneir_blocks_interactive_fontscale_1_5.png")

    @Test
    fun toneIrAll9ChartsLight() =
        captureCharts(ThemeMode.LIGHT, 1.0f, "toneir_charts_all9_light.png")

    @Test
    fun toneIrAll9ChartsDark() =
        captureCharts(ThemeMode.DARK, 1.0f, "toneir_charts_all9_dark.png")

    @Test
    fun toneIrAll9ChartsFontScale150() =
        captureCharts(ThemeMode.LIGHT, 1.5f, "toneir_charts_all9_fontscale_1_5.png")

    private fun captureBlocks(
        blocks: List<ToneIrBlock>,
        themeMode: ThemeMode,
        fontScale: Float,
        fileName: String,
    ) {
        composeRule.setContent {
            val baseDensity = LocalDensity.current
            CompositionLocalProvider(
                LocalDensity provides Density(density = baseDensity.density, fontScale = fontScale),
            ) {
                ToneTheme(themeMode = themeMode, reducedMotion = true) {
                    val colors = ToneTheme.colors
                    val spacing = ToneTheme.spacing
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(colors.bg)
                            .padding(spacing.space3),
                        verticalArrangement = Arrangement.spacedBy(spacing.space3),
                    ) {
                        blocks.forEach { block ->
                            ToneIrBlockRenderer(block = block)
                        }
                    }
                }
            }
        }
        composeRule.waitForIdle()
        composeRule.onRoot().captureRoboImage(
            filePath = "src/test/snapshots/images/$fileName",
            roborazziOptions = crossPlatformOptions,
        )
    }

    private fun captureCharts(
        themeMode: ThemeMode,
        fontScale: Float,
        fileName: String,
    ) {
        val charts = all9ChartSpecs()
        composeRule.setContent {
            val baseDensity = LocalDensity.current
            CompositionLocalProvider(
                LocalDensity provides Density(density = baseDensity.density, fontScale = fontScale),
            ) {
                ToneTheme(themeMode = themeMode, reducedMotion = true) {
                    val colors = ToneTheme.colors
                    val spacing = ToneTheme.spacing
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(colors.bg)
                            .padding(spacing.space3),
                        verticalArrangement = Arrangement.spacedBy(spacing.space3),
                    ) {
                        charts.forEach { (title, spec) ->
                            ToneChartCanvas(spec = spec, title = title)
                        }
                    }
                }
            }
        }
        composeRule.waitForIdle()
        composeRule.onRoot().captureRoboImage(
            filePath = "src/test/snapshots/images/$fileName",
            roborazziOptions = crossPlatformOptions,
        )
    }

    private fun layoutAndDataBlocks(): List<ToneIrBlock> = listOf(
        ToneIrBlock(
            id = "page_1",
            type = "AppPage",
            title = "经营总览",
            children = listOf(
                ToneIrBlock(
                    id = "metrics_1",
                    type = "MetricStrip",
                    items = listOf(
                        buildJsonObject {
                            put("label", "本月成交额")
                            put("value", "¥284万")
                            put("delta", "+12.4%")
                        },
                        buildJsonObject {
                            put("label", "待处理审批")
                            put("value", "3")
                        },
                    ),
                ),
            ),
        ),
        ToneIrBlock(
            id = "split_1",
            type = "SplitMasterDetail",
            title = "订单主从视图",
            children = listOf(
                ToneIrBlock(
                    id = "tabs_1",
                    type = "TabsContainer",
                    children = listOf(
                        ToneIrBlock(
                            id = "prop_1",
                            type = "PropertyDrawer",
                            title = "客户档案",
                            items = listOf(
                                buildJsonObject {
                                    put("label", "主体名称")
                                    put("value", "华东精密制造")
                                },
                                buildJsonObject {
                                    put("label", "信用等级")
                                    put("value", "A+")
                                },
                            ),
                        ),
                    ),
                ),
            ),
        ),
        ToneIrBlock(
            id = "grid_1",
            type = "DataGridBlock",
            title = "交付排期表",
            columns = listOf(
                ToneIrColumn("fld_code", "单号"),
                ToneIrColumn("fld_status", "状态"),
            ),
            rows = listOf(
                listOf(JsonPrimitive("PO-0841"), JsonPrimitive("待审批")),
                listOf(JsonPrimitive("PO-0842"), JsonPrimitive("已排产")),
            ),
        ),
        ToneIrBlock(
            id = "kanban_1",
            type = "KanbanBlock",
            title = "履约泳道",
            binding = ToneIrBinding(groupByFieldKey = "fld_status"),
            columns = listOf(
                ToneIrColumn("draft", "询价核算"),
                ToneIrColumn("approved", "已放行"),
            ),
            items = listOf(
                buildJsonObject {
                    put("title", "华东批次 #18")
                    put("fld_status", "draft")
                },
            ),
        ),
    )

    private fun interactiveAndActionBlocks(): List<ToneIrBlock> = listOf(
        ToneIrBlock(
            id = "filter_1",
            type = "FilterBarBlock",
            items = listOf(
                buildJsonObject {
                    put("field_key", "fld_status")
                    put("label", "订单状态")
                    put(
                        "options",
                        buildJsonArray {
                            add(JsonPrimitive("待审批"))
                            add(JsonPrimitive("已放行"))
                        },
                    )
                },
            ),
        ),
        ToneIrBlock(
            id = "chart_block_1",
            type = "ChartBlock",
            title = "季度回款趋势",
            chart = ToneIrChartSpec(
                chartType = "Bar",
                data = listOf(
                    ToneIrChartPoint("Q1", 42.0),
                    ToneIrChartPoint("Q2", 68.0),
                    ToneIrChartPoint("Q3", 81.0),
                ),
            ),
        ),
        ToneIrBlock(
            id = "form_1",
            type = "FormBlock",
            title = "快速报价录入",
            binding = ToneIrBinding(
                formFields = listOf(
                    ToneIrFormField("fld_discount", "折扣系数", "number", required = true, default = JsonPrimitive("0.95")),
                    ToneIrFormField("fld_urgent", "加急排产", "checkbox", required = false),
                ),
            ),
            action = ToneIrAction(actionUri = "action://trade/submit_quote", submitLabel = "提交报价"),
        ),
        ToneIrBlock(
            id = "diff_1",
            type = "DiffReviewBlock",
            title = "排期变更核对",
            items = listOf(
                buildJsonObject {
                    put("field", "交付日期")
                    put("before", "2026-12-28")
                    put("after", "2027-01-05")
                },
            ),
        ),
        ToneIrBlock(
            id = "approval_1",
            type = "ApprovalActionCard",
            title = "特批折扣确认",
            riskLevel = "medium",
            props = buildJsonObject { put("status", "pending") },
            action = ToneIrAction(actionUri = "action://trade/approve_discount"),
        ),
        ToneIrBlock(
            id = "export_1",
            type = "ExportDocButton",
            title = "导出对账单",
            action = ToneIrAction(actionUri = "action://trade/export_statement"),
        ),
        ToneIrBlock(
            id = "agent_1",
            type = "RunAgentButton",
            title = "执行合规复核",
            action = ToneIrAction(actionUri = "action://trade/run_compliance"),
        ),
    )

    private fun all9ChartSpecs(): List<Pair<String, ToneIrChartSpec>> {
        val series = listOf(
            ToneIrChartPoint("一月", 32.0, secondary = 28.0, row = "华东", col = "一月"),
            ToneIrChartPoint("二月", 48.0, secondary = 41.0, row = "华东", col = "二月"),
            ToneIrChartPoint("三月", 64.0, secondary = 59.0, row = "华南", col = "一月"),
            ToneIrChartPoint("四月", 55.0, secondary = 52.0, row = "华南", col = "二月"),
        )
        return listOf(
            "折线面积图" to ToneIrChartSpec(chartType = "LineArea", data = series),
            "柱状图" to ToneIrChartSpec(chartType = "Bar", data = series),
            "组合图" to ToneIrChartSpec(chartType = "Combo", data = series),
            "环形图" to ToneIrChartSpec(chartType = "Donut", data = series),
            "漏斗图" to ToneIrChartSpec(chartType = "Funnel", data = series),
            "热力图" to ToneIrChartSpec(chartType = "Heatmap", data = series),
            "矩阵热力图" to ToneIrChartSpec(chartType = "MatrixHeatmap", data = series),
            "仪表盘" to ToneIrChartSpec(
                chartType = "RadialGauge",
                data = listOf(ToneIrChartPoint("达成率", 78.0)),
            ),
            "占比条" to ToneIrChartSpec(chartType = "BreakdownBar", data = series),
        )
    }
}
