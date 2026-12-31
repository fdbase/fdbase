package com.fdbase.mobile.core.tone

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.fdbase.mobile.core.tone.tokens.ToneColorPalette
import kotlinx.coroutines.delay
import java.util.Locale

@Immutable
enum class TableColumnAlignment {
    Start,
    Center,
    End,
}

@Immutable
data class TaskListItem(
    val checked: Boolean,
    val inlines: List<ToneMarkdownInline>,
    val indentLevel: Int = 0,
)

@Immutable
sealed interface ToneMarkdownBlock {
    @Immutable
    data class Heading(
        val level: Int,
        val inlines: List<ToneMarkdownInline>,
    ) : ToneMarkdownBlock

    @Immutable
    data class Paragraph(
        val inlines: List<ToneMarkdownInline>,
    ) : ToneMarkdownBlock

    @Immutable
    data class CodeBlock(
        val language: String?,
        val code: String,
        val isUnclosed: Boolean = false,
    ) : ToneMarkdownBlock

    @Immutable
    data class UnorderedList(
        val items: List<List<ToneMarkdownInline>>,
        val indentLevels: List<Int> = List(items.size) { 0 },
    ) : ToneMarkdownBlock

    @Immutable
    data class TaskList(
        val items: List<TaskListItem>,
    ) : ToneMarkdownBlock

    @Immutable
    data class OrderedList(
        val items: List<OrderedListItem>,
    ) : ToneMarkdownBlock

    @Immutable
    data class BlockQuote(
        val paragraphs: List<List<ToneMarkdownInline>>,
    ) : ToneMarkdownBlock

    @Immutable
    data class Table(
        val headers: List<List<ToneMarkdownInline>>,
        val alignments: List<TableColumnAlignment>,
        val rows: List<List<List<ToneMarkdownInline>>>,
    ) : ToneMarkdownBlock

    @Immutable
    data object HorizontalRule : ToneMarkdownBlock
}

@Immutable
data class OrderedListItem(
    val number: Int,
    val inlines: List<ToneMarkdownInline>,
    val indentLevel: Int = 0,
)

@Immutable
sealed interface ToneMarkdownInline {
    @Immutable
    data class Text(val value: String) : ToneMarkdownInline

    @Immutable
    data class Bold(val children: List<ToneMarkdownInline>) : ToneMarkdownInline

    @Immutable
    data class Italic(val children: List<ToneMarkdownInline>) : ToneMarkdownInline

    @Immutable
    data class Strikethrough(val children: List<ToneMarkdownInline>) : ToneMarkdownInline

    @Immutable
    data class InlineCode(val code: String) : ToneMarkdownInline

    @Immutable
    data class Link(val label: String, val url: String) : ToneMarkdownInline

    @Immutable
    data class Image(val alt: String, val url: String) : ToneMarkdownInline
}

/**
 * Pure Kotlin, zero-dependency, streaming-safe Markdown v2 parser for Tone UI.
 *
 * Supports GFM tables, nested unordered/ordered/task lists, underscore emphasis without
 * breaking `snake_case_identifiers`, balanced-parenthesis URLs, strikethrough, inline image
 * captions, headings, blockquotes, horizontal rules, and fenced code blocks. Uses linear-time
 * scanning with bounded nesting depth so malformed, unclosed, or very large streaming inputs
 * degrade gracefully without backtracking or crashes.
 */
object ToneMarkdownParser {
    private const val MAX_INLINE_DEPTH = 4
    private const val MAX_INPUT_CHARS = 200_000
    private const val MAX_LIST_INDENT_LEVEL = 4

    fun parse(markdown: String): List<ToneMarkdownBlock> {
        if (markdown.isBlank()) return emptyList()
        val normalized = markdown
            .let { if (it.length > MAX_INPUT_CHARS) it.substring(0, MAX_INPUT_CHARS) else it }
            .replace("\r\n", "\n")
            .replace('\r', '\n')
        val lines = normalized.split('\n')
        val blocks = mutableListOf<ToneMarkdownBlock>()
        var i = 0

        while (i < lines.size) {
            val line = lines[i]
            val trimmed = line.trim()

            if (trimmed.isEmpty()) {
                i += 1
                continue
            }

            // 1. Fenced code block (```lang ... ```)
            val fence = parseFenceOpen(trimmed)
            if (fence != null) {
                val (fenceChar, fenceLen, language) = fence
                val codeLines = mutableListOf<String>()
                var closed = false
                i += 1
                while (i < lines.size) {
                    val candidate = lines[i].trim()
                    if (isFenceClose(candidate, fenceChar, fenceLen)) {
                        closed = true
                        i += 1
                        break
                    }
                    codeLines.add(lines[i])
                    i += 1
                }
                blocks.add(
                    ToneMarkdownBlock.CodeBlock(
                        language = language,
                        code = codeLines.joinToString("\n"),
                        isUnclosed = !closed,
                    ),
                )
                continue
            }

            // 2. Horizontal rule (---, ***, ___)
            if (isHorizontalRule(trimmed)) {
                blocks.add(ToneMarkdownBlock.HorizontalRule)
                i += 1
                continue
            }

            // 3. Heading (#, ##, ###)
            val heading = parseHeading(trimmed)
            if (heading != null) {
                blocks.add(heading)
                i += 1
                continue
            }

            // 4. GFM Table (| col1 | col2 | + | --- | --- |)
            val parsedTable = tryParseTable(lines, i)
            if (parsedTable != null) {
                blocks.add(parsedTable.first)
                i = parsedTable.second
                continue
            }

            // 5. Blockquote (>)
            if (isBlockQuoteLine(line)) {
                val quoteLines = mutableListOf<List<ToneMarkdownInline>>()
                while (i < lines.size && isBlockQuoteLine(lines[i])) {
                    val content = stripBlockQuotePrefix(lines[i]).trim()
                    if (content.isNotEmpty()) {
                        quoteLines.add(parseInlines(content))
                    }
                    i += 1
                }
                if (quoteLines.isNotEmpty()) {
                    blocks.add(ToneMarkdownBlock.BlockQuote(quoteLines))
                }
                continue
            }

            // 6. Task list (- [x] / - [ ], supporting nested indentation)
            if (parseTaskListItem(line) != null) {
                val items = mutableListOf<TaskListItem>()
                while (i < lines.size) {
                    val item = parseTaskListItem(lines[i]) ?: break
                    items.add(
                        TaskListItem(
                            checked = item.checked,
                            inlines = parseInlines(item.text),
                            indentLevel = item.indentLevel,
                        ),
                    )
                    i += 1
                }
                blocks.add(ToneMarkdownBlock.TaskList(items))
                continue
            }

            // 7. Unordered list (-, *, +, supporting nested indentation)
            if (parseUnorderedListItem(line) != null) {
                val items = mutableListOf<List<ToneMarkdownInline>>()
                val indents = mutableListOf<Int>()
                while (i < lines.size) {
                    if (parseTaskListItem(lines[i]) != null) break
                    val parsed = parseUnorderedListItem(lines[i]) ?: break
                    items.add(parseInlines(parsed.text))
                    indents.add(parsed.indentLevel)
                    i += 1
                }
                blocks.add(ToneMarkdownBlock.UnorderedList(items = items, indentLevels = indents))
                continue
            }

            // 8. Ordered list (1. item, supporting nested indentation)
            if (parseOrderedListItem(line) != null) {
                val items = mutableListOf<OrderedListItem>()
                while (i < lines.size) {
                    val item = parseOrderedListItem(lines[i]) ?: break
                    items.add(
                        OrderedListItem(
                            number = item.number,
                            inlines = parseInlines(item.text),
                            indentLevel = item.indentLevel,
                        ),
                    )
                    i += 1
                }
                blocks.add(ToneMarkdownBlock.OrderedList(items))
                continue
            }

            // 9. Paragraph (collect until blank line or next block start)
            val paraLines = mutableListOf<String>()
            while (i < lines.size) {
                val current = lines[i]
                val currentTrimmed = current.trim()
                if (currentTrimmed.isEmpty()) break
                if (paraLines.isNotEmpty() && isBlockStarter(lines, i, current, currentTrimmed)) break
                paraLines.add(current)
                i += 1
            }
            if (paraLines.isNotEmpty()) {
                blocks.add(ToneMarkdownBlock.Paragraph(parseInlines(paraLines.joinToString("\n"))))
            }
        }

        return blocks
    }

