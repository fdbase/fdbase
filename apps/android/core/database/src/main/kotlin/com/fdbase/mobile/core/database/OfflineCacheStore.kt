package com.fdbase.mobile.core.database

import androidx.room.withTransaction
import com.fdbase.mobile.core.model.ApprovalItem
import com.fdbase.mobile.core.model.BrandConfig
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ConversationSummary
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.SpaceSummary
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.map

/**
 * Queued offline mutation validated by [OfflineOutboxGuard].
 */
data class OutboxMutation(
    val idempotencyKey: String,
    val serverId: String,
    val mutationType: OutboxMutationType,
    val payloadJson: String,
    val createdAtEpochMs: Long,
    val attemptCount: Int = 0,
    val lastError: String? = null,
)

/**
 * Contract for per-server offline read cache and idempotent outbox storage (Room SQLite WAL).
 */
interface OfflineCacheStore {
    suspend fun clearServerCache(serverId: String)

    suspend fun wipeServer(serverId: String) = clearServerCache(serverId)

    // --- Server Profiles ---
    suspend fun upsertServerProfile(profile: ServerProfile)
    suspend fun listServerProfiles(): List<ServerProfile>
    suspend fun readServerProfile(serverId: String): ServerProfile? =
        listServerProfiles().firstOrNull { it.id == serverId }
    suspend fun getActiveServerProfile(): ServerProfile?
    suspend fun setActiveServer(serverId: String)
    suspend fun removeServerProfile(serverId: String)

    // --- Spaces ---
    suspend fun cacheSpaces(serverId: String, spaces: List<SpaceSummary>)
    suspend fun readSpaces(serverId: String): List<SpaceSummary>
    fun observeSpaces(serverId: String): Flow<List<SpaceSummary>>

    // --- Conversations & Messages ---
    suspend fun cacheConversations(serverId: String, conversations: List<ConversationSummary>)
    suspend fun replaceConversations(serverId: String, conversations: List<ConversationSummary>) =
        cacheConversations(serverId, conversations)
    suspend fun cacheConversations(
        serverId: String,
        conversations: List<ConversationSummary>,
        replaceAll: Boolean,
    ) {
        if (replaceAll) replaceConversations(serverId, conversations) else cacheConversations(serverId, conversations)
    }
    suspend fun readConversations(serverId: String): List<ConversationSummary>
    fun observeConversations(serverId: String): Flow<List<ConversationSummary>>

    suspend fun cacheMessages(serverId: String, conversationId: String, messages: List<ChatMessage>)
    suspend fun upsertMessages(serverId: String, conversationId: String, messages: List<ChatMessage>) =
        cacheMessages(serverId, conversationId, messages)
    suspend fun readMessages(serverId: String, conversationId: String): List<ChatMessage>
    suspend fun readMessagesPage(
        serverId: String,
        conversationId: String,
        limit: Int,
        offset: Int,
    ): List<ChatMessage> {
        if (limit <= 0 || offset < 0) return emptyList()
        val all = readMessages(serverId, conversationId)
        if (offset >= all.size) return emptyList()
        return all.subList(offset, minOf(offset + limit, all.size))
    }
    suspend fun countMessages(serverId: String, conversationId: String): Int =
        readMessages(serverId, conversationId).size
    fun observeMessages(serverId: String, conversationId: String): Flow<List<ChatMessage>>

    // --- Approvals ---
    suspend fun cacheApprovals(serverId: String, approvals: List<ApprovalItem>)
    suspend fun replaceApprovals(serverId: String, approvals: List<ApprovalItem>) =
        cacheApprovals(serverId, approvals)
    suspend fun cacheApprovals(
        serverId: String,
        approvals: List<ApprovalItem>,
        replaceAll: Boolean,
    ) {
        if (replaceAll) replaceApprovals(serverId, approvals) else cacheApprovals(serverId, approvals)
    }
    suspend fun readApprovals(serverId: String): List<ApprovalItem>
    fun observeApprovals(serverId: String): Flow<List<ApprovalItem>>

    // --- Brand ---
    suspend fun cacheBrand(serverId: String, brand: BrandConfig, etag: String? = null)
    suspend fun readBrand(serverId: String): BrandConfig?

