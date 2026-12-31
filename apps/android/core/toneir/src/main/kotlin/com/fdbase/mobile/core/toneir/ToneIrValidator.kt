package com.fdbase.mobile.core.toneir

import com.fdbase.mobile.core.model.ToneIrBlock
import com.fdbase.mobile.core.model.ToneIrBlockKind
import com.fdbase.mobile.core.model.ToneIrChartKind
import com.fdbase.mobile.core.model.ToneIrDocument
import com.fdbase.mobile.core.model.ToneIrValidationIssue
import com.fdbase.mobile.core.model.ToneIrValidationResult
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.doubleOrNull
import java.util.Locale

interface ToneIrValidator {
    fun validate(document: ToneIrDocument): ToneIrValidationResult
}

sealed interface ToneIrParseResult {
    data class Valid(
        val document: ToneIrDocument,
        val validation: ToneIrValidationResult.Valid,
    ) : ToneIrParseResult

    data class Invalid(
        val validation: ToneIrValidationResult.Invalid,
    ) : ToneIrParseResult
}

/**
 * Static security & schema validator for L1 Tone IR (`tone.blocks/v1`), isomorphic with
 * `server/pkg/extsdk/tone_ir.go` and `contracts/tone-ir-golden.json`.
 */
object DefaultToneIrValidator : ToneIrValidator {
    const val MAX_RAW_JSON_DEPTH: Int = 24
    const val MAX_WRAPPER_DEPTH: Int = 4

    val FIELD_KEY_REGEX: Regex = Regex("^fld_[a-zA-Z0-9_]{1,60}$")
    val ONTOLOGY_URI_REGEX: Regex = Regex("^ontology://[a-z][a-z0-9_]{0,63}/[a-z][a-z0-9_]{0,63}$")
    val ACTION_URI_REGEX: Regex = Regex("^action://[a-z][a-z0-9_]{0,63}/[a-z][a-z0-9_]{0,63}$")
    val ALLOWED_PAPER_SIZES: Set<String> = setOf("A4", "Letter")

    private val SINGLE_FIELD_KEY_NAMES: Set<String> = setOf(
        "field_key",
        "fieldkey",
        "x_field_key",
        "y_field_key",
        "value_field_key",
        "group_by_field_key",
    )
    private val LIST_FIELD_KEY_NAMES: Set<String> = setOf(
        "field_keys",
        "fieldkeys",
        "filter_fields",
        "context_fields",
    )
    private val ONTOLOGY_URI_KEY_NAMES: Set<String> = setOf(
        "ontology_uri",
        "ontologyuri",
    )
    private val ACTION_URI_KEY_NAMES: Set<String> = setOf(
        "action_uri",
        "actionuri",
    )
    private val SOURCE_URI_KEY_NAMES: Set<String> = setOf(
        "source",
        "data_source",
        "datasource",
    )
    private val TARGET_URI_KEY_NAMES: Set<String> = setOf(
        "target",
        "action_target",
        "actiontarget",
    )
    private val CHART_TYPE_KEY_NAMES: Set<String> = setOf(
        "chart_type",
        "charttype",
    )
    private val PAPER_SIZE_KEY_NAMES: Set<String> = setOf(
        "paper_size",
        "papersize",
    )

    private val XSS_PATTERNS: List<Regex> = listOf(
        Regex("<\\s*/?\\s*(script|svg|iframe|object|embed|style|math|link|meta)\\b", RegexOption.IGNORE_CASE),
        Regex("(javascript|vbscript)\\s*:", RegexOption.IGNORE_CASE),
        Regex("data\\s*:\\s*(text/html|image/svg\\+xml|application/xhtml\\+xml)", RegexOption.IGNORE_CASE),
        Regex("(^|[\\s\"'`<>/;])on[a-z]{2,24}\\s*=", RegexOption.IGNORE_CASE),
        Regex("\\bsrcdoc\\s*=", RegexOption.IGNORE_CASE),
        Regex("\\bexpression\\s*\\(", RegexOption.IGNORE_CASE),
    )

    private val jsonParser: Json = Json {
        ignoreUnknownKeys = true
        coerceInputValues = true
        explicitNulls = false
    }

    fun containsXssVector(raw: String): Boolean {
        if (raw.isEmpty()) return false
        return XSS_PATTERNS.any { it.containsMatchIn(raw) }
    }