    internal fun parseInlines(input: String, depth: Int = 0): List<ToneMarkdownInline> {
        if (input.isEmpty()) return emptyList()
        if (depth >= MAX_INLINE_DEPTH) return listOf(ToneMarkdownInline.Text(input))

        val result = mutableListOf<ToneMarkdownInline>()
        val textBuffer = StringBuilder()
        var i = 0
        val n = input.length

        fun flushText() {
            if (textBuffer.isNotEmpty()) {
                result.add(ToneMarkdownInline.Text(textBuffer.toString()))
                textBuffer.clear()
            }
        }

        while (i < n) {
            val ch = input[i]

            // Backslash escape for markdown punctuation
            if (ch == '\\' && i + 1 < n && input[i + 1] in "\\`*_[]()~!|") {
                textBuffer.append(input[i + 1])
                i += 2
                continue
            }

            // Inline code: `code`
            if (ch == '`') {
                val closeIdx = input.indexOf('`', startIndex = i + 1)
                if (closeIdx > i + 1) {
                    flushText()
                    result.add(ToneMarkdownInline.InlineCode(input.substring(i + 1, closeIdx)))
                    i = closeIdx + 1
                    continue
                }
                textBuffer.append(ch)
                i += 1
                continue
            }

            // Image: ![alt](url)
            if (ch == '!' && i + 1 < n && input[i + 1] == '[') {
                val parsedImage = tryParseLink(input, i + 1, allowEmptyLabel = true)
                if (parsedImage != null) {
                    flushText()
                    result.add(ToneMarkdownInline.Image(alt = parsedImage.label.trim(), url = parsedImage.url))
                    i = parsedImage.nextIndex
                    continue
                }
                textBuffer.append(ch)
                i += 1
                continue
            }

            // Link: [label](url) with balanced parenthesis support
            if (ch == '[') {
                val parsedLink = tryParseLink(input, i, allowEmptyLabel = false)
                if (parsedLink != null) {
                    flushText()
                    result.add(ToneMarkdownInline.Link(parsedLink.label, parsedLink.url))
                    i = parsedLink.nextIndex
                    continue
                }
                textBuffer.append(ch)
                i += 1
                continue
            }

            // Strikethrough: ~~text~~
            if (ch == '~' && i + 1 < n && input[i + 1] == '~') {
                val closeIdx = findClosingDoubleChar(input, i + 2, '~')
                if (closeIdx > i + 2) {
                    flushText()
                    val inner = input.substring(i + 2, closeIdx)
                    result.add(ToneMarkdownInline.Strikethrough(parseInlines(inner, depth + 1)))
                    i = closeIdx + 2
                    continue
                }
                textBuffer.append("~~")
                i += 2
                continue
            }

            // Bold: **text**
            if (ch == '*' && i + 1 < n && input[i + 1] == '*') {
                val closeIdx = findClosingDoubleChar(input, i + 2, '*')
                if (closeIdx > i + 2) {
                    flushText()
                    val inner = input.substring(i + 2, closeIdx)
                    result.add(ToneMarkdownInline.Bold(parseInlines(inner, depth + 1)))
                    i = closeIdx + 2
                    continue
                }
                textBuffer.append("**")
                i += 2
                continue
            }

            // Bold: __text__ (respecting intraword snake_case boundaries)
            if (ch == '_' && i + 1 < n && input[i + 1] == '_') {
                val prevIsWord = i > 0 && isAsciiWordChar(input[i - 1])
                val nextIsSpace = i + 2 >= n || input[i + 2].isWhitespace()
                if (!prevIsWord && !nextIsSpace) {
                    val closeIdx = findClosingDoubleUnderscore(input, i + 2)
                    if (closeIdx > i + 2) {
                        flushText()
                        val inner = input.substring(i + 2, closeIdx)
                        result.add(ToneMarkdownInline.Bold(parseInlines(inner, depth + 1)))
                        i = closeIdx + 2
                        continue
                    }
                }
                textBuffer.append("__")
                i += 2
                continue
            }

            // Italic: *text*
            if (ch == '*') {
                val closeIdx = findClosingSingleStar(input, i + 1)
                if (closeIdx > i + 1) {
                    flushText()
                    val inner = input.substring(i + 1, closeIdx)
                    result.add(ToneMarkdownInline.Italic(parseInlines(inner, depth + 1)))
                    i = closeIdx + 1
                    continue
                }
                textBuffer.append(ch)
                i += 1
                continue
            }

            // Italic: _text_ (respecting intraword snake_case boundaries)
            if (ch == '_') {
                val prevIsWord = i > 0 && isAsciiWordChar(input[i - 1])
                val nextIsSpace = i + 1 >= n || input[i + 1].isWhitespace()
                if (!prevIsWord && !nextIsSpace) {
                    val closeIdx = findClosingSingleUnderscore(input, i + 1)
                    if (closeIdx > i + 1) {
                        flushText()
                        val inner = input.substring(i + 1, closeIdx)
                        result.add(ToneMarkdownInline.Italic(parseInlines(inner, depth + 1)))
                        i = closeIdx + 1
                        continue
                    }
                }
                textBuffer.append(ch)
                i += 1
                continue
            }

            textBuffer.append(ch)
            i += 1
        }

        flushText()
        return result
    }

