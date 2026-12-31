package com.fdbase.mobile.feature.chat

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorCause
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.FdbLogger
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.common.HumanErrorPresenter
import com.fdbase.mobile.core.database.OfflineCacheStore
import com.fdbase.mobile.core.database.OutboxChatDraftPayload
import com.fdbase.mobile.core.database.OutboxErrorClassifier
import com.fdbase.mobile.core.database.OutboxFailureDisposition
import com.fdbase.mobile.core.database.OutboxMarkReadPayload
import com.fdbase.mobile.core.database.OutboxMutation
import com.fdbase.mobile.core.database.OutboxMutationType
import com.fdbase.mobile.core.database.OutboxSyncScheduler
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ChatMessageRole
import com.fdbase.mobile.core.model.ChatToolStep
import com.fdbase.mobile.core.model.ChatToolStepStatus
import com.fdbase.mobile.core.model.SseFrame
import com.fdbase.mobile.core.model.ToneIrDocument
import com.fdbase.mobile.core.network.ActiveServerSessionProvider
import com.fdbase.mobile.core.network.CreateConversationRequest
import com.fdbase.mobile.core.network.FdbNetworkJson
import com.fdbase.mobile.core.network.FdbSseClient
import com.fdbase.mobile.core.network.FdbSseClientProvider
import com.fdbase.mobile.core.network.FdbaseApiClient
import com.fdbase.mobile.core.network.SendMessageRequest
import com.fdbase.mobile.core.network.ServerEndpoint
import com.fdbase.mobile.core.network.SteerAgentRunRequest
import com.fdbase.mobile.core.network.SubmitClarificationRequest
import com.fdbase.mobile.core.network.ToneIrActionExecutor
import com.fdbase.mobile.core.network.ToneIrActionOutcome
import com.fdbase.mobile.core.network.TriggerConversationRunRequest
import com.fdbase.mobile.core.toneir.DefaultToneIrValidator
import com.fdbase.mobile.core.toneir.ToneIrActionStatus
import com.fdbase.mobile.core.toneir.ToneIrParseResult
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.collections.immutable.toImmutableList
import kotlinx.collections.immutable.toImmutableMap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import java.util.UUID
import javax.inject.Inject

