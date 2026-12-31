import FDBCore
import Foundation

// MARK: - Constants

/// Canonical constants mirroring `web/src/components/ui/thread-state-ledger.ts` (ADR-0017).
public enum ThreadStateLedgerConstants {
    /// Maximum entries retained in bounded ledger structures before FIFO eviction (L-09).
    public static let maxEntries: Int = 1_000

    /// 10-minute self-healing VanishGuard window (milliseconds).
    public static let vanishGuardWindowMs: Int64 = 10 * 60 * 1_000

    /// Prefix patterns identifying optimistic / client-local message IDs (L-01).
    public static let optimisticIDPrefixes: [String] = [
        "optimistic-",
        "optimistic_",
        "opt-",
        "opt_",
        "temp-",
        "temp_",
        "tmp-",
        "tmp_",
        "local-",
        "local_",
        "client-",
    ]
}

// MARK: - Bounded FIFO Ordered Map & Set (L-09)

/// Insertion-ordered map capped at `maxEntries` with strict FIFO eviction of the oldest key.
/// Updating an existing key mutates its value in-place without evicting any entry.
public struct BoundedOrderedMap<Key: Hashable & Sendable, Value: Sendable>: Sendable {
    public let maxEntries: Int
    private var storage: [Key: Value] = [:]
    private var order: [Key] = []

    public init(maxEntries: Int = ThreadStateLedgerConstants.maxEntries) {
        self.maxEntries = max(1, maxEntries)
    }

    public var count: Int { storage.count }
    public var isEmpty: Bool { storage.isEmpty }
    public var orderedKeys: [Key] { order }

    public subscript(key: Key) -> Value? {
        get { storage[key] }
        set {
            if let value = newValue {
                set(key, value: value)
            } else {
                remove(key)
            }
        }
    }

    public func contains(_ key: Key) -> Bool {
        storage[key] != nil
    }

    public mutating func set(_ key: Key, value: Value) {
        if storage[key] != nil {
            storage[key] = value
            return
        }
        while storage.count >= maxEntries, !order.isEmpty {
            let evicted = order.removeFirst()
            storage.removeValue(forKey: evicted)
        }
        storage[key] = value
        order.append(key)
    }

    @discardableResult
    public mutating func remove(_ key: Key) -> Value? {
        guard let removed = storage.removeValue(forKey: key) else { return nil }
        if let idx = order.firstIndex(of: key) {
            order.remove(at: idx)
        }
        return removed
    }

    public mutating func removeAll() {
        storage.removeAll(keepingCapacity: false)
        order.removeAll(keepingCapacity: false)
    }
}

/// Insertion-ordered set capped at `maxEntries` with strict FIFO eviction (L-09).
public struct BoundedOrderedSet<Element: Hashable & Sendable>: Sendable {
    private var map: BoundedOrderedMap<Element, Bool>

    public init(maxEntries: Int = ThreadStateLedgerConstants.maxEntries) {
        self.map = BoundedOrderedMap(maxEntries: maxEntries)
    }

    public var count: Int { map.count }
    public var isEmpty: Bool { map.isEmpty }
    public var orderedElements: [Element] { map.orderedKeys }

    public func contains(_ element: Element) -> Bool {
        map.contains(element)
    }

    public mutating func insert(_ element: Element) {
        map.set(element, value: true)
    }

    public mutating func remove(_ element: Element) {
        map.remove(element)
    }

    public mutating func removeAll() {
        map.removeAll()
    }
}

// MARK: - SendKey & ToolPartCompositeKey (L-01, L-08)

/// Canonical send-key resolver and optimistic ID classifier (L-01).
public enum SendKey {
    public static func isOptimisticID(_ rawID: String?) -> Bool {
        guard let trimmed = rawID?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return false
        }
        let lowered = trimmed.lowercased()
        return ThreadStateLedgerConstants.optimisticIDPrefixes.contains { lowered.hasPrefix($0) }
    }

    /// Resolves the canonical `clientSendKey` for a message, prioritizing explicit `clientSendKey`,
    /// then `optimisticID`, then an optimistic `messageID`.
    public static func resolve(
        clientSendKey: String?,
        optimisticID: String? = nil,
        messageID: String? = nil
    ) -> String? {
        if let key = nonBlank(clientSendKey) {
            return key
        }
        if let opt = nonBlank(optimisticID) {
            return opt
        }
        if let id = nonBlank(messageID), isOptimisticID(id) {
            return id
        }
        return nil
    }

    private static func nonBlank(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}