    private data class ParsedFence(
        val char: Char,
        val length: Int,
        val language: String?,
    )

    private data class ParsedUnorderedItem(
        val indentLevel: Int,
        val text: String,
    )

    private data class ParsedOrderedItem(
        val indentLevel: Int,
        val number: Int,
        val text: String,
    )

    private data class ParsedTaskItem(
        val indentLevel: Int,
        val checked: Boolean,
        val text: String,
    )

    private fun parseFenceOpen(trimmed: String): ParsedFence? {
        if (trimmed.length < 3) return null
        val first = trimmed[0]
        if (first != '`' && first != '~') return null
        var count = 0
        while (count < trimmed.length && trimmed[count] == first) {
            count += 1
        }
        if (count < 3) return null
        val rest = trimmed.substring(count).trim()
        if (first == '`' && rest.contains('`')) return null
        val lang = rest.substringBefore(' ').takeIf { it.isNotEmpty() }
        return ParsedFence(first, count, lang)
    }

    private fun isFenceClose(trimmed: String, fenceChar: Char, minLen: Int): Boolean {
        if (trimmed.length < minLen) return false
        return trimmed.all { it == fenceChar }
    }

    private fun isHorizontalRule(trimmed: String): Boolean {
        val compact = trimmed.replace(" ", "").replace("\t", "")
        if (compact.length < 3) return false
        val first = compact[0]
        if (first != '-' && first != '*' && first != '_') return false
        return compact.all { it == first }
    }

    private fun parseHeading(trimmed: String): ToneMarkdownBlock.Heading? {
        if (!trimmed.startsWith("#")) return null
        var level = 0
        while (level < trimmed.length && trimmed[level] == '#' && level < 6) {
            level += 1
        }
        if (level == 0 || level >= trimmed.length || trimmed[level] != ' ') return null
        val text = trimmed.substring(level + 1).trim()
        if (text.isEmpty()) return null
        return ToneMarkdownBlock.Heading(
            level = level.coerceAtMost(3),
            inlines = parseInlines(text),
        )
    }

    private fun isTableStart(lines: List<String>, index: Int): Boolean {
        if (index + 1 >= lines.size) return false
        val headerLine = lines[index].trim()
        val sepLine = lines[index + 1].trim()
        if (!headerLine.contains('|') || (!sepLine.contains('|') && !sepLine.contains('-'))) return false
        val headerCells = splitTableRow(headerLine)
        val alignments = parseTableSeparatorRow(sepLine) ?: return false
        return headerCells.isNotEmpty() && headerCells.size == alignments.size
    }

    private fun tryParseTable(lines: List<String>, startIndex: Int): Pair<ToneMarkdownBlock.Table, Int>? {
        if (!isTableStart(lines, startIndex)) return null
        val headerCells = splitTableRow(lines[startIndex].trim())
        val alignments = parseTableSeparatorRow(lines[startIndex + 1].trim()) ?: return null
        val columnCount = headerCells.size
        val headers = headerCells.map { parseInlines(it) }
        val rows = mutableListOf<List<List<ToneMarkdownInline>>>()

        var idx = startIndex + 2
        while (idx < lines.size) {
            val raw = lines[idx]
            val trimmed = raw.trim()
            if (trimmed.isEmpty() || !trimmed.contains('|')) break
            if (parseFenceOpen(trimmed) != null || parseHeading(trimmed) != null) break
            val cells = splitTableRow(trimmed)
            val normalized = List(columnCount) { col ->
                parseInlines(cells.getOrElse(col) { "" })
            }
            rows.add(normalized)
            idx += 1
        }

        return ToneMarkdownBlock.Table(
            headers = headers,
            alignments = alignments,
            rows = rows,
        ) to idx
    }

    private fun splitTableRow(trimmedLine: String): List<String> {
        var content = trimmedLine
        if (content.startsWith("|")) {
            content = content.substring(1)
        }
        if (content.endsWith("|") && !content.endsWith("\\|")) {
            content = content.substring(0, content.length - 1)
        }
        val cells = mutableListOf<String>()
        val current = StringBuilder()
        var i = 0
        while (i < content.length) {
            val ch = content[i]
            if (ch == '\\' && i + 1 < content.length && content[i + 1] == '|') {
                current.append('|')
                i += 2
                continue
            }
            if (ch == '|') {
                cells.add(current.toString().trim())
                current.clear()
                i += 1
                continue
            }
            current.append(ch)
            i += 1
        }
        cells.add(current.toString().trim())
        return cells
    }

    private fun parseTableSeparatorRow(trimmedLine: String): List<TableColumnAlignment>? {
        if (!trimmedLine.contains('-')) return null
        val cells = splitTableRow(trimmedLine)
        if (cells.isEmpty()) return null
        val alignments = mutableListOf<TableColumnAlignment>()
        for (cell in cells) {
            if (cell.isEmpty()) return null
            val startsColon = cell.startsWith(":")
            val endsColon = cell.endsWith(":") && cell.length > 1
            val core = cell.trim(':')
            if (core.isEmpty() || !core.all { it == '-' }) return null
            val alignment = when {
                startsColon && endsColon -> TableColumnAlignment.Center
                endsColon -> TableColumnAlignment.End
                else -> TableColumnAlignment.Start
            }
            alignments.add(alignment)
        }
        return alignments
    }

    private fun isBlockQuoteLine(line: String): Boolean {
        val trimmedStart = line.trimStart()
        return trimmedStart.startsWith(">")
    }

    private fun stripBlockQuotePrefix(line: String): String {
        val trimmedStart = line.trimStart()
        return if (trimmedStart.startsWith("> ")) {
            trimmedStart.substring(2)
        } else if (trimmedStart.startsWith(">")) {
            trimmedStart.substring(1)
        } else {
            line
        }
    }

    private fun measureLeadingIndent(line: String): Pair<Int, Int> {
        var idx = 0
        var spaces = 0
        while (idx < line.length) {
            when (line[idx]) {
                ' ' -> {
                    spaces += 1
                    idx += 1
                }
                '\t' -> {
                    spaces += 2
                    idx += 1
                }
                else -> break
            }
        }
        val indentLevel = (spaces / 2).coerceAtMost(MAX_LIST_INDENT_LEVEL)
        return idx to indentLevel
    }

    private fun parseTaskListItem(line: String): ParsedTaskItem? {
        val (idx, indentLevel) = measureLeadingIndent(line)
        if (idx + 5 >= line.length) return null
        val marker = line[idx]
        if ((marker == '-' || marker == '*' || marker == '+') &&
            line[idx + 1] == ' ' &&
            line[idx + 2] == '[' &&
            line[idx + 4] == ']' &&
            line[idx + 5] == ' '
        ) {
            val stateChar = line[idx + 3]
            if (stateChar == 'x' || stateChar == 'X' || stateChar == ' ') {
                return ParsedTaskItem(
                    indentLevel = indentLevel,
                    checked = stateChar == 'x' || stateChar == 'X',
                    text = line.substring(idx + 6).trim(),
                )
            }
        }
        return null
    }

