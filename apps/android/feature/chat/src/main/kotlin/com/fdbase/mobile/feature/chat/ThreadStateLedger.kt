package com.fdbase.mobile.feature.chat

/**
 * Pure Kotlin, coroutine-safe implementation of the FDBase Thread State Ledger
 * (ADR-0017 / PR-12B), 100% semantically isomorphic to the Web TypeScript golden
 * reference (`web/src/components/ui/thread-state-ledger.ts`, L-01..L-10):
 *
 * - **L-01 Single-Entry Merge Gate**: all live writes flow through [mergeMessageIntoThread]
 *   (4-stage dedup: exact id -> sendKey/optimisticId -> legacy `(depth, role)` -> `slotId`).
 * - **L-02 Removal-With-Proof & In-Place Anchor Reinsertion**: [reconcileSnapshot] never
 *   silently drops a local message absent from a stale server snapshot unless explicitly
 *   tombstoned or path-dropped; reinserts in-place before the first subsequent anchor.
 * - **L-03 Bounded FIFO Maps (`maxEntries = 1000`)**: all tracking structures use
 *   [BoundedMap] so long-lived sessions never leak memory.
 * - **L-04 Thread Entry Fence (`entryFence`)**: snapshots whose request timestamp is
 *   `<= entryFence` are rejected as stale pre-entry responses.
 * - **L-05 8-Row Snapshot Decision Matrix**: [decideSnapshotApplication] enforces
 *   `RECONCILE` vs `CACHE_METADATA` vs `BLOCK`.
 * - **L-06 Stable `SendKey` Anti-Flicker**: [resolveSendKey] keeps Compose `LazyColumn`
 *   item keys constant across `outbox_*` / `optimistic-*` -> server `id` promotion.
 * - **L-07 4-Tuple Tool Part Key**: [buildToolPartKey] isolates DeepSeek-style `call_0`
 *   tool call IDs across runs, messages, and part indices.
 * - **L-08 VanishGuard 10-Minute Self-Healing**: detects recently written local messages
 *   missing from a server snapshot within [VANISH_GUARD_WINDOW_MS] and emits [VanishAlertEvent].
 * - **L-09 `reason == "reset"` Gate**: [applyThreadGeneratingEvent] guarantees thread
 *   switch/cleanup resets never fire turn-completion side effects.
 * - **L-10 Pending Replacement TTL**: [pruneExpiredReplacements] bounds replacement records.
 */

const val LEDGER_MAX_ENTRIES: Int = 1_000
const val VANISH_GUARD_WINDOW_MS: Long = 10L * 60L * 1_000L
const val PENDING_REPLACEMENT_TTL_MS: Long = 5L * 60L * 1_000L

private val OPTIMISTIC_ID_PREFIXES: List<String> = listOf(
    "optimistic-",
    "optimistic_",
    "opt-",
    "opt_",
    "temp-",
    "temp_",
    "tmp-",
    "tmp_",
    "local-",
    "client-",
    "outbox-",
    "outbox_",
)

/**
 * Deterministic FIFO-evicting bounded map (`maxEntries = 1000` by default).
 * Updating an existing key preserves insertion order and does NOT trigger eviction.
 */
class BoundedMap<K, V>(
    val maxEntries: Int = LEDGER_MAX_ENTRIES,
) {
    init {
        require(maxEntries >= 1) { "maxEntries must be >= 1" }
    }

    private val store = LinkedHashMap<K, V>()

    val size: Int
        get() = store.size

    fun get(key: K): V? = store[key]

    fun has(key: K): Boolean = store.containsKey(key)

    fun set(key: K, value: V) {
        if (!store.containsKey(key) && store.size >= maxEntries) {
            val iter = store.keys.iterator()
            if (iter.hasNext()) {
                iter.next()
                iter.remove()
            }
        }
        store[key] = value
    }

    fun delete(key: K): Boolean = store.remove(key) != null

    fun clear() {
        store.clear()
    }

    fun keys(): List<K> = store.keys.toList()

    fun entries(): List<Pair<K, V>> = store.entries.map { it.key to it.value }
}

fun isOptimisticId(id: String?): Boolean {
    val trimmed = id?.trim()?.lowercase() ?: return false
    if (trimmed.isEmpty()) return false
    return OPTIMISTIC_ID_PREFIXES.any { trimmed.startsWith(it) }
}

