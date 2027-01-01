import FDBCore
import Foundation

// MARK: - Streaming Thinking Chain, Consecutive Tool-Call Folding & Inline HITL Approval State

/// Status of an individual tool invocation inside a bot turn.
public enum BotToolStepStatus: String, Sendable, Codable, Equatable, Hashable {
    case running
    case completed
    case failed
    case awaitingApproval = "awaiting_approval"

    public static func fromWire(_ raw: String?) -> BotToolStepStatus {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "completed", "succeeded", "ok", "done":
            return .completed
        case "failed", "error":
            return .failed
        case "awaiting_approval", "pending_approval":
            return .awaitingApproval
        default:
            return .running
        }
    }
}

/// Single tool-call execution step emitted via `bot_tool_step`.
public struct BotToolStepState: Identifiable, Sendable, Equatable, Hashable {
    public let id: String
    public let botID: String
    public let toolName: String
    public let summary: String
    public var status: BotToolStepStatus
    public var outputPreview: String?

    public init(
        id: String,
        botID: String,
        toolName: String,
        summary: String = "",
        status: BotToolStepStatus = .running,
        outputPreview: String? = nil
    ) {
        self.id = id
        self.botID = botID
        self.toolName = toolName
        self.summary = summary
        self.status = status
        self.outputPreview = outputPreview
    }
}

/// Group of consecutive tool calls rendered as a single collapsible card.
public struct BotToolCallGroup: Identifiable, Sendable, Equatable, Hashable {
    public let id: String
    public let botID: String
    public var steps: [BotToolStepState]
    public var isExpanded: Bool

    public init(
        id: String,
        botID: String,
        steps: [BotToolStepState],
        isExpanded: Bool = false
    ) {
        self.id = id
        self.botID = botID
        self.steps = steps
        self.isExpanded = isExpanded
    }

    public var runningCount: Int {
        steps.filter { $0.status == .running }.count
    }

    public var completedCount: Int {
        steps.filter { $0.status == .completed }.count
    }

    public var failedCount: Int {
        steps.filter { $0.status == .failed }.count
    }

    public var isRunning: Bool {
        runningCount > 0
    }
}

/// Collapsible streaming thinking chain block driven by `bot_thinking_delta` / `thinking_delta`.
public struct BotThinkingBlockState: Identifiable, Sendable, Equatable, Hashable {
    public var id: String { botID }
    public let botID: String
    public var text: String
    public var isStreaming: Bool
    public var isExpanded: Bool
    public var elapsedSeconds: Int

    public init(
        botID: String,
        text: String = "",
        isStreaming: Bool = true,
        isExpanded: Bool = false,
        elapsedSeconds: Int = 0
    ) {
        self.botID = botID
        self.text = text
        self.isStreaming = isStreaming
        self.isExpanded = isExpanded
        self.elapsedSeconds = elapsedSeconds
    }
}

/// Inline HITL approval card embedded in a bot group-chat stream.
public struct BotInlineApprovalCardState: Identifiable, Sendable, Equatable, Hashable {
    public var id: String { approvalID }
    public let approvalID: String
    public let threadID: String
    public let botID: String?
    public let title: String
    public let summary: String
    public let riskLevel: String
    public var status: ApprovalStatus
    public var isSubmitting: Bool
    public var decisionNote: String?

    public init(
        approvalID: String,
        threadID: String,
        botID: String? = nil,
        title: String,
        summary: String = "",
        riskLevel: String = "medium",
        status: ApprovalStatus = .pending,
        isSubmitting: Bool = false,
        decisionNote: String? = nil
    ) {
        self.approvalID = approvalID
        self.threadID = threadID
        self.botID = botID
        self.title = title
        self.summary = summary
        self.riskLevel = riskLevel
        self.status = status
        self.isSubmitting = isSubmitting
        self.decisionNote = decisionNote
    }

    public var isActionable: Bool {
        status == .pending && !isSubmitting
    }
}