    private fun parseUnorderedListItem(line: String): ParsedUnorderedItem? {
        val (idx, indentLevel) = measureLeadingIndent(line)
        if (idx + 1 >= line.length) return null
        val marker = line[idx]
        if ((marker == '-' || marker == '*' || marker == '+') && line[idx + 1] == ' ') {
            return ParsedUnorderedItem(
                indentLevel = indentLevel,
                text = line.substring(idx + 2).trim(),
            )
        }
        return null
    }

    private fun parseOrderedListItem(line: String): ParsedOrderedItem? {
        val (start, indentLevel) = measureLeadingIndent(line)
        var idx = start
        while (idx < line.length && line[idx].isDigit() && idx - start < 6) {
            idx += 1
        }
        if (idx == start || idx + 1 >= line.length) return null
        if (line[idx] != '.' || line[idx + 1] != ' ') return null
        val number = line.substring(start, idx).toIntOrNull() ?: return null
        return ParsedOrderedItem(
            indentLevel = indentLevel,
            number = number,
            text = line.substring(idx + 2).trim(),
        )
    }

    private fun isBlockStarter(
        lines: List<String>,
        index: Int,
        rawLine: String,
        trimmed: String,
    ): Boolean {
        return parseFenceOpen(trimmed) != null ||
            isHorizontalRule(trimmed) ||
            parseHeading(trimmed) != null ||
            isTableStart(lines, index) ||
            isBlockQuoteLine(rawLine) ||
            parseTaskListItem(rawLine) != null ||
            parseUnorderedListItem(rawLine) != null ||
            parseOrderedListItem(rawLine) != null
    }

    private data class ParsedLink(
        val label: String,
        val url: String,
        val nextIndex: Int,
    )

    private fun tryParseLink(
        input: String,
        start: Int,
        allowEmptyLabel: Boolean,
    ): ParsedLink? {
        val closeBracket = input.indexOf(']', startIndex = start + 1)
        if (closeBracket < start + 1) return null
        if (!allowEmptyLabel && closeBracket == start + 1) return null
        if (closeBracket + 1 >= input.length || input[closeBracket + 1] != '(') return null

        // Scan URL supporting balanced parentheses, e.g. https://en.wikipedia.org/wiki/Kotlin_(programming_language)
        var idx = closeBracket + 2
        var parenDepth = 0
        var closeParen = -1
        while (idx < input.length) {
            val ch = input[idx]
            if (ch == '\n') return null
            if (ch == '\\' && idx + 1 < input.length) {
                idx += 2
                continue
            }
            if (ch == '(') {
                parenDepth += 1
            } else if (ch == ')') {
                if (parenDepth == 0) {
                    closeParen = idx
                    break
                }
                parenDepth -= 1
            }
            idx += 1
        }
        if (closeParen <= closeBracket + 2) return null

        val label = input.substring(start + 1, closeBracket)
        val url = input.substring(closeBracket + 2, closeParen).trim()
        if (label.contains('\n') || url.contains('\n') || url.isEmpty()) return null
        return ParsedLink(label = label, url = url, nextIndex = closeParen + 1)
    }

    private fun findClosingDoubleChar(input: String, fromIndex: Int, target: Char): Int {
        var idx = fromIndex
        val limit = input.length - 1
        while (idx < limit) {
            if (input[idx] == '\\') {
                idx += 2
                continue
            }
            if (input[idx] == target && input[idx + 1] == target) {
                return idx
            }
            idx += 1
        }
        return -1
    }

    private fun findClosingDoubleUnderscore(input: String, fromIndex: Int): Int {
        var idx = fromIndex
        val limit = input.length - 1
        while (idx < limit) {
            if (input[idx] == '\\') {
                idx += 2
                continue
            }
            if (input[idx] == '_' && input[idx + 1] == '_') {
                val prevIsSpace = input[idx - 1].isWhitespace()
                val nextIsWord = idx + 2 < input.length && isAsciiWordChar(input[idx + 2])
                if (!prevIsSpace && !nextIsWord) {
                    return idx
                }
            }
            idx += 1
        }
        return -1
    }

    private fun findClosingSingleStar(input: String, fromIndex: Int): Int {
        var idx = fromIndex
        val n = input.length
        while (idx < n) {
            if (input[idx] == '\\') {
                idx += 2
                continue
            }
            if (input[idx] == '*') {
                val isDouble = (idx + 1 < n && input[idx + 1] == '*')
                if (!isDouble) {
                    return idx
                }
                idx += 2
                continue
            }
            idx += 1
        }
        return -1
    }

    private fun findClosingSingleUnderscore(input: String, fromIndex: Int): Int {
        var idx = fromIndex
        val n = input.length
        while (idx < n) {
            if (input[idx] == '\\') {
                idx += 2
                continue
            }
            if (input[idx] == '_') {
                val isDouble = (idx + 1 < n && input[idx + 1] == '_')
                if (isDouble) {
                    idx += 2
                    continue
                }
                val prevIsSpace = input[idx - 1].isWhitespace()
                val nextIsWord = idx + 1 < n && isAsciiWordChar(input[idx + 1])
                if (!prevIsSpace && !nextIsWord) {
                    return idx
                }
            }
            idx += 1
        }
        return -1
    }

    private fun isAsciiWordChar(ch: Char): Boolean =
        ch in 'a'..'z' || ch in 'A'..'Z' || ch in '0'..'9'
}

private enum class CodeHighlightLang {
    JSON,
    YAML,
    KOTLIN,
    SQL,
    PYTHON,
    BASH,
}

private val KOTLIN_KEYWORDS = setOf(
    "package", "import", "class", "interface", "object", "data", "sealed", "enum", "fun",
    "val", "var", "const", "override", "private", "public", "internal", "protected",
    "open", "abstract", "suspend", "inline", "return", "if", "else", "when", "for",
    "while", "do", "try", "catch", "finally", "throw", "in", "is", "as", "by", "this",
    "super", "true", "false", "null", "companion", "init", "constructor", "typealias",
)

private val SQL_KEYWORDS = setOf(
    "select", "from", "where", "join", "left", "right", "inner", "outer", "full", "on",
    "group", "by", "order", "having", "limit", "offset", "insert", "into", "values",
    "update", "set", "delete", "create", "table", "index", "view", "drop", "alter",
    "as", "and", "or", "not", "in", "is", "null", "true", "false", "asc", "desc",
    "distinct", "union", "all", "case", "when", "then", "else", "end", "count", "sum",
    "avg", "min", "max", "between", "like", "exists", "with",
)

