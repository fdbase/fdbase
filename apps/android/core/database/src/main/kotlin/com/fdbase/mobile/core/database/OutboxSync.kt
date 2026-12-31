package com.fdbase.mobile.core.database

import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.HumanError
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * Abstraction for scheduling background replay of queued [OutboxMutation] items once network
 * connectivity is available. Backed by Jetpack `WorkManager` in `:app`.
 */
interface OutboxSyncScheduler {
    fun scheduleReplay(serverId: String? = null)

    object NoOp : OutboxSyncScheduler {
        override fun scheduleReplay(serverId: String?) = Unit
    }
}

@Serializable
data class OutboxChatDraftPayload(
    @SerialName("conversation_id")
    val conversationId: String,
    val content: String,
    @SerialName("trigger_run")
    val triggerRun: Boolean = true,
    @SerialName("delivered_user_message_id")
    val deliveredUserMessageId: String? = null,
    @SerialName("delivered_seq")
    val deliveredSeq: Long? = null,
    @SerialName("optimistic_id")
    val optimisticId: String? = null,
)

@Serializable
data class OutboxMarkReadPayload(
    @SerialName("conversation_id")
    val conversationId: String,
    @SerialName("last_read_seq")
    val lastReadSeq: Long,
)

enum class OutboxFailureDisposition {
    RETRY,
    PERMANENT_DROP,
}

/**
 * Classifies [HumanError] outcomes during outbox replay or offline fallback:
 * - HTTP 401 / [ErrorRecoveryAction.SIGN_IN_AGAIN] -> [OutboxFailureDisposition.RETRY]
 *   (non-destructive pause until re-authentication; NEVER permanently deletes offline drafts).
 * - Other 4xx (excluding 401, 408 Request Timeout, and 429 Too Many Requests) ->
 *   [OutboxFailureDisposition.PERMANENT_DROP] so rejected payloads never spin WorkManager forever.
 * - 408, 429, 5xx, and transient network/timeout errors -> [OutboxFailureDisposition.RETRY]
 *   up to [MAX_OUTBOX_ATTEMPTS] attempts, after which they become [OutboxFailureDisposition.PERMANENT_DROP]
 *   so permanent server failures do not drain battery indefinitely.
 */
object OutboxErrorClassifier {
    const val MAX_OUTBOX_ATTEMPTS: Int = 5

    private val HTTP_STATUS_DIAG_REGEX = Regex("""\bstatus[_=](\d{3})\b""", RegexOption.IGNORE_CASE)

    fun extractHttpStatus(error: HumanError): Int? =
        error.diagnostic?.let { diag ->
            HTTP_STATUS_DIAG_REGEX.find(diag)?.groupValues?.getOrNull(1)?.toIntOrNull()
        }

    /**
     * Returns `true` when [error] represents an authentication expiry (HTTP 401 or
     * [ErrorRecoveryAction.SIGN_IN_AGAIN]) that should pause replay non-destructively
     * until the user re-authenticates rather than dropping the draft.
     */
    fun isAuthPauseError(error: HumanError): Boolean =
        extractHttpStatus(error) == 401 || error.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN

    fun hasExceededMaxAttempts(attemptCount: Int): Boolean =
        attemptCount >= MAX_OUTBOX_ATTEMPTS

    fun classifyReplayFailure(
        error: HumanError,
        attemptCount: Int = 0,
    ): OutboxFailureDisposition {
        if (isAuthPauseError(error)) {
            return OutboxFailureDisposition.RETRY
        }
        val status = extractHttpStatus(error)
        if (status != null) {
            return when {
                status == 408 || status == 429 || status >= 500 ->
                    if (hasExceededMaxAttempts(attemptCount)) {
                        OutboxFailureDisposition.PERMANENT_DROP
                    } else {
                        OutboxFailureDisposition.RETRY
                    }
                status in 400..499 -> OutboxFailureDisposition.PERMANENT_DROP
                else -> OutboxFailureDisposition.RETRY
            }
        }
        return when (error.recoveryAction) {
            ErrorRecoveryAction.FIX_INPUT,
            ErrorRecoveryAction.UPGRADE_APP -> OutboxFailureDisposition.PERMANENT_DROP
            else ->
                if (hasExceededMaxAttempts(attemptCount)) {
                    OutboxFailureDisposition.PERMANENT_DROP
                } else {
                    OutboxFailureDisposition.RETRY
                }
        }
    }

    fun isOfflineFallbackCandidate(error: HumanError): Boolean {
        val status = extractHttpStatus(error)
        if (status != null) {
            return status == 408
        }
        val diag = error.diagnostic?.lowercase().orEmpty()
        return error.recoveryAction == ErrorRecoveryAction.CHECK_NETWORK ||
            diag.startsWith("network_unavailable") ||
            diag.startsWith("timeout")
    }
}