/**
 * Stable item identity key for Compose `LazyColumn(key = { it.sendKey })`.
 * Preserves the original optimistic / client send key across `outbox_* -> serverId` upgrades.
 */
fun resolveSendKey(
    messageId: String,
    optimisticId: String? = null,
    clientSendKey: String? = null,
): String {
    val opt = optimisticId?.trim()
    if (!opt.isNullOrEmpty()) return opt
    val csk = clientSendKey?.trim()
    if (!csk.isNullOrEmpty()) return csk
    return messageId
}

/**
 * 4-tuple composite tool key (`runId::messageId::partIndex::toolCallId`) that prevents
 * non-unique provider tool IDs (e.g., DeepSeek `call_0`) from colliding across turns or messages.
 */
fun buildToolPartKey(
    runId: String?,
    messageId: String,
    partIndex: Int,
    toolCallId: String?,
): String {
    val r = runId?.trim()?.takeIf { it.isNotEmpty() } ?: "no-run"
    val idx = if (partIndex >= 0) partIndex else 0
    val c = toolCallId?.trim()?.takeIf { it.isNotEmpty() } ?: "idx-$idx"
    return "$r::$messageId::$idx::$c"
}

enum class SnapshotDecisionAction {
    RECONCILE,
    CACHE_METADATA,
    BLOCK,
}

data class SnapshotDecisionInput(
    val isGenuineFetch: Boolean,
    val hasLiveState: Boolean,
    val isNewChatHandshake: Boolean,
)

/**
 * 8-row snapshot application decision matrix (L-05):
 * 1. Genuine fetch (`!fromCache && requestedAt > entryFence`) -> [SnapshotDecisionAction.RECONCILE]
 * 2. New-chat handshake (non-genuine) -> [SnapshotDecisionAction.BLOCK]
 * 3. Live state already present (non-genuine) -> [SnapshotDecisionAction.CACHE_METADATA]
 * 4. Otherwise -> [SnapshotDecisionAction.RECONCILE]
 */
fun decideSnapshotApplication(input: SnapshotDecisionInput): SnapshotDecisionAction {
    if (input.isGenuineFetch) return SnapshotDecisionAction.RECONCILE
    if (input.isNewChatHandshake) return SnapshotDecisionAction.BLOCK
    if (input.hasLiveState) return SnapshotDecisionAction.CACHE_METADATA
    return SnapshotDecisionAction.RECONCILE
}

fun isFreshThreadEntrySnapshot(fetchedAt: Long, entryFence: Long?): Boolean =
    entryFence == null || fetchedAt > entryFence

fun isGenuineEntryFetch(
    requestedAt: Long,
    entryFence: Long?,
    fromCache: Boolean,
): Boolean = !fromCache && isFreshThreadEntrySnapshot(requestedAt, entryFence)

data class ThreadGeneratingEvent(
    val generating: Boolean,
    val reason: String? = null,
)

data class ThreadGeneratingTransition(
    val wasGenerating: Boolean,
    val isGenerating: Boolean,
    val completedTurn: Boolean,
    val wasReset: Boolean,
)

fun isTurnCompletionTransition(
    event: ThreadGeneratingEvent,
    wasGenerating: Boolean,
): Boolean = wasGenerating && !event.generating && event.reason != "reset"

fun applyThreadGeneratingEvent(
    wasGenerating: Boolean,
    event: ThreadGeneratingEvent,
    onTurnComplete: (() -> Unit)? = null,
    onReset: (() -> Unit)? = null,
): ThreadGeneratingTransition {
    if (event.reason == "reset") {
        onReset?.invoke()
        return ThreadGeneratingTransition(
            wasGenerating = wasGenerating,
            isGenerating = event.generating,
            completedTurn = false,
            wasReset = true,
        )
    }
    val completedTurn = isTurnCompletionTransition(event, wasGenerating)
    if (completedTurn) {
        onTurnComplete?.invoke()
    }
    return ThreadGeneratingTransition(
        wasGenerating = wasGenerating,
        isGenerating = event.generating,
        completedTurn = completedTurn,
        wasReset = false,
    )
}

data class PendingReplacementRecord(
    val replacedId: String,
    val replacementId: String,
    val slotId: String? = null,
    val createdAtMs: Long,
)