/// Structured real-time event consumed by ``BotStreamingStateMachine``.
public enum BotRealtimeEvent: Sendable, Equatable {
    case thinkingDelta(threadID: String, botID: String, delta: String, done: Bool, elapsedSeconds: Int?)
    case replyDelta(threadID: String, botID: String, delta: String, done: Bool)
    case toolStep(
        threadID: String,
        botID: String,
        stepID: String,
        toolName: String,
        summary: String,
        status: BotToolStepStatus,
        outputPreview: String?
    )
    case activity(threadID: String, botID: String?, attention: BotAttentionLevel, isRunning: Bool)
    case inlineApproval(BotInlineApprovalCardState)

    /// Parses a raw ``SSEFrame`` from `/api/v1/events/stream` into a typed ``BotRealtimeEvent``.
    public static func parse(frame: SSEFrame) -> BotRealtimeEvent? {
        let trimmedData = frame.data.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedData.isEmpty,
              let data = trimmedData.data(using: .utf8),
              let json = try? JSONDecoder().decode([String: AnyJSONValue].self, from: data) else {
            return nil
        }

        let eventName = (
            json["type"]?.stringValue
                ?? json["event"]?.stringValue
                ?? frame.event
        ).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        let threadID = json["thread_id"]?.stringValue ?? json["channel_id"]?.stringValue ?? ""
        let botID = json["bot_id"]?.stringValue ?? json["sender_bot_id"]?.stringValue ?? "bot"

        switch eventName {
        case "bot_thinking_delta", "thinking_delta":
            let delta = json["delta"]?.stringValue ?? json["text"]?.stringValue ?? json["content"]?.stringValue ?? ""
            let done = json["done"]?.boolValue ?? (json["status"]?.stringValue == "done")
            let elapsed = json["elapsed_seconds"]?.intValue.map(Int.init)
            return .thinkingDelta(
                threadID: threadID,
                botID: botID,
                delta: delta,
                done: done,
                elapsedSeconds: elapsed
            )

        case "bot_reply_delta", "reply_delta", "message_delta":
            let delta = json["delta"]?.stringValue ?? json["text"]?.stringValue ?? json["content"]?.stringValue ?? ""
            let done = json["done"]?.boolValue ?? (json["status"]?.stringValue == "done")
            return .replyDelta(threadID: threadID, botID: botID, delta: delta, done: done)

        case "bot_tool_step", "tool_step", "tool_call":
            let stepID = json["step_id"]?.stringValue
                ?? json["call_id"]?.stringValue
                ?? json["id"]?.stringValue
                ?? UUID().uuidString
            let toolName = json["tool_name"]?.stringValue ?? json["name"]?.stringValue ?? "tool"
            let summary = json["summary"]?.stringValue ?? json["title"]?.stringValue ?? ""
            let status = BotToolStepStatus.fromWire(json["status"]?.stringValue)
            let output = json["output_preview"]?.stringValue ?? json["result"]?.stringValue
            return .toolStep(
                threadID: threadID,
                botID: botID,
                stepID: stepID,
                toolName: toolName,
                summary: summary,
                status: status,
                outputPreview: output
            )

        case "bot_activity":
            let attention = BotAttentionLevel.fromWire(json["attention"]?.stringValue ?? json["kind"]?.stringValue)
            let statusStr = json["status"]?.stringValue?.lowercased() ?? ""
            let isRunning = json["is_running"]?.boolValue ?? (statusStr == "running" || statusStr == "thinking")
            return .activity(
                threadID: threadID,
                botID: json["bot_id"]?.stringValue,
                attention: attention,
                isRunning: isRunning
            )

        case "bot_approval_request", "approval_created", "approval.created":
            guard let approvalID = json["approval_id"]?.stringValue ?? json["id"]?.stringValue,
                  !approvalID.isEmpty else {
                return nil
            }
            let title = json["title"]?.stringValue ?? "需要人工审批的操作"
            let summary = json["summary"]?.stringValue ?? json["context_summary"]?.stringValue ?? ""
            let riskLevel = json["risk_level"]?.stringValue ?? "medium"
            return .inlineApproval(
                BotInlineApprovalCardState(
                    approvalID: approvalID,
                    threadID: threadID,
                    botID: json["bot_id"]?.stringValue,
                    title: title,
                    summary: summary,
                    riskLevel: riskLevel,
                    status: .pending
                )
            )

        default:
            return nil
        }
    }
}

