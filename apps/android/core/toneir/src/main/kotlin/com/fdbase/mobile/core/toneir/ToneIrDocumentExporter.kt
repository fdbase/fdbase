package com.fdbase.mobile.core.toneir

import com.fdbase.mobile.core.model.ToneIrBlock
import com.fdbase.mobile.core.model.ToneIrBlockKind
import com.fdbase.mobile.core.model.ToneIrDocument
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import java.util.Locale

enum class ToneIrExportFormat(val wireName: String) {
    CSV("csv"),
    MARKDOWN("markdown"),
    JSON("json"),
    ;

    companion object {
        fun fromWireName(value: String?): ToneIrExportFormat = when (value?.trim()?.lowercase(Locale.ROOT)) {
            "csv" -> CSV
            "json" -> JSON
            "md", "markdown" -> MARKDOWN
            else -> MARKDOWN
        }
    }
}

/**
 * Pure, deterministic exporter converting validated Tone IR documents and blocks
 * (`DataGridBlock`, `MetricStrip`, `PropertyDrawer`/KeyValue, `KanbanBlock`,
 * `DiffReviewBlock`, `ChartBlock`) into CSV, Markdown, or JSON strings.
 *
 * Neutralizes spreadsheet CSV formula injection prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`)
 * before RFC 4180 quoting.
 */
object ToneIrDocumentExporter {
    private val prettyJson = Json {
        prettyPrint = true
        encodeDefaults = true
    }

    fun export(
        document: ToneIrDocument,
        format: ToneIrExportFormat,
    ): String = exportBlocks(
        blocks = document.topLevelBlocks(),
        format = format,
        title = document.title,
        description = document.description,
    )

    fun export(
        document: ToneIrDocument,
        formatName: String,
    ): String = export(
        document = document,
        format = ToneIrExportFormat.fromWireName(formatName),
    )

    fun exportBlocks(
        blocks: List<ToneIrBlock>,
        format: ToneIrExportFormat,
        title: String? = null,
        description: String? = null,
    ): String {
        val flattened = collectExportableBlocks(blocks)
        return when (format) {
            ToneIrExportFormat.CSV -> exportCsv(flattened)
            ToneIrExportFormat.MARKDOWN -> exportMarkdown(flattened, title, description)
            ToneIrExportFormat.JSON -> exportJson(flattened, title, description)
        }
    }

    private fun collectExportableBlocks(blocks: List<ToneIrBlock>): List<ToneIrBlock> {
        val out = mutableListOf<ToneIrBlock>()
        fun visit(block: ToneIrBlock) {
            when (block.kind) {
                ToneIrBlockKind.DataGridBlock,
                ToneIrBlockKind.MetricStrip,
                ToneIrBlockKind.PropertyDrawer,
                ToneIrBlockKind.KanbanBlock,
                ToneIrBlockKind.DiffReviewBlock,
                ToneIrBlockKind.ChartBlock,
                -> out.add(block)
                else -> Unit
            }
            block.children.forEach(::visit)
        }
        blocks.forEach(::visit)
        return out
    }

