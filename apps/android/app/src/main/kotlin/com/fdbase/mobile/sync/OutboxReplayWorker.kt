package com.fdbase.mobile.sync

import android.content.Context
import androidx.hilt.work.HiltWorker
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.FdbLogger
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.database.OfflineCacheStore
import com.fdbase.mobile.core.database.OutboxChatDraftPayload
import com.fdbase.mobile.core.database.OutboxErrorClassifier
import com.fdbase.mobile.core.database.OutboxFailureDisposition
import com.fdbase.mobile.core.database.OutboxMarkReadPayload
import com.fdbase.mobile.core.database.OutboxMutation
import com.fdbase.mobile.core.database.OutboxMutationType
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ChatMessageRole
import com.fdbase.mobile.core.network.FdbNetworkJson
import com.fdbase.mobile.core.network.FdbaseApiClient
import com.fdbase.mobile.core.network.SendMessageRequest
import com.fdbase.mobile.core.network.ServerEndpoint
import com.fdbase.mobile.core.network.TriggerConversationRunRequest
import com.fdbase.mobile.core.security.CredentialVault
import com.fdbase.mobile.di.FdbServerRegistry
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import java.util.UUID

/**
 * Background Hilt WorkManager worker that drains Room `outbox_mutations` idempotently per server
 * through [FdbServerRegistry].
 *
 * Retry policy:
 * - 2xx success -> deletes mutation row from Room.
 * - HTTP 401 / auth expired -> NEVER deletes mutation; pauses for re-authentication so user
 *   drafts are never lost on transient token expiry.
 * - Other 4xx permanent errors (excluding 401 / 408 / 429) or orphaned/corrupt payload -> deletes
 *   mutation row to prevent infinite battery-draining retries.
 * - 5xx, 408, 429, or transient network failure -> increments `attempt_count`, records diagnostic,
 *   and returns [Result.retry] up to [OutboxMutationReplayer.MAX_RETRY_ATTEMPTS], stopping infinite
 *   retries once the cap is reached.
 * - Missing/revoked credentials or concurrent logout (`wipeServer`) -> skips without sending or
 *   writing stale cache rows.
 */
@HiltWorker
class OutboxReplayWorker @AssistedInject constructor(
    @Assisted appContext: Context,
    @Assisted workerParams: WorkerParameters,
    private val offlineCacheStore: OfflineCacheStore,
    private val serverRegistry: FdbServerRegistry,
    private val credentialVault: CredentialVault,
) : CoroutineWorker(appContext, workerParams) {

    override suspend fun doWork(): Result {
        return try {
            val replayer = OutboxMutationReplayer(
                offlineCacheStore = offlineCacheStore,
                apiClient = serverRegistry.apiClient,
                credentialVault = credentialVault,
                hydrateServerPins = { serverId, baseUrl ->
                    serverRegistry.hydrateSpkiPinsForServer(serverId, baseUrl)
                },
            )
            val requestedServerId = inputData
                .getString(WorkManagerOutboxSyncScheduler.KEY_SERVER_ID)
                ?.trim()
                ?.takeIf { it.isNotEmpty() }
            val outcome = replayer.replayPending(prioritizedServerId = requestedServerId)
            if (outcome.shouldRetry) Result.retry() else Result.success()
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            FdbLogger.w(TAG, "Unexpected exception during outbox replay pass", t)
            Result.retry()
        }
    }

    companion object {
        private const val TAG = "OutboxReplayWorker"
    }
}

internal data class OutboxReplayOutcome(
    val succeededCount: Int = 0,
    val droppedPermanentCount: Int = 0,
    val retryableFailureCount: Int = 0,
    val skippedUnauthenticatedCount: Int = 0,
    val pausedForReauthCount: Int = 0,
    val exhaustedRetryCount: Int = 0,
) {
    val shouldRetry: Boolean
        get() = retryableFailureCount > 0
}

