package com.fdbase.mobile.feature.memory

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * Storage and session-injection tier for a Space memory entry (aligned with OpenAPI `MemoryTier`).
 */
@Serializable
enum class MemoryTier {
    @SerialName("hot_index")
    HOT_INDEX,

    @SerialName("cold_note")
    COLD_NOTE,
}

/**
 * Origin classification for a Space memory entry (aligned with OpenAPI `MemoryAuthorKind`).
 */
@Serializable
enum class MemoryAuthorKind {
    @SerialName("user")
    USER,

    @SerialName("agent_hitl")
    AGENT_HITL,

    @SerialName("dream")
    DREAM,

    @SerialName("import")
    IMPORT,

    @SerialName("system")
    SYSTEM,
}

/**
 * Immutable wire DTO representing a single Space-scoped memory entry.
 *
 * Strictly memory-only on Android: never persist sensitive copies to Room, DataStore, or disk.
 */
@Serializable
data class MemoryEntryDto(
    val id: String,
    val tier: MemoryTier = MemoryTier.HOT_INDEX,
    @SerialName("topic_path")
    val topicPath: String = "",
    @SerialName("summary_line")
    val summaryLine: String = "",
    val content: String,
    @SerialName("source_uri")
    val sourceUri: String,
    @SerialName("author_kind")
    val authorKind: MemoryAuthorKind = MemoryAuthorKind.USER,
    @SerialName("version_rev")
    val versionRev: Long = 1L,
    val stale: Boolean = false,
    @SerialName("updated_at")
    val updatedAt: String,
)

/**
 * Immutable list envelope returned for Space memory synchronization (`?since=rev`).
 */
@Serializable
data class MemoryListResponseDto(
    val entries: List<MemoryEntryDto> = emptyList(),
    @SerialName("memory_rev")
    val memoryRev: Long = 0L,
    @SerialName("has_more")
    val hasMore: Boolean = false,
)

/**
 * Immutable request payload for `POST /api/v1/spaces/{space_id}/memory/recall`
 * (aligned with OpenAPI `MemoryRecallRequest`).
 */
@Serializable
data class MemoryRecallRequestDto(
    val query: String,
    val kind: String? = null,
    val limit: Long? = null,
    @SerialName("include_external_mcp")
    val includeExternalMcp: Boolean? = null,
)

/**
 * Immutable ranked recall hit (aligned with OpenAPI `MemoryRecallHit`).
 */
@Serializable
data class MemoryRecallHitDto(
    val entry: MemoryEntryDto,
    val score: Double,
    @SerialName("matched_via")
    val matchedVia: String,
)

/**
 * Immutable response payload for `POST /api/v1/spaces/{space_id}/memory/recall`
 * (aligned with OpenAPI `MemoryRecallResponse`).
 */
@Serializable
data class MemoryRecallResponseDto(
    val hits: List<MemoryRecallHitDto> = emptyList(),
    @SerialName("active_driver")
    val activeDriver: String = "builtin.space",
    @SerialName("external_fallback_notice")
    val externalFallbackNotice: String? = null,
)

/**
 * Immutable confirmation payload for `DELETE /api/v1/spaces/{space_id}/memory/{entry_id}`
 * (aligned with OpenAPI `MemoryForgetResponse`).
 */
@Serializable
data class MemoryForgetResponseDto(
    val forgotten: Boolean,
    @SerialName("entry_id")
    val entryId: String,
    @SerialName("provider_id")
    val providerId: String = "builtin.space",
)