/// Pure, deterministic state machine managing streaming thinking chains, consecutive tool-call folding,
/// partial bot reply buffers, attention dots, and inline HITL approval cards.
public struct BotStreamingStateMachine: Sendable, Equatable {
    public private(set) var thinkingByBot: [String: BotThinkingBlockState] = [:]
    public private(set) var streamingReplyByBot: [String: String] = [:]
    public private(set) var toolGroups: [BotToolCallGroup] = []
    public private(set) var inlineApprovals: [BotInlineApprovalCardState] = []
    public private(set) var attentionByThread: [String: BotAttentionLevel] = [:]
    public private(set) var runningBotIDs: Set<String> = []

    public init() {}

    /// Applies an incoming ``BotRealtimeEvent`` for `activeThreadID`.
    public mutating func apply(_ event: BotRealtimeEvent, activeThreadID: String?) {
        switch event {
        case let .thinkingDelta(threadID, botID, delta, done, elapsedSeconds):
            guard activeThreadID == nil || threadID.isEmpty || threadID == activeThreadID else {
                return
            }
            var block = thinkingByBot[botID] ?? BotThinkingBlockState(botID: botID)
            if !delta.isEmpty {
                block.text.append(delta)
            }
            if let elapsedSeconds {
                block.elapsedSeconds = max(block.elapsedSeconds, elapsedSeconds)
            }
            block.isStreaming = !done
            if done {
                // Auto-collapse once thinking finishes to keep the message stream compact.
                block.isExpanded = false
                runningBotIDs.remove(botID)
            } else {
                runningBotIDs.insert(botID)
            }
            thinkingByBot[botID] = block

        case let .replyDelta(threadID, botID, delta, done):
            guard activeThreadID == nil || threadID.isEmpty || threadID == activeThreadID else {
                if !threadID.isEmpty {
                    upgradeAttention(for: threadID, to: .unread)
                }
                return
            }
            // Once reply tokens begin streaming, mark any open thinking block as finished.
            if var thinking = thinkingByBot[botID], thinking.isStreaming {
                thinking.isStreaming = false
                thinking.isExpanded = false
                thinkingByBot[botID] = thinking
            }
            if !delta.isEmpty {
                streamingReplyByBot[botID, default: ""].append(delta)
            }
            if done {
                runningBotIDs.remove(botID)
            } else {
                runningBotIDs.insert(botID)
            }

        case let .toolStep(threadID, botID, stepID, toolName, summary, status, outputPreview):
            guard activeThreadID == nil || threadID.isEmpty || threadID == activeThreadID else {
                if status == .failed, !threadID.isEmpty {
                    upgradeAttention(for: threadID, to: .failed)
                }
                return
            }
            upsertToolStep(
                BotToolStepState(
                    id: stepID,
                    botID: botID,
                    toolName: toolName,
                    summary: summary,
                    status: status,
                    outputPreview: outputPreview
                )
            )
            if status == .running {
                runningBotIDs.insert(botID)
            } else if status == .awaitingApproval, !threadID.isEmpty {
                upgradeAttention(for: threadID, to: .pendingApproval)
            }

        case let .activity(threadID, botID, attention, isRunning):
            if let botID, !botID.isEmpty {
                if isRunning {
                    runningBotIDs.insert(botID)
                } else {
                    runningBotIDs.remove(botID)
                }
            }
            if !threadID.isEmpty && threadID != activeThreadID {
                upgradeAttention(for: threadID, to: attention)
            }

        case let .inlineApproval(card):
            if !card.threadID.isEmpty {
                upgradeAttention(for: card.threadID, to: .pendingApproval)
            }
            if let idx = inlineApprovals.firstIndex(where: { $0.approvalID == card.approvalID }) {
                inlineApprovals[idx] = card
            } else {
                inlineApprovals.append(card)
            }
        }
    }

