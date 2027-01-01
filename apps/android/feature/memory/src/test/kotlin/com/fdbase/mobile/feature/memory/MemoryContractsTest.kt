package com.fdbase.mobile.feature.memory

import com.fdbase.mobile.core.common.AppResult
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class MemoryContractsTest {
    private val json = Json {
        ignoreUnknownKeys = true
        explicitNulls = false
        encodeDefaults = true
    }

    @Test
    fun `MemoryEntryDto decodes OpenAPI snake_case payload for hot_index and cold_note`() {
        val rawHot = """
            {
              "id": "11111111-1111-4111-8111-111111111111",
              "tier": "hot_index",
              "topic_path": "preferences/style",
              "summary_line": "Prefer concise Chinese replies",
              "content": "Respond concisely in Chinese unless asked otherwise.",
              "source_uri": "fdb://chat/conv_01/msg_02",
              "author_kind": "user",
              "version_rev": 3,
              "stale": false,
              "updated_at": "2026-12-31T08:00:00Z",
              "extra_server_field": "ignored"
            }
        """.trimIndent()

        val hot = json.decodeFromString(MemoryEntryDto.serializer(), rawHot)
        assertEquals("11111111-1111-4111-8111-111111111111", hot.id)
        assertEquals(MemoryTier.HOT_INDEX, hot.tier)
        assertEquals("preferences/style", hot.topicPath)
        assertEquals("Prefer concise Chinese replies", hot.summaryLine)
        assertEquals("fdb://chat/conv_01/msg_02", hot.sourceUri)
        assertEquals(MemoryAuthorKind.USER, hot.authorKind)
        assertEquals(3L, hot.versionRev)
        assertFalse(hot.stale)
        assertEquals("2026-12-31T08:00:00Z", hot.updatedAt)

        val cold = hot.copy(
            id = "22222222-2222-4222-8222-222222222222",
            tier = MemoryTier.COLD_NOTE,
            authorKind = MemoryAuthorKind.DREAM,
            stale = true,
        )
        val encoded = json.encodeToString(cold)
        assertTrue(encoded.contains("\"tier\":\"cold_note\""))
        assertTrue(encoded.contains("\"author_kind\":\"dream\""))
        assertTrue(encoded.contains("\"stale\":true"))
        val decoded = json.decodeFromString(MemoryEntryDto.serializer(), encoded)
        assertEquals(cold, decoded)
    }

    @Test
    fun `MemoryListResponseDto and MemoryForgetResponseDto round-trip cleanly`() {
        val entry = MemoryEntryDto(
            id = "33333333-3333-4333-8333-333333333333",
            tier = MemoryTier.HOT_INDEX,
            topicPath = "ops/runbook",
            summaryLine = "Deploy window is Tuesday 02:00 UTC",
            content = "Production deploys run on Tuesday at 02:00 UTC.",
            sourceUri = "fdb://kb/ops/doc_10",
            authorKind = MemoryAuthorKind.AGENT_HITL,
            versionRev = 7L,
            stale = false,
            updatedAt = "2026-12-31T09:15:00Z",
        )
        val listDto = MemoryListResponseDto(
            entries = listOf(entry),
            memoryRev = 12L,
            hasMore = false,
        )
        val listJson = json.encodeToString(listDto)
        assertTrue(listJson.contains("\"memory_rev\":12"))
        assertEquals(listDto, json.decodeFromString(MemoryListResponseDto.serializer(), listJson))

        val forgetDto = MemoryForgetResponseDto(
            forgotten = true,
            entryId = entry.id,
            providerId = "builtin.space",
        )
        val forgetJson = json.encodeToString(forgetDto)
        assertTrue(forgetJson.contains("\"entry_id\":\"${entry.id}\""))
        assertTrue(forgetJson.contains("\"provider_id\":\"builtin.space\""))
        assertEquals(forgetDto, json.decodeFromString(MemoryForgetResponseDto.serializer(), forgetJson))
    }

    @Test
    fun `MemoryRepository protocol supports stateless list, recall, and forget`() = runTest {
        val stored = mutableListOf(
            MemoryEntryDto(
                id = "44444444-4444-4444-8444-444444444444",
                tier = MemoryTier.HOT_INDEX,
                topicPath = "team/decisions",
                summaryLine = "iOS primary, Android placeholder",
                content = "Keep Android memory module thin and stateless.",
                sourceUri = "fdb://kb/mobile/m8",
                authorKind = MemoryAuthorKind.USER,
                versionRev = 2L,
                stale = false,
                updatedAt = "2026-12-31T10:00:00Z",
            ),
        )
        val repo = object : MemoryRepository {
            override suspend fun listEntries(
                spaceId: String,
                sinceRev: Long?,
            ): AppResult<MemoryListResponseDto> = AppResult.Success(
                MemoryListResponseDto(
                    entries = stored.filter { sinceRev == null || it.versionRev > sinceRev },
                    memoryRev = stored.maxOfOrNull { it.versionRev } ?: 0L,
                ),
            )

            override suspend fun recall(
                spaceId: String,
                query: String,
            ): AppResult<MemoryRecallResponseDto> = AppResult.Success(
                MemoryRecallResponseDto(
                    hits = stored
                        .filter { it.content.contains(query, ignoreCase = true) }
                        .map { MemoryRecallHitDto(entry = it, score = 0.95, matchedVia = "fts") },
                ),
            )

            override suspend fun forget(
                spaceId: String,
                entryId: String,
            ): AppResult<MemoryForgetResponseDto> {
                val removed = stored.removeAll { it.id == entryId }
                return AppResult.Success(
                    MemoryForgetResponseDto(
                        forgotten = removed,
                        entryId = entryId,
                        providerId = "builtin.space",
                    ),
                )
            }
        }

        val listed = repo.listEntries("spc_01", sinceRev = 1L)
        assertTrue(listed.isSuccess)
        assertEquals(1, listed.getOrNull()?.entries?.size)

        val recalled = repo.recall("spc_01", "stateless")
        assertEquals(1, recalled.getOrNull()?.hits?.size)

        val forgotten = repo.forget("spc_01", "44444444-4444-4444-8444-444444444444")
        assertEquals(true, forgotten.getOrNull()?.forgotten)
        assertEquals(0, repo.listEntries("spc_01", sinceRev = null).getOrNull()?.entries?.size)
    }
}