    override fun validate(document: ToneIrDocument): ToneIrValidationResult {
        val issues = mutableListOf<ToneIrValidationIssue>()

        if (document.schemaVersion !in ToneIrDocument.SUPPORTED_SCHEMA_VERSIONS) {
            issues.add(
                ToneIrValidationIssue(
                    path = "schema_version",
                    code = "invalid_schema_version",
                    message = "Unsupported schema_version '${document.schemaVersion}'; expected 'tone.blocks/v1' or 'tone.blocks/v2'",
                ),
            )
        }

        document.title?.let { checkStringXss("title", it, issues) }
        document.description?.let { checkStringXss("description", it, issues) }

        val topLevel = document.topLevelBlocks()
        if (topLevel.isEmpty()) {
            issues.add(
                ToneIrValidationIssue(
                    path = "root",
                    code = "empty_document",
                    message = "Tone IR document must contain a root block or non-empty blocks list",
                ),
            )
        }

        val state = WalkState()
        document.root?.let { rootBlock ->
            walkBlock(rootBlock, path = "root", depth = 1, state = state, issues = issues)
        }
        document.blocks.forEachIndexed { idx, block ->
            walkBlock(block, path = "blocks[$idx]", depth = 1, state = state, issues = issues)
        }

        return if (issues.isEmpty()) {
            ToneIrValidationResult.Valid(
                blockCount = state.blockCount,
                maxDepth = state.maxDepth,
            )
        } else {
            ToneIrValidationResult.Invalid(issues)
        }
    }

    fun validateRawJson(rawJson: String): ToneIrValidationResult {
        val rawByteSize = rawJson.toByteArray(Charsets.UTF_8).size
        if (rawByteSize > ToneIrDocument.MAX_RAW_BYTES) {
            return ToneIrValidationResult.Invalid(
                listOf(
                    ToneIrValidationIssue(
                        path = "$",
                        code = "max_raw_bytes_exceeded",
                        message = "Tone IR document size ($rawByteSize bytes) exceeds maxRawBytes (${ToneIrDocument.MAX_RAW_BYTES})",
                    ),
                ),
            )
        }
        // Linear pre-scan guards kotlinx.serialization's recursive JSON parser against StackOverflowError.
        if (exceedsRawJsonNestingDepth(rawJson, MAX_RAW_JSON_DEPTH)) {
            return ToneIrValidationResult.Invalid(
                listOf(
                    ToneIrValidationIssue(
                        path = "$",
                        code = "max_depth_exceeded",
                        message = "Tone IR JSON nesting depth exceeds limit ($MAX_RAW_JSON_DEPTH)",
                    ),
                ),
            )
        }
        val element = runCatching { jsonParser.parseToJsonElement(rawJson) }.getOrElse {
            return ToneIrValidationResult.Invalid(
                listOf(
                    ToneIrValidationIssue(
                        path = "$",
                        code = "invalid_json",
                        message = "Malformed JSON payload for Tone IR document",
                    ),
                ),
            )
        }
        return validateJsonElement(element, rawByteSize = rawByteSize)
    }

    fun parseAndValidate(rawJson: String): ToneIrParseResult {
        val rawByteSize = rawJson.toByteArray(Charsets.UTF_8).size
        if (rawByteSize > ToneIrDocument.MAX_RAW_BYTES) {
            return ToneIrParseResult.Invalid(
                ToneIrValidationResult.Invalid(
                    listOf(
                        ToneIrValidationIssue(
                            path = "$",
                            code = "max_raw_bytes_exceeded",
                            message = "Tone IR document size ($rawByteSize bytes) exceeds maxRawBytes (${ToneIrDocument.MAX_RAW_BYTES})",
                        ),
                    ),
                ),
            )
        }
        if (exceedsRawJsonNestingDepth(rawJson, MAX_RAW_JSON_DEPTH)) {
            return ToneIrParseResult.Invalid(
                ToneIrValidationResult.Invalid(
                    listOf(
                        ToneIrValidationIssue(
                            path = "$",
                            code = "max_depth_exceeded",
                            message = "Tone IR JSON nesting depth exceeds limit ($MAX_RAW_JSON_DEPTH)",
                        ),
                    ),
                ),
            )
        }
        val element = runCatching { jsonParser.parseToJsonElement(rawJson) }.getOrElse {
            return ToneIrParseResult.Invalid(
                ToneIrValidationResult.Invalid(
                    listOf(
                        ToneIrValidationIssue(
                            path = "$",
                            code = "invalid_json",
                            message = "Malformed JSON payload for Tone IR document",
                        ),
                    ),
                ),
            )
        }
        return parseAndValidateElement(element, rawByteSize = rawByteSize)
    }

