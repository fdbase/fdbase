package com.fdbase.mobile.core.database

import com.fdbase.mobile.core.model.ApprovalItem
import com.fdbase.mobile.core.model.ApprovalRiskLevel
import com.fdbase.mobile.core.model.ApprovalStatus
import com.fdbase.mobile.core.model.BrandConfig
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ChatMessageRole
import com.fdbase.mobile.core.model.ChatToolStep
import com.fdbase.mobile.core.model.ConversationSummary
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.SpaceSummary
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json

internal object CacheEntityMappers {
    val json: Json = Json {
        ignoreUnknownKeys = true
        explicitNulls = false
        coerceInputValues = true
    }

    private val stringListSerializer = ListSerializer(String.serializer())
    private val stringMapSerializer = MapSerializer(String.serializer(), String.serializer())
    private val toolStepListSerializer = ListSerializer(ChatToolStep.serializer())

    fun ServerProfile.toEntity(): ServerProfileEntity =
        ServerProfileEntity(
            serverId = id,
            name = name,
            baseUrl = baseUrl,
            spkiPinSha256 = spkiPinSha256,
            addedAtEpochMs = addedAtEpochMs,
            lastConnectedAtEpochMs = lastConnectedAtEpochMs,
            serverVersion = serverVersion,
            isActive = isActive,
        )

    fun ServerProfileEntity.toDomain(): ServerProfile =
        ServerProfile(
            id = serverId,
            name = name,
            baseUrl = baseUrl,
            spkiPinSha256 = spkiPinSha256,
            addedAtEpochMs = addedAtEpochMs,
            lastConnectedAtEpochMs = lastConnectedAtEpochMs,
            serverVersion = serverVersion,
            isActive = isActive,
        )

    fun SpaceSummary.toEntity(serverId: String, cachedAtEpochMs: Long): SpaceCacheEntity =
        SpaceCacheEntity(
            serverId = serverId,
            id = id,
            slug = slug,
            name = name,
            description = description,
            icon = icon,
            role = role,
            fileCount = fileCount,
            updatedAt = updatedAt,
            cachedAtEpochMs = cachedAtEpochMs,
        )

    fun SpaceCacheEntity.toDomain(): SpaceSummary =
        SpaceSummary(
            id = id,
            slug = slug,
            name = name,
            description = description,
            icon = icon,
            role = role,
            fileCount = fileCount,
            updatedAt = updatedAt,
        )

    fun ConversationSummary.toEntity(serverId: String, cachedAtEpochMs: Long): ConversationCacheEntity =
        ConversationCacheEntity(
            serverId = serverId,
            id = id,
            title = title,
            spaceSlug = spaceSlug,
            lastMessagePreview = lastMessagePreview,
            unreadCount = unreadCount,
            updatedAt = updatedAt,
            isPinned = isPinned,
            cachedAtEpochMs = cachedAtEpochMs,
        )

    fun ConversationCacheEntity.toDomain(): ConversationSummary =
        ConversationSummary(
            id = id,
            title = title,
            spaceSlug = spaceSlug,
            lastMessagePreview = lastMessagePreview,
            unreadCount = unreadCount,
            updatedAt = updatedAt,
            isPinned = isPinned,
        )

    fun ChatMessage.toEntity(serverId: String, cachedAtEpochMs: Long): MessageCacheEntity =
        MessageCacheEntity(
            serverId = serverId,
            id = id,
            conversationId = conversationId,
            role = role.name,
            content = content,
            thinking = thinking,
            toolStepsJson = json.encodeToString(toolStepListSerializer, toolSteps),
            createdAt = createdAt,
            runId = runId,
            cachedAtEpochMs = cachedAtEpochMs,
            seq = seq ?: 0L,
        )

    fun MessageCacheEntity.toDomain(): ChatMessage =
        ChatMessage(
            id = id,
            conversationId = conversationId,
            role = ChatMessageRole.entries.firstOrNull { it.name.equals(role, ignoreCase = true) }
                ?: ChatMessageRole.USER,
            content = content,
            thinking = thinking,
            toolSteps = runCatching {
                json.decodeFromString(toolStepListSerializer, toolStepsJson)
            }.getOrDefault(emptyList()),
            createdAt = createdAt,
            runId = runId,
            isStreaming = false,
            seq = seq.takeIf { it > 0L },
        )

    fun ApprovalItem.toEntity(serverId: String, cachedAtEpochMs: Long): ApprovalCacheEntity =
        ApprovalCacheEntity(
            serverId = serverId,
            id = id,
            title = title,
            contextSummary = contextSummary,
            riskLevel = riskLevel.name,
            status = status.name,
            requestedByName = requestedByName,
            spaceSlug = spaceSlug,
            actionUri = actionUri,
            scopeJson = json.encodeToString(stringListSerializer, scope),
            parametersJson = json.encodeToString(stringMapSerializer, parameters),
            createdAt = createdAt,
            expiresAt = expiresAt,
            cachedAtEpochMs = cachedAtEpochMs,
        )

    fun ApprovalCacheEntity.toDomain(): ApprovalItem =
        ApprovalItem(
            id = id,
            title = title,
            contextSummary = contextSummary,
            riskLevel = ApprovalRiskLevel.entries.firstOrNull { it.name.equals(riskLevel, ignoreCase = true) }
                ?: ApprovalRiskLevel.L2,
            status = ApprovalStatus.entries.firstOrNull { it.name.equals(status, ignoreCase = true) }
                ?: ApprovalStatus.PENDING,
            requestedByName = requestedByName,
            spaceSlug = spaceSlug,
            actionUri = actionUri,
            scope = runCatching {
                json.decodeFromString(stringListSerializer, scopeJson)
            }.getOrDefault(emptyList()),
            parameters = runCatching {
                json.decodeFromString(stringMapSerializer, parametersJson)
            }.getOrDefault(emptyMap()),
            createdAt = createdAt,
            expiresAt = expiresAt,
        )

    fun BrandConfig.toEntity(
        serverId: String,
        etag: String?,
        cachedAtEpochMs: Long,
    ): BrandCacheEntity =
        BrandCacheEntity(
            serverId = serverId,
            brandJson = json.encodeToString(BrandConfig.serializer(), this),
            etag = etag,
            cachedAtEpochMs = cachedAtEpochMs,
        )

    fun BrandCacheEntity.toDomain(): BrandConfig =
        runCatching {
            json.decodeFromString(BrandConfig.serializer(), brandJson)
        }.getOrDefault(BrandConfig())
}