    private fun exportCsv(blocks: List<ToneIrBlock>): String {
        val sections = mutableListOf<String>()
        blocks.forEach { block ->
            val lines = mutableListOf<String>()
            when (block.kind) {
                ToneIrBlockKind.DataGridBlock -> {
                    val headers = block.columns.map { it.label }
                    if (headers.isNotEmpty()) {
                        lines.add(csvRow(headers))
                    }
                    block.rows.forEach { row ->
                        val cells = if (headers.isNotEmpty()) {
                            List(headers.size) { idx -> row.getOrElse(idx) { JsonPrimitive("") }.exportDisplayText() }
                        } else {
                            row.map { it.exportDisplayText() }
                        }
                        lines.add(csvRow(cells))
                    }
                }

                ToneIrBlockKind.MetricStrip -> {
                    lines.add(csvRow(listOf("指标", "数值", "变化")))
                    if (block.items.isNotEmpty()) {
                        block.items.forEach { item ->
                            lines.add(
                                csvRow(
                                    listOf(
                                        item.exportString("label") ?: item.exportString("field_key") ?: "",
                                        item.exportString("value") ?: "",
                                        item.exportString("delta") ?: "",
                                    ),
                                ),
                            )
                        }
                    } else {
                        block.binding?.metrics.orEmpty().forEach { metric ->
                            lines.add(csvRow(listOf(metric.label, "", "")))
                        }
                    }
                }

                ToneIrBlockKind.PropertyDrawer -> {
                    lines.add(csvRow(listOf("字段", "值")))
                    block.items.forEach { item ->
                        lines.add(
                            csvRow(
                                listOf(
                                    item.exportString("label") ?: item.exportString("field_key") ?: "",
                                    item.exportString("value") ?: "",
                                ),
                            ),
                        )
                    }
                }

                ToneIrBlockKind.KanbanBlock -> {
                    lines.add(csvRow(listOf("泳道", "标题", "说明")))
                    val groupBy = block.binding?.groupByFieldKey
                    block.columns.forEach { lane ->
                        val laneItems = block.items.filter { item ->
                            matchKanbanItemToLane(item, lane, groupBy)
                        }
                        laneItems.forEach { item ->
                            lines.add(
                                csvRow(
                                    listOf(
                                        lane.label,
                                        item.exportString("title") ?: item.exportString("label") ?: "",
                                        item.exportString("subtitle") ?: item.exportString("value") ?: "",
                                    ),
                                ),
                            )
                        }
                    }
                }

                ToneIrBlockKind.DiffReviewBlock -> {
                    lines.add(csvRow(listOf("变更项", "变更前", "变更后")))
                    block.items.forEach { item ->
                        lines.add(
                            csvRow(
                                listOf(
                                    item.exportString("label")
                                        ?: item.exportString("field")
                                        ?: item.exportString("field_key")
                                        ?: "",
                                    item.exportString("before") ?: "",
                                    item.exportString("after") ?: "",
                                ),
                            ),
                        )
                    }
                }

                ToneIrBlockKind.ChartBlock -> {
                    val spec = block.chart
                    if (spec != null) {
                        val hasSecondary = spec.data.any { it.secondary != null }
                        val header = if (hasSecondary) listOf("标签", "数值", "次轴") else listOf("标签", "数值")
                        lines.add(csvRow(header))
                        spec.data.forEach { point ->
                            val row = if (hasSecondary) {
                                listOf(point.label, formatExportDouble(point.value), point.secondary?.let(::formatExportDouble).orEmpty())
                            } else {
                                listOf(point.label, formatExportDouble(point.value))
                            }
                            lines.add(csvRow(row))
                        }
                    }
                }

                else -> Unit
            }
            if (lines.isNotEmpty()) {
                sections.add(lines.joinToString("\n"))
            }
        }
        return sections.joinToString("\n\n")
    }

    private fun exportMarkdown(
        blocks: List<ToneIrBlock>,
        title: String?,
        description: String?,
    ): String {
        val parts = mutableListOf<String>()
        if (!title.isNullOrBlank()) {
            parts.add("# $title")
        }
        if (!description.isNullOrBlank()) {
            parts.add(description)
        }

        blocks.forEach { block ->
            val section = buildString {
                val heading = block.title?.takeIf { it.isNotBlank() } ?: defaultBlockHeading(block.kind)
                append("## ").append(heading).append('\n')

                when (block.kind) {
                    ToneIrBlockKind.DataGridBlock -> {
                        val headers = block.columns.map { it.label }
                        if (headers.isNotEmpty()) {
                            append(mdTableRow(headers)).append('\n')
                            append(mdTableRow(List(headers.size) { "---" })).append('\n')
                            block.rows.forEach { row ->
                                val cells = List(headers.size) { idx ->
                                    row.getOrElse(idx) { JsonPrimitive("") }.exportDisplayText()
                                }
                                append(mdTableRow(cells)).append('\n')
                            }
                        }
                    }

                    ToneIrBlockKind.MetricStrip -> {
                        if (block.items.isNotEmpty()) {
                            block.items.forEach { item ->
                                val label = item.exportString("label") ?: item.exportString("field_key") ?: "指标"
                                val value = item.exportString("value") ?: "—"
                                val delta = item.exportString("delta")?.takeIf { it.isNotBlank() }
                                append("- **").append(label).append("**: ").append(value)
                                if (delta != null) append(" (").append(delta).append(')')
                                append('\n')
                            }
                        } else {
                            block.binding?.metrics.orEmpty().forEach { metric ->
                                append("- **").append(metric.label).append("**: —\n")
                            }
                        }
                    }

                    ToneIrBlockKind.PropertyDrawer -> {
                        append(mdTableRow(listOf("字段", "值"))).append('\n')
                        append(mdTableRow(listOf("---", "---"))).append('\n')
                        block.items.forEach { item ->
                            val k = item.exportString("label") ?: item.exportString("field_key") ?: "字段"
                            val v = item.exportString("value") ?: "—"
                            append(mdTableRow(listOf(k, v))).append('\n')
                        }
                    }

                    ToneIrBlockKind.KanbanBlock -> {
                        val groupBy = block.binding?.groupByFieldKey
                        block.columns.forEach { lane ->
                            append("### ").append(lane.label).append('\n')
                            val laneItems = block.items.filter { item ->
                                matchKanbanItemToLane(item, lane, groupBy)
                            }
                            if (laneItems.isEmpty()) {
                                append("- （暂无事项）\n")
                            } else {
                                laneItems.forEach { item ->
                                    val itemTitle = item.exportString("title") ?: item.exportString("label") ?: "事项"
                                    val sub = item.exportString("subtitle") ?: item.exportString("value")
                                    append("- ").append(itemTitle)
                                    if (!sub.isNullOrBlank()) append(" — ").append(sub)
                                    append('\n')
                                }
                            }
                        }
                    }

                    ToneIrBlockKind.DiffReviewBlock -> {
                        append(mdTableRow(listOf("变更项", "变更前", "变更后"))).append('\n')
                        append(mdTableRow(listOf("---", "---", "---"))).append('\n')
                        block.items.forEach { item ->
                            val label = item.exportString("label")
                                ?: item.exportString("field")
                                ?: item.exportString("field_key")
                                ?: "变更项"
                            val before = item.exportString("before") ?: "—"
                            val after = item.exportString("after") ?: "—"
                            append(mdTableRow(listOf(label, before, after))).append('\n')
                        }
                    }

                    ToneIrBlockKind.ChartBlock -> {
                        val spec = block.chart
                        if (spec != null) {
                            val hasSecondary = spec.data.any { it.secondary != null }
                            val headers = if (hasSecondary) listOf("标签", "数值", "次轴") else listOf("标签", "数值")
                            append(mdTableRow(headers)).append('\n')
                            append(mdTableRow(List(headers.size) { "---" })).append('\n')
                            spec.data.forEach { pt ->
                                val row = if (hasSecondary) {
                                    listOf(pt.label, formatExportDouble(pt.value), pt.secondary?.let(::formatExportDouble) ?: "—")
                                } else {
                                    listOf(pt.label, formatExportDouble(pt.value))
                                }
                                append(mdTableRow(row)).append('\n')
                            }
                        }
                    }

                    else -> Unit
                }
            }.trimEnd()
            parts.add(section)
        }
        return parts.joinToString("\n\n")
    }

