import FDBCore
import FeatureChat
import Foundation
import Testing

@Suite("ThreadStateLedger (ADR-0017 L-01..L-10)")
struct ThreadStateLedgerTests {
    private func makeItem(
        id: String,
        role: ChatMessageRole = .user,
        content: String = "msg",
        uiID: String? = nil,
        clientSendKey: String? = nil,
        slotID: String? = nil,
        depth: Int? = nil,
        seq: Int64? = nil
    ) -> ChatMessageUIItem {
        ChatMessageUIItem(
            message: ChatMessage(
                id: id,
                conversationID: "conv_1",
                role: role,
                content: content,
                seq: seq
            ),
            uiID: uiID,
            clientSendKey: clientSendKey,
            slotID: slotID,
            depth: depth
        )
    }

    // MARK: - L-01: SendKey & Optimistic Identity

    @Test("L-01: SendKey classifies optimistic IDs and resolves canonical send key priority")
    func sendKeyClassificationAndResolution() {
        for optimistic in [
            "optimistic-1",
            "optimistic_2",
            "opt-3",
            "opt_4",
            "temp-5",
            "temp_6",
            "tmp-7",
            "tmp_8",
            "local-9",
            "local_user_abc",
            "client-10",
            "LOCAL_USER_UPPER",
        ] {
            #expect(SendKey.isOptimisticID(optimistic), "Expected \(optimistic) to be optimistic")
        }

        for serverID in ["42", "msg_991", "uuid-1234", ""] {
            #expect(!SendKey.isOptimisticID(serverID), "Expected \(serverID) not to be optimistic")
        }

        #expect(SendKey.resolve(clientSendKey: "ck-1", optimisticID: "local_1", messageID: "local_2") == "ck-1")
        #expect(SendKey.resolve(clientSendKey: "  ", optimisticID: "local_1", messageID: "42") == "local_1")
        #expect(SendKey.resolve(clientSendKey: nil, optimisticID: nil, messageID: "local_user_1") == "local_user_1")
        #expect(SendKey.resolve(clientSendKey: nil, optimisticID: nil, messageID: "42") == nil)
    }

    // MARK: - L-04: 4-Stage mergeMessageIntoThread

    @MainActor
    @Test("L-01 & L-04: 4-stage merge promotes optimistic ID via sendKey, legacy (depth, role), and slotID replacement")
    func fourStageMergeMessageIntoThread() {
        let ledger = ThreadStateLedger(nowProvider: { 1_000 })

        // Stage 5: append optimistic user message
        let optimistic = makeItem(
            id: "local_user_1",
            role: .user,
            content: "hello",
            uiID: "local_user_1",
            clientSendKey: "send_key_1",
            depth: 1
        )
        var thread = ledger.mergeMessageIntoThread(optimistic, into: [], nowMs: 1_000)
        #expect(thread.count == 1)

        // Stage 2: server echo arrives with authoritative ID & matching clientSendKey -> preserves uiID
        let serverEcho = makeItem(
            id: "srv_101",
            role: .user,
            content: "hello",
            uiID: "srv_101",
            clientSendKey: "send_key_1",
            seq: 1
        )
        thread = ledger.mergeMessageIntoThread(serverEcho, into: thread, nowMs: 1_100)
        #expect(thread.count == 1)
        #expect(thread[0].uiID == "local_user_1")
        #expect(thread[0].message.id == "srv_101")
        #expect(thread[0].clientSendKey == "send_key_1")

        // Stage 1: exact ID update
        let edited = makeItem(id: "srv_101", role: .user, content: "hello updated", seq: 1)
        thread = ledger.mergeMessageIntoThread(edited, into: thread, nowMs: 1_200)
        #expect(thread.count == 1)
        #expect(thread[0].uiID == "local_user_1")
        #expect(thread[0].message.content == "hello updated")

        // Stage 3: legacy (depth, role) match against optimistic placeholder without sendKey
        let legacyOpt = makeItem(id: "temp-2", role: .assistant, content: "partial", uiID: "temp-2", depth: 2)
        thread = ledger.mergeMessageIntoThread(legacyOpt, into: thread, nowMs: 1_300)
        let legacyServer = makeItem(id: "srv_102", role: .assistant, content: "final", depth: 2)
        thread = ledger.mergeMessageIntoThread(legacyServer, into: thread, nowMs: 1_400)
        #expect(thread.count == 2)
        #expect(thread[1].uiID == "temp-2")
        #expect(thread[1].message.id == "srv_102")
        #expect(thread[1].message.content == "final")

        // Stage 4: slotID replacement marks displaced ID as pathDropped + pendingReplacement
        let slotV1 = makeItem(id: "srv_200", role: .assistant, content: "v1", slotID: "slot_a")
        thread = ledger.mergeMessageIntoThread(slotV1, into: thread, nowMs: 1_500)
        let slotV2 = makeItem(id: "srv_201", role: .assistant, content: "v2", slotID: "slot_a")
        thread = ledger.mergeMessageIntoThread(slotV2, into: thread, nowMs: 1_600)
        #expect(thread.count == 3)
        #expect(thread[2].message.id == "srv_201")
        #expect(ledger.isPathDropped("srv_200"))
        #expect(ledger.replacementID(for: "srv_200") == "srv_201")
    }