private val PYTHON_KEYWORDS = setOf(
    "def", "class", "import", "from", "as", "return", "if", "elif", "else", "for",
    "while", "in", "not", "and", "or", "is", "try", "except", "finally", "raise",
    "with", "yield", "lambda", "pass", "break", "continue", "async", "await",
    "global", "nonlocal", "assert", "del", "True", "False", "None",
)

private val BASH_KEYWORDS = setOf(
    "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until",
    "case", "esac", "function", "export", "local", "return", "echo", "exit", "set",
    "unset", "readonly", "source", "true", "false",
)

private val JSON_LITERALS = setOf("true", "false", "null")
private val YAML_LITERALS = setOf("true", "false", "null", "yes", "no", "on", "off")

private fun resolveCodeHighlightLang(language: String?): CodeHighlightLang? {
    return when (language?.trim()?.lowercase(Locale.ROOT)) {
        "json", "jsonc" -> CodeHighlightLang.JSON
        "yaml", "yml" -> CodeHighlightLang.YAML
        "kotlin", "kt", "kts" -> CodeHighlightLang.KOTLIN
        "sql", "postgres", "postgresql", "sqlite" -> CodeHighlightLang.SQL
        "python", "py" -> CodeHighlightLang.PYTHON
        "bash", "sh", "shell", "zsh" -> CodeHighlightLang.BASH
        else -> null
    }
}

/**
 * Pure-Compose linear-time syntax highlighter strictly adhering to Tone UI semantic tokens
 * (`ink`, `inkSecondary`, `inkFaint`, `infoInk`, `aiInk`, `successInk`, `warningInk`) with
 * ZERO hardcoded `Color(0x...)` literals.
 */
internal fun highlightCodeBlock(
    code: String,
    language: String?,
    colors: ToneColorPalette,
): AnnotatedString {
    val lang = resolveCodeHighlightLang(language) ?: return AnnotatedString(code)
    if (code.isEmpty()) return AnnotatedString("")

    val keywordStyle = SpanStyle(color = colors.infoInk, fontWeight = FontWeight.SemiBold)
    val keyStyle = SpanStyle(color = colors.aiInk, fontWeight = FontWeight.Medium)
    val stringStyle = SpanStyle(color = colors.successInk)
    val numberStyle = SpanStyle(color = colors.warningInk)
    val commentStyle = SpanStyle(color = colors.inkFaint, fontStyle = FontStyle.Italic)
    val variableStyle = SpanStyle(color = colors.aiInk)

    return buildAnnotatedString {
        append(code)
        val n = code.length
        var i = 0
        var lineStart = true

        while (i < n) {
            val ch = code[i]
            if (ch == '\n') {
                lineStart = true
                i += 1
                continue
            }

            // Leading indentation preserves lineStart for YAML key detection
            if (lineStart && (ch == ' ' || ch == '\t')) {
                i += 1
                continue
            }

            // Line comments: // (Kotlin), # (YAML/Python/Bash), -- (SQL)
            val isSlashComment = lang == CodeHighlightLang.KOTLIN && ch == '/' && i + 1 < n && code[i + 1] == '/'
            val isHashComment = (lang == CodeHighlightLang.YAML || lang == CodeHighlightLang.PYTHON || lang == CodeHighlightLang.BASH) && ch == '#'
            val isSqlComment = lang == CodeHighlightLang.SQL && ch == '-' && i + 1 < n && code[i + 1] == '-'
            if (isSlashComment || isHashComment || isSqlComment) {
                val end = code.indexOf('\n', startIndex = i).let { if (it < 0) n else it }
                addStyle(commentStyle, i, end)
                i = end
                lineStart = false
                continue
            }

            // Block comments: /* ... */ (Kotlin, SQL)
            if ((lang == CodeHighlightLang.KOTLIN || lang == CodeHighlightLang.SQL) &&
                ch == '/' && i + 1 < n && code[i + 1] == '*'
            ) {
                val close = code.indexOf("*/", startIndex = i + 2)
                val end = if (close < 0) n else close + 2
                addStyle(commentStyle, i, end)
                i = end
                lineStart = false
                continue
            }

            // Quoted strings: "..." or '...'
            if (ch == '"' || (ch == '\'' && lang != CodeHighlightLang.JSON)) {
                val start = i
                i += 1
                while (i < n) {
                    val c = code[i]
                    if (c == '\\' && i + 1 < n) {
                        i += 2
                        continue
                    }
                    if (c == ch) {
                        i += 1
                        break
                    }
                    if (c == '\n') break
                    i += 1
                }
                // JSON object keys: "key": ...
                var style = stringStyle
                if (lang == CodeHighlightLang.JSON && ch == '"') {
                    var peek = i
                    while (peek < n && (code[peek] == ' ' || code[peek] == '\t')) peek += 1
                    if (peek < n && code[peek] == ':') {
                        style = keyStyle
                    }
                }
                addStyle(style, start, i)
                lineStart = false
                continue
            }

            // YAML keys at start of line (or after "- "): key:
            if (lang == CodeHighlightLang.YAML && (lineStart || (i >= 2 && code[i - 2] == '-' && code[i - 1] == ' '))) {
                if (ch.isLetter() || ch == '_' || ch == '-') {
                    if (ch == '-' && (i + 1 >= n || code[i + 1] == ' ')) {
                        i += 1
                        continue
                    }
                    var k = i
                    while (k < n && (code[k].isLetterOrDigit() || code[k] == '_' || code[k] == '-' || code[k] == '.')) {
                        k += 1
                    }
                    if (k < n && code[k] == ':' && (k + 1 >= n || code[k + 1] == ' ' || code[k + 1] == '\n')) {
                        addStyle(keyStyle, i, k)
                        i = k + 1
                        lineStart = false
                        continue
                    }
                }
            }

            // Bash variables: $VAR or ${VAR}
            if (lang == CodeHighlightLang.BASH && ch == '$') {
                val start = i
                i += 1
                if (i < n && code[i] == '{') {
                    val close = code.indexOf('}', startIndex = i + 1)
                    i = if (close < 0) n else close + 1
                } else {
                    while (i < n && (code[i].isLetterOrDigit() || code[i] == '_')) i += 1
                }
                if (i > start + 1) {
                    addStyle(variableStyle, start, i)
                }
                lineStart = false
                continue
            }

            // Kotlin / Python annotations / decorators: @Name
            if ((lang == CodeHighlightLang.KOTLIN || lang == CodeHighlightLang.PYTHON) &&
                ch == '@' && i + 1 < n && (code[i + 1].isLetter() || code[i + 1] == '_')
            ) {
                val start = i
                i += 1
                while (i < n && (code[i].isLetterOrDigit() || code[i] == '_')) i += 1
                addStyle(keyStyle, start, i)
                lineStart = false
                continue
            }

            // Numbers (integers, decimals, hex 0x..., optional leading minus in JSON/YAML)
            val isNumericStart = ch.isDigit() ||
                (ch == '-' && i + 1 < n && code[i + 1].isDigit() &&
                    (i == 0 || !code[i - 1].isLetterOrDigit()))
            if (isNumericStart && (i == 0 || (!code[i - 1].isLetter() && code[i - 1] != '_'))) {
                val start = i
                if (ch == '-') i += 1
                if (i + 1 < n && code[i] == '0' && (code[i + 1] == 'x' || code[i + 1] == 'X')) {
                    i += 2
                    while (i < n && (code[i].isDigit() || code[i] in 'a'..'f' || code[i] in 'A'..'F' || code[i] == '_')) {
                        i += 1
                    }
                } else {
                    while (i < n && (code[i].isDigit() || code[i] == '_')) i += 1
                    if (i + 1 < n && code[i] == '.' && code[i + 1].isDigit()) {
                        i += 1
                        while (i < n && (code[i].isDigit() || code[i] == '_')) i += 1
                    }
                }
                addStyle(numberStyle, start, i)
                lineStart = false
                continue
            }

            // Identifiers & keywords
            if (ch.isLetter() || ch == '_') {
                val start = i
                while (i < n && (code[i].isLetterOrDigit() || code[i] == '_')) i += 1
                val word = code.substring(start, i)
                val isKeyword = when (lang) {
                    CodeHighlightLang.KOTLIN -> word in KOTLIN_KEYWORDS
                    CodeHighlightLang.SQL -> word.lowercase(Locale.ROOT) in SQL_KEYWORDS
                    CodeHighlightLang.PYTHON -> word in PYTHON_KEYWORDS
                    CodeHighlightLang.BASH -> word in BASH_KEYWORDS
                    CodeHighlightLang.JSON -> word in JSON_LITERALS
                    CodeHighlightLang.YAML -> word.lowercase(Locale.ROOT) in YAML_LITERALS
                }
                if (isKeyword) {
                    addStyle(keywordStyle, start, i)
                }
                lineStart = false
                continue
            }

            lineStart = false
            i += 1
        }
    }
}