    private fun exportJson(
        blocks: List<ToneIrBlock>,
        title: String?,
        description: String?,
    ): String {
        val root = buildJsonObject {
            put("schema_version", ToneIrDocument.SCHEMA_VERSION)
            if (!title.isNullOrBlank()) put("title", title)
            if (!description.isNullOrBlank()) put("description", description)
            put(
                "sections",
                buildJsonArray {
                    blocks.forEach { block ->
                        add(
                            buildJsonObject {
                                put("type", block.type)
                                block.id?.let { put("id", it) }
                                block.title?.let { put("title", it) }
                                when (block.kind) {
                                    ToneIrBlockKind.DataGridBlock -> {
                                        put(
                                            "columns",
                                            buildJsonArray {
                                                block.columns.forEach { col ->
                                                    add(
                                                        buildJsonObject {
                                                            put("field_key", col.fieldKey)
                                                            put("label", col.label)
                                                        },
                                                    )
                                                }
                                            },
                                        )
                                        put(
                                            "rows",
                                            buildJsonArray {
                                                block.rows.forEach { row ->
                                                    add(
                                                        buildJsonArray {
                                                            row.forEach { cell -> add(JsonPrimitive(cell.exportDisplayText())) }
                                                        },
                                                    )
                                                }
                                            },
                                        )
                                    }

                                    ToneIrBlockKind.MetricStrip -> {
                                        put(
                                            "metrics",
                                            buildJsonArray {
                                                block.items.forEach { item ->
                                                    add(
                                                        buildJsonObject {
                                                            put("label", item.exportString("label") ?: item.exportString("field_key") ?: "")
                                                            put("value", item.exportString("value") ?: "")
                                                            item.exportString("delta")?.let { put("delta", it) }
                                                        },
                                                    )
                                                }
                                            },
                                        )
                                    }

                                    ToneIrBlockKind.PropertyDrawer -> {
                                        put(
                                            "entries",
                                            buildJsonArray {
                                                block.items.forEach { item ->
                                                    add(
                                                        buildJsonObject {
                                                            put("label", item.exportString("label") ?: item.exportString("field_key") ?: "")
                                                            put("value", item.exportString("value") ?: "")
                                                        },
                                                    )
                                                }
                                            },
                                        )
                                    }

                                    ToneIrBlockKind.KanbanBlock -> {
                                        val groupBy = block.binding?.groupByFieldKey
                                        put(
                                            "lanes",
                                            buildJsonArray {
                                                block.columns.forEach { lane ->
                                                    add(
                                                        buildJsonObject {
                                                            put("field_key", lane.fieldKey)
                                                            put("label", lane.label)
                                                            put(
                                                                "items",
                                                                buildJsonArray {
                                                                    block.items.filter { matchKanbanItemToLane(it, lane, groupBy) }.forEach { item ->
                                                                        add(
                                                                            buildJsonObject {
                                                                                put("title", item.exportString("title") ?: item.exportString("label") ?: "")
                                                                                item.exportString("subtitle")?.let { put("subtitle", it) }
                                                                            },
                                                                        )
                                                                    }
                                                                },
                                                            )
                                                        },
                                                    )
                                                }
                                            },
                                        )
                                    }

                                    ToneIrBlockKind.DiffReviewBlock -> {
                                        put(
                                            "diffs",
                                            buildJsonArray {
                                                block.items.forEach { item ->
                                                    add(
                                                        buildJsonObject {
                                                            put(
                                                                "label",
                                                                item.exportString("label")
                                                                    ?: item.exportString("field")
                                                                    ?: item.exportString("field_key")
                                                                    ?: "",
                                                            )
                                                            put("before", item.exportString("before") ?: "")
                                                            put("after", item.exportString("after") ?: "")
                                                        },
                                                    )
                                                }
                                            },
                                        )
                                    }

                                    ToneIrBlockKind.ChartBlock -> {
                                        val spec = block.chart
                                        if (spec != null) {
                                            put("chart_type", spec.chartType)
                                            put(
                                                "points",
                                                buildJsonArray {
                                                    spec.data.forEach { pt ->
                                                        add(
                                                            buildJsonObject {
                                                                put("label", pt.label)
                                                                put("value", pt.value)
                                                                pt.secondary?.let { put("secondary", it) }
                                                                pt.row?.let { put("row", it) }
                                                                pt.col?.let { put("col", it) }
                                                            },
                                                        )
                                                    }
                                                },
                                            )
                                        }
                                    }

                                    else -> Unit
                                }
                            },
                        )
                    }
                },
            )
        }
        return prettyJson.encodeToString(JsonObject.serializer(), root)
    }

