import FDBCore
import Foundation
import ToneIR
import ToneUI

/// Isolated `@Observable` state container for a single active assistant streaming turn.
///
/// Decouples 120Hz (`8.33ms`) token delta ingestion from `ChatViewModel.messages` so historical
/// chat bubbles experience zero array copies or SwiftUI diff passes while tokens stream in, and
/// closed upstream Markdown blocks freeze permanently in `O(1)/token` via `StreamingMarkdownAccumulator`.
///
/// Upgraded for ADR-0017 PR-12A:
/// - 4-tuple `ToolPartCompositeKey` (`runID::messageID::partIndex::toolCallID`) eliminates cross-step `call_0` collisions (L-08).
/// - Hosts `pendingClarification`, `pendingApprovalPreview` (What-If preview), and `steerQueue` (`steer.queued` / `steer.folded`).
@Observable
@MainActor
public final class StreamingTurnBuffer {
    public static let defaultCoalesceNanoseconds: UInt64 = 8_333_333 // 120Hz ProMotion frame budget (8.33ms)

    /// Client-stable bubble identifier preserved across `text_delta` -> `message.created` -> `run.completed`
    /// so SwiftUI never destroys and recreates the bubble view when the server assigns an integer/UUID message ID.
    public let turnUUID: String
    public let conversationID: String
    public let createdAt: String?

    public var serverMessageID: String?
    public var runID: String?
    public var seq: Int64?

    public private(set) var content: String = ""
    public private(set) var thinking: String = ""
    public var toolCalls: [ChatToolCall] = []
    public private(set) var inlineToneIR: ToneIRDocument?
    public private(set) var validatedToneIR: ToneIRValidatedDocument?
    public private(set) var markdownAccumulator = StreamingMarkdownAccumulator()
    public private(set) var coalescedFlushCount: Int = 0

    /// Active interactive clarification prompt emitted by `clarification.requested` (ADR-0017).
    public var pendingClarification: ClarificationQuestion?

    /// Active What-If approval impact preview emitted by `approval.requested` and dismissed flicker-free
    /// upon `approval.decided` from any device (ADR-0017).
    public var pendingApprovalPreview: ActionImpactPreview?

    /// Mid-flight steer instructions queued or folded into the active run (`steer.queued` / `steer.folded`).
    public var steerQueue: [SteerQueueItem] = []

    @ObservationIgnored
    public let coalesceIntervalNanoseconds: UInt64

    @ObservationIgnored
    private var pendingTextDelta: String = ""

    @ObservationIgnored
    private var pendingThinkingDelta: String = ""

    @ObservationIgnored
    private var flushTask: Task<Void, Never>?

    @ObservationIgnored
    private var _rawDeltaIngressCount: Int = 0

    @ObservationIgnored
    private var toolCallIndexByCompositeKey: [String: Int] = [:]

    /// Total raw delta frames received prior to 120Hz coalescing (non-observed for zero ingress overhead).
    public var rawDeltaIngressCount: Int {
        _rawDeltaIngressCount
    }

    public var hasPendingDeltas: Bool {
        !pendingTextDelta.isEmpty || !pendingThinkingDelta.isEmpty
    }

    public init(
        turnUUID: String = "turn_\(UUID().uuidString)",
        conversationID: String,
        serverMessageID: String? = nil,
        runID: String? = nil,
        seq: Int64? = nil,
        createdAt: String? = nil,
        coalesceIntervalNanoseconds: UInt64 = StreamingTurnBuffer.defaultCoalesceNanoseconds
    ) {
        self.turnUUID = turnUUID
        self.conversationID = conversationID
        self.serverMessageID = serverMessageID
        self.runID = runID
        self.seq = seq
        self.createdAt = createdAt
        self.coalesceIntervalNanoseconds = coalesceIntervalNanoseconds
    }

    /// Stages a text token delta without mutating `@Observable` properties until the next 120Hz frame boundary.
    public func enqueueTextDelta(_ delta: String) {
        guard !delta.isEmpty else { return }
        _rawDeltaIngressCount += 1
        pendingTextDelta.append(delta)
        scheduleCoalescedFlushIfNeeded()
    }