/**
 * Pure Foundation Compose Markdown v2 renderer aligned with Tone UI tokens.
 *
 * Wraps output in [SelectionContainer] so users can long-press to select and copy text,
 * renders GFM tables inside bordered scrollable Tone surfaces with `tabular-nums`,
 * renders fenced code blocks with calm Tone-token syntax highlighting and one-click copy,
 * preserves nested list visual indentation, and styles `fdb://`, `ontology://`, and `action://`
 * links with calm interactive accents.
 */
@Composable
fun ToneMarkdownText(
    markdown: String,
    modifier: Modifier = Modifier,
    color: Color = Color.Unspecified,
    baseStyle: TextStyle = ToneTheme.typography.base,
    onLinkClick: ((String) -> Unit)? = null,
    onCopyCode: ((String) -> Unit)? = null,
) {
    val blocks = remember(markdown) { ToneMarkdownParser.parse(markdown) }
    if (blocks.isEmpty()) return

    val colors = ToneTheme.colors
    val typography = ToneTheme.typography
    val spacing = ToneTheme.spacing
    val resolvedColor = if (color != Color.Unspecified) color else LocalToneContentColor.current
    val uriHandler = LocalUriHandler.current
    val context = LocalContext.current

    val handleLink: (String) -> Unit = remember(onLinkClick, uriHandler) {
        { url ->
            if (onLinkClick != null) {
                onLinkClick(url)
            } else if (isSafeExternalLink(url)) {
                runCatching { uriHandler.openUri(url) }
            }
        }
    }

    val handleCopyCode: (String) -> Unit = remember(onCopyCode, context) {
        { code ->
            if (onCopyCode != null) {
                onCopyCode(code)
            } else {
                copyCodeToClipboard(context, code)
            }
        }
    }

    SelectionContainer(modifier = modifier) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(spacing.space2),
        ) {
            blocks.forEach { block ->
                when (block) {
                    is ToneMarkdownBlock.Heading -> {
                        val headingStyle = when (block.level) {
                            1 -> typography.xlPlus
                            2 -> typography.xl
                            else -> typography.lg
                        }
                        MarkdownInlineText(
                            inlines = block.inlines,
                            style = headingStyle.copy(color = resolvedColor),
                            colors = colors,
                            onLinkClick = handleLink,
                        )
                    }

                    is ToneMarkdownBlock.Paragraph -> {
                        MarkdownInlineText(
                            inlines = block.inlines,
                            style = baseStyle.copy(color = resolvedColor),
                            colors = colors,
                            onLinkClick = handleLink,
                        )
                    }

                    is ToneMarkdownBlock.CodeBlock -> {
                        MarkdownCodeBlockCard(
                            block = block,
                            onCopy = { handleCopyCode(block.code) },
                        )
                    }

                    is ToneMarkdownBlock.Table -> {
                        MarkdownTableCard(
                            block = block,
                            baseStyle = baseStyle,
                            resolvedColor = resolvedColor,
                            onLinkClick = handleLink,
                        )
                    }

                    is ToneMarkdownBlock.TaskList -> {
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(spacing.space1),
                        ) {
                            block.items.forEach { item ->
                                val startIndent = spacing.space4 * item.indentLevel
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(start = startIndent),
                                    horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                                    verticalAlignment = Alignment.Top,
                                ) {
                                    DisableSelection {
                                        TaskCheckboxIndicator(
                                            checked = item.checked,
                                            modifier = Modifier.padding(top = spacing.space0_5),
                                        )
                                    }
                                    MarkdownInlineText(
                                        inlines = item.inlines,
                                        style = baseStyle.copy(
                                            color = if (item.checked) colors.inkMuted else resolvedColor,
                                            textDecoration = if (item.checked) TextDecoration.LineThrough else TextDecoration.None,
                                        ),
                                        colors = colors,
                                        onLinkClick = handleLink,
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                            }
                        }
                    }

                    is ToneMarkdownBlock.UnorderedList -> {
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(spacing.space1),
                        ) {
                            block.items.forEachIndexed { idx, itemInlines ->
                                val indentLevel = block.indentLevels.getOrElse(idx) { 0 }.coerceAtLeast(0)
                                val startIndent = spacing.space4 * indentLevel
                                val bulletGlyph = when (indentLevel) {
                                    0 -> "•"
                                    1 -> "◦"
                                    else -> "▪"
                                }
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(start = startIndent),
                                    horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                                    verticalAlignment = Alignment.Top,
                                ) {
                                    BasicText(
                                        text = bulletGlyph,
                                        style = baseStyle.copy(color = colors.inkMuted),
                                    )
                                    MarkdownInlineText(
                                        inlines = itemInlines,
                                        style = baseStyle.copy(color = resolvedColor),
                                        colors = colors,
                                        onLinkClick = handleLink,
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                            }
                        }
                    }

                    is ToneMarkdownBlock.OrderedList -> {
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(spacing.space1),
                        ) {
                            block.items.forEach { item ->
                                val startIndent = spacing.space4 * item.indentLevel.coerceAtLeast(0)
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(start = startIndent),
                                    horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                                    verticalAlignment = Alignment.Top,
                                ) {
                                    BasicText(
                                        text = "${item.number}.",
                                        style = baseStyle.tabularNums().copy(color = colors.inkMuted),
                                    )
                                    MarkdownInlineText(
                                        inlines = item.inlines,
                                        style = baseStyle.copy(color = resolvedColor),
                                        colors = colors,
                                        onLinkClick = handleLink,
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                            }
                        }
                    }

                    is ToneMarkdownBlock.BlockQuote -> {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(IntrinsicSize.Min)
                                .clip(ToneTheme.shapes.sm)
                                .background(colors.bgSubtle)
                                .padding(vertical = spacing.space2, horizontal = spacing.space3),
                            horizontalArrangement = Arrangement.spacedBy(spacing.space3),
                        ) {
                            Box(
                                modifier = Modifier
                                    .width(spacing.space0_5)
                                    .fillMaxHeight()
                                    .background(colors.borderStrong),
                            )
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(spacing.space1),
                            ) {
                                block.paragraphs.forEach { paraInlines ->
                                    MarkdownInlineText(
                                        inlines = paraInlines,
                                        style = baseStyle.copy(color = colors.inkSecondary),
                                        colors = colors,
                                        onLinkClick = handleLink,
                                    )
                                }
                            }
                        }
                    }

                    ToneMarkdownBlock.HorizontalRule -> {
                        ToneDivider(
                            modifier = Modifier.padding(vertical = spacing.space1),
                            subtle = false,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun TaskCheckboxIndicator(
    checked: Boolean,
    modifier: Modifier = Modifier,
) {
    val colors = ToneTheme.colors
    val shape = ToneTheme.shapes.sm
    val containerColor = if (checked) colors.primary else colors.bgSurface
    val borderColor = if (checked) colors.primary else colors.borderControl

    Box(
        modifier = modifier
            .size(16.dp)
            .clip(shape)
            .background(containerColor, shape)
            .border(1.dp, borderColor, shape)
            .semantics {
                contentDescription = if (checked) "已完成" else "未完成"
            },
        contentAlignment = Alignment.Center,
    ) {
        if (checked) {
            val checkColor = colors.inkOnPrimary
            Canvas(modifier = Modifier.size(10.dp)) {
                val stroke = 1.6.dp.toPx()
                drawLine(
                    color = checkColor,
                    start = Offset(size.width * 0.15f, size.height * 0.52f),
                    end = Offset(size.width * 0.42f, size.height * 0.80f),
                    strokeWidth = stroke,
                    cap = StrokeCap.Round,
                )
                drawLine(
                    color = checkColor,
                    start = Offset(size.width * 0.42f, size.height * 0.80f),
                    end = Offset(size.width * 0.88f, size.height * 0.22f),
                    strokeWidth = stroke,
                    cap = StrokeCap.Round,
                )
            }
        }
    }
}

@Composable
private fun MarkdownTableCard(
    block: ToneMarkdownBlock.Table,
    baseStyle: TextStyle,
    resolvedColor: Color,
    onLinkClick: (String) -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val columnWidths = remember(block) { computeTableColumnWidths(block) }
    val totalWidth = remember(columnWidths) {
        columnWidths.fold(0.dp) { acc, w -> acc + w }
    }

    ToneSurface(
        color = colors.bgSurface,
        contentColor = resolvedColor,
        shape = ToneTheme.shapes.md,
        border = BorderStroke(1.dp, colors.border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
        ) {
            Column(modifier = Modifier.width(totalWidth)) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(colors.bgSubtle)
                        .height(IntrinsicSize.Min),
                ) {
                    block.headers.forEachIndexed { colIndex, headerInlines ->
                        val alignment = block.alignments.getOrElse(colIndex) { TableColumnAlignment.Start }
                        val boxAlign = when (alignment) {
                            TableColumnAlignment.Start -> Alignment.CenterStart
                            TableColumnAlignment.Center -> Alignment.Center
                            TableColumnAlignment.End -> Alignment.CenterEnd
                        }
                        val textAlign = when (alignment) {
                            TableColumnAlignment.Start -> TextAlign.Start
                            TableColumnAlignment.Center -> TextAlign.Center
                            TableColumnAlignment.End -> TextAlign.End
                        }
                        Box(
                            modifier = Modifier
                                .width(columnWidths[colIndex])
                                .fillMaxHeight()
                                .padding(horizontal = spacing.space3, vertical = spacing.space2),
                            contentAlignment = boxAlign,
                        ) {
                            MarkdownInlineText(
                                inlines = headerInlines,
                                style = baseStyle.tabularNums().copy(
                                    color = colors.ink,
                                    fontWeight = FontWeight.SemiBold,
                                    textAlign = textAlign,
                                ),
                                colors = colors,
                                onLinkClick = onLinkClick,
                            )
                        }
                    }
                }
                ToneDivider(subtle = false)

                block.rows.forEachIndexed { rowIndex, rowCells ->
                    if (rowIndex > 0) {
                        ToneDivider(subtle = true)
                    }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(IntrinsicSize.Min),
                    ) {
                        rowCells.forEachIndexed { colIndex, cellInlines ->
                            val alignment = block.alignments.getOrElse(colIndex) { TableColumnAlignment.Start }
                            val boxAlign = when (alignment) {
                                TableColumnAlignment.Start -> Alignment.CenterStart
                                TableColumnAlignment.Center -> Alignment.Center
                                TableColumnAlignment.End -> Alignment.CenterEnd
                            }
                            val textAlign = when (alignment) {
                                TableColumnAlignment.Start -> TextAlign.Start
                                TableColumnAlignment.Center -> TextAlign.Center
                                TableColumnAlignment.End -> TextAlign.End
                            }
                            Box(
                                modifier = Modifier
                                    .width(columnWidths[colIndex])
                                    .fillMaxHeight()
                                    .padding(horizontal = spacing.space3, vertical = spacing.space2),
                                contentAlignment = boxAlign,
                            ) {
                                MarkdownInlineText(
                                    inlines = cellInlines,
                                    style = baseStyle.tabularNums().copy(
                                        color = resolvedColor,
                                        textAlign = textAlign,
                                    ),
                                    colors = colors,
                                    onLinkClick = onLinkClick,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

private fun computeTableColumnWidths(block: ToneMarkdownBlock.Table): List<Dp> {
    val colCount = block.headers.size
    return List(colCount) { col ->
        var maxLen = inlinePlainLength(block.headers[col])
        block.rows.forEach { row ->
            val len = inlinePlainLength(row.getOrElse(col) { emptyList() })
            if (len > maxLen) maxLen = len
        }
        val estimatedDp = (maxLen * 11 + 32).coerceIn(96, 220)
        estimatedDp.dp
    }
}

private fun inlinePlainLength(inlines: List<ToneMarkdownInline>): Int =
    inlines.sumOf { node ->
        when (node) {
            is ToneMarkdownInline.Text -> node.value.length
            is ToneMarkdownInline.Bold -> inlinePlainLength(node.children)
            is ToneMarkdownInline.Italic -> inlinePlainLength(node.children)
            is ToneMarkdownInline.Strikethrough -> inlinePlainLength(node.children)
            is ToneMarkdownInline.InlineCode -> node.code.length + 2
            is ToneMarkdownInline.Link -> node.label.length
            is ToneMarkdownInline.Image -> (node.alt.length + 4).coerceAtLeast(4)
        }
    }

@Composable
private fun MarkdownCodeBlockCard(
    block: ToneMarkdownBlock.CodeBlock,
    onCopy: () -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val typography = ToneTheme.typography
    var copied by remember(block.code) { mutableStateOf(false) }
    val highlighted = remember(block.code, block.language, colors) {
        highlightCodeBlock(
            code = block.code,
            language = block.language,
            colors = colors,
        )
    }

    LaunchedEffect(copied) {
        if (copied) {
            delay(1_800L)
            copied = false
        }
    }

    ToneSurface(
        color = colors.bgSubtle,
        contentColor = colors.ink,
        shape = ToneTheme.shapes.md,
        border = BorderStroke(1.dp, colors.border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            DisableSelection {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(colors.bgRecessed)
                        .padding(start = spacing.space3, end = spacing.space1),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    ToneText(
                        text = block.language?.takeIf { it.isNotBlank() } ?: "代码",
                        color = colors.inkMuted,
                        style = typography.xs,
                    )
                    val copyLabel = if (copied) "已复制" else "复制"
                    Box(
                        modifier = Modifier
                            .defaultMinSize(
                                minWidth = spacing.minTouchTarget,
                                minHeight = spacing.minTouchTarget,
                            )
                            .clip(ToneTheme.shapes.sm)
                            .semantics {
                                contentDescription = "复制代码块"
                            }
                            .clickable(
                                interactionSource = remember { MutableInteractionSource() },
                                indication = TonePressIndication,
                                role = Role.Button,
                                onClick = {
                                    onCopy()
                                    copied = true
                                },
                            )
                            .padding(horizontal = spacing.space2),
                        contentAlignment = Alignment.Center,
                    ) {
                        ToneText(
                            text = copyLabel,
                            color = if (copied) colors.successInk else colors.inkSecondary,
                            style = typography.xs,
                        )
                    }
                }
            }
            ToneDivider(subtle = true)
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(spacing.space3),
            ) {
                BasicText(
                    text = highlighted,
                    style = typography.code.copy(color = colors.ink),
                )
            }
        }
    }
}

@Composable
private fun MarkdownInlineText(
    inlines: List<ToneMarkdownInline>,
    style: TextStyle,
    colors: ToneColorPalette,
    onLinkClick: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val annotated = remember(inlines, colors, onLinkClick) {
        buildAnnotatedString {
            appendInlines(
                inlines = inlines,
                colors = colors,
                onLinkClick = onLinkClick,
            )
        }
    }
    BasicText(
        text = annotated,
        style = style,
        modifier = modifier,
    )
}

internal fun isInternalInteractiveScheme(url: String): Boolean {
    val lower = url.trim().lowercase(Locale.ROOT)
    return lower.startsWith("fdb://") ||
        lower.startsWith("ontology://") ||
        lower.startsWith("action://")
}

private fun AnnotatedString.Builder.appendInlines(
    inlines: List<ToneMarkdownInline>,
    colors: ToneColorPalette,
    onLinkClick: (String) -> Unit,
) {
    inlines.forEach { node ->
        when (node) {
            is ToneMarkdownInline.Text -> append(node.value)

            is ToneMarkdownInline.Bold -> {
                withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
                    appendInlines(node.children, colors, onLinkClick)
                }
            }

            is ToneMarkdownInline.Italic -> {
                withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                    appendInlines(node.children, colors, onLinkClick)
                }
            }

            is ToneMarkdownInline.Strikethrough -> {
                withStyle(
                    SpanStyle(
                        textDecoration = TextDecoration.LineThrough,
                        color = colors.inkMuted,
                    ),
                ) {
                    appendInlines(node.children, colors, onLinkClick)
                }
            }

            is ToneMarkdownInline.InlineCode -> {
                withStyle(
                    SpanStyle(
                        fontFamily = FontFamily.Monospace,
                        background = colors.bgSubtle,
                        color = colors.ink,
                    ),
                ) {
                    append(" ${node.code} ")
                }
            }

            is ToneMarkdownInline.Link -> {
                val isInternal = isInternalInteractiveScheme(node.url)
                val linkStyle = if (isInternal) {
                    TextLinkStyles(
                        style = SpanStyle(
                            color = colors.accent,
                            fontWeight = FontWeight.Medium,
                            background = colors.accentSoft,
                            textDecoration = TextDecoration.Underline,
                        ),
                    )
                } else {
                    TextLinkStyles(
                        style = SpanStyle(
                            color = colors.infoInk,
                            textDecoration = TextDecoration.Underline,
                        ),
                    )
                }
                withLink(
                    LinkAnnotation.Clickable(
                        tag = if (isInternal) "md_internal_link" else "md_link",
                        styles = linkStyle,
                        linkInteractionListener = { onLinkClick(node.url) },
                    ),
                ) {
                    append(node.label)
                }
            }

            is ToneMarkdownInline.Image -> {
                val caption = if (node.alt.isNotBlank()) "图片：${node.alt}" else "图片"
                val imageStyle = TextLinkStyles(
                    style = SpanStyle(
                        color = colors.inkSecondary,
                        background = colors.bgSubtle,
                    ),
                )
                withLink(
                    LinkAnnotation.Clickable(
                        tag = "md_image",
                        styles = imageStyle,
                        linkInteractionListener = { onLinkClick(node.url) },
                    ),
                ) {
                    append(" [$caption] ")
                }
            }
        }
    }
}

private fun isSafeExternalLink(url: String): Boolean {
    val lower = url.trim().lowercase(Locale.ROOT)
    return lower.startsWith("https://") ||
        lower.startsWith("http://") ||
        lower.startsWith("mailto:")
}

private fun copyCodeToClipboard(context: Context, code: String) {
    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
    clipboard.setPrimaryClip(ClipData.newPlainText("FDBase Code", code))
}
