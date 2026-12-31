package com.fdbase.mobile.feature.chat

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ThreadStateLedgerTest {

    @Test
    fun `L-03 BoundedMap evicts oldest entry FIFO at capacity and does not evict on update`() {
        val map = BoundedMap<String, Int>(maxEntries = 3)
        map.set("k1", 1)
        map.set("k2", 2)
        map.set("k3", 3)

        // Updating existing key must NOT evict k1
        map.set("k2", 20)
        assertEquals(3, map.size)
        assertEquals(1, map.get("k1"))
        assertEquals(20, map.get("k2"))

        // Inserting new key k4 evicts oldest key k1
        map.set("k4", 4)
        assertEquals(3, map.size)
        assertFalse(map.has("k1"))
        assertTrue(map.has("k2"))
        assertTrue(map.has("k3"))
        assertTrue(map.has("k4"))

        // Stress check at default 1000 cap
        val large = BoundedMap<Int, Int>(LEDGER_MAX_ENTRIES)
        for (i in 1..1_250) {
            large.set(i, i)
        }
        assertEquals(LEDGER_MAX_ENTRIES, large.size)
        assertFalse(large.has(250))
        assertTrue(large.has(251))
        assertTrue(large.has(1_250))
    }

    @Test
    fun `L-05 decideSnapshotApplication enforces all 8 rows of the decision matrix`() {
        // Genuine fetch always reconciles
        assertEquals(
            SnapshotDecisionAction.RECONCILE,
            decideSnapshotApplication(SnapshotDecisionInput(isGenuineFetch = true, hasLiveState = false, isNewChatHandshake = false)),
        )
        assertEquals(
            SnapshotDecisionAction.RECONCILE,
            decideSnapshotApplication(SnapshotDecisionInput(isGenuineFetch = true, hasLiveState = true, isNewChatHandshake = false)),
        )
        assertEquals(
            SnapshotDecisionAction.RECONCILE,
            decideSnapshotApplication(SnapshotDecisionInput(isGenuineFetch = true, hasLiveState = false, isNewChatHandshake = true)),
        )
        assertEquals(
            SnapshotDecisionAction.RECONCILE,
            decideSnapshotApplication(SnapshotDecisionInput(isGenuineFetch = true, hasLiveState = true, isNewChatHandshake = true)),
        )

        // Non-genuine + new chat handshake -> BLOCK
        assertEquals(
            SnapshotDecisionAction.BLOCK,
            decideSnapshotApplication(SnapshotDecisionInput(isGenuineFetch = false, hasLiveState = false, isNewChatHandshake = true)),
        )
        assertEquals(
            SnapshotDecisionAction.BLOCK,
            decideSnapshotApplication(SnapshotDecisionInput(isGenuineFetch = false, hasLiveState = true, isNewChatHandshake = true)),
        )

        // Non-genuine + live state -> CACHE_METADATA
        assertEquals(
            SnapshotDecisionAction.CACHE_METADATA,
            decideSnapshotApplication(SnapshotDecisionInput(isGenuineFetch = false, hasLiveState = true, isNewChatHandshake = false)),
        )

        // Non-genuine + empty live state -> RECONCILE
        assertEquals(
            SnapshotDecisionAction.RECONCILE,
            decideSnapshotApplication(SnapshotDecisionInput(isGenuineFetch = false, hasLiveState = false, isNewChatHandshake = false)),
        )
    }

    @Test
    fun `L-04 entryFence rejects stale pre-entry snapshots and accepts post-entry genuine fetches`() {
        val ledger = ThreadStateLedger()
        ledger.setEntryFence("conv_1", nowMs = 5_000L)

        assertFalse(isFreshThreadEntrySnapshot(fetchedAt = 4_999L, entryFence = ledger.getEntryFence("conv_1")))
        assertFalse(isFreshThreadEntrySnapshot(fetchedAt = 5_000L, entryFence = ledger.getEntryFence("conv_1")))
        assertTrue(isFreshThreadEntrySnapshot(fetchedAt = 5_001L, entryFence = ledger.getEntryFence("conv_1")))

        assertFalse(isGenuineEntryFetch(requestedAt = 5_001L, entryFence = 5_000L, fromCache = true))
        assertTrue(isGenuineEntryFetch(requestedAt = 5_001L, entryFence = 5_000L, fromCache = false))
    }

    @Test
    fun `L-06 resolveSendKey and mergeMessageIntoThread preserve SendKey across outbox to server promotion`() {
        val ledger = ThreadStateLedger()
        val optimistic = LedgerRecord(
            id = "outbox_key_1",
            role = "user",
            content = "你好",
            optimisticId = "outbox_key_1",
        )
        assertTrue(isOptimisticId("outbox_key_1"))
        assertTrue(isOptimisticId("optimistic-abc"))
        assertFalse(isOptimisticId("srv_msg_101"))

        val afterLocal = ledger.mergeMessageIntoThread(
            prev = emptyList(),
            incoming = optimistic,
            nowMs = 1_000L,
            adapter = LedgerRecordAdapter,
        )
        assertEquals(1, afterLocal.size)
        assertEquals("outbox_key_1", afterLocal.single().sendKey)

        // Server returns real ID carrying same optimisticId
        val serverMsg = LedgerRecord(
            id = "srv_msg_101",
            role = "user",
            content = "你好",
            optimisticId = "outbox_key_1",
        )
        val afterServer = ledger.mergeMessageIntoThread(
            prev = afterLocal,
            incoming = serverMsg,
            nowMs = 1_200L,
            adapter = LedgerRecordAdapter,
        )
        assertEquals(1, afterServer.size)
        assertEquals("srv_msg_101", afterServer.single().id)
        assertEquals("outbox_key_1", afterServer.single().sendKey)
    }

    @Test
    fun `L-01 stage 3 legacy depth-role match and stage 4 slotId replacement with pathDropped`() {
        val ledger = ThreadStateLedger()
        val opt = LedgerRecord(id = "optimistic-u1", role = "user", content = "Hi", depth = 2)
        val list1 = ledger.mergeMessageIntoThread(emptyList(), opt, 100L, LedgerRecordAdapter)

        // Stage 3: server message matches (depth=2, role=user) without optimisticId
        val srv = LedgerRecord(id = "srv_u1", role = "user", content = "Hi", depth = 2)
        val list2 = ledger.mergeMessageIntoThread(list1, srv, 200L, LedgerRecordAdapter)
        assertEquals(1, list2.size)
        assertEquals("srv_u1", list2.single().id)
        assertEquals("optimistic-u1", list2.single().sendKey)

        // Stage 4: slotId replacement marks old id pathDropped and records pending replacement
        val draftA = LedgerRecord(id = "asst_v1", role = "assistant", content = "v1", slotId = "slot_1")
        val list3 = ledger.mergeMessageIntoThread(list2, draftA, 300L, LedgerRecordAdapter)
        val draftB = LedgerRecord(id = "asst_v2", role = "assistant", content = "v2", slotId = "slot_1")
        val list4 = ledger.mergeMessageIntoThread(list3, draftB, 400L, LedgerRecordAdapter)

        assertEquals(listOf("srv_u1", "asst_v2"), list4.map { it.id })
        assertTrue(ledger.isPathDropped("asst_v1"))
        assertEquals("asst_v2", ledger.getPendingReplacement("asst_v1")?.replacementId)

        // Old pathDropped message cannot resurrect
        val list5 = ledger.mergeMessageIntoThread(list4, draftA, 500L, LedgerRecordAdapter)
        assertEquals(listOf("srv_u1", "asst_v2"), list5.map { it.id })

        // L-10: TTL expiration prunes pending replacement
        ledger.pruneExpiredReplacements(400L + PENDING_REPLACEMENT_TTL_MS + 1L)
        assertNull(ledger.getPendingReplacement("asst_v1"))
    }

    @Test
    fun `L-02 and L-08 reconcileSnapshot preserves local writes, reinserts in-place before anchor, and fires VanishGuard`() {
        val ledger = ThreadStateLedger()
        var state = emptyList<LedgerRecord>()
        val m1 = LedgerRecord(id = "m1", role = "user", content = "Q1")
        val m2Local = LedgerRecord(id = "m2_local", role = "assistant", content = "Local reply")
        val m3 = LedgerRecord(id = "m3", role = "user", content = "Q2")

        state = ledger.mergeMessageIntoThread(state, m1, 1_000L, LedgerRecordAdapter)
        state = ledger.mergeMessageIntoThread(state, m2Local, 2_000L, LedgerRecordAdapter)
        state = ledger.mergeMessageIntoThread(state, m3, 3_000L, LedgerRecordAdapter)

        // Server snapshot omits m2_local without tombstone proof
        val alerts = mutableListOf<VanishAlertEvent>()
        val reconciled = ledger.reconcileSnapshot(
            prev = state,
            snapshot = listOf(m1, m3),
            requestedAt = 2_500L,
            nowMs = 3_500L,
            adapter = LedgerRecordAdapter,
            threadId = "conv_1",
            onVanishAlert = { alerts.add(it) },
        )

        // Reinserted in-place immediately before anchor m3
        assertEquals(listOf("m1", "m2_local", "m3"), reconciled.map { it.id })
        assertEquals(1, alerts.size)
        assertEquals("m2_local", alerts.single().messageId)

        // With explicit tombstone, m2_local IS removed and no VanishGuard fires
        ledger.markTombstone("m2_local", 4_000L)
        alerts.clear()
        val afterDelete = ledger.reconcileSnapshot(
            prev = reconciled,
            snapshot = listOf(m1, m3),
            requestedAt = 4_100L,
            nowMs = 4_200L,
            adapter = LedgerRecordAdapter,
            threadId = "conv_1",
            onVanishAlert = { alerts.add(it) },
        )
        assertEquals(listOf("m1", "m3"), afterDelete.map { it.id })
        assertTrue(alerts.isEmpty())
    }

    @Test
    fun `L-02 20 out-of-order weak-network snapshots never lose or duplicate messages`() {
        val ledger = ThreadStateLedger()
        var state = emptyList<LedgerRecord>()
        var clock = 10_000L

        // Local user + assistant turns written at increasing timestamps
        for (i in 1..10) {
            clock += 100L
            val rec = LedgerRecord(
                id = "msg_$i",
                role = if (i % 2 == 1) "user" else "assistant",
                content = "turn-$i",
            )
            state = ledger.mergeMessageIntoThread(state, rec, clock, LedgerRecordAdapter)
        }

        // Replay 20 out-of-order truncated/stale snapshots (simulating weak mobile network)
        val staleOffsets = listOf(2, 5, 1, 8, 3, 9, 4, 6, 2, 10, 7, 1, 5, 8, 3, 9, 6, 4, 7, 10)
        staleOffsets.forEachIndexed { idx, prefixLen ->
            val snapshot = (1..prefixLen).map { i ->
                LedgerRecord(
                    id = "msg_$i",
                    role = if (i % 2 == 1) "user" else "assistant",
                    content = "turn-$i",
                )
            }
            val requestedAt = 10_000L + (prefixLen * 50L)
            state = ledger.reconcileSnapshot(
                prev = state,
                snapshot = snapshot,
                requestedAt = requestedAt,
                nowMs = clock + idx * 50L,
                adapter = LedgerRecordAdapter,
                threadId = "conv_weak",
            )
            assertEquals(10, state.size, "Snapshot #$idx must not drop local messages")
            assertEquals((1..10).map { "msg_$it" }, state.map { it.id })
        }
    }

    @Test
    fun `L-07 buildToolPartKey isolates DeepSeek call_0 collisions across runs and messages`() {
        val keyRun1Msg1 = buildToolPartKey("run_1", "msg_1", 0, "call_0")
        val keyRun1Msg2 = buildToolPartKey("run_1", "msg_2", 0, "call_0")
        val keyRun2Msg1 = buildToolPartKey("run_2", "msg_1", 0, "call_0")
        val keyRun1Msg1Part1 = buildToolPartKey("run_1", "msg_1", 1, "call_0")

        val allKeys = setOf(keyRun1Msg1, keyRun1Msg2, keyRun2Msg1, keyRun1Msg1Part1)
        assertEquals(4, allKeys.size)
        assertEquals("run_1::msg_1::0::call_0", keyRun1Msg1)
    }

    @Test
    fun `L-09 reason reset never triggers turn completion`() {
        var completedCount = 0
        var resetCount = 0

        val resetTransition = applyThreadGeneratingEvent(
            wasGenerating = true,
            event = ThreadGeneratingEvent(generating = false, reason = "reset"),
            onTurnComplete = { completedCount++ },
            onReset = { resetCount++ },
        )
        assertTrue(resetTransition.wasReset)
        assertFalse(resetTransition.completedTurn)
        assertEquals(0, completedCount)
        assertEquals(1, resetCount)

        val normalDone = applyThreadGeneratingEvent(
            wasGenerating = true,
            event = ThreadGeneratingEvent(generating = false, reason = "completed"),
            onTurnComplete = { completedCount++ },
            onReset = { resetCount++ },
        )
        assertFalse(normalDone.wasReset)
        assertTrue(normalDone.completedTurn)
        assertEquals(1, completedCount)
        assertEquals(1, resetCount)
    }

    @Test
    fun `StreamingTurnBuffer splitClosedMarkdownBlocks keeps open code fences intact`() {
        val md = "First paragraph.\n\n```kotlin\nval a = 1\n\nval b = 2\n```\n\nActive trailing"
        val (closed, active) = StreamingTurnBuffer.splitClosedMarkdownBlocks(md)
        assertEquals(2, closed.size)
        assertEquals("First paragraph.", closed[0])
        assertEquals("```kotlin\nval a = 1\n\nval b = 2\n```", closed[1])
        assertEquals("Active trailing", active)

        val unclosedFence = "Intro.\n\n```python\ndef foo():\n\n    return 1"
        val (closed2, active2) = StreamingTurnBuffer.splitClosedMarkdownBlocks(unclosedFence)
        assertEquals(listOf("Intro."), closed2)
        assertTrue(active2.startsWith("```python"))
    }
}
