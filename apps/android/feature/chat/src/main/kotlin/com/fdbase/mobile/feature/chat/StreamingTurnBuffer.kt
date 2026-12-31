package com.fdbase.mobile.feature.chat

import androidx.compose.runtime.Immutable
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ChatMessageRole
import com.fdbase.mobile.core.model.ChatToolStep
import kotlinx.collections.immutable.ImmutableList
import kotlinx.collections.immutable.persistentListOf
import kotlinx.collections.immutable.toImmutableList
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * Immutable snapshot of the currently streaming assistant turn, physically isolated from
 * `ChatUiState.messages` so 1,000+ `text_delta` frames never copy or re-emit the historical
 * message list (`prevState.messages === nextState.messages`).
 */
@Immutable
data class StreamingTurnUiState(
    val messageId: String,
    val runId: String?,
    val senderName: String? = null,
    val content: String = "",
    val closedMarkdownBlocks: ImmutableList<String> = persistentListOf(),
    val activeMarkdownBlock: String = "",
    val thinking: String? = null,
    val toolSteps: ImmutableList<ChatToolStep> = persistentListOf(),
    val isStreaming: Boolean = true,
) {
    val l0ToolSummary: String?
        get() = summarizeToolStepsL0(toolSteps)

    fun toArchivedChatMessage(
        conversationId: String,
        finalMessageId: String? = null,
        seq: Long? = null,
    ): ChatMessage = ChatMessage(
        id = finalMessageId?.takeIf { it.isNotBlank() } ?: messageId,
        conversationId = conversationId,
        role = ChatMessageRole.ASSISTANT,
        content = content,
        thinking = thinking?.takeIf { it.isNotBlank() },
        toolSteps = toolSteps.toList(),
        runId = runId,
        isStreaming = false,
        seq = seq,
        senderName = senderName,
    )
}

/**
 * Incremental active-turn streaming buffer with:
 * - **16ms batching flush** (60 FPS budget) to avoid per-token Compose recomposition storms.
 * - **Background lifecycle pause**: pauses UI snapshots while app is backgrounded and flushes
 *   immediately upon foreground resume.
 * - **Closed Markdown block cache**: splits completed top-level paragraphs / fenced code blocks
 *   from the trailing unclosed active block so Markdown parsing stays O(activeBlock) per frame.
 * - **4-tuple tool step indexing** via [buildToolPartKey] so DeepSeek-style `call_0` IDs never
 *   collide across turns, messages, or part indices.
 */