    /// Stages a reasoning/thinking delta without mutating `@Observable` properties until the next 120Hz frame boundary.
    public func enqueueThinkingDelta(_ delta: String) {
        guard !delta.isEmpty else { return }
        _rawDeltaIngressCount += 1
        pendingThinkingDelta.append(delta)
        scheduleCoalescedFlushIfNeeded()
    }

    /// Immediately commits all staged text and thinking deltas into observable state and `StreamingMarkdownAccumulator`.
    public func flushPendingDeltas() {
        flushTask?.cancel()
        flushTask = nil
        guard !pendingTextDelta.isEmpty || !pendingThinkingDelta.isEmpty else { return }

        if !pendingTextDelta.isEmpty {
            let chunk = pendingTextDelta
            pendingTextDelta.removeAll(keepingCapacity: true)
            content.append(chunk)
            markdownAccumulator.append(chunk)
        }

        if !pendingThinkingDelta.isEmpty {
            let thoughtChunk = pendingThinkingDelta
            pendingThinkingDelta.removeAll(keepingCapacity: true)
            thinking.append(thoughtChunk)
        }

        coalescedFlushCount += 1
    }

    /// Fills content from an authoritative `message.created` or `run.completed` frame when no token deltas arrived.
    public func applyAuthoritativeContentIfEmpty(_ authoritative: String) {
        flushPendingDeltas()
        let trimmedExisting = content.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmedExisting.isEmpty, !authoritative.isEmpty else { return }
        content = authoritative
        markdownAccumulator.reset(to: authoritative)
        coalescedFlushCount += 1
    }

    /// Reconciles buffer text from an authoritative `run.snapshot` after `buffer.gap` recovery.
    public func applyAuthoritativeSnapshotContent(_ authoritative: String) {
        flushPendingDeltas()
        guard !authoritative.isEmpty, authoritative != content else { return }
        content = authoritative
        markdownAccumulator.reset(to: authoritative)
        coalescedFlushCount += 1
    }

    public func setInlineToneIR(_ document: ToneIRDocument) {
        inlineToneIR = document
        if case let .success(validated) = ToneIRValidatedDocument.validate(document) {
            validatedToneIR = validated
        } else {
            validatedToneIR = nil
        }
    }

    /// Upserts a tool call using 4-tuple `ToolPartCompositeKey` (`runID::messageID::partIndex::toolCallID`)
    /// so repeated `call_0` IDs across different steps or messages never collide (L-08).
    public func upsertToolCall(
        _ step: ChatToolCall,
        runID overrideRunID: String? = nil,
        messageID: String? = nil,
        partIndex: Int? = nil
    ) {
        let compositeKey = ToolPartCompositeKey.build(
            runID: overrideRunID ?? runID,
            messageID: messageID ?? serverMessageID ?? turnUUID,
            partIndex: partIndex,
            toolCallID: step.id
        )
        let scopedStep = ChatToolCall(
            id: partIndex != nil || messageID != nil ? compositeKey : step.id,
            toolName: step.toolName,
            humanSummary: step.humanSummary,
            status: step.status,
            durationMs: step.durationMs,
            inputPreview: step.inputPreview,
            outputPreview: step.outputPreview
        )
        if let idx = toolCallIndexByCompositeKey[compositeKey], idx < toolCalls.count {
            toolCalls[idx] = scopedStep
            return
        }
        if partIndex == nil && messageID == nil,
           let idx = toolCalls.firstIndex(where: { $0.id == step.id }) {
            toolCalls[idx] = scopedStep
            toolCallIndexByCompositeKey[compositeKey] = idx
            return
        }
        let newIdx = toolCalls.count
        toolCalls.append(scopedStep)
        toolCallIndexByCompositeKey[compositeKey] = newIdx
    }

