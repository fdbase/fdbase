package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.model.ToneIrBinding
import com.fdbase.mobile.core.model.ToneIrBlock
import com.fdbase.mobile.core.model.ToneIrBlockKind
import com.fdbase.mobile.core.model.ToneIrColumn
import com.fdbase.mobile.core.model.ToneIrDocument
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

data class ParsedOntologyUri(
    val namespace: String,
    val objectType: String,
)

data class OntologyHydrationOutcome(
    val document: ToneIrDocument,
    val boundBlockCount: Int,
    val errorsByKey: Map<String, String> = emptyMap(),
)

/**
 * Mobile dynamic ontology data binding client backed by `POST /api/v1/ontology/batch-query`.
 *
 * Collects all `ToneIrBinding.ontologyUri` declarations across a [ToneIrDocument], executes them
 * concurrently on the server in a single HTTP RTT (chunked at [OkHttpFdbaseApiClient.MAX_ONTOLOGY_BATCH_QUERY_ITEMS]),
 * and hydrates `MetricStrip`, `DataGridBlock`, `KanbanBlock`, and `PropertyDrawer` blocks natively
 * while preserving server-side OSP/PSP masking and per-query fail-closed errors.
 */
class OntologyBindingClient(
    private val apiClient: FdbaseApiClient,
) {
    suspend fun hydrateDocument(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        document: ToneIrDocument,
        defaultLimit: Int = DEFAULT_QUERY_LIMIT,
        extraFiltersByBlockId: Map<String, List<OntologyFilterClause>> = emptyMap(),
    ): AppResult<OntologyHydrationOutcome> {
        val collected = mutableListOf<PendingBindingQuery>()
        var seq = 0
        fun collect(block: ToneIrBlock) {
            val binding = block.binding
            val parsed = parseOntologyUri(binding?.ontologyUri)
            if (binding != null && parsed != null) {
                val key = block.id?.trim()?.takeIf { it.isNotEmpty() } ?: "blk_${seq++}"
                val aggregates = binding.metrics.map { metric ->
                    OntologyAggregateSpec(
                        alias = metric.fieldKey,
                        op = metric.aggregate,
                        property = metric.fieldKey.takeIf { it.isNotBlank() },
                    )
                }
                val filters = extraFiltersByBlockId[key].orEmpty()
                collected += PendingBindingQuery(
                    key = key,
                    item = OntologyBatchQueryItem(
                        key = key,
                        spaceSlug = spaceSlug,
                        namespace = parsed.namespace,
                        objectType = parsed.objectType,
                        filters = filters,
                        aggregates = aggregates,
                        limit = defaultLimit,
                    ),
                )
            }
            block.children.forEach(::collect)
        }

        document.root?.let(::collect)
        document.blocks.forEach(::collect)

        if (collected.isEmpty()) {
            return AppResult.Success(
                OntologyHydrationOutcome(
                    document = document,
                    boundBlockCount = 0,
                ),
            )
        }

        val resultsByKey = linkedMapOf<String, OntologyQueryObjectsResult>()
        val errorsByKey = linkedMapOf<String, String>()

        for (chunk in collected.chunked(OkHttpFdbaseApiClient.MAX_ONTOLOGY_BATCH_QUERY_ITEMS)) {
            val request = OntologyBatchQueryRequest(
                spaceSlug = spaceSlug,
                queries = chunk.map { it.item },
            )
            when (val response = apiClient.batchQueryOntology(endpoint, request)) {
                is AppResult.Failure -> return response
                is AppResult.Success -> {
                    for (entry in response.value.results) {
                        val key = entry.key ?: chunk.getOrNull(entry.index)?.key ?: continue
                        if (entry.result != null) {
                            resultsByKey[key] = entry.result
                        } else if (!entry.error.isNullOrBlank() || !entry.code.isNullOrBlank()) {
                            errorsByKey[key] = entry.code?.takeIf { it.isNotBlank() } ?: entry.error.orEmpty()
                        }
                    }
                }
            }
        }

        var hydrateSeq = 0
        fun hydrateBlock(block: ToneIrBlock): ToneIrBlock {
            val binding = block.binding
            val parsed = parseOntologyUri(binding?.ontologyUri)
            val key = if (binding != null && parsed != null) {
                block.id?.trim()?.takeIf { it.isNotEmpty() } ?: "blk_${hydrateSeq++}"
            } else {
                null
            }
            val queryResult = key?.let { resultsByKey[it] }
            val hydratedChildren = block.children.map(::hydrateBlock)
            val updated = if (queryResult != null && binding != null) {
                applyResultToBlock(block, binding, queryResult)
            } else {
                block
            }
            return updated.copy(children = hydratedChildren)
        }

        val hydratedDoc = document.copy(
            root = document.root?.let(::hydrateBlock),
            blocks = document.blocks.map(::hydrateBlock),
        )
        return AppResult.Success(
            OntologyHydrationOutcome(
                document = hydratedDoc,
                boundBlockCount = resultsByKey.size,
                errorsByKey = errorsByKey,
            ),
        )
    }

    private fun applyResultToBlock(
        block: ToneIrBlock,
        binding: ToneIrBinding,
        result: OntologyQueryObjectsResult,
    ): ToneIrBlock = when (block.kind) {
        ToneIrBlockKind.MetricStrip -> {
            val metricItems = binding.metrics.map { metric ->
                val rawValue = result.aggregations[metric.fieldKey]
                    ?: result.aggregations[metric.label]
                    ?: if (metric.aggregate.equals("count", ignoreCase = true)) {
                        JsonPrimitive(result.total)
                    } else {
                        null
                    }
                buildJsonObject {
                    put("field_key", metric.fieldKey)
                    put("label", metric.label)
                    put("value", rawValue.asScalarString() ?: "—")
                }
            }
            block.copy(items = if (metricItems.isNotEmpty()) metricItems else block.items)
        }

        ToneIrBlockKind.DataGridBlock -> {
            val effectiveColumns = if (block.columns.isNotEmpty()) {
                block.columns
            } else {
                binding.fieldKeys.map { key -> ToneIrColumn(fieldKey = key, label = key) }
            }
            val rows = result.items.map { instance ->
                effectiveColumns.map { col ->
                    instance.properties[col.fieldKey]
                        ?: when (col.fieldKey) {
                            "title" -> JsonPrimitive(instance.title ?: instance.id)
                            "id" -> JsonPrimitive(instance.id)
                            else -> JsonPrimitive("")
                        }
                }
            }
            block.copy(columns = effectiveColumns, rows = rows)
        }

        ToneIrBlockKind.KanbanBlock -> {
            val laneKey = binding.groupByFieldKey
            val items = result.items.map { instance ->
                buildJsonObject {
                    put("id", instance.id)
                    put("title", instance.title ?: instance.id)
                    if (!laneKey.isNullOrBlank()) {
                        instance.properties[laneKey]?.let { put(laneKey, it) }
                    }
                    for ((propKey, propVal) in instance.properties) {
                        if (propKey != "id" && propKey != "title" && propKey != laneKey) {
                            put(propKey, propVal)
                        }
                    }
                }
            }
            block.copy(items = items)
        }

        ToneIrBlockKind.PropertyDrawer -> {
            val first = result.items.firstOrNull()
            if (first == null) {
                block
            } else {
                val keys = binding.fieldKeys.ifEmpty { first.properties.keys.toList() }
                val propItems: List<JsonObject> = keys.map { key ->
                    buildJsonObject {
                        put("field_key", key)
                        put("label", key)
                        put("value", first.properties[key].asScalarString() ?: "—")
                    }
                }
                block.copy(items = propItems)
            }
        }

        else -> block
    }

    private data class PendingBindingQuery(
        val key: String,
        val item: OntologyBatchQueryItem,
    )

    companion object {
        const val DEFAULT_QUERY_LIMIT: Int = 50
        private val IDENT_REGEX = Regex("^[a-zA-Z][a-zA-Z0-9_-]{0,63}$")

        /**
         * Parses `ontology://<namespace>/<objectType>` (or `<namespace>/<objectType>`)
         * while rejecting traversal segments and malformed identifiers.
         */
        fun parseOntologyUri(raw: String?): ParsedOntologyUri? {
            val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            val body = when {
                trimmed.startsWith("ontology://", ignoreCase = true) -> trimmed.substring("ontology://".length)
                "://" in trimmed -> return null
                else -> trimmed
            }.trim('/')
            val parts = body.split('/').filter { it.isNotEmpty() }
            if (parts.size != 2) return null
            val namespace = parts[0]
            val objectType = parts[1]
            if (!IDENT_REGEX.matches(namespace) || !IDENT_REGEX.matches(objectType)) {
                return null
            }
            return ParsedOntologyUri(namespace = namespace, objectType = objectType)
        }

        private fun JsonElement?.asScalarString(): String? = when (this) {
            null -> null
            is JsonPrimitive -> contentOrNull
            else -> toString()
        }
    }
}