    fun parseAndValidateElement(
        element: JsonElement,
        rawByteSize: Int? = null,
    ): ToneIrParseResult {
        val validation = validateJsonElement(element, rawByteSize = rawByteSize)
        if (validation is ToneIrValidationResult.Invalid) {
            return ToneIrParseResult.Invalid(validation)
        }
        val rootObj = element as? JsonObject ?: return ToneIrParseResult.Invalid(
            ToneIrValidationResult.Invalid(
                listOf(
                    ToneIrValidationIssue(
                        path = "$",
                        code = "invalid_root",
                        message = "Tone IR document root must be a JSON object",
                    ),
                ),
            ),
        )
        val unwrapped = unwrapToneIrObject(rootObj).first ?: return ToneIrParseResult.Invalid(
            ToneIrValidationResult.Invalid(
                listOf(
                    ToneIrValidationIssue(
                        path = "$",
                        code = "invalid_wrapper",
                        message = "Unable to unwrap tone_ir document object",
                    ),
                ),
            ),
        )
        val document = runCatching { jsonParser.decodeFromJsonElement<ToneIrDocument>(unwrapped) }.getOrElse {
            return ToneIrParseResult.Invalid(
                ToneIrValidationResult.Invalid(
                    listOf(
                        ToneIrValidationIssue(
                            path = "$",
                            code = "decode_failed",
                            message = "Failed to decode validated Tone IR document",
                        ),
                    ),
                ),
            )
        }
        return ToneIrParseResult.Valid(
            document = document,
            validation = validation as ToneIrValidationResult.Valid,
        )
    }