    /// Completes a tool call matching its 4-tuple `ToolPartCompositeKey` first, falling back to
    /// exact `stepID` or the latest running call with matching `toolName`.
    public func completeToolCall(
        stepID: String?,
        toolName: String,
        status: ChatToolCallStatus,
        durationMs: Int64?,
        outputPreview: String?,
        humanSummary: String?,
        fallbackSummary: String,
        runID overrideRunID: String? = nil,
        messageID: String? = nil,
        partIndex: Int? = nil
    ) {
        let resolvedCompositeKey: String? = stepID.map {
            ToolPartCompositeKey.build(
                runID: overrideRunID ?? runID,
                messageID: messageID ?? serverMessageID ?? turnUUID,
                partIndex: partIndex,
                toolCallID: $0
            )
        }

        let targetIdx: Int?
        if let key = resolvedCompositeKey,
           let indexed = toolCallIndexByCompositeKey[key],
           indexed < toolCalls.count {
            targetIdx = indexed
        } else if let stepID, partIndex == nil && messageID == nil,
                  let exactIdx = toolCalls.lastIndex(where: { $0.id == stepID }) {
            targetIdx = exactIdx
        } else {
            targetIdx = toolCalls.lastIndex { step in
                step.toolName == toolName && step.status == .running
            }
        }

        if let targetIdx {
            let existing = toolCalls[targetIdx]
            toolCalls[targetIdx] = ChatToolCall(
                id: existing.id,
                toolName: existing.toolName,
                humanSummary: humanSummary ?? existing.humanSummary,
                status: status,
                durationMs: durationMs ?? existing.durationMs,
                inputPreview: existing.inputPreview,
                outputPreview: outputPreview ?? existing.outputPreview
            )
        } else {
            let newID = resolvedCompositeKey ?? stepID ?? "tool_\(UUID().uuidString)"
            let newIdx = toolCalls.count
            toolCalls.append(
                ChatToolCall(
                    id: newID,
                    toolName: toolName,
                    humanSummary: humanSummary ?? fallbackSummary,
                    status: status,
                    durationMs: durationMs,
                    outputPreview: outputPreview
                )
            )
            if let key = resolvedCompositeKey {
                toolCallIndexByCompositeKey[key] = newIdx
            }
        }
    }

    // MARK: - Steer, Clarification & What-If Approval State (ADR-0017)

    public func upsertSteerItem(_ item: SteerQueueItem) {
        if let idx = steerQueue.firstIndex(where: {
            $0.clientSendKey == item.clientSendKey
                || (item.steerID != nil && $0.steerID == item.steerID)
        }) {
            steerQueue[idx] = item
        } else {
            steerQueue.append(item)
        }
    }

    public func markSteerFolded(steerID: String?, clientSendKey: String?) {
        for idx in steerQueue.indices {
            let existing = steerQueue[idx]
            let matchesKey = clientSendKey != nil && existing.clientSendKey == clientSendKey
            let matchesID = steerID != nil && existing.steerID == steerID
            if matchesKey || matchesID || (steerID == nil && clientSendKey == nil && existing.status == .queued) {
                steerQueue[idx] = SteerQueueItem(
                    clientSendKey: existing.clientSendKey,
                    steerID: steerID ?? existing.steerID,
                    content: existing.content,
                    status: .folded
                )
            }
        }
    }

    public func clearPendingClarification(questionID: String? = nil) {
        guard let current = pendingClarification else { return }
        if questionID == nil || current.questionID == questionID {
            pendingClarification = nil
        }
    }

    public func dismissApprovalPreview(approvalID: String? = nil) {
        guard let current = pendingApprovalPreview else { return }
        if approvalID == nil || current.approvalID == approvalID {
            pendingApprovalPreview = nil
        }
    }

    public func cancelPendingFlush() {
        flushTask?.cancel()
        flushTask = nil
    }

    public func buildChatMessage(isStreaming: Bool) -> ChatMessage {
        let resolvedID = serverMessageID ?? "stream_\(runID ?? turnUUID)"
        return ChatMessage(
            id: resolvedID,
            conversationID: conversationID,
            role: .assistant,
            content: content,
            thinking: thinking.isEmpty ? nil : thinking,
            toolCalls: toolCalls,
            createdAt: createdAt,
            runID: runID,
            isStreaming: isStreaming,
            seq: seq
        )
    }

    private func scheduleCoalescedFlushIfNeeded() {
        if coalesceIntervalNanoseconds == 0 {
            flushPendingDeltas()
            return
        }
        guard flushTask == nil else { return }
        let delay = coalesceIntervalNanoseconds
        flushTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: delay)
            guard !Task.isCancelled, let self else { return }
            self.flushTask = nil
            self.flushPendingDeltas()
        }
    }
}
