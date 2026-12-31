package com.fdbase.mobile.core.tone

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.fdbase.mobile.core.model.ThemeMode
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ToneMarkdownTextRobolectricTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun rendersMixedMarkdownAndCopiesCodeBlock() {
        var copiedCode: String? = null
        val markdown = """
            # 季度复盘
            
            关键结论包含 **核心指标** 与 `sync_outbox` 任务，详见 [审批详情](fdb://approvals/apr-1)。
            
            - 第一条建议
            - 第二条建议
            
            > 离线草稿会在恢复联网后自动投递。
            
            ---
            
            ```kotlin
            val ok = true
            ```
        """.trimIndent()

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = true) {
                ToneMarkdownText(
                    markdown = markdown,
                    onCopyCode = { copiedCode = it },
                )
            }
        }

        composeRule.onNodeWithText("季度复盘").assertIsDisplayed()
        composeRule.onNodeWithText("第一条建议").assertIsDisplayed()
        composeRule.onNodeWithText("kotlin").assertIsDisplayed()
        composeRule.onNodeWithText("val ok = true").assertIsDisplayed()

        composeRule.onNodeWithContentDescription("复制代码块").performClick()
        composeRule.waitForIdle()
        assertEquals("val ok = true", copiedCode)
        composeRule.onNodeWithText("已复制").assertIsDisplayed()
    }

    @Test
    fun rendersUnclosedStreamingCodeFenceAndEmptyInputSafely() {
        val streaming = """
            正在流式输出 **未闭合文本
            
            ```sql
            SELECT * FROM orders
        """.trimIndent()

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.DARK, reducedMotion = true) {
                ToneMarkdownText(markdown = "")
                ToneMarkdownText(markdown = streaming)
            }
        }

        composeRule.onNodeWithText("sql").assertIsDisplayed()
        composeRule.onNodeWithText("SELECT * FROM orders").assertIsDisplayed()
    }

    @Test
    fun rendersGfmTableTaskListStrikethroughAndImageCaption() {
        val markdown = """
            | 指标 | 数值 |
            | :--- | ---: |
            | 待审批 | 3 |
            | 已完成 | 18 |

            旧策略 ~~已下线~~，预览 ![架构图](fdb://spaces/demo/arch.png)

            - [x] 已核对数据
            - [ ] 待发布说明
        """.trimIndent()

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = true) {
                ToneMarkdownText(markdown = markdown)
            }
        }

        composeRule.onNodeWithText("指标").assertIsDisplayed()
        composeRule.onNodeWithText("数值").assertIsDisplayed()
        composeRule.onNodeWithText("待审批").assertIsDisplayed()
        composeRule.onNodeWithText("18").assertIsDisplayed()
        composeRule.onNodeWithText("已核对数据").assertIsDisplayed()
        composeRule.onNodeWithText("待发布说明").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("已完成").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("未完成").assertIsDisplayed()
        composeRule.onNodeWithText("图片：架构图", substring = true).assertIsDisplayed()
    }

    @Test
    fun rendersMarkdownV2NestedListsUnderscoreEmphasisBalancedUrlsAndHighlightedCode() {
        val markdown = """
            检查 snake_case_identifier 与 _轻量强调_ 及 __关键说明__。

            - 顶层项
              - 嵌套子项
            1. 阶段一
              2. 阶段二

            查看 [Wiki](https://en.wikipedia.org/wiki/Kotlin_(programming_language)) 与 [对象详情](ontology://trade/order/PO-42) 以及 [立即执行](action://trade/run)。

            ```json
            {"status": "ok", "count": 12}
            ```
        """.trimIndent()

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = true) {
                ToneMarkdownText(markdown = markdown)
            }
        }

        composeRule.onNodeWithText("snake_case_identifier", substring = true).assertIsDisplayed()
        composeRule.onNodeWithText("顶层项").assertIsDisplayed()
        composeRule.onNodeWithText("嵌套子项").assertIsDisplayed()
        composeRule.onNodeWithText("阶段一").assertIsDisplayed()
        composeRule.onNodeWithText("阶段二").assertIsDisplayed()
        composeRule.onNodeWithText("json").assertIsDisplayed()
        composeRule.onNodeWithText("""{"status": "ok", "count": 12}""").assertIsDisplayed()
        composeRule.onNodeWithText("Wiki", substring = true).assertIsDisplayed()
        composeRule.onNodeWithText("对象详情", substring = true).assertIsDisplayed()
        composeRule.onNodeWithText("立即执行", substring = true).assertIsDisplayed()
    }
}
