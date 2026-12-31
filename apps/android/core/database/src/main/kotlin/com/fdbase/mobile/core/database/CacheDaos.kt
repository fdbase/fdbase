package com.fdbase.mobile.core.database

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import kotlinx.coroutines.flow.Flow

@Dao
interface ServerProfileDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(entity: ServerProfileEntity)

    @Query("SELECT * FROM server_profiles ORDER BY added_at_epoch_ms ASC")
    suspend fun listAll(): List<ServerProfileEntity>

    @Query("SELECT * FROM server_profiles WHERE server_id = :serverId LIMIT 1")
    suspend fun findById(serverId: String): ServerProfileEntity?

    @Query("SELECT * FROM server_profiles WHERE is_active = 1 LIMIT 1")
    suspend fun findActive(): ServerProfileEntity?

    @Query("UPDATE server_profiles SET is_active = CASE WHEN server_id = :serverId THEN 1 ELSE 0 END")
    suspend fun setActive(serverId: String)

    @Query("DELETE FROM server_profiles WHERE server_id = :serverId")
    suspend fun deleteById(serverId: String)
}

@Dao
interface SpaceCacheDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(entities: List<SpaceCacheEntity>)

    @Query("SELECT * FROM space_cache WHERE server_id = :serverId ORDER BY name ASC")
    suspend fun listByServer(serverId: String): List<SpaceCacheEntity>

    @Query("SELECT * FROM space_cache WHERE server_id = :serverId ORDER BY name ASC")
    fun observeByServer(serverId: String): Flow<List<SpaceCacheEntity>>

    @Query("DELETE FROM space_cache WHERE server_id = :serverId")
    suspend fun deleteByServer(serverId: String)
}

@Dao
interface ConversationCacheDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(entities: List<ConversationCacheEntity>)

    @Query("SELECT * FROM conversation_cache WHERE server_id = :serverId ORDER BY is_pinned DESC, updated_at DESC")
    suspend fun listByServer(serverId: String): List<ConversationCacheEntity>

    @Query("SELECT * FROM conversation_cache WHERE server_id = :serverId ORDER BY is_pinned DESC, updated_at DESC")
    fun observeByServer(serverId: String): Flow<List<ConversationCacheEntity>>

    @Query("DELETE FROM conversation_cache WHERE server_id = :serverId")
    suspend fun deleteByServer(serverId: String)
}

@Dao
interface MessageCacheDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(entities: List<MessageCacheEntity>)

    @Query(
        "SELECT * FROM message_cache WHERE server_id = :serverId AND conversation_id = :conversationId " +
            "ORDER BY CASE WHEN seq > 0 THEN 0 ELSE 1 END ASC, seq ASC, cached_at_epoch_ms ASC, created_at ASC, id ASC",
    )
    suspend fun listByConversation(serverId: String, conversationId: String): List<MessageCacheEntity>

    @Query(
        "SELECT * FROM message_cache WHERE server_id = :serverId AND conversation_id = :conversationId " +
            "ORDER BY CASE WHEN seq > 0 THEN 0 ELSE 1 END ASC, seq ASC, cached_at_epoch_ms ASC, created_at ASC, id ASC " +
            "LIMIT :limit OFFSET :offset",
    )
    suspend fun getMessagesPage(
        serverId: String,
        conversationId: String,
        limit: Int,
        offset: Int,
    ): List<MessageCacheEntity>

    @Query(
        "SELECT COUNT(*) FROM message_cache WHERE server_id = :serverId AND conversation_id = :conversationId",
    )
    suspend fun countMessages(serverId: String, conversationId: String): Int

    @Query(
        "SELECT * FROM message_cache WHERE server_id = :serverId AND conversation_id = :conversationId " +
            "ORDER BY CASE WHEN seq > 0 THEN 0 ELSE 1 END ASC, seq ASC, cached_at_epoch_ms ASC, created_at ASC, id ASC",
    )
    fun observeByConversation(serverId: String, conversationId: String): Flow<List<MessageCacheEntity>>

    @Query(
        "DELETE FROM message_cache " +
            "WHERE server_id = :serverId AND conversation_id = :conversationId " +
            "AND id NOT IN (" +
            "SELECT id FROM message_cache " +
            "WHERE server_id = :serverId AND conversation_id = :conversationId " +
            "ORDER BY CASE WHEN seq > 0 THEN 0 ELSE 1 END DESC, seq DESC, cached_at_epoch_ms DESC, created_at DESC, id DESC " +
            "LIMIT :keepLatest" +
            ")",
    )
    suspend fun pruneConversationOverflow(
        serverId: String,
        conversationId: String,
        keepLatest: Int = 500,
    ): Int

    @Query("DELETE FROM message_cache WHERE cached_at_epoch_ms < :cutoffEpochMillis")
    suspend fun pruneExpiredMessages(cutoffEpochMillis: Long): Int

    @Query("DELETE FROM message_cache WHERE server_id = :serverId")
    suspend fun pruneServerCache(serverId: String): Int

    @Query("DELETE FROM message_cache WHERE server_id = :serverId AND conversation_id = :conversationId")
    suspend fun deleteByConversation(serverId: String, conversationId: String)

    @Query("DELETE FROM message_cache WHERE server_id = :serverId")
    suspend fun deleteByServer(serverId: String)
}