/// 4-tuple composite tool part identity (`runID::messageID::partIndex::toolCallID`)
/// preventing cross-step `call_0` collisions across multi-turn agent loops (L-08).
public struct ToolPartCompositeKey: Hashable, Sendable, Equatable, CustomStringConvertible {
    public let runID: String
    public let messageID: String
    public let partIndex: Int
    public let toolCallID: String

    public init(
        runID: String?,
        messageID: String?,
        partIndex: Int?,
        toolCallID: String?
    ) {
        self.runID = runID?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.messageID = messageID?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.partIndex = partIndex ?? -1
        self.toolCallID = toolCallID?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    public var rawValue: String {
        "\(runID)::\(messageID)::\(partIndex)::\(toolCallID)"
    }

    public var description: String { rawValue }

    public static func build(
        runID: String?,
        messageID: String?,
        partIndex: Int?,
        toolCallID: String?
    ) -> String {
        ToolPartCompositeKey(
            runID: runID,
            messageID: messageID,
            partIndex: partIndex,
            toolCallID: toolCallID
        ).rawValue
    }
}

// MARK: - Snapshot Decision & Run Status Transition Models (L-06, L-07, L-10)

/// 3-way routing decision for incoming thread history snapshots (8-row truth table).
public enum SnapshotApplicationDecision: String, Sendable, Equatable, Hashable {
    case reconcile
    case cacheMetadata
    case block
}

/// Structured run-status transition event used to enforce `reason == "reset"` silent-sync gating (L-10).
public struct ThreadRunStatusEvent: Sendable, Equatable, Hashable {
    public enum Reason: String, Sendable, Equatable, Hashable {
        case completed
        case failed
        case aborted
        case reset
        case unknown

        public static func fromWire(_ raw: String?) -> Reason {
            switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            case "completed", "complete", "done":
                return .completed
            case "failed", "error":
                return .failed
            case "aborted", "canceled", "cancelled", "stopped":
                return .aborted
            case "reset":
                return .reset
            default:
                return .unknown
            }
        }
    }

    public let isGenerating: Bool
    public let reason: Reason
    public let runID: String?

    public init(isGenerating: Bool, reason: Reason = .unknown, runID: String? = nil) {
        self.isGenerating = isGenerating
        self.reason = reason
        self.runID = runID
    }
}

/// Telemetry alert emitted when VanishGuard rescues a recently written message missing from a server snapshot.
public struct ThreadVanishAlert: Sendable, Equatable, Hashable {
    public let conversationID: String
    public let messageID: String
    public let role: ChatMessageRole
    public let liveWriteAtMs: Int64
    public let snapshotRequestedAtMs: Int64

    public init(
        conversationID: String,
        messageID: String,
        role: ChatMessageRole,
        liveWriteAtMs: Int64,
        snapshotRequestedAtMs: Int64
    ) {
        self.conversationID = conversationID
        self.messageID = messageID
        self.role = role
        self.liveWriteAtMs = liveWriteAtMs
        self.snapshotRequestedAtMs = snapshotRequestedAtMs
    }
}

// MARK: - ThreadStateLedger (L-01 .. L-10)