class StreamingTurnBuffer(
    private val scope: CoroutineScope,
    private val flushIntervalMs: Long = DEFAULT_FLUSH_INTERVAL_MS,
) {
    private val lock = Any()
    private val contentBuilder = StringBuilder()
    private val thinkingBuilder = StringBuilder()
    private val toolStepsByKey = LinkedHashMap<String, ChatToolStep>()

    private var activeMessageId: String? = null
    private var activeRunId: String? = null
    private var activeSenderName: String? = null
    private var toolPartCounter: Int = 0
    private var dirty: Boolean = false
    private var isForeground: Boolean = true
    private var flushJob: Job? = null

    private val _state = MutableStateFlow<StreamingTurnUiState?>(null)
    val state: StateFlow<StreamingTurnUiState?> = _state.asStateFlow()

    fun beginTurn(
        messageId: String,
        runId: String?,
        senderName: String? = null,
    ) {
        synchronized(lock) {
            flushJob?.cancel()
            flushJob = null
            contentBuilder.setLength(0)
            thinkingBuilder.setLength(0)
            toolStepsByKey.clear()
            activeMessageId = messageId
            activeRunId = runId
            activeSenderName = senderName?.takeIf { it.isNotBlank() }
            toolPartCounter = 0
            dirty = false
        }
        publishSnapshotLocked()
    }

    fun appendTextDelta(
        delta: String,
        runId: String? = null,
        fallbackMessageId: String? = null,
        senderName: String? = null,
    ) {
        if (delta.isEmpty()) return
        synchronized(lock) {
            ensureActiveTurnLocked(runId, fallbackMessageId, senderName)
            contentBuilder.append(delta)
            dirty = true
            scheduleFlushLocked()
        }
    }

    fun replaceContent(
        content: String,
        runId: String? = null,
        fallbackMessageId: String? = null,
        senderName: String? = null,
    ) {
        synchronized(lock) {
            ensureActiveTurnLocked(runId, fallbackMessageId, senderName)
            contentBuilder.setLength(0)
            contentBuilder.append(content)
            dirty = true
            scheduleFlushLocked()
        }
    }

    fun appendThinkingDelta(
        delta: String,
        runId: String? = null,
        fallbackMessageId: String? = null,
    ) {
        if (delta.isEmpty()) return
        synchronized(lock) {
            ensureActiveTurnLocked(runId, fallbackMessageId, null)
            thinkingBuilder.append(delta)
            dirty = true
            scheduleFlushLocked()
        }
    }

    fun upsertToolStep(
        runId: String?,
        toolCallId: String?,
        step: ChatToolStep,
        partIndex: Int? = null,
        fallbackMessageId: String? = null,
    ): String {
        val compositeKey = synchronized(lock) {
            ensureActiveTurnLocked(runId, fallbackMessageId, null)
            val msgId = activeMessageId ?: "stream_assistant"
            val effectiveRunId = runId?.takeIf { it.isNotBlank() } ?: activeRunId
            val existingKey = findExistingToolKeyLocked(effectiveRunId, msgId, toolCallId, step.id)
            val resolvedKey = existingKey ?: run {
                val idx = partIndex ?: toolPartCounter++
                buildToolPartKey(
                    runId = effectiveRunId,
                    messageId = msgId,
                    partIndex = idx,
                    toolCallId = toolCallId ?: step.id,
                )
            }
            toolStepsByKey[resolvedKey] = step.copy(id = resolvedKey)
            dirty = true
            scheduleFlushLocked()
            resolvedKey
        }
        return compositeKey
    }

    fun updateSenderName(senderName: String?) {
        val trimmed = senderName?.trim()?.takeIf { it.isNotEmpty() } ?: return
        synchronized(lock) {
            if (activeMessageId != null && activeSenderName != trimmed) {
                activeSenderName = trimmed
                dirty = true
                scheduleFlushLocked()
            }
        }
    }

    fun setForeground(foreground: Boolean) {
        val shouldFlush = synchronized(lock) {
            isForeground = foreground
            if (!foreground) {
                flushJob?.cancel()
                flushJob = null
                false
            } else {
                dirty && activeMessageId != null
            }
        }
        if (shouldFlush) {
            flushNow()
        }
    }

    fun flushNow() {
        synchronized(lock) {
            flushJob?.cancel()
            flushJob = null
            if (activeMessageId == null) return
            dirty = false
        }
        publishSnapshotLocked()
    }

    /**
     * Drains the active streaming buffer into a final [StreamingTurnUiState] snapshot and resets
     * the live buffer to `null`. Returns `null` if no turn was active.
     */
    fun finishAndDrain(): StreamingTurnUiState? {
        val finalSnapshot = synchronized(lock) {
            flushJob?.cancel()
            flushJob = null
            val snapshot = buildSnapshotLocked(isStreaming = false)
            contentBuilder.setLength(0)
            thinkingBuilder.setLength(0)
            toolStepsByKey.clear()
            activeMessageId = null
            activeRunId = null
            activeSenderName = null
            toolPartCounter = 0
            dirty = false
            snapshot
        }
        _state.value = null
        return finalSnapshot
    }

    fun clear() {
        synchronized(lock) {
            flushJob?.cancel()
            flushJob = null
            contentBuilder.setLength(0)
            thinkingBuilder.setLength(0)
            toolStepsByKey.clear()
            activeMessageId = null
            activeRunId = null
            activeSenderName = null
            toolPartCounter = 0
            dirty = false
        }
        _state.value = null
    }

    fun hasActiveTurn(): Boolean = synchronized(lock) { activeMessageId != null }

    private fun ensureActiveTurnLocked(
        runId: String?,
        fallbackMessageId: String?,
        senderName: String?,
    ) {
        if (activeMessageId == null) {
            activeMessageId = fallbackMessageId?.takeIf { it.isNotBlank() }
                ?: runId?.takeIf { it.isNotBlank() }?.let { "stream_$it" }
                ?: "stream_assistant"
            activeRunId = runId?.takeIf { it.isNotBlank() }
        } else if (activeRunId.isNullOrBlank() && !runId.isNullOrBlank()) {
            activeRunId = runId
        }
        val trimmedSender = senderName?.trim()?.takeIf { it.isNotEmpty() }
        if (trimmedSender != null) {
            activeSenderName = trimmedSender
        }
    }

    private fun findExistingToolKeyLocked(
        runId: String?,
        msgId: String,
        toolCallId: String?,
        stepId: String,
    ): String? {
        val targetCallId = toolCallId?.trim()?.takeIf { it.isNotEmpty() } ?: stepId
        val prefix = "${runId?.trim()?.takeIf { it.isNotEmpty() } ?: "no-run"}::$msgId::"
        val suffix = "::$targetCallId"
        return toolStepsByKey.keys.lastOrNull { key ->
            key.startsWith(prefix) && key.endsWith(suffix)
        }
    }

    private fun scheduleFlushLocked() {
        if (!isForeground) return
        if (flushIntervalMs <= 0L) {
            dirty = false
            val snap = buildSnapshotLocked(isStreaming = true)
            _state.value = snap
            return
        }
        if (flushJob?.isActive == true) return
        flushJob = scope.launch {
            delay(flushIntervalMs)
            val snap = synchronized(lock) {
                flushJob = null
                if (!isForeground || activeMessageId == null) {
                    null
                } else {
                    dirty = false
                    buildSnapshotLocked(isStreaming = true)
                }
            }
            if (snap != null) {
                _state.value = snap
            }
        }
    }

    private fun publishSnapshotLocked() {
        val snap = synchronized(lock) { buildSnapshotLocked(isStreaming = true) }
        _state.value = snap
    }

    private fun buildSnapshotLocked(isStreaming: Boolean): StreamingTurnUiState? {
        val msgId = activeMessageId ?: return null
        val fullText = contentBuilder.toString()
        val (closedBlocks, activeBlock) = splitClosedMarkdownBlocks(fullText)
        val thinkingText = thinkingBuilder.toString().takeIf { it.isNotBlank() }
        return StreamingTurnUiState(
            messageId = msgId,
            runId = activeRunId,
            senderName = activeSenderName,
            content = fullText,
            closedMarkdownBlocks = closedBlocks.toImmutableList(),
            activeMarkdownBlock = activeBlock,
            thinking = thinkingText,
            toolSteps = toolStepsByKey.values.toImmutableList(),
            isStreaming = isStreaming,
        )
    }

    companion object {
        const val DEFAULT_FLUSH_INTERVAL_MS: Long = 16L

        /**
         * Splits streaming Markdown into immutable closed top-level blocks and one active
         * trailing block, respecting fenced code blocks (` ``` ` / `~~~`) so open fences are
         * never prematurely split mid-stream.
         */
        fun splitClosedMarkdownBlocks(markdown: String): Pair<List<String>, String> {
            if (markdown.isEmpty()) return emptyList<String>() to ""
            val lines = markdown.split('\n')
            val closed = mutableListOf<String>()
            val current = StringBuilder()
            var inFence = false
            var fenceMarker = ""

            for (i in lines.indices) {
                val line = lines[i]
                val trimmed = line.trimStart()
                if (!inFence && (trimmed.startsWith("```") || trimmed.startsWith("~~~"))) {
                    inFence = true
                    fenceMarker = trimmed.substring(0, 3)
                } else if (inFence && trimmed.startsWith(fenceMarker)) {
                    inFence = false
                    fenceMarker = ""
                }

                if (!inFence && line.isBlank() && current.isNotEmpty() && i < lines.lastIndex) {
                    closed.add(current.toString().trimEnd())
                    current.setLength(0)
                } else {
                    if (current.isNotEmpty()) current.append('\n')
                    current.append(line)
                }
            }
            return closed to current.toString()
        }
    }
}