    // MARK: - L-02, L-03, L-05: Stale Snapshot, Removal-with-Proof & VanishGuard

    @MainActor
    @Test("L-02/L-03/L-05: Stale out-of-order snapshot never regresses live writes and rescues missing messages at anchor with 0% loss")
    func staleSnapshotAndVanishGuardInPlaceAnchorRescue() {
        let nowMs: Int64 = 5_000
        var alerts: [ThreadVanishAlert] = []
        let ledger = ThreadStateLedger(
            vanishGuardWindowMs: 10 * 60 * 1_000,
            nowProvider: { nowMs },
            onVanishAlert: { alerts.append($0) }
        )

        let m1 = makeItem(id: "m1", role: .user, content: "Q1", seq: 1)
        let m2 = makeItem(id: "m2", role: .assistant, content: "A1 live v2", seq: 2)
        let m3 = makeItem(id: "m3", role: .user, content: "Q2 live", uiID: "local_q2", clientSendKey: "ck_q2", seq: 3)
        let m4 = makeItem(id: "m4", role: .assistant, content: "A2", seq: 4)
        let mDeleted = makeItem(id: "m_del", role: .user, content: "deleted", seq: 5)

        var prev: [ChatMessageUIItem] = []
        prev = ledger.mergeMessageIntoThread(m1, into: prev, nowMs: 1_000)
        prev = ledger.mergeMessageIntoThread(m2, into: prev, nowMs: 4_000)
        prev = ledger.mergeMessageIntoThread(m3, into: prev, nowMs: 4_500)
        prev = ledger.mergeMessageIntoThread(m4, into: prev, nowMs: 1_500)
        prev = ledger.mergeMessageIntoThread(mDeleted, into: prev, nowMs: 1_600)
        ledger.markTombstone("m_del")

        // Stale snapshot requested at t=3_000:
        // - has stale m2 content ("A1 old v1") while m2 live write was at t=4_000 (> 3_000)
        // - omits m3 completely (no tombstone/pathDropped proof!)
        // - includes m_del even though m_del was tombstoned
        let staleSnapshot = [
            makeItem(id: "m1", role: .user, content: "Q1", seq: 1),
            makeItem(id: "m2", role: .assistant, content: "A1 old v1", seq: 2),
            makeItem(id: "m4", role: .assistant, content: "A2", seq: 4),
            makeItem(id: "m_del", role: .user, content: "deleted", seq: 5),
        ]

        let reconciled = ledger.reconcileSnapshot(
            prev: prev,
            snapshot: staleSnapshot,
            requestedAtMs: 3_000,
            conversationID: "conv_1",
            nowMs: nowMs
        )

        // Tombstoned m_del is removed; m1, m2, m3, m4 remain in exact original anchor order (0% loss!)
        #expect(reconciled.map(\.message.id) == ["m1", "m2", "m3", "m4"])
        // m2 live write (> requestedAt) MUST NOT regress to "A1 old v1"
        #expect(reconciled[1].message.content == "A1 live v2")
        // m3 was rescued in-place BEFORE anchor m4, and VanishGuard fired an alert
        #expect(reconciled[2].uiID == "local_q2")
        #expect(alerts.count == 1)
        #expect(alerts[0].messageID == "m3")
    }