data class VanishAlertEvent(
    val threadId: String?,
    val messageId: String,
    val sendKey: String,
    val lastWrittenAtMs: Long,
    val snapshotRequestedAtMs: Long,
    val detectedAtMs: Long,
)

/**
 * Adapter bridging any immutable UI/domain message model to [ThreadStateLedger].
 */
interface LedgerMessageAdapter<T> {
    fun idOf(item: T): String
    fun optimisticIdOf(item: T): String?
    fun roleOf(item: T): String
    fun depthOf(item: T): Int? = null
    fun slotIdOf(item: T): String? = null
    fun withOptimisticId(item: T, optimisticId: String?): T
    fun promoteServerId(localItem: T, serverItem: T): T
}

/**
 * Concrete lightweight record for standalone unit testing and non-UI callers.
 */
data class LedgerRecord(
    val id: String,
    val role: String,
    val content: String,
    val optimisticId: String? = null,
    val depth: Int? = null,
    val slotId: String? = null,
) {
    val sendKey: String
        get() = resolveSendKey(messageId = id, optimisticId = optimisticId)
}

object LedgerRecordAdapter : LedgerMessageAdapter<LedgerRecord> {
    override fun idOf(item: LedgerRecord): String = item.id
    override fun optimisticIdOf(item: LedgerRecord): String? = item.optimisticId
    override fun roleOf(item: LedgerRecord): String = item.role
    override fun depthOf(item: LedgerRecord): Int? = item.depth
    override fun slotIdOf(item: LedgerRecord): String? = item.slotId
    override fun withOptimisticId(item: LedgerRecord, optimisticId: String?): LedgerRecord =
        if (item.optimisticId == optimisticId) item else item.copy(optimisticId = optimisticId)

    override fun promoteServerId(localItem: LedgerRecord, serverItem: LedgerRecord): LedgerRecord =
        localItem.copy(
            id = serverItem.id,
            optimisticId = localItem.optimisticId ?: serverItem.optimisticId ?: localItem.id,
        )
}

/**
 * Coroutine-safe per-conversation state ledger protecting against out-of-order HTTP snapshots,
 * optimistic message flicker, silent message vanishing, and stale-write clobbering.
 */