    // --- Guarded Outbox ---
    suspend fun enqueueOutboxMutation(mutation: OutboxMutation)
    suspend fun listPendingOutboxMutations(serverId: String): List<OutboxMutation>
    fun observePendingOutboxMutations(serverId: String): Flow<List<OutboxMutation>> = emptyFlow()
    suspend fun listAllPendingOutboxMutations(): List<OutboxMutation> =
        listServerProfiles()
            .flatMap { profile -> listPendingOutboxMutations(profile.id) }
            .sortedBy { it.createdAtEpochMs }
    suspend fun findOutboxMutation(idempotencyKey: String): OutboxMutation? =
        listAllPendingOutboxMutations().firstOrNull { it.idempotencyKey == idempotencyKey }
    suspend fun updateOutboxPayload(idempotencyKey: String, payloadJson: String) {
        val existing = findOutboxMutation(idempotencyKey) ?: return
        enqueueOutboxMutation(existing.copy(payloadJson = payloadJson))
    }
    suspend fun recordOutboxFailure(idempotencyKey: String, lastError: String?)
    suspend fun removeOutboxMutation(idempotencyKey: String)
}

/**
 * Room-backed implementation of [OfflineCacheStore] with strict per-server isolation,
 * atomic [wipeServer] cleanup on logout, and fail-closed [OfflineOutboxGuard] enforcement.
 */
