package com.fdbase.mobile.core.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

@Serializable
enum class ToneIrBlockKind(val wireName: String) {
    AppPage("AppPage"),
    SplitMasterDetail("SplitMasterDetail"),
    TabsContainer("TabsContainer"),
    PropertyDrawer("PropertyDrawer"),
    MetricStrip("MetricStrip"),
    ChartBlock("ChartBlock"),
    DataGridBlock("DataGridBlock"),
    KanbanBlock("KanbanBlock"),
    FilterBarBlock("FilterBarBlock"),
    FormBlock("FormBlock"),
    DiffReviewBlock("DiffReviewBlock"),
    ApprovalActionCard("ApprovalActionCard"),
    ExportDocButton("ExportDocButton"),
    RunAgentButton("RunAgentButton"),
    ;

    companion object {
        private val byWireName = entries.associateBy { it.wireName }

        fun fromWireName(value: String): ToneIrBlockKind? = byWireName[value]
    }
}

@Serializable
enum class ToneIrChartKind(val wireName: String) {
    LineArea("LineArea"),
    Bar("Bar"),
    Combo("Combo"),
    Donut("Donut"),
    Funnel("Funnel"),
    Heatmap("Heatmap"),
    MatrixHeatmap("MatrixHeatmap"),
    RadialGauge("RadialGauge"),
    BreakdownBar("BreakdownBar"),
    ;

    companion object {
        private val byWireName = entries.associateBy { it.wireName }

        fun fromWireName(value: String): ToneIrChartKind? = byWireName[value]
    }
}

@Serializable
data class ToneIrDocument(
    @SerialName("schema_version")
    val schemaVersion: String = SCHEMA_VERSION,
    val title: String? = null,
    val description: String? = null,
    val root: ToneIrBlock? = null,
    val blocks: List<ToneIrBlock> = emptyList(),
) {
    fun topLevelBlocks(): List<ToneIrBlock> = buildList {
        if (root != null) add(root)
        addAll(blocks)
    }

    companion object {
        const val SCHEMA_VERSION: String = "tone.blocks/v1"
        val SUPPORTED_SCHEMA_VERSIONS: Set<String> = setOf("tone.blocks/v1", "tone.blocks/v2")
        const val MAX_BLOCK_DEPTH: Int = 16
        const val MAX_BLOCK_COUNT: Int = 200
        const val MAX_RAW_BYTES: Int = 524_288
    }
}

@Serializable
data class ToneIrBlock(
    val id: String? = null,
    val type: String,
    val title: String? = null,
    val description: String? = null,
    val riskLevel: String? = null,
    val scope: List<String> = emptyList(),
    val binding: ToneIrBinding? = null,
    val chart: ToneIrChartSpec? = null,
    val action: ToneIrAction? = null,
    val items: List<JsonObject> = emptyList(),
    val columns: List<ToneIrColumn> = emptyList(),
    val rows: List<List<JsonElement>> = emptyList(),
    val parameters: List<ToneIrParameter> = emptyList(),
    val props: JsonObject? = null,
    val children: List<ToneIrBlock> = emptyList(),
) {
    val kind: ToneIrBlockKind?
        get() = ToneIrBlockKind.fromWireName(type)
}

@Serializable
data class ToneIrColumn(
    @SerialName("field_key")
    val fieldKey: String,
    val label: String,
)

@Serializable
data class ToneIrParameter(
    val name: String,
    val label: String,
    val value: String,
)

@Serializable
data class ToneIrMetricSpec(
    @SerialName("field_key")
    val fieldKey: String,
    val aggregate: String,
    val label: String,
)

@Serializable
data class ToneIrFormOption(
    val value: String,
    val label: String,
)

@Serializable
data class ToneIrFormField(
    @SerialName("field_key")
    val fieldKey: String,
    val label: String,
    val type: String,
    val required: Boolean = false,
    val placeholder: String? = null,
    val default: JsonElement? = null,
    val options: List<ToneIrFormOption> = emptyList(),
)

@Serializable
data class ToneIrBinding(
    @SerialName("ontology_uri")
    val ontologyUri: String? = null,
    val source: String? = null,
    @SerialName("field_keys")
    val fieldKeys: List<String> = emptyList(),
    @SerialName("x_field_key")
    val xFieldKey: String? = null,
    @SerialName("y_field_key")
    val yFieldKey: String? = null,
    @SerialName("group_by_field_key")
    val groupByFieldKey: String? = null,
    @SerialName("filter_fields")
    val filterFields: List<String> = emptyList(),
    val metrics: List<ToneIrMetricSpec> = emptyList(),
    @SerialName("form_fields")
    val formFields: List<ToneIrFormField> = emptyList(),
)

@Serializable
data class ToneIrChartPoint(
    val label: String,
    val value: Double,
    val secondary: Double? = null,
    val row: String? = null,
    val col: String? = null,
)

@Serializable
data class ToneIrChartSpec(
    @SerialName("chart_type")
    val chartType: String,
    val data: List<ToneIrChartPoint> = emptyList(),
) {
    val kind: ToneIrChartKind?
        get() = ToneIrChartKind.fromWireName(chartType)
}

@Serializable
data class ToneIrAction(
    @SerialName("action_uri")
    val actionUri: String? = null,
    val target: String? = null,
    @SerialName("context_fields")
    val contextFields: List<String> = emptyList(),
    val params: JsonObject? = null,
    @SerialName("submit_label")
    val submitLabel: String? = null,
    val format: String? = null,
    @SerialName("paper_size")
    val paperSize: String? = null,
)

@Serializable
data class ToneIrValidationIssue(
    val path: String,
    val code: String,
    val message: String,
)

sealed interface ToneIrValidationResult {
    data class Valid(
        val blockCount: Int,
        val maxDepth: Int,
    ) : ToneIrValidationResult

    data class Invalid(
        val issues: List<ToneIrValidationIssue>,
    ) : ToneIrValidationResult
}