/// Native Swift 6 `@MainActor` implementation of FDBase's ADR-0017 `ThreadStateLedger`,
/// semantically isomorphic with `web/src/components/ui/thread-state-ledger.ts`.
///
/// Enforces invariants L-01 through L-10:
/// - **L-01**: Optimistic messages retain stable `uiID` and `clientSendKey` across server ID promotion.
/// - **L-02 / L-03**: Live writes newer than `snapshotRequestedAtMs` never regress under stale snapshots.
/// - **L-04**: 4-stage `mergeMessageIntoThread` (exact ID -> sendKey -> legacy `(depth, role)` -> `slotID` replacement -> append).
/// - **L-05**: Removal requires explicit `tombstone` or `pathDropped` proof; unproved absences are self-healed in-place at their anchor.
/// - **L-06**: `entryFence` rejects stale pre-entry cached snapshots while permitting genuine post-entry fetches.
/// - **L-07**: Active new-chat handshake blocks stale snapshots from overwriting an unconfirmed initial turn.
/// - **L-08**: `ToolPartCompositeKey` isolates multi-step `call_0` tool invocations.
/// - **L-09**: All ledger maps/sets are FIFO-bounded (`maxEntries = 1000`) to prevent unbounded memory growth.
/// - **L-10**: `reason == "reset"` silent syncs never trigger turn-completion side effects (read receipts, notifications, haptics).
@MainActor
public final class ThreadStateLedger {
    public let maxEntries: Int
    public let vanishGuardWindowMs: Int64
    public var nowProvider: @MainActor () -> Int64
    public var onVanishAlert: (@MainActor (ThreadVanishAlert) -> Void)?

    private var tombstones: BoundedOrderedSet<String>
    private var pathDropped: BoundedOrderedSet<String>
    private var pendingReplacements: BoundedOrderedMap<String, String>
    private var liveWriteAtByID: BoundedOrderedMap<String, Int64>
    private var liveWriteAtBySendKey: BoundedOrderedMap<String, Int64>
    private var entryFenceByConversation: BoundedOrderedMap<String, Int64>
    private var cachedMetadataSnapshots: BoundedOrderedMap<String, [ChatMessageUIItem]>
    private var activeNewChatHandshakeConversationID: String?

    public private(set) var vanishAlerts: [ThreadVanishAlert] = []

