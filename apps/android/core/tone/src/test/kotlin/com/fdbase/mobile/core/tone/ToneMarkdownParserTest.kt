package com.fdbase.mobile.core.tone

import com.fdbase.mobile.core.tone.tokens.ToneTokens
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ToneMarkdownParserTest {

    @Test
    fun parsesMixedMarkdownBlocksAndInlines() {
        val sample = """
            # 一级标题
            ## 二级标题
            ### 三级标题

            普通段落包含 **加粗**、*斜体*、`inline_code` 与 [审批单](fdb://approvals/apr-1)。

            - 无序项 A
            - 无序项 **B**

            1. 第一步
            2. 第二步

            > 这是一段引用说明

            ---

            ```kotlin
            val total = 42
            println(total)
            ```
        """.trimIndent()

        val blocks = ToneMarkdownParser.parse(sample)
        assertEquals(9, blocks.size)

        val h1 = blocks[0] as ToneMarkdownBlock.Heading
        assertEquals(1, h1.level)
        assertEquals(listOf(ToneMarkdownInline.Text("一级标题")), h1.inlines)

        val h2 = blocks[1] as ToneMarkdownBlock.Heading
        assertEquals(2, h2.level)

        val h3 = blocks[2] as ToneMarkdownBlock.Heading
        assertEquals(3, h3.level)

        val para = blocks[3] as ToneMarkdownBlock.Paragraph
        assertTrue(para.inlines.any { it is ToneMarkdownInline.Bold })
        assertTrue(para.inlines.any { it is ToneMarkdownInline.Italic })
        assertTrue(para.inlines.any { it == ToneMarkdownInline.InlineCode("inline_code") })
        assertTrue(para.inlines.any { it == ToneMarkdownInline.Link("审批单", "fdb://approvals/apr-1") })

        val ul = blocks[4] as ToneMarkdownBlock.UnorderedList
        assertEquals(2, ul.items.size)

        val ol = blocks[5] as ToneMarkdownBlock.OrderedList
        assertEquals(2, ol.items.size)
        assertEquals(1, ol.items[0].number)
        assertEquals(2, ol.items[1].number)

        val quote = blocks[6] as ToneMarkdownBlock.BlockQuote
        assertEquals(1, quote.paragraphs.size)

        assertTrue(blocks[7] is ToneMarkdownBlock.HorizontalRule)

        val code = blocks[8] as ToneMarkdownBlock.CodeBlock
        assertEquals("kotlin", code.language)
        assertEquals("val total = 42\nprintln(total)", code.code)
        assertFalse(code.isUnclosed)
    }

    @Test
    fun degradesGracefullyOnUnclosedStreamingMarkersAndCodeFence() {
        val streaming = """
            正在生成 **未闭合加粗 与 `未闭合行内代码 和 [未闭合链接](fdb://spaces/demo

            ```json
            {"status": "streaming",
        """.trimIndent()

        val blocks = ToneMarkdownParser.parse(streaming)
        assertEquals(2, blocks.size)

        val para = blocks[0] as ToneMarkdownBlock.Paragraph
        assertTrue(para.inlines.isNotEmpty())
        val renderedText = para.inlines.filterIsInstance<ToneMarkdownInline.Text>().joinToString("") { it.value }
        assertTrue(renderedText.contains("**未闭合加粗"))

        val code = blocks[1] as ToneMarkdownBlock.CodeBlock
        assertEquals("json", code.language)
        assertTrue(code.isUnclosed)
        assertTrue(code.code.contains("\"status\""))
    }

    @Test
    fun handlesEmptyBlankAndVeryLongInputsWithoutFailure() {
        assertTrue(ToneMarkdownParser.parse("").isEmpty())
        assertTrue(ToneMarkdownParser.parse("   \n\t\n  ").isEmpty())

        val longParagraph = buildString {
            repeat(5_000) { idx ->
                append("片段$idx **加粗** ")
            }
        }
        val blocks = ToneMarkdownParser.parse(longParagraph)
        assertEquals(1, blocks.size)
        assertTrue(blocks[0] is ToneMarkdownBlock.Paragraph)

        val unclosedStars = "*".repeat(10_000)
        val starBlocks = ToneMarkdownParser.parse(unclosedStars)
        assertTrue(starBlocks.isNotEmpty())
    }

    @Test
    fun parsesGfmTableWithAlignmentsAndEscapedPipes() {
        val sample = """
            | 指标 | 当前值 | 变化 |
            | :--- | :---: | ---: |
            | 活跃空间 | **12** | +2 |
            | A\|B 测试 | `ok` | 0% |
        """.trimIndent()

        val blocks = ToneMarkdownParser.parse(sample)
        assertEquals(1, blocks.size)
        val table = blocks[0] as ToneMarkdownBlock.Table
        assertEquals(3, table.headers.size)
        assertEquals(
            listOf(
                TableColumnAlignment.Start,
                TableColumnAlignment.Center,
                TableColumnAlignment.End,
            ),
            table.alignments,
        )
        assertEquals(2, table.rows.size)
        assertEquals(listOf(ToneMarkdownInline.Text("A|B 测试")), table.rows[1][0])
        assertTrue(table.rows[0][1].any { it is ToneMarkdownInline.Bold })
    }

    @Test
    fun parsesStrikethroughTaskListsAndImages() {
        val sample = """
            旧方案 ~~已废弃~~，查看 ![架构图](fdb://spaces/demo/arch.png) 与 ![](fdb://spaces/demo/empty.png)。

            - [x] 完成表格渲染
            - [ ] 校验暗色对比度
        """.trimIndent()

        val blocks = ToneMarkdownParser.parse(sample)
        assertEquals(2, blocks.size)

        val para = blocks[0] as ToneMarkdownBlock.Paragraph
        assertTrue(para.inlines.any { it is ToneMarkdownInline.Strikethrough })
        assertTrue(para.inlines.any { it == ToneMarkdownInline.Image("架构图", "fdb://spaces/demo/arch.png") })
        assertTrue(para.inlines.any { it == ToneMarkdownInline.Image("", "fdb://spaces/demo/empty.png") })

        val tasks = blocks[1] as ToneMarkdownBlock.TaskList
        assertEquals(2, tasks.items.size)
        assertTrue(tasks.items[0].checked)
        assertFalse(tasks.items[1].checked)
    }

    @Test
    fun parsesNestedUnorderedAndOrderedListsPreservingIndentLevels() {
        val sample = """
            - 一级条目
              - 二级条目 A
                - 三级条目 A1
              - 二级条目 B

            1. 顶层步骤
              1. 子步骤一
                2. 孙步骤二
        """.trimIndent()

        val blocks = ToneMarkdownParser.parse(sample)
        assertEquals(2, blocks.size)

        val ul = blocks[0] as ToneMarkdownBlock.UnorderedList
        assertEquals(4, ul.items.size)
        assertEquals(listOf(0, 1, 2, 1), ul.indentLevels)

        val ol = blocks[1] as ToneMarkdownBlock.OrderedList
        assertEquals(3, ol.items.size)
        assertEquals(listOf(0, 1, 2), ol.items.map { it.indentLevel })
        assertEquals(listOf(1, 1, 2), ol.items.map { it.number })
    }

    @Test
    fun parsesUnderscoreEmphasisWithoutBreakingSnakeCaseIdentifiers() {
        val sample = "保持 snake_case_identifiers 与 foo__bar__baz 原样，同时支持 _斜体_ 与 __粗体__。"
        val blocks = ToneMarkdownParser.parse(sample)
        assertEquals(1, blocks.size)
        val para = blocks[0] as ToneMarkdownBlock.Paragraph

        val plainText = para.inlines
            .filterIsInstance<ToneMarkdownInline.Text>()
            .joinToString("") { it.value }
        assertTrue(plainText.contains("snake_case_identifiers"))
        assertTrue(plainText.contains("foo__bar__baz"))

        assertTrue(
            para.inlines.any {
                it is ToneMarkdownInline.Italic && it.children == listOf(ToneMarkdownInline.Text("斜体"))
            },
        )
        assertTrue(
            para.inlines.any {
                it is ToneMarkdownInline.Bold && it.children == listOf(ToneMarkdownInline.Text("粗体"))
            },
        )
    }

    @Test
    fun parsesBalancedParenthesesInUrlsAndInternalSchemes() {
        val sample = "参考 [Wiki](https://en.wikipedia.org/wiki/Kotlin_(programming_language))、" +
            "[订单对象](ontology://trade/order/PO-1)、[触发审核](action://trade/approve) 与 [审批中心](fdb://approvals/apr-9)。"
        val blocks = ToneMarkdownParser.parse(sample)
        assertEquals(1, blocks.size)
        val links = (blocks[0] as ToneMarkdownBlock.Paragraph).inlines.filterIsInstance<ToneMarkdownInline.Link>()

        assertEquals(4, links.size)
        assertEquals(
            ToneMarkdownInline.Link("Wiki", "https://en.wikipedia.org/wiki/Kotlin_(programming_language)"),
            links[0],
        )
        assertEquals(ToneMarkdownInline.Link("订单对象", "ontology://trade/order/PO-1"), links[1])
        assertEquals(ToneMarkdownInline.Link("触发审核", "action://trade/approve"), links[2])
        assertEquals(ToneMarkdownInline.Link("审批中心", "fdb://approvals/apr-9"), links[3])

        assertFalse(isInternalInteractiveScheme(links[0].url))
        assertTrue(isInternalInteractiveScheme(links[1].url))
        assertTrue(isInternalInteractiveScheme(links[2].url))
        assertTrue(isInternalInteractiveScheme(links[3].url))
    }

    @Test
    fun highlightsSupportedLanguagesUsingToneSemanticTokensOnly() {
        val light = ToneTokens.LightColors
        val dark = ToneTokens.DarkColors

        // JSON: key, string, number, boolean
        val json = """{"status": "ok", "count": 42, "active": true}"""
        val jsonAnnotated = highlightCodeBlock(json, "json", light)
        assertEquals(json, jsonAnnotated.text)
        assertTrue(jsonAnnotated.spanStyles.any { it.item.color == light.aiInk })
        assertTrue(jsonAnnotated.spanStyles.any { it.item.color == light.successInk })
        assertTrue(jsonAnnotated.spanStyles.any { it.item.color == light.warningInk })
        assertTrue(jsonAnnotated.spanStyles.any { it.item.color == light.infoInk })

        // Kotlin: keyword, string, number, comment
        val kt = """
            // 计算总和
            val total = 99
            val msg = "ready"
        """.trimIndent()
        val ktAnnotated = highlightCodeBlock(kt, "kt", dark)
        assertTrue(ktAnnotated.spanStyles.any { it.item.color == dark.inkFaint })
        assertTrue(ktAnnotated.spanStyles.any { it.item.color == dark.infoInk })
        assertTrue(ktAnnotated.spanStyles.any { it.item.color == dark.warningInk })
        assertTrue(ktAnnotated.spanStyles.any { it.item.color == dark.successInk })

        // SQL, YAML, Python, Bash
        assertTrue(highlightCodeBlock("SELECT count FROM orders WHERE id = 7 -- ok", "sql", light).spanStyles.size >= 4)
        assertTrue(highlightCodeBlock("# cfg\nmode: \"fast\"\nretries: 3\nenabled: true", "yaml", light).spanStyles.size >= 4)
        assertTrue(highlightCodeBlock("def run(x):\n    return \"ok\" # done", "py", dark).spanStyles.size >= 3)
        assertTrue(highlightCodeBlock("#!/bin/sh\nexport ENV=\"prod\"\necho \$ENV", "sh", dark).spanStyles.size >= 3)

        // Unknown language stays plain without throwing
        val plain = highlightCodeBlock("raw text", "unknown_lang", light)
        assertEquals("raw text", plain.text)
        assertTrue(plain.spanStyles.isEmpty())
    }
}
