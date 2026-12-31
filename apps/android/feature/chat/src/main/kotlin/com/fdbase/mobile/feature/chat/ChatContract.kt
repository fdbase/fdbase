package com.fdbase.mobile.feature.chat

import androidx.compose.runtime.Immutable
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ChatMessageRole
import com.fdbase.mobile.core.model.ChatToolStep
import com.fdbase.mobile.core.model.ChatToolStepStatus
import com.fdbase.mobile.core.model.SseFrame
import com.fdbase.mobile.core.model.ToneIrDocument
import com.fdbase.mobile.core.network.FdbSseClient
import com.fdbase.mobile.core.network.ServerEndpoint
import com.fdbase.mobile.core.toneir.ToneIrActionStatus
import kotlinx.collections.immutable.ImmutableList
import kotlinx.collections.immutable.ImmutableMap
import kotlinx.collections.immutable.persistentListOf
import kotlinx.collections.immutable.persistentMapOf
import kotlinx.coroutines.flow.Flow

fun interface ChatEventStreamSource {
    fun streamConversationEvents(
        endpoint: ServerEndpoint,
        conversationId: String,
        initialAfterSeq: Long?,
        runId: String?,
    ): Flow<SseFrame>

    companion object {
        fun from(sseClient: FdbSseClient): ChatEventStreamSource =
            ChatEventStreamSource { endpoint, conversationId, initialAfterSeq, runId ->
                sseClient.streamConversationEvents(
                    endpoint = endpoint,
                    conversationId = conversationId,
                    initialAfterSeq = initialAfterSeq,
                    runId = runId,
                )
            }
    }
}

fun interface AgentRunEventStreamSource {
    fun streamAgentRunEvents(
        endpoint: ServerEndpoint,
        runId: String,
        initialLastEventId: String?,
    ): Flow<SseFrame>

    companion object {
        fun from(sseClient: FdbSseClient): AgentRunEventStreamSource =
            AgentRunEventStreamSource { endpoint, runId, initialLastEventId ->
                sseClient.streamAgentRunEvents(
                    endpoint = endpoint,
                    runId = runId,
                    initialLastEventId = initialLastEventId,
                )
            }
    }
}

@Immutable
data class ChatMessageUiItem(
    val message: ChatMessage,
    val inlineToneIr: ToneIrDocument? = null,
    val isPendingOutbox: Boolean = false,
    val outboxIdempotencyKey: String? = null,
    val optimisticId: String? = null,
) {
    /**
     * Stable Compose `LazyColumn` key that never changes when an optimistic/outbox
     * message is promoted to its persisted server ID.
     */
    val sendKey: String
        get() = resolveSendKey(messageId = message.id, optimisticId = optimisticId)

    val l0ToolSummary: String?
        get() = summarizeToolStepsL0(message.toolSteps)
}

object ChatMessageUiItemLedgerAdapter : LedgerMessageAdapter<ChatMessageUiItem> {
    override fun idOf(item: ChatMessageUiItem): String = item.message.id
    override fun optimisticIdOf(item: ChatMessageUiItem): String? = item.optimisticId
    override fun roleOf(item: ChatMessageUiItem): String = item.message.role.name.lowercase()
    override fun withOptimisticId(item: ChatMessageUiItem, optimisticId: String?): ChatMessageUiItem =
        if (item.optimisticId == optimisticId) item else item.copy(optimisticId = optimisticId)

    override fun promoteServerId(
        localItem: ChatMessageUiItem,
        serverItem: ChatMessageUiItem,
    ): ChatMessageUiItem = localItem.copy(
        message = serverItem.message,
        optimisticId = localItem.optimisticId
            ?: serverItem.optimisticId
            ?: localItem.message.id.takeIf { isOptimisticId(it) },
        isPendingOutbox = false,
        outboxIdempotencyKey = null,
    )
}

@Immutable
data class ClarificationOptionUiModel(
    val value: String,
    val displayLabel: String,
    val isRecommended: Boolean = false,
    val description: String? = null,
)

private val RECOMMENDED_SUFFIX_REGEX = Regex("""\s*(?:\(Recommended\)|（推荐）|\(推荐\))\s*$""", RegexOption.IGNORE_CASE)

/**
 * Strips `(Recommended)` / `（推荐）` suffixes for clean Tone UI badge display while
 * preserving the original [value] for submission to `/clarify/{question_id}`.
 */