    /// Toggles expanded/collapsed state of a bot's thinking chain block.
    public mutating func toggleThinkingExpanded(for botID: String) {
        guard var block = thinkingByBot[botID] else { return }
        block.isExpanded.toggle()
        thinkingByBot[botID] = block
    }

    /// Toggles expanded/collapsed state of a consecutive tool-call group card.
    public mutating func toggleToolGroupExpanded(groupID: String) {
        guard let idx = toolGroups.firstIndex(where: { $0.id == groupID }) else { return }
        toolGroups[idx].isExpanded.toggle()
    }

    /// Marks an inline HITL approval card as submitting.
    public mutating func markApprovalSubmitting(_ approvalID: String, submitting: Bool) {
        guard let idx = inlineApprovals.firstIndex(where: { $0.approvalID == approvalID }) else { return }
        inlineApprovals[idx].isSubmitting = submitting
    }

    /// Updates an inline HITL approval card after an approve/reject API decision succeeds.
    public mutating func applyApprovalDecision(
        _ approvalID: String,
        status: ApprovalStatus,
        note: String? = nil
    ) {
        guard let idx = inlineApprovals.firstIndex(where: { $0.approvalID == approvalID }) else { return }
        inlineApprovals[idx].status = status
        inlineApprovals[idx].isSubmitting = false
        inlineApprovals[idx].decisionNote = note
    }

    /// Clears attention badge when the user opens a thread.
    public mutating func clearAttention(for threadID: String) {
        attentionByThread.removeValue(forKey: threadID)
    }

    /// Clears transient streaming buffers after persisted messages arrive for a thread.
    public mutating func clearStreamingBuffers() {
        streamingReplyByBot.removeAll()
        for key in thinkingByBot.keys {
            thinkingByBot[key]?.isStreaming = false
        }
    }

    /// Resets per-thread state when switching to a different channel.
    public mutating func resetForThreadSwitch(to threadID: String?) {
        thinkingByBot.removeAll()
        streamingReplyByBot.removeAll()
        toolGroups.removeAll()
        if let threadID {
            clearAttention(for: threadID)
        }
    }

    /// Seeds inline approval cards from pending workspace approvals scoped to the active thread/space.
    public mutating func seedInlineApprovals(_ approvals: [BotInlineApprovalCardState]) {
        for card in approvals {
            if let idx = inlineApprovals.firstIndex(where: { $0.approvalID == card.approvalID }) {
                inlineApprovals[idx] = card
            } else {
                inlineApprovals.append(card)
            }
        }
    }

    private mutating func upgradeAttention(for threadID: String, to level: BotAttentionLevel) {
        let current = attentionByThread[threadID] ?? .none
        if level > current {
            attentionByThread[threadID] = level
        }
    }

    /// Merges consecutive tool steps from the same bot into the trailing ``BotToolCallGroup``
    /// so sequential tool calls automatically fold into one collapsible card.
    private mutating func upsertToolStep(_ step: BotToolStepState) {
        for groupIdx in toolGroups.indices {
            if let stepIdx = toolGroups[groupIdx].steps.firstIndex(where: { $0.id == step.id }) {
                toolGroups[groupIdx].steps[stepIdx] = step
                return
            }
        }

        if let lastIdx = toolGroups.indices.last,
           toolGroups[lastIdx].botID == step.botID {
            toolGroups[lastIdx].steps.append(step)
        } else {
            let groupID = "tool-group-\(step.botID)-\(toolGroups.count + 1)"
            toolGroups.append(
                BotToolCallGroup(
                    id: groupID,
                    botID: step.botID,
                    steps: [step],
                    isExpanded: false
                )
            )
        }
    }
}
