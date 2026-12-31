package com.fdbase.mobile.core.toneir

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import com.fdbase.mobile.core.model.ThemeMode
import com.fdbase.mobile.core.model.ToneIrAction
import com.fdbase.mobile.core.model.ToneIrBinding
import com.fdbase.mobile.core.model.ToneIrBlock
import com.fdbase.mobile.core.model.ToneIrColumn
import com.fdbase.mobile.core.model.ToneIrDocument
import com.fdbase.mobile.core.model.ToneIrFormField
import com.fdbase.mobile.core.tone.ToneTheme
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
class ToneIrReactiveFilterAndExportRobolectricTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun filterBarReactivelyFiltersSiblingDataGridRowsAndResetsCleanly() {
        var latestCallbackFilters: Map<String, String> = emptyMap()
        val doc = ToneIrDocument(
            title = "订单中心",
            blocks = listOf(
                ToneIrBlock(
                    id = "filter_orders",
                    type = "FilterBarBlock",
                    items = listOf(
                        buildJsonObject {
                            put("field_key", "fld_status")
                            put("label", "状态")
                            put(
                                "options",
                                buildJsonArray {
                                    add(JsonPrimitive("待审批"))
                                    add(JsonPrimitive("已放行"))
                                    add(JsonPrimitive("已取消"))
                                },
                            )
                        },
                    ),
                ),
                ToneIrBlock(
                    id = "grid_orders",
                    type = "DataGridBlock",
                    title = "订单列表",
                    columns = listOf(
                        ToneIrColumn("fld_no", "单号"),
                        ToneIrColumn("fld_status", "状态"),
                    ),
                    rows = listOf(
                        listOf(JsonPrimitive("PO-1001"), JsonPrimitive("待审批")),
                        listOf(JsonPrimitive("PO-1002"), JsonPrimitive("已放行")),
                    ),
                ),
            ),
        )

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = true) {
                Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                    ToneIrDocumentRenderer(
                        document = doc,
                        callbacks = ToneIrCallbacks(
                            onFilterChange = { _, filters -> latestCallbackFilters = filters },
                        ),
                    )
                }
            }
        }

        // Initially both rows are visible
        composeRule.onNodeWithText("PO-1001").assertIsDisplayed()
        composeRule.onNodeWithText("PO-1002").assertIsDisplayed()

        // Tap filter chip -> select "待审批"
        composeRule.onNode(hasText("状态") and hasClickAction()).performClick()
        composeRule.waitForIdle()
        composeRule.onNode(hasText("待审批") and hasClickAction()).performClick()
        composeRule.waitForIdle()

        assertEquals(mapOf("fld_status" to "待审批"), latestCallbackFilters)
        composeRule.onNodeWithText("PO-1001").assertIsDisplayed()
        composeRule.onNodeWithText("PO-1002").assertDoesNotExist()

        // Select "已取消" -> 0 rows match -> empty state with "清空筛选" recovery
        composeRule.onNode(hasText("状态: 待审批") and hasClickAction()).performClick()
        composeRule.waitForIdle()
        composeRule.onNode(hasText("已取消") and hasClickAction()).performClick()
        composeRule.waitForIdle()

        composeRule.onNodeWithText("未找到匹配的记录").assertIsDisplayed()
        composeRule.onNodeWithText("清空筛选").performClick()
        composeRule.waitForIdle()

        // Reset restores all rows
        composeRule.onNodeWithText("PO-1001").assertIsDisplayed()
        composeRule.onNodeWithText("PO-1002").assertIsDisplayed()
    }

    @Test
    fun exportDocButtonDebouncesAndShowsFeedbackBanner() {
        var exportCalls = 0
        var lastFormat = ""
        val exportBlock = ToneIrBlock(
            id = "export_csv_1",
            type = "ExportDocButton",
            title = "导出对账单",
            action = ToneIrAction(
                actionUri = "action://trade/export",
                format = "csv",
                paperSize = "A4",
            ),
        )

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = true) {
                ToneIrBlockRenderer(
                    block = exportBlock,
                    callbacks = ToneIrCallbacks(
                        onExport = { _, fmt, _ ->
                            exportCalls += 1
                            lastFormat = fmt
                        },
                    ),
                )
            }
        }

        composeRule.onNodeWithText("导出对账单").performClick()
        composeRule.onNodeWithText("导出对账单").performClick()
        composeRule.mainClock.advanceTimeBy(250L)
        composeRule.waitForIdle()

        assertEquals(1, exportCalls)
        assertEquals("csv", lastFormat)
        composeRule.onNodeWithText("操作已完成").assertIsDisplayed()
        composeRule.onNodeWithText("已生成 CSV (A4) 导出内容").assertIsDisplayed()
    }

    @Test
    fun runAgentAndFormBlocksShowPerBlockFallbackStatusWithPartialCallbacks() {
        var actionTriggered = 0
        var formSubmitted = 0
        val runBlock = ToneIrBlock(
            id = "run_sync_1",
            type = "RunAgentButton",
            title = "启动复核",
            action = ToneIrAction(actionUri = "action://trade/review"),
        )
        val formBlock = ToneIrBlock(
            id = "form_quick_1",
            type = "FormBlock",
            title = "备注表单",
            binding = ToneIrBinding(
                formFields = listOf(
                    ToneIrFormField(
                        fieldKey = "fld_note",
                        label = "备注",
                        type = "text",
                        required = true,
                        default = JsonPrimitive("正常放行"),
                    ),
                ),
            ),
            action = ToneIrAction(actionUri = "action://trade/note", submitLabel = "保存备注"),
        )

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = true) {
                Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                    ToneIrBlockRenderer(
                        block = runBlock,
                        callbacks = ToneIrCallbacks(
                            onAction = { _, _ -> actionTriggered += 1 },
                        ),
                    )
                    ToneIrBlockRenderer(
                        block = formBlock,
                        callbacks = ToneIrCallbacks(
                            onFormSubmit = { _, _, _ -> formSubmitted += 1 },
                        ),
                    )
                }
            }
        }

        composeRule.onNodeWithText("启动复核").performClick()
        composeRule.mainClock.advanceTimeBy(250L)
        composeRule.waitForIdle()
        assertEquals(1, actionTriggered)
        composeRule.onNodeWithText("已触发「启动复核」").assertIsDisplayed()

        composeRule.onNodeWithText("保存备注").performScrollTo().performClick()
        composeRule.mainClock.advanceTimeBy(250L)
        composeRule.waitForIdle()
        assertEquals(1, formSubmitted)
        composeRule.onNodeWithText("已提交「备注表单」").performScrollTo().assertIsDisplayed()
    }
}