internal class OutboxMutationReplayer(
    private val offlineCacheStore: OfflineCacheStore,
    private val apiClient: FdbaseApiClient,
    private val credentialVault: CredentialVault? = null,
    private val hydrateServerPins: suspend (serverId: String, baseUrl: String) -> Unit = { _, _ -> },
    private val json: Json = FdbNetworkJson.instance,
    private val maxRetryAttempts: Int = MAX_RETRY_ATTEMPTS,
) {

    suspend fun replayPending(prioritizedServerId: String? = null): OutboxReplayOutcome {
        val allMutations = offlineCacheStore.listAllPendingOutboxMutations()
        if (allMutations.isEmpty()) {
            return OutboxReplayOutcome()
        }

        val orderedMutations = if (prioritizedServerId != null) {
            val primary = allMutations.filter { it.serverId == prioritizedServerId }
            val rest = allMutations.filterNot { it.serverId == prioritizedServerId }
            primary + rest
        } else {
            allMutations
        }

        val hydratedServers = HashSet<String>()
        val blockedConversations = HashSet<String>()

        var succeeded = 0
        var dropped = 0
        var retryable = 0
        var skipped = 0
        var pausedForReauth = 0
        var exhausted = 0

        for (mutation in orderedMutations) {
            // Re-read server profile & credentials in real time before every mutation
            val profile = offlineCacheStore.readServerProfile(mutation.serverId)
            if (profile == null || profile.baseUrl.isBlank()) {
                FdbLogger.w(TAG, "Dropping orphaned outbox mutation ${mutation.idempotencyKey} for missing server")
                offlineCacheStore.removeOutboxMutation(mutation.idempotencyKey)
                dropped++
                continue
            }

            if (mutation.attemptCount >= maxRetryAttempts) {
                FdbLogger.w(
                    TAG,
                    "Outbox mutation ${mutation.idempotencyKey} reached maxRetryAttempts=$maxRetryAttempts; stopping retries",
                )
                exhausted++
                continue
            }

            if (!hasValidCredentials(profile.id)) {
                FdbLogger.w(TAG, "Skipping outbox mutation ${mutation.idempotencyKey}: server credentials missing/revoked")
                skipped++
                continue
            }

            // Verify mutation was not already wiped by concurrent logout
            if (offlineCacheStore.findOutboxMutation(mutation.idempotencyKey) == null) {
                skipped++
                continue
            }

            if (hydratedServers.add(profile.id)) {
                hydrateServerPins(profile.id, profile.baseUrl)
            }
            val endpoint = ServerEndpoint(serverId = profile.id, baseUrl = profile.baseUrl)

            when (mutation.mutationType) {
                OutboxMutationType.SEND_CHAT_DRAFT -> {
                    val payload = runCatching {
                        json.decodeFromString(OutboxChatDraftPayload.serializer(), mutation.payloadJson)
                    }.getOrNull()
                    if (payload == null || payload.conversationId.isBlank() || payload.content.isBlank()) {
                        offlineCacheStore.removeOutboxMutation(mutation.idempotencyKey)
                        dropped++
                        continue
                    }

                    val convScopeKey = "${profile.id}/${payload.conversationId}"
                    if (convScopeKey in blockedConversations) {
                        // Preserve strict per-conversation FIFO message order when an earlier draft needs retry
                        retryable++
                        continue
                    }

                    when (replayChatDraft(endpoint, mutation, payload)) {
                        StepResult.Succeeded -> succeeded++
                        StepResult.PermanentDrop -> dropped++
                        StepResult.Skipped -> skipped++
                        StepResult.PausedForReauth -> pausedForReauth++
                        StepResult.Exhausted -> exhausted++
                        StepResult.RetryLater -> {
                            blockedConversations.add(convScopeKey)
                            retryable++
                        }
                    }
                }

                OutboxMutationType.MARK_READ -> {
                    val payload = runCatching {
                        json.decodeFromString(OutboxMarkReadPayload.serializer(), mutation.payloadJson)
                    }.getOrNull()
                    if (payload == null || payload.conversationId.isBlank() || payload.lastReadSeq <= 0L) {
                        offlineCacheStore.removeOutboxMutation(mutation.idempotencyKey)
                        dropped++
                        continue
                    }

                    when (replayMarkRead(endpoint, mutation, payload)) {
                        StepResult.Succeeded -> succeeded++
                        StepResult.PermanentDrop -> dropped++
                        StepResult.Skipped -> skipped++
                        StepResult.PausedForReauth -> pausedForReauth++
                        StepResult.Exhausted -> exhausted++
                        StepResult.RetryLater -> retryable++
                    }
                }

                else -> {
                    offlineCacheStore.removeOutboxMutation(mutation.idempotencyKey)
                    dropped++
                }
            }
        }

        return OutboxReplayOutcome(
            succeededCount = succeeded,
            droppedPermanentCount = dropped,
            retryableFailureCount = retryable,
            skippedUnauthenticatedCount = skipped,
            pausedForReauthCount = pausedForReauth,
            exhaustedRetryCount = exhausted,
        )
    }

    private suspend fun hasValidCredentials(serverId: String): Boolean {
        val vault = credentialVault ?: return true
        return vault.readCredentials(serverId)?.hasAuthSecret == true
    }

    private suspend fun isMutationStillLive(serverId: String, idempotencyKey: String): Boolean {
        if (!hasValidCredentials(serverId)) return false
        return offlineCacheStore.findOutboxMutation(idempotencyKey) != null
    }

    private fun isUnauthorizedError(error: HumanError): Boolean =
        OutboxErrorClassifier.extractHttpStatus(error) == 401 ||
            error.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN

    private suspend fun replayChatDraft(
        endpoint: ServerEndpoint,
        mutation: OutboxMutation,
        payload: OutboxChatDraftPayload,
    ): StepResult {
        val alreadyDeliveredMessageId = payload.deliveredUserMessageId?.takeIf { it.isNotBlank() }
        var deliveredUserMessageId = alreadyDeliveredMessageId
        var deliveredSeq = payload.deliveredSeq?.takeIf { it > 0L }
        var shouldTriggerRun = payload.triggerRun
        val deliveredMessages = mutableListOf<ChatMessage>()

        if (deliveredUserMessageId == null) {
            val sendReq = SendMessageRequest(
                content = payload.content,
                contentMd = payload.content,
                message = payload.content,
            )
            val sendResult = apiClient.sendMessage(
                endpoint = endpoint,
                conversationId = payload.conversationId,
                request = sendReq,
                idempotencyKey = mutation.idempotencyKey,
            )

            val sent = when (sendResult) {
                is AppResult.Success -> sendResult.value
                is AppResult.Failure -> {
                    if (!isMutationStillLive(endpoint.serverId, mutation.idempotencyKey)) {
                        return StepResult.Skipped
                    }
                    return handleFailure(mutation, sendResult.error)
                }
            }

            sent.userMessage?.let(deliveredMessages::add)
            deliveredUserMessageId = sent.userMessage?.id?.takeIf { it.isNotBlank() }
                ?: "sent_${mutation.idempotencyKey}"
            deliveredSeq = (sent.userMessage?.seq ?: sent.lastSeq)?.takeIf { it > 0L }
            if (sent.run?.id != null) {
                shouldTriggerRun = false
            }
        }

        if (shouldTriggerRun) {
            // Re-check before phase-2 network call in case logout happened while phase-1 was in flight
            if (!isMutationStillLive(endpoint.serverId, mutation.idempotencyKey)) {
                return StepResult.Skipped
            }

            val triggerResult = apiClient.triggerConversationRun(
                endpoint = endpoint,
                conversationId = payload.conversationId,
                request = TriggerConversationRunRequest(prompt = payload.content),
                idempotencyKey = "${mutation.idempotencyKey}:run",
            )
            when (triggerResult) {
                is AppResult.Success -> {
                    val triggered = triggerResult.value
                    val inlineAssistant = triggered.message?.copy(isStreaming = false)
                        ?: triggered.run
                            ?.takeIf { it.status.equals("completed", ignoreCase = true) && !it.output.isNullOrBlank() }
                            ?.let { run ->
                                ChatMessage(
                                    id = "run_${run.id.ifBlank { UUID.randomUUID().toString() }}",
                                    conversationId = payload.conversationId,
                                    role = ChatMessageRole.ASSISTANT,
                                    content = run.output.orEmpty(),
                                    seq = deliveredSeq?.takeIf { it > 0L }?.plus(1L) ?: 0L,
                                    runId = run.id,
                                    isStreaming = false,
                                )
                            }
                    inlineAssistant?.let(deliveredMessages::add)
                }

                is AppResult.Failure -> {
                    if (!isMutationStillLive(endpoint.serverId, mutation.idempotencyKey)) {
                        return StepResult.Skipped
                    }
                    val keepPayloadForLater = isUnauthorizedError(triggerResult.error) ||
                        OutboxErrorClassifier.classifyReplayFailure(triggerResult.error) == OutboxFailureDisposition.RETRY
                    if (keepPayloadForLater && alreadyDeliveredMessageId == null) {
                        val updatedPayloadJson = json.encodeToString(
                            OutboxChatDraftPayload.serializer(),
                            payload.copy(
                                deliveredUserMessageId = deliveredUserMessageId,
                                deliveredSeq = deliveredSeq,
                            ),
                        )
                        offlineCacheStore.updateOutboxPayload(mutation.idempotencyKey, updatedPayloadJson)
                    }
                    if (deliveredMessages.isNotEmpty() &&
                        isMutationStillLive(endpoint.serverId, mutation.idempotencyKey)
                    ) {
                        offlineCacheStore.upsertMessages(endpoint.serverId, payload.conversationId, deliveredMessages)
                    }
                    return handleFailure(mutation, triggerResult.error)
                }
            }
        }

        // Guard against concurrent logout (`wipeServer`) before persisting HTTP response into message_cache
        if (!isMutationStillLive(endpoint.serverId, mutation.idempotencyKey)) {
            return StepResult.Skipped
        }

        if (deliveredMessages.isNotEmpty()) {
            offlineCacheStore.upsertMessages(endpoint.serverId, payload.conversationId, deliveredMessages)
        }
        offlineCacheStore.removeOutboxMutation(mutation.idempotencyKey)
        return StepResult.Succeeded
    }

    private suspend fun replayMarkRead(
        endpoint: ServerEndpoint,
        mutation: OutboxMutation,
        payload: OutboxMarkReadPayload,
    ): StepResult {
        return when (val res = apiClient.markConversationRead(endpoint, payload.conversationId, payload.lastReadSeq)) {
            is AppResult.Success -> {
                if (!isMutationStillLive(endpoint.serverId, mutation.idempotencyKey)) {
                    return StepResult.Skipped
                }
                offlineCacheStore.removeOutboxMutation(mutation.idempotencyKey)
                StepResult.Succeeded
            }

            is AppResult.Failure -> {
                if (!isMutationStillLive(endpoint.serverId, mutation.idempotencyKey)) {
                    return StepResult.Skipped
                }
                handleFailure(mutation, res.error)
            }
        }
    }

    private suspend fun handleFailure(
        mutation: OutboxMutation,
        error: HumanError,
    ): StepResult {
        // NEVER delete an outbox mutation on HTTP 401 — pause for re-authentication instead.
        if (isUnauthorizedError(error)) {
            FdbLogger.w(
                TAG,
                "Pausing outbox mutation ${mutation.idempotencyKey} for re-authentication (HTTP 401)",
            )
            offlineCacheStore.recordOutboxFailure(
                idempotencyKey = mutation.idempotencyKey,
                lastError = error.diagnostic ?: "auth_required_401",
            )
            return StepResult.PausedForReauth
        }

        return when (OutboxErrorClassifier.classifyReplayFailure(error)) {
            OutboxFailureDisposition.PERMANENT_DROP -> {
                FdbLogger.w(
                    TAG,
                    "Dropping non-retryable outbox mutation ${mutation.idempotencyKey} (${mutation.mutationType})",
                )
                offlineCacheStore.removeOutboxMutation(mutation.idempotencyKey)
                StepResult.PermanentDrop
            }

            OutboxFailureDisposition.RETRY -> {
                offlineCacheStore.recordOutboxFailure(
                    idempotencyKey = mutation.idempotencyKey,
                    lastError = error.diagnostic ?: "retryable_error",
                )
                val nextAttempts = mutation.attemptCount + 1
                if (nextAttempts >= maxRetryAttempts) {
                    FdbLogger.w(
                        TAG,
                        "Outbox mutation ${mutation.idempotencyKey} exhausted maxRetryAttempts=$maxRetryAttempts; stopping retries",
                    )
                    StepResult.Exhausted
                } else {
                    StepResult.RetryLater
                }
            }
        }
    }

    private enum class StepResult {
        Succeeded,
        PermanentDrop,
        RetryLater,
        Skipped,
        PausedForReauth,
        Exhausted,
    }

    companion object {
        private const val TAG = "OutboxMutationReplayer"
        const val MAX_RETRY_ATTEMPTS = 8
    }
}
