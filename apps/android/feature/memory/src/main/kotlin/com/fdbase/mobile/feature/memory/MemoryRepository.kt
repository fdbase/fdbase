package com.fdbase.mobile.feature.memory

import com.fdbase.mobile.core.common.AppResult

/**
 * Lightweight stateless repository protocol for Space memory verification and forget operations.
 *
 * Contract rule: implementations MUST query the authoritative remote server directly and MUST NOT
 * persist sensitive memory entry copies into local Room databases, DataStore, or files.
 */
interface MemoryRepository {
    suspend fun listEntries(
        spaceId: String,
        sinceRev: Long? = null,
    ): AppResult<MemoryListResponseDto>

    suspend fun recall(
        spaceId: String,
        query: String,
    ): AppResult<MemoryRecallResponseDto>

    suspend fun forget(
        spaceId: String,
        entryId: String,
    ): AppResult<MemoryForgetResponseDto>
}