class RoomOfflineCacheStore(
    private val serverProfileDao: ServerProfileDao,
    private val spaceCacheDao: SpaceCacheDao,
    private val conversationCacheDao: ConversationCacheDao,
    private val messageCacheDao: MessageCacheDao,
    private val approvalCacheDao: ApprovalCacheDao,
    private val brandCacheDao: BrandCacheDao,
    private val outboxMutationDao: OutboxMutationDao,
    private val runInTransaction: suspend (suspend () -> Unit) -> Unit = { block -> block() },
    private val clockEpochMs: () -> Long = { System.currentTimeMillis() },
) : OfflineCacheStore {

    override suspend fun clearServerCache(serverId: String) {
        wipeServer(serverId)
    }

    override suspend fun wipeServer(serverId: String) {
        val cleanId = requireServerId(serverId)
        runInTransaction {
            spaceCacheDao.deleteByServer(cleanId)
            conversationCacheDao.deleteByServer(cleanId)
            messageCacheDao.deleteByServer(cleanId)
            approvalCacheDao.deleteByServer(cleanId)
            brandCacheDao.deleteByServer(cleanId)
            outboxMutationDao.deleteByServer(cleanId)
        }
    }

    override suspend fun upsertServerProfile(profile: ServerProfile) {
        requireServerId(profile.id)
        with(CacheEntityMappers) {
            serverProfileDao.upsert(profile.toEntity())
        }
    }

    override suspend fun listServerProfiles(): List<ServerProfile> =
        with(CacheEntityMappers) {
            serverProfileDao.listAll().map { it.toDomain() }
        }

    override suspend fun readServerProfile(serverId: String): ServerProfile? =
        with(CacheEntityMappers) {
            serverProfileDao.findById(requireServerId(serverId))?.toDomain()
        }

    override suspend fun getActiveServerProfile(): ServerProfile? =
        with(CacheEntityMappers) {
            serverProfileDao.findActive()?.toDomain()
        }

    override suspend fun setActiveServer(serverId: String) {
        serverProfileDao.setActive(requireServerId(serverId))
    }

    override suspend fun removeServerProfile(serverId: String) {
        val cleanId = requireServerId(serverId)
        runInTransaction {
            spaceCacheDao.deleteByServer(cleanId)
            conversationCacheDao.deleteByServer(cleanId)
            messageCacheDao.deleteByServer(cleanId)
            approvalCacheDao.deleteByServer(cleanId)
            brandCacheDao.deleteByServer(cleanId)
            outboxMutationDao.deleteByServer(cleanId)
            serverProfileDao.deleteById(cleanId)
        }
    }

    override suspend fun cacheSpaces(serverId: String, spaces: List<SpaceSummary>) {
        val cleanId = requireServerId(serverId)
        val now = clockEpochMs()
        val entities = with(CacheEntityMappers) {
            spaces.map { it.toEntity(cleanId, now) }
        }
        runInTransaction {
            spaceCacheDao.deleteByServer(cleanId)
            if (entities.isNotEmpty()) {
                spaceCacheDao.upsertAll(entities)
            }
        }
    }

    override suspend fun readSpaces(serverId: String): List<SpaceSummary> =
        with(CacheEntityMappers) {
            spaceCacheDao.listByServer(requireServerId(serverId)).map { it.toDomain() }
        }

    override fun observeSpaces(serverId: String): Flow<List<SpaceSummary>> =
        spaceCacheDao.observeByServer(requireServerId(serverId)).map { list ->
            with(CacheEntityMappers) { list.map { it.toDomain() } }
        }

    override suspend fun cacheConversations(serverId: String, conversations: List<ConversationSummary>) {
        val cleanId = requireServerId(serverId)
        val now = clockEpochMs()
        val entities = with(CacheEntityMappers) {
            conversations.map { it.toEntity(cleanId, now) }
        }
        if (entities.isNotEmpty()) {
            conversationCacheDao.upsertAll(entities)
        }
    }

    override suspend fun replaceConversations(serverId: String, conversations: List<ConversationSummary>) {
        val cleanId = requireServerId(serverId)
        val now = clockEpochMs()
        val entities = with(CacheEntityMappers) {
            conversations.map { it.toEntity(cleanId, now) }
        }
        runInTransaction {
            conversationCacheDao.deleteByServer(cleanId)
            if (entities.isNotEmpty()) {
                conversationCacheDao.upsertAll(entities)
            }
        }
    }

    override suspend fun readConversations(serverId: String): List<ConversationSummary> =
        with(CacheEntityMappers) {
            conversationCacheDao.listByServer(requireServerId(serverId)).map { it.toDomain() }
        }

    override fun observeConversations(serverId: String): Flow<List<ConversationSummary>> =
        conversationCacheDao.observeByServer(requireServerId(serverId)).map { list ->
            with(CacheEntityMappers) { list.map { it.toDomain() } }
        }

    override suspend fun cacheMessages(
        serverId: String,
        conversationId: String,
        messages: List<ChatMessage>,
    ) {
        val cleanId = requireServerId(serverId)
        val now = clockEpochMs()
        val entities = with(CacheEntityMappers) {
            messages.map { it.toEntity(cleanId, now) }
        }
        runInTransaction {
            messageCacheDao.deleteByConversation(cleanId, conversationId)
            if (entities.isNotEmpty()) {
                messageCacheDao.upsertAll(entities)
            }
        }
    }

    override suspend fun upsertMessages(
        serverId: String,
        conversationId: String,
        messages: List<ChatMessage>,
    ) {
        val cleanId = requireServerId(serverId)
        val now = clockEpochMs()
        val entities = with(CacheEntityMappers) {
            messages.map { it.toEntity(cleanId, now) }
        }
        if (entities.isNotEmpty()) {
            messageCacheDao.upsertAll(entities)
        }
    }

    override suspend fun readMessages(serverId: String, conversationId: String): List<ChatMessage> =
        with(CacheEntityMappers) {
            messageCacheDao.listByConversation(requireServerId(serverId), conversationId)
                .map { it.toDomain() }
        }

    override suspend fun readMessagesPage(
        serverId: String,
        conversationId: String,
        limit: Int,
        offset: Int,
    ): List<ChatMessage> {
        require(limit > 0) { "limit must be positive" }
        require(offset >= 0) { "offset must be non-negative" }
        return with(CacheEntityMappers) {
            messageCacheDao.getMessagesPage(requireServerId(serverId), conversationId, limit, offset)
                .map { it.toDomain() }
        }
    }

    override suspend fun countMessages(serverId: String, conversationId: String): Int =
        messageCacheDao.countMessages(requireServerId(serverId), conversationId)

    override fun observeMessages(serverId: String, conversationId: String): Flow<List<ChatMessage>> =
        messageCacheDao.observeByConversation(requireServerId(serverId), conversationId).map { list ->
            with(CacheEntityMappers) { list.map { it.toDomain() } }
        }

    override suspend fun cacheApprovals(serverId: String, approvals: List<ApprovalItem>) {
        val cleanId = requireServerId(serverId)
        val now = clockEpochMs()
        val entities = with(CacheEntityMappers) {
            approvals.map { it.toEntity(cleanId, now) }
        }
        if (entities.isNotEmpty()) {
            approvalCacheDao.upsertAll(entities)
        }
    }

    override suspend fun replaceApprovals(serverId: String, approvals: List<ApprovalItem>) {
        val cleanId = requireServerId(serverId)
        val now = clockEpochMs()
        val entities = with(CacheEntityMappers) {
            approvals.map { it.toEntity(cleanId, now) }
        }
        runInTransaction {
            approvalCacheDao.deleteByServer(cleanId)
            if (entities.isNotEmpty()) {
                approvalCacheDao.upsertAll(entities)
            }
        }
    }

    override suspend fun readApprovals(serverId: String): List<ApprovalItem> =
        with(CacheEntityMappers) {
            approvalCacheDao.listByServer(requireServerId(serverId)).map { it.toDomain() }
        }

    override fun observeApprovals(serverId: String): Flow<List<ApprovalItem>> =
        approvalCacheDao.observeByServer(requireServerId(serverId)).map { list ->
            with(CacheEntityMappers) { list.map { it.toDomain() } }
        }

    override suspend fun cacheBrand(serverId: String, brand: BrandConfig, etag: String?) {
        val cleanId = requireServerId(serverId)
        val entity = with(CacheEntityMappers) {
            brand.toEntity(serverId = cleanId, etag = etag, cachedAtEpochMs = clockEpochMs())
        }
        brandCacheDao.upsert(entity)
    }

    override suspend fun readBrand(serverId: String): BrandConfig? =
        with(CacheEntityMappers) {
            brandCacheDao.findByServer(requireServerId(serverId))?.toDomain()
        }

    override suspend fun enqueueOutboxMutation(mutation: OutboxMutation) {
        val cleanServerId = requireServerId(mutation.serverId)
        require(mutation.idempotencyKey.isNotBlank()) { "idempotencyKey must not be blank" }
        OfflineOutboxGuard.requireAllowed(mutation.mutationType)
        outboxMutationDao.upsert(
            OutboxMutationEntity(
                idempotencyKey = mutation.idempotencyKey.trim(),
                serverId = cleanServerId,
                mutationType = mutation.mutationType.wireName,
                payloadJson = mutation.payloadJson,
                createdAtEpochMs = mutation.createdAtEpochMs,
                attemptCount = mutation.attemptCount,
                lastError = mutation.lastError,
            ),
        )
    }

    override suspend fun listPendingOutboxMutations(serverId: String): List<OutboxMutation> =
        outboxMutationDao.listByServer(requireServerId(serverId)).mapNotNull(::entityToOutboxMutation)

    override fun observePendingOutboxMutations(serverId: String): Flow<List<OutboxMutation>> =
        outboxMutationDao.observeByServer(requireServerId(serverId)).map { list ->
            list.mapNotNull(::entityToOutboxMutation)
        }

    override suspend fun listAllPendingOutboxMutations(): List<OutboxMutation> =
        outboxMutationDao.listAll().mapNotNull(::entityToOutboxMutation)

    override suspend fun findOutboxMutation(idempotencyKey: String): OutboxMutation? =
        outboxMutationDao.findByKey(idempotencyKey.trim())?.let(::entityToOutboxMutation)

    override suspend fun updateOutboxPayload(idempotencyKey: String, payloadJson: String) {
        outboxMutationDao.updatePayload(idempotencyKey.trim(), payloadJson)
    }

    private fun entityToOutboxMutation(entity: OutboxMutationEntity): OutboxMutation? {
        val type = runCatching { OfflineOutboxGuard.requireAllowed(entity.mutationType) }.getOrNull()
            ?: return null
        return OutboxMutation(
            idempotencyKey = entity.idempotencyKey,
            serverId = entity.serverId,
            mutationType = type,
            payloadJson = entity.payloadJson,
            createdAtEpochMs = entity.createdAtEpochMs,
            attemptCount = entity.attemptCount,
            lastError = entity.lastError,
        )
    }

    override suspend fun recordOutboxFailure(idempotencyKey: String, lastError: String?) {
        outboxMutationDao.recordFailure(idempotencyKey, lastError)
    }

    override suspend fun removeOutboxMutation(idempotencyKey: String) {
        outboxMutationDao.deleteByKey(idempotencyKey)
    }

    private fun requireServerId(serverId: String): String {
        val clean = serverId.trim()
        require(clean.isNotEmpty()) { "serverId must not be blank" }
        return clean
    }

    companion object {
        fun fromDatabase(
            database: FdbaseDatabase,
            clockEpochMs: () -> Long = { System.currentTimeMillis() },
        ): RoomOfflineCacheStore =
            RoomOfflineCacheStore(
                serverProfileDao = database.serverProfileDao(),
                spaceCacheDao = database.spaceCacheDao(),
                conversationCacheDao = database.conversationCacheDao(),
                messageCacheDao = database.messageCacheDao(),
                approvalCacheDao = database.approvalCacheDao(),
                brandCacheDao = database.brandCacheDao(),
                outboxMutationDao = database.outboxMutationDao(),
                runInTransaction = { block -> database.withTransaction { block() } },
                clockEpochMs = clockEpochMs,
            )
    }
}
