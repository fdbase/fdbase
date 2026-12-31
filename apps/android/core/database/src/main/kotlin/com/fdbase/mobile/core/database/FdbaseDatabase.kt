package com.fdbase.mobile.core.database

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.room.withTransaction
import androidx.sqlite.db.SupportSQLiteDatabase

/**
 * Lightweight Room SQLite WAL offline read cache and safe idempotent outbox database.
 *
 * Strictly zero embedded server/PostgreSQL runtime: remote `fdbased` remains the sole source of truth.
 * Never uses destructive migration so `server_profiles` and queued `outbox_mutations` survive upgrades.
 */
@Database(
    entities = [
        ServerProfileEntity::class,
        SpaceCacheEntity::class,
        ConversationCacheEntity::class,
        MessageCacheEntity::class,
        ApprovalCacheEntity::class,
        BrandCacheEntity::class,
        OutboxMutationEntity::class,
    ],
    version = 2,
    exportSchema = true,
)
abstract class FdbaseDatabase : RoomDatabase() {
    abstract fun serverProfileDao(): ServerProfileDao
    abstract fun spaceCacheDao(): SpaceCacheDao
    abstract fun conversationCacheDao(): ConversationCacheDao
    abstract fun messageCacheDao(): MessageCacheDao
    abstract fun approvalCacheDao(): ApprovalCacheDao
    abstract fun brandCacheDao(): BrandCacheDao
    abstract fun outboxMutationDao(): OutboxMutationDao

    /**
     * Atomically wipes all cached read models and queued outbox mutations for [serverId].
     */
    suspend fun wipeServer(serverId: String) {
        withTransaction {
            spaceCacheDao().deleteByServer(serverId)
            conversationCacheDao().deleteByServer(serverId)
            messageCacheDao().deleteByServer(serverId)
            approvalCacheDao().deleteByServer(serverId)
            brandCacheDao().deleteByServer(serverId)
            outboxMutationDao().deleteByServer(serverId)
        }
    }

    companion object {
        const val DEFAULT_DATABASE_NAME = "fdbase_offline_cache.db"

        /**
         * Non-destructive schema v1 -> v2 migration adding numeric `seq` ordering to `message_cache`
         * while preserving all existing `server_profiles`, `outbox_mutations`, and cached read models.
         */
        val MIGRATION_1_2: Migration = object : Migration(1, 2) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL(
                    "ALTER TABLE `message_cache` ADD COLUMN `seq` INTEGER NOT NULL DEFAULT 0",
                )
            }
        }

        fun create(
            context: Context,
            databaseName: String = DEFAULT_DATABASE_NAME,
        ): FdbaseDatabase =
            Room.databaseBuilder(
                context.applicationContext,
                FdbaseDatabase::class.java,
                databaseName,
            )
                .setJournalMode(JournalMode.WRITE_AHEAD_LOGGING)
                .addMigrations(MIGRATION_1_2)
                .build()
    }
}