fun parseClarificationOption(
    rawLabel: String,
    rawValue: String? = null,
    description: String? = null,
    explicitRecommended: Boolean = false,
): ClarificationOptionUiModel {
    val trimmedLabel = rawLabel.trim()
    val matchedSuffix = RECOMMENDED_SUFFIX_REGEX.containsMatchIn(trimmedLabel)
    val cleanLabel = if (matchedSuffix) {
        RECOMMENDED_SUFFIX_REGEX.replace(trimmedLabel, "").trim().ifEmpty { trimmedLabel }
    } else {
        trimmedLabel
    }
    val submitValue = rawValue?.trim()?.takeIf { it.isNotEmpty() } ?: trimmedLabel
    return ClarificationOptionUiModel(
        value = submitValue,
        displayLabel = cleanLabel,
        isRecommended = explicitRecommended || matchedSuffix,
        description = description?.trim()?.takeIf { it.isNotEmpty() },
    )
}

@Immutable
data class ClarifyRequiredUiModel(
    val questionId: String,
    val runId: String,
    val prompt: String,
    val options: ImmutableList<ClarificationOptionUiModel> = persistentListOf(),
    val multiSelect: Boolean = false,
    val allowFreeText: Boolean = true,
    val isSubmitting: Boolean = false,
)

fun summarizeToolStepsL0(steps: List<ChatToolStep>): String? {
    if (steps.isEmpty()) return null
    val runningCount = steps.count { it.status == ChatToolStepStatus.RUNNING }
    val failedCount = steps.count { it.status == ChatToolStepStatus.FAILED }
    return when {
        runningCount > 0 -> "正在查阅资料（第 ${steps.size} 项）…"
        failedCount > 0 -> "已查阅 ${steps.size} 项资料，部分步骤未能完成"
        else -> "已查阅 ${steps.size} 项资料"
    }
}

/**
 * Returns `true` only when the conversation contains at least two distinct non-user senders
 * (multi-Agent or group room), preventing redundant label noise in single-Agent 1v1 chats.
 */
fun shouldShowAssistantSenderLabels(messages: List<ChatMessageUiItem>): Boolean {
    val distinctSenders = messages
        .asSequence()
        .map { it.message }
        .filter { it.role != ChatMessageRole.USER }
        .mapNotNull { it.senderName?.trim()?.takeIf { name -> name.isNotEmpty() } }
        .map { it.lowercase() }
        .toSet()
    return distinctSenders.size >= 2
}

fun resolveAssistantSenderLabel(
    message: ChatMessage,
    showSenderLabels: Boolean,
): String? {
    if (!showSenderLabels || message.role == ChatMessageRole.USER) {
        return null
    }
    return message.senderName?.trim()?.takeIf { it.isNotEmpty() }
}

@Immutable
data class ChatUiState(
    val conversationId: String = "",
    val title: String = "对话",
    val messages: ImmutableList<ChatMessageUiItem> = persistentListOf(),
    val streamingTurn: StreamingTurnUiState? = null,
    val activeClarification: ClarifyRequiredUiModel? = null,
    val steerQueueDepth: Int = 0,
    val supportsSteerClarify: Boolean = true,
    val composerInput: String = "",
    val isLoading: Boolean = false,
    val isSending: Boolean = false,
    val isStreaming: Boolean = false,
    val activeRunId: String? = null,
    val isOffline: Boolean = false,
    val isChatUnavailable: Boolean = false,
    val sessionRevoked: Boolean = false,
    val actionStatusByMessageId: ImmutableMap<String, ToneIrActionStatus> = persistentMapOf(),
    val activeFiltersByMessageId: ImmutableMap<String, Map<String, String>> = persistentMapOf(),
    val error: HumanError? = null,
) {
    val canSend: Boolean
        get() = composerInput.isNotBlank() &&
            !isSending &&
            !sessionRevoked &&
            !isChatUnavailable &&
            (!isOffline || conversationId.isNotBlank())

    val canSteer: Boolean
        get() = isStreaming &&
            supportsSteerClarify &&
            !activeRunId.isNullOrBlank() &&
            composerInput.isNotBlank() &&
            !isSending &&
            !isOffline &&
            !sessionRevoked &&
            !isChatUnavailable

    val canSendOrSteer: Boolean
        get() = if (isStreaming) canSteer else canSend
}

sealed interface ChatEffect {
    data object SessionRevoked : ChatEffect
    data class OpenDeepLink(val uri: String) : ChatEffect
    data class OpenApprovalDetail(val approvalId: String?) : ChatEffect
}