    fun validateJsonElement(
        element: JsonElement,
        rawByteSize: Int? = null,
    ): ToneIrValidationResult {
        val issues = mutableListOf<ToneIrValidationIssue>()

        val effectiveBytes = rawByteSize ?: element.toString().toByteArray(Charsets.UTF_8).size
        if (effectiveBytes > ToneIrDocument.MAX_RAW_BYTES) {
            issues.add(
                ToneIrValidationIssue(
                    path = "$",
                    code = "max_raw_bytes_exceeded",
                    message = "Tone IR document size ($effectiveBytes bytes) exceeds maxRawBytes (${ToneIrDocument.MAX_RAW_BYTES})",
                ),
            )
            return ToneIrValidationResult.Invalid(issues)
        }

        val outerObj = element as? JsonObject
        if (outerObj == null) {
            issues.add(
                ToneIrValidationIssue(
                    path = "$",
                    code = "invalid_root",
                    message = "Tone IR document root must be a JSON object",
                ),
            )
            return ToneIrValidationResult.Invalid(issues)
        }

        // 1. Walk raw JSON keys/values first (with hard depth cap <= 24) so unknown keys/XSS cannot bypass validation.
        walkRawJsonElement(outerObj, path = "$", issues = issues, depth = 0, rawState = RawWalkState())
        if (issues.any { it.code == "max_depth_exceeded" }) {
            return ToneIrValidationResult.Invalid(issues)
        }

        // 2. Unwrap up to 4 layers of `{"tone_ir": ...}` wrapper (matching upstream server/pkg/extsdk/tone_ir.go).
        val (rootObj, unwrapIssue) = unwrapToneIrObject(outerObj)
        if (unwrapIssue != null || rootObj == null) {
            if (unwrapIssue != null) issues.add(unwrapIssue)
            return ToneIrValidationResult.Invalid(issues)
        }

        val schemaVersionEl = rootObj["schema_version"]
        if (schemaVersionEl != null && schemaVersionEl !is JsonNull) {
            val schemaVersion = (schemaVersionEl as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
            if (!schemaVersion.isNullOrEmpty() && schemaVersion !in ToneIrDocument.SUPPORTED_SCHEMA_VERSIONS) {
                issues.add(
                    ToneIrValidationIssue(
                        path = "schema_version",
                        code = "invalid_schema_version",
                        message = "Unsupported schema_version '$schemaVersion'; expected 'tone.blocks/v1' or 'tone.blocks/v2'",
                    ),
                )
            } else if (schemaVersion == null) {
                issues.add(
                    ToneIrValidationIssue(
                        path = "schema_version",
                        code = "invalid_schema_version",
                        message = "schema_version must be a string matching '${ToneIrDocument.SCHEMA_VERSION}'",
                    ),
                )
            }
        }

        val state = WalkState()
        val rawRoot = rootObj["root"]
        val rawBlocks = rootObj["blocks"] as? JsonArray
        if (rawRoot == null && (rawBlocks == null || rawBlocks.isEmpty())) {
            issues.add(
                ToneIrValidationIssue(
                    path = "root",
                    code = "empty_document",
                    message = "Tone IR document must contain a root block or non-empty blocks list",
                ),
            )
        }
        if (rawRoot is JsonObject) {
            walkJsonBlock(rawRoot, path = "root", depth = 1, state = state, issues = issues)
        } else if (rawRoot != null) {
            issues.add(
                ToneIrValidationIssue(
                    path = "root",
                    code = "invalid_block",
                    message = "root must be a JSON object",
                ),
            )
        }
        if (rootObj.containsKey("blocks") && rawBlocks == null) {
            issues.add(
                ToneIrValidationIssue(
                    path = "blocks",
                    code = "invalid_block",
                    message = "blocks must be a non-empty JSON array",
                ),
            )
        }
        rawBlocks?.forEachIndexed { idx, child ->
            if (child is JsonObject) {
                walkJsonBlock(child, path = "blocks[$idx]", depth = 1, state = state, issues = issues)
            } else {
                issues.add(
                    ToneIrValidationIssue(
                        path = "blocks[$idx]",
                        code = "invalid_block",
                        message = "blocks[$idx] must be a JSON object",
                    ),
                )
            }
        }

        if (issues.isEmpty()) {
            val decoded = runCatching { jsonParser.decodeFromJsonElement<ToneIrDocument>(rootObj) }.getOrNull()
            if (decoded == null) {
                issues.add(
                    ToneIrValidationIssue(
                        path = "$",
                        code = "decode_failed",
                        message = "Tone IR document failed typed model decoding",
                    ),
                )
            } else {
                val typedResult = validate(decoded)
                if (typedResult is ToneIrValidationResult.Invalid) {
                    issues.addAll(typedResult.issues)
                }
            }
        }

        return if (issues.isEmpty()) {
            ToneIrValidationResult.Valid(
                blockCount = state.blockCount,
                maxDepth = state.maxDepth,
            )
        } else {
            ToneIrValidationResult.Invalid(issues)
        }
    }

    private fun unwrapToneIrObject(outer: JsonObject): Pair<JsonObject?, ToneIrValidationIssue?> {
        var current: JsonObject = outer
        var unwrapDepth = 0
        while ("tone_ir" in current) {
            unwrapDepth += 1
            if (unwrapDepth > MAX_WRAPPER_DEPTH) {
                return null to ToneIrValidationIssue(
                    path = "$",
                    code = "wrapper_depth_exceeded",
                    message = "tone_ir wrapper nesting exceeds limit ($MAX_WRAPPER_DEPTH)",
                )
            }
            val nested = current["tone_ir"] as? JsonObject
                ?: return null to ToneIrValidationIssue(
                    path = "$.tone_ir",
                    code = "invalid_wrapper",
                    message = "tone_ir must be a JSON object",
                )
            current = nested
        }
        return current to null
    }

    private fun exceedsRawJsonNestingDepth(rawJson: String, maxDepth: Int): Boolean {
        var inString = false
        var escaped = false
        var containerDepth = 0
        for (ch in rawJson) {
            if (escaped) {
                escaped = false
                continue
            }
            if (inString) {
                when (ch) {
                    '\\' -> escaped = true
                    '"' -> inString = false
                }
                continue
            }
            when (ch) {
                '"' -> inString = true
                '{', '[' -> {
                    containerDepth += 1
                    // Root container is walked at depth 0, so > maxDepth + 1 nested containers exceeds maxDepth.
                    if (containerDepth > maxDepth + 1) {
                        return true
                    }
                }
                '}', ']' -> {
                    if (containerDepth > 0) containerDepth -= 1
                }
            }
        }
        return false
    }

    private fun walkJsonBlock(
        obj: JsonObject,
        path: String,
        depth: Int,
        state: WalkState,
        issues: MutableList<ToneIrValidationIssue>,
    ) {
        state.blockCount += 1
        if (depth > state.maxDepth) state.maxDepth = depth

        if (depth > ToneIrDocument.MAX_BLOCK_DEPTH) {
            issues.add(
                ToneIrValidationIssue(
                    path = path,
                    code = "max_depth_exceeded",
                    message = "Block nesting depth ($depth) exceeds maxBlockDepth (${ToneIrDocument.MAX_BLOCK_DEPTH})",
                ),
            )
            return
        }
        if (state.blockCount > ToneIrDocument.MAX_BLOCK_COUNT) {
            if (!state.countExceededReported) {
                state.countExceededReported = true
                issues.add(
                    ToneIrValidationIssue(
                        path = path,
                        code = "max_block_count_exceeded",
                        message = "Total block count exceeds maxBlockCount (${ToneIrDocument.MAX_BLOCK_COUNT})",
                    ),
                )
            }
            return
        }

        val type = (obj["type"] as? JsonPrimitive)?.contentOrNull
        if (type.isNullOrBlank() || ToneIrBlockKind.fromWireName(type) == null) {
            issues.add(
                ToneIrValidationIssue(
                    path = "$path.type",
                    code = "disallowed_block_type",
                    message = "Block type '${type.orEmpty()}' is disallowed in L1 Tone IR",
                ),
            )
        }

        val chartObj = obj["chart"] as? JsonObject
        if (chartObj != null) {
            val chartType = (chartObj["chart_type"] as? JsonPrimitive)?.contentOrNull
            if (chartType.isNullOrBlank() || ToneIrChartKind.fromWireName(chartType) == null) {
                issues.add(
                    ToneIrValidationIssue(
                        path = "$path.chart.chart_type",
                        code = "unsupported_chart_type",
                        message = "Unsupported chart_type '${chartType.orEmpty()}'",
                    ),
                )
            }
            val dataArray = chartObj["data"] as? JsonArray
            dataArray?.forEachIndexed { idx, ptEl ->
                val ptObj = ptEl as? JsonObject ?: return@forEachIndexed
                val rawVal = ptObj["value"]
                if (rawVal != null) {
                    val parsedVal = (rawVal as? JsonPrimitive)?.doubleOrNull
                    if (parsedVal == null || !parsedVal.isFinite()) {
                        issues.add(
                            ToneIrValidationIssue(
                                path = "$path.chart.data[$idx].value",
                                code = "invalid_chart_value",
                                message = "Chart point value must be a finite number",
                            ),
                        )
                    }
                }
                val rawSecondary = ptObj["secondary"]
                if (rawSecondary != null && rawSecondary !is JsonNull) {
                    val parsedSec = (rawSecondary as? JsonPrimitive)?.doubleOrNull
                    if (parsedSec == null || !parsedSec.isFinite()) {
                        issues.add(
                            ToneIrValidationIssue(
                                path = "$path.chart.data[$idx].secondary",
                                code = "invalid_chart_value",
                                message = "Chart point secondary value must be a finite number",
                            ),
                        )
                    }
                }
            }
        } else if (type == ToneIrBlockKind.ChartBlock.wireName) {
            issues.add(
                ToneIrValidationIssue(
                    path = "$path.chart",
                    code = "missing_chart_spec",
                    message = "ChartBlock requires a valid chart object with allowlisted chart_type",
                ),
            )
        }

        val children = obj["children"] as? JsonArray
        children?.forEachIndexed { idx, child ->
            if (child is JsonObject) {
                walkJsonBlock(child, path = "$path.children[$idx]", depth = depth + 1, state = state, issues = issues)
            } else {
                issues.add(
                    ToneIrValidationIssue(
                        path = "$path.children[$idx]",
                        code = "invalid_child",
                        message = "Child block must be a JSON object",
                    ),
                )
            }
        }
    }

    private fun walkBlock(
        block: ToneIrBlock,
        path: String,
        depth: Int,
        state: WalkState,
        issues: MutableList<ToneIrValidationIssue>,
    ) {
        state.blockCount += 1
        if (depth > state.maxDepth) state.maxDepth = depth

        if (depth > ToneIrDocument.MAX_BLOCK_DEPTH) {
            issues.add(
                ToneIrValidationIssue(
                    path = path,
                    code = "max_depth_exceeded",
                    message = "Block nesting depth ($depth) exceeds maxBlockDepth (${ToneIrDocument.MAX_BLOCK_DEPTH})",
                ),
            )
            return
        }
        if (state.blockCount > ToneIrDocument.MAX_BLOCK_COUNT) {
            if (!state.countExceededReported) {
                state.countExceededReported = true
                issues.add(
                    ToneIrValidationIssue(
                        path = path,
                        code = "max_block_count_exceeded",
                        message = "Total block count exceeds maxBlockCount (${ToneIrDocument.MAX_BLOCK_COUNT})",
                    ),
                )
            }
            return
        }

        if (ToneIrBlockKind.fromWireName(block.type) == null) {
            issues.add(
                ToneIrValidationIssue(
                    path = "$path.type",
                    code = "disallowed_block_type",
                    message = "Block type '${block.type}' is disallowed in L1 Tone IR",
                ),
            )
        }

        block.id?.let { checkStringXss("$path.id", it, issues) }
        block.title?.let { checkStringXss("$path.title", it, issues) }
        block.description?.let { checkStringXss("$path.description", it, issues) }
        block.riskLevel?.let { checkStringXss("$path.riskLevel", it, issues) }
        block.scope.forEachIndexed { i, s -> checkStringXss("$path.scope[$i]", s, issues) }

        block.binding?.let { b ->
            b.ontologyUri?.let { validateOntologyUri("$path.binding.ontology_uri", it, issues) }
            b.source?.let { src ->
                checkStringXss("$path.binding.source", src, issues)
                if (src.startsWith("ontology://", ignoreCase = true)) {
                    validateOntologyUri("$path.binding.source", src, issues)
                }
            }
            b.fieldKeys.forEachIndexed { i, fk -> validateFieldKey("$path.binding.field_keys[$i]", fk, issues) }
            b.xFieldKey?.let { validateFieldKey("$path.binding.x_field_key", it, issues) }
            b.yFieldKey?.let { validateFieldKey("$path.binding.y_field_key", it, issues) }
            b.groupByFieldKey?.let { validateFieldKey("$path.binding.group_by_field_key", it, issues) }
            b.filterFields.forEachIndexed { i, fk -> validateFieldKey("$path.binding.filter_fields[$i]", fk, issues) }
            b.metrics.forEachIndexed { i, m ->
                validateFieldKey("$path.binding.metrics[$i].field_key", m.fieldKey, issues)
                checkStringXss("$path.binding.metrics[$i].label", m.label, issues)
                checkStringXss("$path.binding.metrics[$i].aggregate", m.aggregate, issues)
            }
            b.formFields.forEachIndexed { i, f ->
                validateFieldKey("$path.binding.form_fields[$i].field_key", f.fieldKey, issues)
                checkStringXss("$path.binding.form_fields[$i].label", f.label, issues)
                checkStringXss("$path.binding.form_fields[$i].type", f.type, issues)
                f.placeholder?.let { checkStringXss("$path.binding.form_fields[$i].placeholder", it, issues) }
                f.default?.let {
                    walkRawJsonElement(it, "$path.binding.form_fields[$i].default", issues, depth = 0, rawState = RawWalkState())
                }
                f.options.forEachIndexed { oi, opt ->
                    checkStringXss("$path.binding.form_fields[$i].options[$oi].value", opt.value, issues)
                    checkStringXss("$path.binding.form_fields[$i].options[$oi].label", opt.label, issues)
                }
            }
        }

        block.chart?.let { chart ->
            if (ToneIrChartKind.fromWireName(chart.chartType) == null) {
                issues.add(
                    ToneIrValidationIssue(
                        path = "$path.chart.chart_type",
                        code = "unsupported_chart_type",
                        message = "Unsupported chart_type '${chart.chartType}'",
                    ),
                )
            }
            chart.data.forEachIndexed { i, pt ->
                if (!pt.value.isFinite()) {
                    issues.add(
                        ToneIrValidationIssue(
                            path = "$path.chart.data[$i].value",
                            code = "invalid_chart_value",
                            message = "Chart point value must be a finite number",
                        ),
                    )
                }
                pt.secondary?.let { sec ->
                    if (!sec.isFinite()) {
                        issues.add(
                            ToneIrValidationIssue(
                                path = "$path.chart.data[$i].secondary",
                                code = "invalid_chart_value",
                                message = "Chart point secondary value must be a finite number",
                            ),
                        )
                    }
                }
                checkStringXss("$path.chart.data[$i].label", pt.label, issues)
                pt.row?.let { checkStringXss("$path.chart.data[$i].row", it, issues) }
                pt.col?.let { checkStringXss("$path.chart.data[$i].col", it, issues) }
            }
        } ?: run {
            if (block.kind == ToneIrBlockKind.ChartBlock) {
                issues.add(
                    ToneIrValidationIssue(
                        path = "$path.chart",
                        code = "missing_chart_spec",
                        message = "ChartBlock requires a valid chart object with allowlisted chart_type",
                    ),
                )
            }
        }

        block.action?.let { act ->
            act.actionUri?.let { validateActionUri("$path.action.action_uri", it, issues) }
            act.target?.let { tgt ->
                checkStringXss("$path.action.target", tgt, issues)
                if (tgt.startsWith("action://", ignoreCase = true)) {
                    validateActionUri("$path.action.target", tgt, issues)
                }
            }
            act.contextFields.forEachIndexed { i, fk -> validateFieldKey("$path.action.context_fields[$i]", fk, issues) }
            act.submitLabel?.let { checkStringXss("$path.action.submit_label", it, issues) }
            act.format?.let { checkStringXss("$path.action.format", it, issues) }
            act.paperSize?.let { validatePaperSize("$path.action.paper_size", it, issues) }
            act.params?.let {
                walkRawJsonElement(it, "$path.action.params", issues, depth = 0, rawState = RawWalkState())
            }
        }

        block.columns.forEachIndexed { i, col ->
            validateFieldKey("$path.columns[$i].field_key", col.fieldKey, issues)
            checkStringXss("$path.columns[$i].label", col.label, issues)
        }
        block.parameters.forEachIndexed { i, param ->
            checkStringXss("$path.parameters[$i].name", param.name, issues)
            checkStringXss("$path.parameters[$i].label", param.label, issues)
            checkStringXss("$path.parameters[$i].value", param.value, issues)
        }
        block.items.forEachIndexed { i, item ->
            walkRawJsonElement(item, "$path.items[$i]", issues, depth = 0, rawState = RawWalkState())
        }
        block.rows.forEachIndexed { rIdx, row ->
            row.forEachIndexed { cIdx, cell ->
                walkRawJsonElement(cell, "$path.rows[$rIdx][$cIdx]", issues, depth = 0, rawState = RawWalkState())
            }
        }
        block.props?.let {
            walkRawJsonElement(it, "$path.props", issues, depth = 0, rawState = RawWalkState())
        }

        block.children.forEachIndexed { idx, child ->
            walkBlock(child, path = "$path.children[$idx]", depth = depth + 1, state = state, issues = issues)
        }
    }

    private fun walkRawJsonElement(
        element: JsonElement,
        path: String,
        issues: MutableList<ToneIrValidationIssue>,
        depth: Int,
        rawState: RawWalkState,
    ) {
        if (depth > MAX_RAW_JSON_DEPTH) {
            if (!rawState.depthExceededReported) {
                rawState.depthExceededReported = true
                issues.add(
                    ToneIrValidationIssue(
                        path = path,
                        code = "max_depth_exceeded",
                        message = "Tone IR JSON nesting depth exceeds limit ($MAX_RAW_JSON_DEPTH)",
                    ),
                )
            }
            return
        }

        when (element) {
            is JsonPrimitive -> {
                if (element.isString) {
                    checkStringXss(path, element.content, issues)
                }
            }

            is JsonArray -> {
                element.forEachIndexed { idx, item ->
                    walkRawJsonElement(item, "$path[$idx]", issues, depth = depth + 1, rawState = rawState)
                }
            }

            is JsonObject -> {
                for ((key, value) in element) {
                    val childPath = "$path.$key"
                    if (containsXssVector(key)) {
                        issues.add(
                            ToneIrValidationIssue(
                                path = childPath,
                                code = "xss_key",
                                message = "Potential XSS vector detected in object key",
                            ),
                        )
                    }
                    validateKeyedJsonValue(key, value, childPath, issues)
                    walkRawJsonElement(value, childPath, issues, depth = depth + 1, rawState = rawState)
                }
            }
        }
    }

    private fun validateKeyedJsonValue(
        key: String,
        value: JsonElement,
        path: String,
        issues: MutableList<ToneIrValidationIssue>,
    ) {
        if (value is JsonNull) return
        val lowerKey = key.lowercase(Locale.ROOT)
        when {
            lowerKey in SINGLE_FIELD_KEY_NAMES || lowerKey.endsWith("field_key") -> {
                val prim = value as? JsonPrimitive
                val str = prim?.takeIf { it.isString }?.content
                if (str == null) {
                    issues.add(
                        ToneIrValidationIssue(
                            path = path,
                            code = "invalid_field_key",
                            message = "Field key '$key' must be a string matching fld_* pattern",
                        ),
                    )
                } else {
                    validateFieldKey(path, str, issues)
                }
            }

            lowerKey in LIST_FIELD_KEY_NAMES -> {
                val arr = value as? JsonArray
                if (arr == null) {
                    issues.add(
                        ToneIrValidationIssue(
                            path = path,
                            code = "invalid_field_key",
                            message = "Field key list '$key' must be an array of fld_* strings",
                        ),
                    )
                } else {
                    arr.forEachIndexed { idx, item ->
                        val str = (item as? JsonPrimitive)?.takeIf { it.isString }?.content
                        if (str == null) {
                            issues.add(
                                ToneIrValidationIssue(
                                    path = "$path[$idx]",
                                    code = "invalid_field_key",
                                    message = "Field key entry must be a string matching fld_* pattern",
                                ),
                            )
                        } else {
                            validateFieldKey("$path[$idx]", str, issues)
                        }
                    }
                }
            }

            lowerKey in CHART_TYPE_KEY_NAMES -> {
                val str = (value as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()
                if (!str.isNullOrEmpty() && ToneIrChartKind.fromWireName(str) == null) {
                    issues.add(
                        ToneIrValidationIssue(
                            path = path,
                            code = "unsupported_chart_type",
                            message = "Unsupported chart_type '$str'",
                        ),
                    )
                }
            }

            lowerKey in ONTOLOGY_URI_KEY_NAMES -> {
                val str = (value as? JsonPrimitive)?.takeIf { it.isString }?.content
                if (str == null) {
                    issues.add(
                        ToneIrValidationIssue(
                            path = path,
                            code = "invalid_ontology_uri",
                            message = "ontology_uri must be a canonical ontology://<ns>/<type> string",
                        ),
                    )
                } else if (str.isNotEmpty()) {
                    validateOntologyUri(path, str, issues)
                }
            }

            lowerKey in ACTION_URI_KEY_NAMES -> {
                val str = (value as? JsonPrimitive)?.takeIf { it.isString }?.content
                if (str == null) {
                    issues.add(
                        ToneIrValidationIssue(
                            path = path,
                            code = "invalid_action_uri",
                            message = "action_uri must be a canonical action://<ns>/<type> string",
                        ),
                    )
                } else if (str.isNotEmpty()) {
                    validateActionUri(path, str, issues)
                }
            }

            lowerKey in SOURCE_URI_KEY_NAMES -> {
                val str = (value as? JsonPrimitive)?.takeIf { it.isString }?.content
                if (str != null && str.startsWith("ontology://", ignoreCase = true)) {
                    validateOntologyUri(path, str, issues)
                }
            }

            lowerKey in TARGET_URI_KEY_NAMES -> {
                val str = (value as? JsonPrimitive)?.takeIf { it.isString }?.content
                if (str != null && str.startsWith("action://", ignoreCase = true)) {
                    validateActionUri(path, str, issues)
                }
            }

            lowerKey in PAPER_SIZE_KEY_NAMES -> {
                val str = (value as? JsonPrimitive)?.takeIf { it.isString }?.content
                if (str != null && str.isNotEmpty()) {
                    validatePaperSize(path, str, issues)
                }
            }
        }
    }

    private fun validateFieldKey(
        path: String,
        value: String,
        issues: MutableList<ToneIrValidationIssue>,
    ) {
        checkStringXss(path, value, issues)
        if (!FIELD_KEY_REGEX.matches(value)) {
            issues.add(
                ToneIrValidationIssue(
                    path = path,
                    code = "invalid_field_key",
                    message = "Field key '$value' must match fld_* pattern",
                ),
            )
        }
    }

    private fun validateOntologyUri(
        path: String,
        value: String,
        issues: MutableList<ToneIrValidationIssue>,
    ) {
        checkStringXss(path, value, issues)
        if (value.contains("..") || !ONTOLOGY_URI_REGEX.matches(value)) {
            issues.add(
                ToneIrValidationIssue(
                    path = path,
                    code = "invalid_ontology_uri",
                    message = "Invalid ontology:// URI '$value'",
                ),
            )
        }
    }

    private fun validateActionUri(
        path: String,
        value: String,
        issues: MutableList<ToneIrValidationIssue>,
    ) {
        checkStringXss(path, value, issues)
        if (value.contains("..") || !ACTION_URI_REGEX.matches(value)) {
            issues.add(
                ToneIrValidationIssue(
                    path = path,
                    code = "invalid_action_uri",
                    message = "Invalid action:// URI '$value'",
                ),
            )
        }
    }

    private fun validatePaperSize(
        path: String,
        value: String,
        issues: MutableList<ToneIrValidationIssue>,
    ) {
        if (value !in ALLOWED_PAPER_SIZES) {
            issues.add(
                ToneIrValidationIssue(
                    path = path,
                    code = "invalid_paper_size",
                    message = "Unsupported paper_size '$value'; allowed values: A4, Letter",
                ),
            )
        }
    }

    private fun checkStringXss(
        path: String,
        value: String,
        issues: MutableList<ToneIrValidationIssue>,
    ) {
        if (containsXssVector(value)) {
            issues.add(
                ToneIrValidationIssue(
                    path = path,
                    code = "xss_payload",
                    message = "Potential XSS vector detected in Tone IR payload",
                ),
            )
        }
    }

    private class WalkState(
        var blockCount: Int = 0,
        var maxDepth: Int = 0,
        var countExceededReported: Boolean = false,
    )

    private class RawWalkState(
        var depthExceededReported: Boolean = false,
    )
}
