package com.fdbase.mobile.core.database

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

@Entity(
    tableName = "server_profiles",
    indices = [
        Index(value = ["is_active"]),
    ],
)
data class ServerProfileEntity(
    @PrimaryKey
    @ColumnInfo(name = "server_id")
    val serverId: String,
    val name: String,
    @ColumnInfo(name = "base_url")
    val baseUrl: String,
    @ColumnInfo(name = "spki_pin_sha256")
    val spkiPinSha256: String? = null,
    @ColumnInfo(name = "added_at_epoch_ms")
    val addedAtEpochMs: Long = 0L,
    @ColumnInfo(name = "last_connected_at_epoch_ms")
    val lastConnectedAtEpochMs: Long? = null,
    @ColumnInfo(name = "server_version")
    val serverVersion: String? = null,
    @ColumnInfo(name = "is_active")
    val isActive: Boolean = false,
)

@Entity(
    tableName = "space_cache",
    primaryKeys = ["server_id", "id"],
    indices = [
        Index(value = ["server_id"]),
        Index(value = ["server_id", "slug"]),
    ],
)
data class SpaceCacheEntity(
    @ColumnInfo(name = "server_id")
    val serverId: String,
    val id: String,
    val slug: String,
    val name: String,
    val description: String? = null,
    val icon: String? = null,
    val role: String? = null,
    @ColumnInfo(name = "file_count")
    val fileCount: Int = 0,
    @ColumnInfo(name = "updated_at")
    val updatedAt: String? = null,
    @ColumnInfo(name = "cached_at_epoch_ms")
    val cachedAtEpochMs: Long = 0L,
)

@Entity(
    tableName = "conversation_cache",
    primaryKeys = ["server_id", "id"],
    indices = [
        Index(value = ["server_id"]),
        Index(value = ["server_id", "space_slug"]),
    ],
)
data class ConversationCacheEntity(
    @ColumnInfo(name = "server_id")
    val serverId: String,
    val id: String,
    val title: String,
    @ColumnInfo(name = "space_slug")
    val spaceSlug: String? = null,
    @ColumnInfo(name = "last_message_preview")
    val lastMessagePreview: String? = null,
    @ColumnInfo(name = "unread_count")
    val unreadCount: Int = 0,
    @ColumnInfo(name = "updated_at")
    val updatedAt: String? = null,
    @ColumnInfo(name = "is_pinned")
    val isPinned: Boolean = false,
    @ColumnInfo(name = "cached_at_epoch_ms")
    val cachedAtEpochMs: Long = 0L,
)

@Entity(
    tableName = "message_cache",
    primaryKeys = ["server_id", "id"],
    indices = [
        Index(value = ["server_id"]),
        Index(value = ["server_id", "conversation_id"]),
    ],
)
data class MessageCacheEntity(
    @ColumnInfo(name = "server_id")
    val serverId: String,
    val id: String,
    @ColumnInfo(name = "conversation_id")
    val conversationId: String,
    val role: String,
    val content: String,
    val thinking: String? = null,
    @ColumnInfo(name = "tool_steps_json")
    val toolStepsJson: String = "[]",
    @ColumnInfo(name = "created_at")
    val createdAt: String? = null,
    @ColumnInfo(name = "run_id")
    val runId: String? = null,
    @ColumnInfo(name = "cached_at_epoch_ms")
    val cachedAtEpochMs: Long = 0L,
    @ColumnInfo(name = "seq", defaultValue = "0")
    val seq: Long = 0L,
)

@Entity(
    tableName = "approval_cache",
    primaryKeys = ["server_id", "id"],
    indices = [
        Index(value = ["server_id"]),
        Index(value = ["server_id", "status"]),
    ],
)
data class ApprovalCacheEntity(
    @ColumnInfo(name = "server_id")
    val serverId: String,
    val id: String,
    val title: String,
    @ColumnInfo(name = "context_summary")
    val contextSummary: String = "",
    @ColumnInfo(name = "risk_level")
    val riskLevel: String = "L2",
    val status: String = "pending",
    @ColumnInfo(name = "requested_by_name")
    val requestedByName: String? = null,
    @ColumnInfo(name = "space_slug")
    val spaceSlug: String? = null,
    @ColumnInfo(name = "action_uri")
    val actionUri: String? = null,
    @ColumnInfo(name = "scope_json")
    val scopeJson: String = "[]",
    @ColumnInfo(name = "parameters_json")
    val parametersJson: String = "{}",
    @ColumnInfo(name = "created_at")
    val createdAt: String? = null,
    @ColumnInfo(name = "expires_at")
    val expiresAt: String? = null,
    @ColumnInfo(name = "cached_at_epoch_ms")
    val cachedAtEpochMs: Long = 0L,
)

@Entity(
    tableName = "brand_cache",
    indices = [
        Index(value = ["server_id"]),
    ],
)
data class BrandCacheEntity(
    @PrimaryKey
    @ColumnInfo(name = "server_id")
    val serverId: String,
    @ColumnInfo(name = "brand_json")
    val brandJson: String,
    val etag: String? = null,
    @ColumnInfo(name = "cached_at_epoch_ms")
    val cachedAtEpochMs: Long = 0L,
)

@Entity(
    tableName = "outbox_mutations",
    indices = [
        Index(value = ["server_id"]),
        Index(value = ["server_id", "created_at_epoch_ms"]),
    ],
)
data class OutboxMutationEntity(
    @PrimaryKey
    @ColumnInfo(name = "idempotency_key")
    val idempotencyKey: String,
    @ColumnInfo(name = "server_id")
    val serverId: String,
    @ColumnInfo(name = "mutation_type")
    val mutationType: String,
    @ColumnInfo(name = "payload_json")
    val payloadJson: String,
    @ColumnInfo(name = "created_at_epoch_ms")
    val createdAtEpochMs: Long,
    @ColumnInfo(name = "attempt_count")
    val attemptCount: Int = 0,
    @ColumnInfo(name = "last_error")
    val lastError: String? = null,
)