    public init(
        maxEntries: Int = ThreadStateLedgerConstants.maxEntries,
        vanishGuardWindowMs: Int64 = ThreadStateLedgerConstants.vanishGuardWindowMs,
        nowProvider: @escaping @MainActor () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000.0) },
        onVanishAlert: (@MainActor (ThreadVanishAlert) -> Void)? = nil
    ) {
        self.maxEntries = max(1, maxEntries)
        self.vanishGuardWindowMs = max(0, vanishGuardWindowMs)
        self.nowProvider = nowProvider
        self.onVanishAlert = onVanishAlert
        self.tombstones = BoundedOrderedSet(maxEntries: self.maxEntries)
        self.pathDropped = BoundedOrderedSet(maxEntries: self.maxEntries)
        self.pendingReplacements = BoundedOrderedMap(maxEntries: self.maxEntries)
        self.liveWriteAtByID = BoundedOrderedMap(maxEntries: self.maxEntries)
        self.liveWriteAtBySendKey = BoundedOrderedMap(maxEntries: self.maxEntries)
        self.entryFenceByConversation = BoundedOrderedMap(maxEntries: self.maxEntries)
        self.cachedMetadataSnapshots = BoundedOrderedMap(maxEntries: self.maxEntries)
    }

    // MARK: - Pure Decision Tables (L-06, L-07, L-10)

    /// 8-row truth table deciding how an incoming snapshot should be applied to the thread.
    ///
    /// | isGenuineFetch | isNewChatHandshake | hasLiveState | Decision        |
    /// | -------------- | ------------------ | ------------ | --------------- |
    /// | true           | *                  | *            | `.reconcile`    |
    /// | false          | true               | *            | `.block`        |
    /// | false          | false              | true         | `.cacheMetadata`|
    /// | false          | false              | false        | `.reconcile`    |
    nonisolated public static func decideSnapshotApplication(
        isGenuineFetch: Bool,
        isNewChatHandshake: Bool,
        hasLiveState: Bool
    ) -> SnapshotApplicationDecision {
        if isGenuineFetch {
            return .reconcile
        }
        if isNewChatHandshake {
            return .block
        }
        if hasLiveState {
            return .cacheMetadata
        }
        return .reconcile
    }

    /// Returns `true` when `fetchedAtMs` strictly post-dates `entryFenceMs` (or no fence is set).
    nonisolated public static func isFreshThreadEntrySnapshot(
        fetchedAtMs: Int64,
        entryFenceMs: Int64?
    ) -> Bool {
        guard let entryFenceMs else { return true }
        return fetchedAtMs > entryFenceMs
    }

    /// A fetch is genuine iff it did not come from local cache AND its request timestamp post-dates `entryFenceMs`.
    nonisolated public static func isGenuineEntryFetch(
        requestedAtMs: Int64,
        entryFenceMs: Int64?,
        fromCache: Bool
    ) -> Bool {
        !fromCache && isFreshThreadEntrySnapshot(fetchedAtMs: requestedAtMs, entryFenceMs: entryFenceMs)
    }

    /// L-10: Turn completion side effects fire ONLY when transitioning from generating -> idle
    /// AND `event.reason != .reset`.
    nonisolated public static func isTurnCompletionTransition(
        event: ThreadRunStatusEvent,
        wasGenerating: Bool
    ) -> Bool {
        wasGenerating && !event.isGenerating && event.reason != .reset
    }

    // MARK: - Entry Fence & Handshake (L-06, L-07)

    @discardableResult
    public func recordEntryFence(conversationID: String, atMs: Int64? = nil) -> Int64 {
        let ts = atMs ?? nowProvider()
        entryFenceByConversation.set(conversationID, value: ts)
        return ts
    }

    public func entryFence(for conversationID: String) -> Int64? {
        entryFenceByConversation[conversationID]
    }

    public func beginNewChatHandshake(conversationID: String) {
        activeNewChatHandshakeConversationID = conversationID
    }

    public func endNewChatHandshake(conversationID: String? = nil) {
        guard let active = activeNewChatHandshakeConversationID else { return }
        if conversationID == nil || conversationID == active {
            activeNewChatHandshakeConversationID = nil
        }
    }

    public func isActiveNewChatHandshake(conversationID: String) -> Bool {
        activeNewChatHandshakeConversationID == conversationID
    }

    public func cacheMetadataSnapshot(_ snapshot: [ChatMessageUIItem], for conversationID: String) {
        cachedMetadataSnapshots.set(conversationID, value: snapshot)
    }

    public func cachedMetadataSnapshot(for conversationID: String) -> [ChatMessageUIItem]? {
        cachedMetadataSnapshots[conversationID]
    }

    // MARK: - Proof & Live Write Tracking (L-02, L-03, L-05)

    public func markLiveWrite(
        messageID: String,
        sendKey: String? = nil,
        atMs: Int64? = nil
    ) {
        let ts = atMs ?? nowProvider()
        if !messageID.isEmpty {
            let existing = liveWriteAtByID[messageID] ?? Int64.min
            liveWriteAtByID.set(messageID, value: max(existing, ts))
        }
        if let resolved = SendKey.resolve(clientSendKey: sendKey, messageID: messageID) {
            let existing = liveWriteAtBySendKey[resolved] ?? Int64.min
            liveWriteAtBySendKey.set(resolved, value: max(existing, ts))
        }
    }

    public func markTombstone(_ messageID: String) {
        guard !messageID.isEmpty else { return }
        tombstones.insert(messageID)
    }

    public func markPathDropped(_ messageID: String, replacedBy newID: String? = nil) {
        guard !messageID.isEmpty else { return }
        pathDropped.insert(messageID)
        if let newID, !newID.isEmpty {
            pendingReplacements.set(messageID, value: newID)
        }
    }

    public func isTombstoned(_ messageID: String) -> Bool {
        tombstones.contains(messageID)
    }

    public func isPathDropped(_ messageID: String) -> Bool {
        pathDropped.contains(messageID)
    }

    public func replacementID(for oldMessageID: String) -> String? {
        pendingReplacements[oldMessageID]
    }

    public func liveWriteTimestamp(for item: ChatMessageUIItem) -> Int64? {
        let byID = liveWriteAtByID[item.message.id]
        let byUIID = liveWriteAtByID[item.uiID]
        let sendKey = SendKey.resolve(
            clientSendKey: item.clientSendKey,
            optimisticID: item.uiID,
            messageID: item.message.id
        )
        let byKey = sendKey.flatMap { liveWriteAtBySendKey[$0] }
        let candidates = [byID, byUIID, byKey].compactMap { $0 }
        return candidates.max()
    }

    public var trackedLiveWriteIDCount: Int { liveWriteAtByID.count }
    public var trackedTombstoneCount: Int { tombstones.count }

    // MARK: - 4-Stage Message Merge (L-01, L-04)

    /// Merges an incoming live or authoritative message into `prev` using the canonical 4-stage pipeline:
    /// 1. Exact `message.id` match
    /// 2. `clientSendKey` / `optimisticID` match (preserving stable `uiID` and `clientSendKey`)
    /// 3. Legacy `(depth, role)` match against an optimistic placeholder
    /// 4. `slotID` replacement (marking replaced message as `pathDropped` + `pendingReplacements`)
    /// Otherwise appends to the tail.
    public func mergeMessageIntoThread(
        _ incoming: ChatMessageUIItem,
        into prev: [ChatMessageUIItem],
        nowMs: Int64? = nil
    ) -> [ChatMessageUIItem] {
        let writeTs = nowMs ?? nowProvider()
        let incomingSendKey = SendKey.resolve(
            clientSendKey: incoming.clientSendKey,
            optimisticID: SendKey.isOptimisticID(incoming.uiID) ? incoming.uiID : nil,
            messageID: incoming.message.id
        )

        var result = prev

        // Stage 1: Exact server/message ID match
        if let idx = result.firstIndex(where: { $0.message.id == incoming.message.id }) {
            let existing = result[idx]
            let merged = Self.promote(
                existing: existing,
                incoming: incoming,
                resolvedSendKey: incomingSendKey ?? existing.clientSendKey
            )
            result[idx] = merged
            markLiveWrite(messageID: merged.message.id, sendKey: merged.clientSendKey, atMs: writeTs)
            if merged.uiID != merged.message.id {
                markLiveWrite(messageID: merged.uiID, sendKey: merged.clientSendKey, atMs: writeTs)
            }
            return result
        }

        // Stage 2: clientSendKey / optimisticID match (L-01 stable identity promotion)
        if let key = incomingSendKey,
           let idx = result.firstIndex(where: { existing in
               let existingKey = SendKey.resolve(
                   clientSendKey: existing.clientSendKey,
                   optimisticID: SendKey.isOptimisticID(existing.uiID) ? existing.uiID : nil,
                   messageID: existing.message.id
               )
               return existingKey == key || existing.uiID == key || existing.message.id == key
           }) {
            let existing = result[idx]
            let merged = Self.promote(
                existing: existing,
                incoming: incoming,
                resolvedSendKey: key
            )
            result[idx] = merged
            markLiveWrite(messageID: merged.message.id, sendKey: key, atMs: writeTs)
            markLiveWrite(messageID: existing.message.id, sendKey: key, atMs: writeTs)
            return result
        }

        // Stage 3: Legacy `(depth, role)` match against an optimistic placeholder
        if let incomingDepth = incoming.depth,
           let idx = result.firstIndex(where: { existing in
               existing.depth == incomingDepth
                   && existing.message.role == incoming.message.role
                   && (SendKey.isOptimisticID(existing.message.id) || SendKey.isOptimisticID(existing.uiID))
           }) {
            let existing = result[idx]
            let preservedKey = incomingSendKey ?? SendKey.resolve(
                clientSendKey: existing.clientSendKey,
                optimisticID: existing.uiID,
                messageID: existing.message.id
            )
            let merged = Self.promote(
                existing: existing,
                incoming: incoming,
                resolvedSendKey: preservedKey
            )
            result[idx] = merged
            markLiveWrite(messageID: merged.message.id, sendKey: preservedKey, atMs: writeTs)
            return result
        }

        // Stage 4: `slotID` replacement (marks displaced ID as pathDropped + pendingReplacement)
        if let incomingSlot = incoming.slotID,
           !incomingSlot.isEmpty,
           let idx = result.firstIndex(where: { $0.slotID == incomingSlot && $0.message.id != incoming.message.id }) {
            let displaced = result[idx]
            markPathDropped(displaced.message.id, replacedBy: incoming.message.id)
            let merged = ChatMessageUIItem(
                message: incoming.message,
                inlineToneIR: incoming.inlineToneIR ?? displaced.inlineToneIR,
                uiID: incoming.uiID,
                markdownBlocks: incoming.markdownBlocks,
                validatedToneIR: incoming.validatedToneIR ?? displaced.validatedToneIR,
                isPendingOfflineOutbox: incoming.isPendingOfflineOutbox,
                outboxIdempotencyKey: incoming.outboxIdempotencyKey,
                clientSendKey: incomingSendKey,
                slotID: incomingSlot,
                depth: incoming.depth ?? displaced.depth
            )
            result[idx] = merged
            markLiveWrite(messageID: merged.message.id, sendKey: incomingSendKey, atMs: writeTs)
            return result
        }

        // Stage 5: Append new message
        let appended = ChatMessageUIItem(
            message: incoming.message,
            inlineToneIR: incoming.inlineToneIR,
            uiID: incoming.uiID,
            markdownBlocks: incoming.markdownBlocks,
            validatedToneIR: incoming.validatedToneIR,
            isPendingOfflineOutbox: incoming.isPendingOfflineOutbox,
            outboxIdempotencyKey: incoming.outboxIdempotencyKey,
            clientSendKey: incomingSendKey,
            slotID: incoming.slotID,
            depth: incoming.depth
        )
        result.append(appended)
        markLiveWrite(messageID: appended.message.id, sendKey: incomingSendKey, atMs: writeTs)
        return result
    }

    // MARK: - Snapshot Reconciliation & VanishGuard (L-02, L-03, L-05)

    /// Reconciles an incoming server `snapshot` (whose request started at `requestedAtMs`)
    /// against current local state `prev`.
    ///
    /// Guarantees:
    /// 1. Entries with explicit `tombstone` or `pathDropped` proof are filtered out.
    /// 2. Live writes with `liveWriteAt > requestedAtMs` never regress to stale snapshot content,
    ///    while still promoting optimistic IDs to authoritative server IDs and preserving `uiID`/`clientSendKey`.
    /// 3. Any local message in `prev` absent from `snapshot` without `tombstone`/`pathDropped` proof
    ///    is re-inserted in-place at its anchor (before the first subsequent surviving anchor in `prev`,
    ///    falling back to right after the nearest preceding anchor, else appended) and emits a
    ///    `ThreadVanishAlert` if within `vanishGuardWindowMs`.
    public func reconcileSnapshot(
        prev: [ChatMessageUIItem],
        snapshot: [ChatMessageUIItem],
        requestedAtMs: Int64,
        conversationID: String,
        nowMs: Int64? = nil
    ) -> [ChatMessageUIItem] {
        let currentNowMs = nowMs ?? nowProvider()

        // Index `prev` by message.id and resolved sendKey for O(1) lookup.
        var prevByID: [String: ChatMessageUIItem] = [:]
        var prevBySendKey: [String: ChatMessageUIItem] = [:]
        for item in prev {
            prevByID[item.message.id] = item
            if let key = SendKey.resolve(
                clientSendKey: item.clientSendKey,
                optimisticID: SendKey.isOptimisticID(item.uiID) ? item.uiID : nil,
                messageID: item.message.id
            ) {
                prevBySendKey[key] = item
            }
        }

        // Step 1: Build base list from snapshot, filtering out tombstoned / pathDropped entries
        // and protecting newer live writes against stale snapshot regression.
        var reconciled: [ChatMessageUIItem] = []
        var representedPrevIDs: Set<String> = []
        var representedPrevSendKeys: Set<String> = []

        for snapItem in snapshot {
            if isTombstoned(snapItem.message.id) || isPathDropped(snapItem.message.id) {
                continue
            }

            let snapKey = SendKey.resolve(
                clientSendKey: snapItem.clientSendKey,
                optimisticID: SendKey.isOptimisticID(snapItem.uiID) ? snapItem.uiID : nil,
                messageID: snapItem.message.id
            )
            let matchedPrev = prevByID[snapItem.message.id]
                ?? snapKey.flatMap { prevBySendKey[$0] }

            if let existing = matchedPrev {
                representedPrevIDs.insert(existing.message.id)
                if let existingKey = SendKey.resolve(
                    clientSendKey: existing.clientSendKey,
                    optimisticID: SendKey.isOptimisticID(existing.uiID) ? existing.uiID : nil,
                    messageID: existing.message.id
                ) {
                    representedPrevSendKeys.insert(existingKey)
                }

                let liveWriteAt = liveWriteTimestamp(for: existing)
                let isLiveNewerThanRequest = (liveWriteAt ?? Int64.min) > requestedAtMs

                if isLiveNewerThanRequest {
                    // Never regress live content, but promote optimistic ID -> server ID if applicable.
                    let promotedMessage: ChatMessage
                    if SendKey.isOptimisticID(existing.message.id) && !SendKey.isOptimisticID(snapItem.message.id) {
                        promotedMessage = ChatMessage(
                            id: snapItem.message.id,
                            conversationID: existing.message.conversationID.isEmpty
                                ? snapItem.message.conversationID
                                : existing.message.conversationID,
                            role: existing.message.role,
                            content: existing.message.content,
                            thinking: existing.message.thinking ?? snapItem.message.thinking,
                            toolCalls: existing.message.toolCalls.isEmpty ? snapItem.message.toolCalls : existing.message.toolCalls,
                            createdAt: existing.message.createdAt ?? snapItem.message.createdAt,
                            runID: existing.message.runID ?? snapItem.message.runID,
                            isStreaming: existing.message.isStreaming,
                            seq: existing.message.seq ?? snapItem.message.seq
                        )
                    } else {
                        promotedMessage = existing.message
                    }
                    let preservedKey = snapKey ?? existing.clientSendKey ?? SendKey.resolve(
                        clientSendKey: existing.clientSendKey,
                        optimisticID: existing.uiID,
                        messageID: existing.message.id
                    )
                    reconciled.append(
                        ChatMessageUIItem(
                            message: promotedMessage,
                            inlineToneIR: existing.inlineToneIR ?? snapItem.inlineToneIR,
                            uiID: existing.uiID,
                            markdownBlocks: existing.markdownBlocks,
                            validatedToneIR: existing.validatedToneIR ?? snapItem.validatedToneIR,
                            isPendingOfflineOutbox: existing.isPendingOfflineOutbox,
                            outboxIdempotencyKey: existing.outboxIdempotencyKey,
                            clientSendKey: preservedKey,
                            slotID: existing.slotID ?? snapItem.slotID,
                            depth: existing.depth ?? snapItem.depth
                        )
                    )
                } else {
                    // Snapshot is authoritative; preserve stable uiID & clientSendKey & inlineToneIR.
                    let preservedKey = snapKey ?? existing.clientSendKey
                    reconciled.append(
                        ChatMessageUIItem(
                            message: snapItem.message,
                            inlineToneIR: snapItem.inlineToneIR ?? existing.inlineToneIR,
                            uiID: existing.uiID,
                            markdownBlocks: snapItem.markdownBlocks,
                            validatedToneIR: snapItem.validatedToneIR ?? existing.validatedToneIR,
                            isPendingOfflineOutbox: false,
                            outboxIdempotencyKey: nil,
                            clientSendKey: preservedKey,
                            slotID: snapItem.slotID ?? existing.slotID,
                            depth: snapItem.depth ?? existing.depth
                        )
                    )
                }
            } else {
                reconciled.append(snapItem)
            }
        }

        // Step 2: Removal-with-Proof & VanishGuard in-place anchor re-insertion (L-05)
        for (prevIndex, prevItem) in prev.enumerated() {
            if representedPrevIDs.contains(prevItem.message.id) {
                continue
            }
            let prevKey = SendKey.resolve(
                clientSendKey: prevItem.clientSendKey,
                optimisticID: SendKey.isOptimisticID(prevItem.uiID) ? prevItem.uiID : nil,
                messageID: prevItem.message.id
            )
            if let prevKey, representedPrevSendKeys.contains(prevKey) {
                continue
            }

            // Explicit proof allows removal.
            if isTombstoned(prevItem.message.id) || isPathDropped(prevItem.message.id) {
                continue
            }

            // No removal proof -> rescue in-place at its anchor!
            let insertionIndex = findAnchorInsertionIndex(
                forPrevIndex: prevIndex,
                prev: prev,
                reconciled: reconciled
            )
            reconciled.insert(prevItem, at: insertionIndex)

            if let writeAt = liveWriteTimestamp(for: prevItem),
               currentNowMs - writeAt <= vanishGuardWindowMs {
                let alert = ThreadVanishAlert(
                    conversationID: conversationID,
                    messageID: prevItem.message.id,
                    role: prevItem.message.role,
                    liveWriteAtMs: writeAt,
                    snapshotRequestedAtMs: requestedAtMs
                )
                vanishAlerts.append(alert)
                onVanishAlert?(alert)
            }
        }

        return reconciled
    }

    public func resetAll() {
        tombstones.removeAll()
        pathDropped.removeAll()
        pendingReplacements.removeAll()
        liveWriteAtByID.removeAll()
        liveWriteAtBySendKey.removeAll()
        entryFenceByConversation.removeAll()
        cachedMetadataSnapshots.removeAll()
        activeNewChatHandshakeConversationID = nil
        vanishAlerts.removeAll()
    }

    // MARK: - Private Helpers

    private static func promote(
        existing: ChatMessageUIItem,
        incoming: ChatMessageUIItem,
        resolvedSendKey: String?
    ) -> ChatMessageUIItem {
        ChatMessageUIItem(
            message: incoming.message,
            inlineToneIR: incoming.inlineToneIR ?? existing.inlineToneIR,
            uiID: existing.uiID,
            markdownBlocks: incoming.markdownBlocks.isEmpty ? existing.markdownBlocks : incoming.markdownBlocks,
            validatedToneIR: incoming.validatedToneIR ?? existing.validatedToneIR,
            isPendingOfflineOutbox: incoming.isPendingOfflineOutbox,
            outboxIdempotencyKey: incoming.outboxIdempotencyKey,
            clientSendKey: resolvedSendKey ?? existing.clientSendKey,
            slotID: incoming.slotID ?? existing.slotID,
            depth: incoming.depth ?? existing.depth
        )
    }

    private func findAnchorInsertionIndex(
        forPrevIndex prevIndex: Int,
        prev: [ChatMessageUIItem],
        reconciled: [ChatMessageUIItem]
    ) -> Int {
        // 1. Insert right before the first subsequent surviving anchor in `prev`.
        if prevIndex + 1 < prev.count {
            for nextIdx in (prevIndex + 1)..<prev.count {
                let anchor = prev[nextIdx]
                if let pos = reconciled.firstIndex(where: { matchesAnchor($0, anchor) }) {
                    return pos
                }
            }
        }

        // 2. Fallback: insert right after the nearest preceding surviving anchor in `prev`.
        if prevIndex > 0 {
            for backIdx in stride(from: prevIndex - 1, through: 0, by: -1) {
                let anchor = prev[backIdx]
                if let pos = reconciled.firstIndex(where: { matchesAnchor($0, anchor) }) {
                    return pos + 1
                }
            }
        }

        // 3. Final fallback: append to tail.
        return reconciled.endIndex
    }

    private func matchesAnchor(_ candidate: ChatMessageUIItem, _ anchor: ChatMessageUIItem) -> Bool {
        if candidate.message.id == anchor.message.id || candidate.uiID == anchor.uiID {
            return true
        }
        if let candKey = candidate.clientSendKey,
           let anchorKey = anchor.clientSendKey,
           candKey == anchorKey {
            return true
        }
        return false
    }
}
