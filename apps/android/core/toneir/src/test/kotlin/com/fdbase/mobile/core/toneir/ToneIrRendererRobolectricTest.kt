package com.fdbase.mobile.core.toneir

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsToggleable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import com.fdbase.mobile.core.model.ThemeMode
import com.fdbase.mobile.core.model.ToneIrAction
import com.fdbase.mobile.core.model.ToneIrBinding
import com.fdbase.mobile.core.model.ToneIrBlock
import com.fdbase.mobile.core.model.ToneIrChartPoint
import com.fdbase.mobile.core.model.ToneIrChartSpec
import com.fdbase.mobile.core.model.ToneIrColumn
import com.fdbase.mobile.core.model.ToneIrFormField
import com.fdbase.mobile.core.tone.ToneTheme
import kotlinx.coroutines.CompletableDeferred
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

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ToneIrRendererRobolectricTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun barAndFunnelChartsHandle5000ItemsAndNonFiniteValuesWithoutConstraintsCrash() {
        val hugePoints = List(5_000) { i ->
            ToneIrChartPoint(
                label = "P$i",
                value = when (i) {
                    0 -> Double.NaN
                    1 -> Double.POSITIVE_INFINITY
                    2 -> -42.0
                    else -> (i % 100).toDouble()
                },
            )
        }

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.DARK, reducedMotion = true) {
                Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                    ToneChartCanvas(
                        spec = ToneIrChartSpec(chartType = "Bar", data = hugePoints),
                        title = "超大柱状图",
                    )
                    ToneChartCanvas(
                        spec = ToneIrChartSpec(chartType = "Funnel", data = hugePoints),
                        title = "超大漏斗图",
                    )
                }
            }
        }

        composeRule.onNodeWithText("超大柱状图").assertIsDisplayed()
        composeRule.onNodeWithText("超大漏斗图").assertIsDisplayed()
    }

    @Test
    fun donutAndBreakdownBarRenderEmptyStateOnAllZeroValues() {
        val zeroPoints = listOf(
            ToneIrChartPoint("甲", 0.0),
            ToneIrChartPoint("乙", 0.0),
        )

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = true) {
                Column {
                    ToneChartCanvas(
                        spec = ToneIrChartSpec(chartType = "Donut", data = zeroPoints),
                        title = "空环图",
                    )
                    ToneChartCanvas(
                        spec = ToneIrChartSpec(chartType = "BreakdownBar", data = zeroPoints),
                        title = "空占比条",
                    )
                }
            }
        }

        composeRule.onNodeWithText("空环图").assertIsDisplayed()
        composeRule.onNodeWithText("空占比条").assertIsDisplayed()
        composeRule.onNodeWithText("总计").assertDoesNotExist()
    }

    @Test
    fun formBlockAutoExpandsAdvancedFieldsOnValidationErrorAndUsesToneCheckbox() {
        val formBlock = ToneIrBlock(
            id = "form_test",
            type = "FormBlock",
            title = "报价单",
            binding = ToneIrBinding(
                formFields = listOf(
                    ToneIrFormField("fld_f1", "折扣", "number", required = true, default = JsonPrimitive("not_num")),
                    ToneIrFormField("fld_f2", "字段二", "text", required = false),
                    ToneIrFormField("fld_f3", "字段三", "text", required = false),
                    ToneIrFormField("fld_f4", "加急排产", "checkbox", required = false),
                    ToneIrFormField("fld_f5", "高级必填说明", "textarea", required = true),
                ),
            ),
            action = ToneIrAction(actionUri = "action://trade/submit", submitLabel = "提交报价"),
        )

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = true) {
                Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                    ToneIrBlockRenderer(block = formBlock)
                }
            }
        }

        composeRule.onNodeWithText("加急排产").assertIsToggleable()
        composeRule.onNodeWithText("高级必填说明 *").assertDoesNotExist()

        composeRule.onNodeWithText("提交报价").performScrollTo().performClick()
        composeRule.waitForIdle()

        composeRule.onNodeWithText("折扣需填写有效数字").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("请填写高级必填说明").performScrollTo().assertIsDisplayed()
    }

    @Test
    fun kanbanBlockMatchesStandardFldStatusGroupByFieldKey() {
        val kanban = ToneIrBlock(
            id = "kanban_test",
            type = "KanbanBlock",
            title = "履约泳道",
            binding = ToneIrBinding(groupByFieldKey = "fld_status"),
            columns = listOf(
                ToneIrColumn(fieldKey = "fld_lane_draft", label = "询价核算"),
                ToneIrColumn(fieldKey = "fld_lane_approval", label = "特批审核"),
            ),
            items = listOf(
                buildJsonObject {
                    put("title", "订单 PO-0841")
                    put("fld_status", "fld_lane_draft")
                },
            ),
        )

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = true) {
                ToneIrBlockRenderer(block = kanban)
            }
        }

        composeRule.onNodeWithText("订单 PO-0841").assertIsDisplayed()
    }

    @Test
    fun approvalActionCardMapsChineseRiskAndLocksDecidedStatus() {
        val pendingCard = ToneIrBlock(
            id = "app_pending",
            type = "ApprovalActionCard",
            title = "待处理审批",
            riskLevel = "medium",
            props = buildJsonObject { put("status", "pending") },
        )
        val approvedCard = ToneIrBlock(
            id = "app_done",
            type = "ApprovalActionCard",
            title = "已完成审批",
            riskLevel = "high",
            props = buildJsonObject { put("status", "approved") },
        )

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = true) {
                Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                    ToneIrBlockRenderer(block = pendingCard)
                    ToneIrBlockRenderer(block = approvedCard)
                }
            }
        }

        composeRule.onNodeWithText("中风险").assertIsDisplayed()
        composeRule.onNodeWithText("高风险").assertIsDisplayed()
        composeRule.onNodeWithText("已批准").assertIsDisplayed()
        composeRule.onNodeWithText("该审批已处理（已批准），不可重复操作。").assertIsDisplayed()
    }

    @Test
    fun dataGridPaginatesLargeDatasetAndFilterBarOpensBottomSheet() {
        val grid = ToneIrBlock(
            id = "grid_big",
            type = "DataGridBlock",
            title = "大表格",
            columns = listOf(ToneIrColumn("fld_no", "单号")),
            rows = List(45) { i -> listOf(JsonPrimitive("ORD-$i")) },
        )
        val filterBar = ToneIrBlock(
            id = "filter_bar",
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
        )
        var capturedFilter: Map<String, String> = emptyMap()

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = true) {
                Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                    ToneIrBlockRenderer(
                        block = filterBar,
                        callbacks = ToneIrCallbacks(
                            onFilterChange = { _, filters -> capturedFilter = filters },
                        ),
                    )
                    ToneIrBlockRenderer(block = grid)
                }
            }
        }

        composeRule.onNodeWithText("订单状态").performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithText("待审批").performClick()
        composeRule.waitForIdle()
        assertEquals(mapOf("fld_status" to "待审批"), capturedFilter)

        composeRule.onNodeWithText("第 1 / 3 页 · 共 45 条").performScrollTo().assertIsDisplayed()

        // Switch to virtualized LazyColumn table mode and verify first row renders cleanly
        composeRule.onNodeWithText("表格").performScrollTo().performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithText("ORD-0").assertIsDisplayed()
    }

    @Test
    fun runAgentButtonShowsRealAsyncLoadingAndSucceededFeedback() {
        val gate = CompletableDeferred<ToneIrActionStatus>()
        val block = ToneIrBlock(
            id = "run_agent_1",
            type = "RunAgentButton",
            title = "执行合规检查",
            action = ToneIrAction(actionUri = "action://trade/compliance_check"),
        )

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = true) {
                ToneIrBlockRenderer(
                    block = block,
                    callbacks = ToneIrCallbacks(
                        onActionSuspend = { _, _ -> gate.await() },
                    ),
                )
            }
        }

        composeRule.onNodeWithText("执行合规检查").performClick()
        composeRule.waitForIdle()

        gate.complete(ToneIrActionStatus.Succeeded("复核通过，无异常"))
        composeRule.waitForIdle()

        composeRule.onNodeWithText("操作已完成").assertIsDisplayed()
        composeRule.onNodeWithText("复核通过，无异常").assertIsDisplayed()
    }

    @Test
    fun approvalActionCardDebouncesDoubleTap() {
        var approveCalls = 0
        val pendingCard = ToneIrBlock(
            id = "app_debounce",
            type = "ApprovalActionCard",
            title = "防重提交审批",
            riskLevel = "low",
            props = buildJsonObject { put("status", "pending") },
        )

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = true) {
                ToneIrBlockRenderer(
                    block = pendingCard,
                    callbacks = ToneIrCallbacks(
                        onApprove = { _, _, _ -> approveCalls += 1 },
                    ),
                )
            }
        }

        composeRule.onNodeWithText("批准").performClick()
        composeRule.onNodeWithText("批准").performClick()
        composeRule.waitForIdle()
        assertEquals(1, approveCalls)
    }
}