    @MainActor
    @Test("L-02: Live optimistic message promotes server ID even when liveWriteAt > requestedAtMs")
    func liveOptimisticPromotesServerIDWithoutContentRegression() {
        let ledger = ThreadStateLedger(nowProvider: { 5_000 })
        let opt = makeItem(
            id: "local_user_99",
            role: .user,
            content: "rich local content",
            uiID: "local_user_99",
            clientSendKey: "ck_99"
        )
        let prev = ledger.mergeMessageIntoThread(opt, into: [], nowMs: 4_500)
        let snap = [
            makeItem(id: "srv_99", role: .user, content: "stale snap", clientSendKey: "ck_99", seq: 9),
        ]
        let reconciled = ledger.reconcileSnapshot(
            prev: prev,
            snapshot: snap,
            requestedAtMs: 3_000,
            conversationID: "conv_1",
            nowMs: 5_000
        )
        #expect(reconciled.count == 1)
        #expect(reconciled[0].uiID == "local_user_99")
        #expect(reconciled[0].message.id == "srv_99")
        #expect(reconciled[0].message.content == "rich local content")
    }

    // MARK: - L-06 & L-07: 8-Row Truth Table, Entry Fence & New Chat Handshake

    @Test("L-06 & L-07: Complete 8-row decideSnapshotApplication truth table")
    func decideSnapshotApplicationTruthTable() {
        let expected: [(Bool, Bool, Bool, SnapshotApplicationDecision)] = [
            (true, true, true, .reconcile),
            (true, true, false, .reconcile),
            (true, false, true, .reconcile),
            (true, false, false, .reconcile),
            (false, true, true, .block),
            (false, true, false, .block),
            (false, false, true, .cacheMetadata),
            (false, false, false, .reconcile),
        ]
        for (genuine, handshake, live, decision) in expected {
            #expect(
                ThreadStateLedger.decideSnapshotApplication(
                    isGenuineFetch: genuine,
                    isNewChatHandshake: handshake,
                    hasLiveState: live
                ) == decision
            )
        }
    }

    @MainActor
    @Test("L-06 & L-07: entryFence and isGenuineEntryFetch reject pre-entry and cached snapshots")
    func entryFenceAndHandshakeGuards() {
        let ledger = ThreadStateLedger(nowProvider: { 10_000 })
        let fence = ledger.recordEntryFence(conversationID: "conv_1", atMs: 10_000)
        #expect(fence == 10_000)

        #expect(!ThreadStateLedger.isFreshThreadEntrySnapshot(fetchedAtMs: 9_999, entryFenceMs: fence))
        #expect(!ThreadStateLedger.isFreshThreadEntrySnapshot(fetchedAtMs: 10_000, entryFenceMs: fence))
        #expect(ThreadStateLedger.isFreshThreadEntrySnapshot(fetchedAtMs: 10_001, entryFenceMs: fence))
        #expect(ThreadStateLedger.isFreshThreadEntrySnapshot(fetchedAtMs: 500, entryFenceMs: nil))

        #expect(!ThreadStateLedger.isGenuineEntryFetch(requestedAtMs: 10_500, entryFenceMs: fence, fromCache: true))
        #expect(!ThreadStateLedger.isGenuineEntryFetch(requestedAtMs: 9_500, entryFenceMs: fence, fromCache: false))
        #expect(ThreadStateLedger.isGenuineEntryFetch(requestedAtMs: 10_500, entryFenceMs: fence, fromCache: false))

        ledger.beginNewChatHandshake(conversationID: "conv_new")
        #expect(ledger.isActiveNewChatHandshake(conversationID: "conv_new"))
        #expect(!ledger.isActiveNewChatHandshake(conversationID: "conv_other"))
        ledger.endNewChatHandshake(conversationID: "conv_new")
        #expect(!ledger.isActiveNewChatHandshake(conversationID: "conv_new"))
    }

    // MARK: - L-08: ToolPartCompositeKey

    @Test("L-08: ToolPartCompositeKey isolates identical call_0 IDs across runs, messages, and part indices")
    func toolPartCompositeKeyIsolation() {
        let k1 = ToolPartCompositeKey.build(runID: "run_1", messageID: "msg_1", partIndex: 0, toolCallID: "call_0")
        let k2 = ToolPartCompositeKey.build(runID: "run_1", messageID: "msg_1", partIndex: 1, toolCallID: "call_0")
        let k3 = ToolPartCompositeKey.build(runID: "run_1", messageID: "msg_2", partIndex: 0, toolCallID: "call_0")
        let k4 = ToolPartCompositeKey.build(runID: "run_2", messageID: "msg_1", partIndex: 0, toolCallID: "call_0")

        #expect(Set([k1, k2, k3, k4]).count == 4)
        #expect(k1 == "run_1::msg_1::0::call_0")
    }

    // MARK: - L-09: BoundedOrderedMap FIFO Cap

    @Test("L-09: BoundedOrderedMap enforces FIFO cap at 1000 without evicting on in-place updates")
    func boundedOrderedMapFifoEviction() {
        var map = BoundedOrderedMap<String, Int>(maxEntries: 3)
        map.set("a", value: 1)
        map.set("b", value: 2)
        map.set("c", value: 3)
        // Updating existing key "a" must not evict anything
        map.set("a", value: 10)
        #expect(map.count == 3)
        #expect(map["a"] == 10)

        // Inserting new key "d" evicts oldest key "a"
        map.set("d", value: 4)
        #expect(map.count == 3)
        #expect(map["a"] == nil)
        #expect(map.orderedKeys == ["b", "c", "d"])

        // Verify default constant cap is 1000
        var defaultMap = BoundedOrderedMap<Int, Int>()
        for i in 0..<1_050 {
            defaultMap.set(i, value: i)
        }
        #expect(defaultMap.count == ThreadStateLedgerConstants.maxEntries)
        #expect(defaultMap[0] == nil)
        #expect(defaultMap[49] == nil)
        #expect(defaultMap[50] == 50)
        #expect(defaultMap[1_049] == 1_049)
    }

    // MARK: - L-10: reason == "reset" Silent Sync Gating

    @Test("L-10: reason == reset never triggers turn-completion transition side effects")
    func reasonResetSuppressesCompletionSideEffects() {
        let resetEvent = ThreadRunStatusEvent(isGenerating: false, reason: .reset, runID: "r1")
        let completedEvent = ThreadRunStatusEvent(isGenerating: false, reason: .completed, runID: "r1")
        let stillRunning = ThreadRunStatusEvent(isGenerating: true, reason: .unknown, runID: "r1")

        #expect(!ThreadStateLedger.isTurnCompletionTransition(event: resetEvent, wasGenerating: true))
        #expect(!ThreadStateLedger.isTurnCompletionTransition(event: resetEvent, wasGenerating: false))
        #expect(ThreadStateLedger.isTurnCompletionTransition(event: completedEvent, wasGenerating: true))
        #expect(!ThreadStateLedger.isTurnCompletionTransition(event: completedEvent, wasGenerating: false))
        #expect(!ThreadStateLedger.isTurnCompletionTransition(event: stillRunning, wasGenerating: true))
    }
}