@HiltViewModel
class ChatViewModel internal constructor(
    private val savedStateHandle: SavedStateHandle,
    private val endpoint: ServerEndpoint,
    initialConversationId: String,
    private val apiClient: FdbaseApiClient,
    private val eventStreamSource: ChatEventStreamSource,
    private val offlineCacheStore: OfflineCacheStore,
    private val outboxSyncScheduler: OutboxSyncScheduler,
    private val initialTitle: String,
    private val json: Json,
    private val actionExecutor: ToneIrActionExecutor,
    private val clockEpochMs: () -> Long = { System.currentTimeMillis() },
    private val runEventStreamSource: AgentRunEventStreamSource? = null,
    streamFlushIntervalMs: Long = StreamingTurnBuffer.DEFAULT_FLUSH_INTERVAL_MS,
) : ViewModel() {

    @Inject
    constructor(
        savedStateHandle: SavedStateHandle,
        activeServerProvider: ActiveServerSessionProvider,
        apiClient: FdbaseApiClient,
        sseClientProvider: FdbSseClientProvider,
        offlineCacheStore: OfflineCacheStore,
        outboxSyncScheduler: OutboxSyncScheduler,
    ) : this(
        savedStateHandle = savedStateHandle,
        endpoint = resolveEndpoint(savedStateHandle, activeServerProvider),
        initialConversationId = savedStateHandle.get<String>(KEY_CONVERSATION_ID).orEmpty(),
        apiClient = apiClient,
        eventStreamSource = ChatEventStreamSource.from(
            sseClientProvider.sseClientFor(resolveEndpoint(savedStateHandle, activeServerProvider).baseUrl),
        ),
        offlineCacheStore = offlineCacheStore,
        outboxSyncScheduler = outboxSyncScheduler,
        initialTitle = "对话",
        json = FdbNetworkJson.instance,
        actionExecutor = ToneIrActionExecutor(apiClient, FdbNetworkJson.instance),
        runEventStreamSource = AgentRunEventStreamSource.from(
            sseClientProvider.sseClientFor(resolveEndpoint(savedStateHandle, activeServerProvider).baseUrl),
        ),
    )

    constructor(
        endpoint: ServerEndpoint,
        conversationId: String,
        apiClient: FdbaseApiClient,
        eventStreamSource: ChatEventStreamSource,
        offlineCacheStore: OfflineCacheStore,
        initialTitle: String = "对话",
        json: Json = FdbNetworkJson.instance,
        actionExecutor: ToneIrActionExecutor = ToneIrActionExecutor(apiClient, json),
        savedStateHandle: SavedStateHandle = SavedStateHandle(),
        outboxSyncScheduler: OutboxSyncScheduler = OutboxSyncScheduler.NoOp,
        clockEpochMs: () -> Long = { System.currentTimeMillis() },
        runEventStreamSource: AgentRunEventStreamSource? = null,
        streamFlushIntervalMs: Long = StreamingTurnBuffer.DEFAULT_FLUSH_INTERVAL_MS,
    ) : this(
        savedStateHandle = savedStateHandle,
        endpoint = endpoint,
        initialConversationId = conversationId,
        apiClient = apiClient,
        eventStreamSource = eventStreamSource,
        offlineCacheStore = offlineCacheStore,
        outboxSyncScheduler = outboxSyncScheduler,
        initialTitle = initialTitle,
        json = json,
        actionExecutor = actionExecutor,
        clockEpochMs = clockEpochMs,
        runEventStreamSource = runEventStreamSource,
        streamFlushIntervalMs = streamFlushIntervalMs,
    )

    private var conversationId: String = initialConversationId

    private val ledger = ThreadStateLedger()
    private val streamingBuffer = StreamingTurnBuffer(
        scope = viewModelScope,
        flushIntervalMs = streamFlushIntervalMs,
    )

    private val _uiState = MutableStateFlow(
        ChatUiState(
            conversationId = initialConversationId,
            title = initialTitle,
            composerInput = readDraftFor(initialConversationId),
        ),
    )
    val uiState: StateFlow<ChatUiState> = _uiState.asStateFlow()

    private val _effects = Channel<ChatEffect>(Channel.BUFFERED)
    val effects: Flow<ChatEffect> = _effects.receiveAsFlow()

    private var sseJob: Job? = null
    private var cacheObserveJob: Job? = null
    private var observedConversationId: String? = null

    // Dual cursors: SSE stream cursor vs persisted message cursor
    private var lastSseSeq: Long? = null
    private var lastSseEventId: String? = null
    private var lastMessageSeq: Long? = null
    private var lastMarkedReadSeq: Long = 0L

    private var pendingStreamingToneIr: ToneIrDocument? = null
    private var lastMonotonicMs: Long = 0L

    init {
        viewModelScope.launch {
            streamingBuffer.state.collect { turn ->
                _uiState.update { state ->
                    if (state.streamingTurn === turn) state else state.copy(streamingTurn = turn)
                }
            }
        }
        if (initialConversationId.isNotBlank()) {
            startObservingConversationCache(initialConversationId)
        }
    }

    private fun nextMonotonicMs(): Long {
        val raw = clockEpochMs()
        val next = if (raw > lastMonotonicMs) raw else lastMonotonicMs + 1L
        lastMonotonicMs = next
        return next
    }

    fun setForeground(isForeground: Boolean) {
        streamingBuffer.setForeground(isForeground)
    }

    fun bindConversation(targetConversationId: String) {
        val clean = targetConversationId.trim()
        if (clean.isEmpty()) {
            loadMessages()
            return
        }
        val changed = clean != conversationId
        if (changed) {
            applyThreadGeneratingEvent(
                wasGenerating = _uiState.value.isStreaming,
                event = ThreadGeneratingEvent(generating = false, reason = "reset"),
                onReset = {
                    disconnectStream()
                    streamingBuffer.clear()
                    pendingStreamingToneIr = null
                },
            )
            conversationId = clean
            savedStateHandle[KEY_CONVERSATION_ID] = clean
            ledger.setEntryFence(clean, nextMonotonicMs())
            lastSseSeq = null
            lastSseEventId = null
            lastMessageSeq = null
            lastMarkedReadSeq = 0L
            val restoredDraft = readDraftFor(clean)
            _uiState.update { state ->
                ChatUiState(
                    conversationId = clean,
                    title = initialTitle,
                    composerInput = restoredDraft,
                    supportsSteerClarify = state.supportsSteerClarify,
                )
            }
        } else if (ledger.getEntryFence(clean) == null) {
            ledger.setEntryFence(clean, nextMonotonicMs())
        }
        startObservingConversationCache(clean)
        loadMessages()
    }

    fun loadMessages() {
        viewModelScope.launch {
            if (conversationId.isBlank()) {
                val resolved = resolveOrCreateConversation()
                if (resolved == null) return@launch
                conversationId = resolved.id
                savedStateHandle[KEY_CONVERSATION_ID] = resolved.id
                ledger.setEntryFence(resolved.id, nextMonotonicMs())
                val existingTyped = _uiState.value.composerInput
                val resolvedDraft = if (existingTyped.isNotEmpty()) {
                    persistDraftFor(resolved.id, existingTyped)
                    persistDraftFor("", "")
                    existingTyped
                } else {
                    readDraftFor(resolved.id)
                }
                _uiState.update {
                    it.copy(
                        conversationId = resolved.id,
                        title = resolved.title.ifBlank { it.title },
                        composerInput = resolvedDraft,
                    )
                }
            }
            val targetConvId = conversationId
            startObservingConversationCache(targetConvId)
            val cachedTitle = if (_uiState.value.title == "对话") {
                offlineCacheStore.readConversations(endpoint.serverId)
                    .firstOrNull { it.id == targetConvId }
                    ?.title
                    ?.takeIf { it.isNotBlank() }
            } else {
                null
            }
            _uiState.update {
                it.copy(
                    conversationId = targetConvId,
                    title = cachedTitle ?: it.title,
                    isLoading = true,
                    error = null,
                )
            }

            // Record request start timestamp BEFORE network call for L-04/L-05 fence & reconcile
            val fetchRequestedAt = nextMonotonicMs()
            when (val result = apiClient.listMessages(endpoint, targetConvId)) {
                is AppResult.Success -> {
                    if (targetConvId != conversationId) return@launch
                    val messages = result.value
                    val maxMsgSeq = messages.mapNotNull { it.seq }.maxOrNull()
                    if (maxMsgSeq != null) {
                        lastMessageSeq = maxOf(lastMessageSeq ?: Long.MIN_VALUE, maxMsgSeq)
                        lastSseSeq = maxOf(lastSseSeq ?: Long.MIN_VALUE, maxMsgSeq)
                    }
                    offlineCacheStore.cacheMessages(endpoint.serverId, targetConvId, messages)
                    val pendingDrafts = readPendingDraftItemsForConversation(targetConvId)
                    val combinedItems = mergeMessagesWithPendingDrafts(messages, pendingDrafts)

                    val entryFence = ledger.getEntryFence(targetConvId)
                    val isGenuine = isGenuineEntryFetch(
                        requestedAt = fetchRequestedAt,
                        entryFence = entryFence,
                        fromCache = false,
                    )
                    val decision = decideSnapshotApplication(
                        SnapshotDecisionInput(
                            isGenuineFetch = isGenuine,
                            hasLiveState = _uiState.value.messages.isNotEmpty() || _uiState.value.isStreaming,
                            isNewChatHandshake = false,
                        ),
                    )
                    val nowMs = nextMonotonicMs()
                    _uiState.update { state ->
                        if (state.conversationId != targetConvId) return@update state
                        val nextMessages = when (decision) {
                            SnapshotDecisionAction.RECONCILE -> {
                                val preservedIr = state.messages
                                    .mapNotNull { item -> item.inlineToneIr?.let { item.message.id to it } }
                                    .toMap()
                                val snapshotWithIr = combinedItems.map { item ->
                                    val ir = preservedIr[item.message.id]
                                    if (ir != null && item.inlineToneIr == null) item.copy(inlineToneIr = ir) else item
                                }
                                ledger.reconcileSnapshot(
                                    prev = state.messages,
                                    snapshot = snapshotWithIr,
                                    requestedAt = fetchRequestedAt,
                                    nowMs = nowMs,
                                    adapter = ChatMessageUiItemLedgerAdapter,
                                    threadId = targetConvId,
                                )
                            }

                            SnapshotDecisionAction.CACHE_METADATA,
                            SnapshotDecisionAction.BLOCK -> state.messages
                        }
                        state.copy(
                            messages = nextMessages.toImmutableList(),
                            isLoading = false,
                            isOffline = false,
                            isChatUnavailable = false,
                            error = null,
                        )
                    }
                    if (pendingDrafts.isNotEmpty()) {
                        outboxSyncScheduler.scheduleReplay(endpoint.serverId)
                    }
                    markLatestReadIfNeeded(lastMessageSeq)
                }

                is AppResult.Failure -> {
                    val err = result.error
                    if (err.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                        _uiState.update { it.copy(isLoading = false, sessionRevoked = true, error = err) }
                        _effects.send(ChatEffect.SessionRevoked)
                        return@launch
                    }
                    if (isPluginUnavailableError(err)) {
                        _uiState.update {
                            it.copy(
                                isLoading = false,
                                isOffline = false,
                                isChatUnavailable = true,
                                error = null,
                            )
                        }
                        return@launch
                    }
                    val cached = offlineCacheStore.readMessages(endpoint.serverId, targetConvId)
                    val pendingDrafts = readPendingDraftItemsForConversation(targetConvId)
                    val combinedItems = mergeMessagesWithPendingDrafts(cached, pendingDrafts)
                    val nowMs = nextMonotonicMs()
                    _uiState.update { state ->
                        val reconciled = if (state.messages.isEmpty()) {
                            combinedItems
                        } else {
                            ledger.reconcileSnapshot(
                                prev = state.messages,
                                snapshot = combinedItems,
                                requestedAt = fetchRequestedAt,
                                nowMs = nowMs,
                                adapter = ChatMessageUiItemLedgerAdapter,
                                threadId = targetConvId,
                            )
                        }
                        state.copy(
                            messages = reconciled.toImmutableList(),
                            isLoading = false,
                            isOffline = true,
                            error = if (reconciled.isNotEmpty()) null else err,
                        )
                    }
                }
            }
        }
    }

    fun onComposerInputChanged(value: String) {
        persistDraftFor(conversationId, value)
        _uiState.update { it.copy(composerInput = value, error = null) }
    }

    fun sendMessage() {
        val currentState = _uiState.value
        val trimmed = currentState.composerInput.trim()
        if (trimmed.isEmpty() || currentState.isSending || currentState.sessionRevoked || currentState.isChatUnavailable) {
            return
        }
        if (currentState.isOffline && conversationId.isBlank()) {
            return
        }

        // Route to /steer while a run is actively streaming and server supports steer/clarify
        val activeRunId = currentState.activeRunId
        if (currentState.isStreaming &&
            !activeRunId.isNullOrBlank() &&
            currentState.supportsSteerClarify &&
            !currentState.isOffline
        ) {
            steerActiveRun(runId = activeRunId, content = trimmed)
            return
        }

        viewModelScope.launch {
            sendMessageInternal(trimmed)
        }
    }

    private fun steerActiveRun(runId: String, content: String) {
        val clientSendKey = UUID.randomUUID().toString()
        viewModelScope.launch {
            persistDraftFor(conversationId, "")
            _uiState.update { state ->
                state.copy(
                    composerInput = "",
                    steerQueueDepth = state.steerQueueDepth + 1,
                    error = null,
                )
            }
            val result = apiClient.steerAgentRun(
                endpoint = endpoint,
                runId = runId,
                request = SteerAgentRunRequest(
                    content = content,
                    clientSendKey = clientSendKey,
                ),
                idempotencyKey = clientSendKey,
            )
            when (result) {
                is AppResult.Success -> {
                    val steerResult = result.value
                    if (steerResult.accepted) {
                        val serverDepth = steerResult.queueDepth
                        _uiState.update { state ->
                            state.copy(
                                steerQueueDepth = serverDepth ?: state.steerQueueDepth.coerceAtLeast(1),
                            )
                        }
                    } else {
                        val phase = steerResult.phase?.trim()?.lowercase()
                        val isActivePhase = phase == "running" || phase == "queued" || phase == "pending"
                        if (!isActivePhase) {
                            // Server reports the run is no longer active: finalize local turn and
                            // fall back transparently to normal message send.
                            sseJob?.cancel()
                            sseJob = null
                            archiveStreamingTurn()
                            _uiState.update { state ->
                                state.copy(
                                    steerQueueDepth = 0,
                                    isStreaming = false,
                                    activeRunId = null,
                                )
                            }
                            sendMessageInternal(content)
                        } else {
                            val restored = if (_uiState.value.composerInput.isBlank()) content else _uiState.value.composerInput
                            persistDraftFor(conversationId, restored)
                            _uiState.update { state ->
                                state.copy(
                                    steerQueueDepth = steerResult.queueDepth
                                        ?: (state.steerQueueDepth - 1).coerceAtLeast(0),
                                    composerInput = restored,
                                    error = HumanError(
                                        title = "未能插入当前回复",
                                        message = "当前补充指令暂未被接收，已为你保留输入内容，可稍后重试。",
                                        recoveryAction = ErrorRecoveryAction.DISMISS,
                                    ),
                                )
                            }
                        }
                    }
                }

                is AppResult.Failure -> {
                    val err = result.error
                    val status = OutboxErrorClassifier.extractHttpStatus(err)
                    when {
                        err.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN -> {
                            _uiState.update { state ->
                                state.copy(
                                    steerQueueDepth = (state.steerQueueDepth - 1).coerceAtLeast(0),
                                    sessionRevoked = true,
                                    error = err,
                                )
                            }
                            _effects.send(ChatEffect.SessionRevoked)
                        }

                        status == 409 -> {
                            // Run already finished on server: finalize local streaming turn and
                            // transparently fall back to normal message send.
                            sseJob?.cancel()
                            sseJob = null
                            archiveStreamingTurn()
                            _uiState.update { state ->
                                state.copy(
                                    steerQueueDepth = 0,
                                    isStreaming = false,
                                    activeRunId = null,
                                )
                            }
                            sendMessageInternal(content)
                        }

                        status == 404 || status == 405 -> {
                            // Legacy server without /steer: degrade steer capability without silently wiping an active clarification card
                            val restored = if (_uiState.value.composerInput.isBlank()) content else _uiState.value.composerInput
                            persistDraftFor(conversationId, restored)
                            _uiState.update { state ->
                                state.copy(
                                    steerQueueDepth = (state.steerQueueDepth - 1).coerceAtLeast(0),
                                    supportsSteerClarify = false,
                                    composerInput = restored,
                                    error = if (state.activeClarification != null) err else null,
                                )
                            }
                        }

                        else -> {
                            val restored = if (_uiState.value.composerInput.isBlank()) content else _uiState.value.composerInput
                            persistDraftFor(conversationId, restored)
                            _uiState.update { state ->
                                state.copy(
                                    steerQueueDepth = (state.steerQueueDepth - 1).coerceAtLeast(0),
                                    composerInput = restored,
                                    error = err,
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    fun submitClarification(selectedValues: List<String>, freeText: String) {
        val currentClarify = _uiState.value.activeClarification ?: return
        val cleanFreeText = freeText.trim()
        val combinedAnswer = buildList {
            addAll(selectedValues.map { it.trim() }.filter { it.isNotEmpty() })
            if (cleanFreeText.isNotEmpty()) add(cleanFreeText)
        }.joinToString("\n").takeIf { it.isNotBlank() }

        if (combinedAnswer == null) return

        viewModelScope.launch {
            _uiState.update { state ->
                state.copy(
                    activeClarification = state.activeClarification?.copy(isSubmitting = true),
                    error = null,
                )
            }
            val result = apiClient.submitAgentClarification(
                endpoint = endpoint,
                runId = currentClarify.runId,
                questionId = currentClarify.questionId,
                request = SubmitClarificationRequest(
                    answer = combinedAnswer,
                    selectedOptions = selectedValues,
                    text = cleanFreeText.takeIf { it.isNotEmpty() },
                ),
                idempotencyKey = "clarify_${currentClarify.runId}_${currentClarify.questionId}",
            )
            when (result) {
                is AppResult.Success -> {
                    _uiState.update { state ->
                        if (state.activeClarification?.questionId == currentClarify.questionId) {
                            state.copy(activeClarification = null)
                        } else {
                            state
                        }
                    }
                }

                is AppResult.Failure -> {
                    val err = result.error
                    val status = OutboxErrorClassifier.extractHttpStatus(err)
                    when {
                        err.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN -> {
                            _uiState.update { state ->
                                state.copy(
                                    activeClarification = null,
                                    sessionRevoked = true,
                                    error = err,
                                )
                            }
                            _effects.send(ChatEffect.SessionRevoked)
                        }

                        status == 404 || status == 405 -> {
                            _uiState.update { state ->
                                state.copy(
                                    activeClarification = state.activeClarification?.copy(isSubmitting = false),
                                    error = err,
                                )
                            }
                        }

                        else -> {
                            _uiState.update { state ->
                                state.copy(
                                    activeClarification = state.activeClarification?.copy(isSubmitting = false),
                                    error = err,
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    fun dismissClarification(uncommittedDraft: String) {
        val merged = mergeDraftIntoComposer(_uiState.value.composerInput, uncommittedDraft)
        persistDraftFor(conversationId, merged)
        _uiState.update { state ->
            state.copy(
                activeClarification = null,
                composerInput = merged,
            )
        }
    }

    fun preserveClarificationDraft(uncommittedDraft: String) {
        val trimmed = uncommittedDraft.trim()
        if (trimmed.isEmpty()) return
        val merged = mergeDraftIntoComposer(_uiState.value.composerInput, trimmed)
        persistDraftFor(conversationId, merged)
        _uiState.update { state ->
            state.copy(
                composerInput = merged,
            )
        }
    }

    private fun mergeDraftIntoComposer(existing: String, draft: String): String {
        val cleanDraft = draft.trim()
        if (cleanDraft.isEmpty()) return existing
        if (existing.isBlank()) return cleanDraft
        if (existing.contains(cleanDraft)) return existing
        return "$existing\n$cleanDraft"
    }

    private suspend fun sendMessageInternal(trimmed: String) {
        val idempotencyKey = "chat_draft_${UUID.randomUUID()}"
        val optimisticId = "outbox_$idempotencyKey"
        val optimisticMessage = ChatMessage(
            id = optimisticId,
            conversationId = conversationId,
            role = ChatMessageRole.USER,
            content = trimmed,
        )
        val optimisticItem = ChatMessageUiItem(
            message = optimisticMessage,
            optimisticId = optimisticId,
        )
        val writeAt = nextMonotonicMs()

        _uiState.update { state ->
            val merged = ledger.mergeMessageIntoThread(
                prev = state.messages,
                incoming = optimisticItem,
                nowMs = writeAt,
                adapter = ChatMessageUiItemLedgerAdapter,
            )
            state.copy(
                composerInput = "",
                isSending = true,
                error = null,
                messages = merged.toImmutableList(),
            )
        }

        val request = SendMessageRequest(content = trimmed, contentMd = trimmed, message = trimmed)
        when (val result = apiClient.sendMessage(endpoint, conversationId, request, idempotencyKey = idempotencyKey)) {
            is AppResult.Success -> {
                persistDraftFor(conversationId, "")
                val response = result.value
                val serverUserMsg = response.userMessage
                val inlineRunId = response.run?.id
                val updatedTitle = response.conversation?.title?.takeIf { it.isNotBlank() }
                val seqAfterSend = response.lastSeq ?: serverUserMsg?.seq
                if (seqAfterSend != null) {
                    lastMessageSeq = maxOf(lastMessageSeq ?: Long.MIN_VALUE, seqAfterSend)
                    lastSseSeq = maxOf(lastSseSeq ?: Long.MIN_VALUE, seqAfterSend)
                }
                val confirmAt = nextMonotonicMs()

                _uiState.update { state ->
                    val nextMessages = if (serverUserMsg != null) {
                        val serverItem = ChatMessageUiItem(
                            message = serverUserMsg,
                            isPendingOutbox = false,
                            outboxIdempotencyKey = null,
                            optimisticId = optimisticId,
                        )
                        ledger.mergeMessageIntoThread(
                            prev = state.messages,
                            incoming = serverItem,
                            nowMs = confirmAt,
                            adapter = ChatMessageUiItemLedgerAdapter,
                        )
                    } else {
                        state.messages
                    }
                    state.copy(
                        title = updatedTitle ?: state.title,
                        messages = nextMessages.toImmutableList(),
                        isSending = false,
                        isOffline = false,
                        isStreaming = inlineRunId != null,
                        activeRunId = inlineRunId,
                    )
                }

                if (serverUserMsg != null && conversationId.isNotBlank() && endpoint.serverId.isNotBlank()) {
                    offlineCacheStore.upsertMessages(endpoint.serverId, conversationId, listOf(serverUserMsg))
                }

                if (inlineRunId != null) {
                    startSseStream(runId = inlineRunId)
                } else {
                    triggerRunAfterMessage(prompt = trimmed, idempotencyKey = "$idempotencyKey:run")
                }
            }

            is AppResult.Failure -> {
                val err = result.error
                if (err.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                    _uiState.update { it.copy(isSending = false, sessionRevoked = true, error = err) }
                    _effects.send(ChatEffect.SessionRevoked)
                } else if (isPluginUnavailableError(err)) {
                    ledger.markTombstone(optimisticId, nextMonotonicMs())
                    persistDraftFor(conversationId, trimmed)
                    _uiState.update { state ->
                        state.copy(
                            isSending = false,
                            isChatUnavailable = true,
                            composerInput = trimmed,
                            messages = state.messages.filterNot { it.message.id == optimisticId }.toImmutableList(),
                            error = null,
                        )
                    }
                } else if (conversationId.isNotBlank() && OutboxErrorClassifier.isOfflineFallbackCandidate(err)) {
                    enqueueOfflineChatDraft(
                        idempotencyKey = idempotencyKey,
                        optimisticMessage = optimisticMessage,
                        content = trimmed,
                        alreadyAppended = true,
                    )
                } else {
                    ledger.markTombstone(optimisticId, nextMonotonicMs())
                    persistDraftFor(conversationId, trimmed)
                    _uiState.update { state ->
                        state.copy(
                            isSending = false,
                            composerInput = trimmed,
                            messages = state.messages.filterNot { it.message.id == optimisticId }.toImmutableList(),
                            error = err,
                        )
                    }
                }
            }
        }
    }

    private suspend fun enqueueOfflineChatDraft(
        idempotencyKey: String,
        optimisticMessage: ChatMessage,
        content: String,
        alreadyAppended: Boolean,
    ) {
        val payloadJson = json.encodeToString(
            OutboxChatDraftPayload.serializer(),
            OutboxChatDraftPayload(
                conversationId = conversationId,
                content = content,
                triggerRun = true,
                optimisticId = optimisticMessage.id,
            ),
        )
        offlineCacheStore.enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey = idempotencyKey,
                serverId = endpoint.serverId,
                mutationType = OutboxMutationType.SEND_CHAT_DRAFT,
                payloadJson = payloadJson,
                createdAtEpochMs = clockEpochMs(),
            ),
        )
        val pendingItem = ChatMessageUiItem(
            message = optimisticMessage,
            isPendingOutbox = true,
            outboxIdempotencyKey = idempotencyKey,
            optimisticId = optimisticMessage.id,
        )
        val nowMs = nextMonotonicMs()
        _uiState.update { state ->
            val nextMessages = if (alreadyAppended) {
                ledger.mergeMessageIntoThread(
                    prev = state.messages,
                    incoming = pendingItem,
                    nowMs = nowMs,
                    adapter = ChatMessageUiItemLedgerAdapter,
                )
            } else {
                ledger.mergeMessageIntoThread(
                    prev = state.messages,
                    incoming = pendingItem,
                    nowMs = nowMs,
                    adapter = ChatMessageUiItemLedgerAdapter,
                )
            }
            state.copy(
                composerInput = "",
                isSending = false,
                isOffline = true,
                error = null,
                messages = nextMessages.toImmutableList(),
            )
        }
        persistDraftFor(conversationId, "")
        outboxSyncScheduler.scheduleReplay(endpoint.serverId)
    }

    private data class PendingDraftEntry(
        val uiItem: ChatMessageUiItem,
        val deliveredUserMessageId: String?,
    )

    private fun startObservingConversationCache(targetConversationId: String) {
        if (endpoint.serverId.isBlank() || targetConversationId.isBlank()) return
        if (observedConversationId == targetConversationId && cacheObserveJob?.isActive == true) return
        cacheObserveJob?.cancel()
        observedConversationId = targetConversationId
        var hasReceivedInitialSnapshot = false
        var hadPendingDrafts = false
        var lastCachedIds: Set<String> = emptySet()
        cacheObserveJob = viewModelScope.launch {
            combine(
                offlineCacheStore.observeMessages(endpoint.serverId, targetConversationId),
                offlineCacheStore.observePendingOutboxMutations(endpoint.serverId),
            ) { cachedMessages, pendingMutations ->
                cachedMessages to extractPendingDrafts(targetConversationId, pendingMutations)
            }.collect { (cachedMessages, pendingDrafts) ->
                if (targetConversationId != conversationId) return@collect
                val cachedMaxSeq = cachedMessages.mapNotNull { it.seq }.maxOrNull()
                if (cachedMaxSeq != null) {
                    lastMessageSeq = maxOf(lastMessageSeq ?: Long.MIN_VALUE, cachedMaxSeq)
                    lastSseSeq = maxOf(lastSseSeq ?: Long.MIN_VALUE, cachedMaxSeq)
                }
                val cachedIds = cachedMessages.mapTo(HashSet()) { it.id }
                val hasNewCachedMessages = hasReceivedInitialSnapshot &&
                    cachedIds.isNotEmpty() &&
                    cachedIds != lastCachedIds
                val outboxDrained = hadPendingDrafts && pendingDrafts.isEmpty()
                hasReceivedInitialSnapshot = true
                hadPendingDrafts = pendingDrafts.isNotEmpty()
                lastCachedIds = cachedIds

                _uiState.update { state ->
                    if (state.conversationId != targetConversationId) return@update state
                    val existingById = state.messages.associateBy { it.message.id }
                    val mergedFromCache = mergeMessagesWithPendingDrafts(cachedMessages, pendingDrafts)
                        .map { item ->
                            val existing = existingById[item.message.id]
                            val preservedIr = existing?.inlineToneIr
                            val preservedOptId = item.optimisticId ?: existing?.optimisticId
                            item.copy(
                                inlineToneIr = item.inlineToneIr ?: preservedIr,
                                optimisticId = preservedOptId,
                            )
                        }
                    val mergedIds = mergedFromCache.mapTo(HashSet()) { it.message.id }
                    val mergedSendKeys = mergedFromCache.mapTo(HashSet()) { it.sendKey }
                    val preservedEphemeral = if (state.isStreaming || state.isSending) {
                        state.messages.filter { item ->
                            item.message.id !in mergedIds &&
                                item.sendKey !in mergedSendKeys && (
                                item.message.isStreaming ||
                                    (state.isSending && !item.isPendingOutbox && isOptimisticId(item.message.id))
                                )
                        }
                    } else {
                        emptyList()
                    }

                    val nextMessages = if (
                        mergedFromCache.isEmpty() &&
                        pendingDrafts.isEmpty() &&
                        !hasNewCachedMessages &&
                        !outboxDrained &&
                        state.messages.isNotEmpty()
                    ) {
                        state.messages
                    } else {
                        mergedFromCache + preservedEphemeral
                    }

                    val clearStaleOfflineBanner =
                        state.isOffline && pendingDrafts.isEmpty() && (outboxDrained || hasNewCachedMessages)
                    state.copy(
                        messages = nextMessages.toImmutableList(),
                        isOffline = if (clearStaleOfflineBanner) false else state.isOffline,
                        error = if (clearStaleOfflineBanner) null else state.error,
                    )
                }
            }
        }
    }

    private suspend fun readPendingDraftItemsForConversation(convId: String): List<PendingDraftEntry> {
        if (endpoint.serverId.isBlank() || convId.isBlank()) return emptyList()
        return extractPendingDrafts(convId, offlineCacheStore.listPendingOutboxMutations(endpoint.serverId))
    }

    private fun extractPendingDrafts(
        convId: String,
        mutations: List<OutboxMutation>,
    ): List<PendingDraftEntry> = mutations
        .filter { it.mutationType == OutboxMutationType.SEND_CHAT_DRAFT }
        .mapNotNull { mutation ->
            val payload = runCatching {
                json.decodeFromString(OutboxChatDraftPayload.serializer(), mutation.payloadJson)
            }.getOrNull() ?: return@mapNotNull null
            if (payload.conversationId != convId || payload.content.isBlank()) {
                return@mapNotNull null
            }
            val optId = payload.optimisticId?.takeIf { it.isNotBlank() } ?: "outbox_${mutation.idempotencyKey}"
            PendingDraftEntry(
                uiItem = ChatMessageUiItem(
                    message = ChatMessage(
                        id = optId,
                        conversationId = convId,
                        role = ChatMessageRole.USER,
                        content = payload.content,
                    ),
                    isPendingOutbox = true,
                    outboxIdempotencyKey = mutation.idempotencyKey,
                    optimisticId = optId,
                ),
                deliveredUserMessageId = payload.deliveredUserMessageId?.takeIf { it.isNotBlank() },
            )
        }

    private fun mergeMessagesWithPendingDrafts(
        baseMessages: List<ChatMessage>,
        pendingDrafts: List<PendingDraftEntry>,
    ): List<ChatMessageUiItem> {
        val optIdByDeliveredId = pendingDrafts
            .mapNotNull { draft ->
                val delivered = draft.deliveredUserMessageId
                if (delivered != null) delivered to draft.uiItem.optimisticId else null
            }
            .toMap()
        val baseItems = baseMessages.map { msg ->
            ChatMessageUiItem(
                message = msg,
                optimisticId = optIdByDeliveredId[msg.id],
            )
        }
        if (pendingDrafts.isEmpty()) return baseItems
        val existingIds = baseItems.mapTo(HashSet()) { it.message.id }
        val nonDuplicateDrafts = pendingDrafts
            .filterNot { draft ->
                draft.uiItem.message.id in existingIds ||
                    (draft.deliveredUserMessageId != null && draft.deliveredUserMessageId in existingIds)
            }
            .map { it.uiItem }
        return baseItems + nonDuplicateDrafts
    }

    private suspend fun triggerRunAfterMessage(
        prompt: String,
        idempotencyKey: String? = null,
    ) {
        when (
            val triggerRes = apiClient.triggerConversationRun(
                endpoint = endpoint,
                conversationId = conversationId,
                request = TriggerConversationRunRequest(prompt = prompt),
                idempotencyKey = idempotencyKey,
            )
        ) {
            is AppResult.Success -> {
                val triggered = triggerRes.value
                val runId = triggered.run?.id
                val assistantMsg = triggered.message
                val isCompleted = triggered.run?.status?.equals("completed", ignoreCase = true) == true ||
                    (assistantMsg != null && !assistantMsg.isStreaming && assistantMsg.content.isNotBlank())

                if (isCompleted) {
                    val fallbackSeq = lastMessageSeq?.takeIf { it > 0L }?.plus(1L) ?: 0L
                    val resolvedAssistant = assistantMsg?.copy(isStreaming = false)
                        ?: triggered.run?.output?.takeIf { it.isNotBlank() }?.let { out ->
                            ChatMessage(
                                id = "run_${runId ?: UUID.randomUUID()}",
                                conversationId = conversationId,
                                role = ChatMessageRole.ASSISTANT,
                                content = out,
                                seq = fallbackSeq,
                                runId = runId,
                                isStreaming = false,
                            )
                        }
                    if (resolvedAssistant != null) {
                        val resolvedSeq = resolvedAssistant.seq
                        if (resolvedSeq != null && resolvedSeq > 0L) {
                            lastMessageSeq = maxOf(lastMessageSeq ?: Long.MIN_VALUE, resolvedSeq)
                            lastSseSeq = maxOf(lastSseSeq ?: Long.MIN_VALUE, resolvedSeq)
                        }
                        val nowMs = nextMonotonicMs()
                        _uiState.update { state ->
                            val merged = ledger.mergeMessageIntoThread(
                                prev = state.messages,
                                incoming = ChatMessageUiItem(resolvedAssistant),
                                nowMs = nowMs,
                                adapter = ChatMessageUiItemLedgerAdapter,
                            )
                            state.copy(
                                messages = merged.toImmutableList(),
                                isStreaming = false,
                                activeRunId = null,
                            )
                        }
                        offlineCacheStore.cacheMessages(
                            endpoint.serverId,
                            conversationId,
                            _uiState.value.messages.filterNot { it.isPendingOutbox }.map { it.message },
                        )
                    }
                } else {
                    startSseStream(runId = runId)
                }
            }

            is AppResult.Failure -> {
                val err = triggerRes.error
                when {
                    err.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN -> {
                        _uiState.update { it.copy(isStreaming = false, sessionRevoked = true, error = err) }
                        _effects.send(ChatEffect.SessionRevoked)
                    }

                    isPluginUnavailableError(err) -> {
                        _uiState.update { it.copy(isStreaming = false, isChatUnavailable = true, error = null) }
                    }

                    else -> {
                        _uiState.update { it.copy(isStreaming = false, activeRunId = null, error = err) }
                    }
                }
            }
        }
    }

    fun startSseStream(runId: String? = _uiState.value.activeRunId) {
        sseJob?.cancel()
        sseJob = viewModelScope.launch {
            _uiState.update { it.copy(isStreaming = true, activeRunId = runId ?: it.activeRunId) }
            try {
                eventStreamSource.streamConversationEvents(
                    endpoint = endpoint,
                    conversationId = conversationId,
                    initialAfterSeq = lastSseSeq,
                    runId = runId,
                ).collect { frame ->
                    handleSseFrame(frame)
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (t: Throwable) {
                FdbLogger.w(TAG, "Chat SSE collector terminated unexpectedly", t)
                _uiState.update {
                    it.copy(
                        isStreaming = false,
                        error = HumanErrorPresenter.present(ErrorCause.NetworkUnavailable("sse_error")),
                    )
                }
            }
        }
    }

    fun stopRun() {
        val currentStreaming = _uiState.value.isStreaming
        val runIdToCancel = _uiState.value.activeRunId
        sseJob?.cancel()
        sseJob = null
        viewModelScope.launch {
            if (currentStreaming) {
                apiClient.stopConversation(endpoint, conversationId)
                if (!runIdToCancel.isNullOrBlank()) {
                    apiClient.cancelAgentRun(endpoint, runIdToCancel, reason = "user_canceled")
                }
            }
            archiveStreamingTurn()
        }
    }

    fun onOpenDeepLink(uri: String) {
        val trimmed = uri.trim()
        if (trimmed.isEmpty()) return
        if (trimmed.startsWith("ontology://", ignoreCase = true)) {
            _uiState.update {
                it.copy(
                    error = HumanError(
                        title = "暂不支持直接打开此链接",
                        message = "对象引用链接目前仅支持在桌面端工作区中查看。",
                        recoveryAction = ErrorRecoveryAction.DISMISS,
                    ),
                )
            }
            return
        }
        if (trimmed.startsWith("action://", ignoreCase = true)) {
            _uiState.update {
                it.copy(
                    error = HumanError(
                        title = "请等待回复完成后再执行操作",
                        message = "当前回复仍在生成中，完成后即可点击触发该操作。",
                        recoveryAction = ErrorRecoveryAction.DISMISS,
                    ),
                )
            }
            return
        }
        viewModelScope.launch {
            _effects.send(ChatEffect.OpenDeepLink(trimmed))
        }
    }

    fun clearError() {
        _uiState.update { it.copy(error = null) }
    }

    fun disconnectStream() {
        val wasStreaming = _uiState.value.isStreaming || _uiState.value.streamingTurn != null
        sseJob?.cancel()
        sseJob = null
        if (wasStreaming) {
            archiveStreamingTurn()
        }
    }

    override fun onCleared() {
        cacheObserveJob?.cancel()
        cacheObserveJob = null
        streamingBuffer.clear()
        disconnectStream()
        super.onCleared()
    }

    private suspend fun handleSseFrame(frame: SseFrame) {
        if (!frame.id.isNullOrBlank()) {
            lastSseEventId = frame.id
        }
        frame.seq?.let { seq ->
            if (lastSseSeq == null || seq > (lastSseSeq ?: Long.MIN_VALUE)) {
                lastSseSeq = seq
            }
        }
        val event = frame.event.trim().lowercase()
        val payloadObj = parseJsonObject(frame.data)
        // Real fdbased wraps SSE payloads in {"seq":N,"type":"...","data":{...,"payload":{...}}}
        val dataObj = (payloadObj?.get("data") as? JsonObject) ?: payloadObj
        val nestedPayload = dataObj?.get("payload") as? JsonObject

        // Ignore replayed frames from older runs when tracking a specific active run
        val activeRunId = _uiState.value.activeRunId
        val frameRunId = extractString(dataObj, "run_id") ?: extractString(payloadObj, "run_id")
        if (activeRunId != null && frameRunId != null && frameRunId != activeRunId &&
            event !in FdbSseClient.TERMINAL_EVENTS
        ) {
            return
        }

        when (event) {
            FdbSseClient.EVENT_PLUGIN_UNAVAILABLE -> {
                sseJob?.cancel()
                sseJob = null
                archiveStreamingTurn()
                _uiState.update {
                    it.copy(
                        isChatUnavailable = true,
                        isStreaming = false,
                        activeRunId = null,
                        error = null,
                    )
                }
            }

            FdbSseClient.EVENT_AUTH_REVOKED,
            FdbSseClient.EVENT_SESSION_REVOKED,
            FdbSseClient.EVENT_KILL_SWITCH -> {
                sseJob?.cancel()
                sseJob = null
                archiveStreamingTurn()
                _uiState.update {
                    it.copy(
                        sessionRevoked = true,
                        isStreaming = false,
                        activeRunId = null,
                        error = HumanError(
                            title = "登录状态已失效",
                            message = "为保障数据安全，实时连接已停止，请重新登录。",
                            recoveryAction = ErrorRecoveryAction.SIGN_IN_AGAIN,
                        ),
                    )
                }
                _effects.send(ChatEffect.SessionRevoked)
            }

            "buffer.gap" -> {
                // Ring buffer evicted older events while disconnected; reconcile full history snapshot
                loadMessages()
            }

            "thread.generating", "generating" -> {
                val generating = (dataObj?.get("generating") as? JsonPrimitive)?.booleanOrNull
                    ?: (payloadObj?.get("generating") as? JsonPrimitive)?.booleanOrNull
                    ?: return
                val reason = extractString(dataObj, "reason") ?: extractString(payloadObj, "reason")
                applyThreadGeneratingEvent(
                    wasGenerating = _uiState.value.isStreaming,
                    event = ThreadGeneratingEvent(generating = generating, reason = reason),
                    onTurnComplete = {
                        archiveStreamingTurn()
                    },
                    onReset = {
                        streamingBuffer.clear()
                        pendingStreamingToneIr = null
                        _uiState.update {
                            it.copy(
                                isStreaming = generating,
                                activeRunId = if (generating) it.activeRunId else null,
                                activeClarification = null,
                                steerQueueDepth = 0,
                            )
                        }
                    },
                )
            }

            "steer.queued", "run.steer.queued" -> {
                val depth = extractInt(dataObj, "queue_depth")
                    ?: extractInt(nestedPayload, "queue_depth")
                _uiState.update { state ->
                    state.copy(steerQueueDepth = depth ?: (state.steerQueueDepth + 1))
                }
            }

            "steer.consumed", "run.steer.consumed" -> {
                val depth = extractInt(dataObj, "queue_depth")
                    ?: extractInt(nestedPayload, "queue_depth")
                _uiState.update { state ->
                    state.copy(steerQueueDepth = depth ?: (state.steerQueueDepth - 1).coerceAtLeast(0))
                }
            }

            "clarify.required", "clarification.required" -> {
                if (!_uiState.value.supportsSteerClarify) return
                val clarifyModel = parseClarifyRequired(
                    dataObj = dataObj,
                    nestedPayload = nestedPayload,
                    fallbackRunId = frameRunId ?: _uiState.value.activeRunId.orEmpty(),
                ) ?: return
                _uiState.update { it.copy(activeClarification = clarifyModel) }
            }

            "clarify.resolved", "clarification.resolved" -> {
                val qId = extractString(dataObj, "question_id", "id")
                    ?: extractString(nestedPayload, "question_id", "id")
                _uiState.update { state ->
                    if (qId == null || state.activeClarification?.questionId == qId) {
                        state.copy(activeClarification = null)
                    } else {
                        state
                    }
                }
            }

            "approval.decided" -> {
                val decidedApprovalId = extractString(dataObj, "approval_id", "id")
                    ?: extractString(nestedPayload, "approval_id", "id")
                _uiState.update { state ->
                    val filtered = state.actionStatusByMessageId.filterValues { status ->
                        if (status is ToneIrActionStatus.PendingApproval) {
                            decidedApprovalId != null && status.approvalId != decidedApprovalId
                        } else {
                            true
                        }
                    }
                    state.copy(actionStatusByMessageId = filtered.toImmutableMap())
                }
            }

            "text_delta", "content_delta", "delta", "message_delta", "message" -> {
                val delta = extractString(dataObj, "delta", "text", "content")
                    ?: extractString(payloadObj, "delta", "text", "content")
                    ?: frame.data.takeIf { !it.trim().startsWith("{") && it.isNotEmpty() }
                    ?: return
                val runId = frameRunId ?: _uiState.value.activeRunId
                val senderName = extractSenderName(dataObj, payloadObj)
                val msgId = extractString(dataObj, "message_id")
                streamingBuffer.appendTextDelta(
                    delta = delta,
                    runId = runId,
                    fallbackMessageId = msgId,
                    senderName = senderName,
                )
                ensureStreamingFlag(runId)
            }

            "message.created" -> {
                val msgObj = dataObj ?: return
                val senderType = (extractString(msgObj, "role", "sender_type") ?: "").lowercase()
                val content = extractString(msgObj, "content", "content_md") ?: return
                if (senderType == "assistant" || senderType == "agent") {
                    val runId = extractString(msgObj, "run_id") ?: _uiState.value.activeRunId
                    val serverMsgId = extractString(msgObj, "id")
                    val senderName = extractSenderName(msgObj, payloadObj)
                    val msgSeq = extractLong(msgObj, "seq") ?: frame.seq
                    val msgStatus = extractString(msgObj, "status")?.lowercase()
                    val isComplete = msgStatus == "complete" || msgStatus == "completed"
                    if (isComplete) {
                        if (msgSeq != null) {
                            lastMessageSeq = maxOf(lastMessageSeq ?: Long.MIN_VALUE, msgSeq)
                        }
                        archiveStreamingTurn(
                            finalMessageId = serverMsgId,
                            finalContent = content,
                            senderName = senderName,
                            seq = msgSeq,
                            runId = runId,
                        )
                        sseJob?.cancel()
                        sseJob = null
                        offlineCacheStore.cacheMessages(
                            endpoint.serverId,
                            conversationId,
                            _uiState.value.messages.filterNot { it.isPendingOutbox }.map { it.message },
                        )
                        markLatestReadIfNeeded(lastMessageSeq)
                    } else {
                        streamingBuffer.replaceContent(
                            content = content,
                            runId = runId,
                            fallbackMessageId = serverMsgId,
                            senderName = senderName,
                        )
                        ensureStreamingFlag(runId)
                    }
                }
            }

            "thinking_delta", "reasoning_delta" -> {
                val delta = extractString(dataObj, "delta", "thinking", "text")
                    ?: extractString(payloadObj, "delta", "thinking", "text")
                    ?: return
                val runId = frameRunId ?: _uiState.value.activeRunId
                streamingBuffer.appendThinkingDelta(
                    delta = delta,
                    runId = runId,
                    fallbackMessageId = extractString(dataObj, "message_id"),
                )
                ensureStreamingFlag(runId)
            }

            "tool_start", "tool_call" -> {
                val toolCallId = extractString(dataObj, "step_id", "tool_call_id", "id")
                    ?: extractString(payloadObj, "step_id", "tool_call_id", "id")
                    ?: "tool_${UUID.randomUUID()}"
                val toolName = extractString(dataObj, "tool_name", "name")
                    ?: extractString(payloadObj, "tool_name", "name")
                    ?: "tool"
                val humanSummary = extractString(nestedPayload, "human_summary", "summary")
                    ?: extractString(dataObj, "human_summary", "summary")
                    ?: humanizeToolName(toolName)
                val inputPreview = extractString(dataObj, "input_preview", "arguments")
                val runId = frameRunId ?: _uiState.value.activeRunId
                val partIndex = extractInt(dataObj, "part_index")
                val msgId = extractString(dataObj, "message_id")
                val newStep = ChatToolStep(
                    id = toolCallId,
                    toolName = toolName,
                    humanSummary = humanSummary,
                    status = ChatToolStepStatus.RUNNING,
                    inputPreview = inputPreview,
                )
                streamingBuffer.upsertToolStep(
                    runId = runId,
                    toolCallId = toolCallId,
                    step = newStep,
                    partIndex = partIndex,
                    fallbackMessageId = msgId,
                )
                streamingBuffer.flushNow()
                ensureStreamingFlag(runId)
            }

            "tool_end", "tool_result" -> {
                val toolCallId = extractString(dataObj, "step_id", "tool_call_id", "id")
                    ?: extractString(payloadObj, "step_id", "tool_call_id", "id")
                val toolName = extractString(dataObj, "tool_name", "name")
                    ?: extractString(payloadObj, "tool_name", "name")
                    ?: "tool"
                val isError = (nestedPayload?.get("is_error") as? JsonPrimitive)?.booleanOrNull == true
                val statusStr = (extractString(nestedPayload, "status") ?: extractString(dataObj, "status"))?.lowercase()
                val status = if (isError || statusStr == "failed" || statusStr == "error") {
                    ChatToolStepStatus.FAILED
                } else {
                    ChatToolStepStatus.COMPLETED
                }
                val durationMs = extractLong(nestedPayload, "duration_ms") ?: extractLong(dataObj, "duration_ms")
                val outputPreview = extractString(nestedPayload, "output_preview", "result")
                    ?: extractString(dataObj, "output_preview", "result")
                val humanSummary = extractString(nestedPayload, "human_summary", "summary")
                    ?: extractString(dataObj, "human_summary", "summary")
                val runId = frameRunId ?: _uiState.value.activeRunId
                val partIndex = extractInt(dataObj, "part_index")
                val msgId = extractString(dataObj, "message_id")

                val existingStep = streamingBuffer.state.value?.toolSteps?.lastOrNull { step ->
                    (toolCallId != null && step.id.endsWith("::$toolCallId")) ||
                        (toolCallId == null && step.toolName == toolName && step.status == ChatToolStepStatus.RUNNING)
                }
                val updatedStep = if (existingStep != null) {
                    existingStep.copy(
                        status = status,
                        durationMs = durationMs ?: existingStep.durationMs,
                        outputPreview = outputPreview ?: existingStep.outputPreview,
                        humanSummary = humanSummary ?: existingStep.humanSummary,
                    )
                } else {
                    ChatToolStep(
                        id = toolCallId ?: "tool_${UUID.randomUUID()}",
                        toolName = toolName,
                        humanSummary = humanSummary ?: humanizeToolName(toolName),
                        status = status,
                        durationMs = durationMs,
                        outputPreview = outputPreview,
                    )
                }
                streamingBuffer.upsertToolStep(
                    runId = runId,
                    toolCallId = toolCallId ?: existingStep?.id?.substringAfterLast("::"),
                    step = updatedStep,
                    partIndex = partIndex,
                    fallbackMessageId = msgId,
                )
                ensureStreamingFlag(runId)
            }

            "tone_ir", "ui_block" -> {
                val docElement = dataObj?.get("document") ?: dataObj?.get("tone_ir") ?: payloadObj?.get("document") ?: payloadObj?.get("tone_ir") ?: dataObj
                val doc = docElement?.let { el ->
                    runCatching { json.decodeFromJsonElement(ToneIrDocument.serializer(), el) }.getOrNull()
                } ?: return
                pendingStreamingToneIr = doc
                ensureStreamingFlag(frameRunId ?: _uiState.value.activeRunId)
            }

            "agent.run.started", "run.started" -> {
                val runId = extractString(dataObj, "run_id", "id") ?: extractString(payloadObj, "run_id", "id")
                _uiState.update { it.copy(isStreaming = true, activeRunId = runId ?: it.activeRunId) }
            }

            "done",
            "run_completed",
            "run.completed",
            "agent.run.completed",
            "room.turn.completed",
            "message_end",
            "completed" -> {
                val finalContent = extractString(dataObj, "content_md", "content", "output")
                val senderName = extractSenderName(dataObj, payloadObj)
                val runId = frameRunId ?: _uiState.value.activeRunId
                val serverMsgId = extractString(dataObj, "id")
                val terminalSeq = extractLong(dataObj, "seq") ?: frame.seq
                if (terminalSeq != null) {
                    lastMessageSeq = maxOf(lastMessageSeq ?: Long.MIN_VALUE, terminalSeq)
                }
                archiveStreamingTurn(
                    finalMessageId = serverMsgId,
                    finalContent = finalContent,
                    senderName = senderName,
                    seq = terminalSeq,
                    runId = runId,
                )
                sseJob?.cancel()
                sseJob = null
                offlineCacheStore.cacheMessages(
                    endpoint.serverId,
                    conversationId,
                    _uiState.value.messages.filterNot { it.isPendingOutbox }.map { it.message },
                )
                markLatestReadIfNeeded(lastMessageSeq)
            }

            "room.stopped" -> {
                archiveStreamingTurn()
                sseJob?.cancel()
                sseJob = null
            }

            "error",
            "run_failed",
            "run.failed",
            "run.aborted",
            "agent.run.failed" -> {
                archiveStreamingTurn()
                sseJob?.cancel()
                sseJob = null
                val code = extractString(dataObj, "code") ?: extractString(payloadObj, "code")
                _uiState.update {
                    it.copy(
                        isStreaming = false,
                        activeRunId = null,
                        activeClarification = null,
                        steerQueueDepth = 0,
                        error = HumanError(
                            title = "本次回复未能完成",
                            message = "智能助手处理过程中遇到问题，请稍后重试。",
                            recoveryAction = ErrorRecoveryAction.RETRY,
                            diagnostic = code ?: "sse_run_error",
                        ),
                    )
                }
            }
        }
    }

    private fun parseClarifyRequired(
        dataObj: JsonObject?,
        nestedPayload: JsonObject?,
        fallbackRunId: String,
    ): ClarifyRequiredUiModel? {
        val src = nestedPayload ?: dataObj ?: return null
        val questionId = extractString(src, "question_id", "id")
            ?: extractString(dataObj, "question_id", "id")
            ?: return null
        val runId = extractString(src, "run_id")
            ?: extractString(dataObj, "run_id")
            ?: fallbackRunId
        if (runId.isBlank()) return null
        val prompt = extractString(src, "prompt", "question", "title", "message")
            ?: extractString(dataObj, "prompt", "question", "title")
            ?: return null
        val multiSelect = (src["multi_select"] as? JsonPrimitive)?.booleanOrNull
            ?: (src["allow_multiple"] as? JsonPrimitive)?.booleanOrNull
            ?: (dataObj?.get("multi_select") as? JsonPrimitive)?.booleanOrNull
            ?: false
        val allowFreeText = (src["allow_free_text"] as? JsonPrimitive)?.booleanOrNull
            ?: (dataObj?.get("allow_free_text") as? JsonPrimitive)?.booleanOrNull
            ?: true
        val rawOptions = (src["options"] as? JsonArray)
            ?: (dataObj?.get("options") as? JsonArray)
        val parsedOptions = rawOptions?.mapNotNull { el ->
            when (el) {
                is JsonPrimitive -> el.contentOrNull?.takeIf { it.isNotBlank() }?.let { raw ->
                    parseClarificationOption(rawLabel = raw, rawValue = raw)
                }

                is JsonObject -> {
                    val label = extractString(el, "label", "title", "text", "value") ?: return@mapNotNull null
                    val value = extractString(el, "value", "id") ?: label
                    val desc = extractString(el, "description", "detail")
                    val rec = (el["recommended"] as? JsonPrimitive)?.booleanOrNull == true
                    parseClarificationOption(
                        rawLabel = label,
                        rawValue = value,
                        description = desc,
                        explicitRecommended = rec,
                    )
                }

                else -> null
            }
        }.orEmpty()

        return ClarifyRequiredUiModel(
            questionId = questionId,
            runId = runId,
            prompt = prompt,
            options = parsedOptions.toImmutableList(),
            multiSelect = multiSelect,
            allowFreeText = allowFreeText,
        )
    }

    private fun ensureStreamingFlag(runId: String?) {
        val current = _uiState.value
        val nextRunId = runId ?: current.activeRunId
        if (!current.isStreaming || current.activeRunId != nextRunId) {
            _uiState.update { state ->
                state.copy(
                    isStreaming = true,
                    activeRunId = runId ?: state.activeRunId,
                )
            }
        }
    }

    /**
     * Drains the isolated [streamingBuffer] ONCE on terminal event and merges the finalized
     * assistant turn into [ChatUiState.messages] through [ThreadStateLedger.mergeMessageIntoThread].
     */
    private fun archiveStreamingTurn(
        finalMessageId: String? = null,
        finalContent: String? = null,
        senderName: String? = null,
        seq: Long? = null,
        runId: String? = null,
    ) {
        val drained = streamingBuffer.finishAndDrain()
        val toneIr = pendingStreamingToneIr
        pendingStreamingToneIr = null

        val resolvedContent = when {
            !finalContent.isNullOrBlank() -> finalContent
            drained != null -> drained.content
            else -> ""
        }
        val hasContentOrTools = resolvedContent.isNotBlank() ||
            (drained != null && (drained.toolSteps.isNotEmpty() || !drained.thinking.isNullOrBlank())) ||
            toneIr != null

        if (!hasContentOrTools) {
            _uiState.update { state ->
                state.copy(
                    streamingTurn = null,
                    isStreaming = false,
                    activeRunId = null,
                    activeClarification = null,
                    steerQueueDepth = 0,
                )
            }
            return
        }

        val effectiveRunId = runId ?: drained?.runId ?: _uiState.value.activeRunId
        val resolvedId = finalMessageId?.takeIf { it.isNotBlank() }
            ?: drained?.messageId
            ?: "run_${effectiveRunId ?: UUID.randomUUID()}"
        val archivedMsg = if (drained != null) {
            drained.toArchivedChatMessage(
                conversationId = conversationId,
                finalMessageId = resolvedId,
                seq = seq,
            ).copy(
                content = resolvedContent,
                senderName = senderName ?: drained.senderName,
                runId = effectiveRunId,
            )
        } else {
            ChatMessage(
                id = resolvedId,
                conversationId = conversationId,
                role = ChatMessageRole.ASSISTANT,
                content = resolvedContent,
                runId = effectiveRunId,
                isStreaming = false,
                seq = seq,
                senderName = senderName,
            )
        }

        val archivedItem = ChatMessageUiItem(
            message = archivedMsg,
            inlineToneIr = toneIr,
        )
        val nowMs = nextMonotonicMs()
        _uiState.update { state ->
            val merged = ledger.mergeMessageIntoThread(
                prev = state.messages,
                incoming = archivedItem,
                nowMs = nowMs,
                adapter = ChatMessageUiItemLedgerAdapter,
            )
            state.copy(
                messages = merged.toImmutableList(),
                streamingTurn = null,
                isStreaming = false,
                activeRunId = null,
                activeClarification = null,
                steerQueueDepth = 0,
            )
        }
    }

    private fun humanizeToolName(toolName: String): String = when (toolName.lowercase()) {
        "kb_search", "search" -> "检索空间知识库"
        "table_list", "table_query" -> "查阅空间数据表"
        "file_read", "read_file" -> "查阅工作区文档"
        else -> "查阅工作区资料"
    }

    fun executeInlineToneAction(
        messageId: String,
        actionUri: String,
        params: Map<String, String> = emptyMap(),
    ) {
        viewModelScope.launch {
            setInlineActionStatus(messageId, ToneIrActionStatus.Running)
            val outcome = actionExecutor.executeAction(
                endpoint = endpoint,
                actionUri = actionUri,
                params = params,
                spaceSlug = resolveConversationSpaceSlug(),
            )
            handleInlineActionOutcome(messageId, outcome)
        }
    }

    fun submitInlineToneForm(
        messageId: String,
        actionUri: String?,
        values: Map<String, String>,
    ) {
        viewModelScope.launch {
            setInlineActionStatus(messageId, ToneIrActionStatus.Running)
            val outcome = actionExecutor.submitForm(
                endpoint = endpoint,
                actionUri = actionUri,
                values = values,
                spaceSlug = resolveConversationSpaceSlug(),
            )
            handleInlineActionOutcome(messageId, outcome)
        }
    }

    fun decideInlineToneApproval(
        messageId: String,
        blockId: String,
        actionUri: String?,
        approve: Boolean,
        note: String? = null,
    ) {
        viewModelScope.launch {
            setInlineActionStatus(messageId, ToneIrActionStatus.Running)
            val outcome = actionExecutor.decideApprovalCard(
                endpoint = endpoint,
                blockId = blockId,
                actionUri = actionUri,
                approve = approve,
                note = note,
                spaceSlug = resolveConversationSpaceSlug(),
            )
            handleInlineActionOutcome(messageId, outcome)
        }
    }

    fun exportInlineToneBlock(
        messageId: String,
        blockId: String,
        format: String,
        paperSize: String,
    ) {
        val normalizedFormat = format.trim().uppercase().ifBlank { "PDF" }
        val normalizedPaper = paperSize.trim().ifBlank { "A4" }
        setInlineActionStatus(
            messageId,
            ToneIrActionStatus.Succeeded("已准备导出任务（$normalizedFormat · $normalizedPaper）"),
        )
    }

    fun onInlineToneFilterChanged(
        messageId: String,
        blockId: String,
        activeFilters: Map<String, String>,
    ) {
        val filterKey = if (blockId.isNotBlank()) "$messageId:$blockId" else messageId
        _uiState.update { state ->
            val nextFilters = state.activeFiltersByMessageId.toMutableMap()
            if (activeFilters.isEmpty()) {
                nextFilters.remove(filterKey)
            } else {
                nextFilters[filterKey] = activeFilters
            }
            val nextStatuses = state.actionStatusByMessageId.toMutableMap()
            if (activeFilters.isEmpty()) {
                nextStatuses.remove(messageId)
            } else {
                nextStatuses[messageId] = ToneIrActionStatus.Succeeded("已应用 ${activeFilters.size} 项筛选条件")
            }
            state.copy(
                activeFiltersByMessageId = nextFilters.toImmutableMap(),
                actionStatusByMessageId = nextStatuses.toImmutableMap(),
            )
        }
    }

    fun dismissInlineActionStatus(messageId: String) {
        _uiState.update { state ->
            val updated = state.actionStatusByMessageId.toMutableMap().apply { remove(messageId) }
            state.copy(actionStatusByMessageId = updated.toImmutableMap())
        }
    }

    fun onOpenApprovalFromBanner(approvalId: String?) {
        viewModelScope.launch {
            _effects.send(ChatEffect.OpenApprovalDetail(approvalId))
        }
    }

    private suspend fun resolveConversationSpaceSlug(): String? {
        val convSpace = offlineCacheStore.readConversations(endpoint.serverId)
            .firstOrNull { it.id == conversationId }
            ?.spaceSlug
            ?.takeIf { it.isNotBlank() }
        if (convSpace != null) return convSpace
        return offlineCacheStore.readSpaces(endpoint.serverId)
            .firstOrNull()
            ?.slug
            ?.takeIf { it.isNotBlank() }
    }

    private suspend fun handleInlineActionOutcome(messageId: String, outcome: ToneIrActionOutcome) {
        when (outcome) {
            is ToneIrActionOutcome.OpenDeepLink -> {
                setInlineActionStatus(messageId, ToneIrActionStatus.Idle)
                _effects.send(ChatEffect.OpenDeepLink(outcome.uri))
            }

            is ToneIrActionOutcome.Succeeded -> {
                val updatedJson = outcome.updatedToneIrJson
                if (updatedJson != null) {
                    when (val parsed = DefaultToneIrValidator.parseAndValidate(updatedJson)) {
                        is ToneIrParseResult.Valid -> {
                            _uiState.update { state ->
                                state.copy(
                                    messages = state.messages.map { item ->
                                        if (item.message.id == messageId) {
                                            item.copy(inlineToneIr = parsed.document)
                                        } else {
                                            item
                                        }
                                    }.toImmutableList(),
                                )
                            }
                            setInlineActionStatus(messageId, ToneIrActionStatus.Succeeded(outcome.message))
                        }

                        is ToneIrParseResult.Invalid -> {
                            setInlineActionStatus(
                                messageId,
                                ToneIrActionStatus.Failed(
                                    HumanError(
                                        title = "此视图暂时无法展示",
                                        message = "扩展返回的新视图未通过安全校验，已自动保护拦截。",
                                        recoveryAction = ErrorRecoveryAction.DISMISS,
                                        diagnostic = parsed.validation.issues.firstOrNull()?.let { "${it.code} @ ${it.path}" },
                                    ),
                                ),
                            )
                        }
                    }
                    return
                }
                setInlineActionStatus(messageId, ToneIrActionStatus.Succeeded(outcome.message))
            }

            is ToneIrActionOutcome.PendingApproval -> {
                setInlineActionStatus(
                    messageId,
                    ToneIrActionStatus.PendingApproval(
                        message = outcome.message,
                        approvalId = outcome.approvalId,
                    ),
                )
            }

            is ToneIrActionOutcome.Failed -> {
                setInlineActionStatus(messageId, ToneIrActionStatus.Failed(outcome.error))
                if (outcome.error.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                    _effects.send(ChatEffect.SessionRevoked)
                }
            }
        }
    }

    private fun setInlineActionStatus(messageId: String, status: ToneIrActionStatus) {
        _uiState.update { state ->
            val updated = state.actionStatusByMessageId.toMutableMap()
            if (status == ToneIrActionStatus.Idle) {
                updated.remove(messageId)
            } else {
                updated[messageId] = status
            }
            state.copy(actionStatusByMessageId = updated.toImmutableMap())
        }
    }

    private fun isPluginUnavailableError(error: HumanError): Boolean {
        val diag = error.diagnostic?.lowercase().orEmpty()
        return diag.contains("status_404") ||
            diag.contains("status=404") ||
            diag.contains("status_501") ||
            diag.contains("status=501") ||
            diag.contains("plugin_offline")
    }

    private fun parseJsonObject(raw: String): JsonObject? {
        val trimmed = raw.trim()
        if (!trimmed.startsWith("{")) return null
        return runCatching { json.parseToJsonElement(trimmed) as? JsonObject }.getOrNull()
    }

    private fun extractSenderName(primary: JsonObject?, fallback: JsonObject? = null): String? {
        fun fromObject(obj: JsonObject?): String? {
            if (obj == null) return null
            val direct = extractString(obj, "sender_name", "senderName", "agent_name", "agentName")
                ?.trim()
                ?.takeIf { it.isNotEmpty() }
            if (direct != null) return direct
            val nestedSender = (obj["sender"] as? JsonObject)?.let { senderObj ->
                extractString(senderObj, "display_name", "displayName", "name")
                    ?.trim()
                    ?.takeIf { it.isNotEmpty() }
            }
            if (nestedSender != null) return nestedSender
            return (obj["agent"] as? JsonObject)?.let { agentObj ->
                extractString(agentObj, "display_name", "displayName", "name")
                    ?.trim()
                    ?.takeIf { it.isNotEmpty() }
            }
        }
        return fromObject(primary) ?: fromObject(fallback)
    }

    private fun extractString(obj: JsonObject?, vararg keys: String): String? {
        if (obj == null) return null
        for (key in keys) {
            val v = (obj[key] as? JsonPrimitive)?.contentOrNull
            if (!v.isNullOrEmpty()) return v
        }
        return null
    }

    private fun extractLong(obj: JsonObject?, vararg keys: String): Long? {
        if (obj == null) return null
        for (key in keys) {
            val v = (obj[key] as? JsonPrimitive)?.longOrNull
            if (v != null) return v
        }
        return null
    }

    private fun extractInt(obj: JsonObject?, vararg keys: String): Int? {
        if (obj == null) return null
        for (key in keys) {
            val v = (obj[key] as? JsonPrimitive)?.intOrNull
            if (v != null) return v
        }
        return null
    }

    private suspend fun resolveOrCreateConversation(): com.fdbase.mobile.core.model.ConversationSummary? {
        _uiState.update { it.copy(isLoading = true, error = null) }
        when (val listRes = apiClient.listConversations(endpoint, limit = 1)) {
            is AppResult.Success -> {
                val existing = listRes.value.firstOrNull()
                if (existing != null) return existing
            }
            is AppResult.Failure -> {
                val err = listRes.error
                if (err.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                    _uiState.update { it.copy(isLoading = false, sessionRevoked = true, error = err) }
                    _effects.send(ChatEffect.SessionRevoked)
                    return null
                }
                if (isPluginUnavailableError(err)) {
                    _uiState.update { it.copy(isLoading = false, isChatUnavailable = true, error = null) }
                    return null
                }
                val cachedConv = offlineCacheStore.readConversations(endpoint.serverId).firstOrNull()
                if (cachedConv != null) {
                    return cachedConv
                }
                _uiState.update { it.copy(isLoading = false, isOffline = true, error = err) }
                return null
            }
        }
        return when (val createRes = apiClient.createConversation(endpoint, CreateConversationRequest(title = "新对话"))) {
            is AppResult.Success -> createRes.value
            is AppResult.Failure -> {
                val err = createRes.error
                if (err.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                    _uiState.update { it.copy(isLoading = false, sessionRevoked = true, error = err) }
                    _effects.send(ChatEffect.SessionRevoked)
                } else if (isPluginUnavailableError(err)) {
                    _uiState.update { it.copy(isLoading = false, isChatUnavailable = true, error = null) }
                } else {
                    _uiState.update { it.copy(isLoading = false, error = err) }
                }
                null
            }
        }
    }

    private suspend fun markLatestReadIfNeeded(seq: Long?) {
        val target = seq ?: return
        if (conversationId.isBlank() || target <= 0L || target <= lastMarkedReadSeq) return
        when (val res = apiClient.markConversationRead(endpoint, conversationId, target)) {
            is AppResult.Success -> lastMarkedReadSeq = target
            is AppResult.Failure -> {
                val err = res.error
                val shouldQueue = !isPluginUnavailableError(err) &&
                    err.recoveryAction != ErrorRecoveryAction.SIGN_IN_AGAIN &&
                    OutboxErrorClassifier.classifyReplayFailure(err) == OutboxFailureDisposition.RETRY
                if (shouldQueue && endpoint.serverId.isNotBlank()) {
                    val payloadJson = json.encodeToString(
                        OutboxMarkReadPayload.serializer(),
                        OutboxMarkReadPayload(
                            conversationId = conversationId,
                            lastReadSeq = target,
                        ),
                    )
                    offlineCacheStore.enqueueOutboxMutation(
                        OutboxMutation(
                            idempotencyKey = "mark_read:${endpoint.serverId}:$conversationId",
                            serverId = endpoint.serverId,
                            mutationType = OutboxMutationType.MARK_READ,
                            payloadJson = payloadJson,
                            createdAtEpochMs = clockEpochMs(),
                        ),
                    )
                    lastMarkedReadSeq = target
                    outboxSyncScheduler.scheduleReplay(endpoint.serverId)
                }
            }
        }
    }

    private fun draftKeyFor(convId: String): String =
        "$KEY_COMPOSER_DRAFT_PREFIX${convId.trim().ifEmpty { "default" }}"

    private fun readDraftFor(convId: String): String =
        savedStateHandle.get<String>(draftKeyFor(convId)).orEmpty()

    private fun persistDraftFor(convId: String, value: String) {
        val key = draftKeyFor(convId)
        if (value.isEmpty()) {
            savedStateHandle.remove<String>(key)
        } else {
            savedStateHandle[key] = value
        }
    }

    companion object {
        private const val TAG = "ChatViewModel"
        private const val KEY_SERVER_ID = "chat_server_id"
        private const val KEY_BASE_URL = "chat_base_url"
        private const val KEY_CONVERSATION_ID = "chat_conversation_id"
        private const val KEY_COMPOSER_DRAFT_PREFIX = "chat_composer_draft_"

        private fun resolveEndpoint(
            savedStateHandle: SavedStateHandle,
            activeServerProvider: ActiveServerSessionProvider,
        ): ServerEndpoint {
            val active = activeServerProvider.activeEndpoint
            if (active != null) {
                savedStateHandle[KEY_SERVER_ID] = active.serverId
                savedStateHandle[KEY_BASE_URL] = active.baseUrl
                return active
            }
            val savedId = savedStateHandle.get<String>(KEY_SERVER_ID).orEmpty()
            val savedUrl = savedStateHandle.get<String>(KEY_BASE_URL).orEmpty()
            return ServerEndpoint(serverId = savedId, baseUrl = savedUrl)
        }
    }
}
