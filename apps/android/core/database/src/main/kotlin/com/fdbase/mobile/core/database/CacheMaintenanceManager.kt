package com.fdbase.mobile.core.database

import com.fdbase.mobile.core.model.ChatMessage

/**
 * Summary of rows evicted during a [CacheMaintenanceManager.runMaintenance] pass.
 */
data class CacheMaintenanceResult(
    val overflowDeleted: Int,
    val expiredDeleted: Int,
) {
    val totalDeleted: Int
        get() = overflowDeleted + expiredDeleted
}

/**
 * Deterministic pagination and LRU/TTL maintenance coordinator for Room `message_cache`.
 *
 * Enforces bounded per-conversation storage (default 500 latest messages), TTL eviction
 * (default 30 days), and clean per-server cache pruning on server removal or logout.
 */
class CacheMaintenanceManager(
    private val messageCacheDao: MessageCacheDao,
    private val clockEpochMs: () -> Long = { System.currentTimeMillis() },
) {

    suspend fun getMessagesPage(
        serverId: String,
        conversationId: String,
        limit: Int,
        offset: Int,
    ): List<ChatMessage> {
        val cleanServerId = requireNonBlank(serverId, "serverId")
        val cleanConversationId = requireNonBlank(conversationId, "conversationId")
        require(limit > 0) { "limit must be positive" }
        require(offset >= 0) { "offset must be non-negative" }
        return with(CacheEntityMappers) {
            messageCacheDao.getMessagesPage(
                serverId = cleanServerId,
                conversationId = cleanConversationId,
                limit = limit,
                offset = offset,
            ).map { it.toDomain() }
        }
    }

    suspend fun countMessages(
        serverId: String,
        conversationId: String,
    ): Int {
        val cleanServerId = requireNonBlank(serverId, "serverId")
        val cleanConversationId = requireNonBlank(conversationId, "conversationId")
        return messageCacheDao.countMessages(cleanServerId, cleanConversationId)
    }

    suspend fun pruneConversationOverflow(
        serverId: String,
        conversationId: String,
        keepLatest: Int = DEFAULT_KEEP_LATEST_MESSAGES,
    ): Int {
        val cleanServerId = requireNonBlank(serverId, "serverId")
        val cleanConversationId = requireNonBlank(conversationId, "conversationId")
        require(keepLatest >= 0) { "keepLatest must be non-negative" }
        return messageCacheDao.pruneConversationOverflow(
            serverId = cleanServerId,
            conversationId = cleanConversationId,
            keepLatest = keepLatest,
        )
    }

    suspend fun pruneExpiredMessages(
        cutoffEpochMillis: Long = (clockEpochMs() - DEFAULT_TTL_MILLIS).coerceAtLeast(0L),
    ): Int {
        require(cutoffEpochMillis >= 0L) { "cutoffEpochMillis must be non-negative" }
        return messageCacheDao.pruneExpiredMessages(cutoffEpochMillis)
    }

    suspend fun pruneServerCache(serverId: String): Int {
        val cleanServerId = requireNonBlank(serverId, "serverId")
        return messageCacheDao.pruneServerCache(cleanServerId)
    }

    suspend fun runMaintenance(
        serverId: String,
        conversationId: String,
        keepLatest: Int = DEFAULT_KEEP_LATEST_MESSAGES,
        ttlMillis: Long = DEFAULT_TTL_MILLIS,
    ): CacheMaintenanceResult {
        require(ttlMillis > 0L) { "ttlMillis must be positive" }
        val cutoff = (clockEpochMs() - ttlMillis).coerceAtLeast(0L)
        val expiredDeleted = pruneExpiredMessages(cutoff)
        val overflowDeleted = pruneConversationOverflow(
            serverId = serverId,
            conversationId = conversationId,
            keepLatest = keepLatest,
        )
        return CacheMaintenanceResult(
            overflowDeleted = overflowDeleted,
            expiredDeleted = expiredDeleted,
        )
    }

    private fun requireNonBlank(value: String, fieldName: String): String {
        val trimmed = value.trim()
        require(trimmed.isNotEmpty()) { "$fieldName must not be blank" }
        return trimmed
    }

    companion object {
        const val DEFAULT_KEEP_LATEST_MESSAGES: Int = 500
        const val DEFAULT_TTL_DAYS: Long = 30L
        const val DEFAULT_TTL_MILLIS: Long = DEFAULT_TTL_DAYS * 24L * 60L * 60L * 1000L

        fun fromDatabase(
            database: FdbaseDatabase,
            clockEpochMs: () -> Long = { System.currentTimeMillis() },
        ): CacheMaintenanceManager = CacheMaintenanceManager(
            messageCacheDao = database.messageCacheDao(),
            clockEpochMs = clockEpochMs,
        )
    }
}