    private fun defaultBlockHeading(kind: ToneIrBlockKind?): String = when (kind) {
        ToneIrBlockKind.DataGridBlock -> "明细数据"
        ToneIrBlockKind.MetricStrip -> "关键指标"
        ToneIrBlockKind.PropertyDrawer -> "属性详情"
        ToneIrBlockKind.KanbanBlock -> "看板事项"
        ToneIrBlockKind.DiffReviewBlock -> "变更对比"
        ToneIrBlockKind.ChartBlock -> "图表数据"
        else -> "数据区块"
    }

    private fun mdTableRow(cells: List<String>): String =
        cells.joinToString(prefix = "| ", separator = " | ", postfix = " |") { cell ->
            cell.replace("|", "\\|").replace("\r\n", " ").replace("\n", " ")
        }

    private fun csvRow(cells: List<String>): String =
        cells.joinToString(",") { sanitizeCsvCell(it) }

    private fun formatExportDouble(value: Double): String {
        if (!value.isFinite()) return "0"
        val asLong = value.toLong()
        return if (value == asLong.toDouble()) asLong.toString() else value.toString()
    }

    private fun JsonObject.exportString(key: String): String? =
        (this[key] as? JsonPrimitive)?.contentOrNull

    private fun JsonElement.exportDisplayText(): String = when (this) {
        is JsonPrimitive -> contentOrNull.orEmpty()
        else -> toString()
    }
}

private val CSV_FORMULA_PREFIXES = setOf('=', '+', '-', '@', '\t', '\r')

/**
 * Neutralizes spreadsheet CSV formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`, including
 * whitespace-padded formula payloads) and applies RFC 4180 quoting when required.
 */
internal fun sanitizeCsvCell(raw: String): String {
    val trimmedStart = raw.trimStart(' ')
    val needsFormulaGuard = raw.isNotEmpty() && (
        raw[0] in CSV_FORMULA_PREFIXES ||
            (trimmedStart.isNotEmpty() && trimmedStart[0] in CSV_FORMULA_PREFIXES)
        )
    val safe = if (needsFormulaGuard) "'$raw" else raw
    val needsQuoting = safe.contains(',') || safe.contains('"') || safe.contains('\n') || safe.contains('\r')
    return if (needsQuoting) {
        "\"${safe.replace("\"", "\"\"")}\""
    } else {
        safe
    }
}