class ThreadStateLedger(
    private val maxEntries: Int = LEDGER_MAX_ENTRIES,
    private val vanishGuardWindowMs: Long = VANISH_GUARD_WINDOW_MS,
    private val pendingReplacementTtlMs: Long = PENDING_REPLACEMENT_TTL_MS,
) {
    private val lock = Any()
    private val liveWrittenAt = BoundedMap<String, Long>(maxEntries)
    private val tombstones = BoundedMap<String, Long>(maxEntries)
    private val pathDropped = BoundedMap<String, Long>(maxEntries)
    private val pendingReplacements = BoundedMap<String, PendingReplacementRecord>(maxEntries)
    private val entryFences = BoundedMap<String, Long>(maxEntries)

    fun setEntryFence(threadId: String, nowMs: Long) {
        synchronized(lock) {
            entryFences.set(threadId, nowMs)
        }
    }

    fun getEntryFence(threadId: String): Long? =
        synchronized(lock) { entryFences.get(threadId) }

    fun clearEntryFence(threadId: String) {
        synchronized(lock) {
            entryFences.delete(threadId)
        }
    }

    fun markLiveWrite(id: String, nowMs: Long) {
        if (id.isBlank()) return
        synchronized(lock) {
            liveWrittenAt.set(id, nowMs)
        }
    }

    fun getLiveWrittenAt(id: String): Long? =
        synchronized(lock) { liveWrittenAt.get(id) }

    fun markTombstone(id: String, nowMs: Long) {
        if (id.isBlank()) return
        synchronized(lock) {
            tombstones.set(id, nowMs)
        }
    }

    fun isTombstoned(id: String): Boolean =
        synchronized(lock) { tombstones.has(id) }

    fun markPathDropped(id: String, nowMs: Long) {
        if (id.isBlank()) return
        synchronized(lock) {
            pathDropped.set(id, nowMs)
        }
    }

    fun isPathDropped(id: String): Boolean =
        synchronized(lock) { pathDropped.has(id) }

    fun recordPendingReplacement(record: PendingReplacementRecord) {
        synchronized(lock) {
            pendingReplacements.set(record.replacedId, record)
        }
    }

    fun getPendingReplacement(replacedId: String): PendingReplacementRecord? =
        synchronized(lock) { pendingReplacements.get(replacedId) }

    fun pruneExpiredReplacements(nowMs: Long) {
        synchronized(lock) {
            for ((key, rec) in pendingReplacements.entries()) {
                if (nowMs - rec.createdAtMs > pendingReplacementTtlMs) {
                    pendingReplacements.delete(key)
                }
            }
        }
    }

    fun resetAll() {
        synchronized(lock) {
            liveWrittenAt.clear()
            tombstones.clear()
            pathDropped.clear()
            pendingReplacements.clear()
            entryFences.clear()
        }
    }

    /**
     * 4-stage single-entry merge gate (L-01):
     * - Stage 0: ignore if tombstoned or pathDropped.
     * - Stage 1: exact `id` match (preserves existing `optimisticId`).
     * - Stage 2: `sendKey` / `optimisticId` match (upgrades optimistic placeholder to server id
     *   while preserving `optimisticId` for zero Compose flicker).
     * - Stage 3: legacy `(depth, role)` match against an optimistic placeholder.
     * - Stage 4: `slotId` replacement (marks previous id as `pathDropped` and records pending replacement).
     * - Fallback: append and mark live write.
     */
    fun <T> mergeMessageIntoThread(
        prev: List<T>,
        incoming: T,
        nowMs: Long,
        adapter: LedgerMessageAdapter<T>,
    ): List<T> = synchronized(lock) {
        val incomingId = adapter.idOf(incoming)
        if (tombstones.has(incomingId) || pathDropped.has(incomingId)) {
            return@synchronized prev
        }

        val incomingOptId = adapter.optimisticIdOf(incoming)?.trim()?.takeIf { it.isNotEmpty() }
        val incomingSendKey = resolveSendKey(incomingId, incomingOptId)

        // Stage 1: exact id match
        val exactIdx = prev.indexOfFirst { adapter.idOf(it) == incomingId }
        if (exactIdx >= 0) {
            val existing = prev[exactIdx]
            val stableOpt = adapter.optimisticIdOf(existing)?.takeIf { it.isNotBlank() } ?: incomingOptId
            val merged = adapter.withOptimisticId(incoming, stableOpt)
            markLiveWriteLocked(incomingId, stableOpt, nowMs)
            return@synchronized prev.toMutableList().apply { set(exactIdx, merged) }
        }

        // Stage 2: sendKey / optimisticId match
        val sendKeyIdx = prev.indexOfFirst { item ->
            val itemId = adapter.idOf(item)
            val itemOpt = adapter.optimisticIdOf(item)
            val itemSendKey = resolveSendKey(itemId, itemOpt)
            itemSendKey == incomingSendKey ||
                (incomingOptId != null && (itemId == incomingOptId || itemOpt == incomingOptId)) ||
                (itemOpt != null && itemOpt == incomingId)
        }
        if (sendKeyIdx >= 0) {
            val existing = prev[sendKeyIdx]
            val existingId = adapter.idOf(existing)
            val stableOpt = adapter.optimisticIdOf(existing)?.takeIf { it.isNotBlank() }
                ?: incomingOptId
                ?: existingId.takeIf { isOptimisticId(it) }
            val merged = adapter.withOptimisticId(incoming, stableOpt)
            markLiveWriteLocked(incomingId, stableOpt, nowMs)
            if (existingId != incomingId) {
                liveWrittenAt.set(existingId, nowMs)
            }
            return@synchronized prev.toMutableList().apply { set(sendKeyIdx, merged) }
        }

        // Stage 3: legacy (depth, role) match against an optimistic placeholder
        val incomingDepth = adapter.depthOf(incoming)
        val incomingRole = adapter.roleOf(incoming)
        if (incomingDepth != null && !isOptimisticId(incomingId)) {
            val legacyIdx = prev.indexOfFirst { item ->
                val itemId = adapter.idOf(item)
                isOptimisticId(itemId) &&
                    adapter.depthOf(item) == incomingDepth &&
                    adapter.roleOf(item) == incomingRole
            }
            if (legacyIdx >= 0) {
                val existing = prev[legacyIdx]
                val existingId = adapter.idOf(existing)
                val stableOpt = adapter.optimisticIdOf(existing)?.takeIf { it.isNotBlank() } ?: existingId
                val merged = adapter.withOptimisticId(incoming, stableOpt)
                markLiveWriteLocked(incomingId, stableOpt, nowMs)
                liveWrittenAt.set(existingId, nowMs)
                return@synchronized prev.toMutableList().apply { set(legacyIdx, merged) }
            }
        }

        // Stage 4: slotId replacement
        val incomingSlot = adapter.slotIdOf(incoming)?.takeIf { it.isNotBlank() }
        if (incomingSlot != null) {
            val slotIdx = prev.indexOfFirst { item ->
                adapter.slotIdOf(item) == incomingSlot && adapter.idOf(item) != incomingId
            }
            if (slotIdx >= 0) {
                val replaced = prev[slotIdx]
                val replacedId = adapter.idOf(replaced)
                pathDropped.set(replacedId, nowMs)
                pendingReplacements.set(
                    replacedId,
                    PendingReplacementRecord(
                        replacedId = replacedId,
                        replacementId = incomingId,
                        slotId = incomingSlot,
                        createdAtMs = nowMs,
                    ),
                )
                markLiveWriteLocked(incomingId, incomingOptId, nowMs)
                return@synchronized prev.toMutableList().apply { set(slotIdx, incoming) }
            }
        }

        // Fallback: append
        markLiveWriteLocked(incomingId, incomingOptId, nowMs)
        prev + incoming
    }

    /**
     * Removal-With-Proof + In-Place Anchor Reinsertion + VanishGuard (L-02 & L-08).
     */
    fun <T> reconcileSnapshot(
        prev: List<T>,
        snapshot: List<T>,
        requestedAt: Long,
        nowMs: Long,
        adapter: LedgerMessageAdapter<T>,
        threadId: String? = null,
        onVanishAlert: ((VanishAlertEvent) -> Unit)? = null,
    ): List<T> {
        val alerts = mutableListOf<VanishAlertEvent>()
        val result = synchronized(lock) {
            pruneExpiredReplacementsLocked(nowMs)

            // Index previous items by id and sendKey
            val prevById = HashMap<String, T>(prev.size * 2)
            val prevBySendKey = HashMap<String, T>(prev.size * 2)
            for (item in prev) {
                val id = adapter.idOf(item)
                val opt = adapter.optimisticIdOf(item)
                prevById[id] = item
                prevBySendKey[resolveSendKey(id, opt)] = item
                if (!opt.isNullOrBlank()) {
                    prevById[opt] = item
                }
            }

            // 1. Build reconciled list from snapshot, dropping tombstoned/pathDropped IDs
            val reconciled = ArrayList<T>(snapshot.size + prev.size)
            val reconciledIds = HashSet<String>(snapshot.size * 2)
            val reconciledSendKeys = HashSet<String>(snapshot.size * 2)

            for (snapItem in snapshot) {
                val snapId = adapter.idOf(snapItem)
                if (tombstones.has(snapId) || pathDropped.has(snapId)) {
                    continue
                }
                val snapOpt = adapter.optimisticIdOf(snapItem)?.trim()?.takeIf { it.isNotEmpty() }
                val snapSendKey = resolveSendKey(snapId, snapOpt)

                val prevMatch = prevById[snapId]
                    ?: prevBySendKey[snapSendKey]
                    ?: snapOpt?.let { prevById[it] }

                val chosen: T = if (prevMatch != null) {
                    val prevId = adapter.idOf(prevMatch)
                    val prevOpt = adapter.optimisticIdOf(prevMatch)?.takeIf { it.isNotBlank() }
                        ?: snapOpt
                        ?: prevId.takeIf { isOptimisticId(it) && !isOptimisticId(snapId) }
                    val prevWriteAt = maxOf(
                        liveWrittenAt.get(prevId) ?: Long.MIN_VALUE,
                        liveWrittenAt.get(snapId) ?: Long.MIN_VALUE,
                        prevOpt?.let { liveWrittenAt.get(it) } ?: Long.MIN_VALUE,
                    )
                    if (prevWriteAt > requestedAt) {
                        // Local live write is newer than this snapshot request: preserve local content,
                        // promoting server id if local was still optimistic.
                        val promoted = if (isOptimisticId(prevId) && !isOptimisticId(snapId)) {
                            adapter.promoteServerId(prevMatch, snapItem)
                        } else {
                            prevMatch
                        }
                        adapter.withOptimisticId(promoted, prevOpt)
                    } else {
                        adapter.withOptimisticId(snapItem, prevOpt)
                    }
                } else {
                    snapItem
                }

                val chosenId = adapter.idOf(chosen)
                val chosenSendKey = resolveSendKey(chosenId, adapter.optimisticIdOf(chosen))
                if (reconciledIds.add(chosenId)) {
                    reconciledSendKeys.add(chosenSendKey)
                    reconciled.add(chosen)
                }
            }

            // 2. Removal-With-Proof: any prev item missing from snapshot without tombstone/pathDropped
            //    must be reinserted in-place using nearest subsequent anchor (fallback: preceding anchor, else append).
            for (prevIdx in prev.indices) {
                val localItem = prev[prevIdx]
                val localId = adapter.idOf(localItem)
                val localOpt = adapter.optimisticIdOf(localItem)
                val localSendKey = resolveSendKey(localId, localOpt)

                if (reconciledIds.contains(localId) || reconciledSendKeys.contains(localSendKey)) {
                    continue
                }
                if (tombstones.has(localId) || pathDropped.has(localId)) {
                    continue
                }
                if (localOpt != null && (tombstones.has(localOpt) || pathDropped.has(localOpt))) {
                    continue
                }

                // VanishGuard check (10-minute window)
                val writeAt = maxOf(
                    liveWrittenAt.get(localId) ?: Long.MIN_VALUE,
                    localOpt?.let { liveWrittenAt.get(it) } ?: Long.MIN_VALUE,
                ).takeIf { it != Long.MIN_VALUE }

                if (writeAt != null && nowMs >= writeAt && nowMs - writeAt <= vanishGuardWindowMs) {
                    alerts.add(
                        VanishAlertEvent(
                            threadId = threadId,
                            messageId = localId,
                            sendKey = localSendKey,
                            lastWrittenAtMs = writeAt,
                            snapshotRequestedAtMs = requestedAt,
                            detectedAtMs = nowMs,
                        ),
                    )
                }

                // Find first subsequent anchor from prev that exists in reconciled
                var insertAt = -1
                for (nextIdx in (prevIdx + 1) until prev.size) {
                    val anchorItem = prev[nextIdx]
                    val anchorId = adapter.idOf(anchorItem)
                    val anchorSendKey = resolveSendKey(anchorId, adapter.optimisticIdOf(anchorItem))
                    val foundIdx = reconciled.indexOfFirst { r ->
                        val rId = adapter.idOf(r)
                        rId == anchorId || resolveSendKey(rId, adapter.optimisticIdOf(r)) == anchorSendKey
                    }
                    if (foundIdx >= 0) {
                        insertAt = foundIdx
                        break
                    }
                }

                // Fallback: right after nearest preceding anchor
                if (insertAt < 0) {
                    for (beforeIdx in (prevIdx - 1) downTo 0) {
                        val anchorItem = prev[beforeIdx]
                        val anchorId = adapter.idOf(anchorItem)
                        val anchorSendKey = resolveSendKey(anchorId, adapter.optimisticIdOf(anchorItem))
                        val foundIdx = reconciled.indexOfFirst { r ->
                            val rId = adapter.idOf(r)
                            rId == anchorId || resolveSendKey(rId, adapter.optimisticIdOf(r)) == anchorSendKey
                        }
                        if (foundIdx >= 0) {
                            insertAt = foundIdx + 1
                            break
                        }
                    }
                }

                if (insertAt in 0..reconciled.size) {
                    reconciled.add(insertAt, localItem)
                } else {
                    reconciled.add(localItem)
                }
                reconciledIds.add(localId)
                reconciledSendKeys.add(localSendKey)
            }

            reconciled
        }

        if (onVanishAlert != null) {
            for (alert in alerts) {
                onVanishAlert(alert)
            }
        }
        return result
    }

    private fun markLiveWriteLocked(id: String, optId: String?, nowMs: Long) {
        liveWrittenAt.set(id, nowMs)
        if (!optId.isNullOrBlank() && optId != id) {
            liveWrittenAt.set(optId, nowMs)
        }
    }

    private fun pruneExpiredReplacementsLocked(nowMs: Long) {
        for ((key, rec) in pendingReplacements.entries()) {
            if (nowMs - rec.createdAtMs > pendingReplacementTtlMs) {
                pendingReplacements.delete(key)
            }
        }
    }
}