@Dao
interface ApprovalCacheDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(entities: List<ApprovalCacheEntity>)

    @Query("SELECT * FROM approval_cache WHERE server_id = :serverId ORDER BY created_at DESC")
    suspend fun listByServer(serverId: String): List<ApprovalCacheEntity>

    @Query("SELECT * FROM approval_cache WHERE server_id = :serverId ORDER BY created_at DESC")
    fun observeByServer(serverId: String): Flow<List<ApprovalCacheEntity>>

    @Query("DELETE FROM approval_cache WHERE server_id = :serverId")
    suspend fun deleteByServer(serverId: String)
}

@Dao
interface BrandCacheDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(entity: BrandCacheEntity)

    @Query("SELECT * FROM brand_cache WHERE server_id = :serverId LIMIT 1")
    suspend fun findByServer(serverId: String): BrandCacheEntity?

    @Query("DELETE FROM brand_cache WHERE server_id = :serverId")
    suspend fun deleteByServer(serverId: String)
}

@Dao
interface OutboxMutationDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(entity: OutboxMutationEntity)

    @Query("SELECT * FROM outbox_mutations ORDER BY created_at_epoch_ms ASC")
    suspend fun listAll(): List<OutboxMutationEntity>

    @Query("SELECT * FROM outbox_mutations WHERE server_id = :serverId ORDER BY created_at_epoch_ms ASC")
    suspend fun listByServer(serverId: String): List<OutboxMutationEntity>

    @Query("SELECT * FROM outbox_mutations WHERE server_id = :serverId ORDER BY created_at_epoch_ms ASC")
    fun observeByServer(serverId: String): Flow<List<OutboxMutationEntity>>

    @Query("SELECT * FROM outbox_mutations WHERE idempotency_key = :idempotencyKey LIMIT 1")
    suspend fun findByKey(idempotencyKey: String): OutboxMutationEntity?

    @Query("UPDATE outbox_mutations SET payload_json = :payloadJson WHERE idempotency_key = :idempotencyKey")
    suspend fun updatePayload(idempotencyKey: String, payloadJson: String)

    @Query(
        "UPDATE outbox_mutations SET attempt_count = attempt_count + 1, last_error = :lastError " +
            "WHERE idempotency_key = :idempotencyKey",
    )
    suspend fun recordFailure(idempotencyKey: String, lastError: String?)

    @Query("DELETE FROM outbox_mutations WHERE idempotency_key = :idempotencyKey")
    suspend fun deleteByKey(idempotencyKey: String)

    @Query("DELETE FROM outbox_mutations WHERE server_id = :serverId")
    suspend fun deleteByServer(serverId: String)
}
