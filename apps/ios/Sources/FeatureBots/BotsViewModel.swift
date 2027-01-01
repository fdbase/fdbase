import FDBCore
import Foundation
import Observation

/// Dictation phase for the inline Bot composer bar.
public enum BotDictationPhase: String, Sendable, Equatable {
    case idle
    case listening
    case error
}

/// Observable state machine for `FeatureBots` supporting Bot & Group Chat threads,
/// 4-tier notification classification, inline approvals, idempotent `clientNonce` sending,
/// `pasted` memory isolation, and monotonic-generation dictation.
@Observable
@MainActor
public final class BotsViewModel {
    public var filter: BotListFilter = .all
    public var bots: [BotSummary]
    public var selectedBotID: String?
    public var messagesByBotID: [String: [BotMessage]]
    public var composerText: String = ""
    public var isComposerFromPaste: Bool = false
    public var dictationPhase: BotDictationPhase = .idle
    public private(set) var dictationGeneration: UInt64 = 0
    public var feedbackBanner: String?

    private var sentClientNonces: Set<String> = []
    private var dictationBaseDraft: String = ""
    private var dictationSegment: String = ""
    private let onNavigateDeepLink: (@MainActor (FDBDeepLink) -> Void)?

    public init(
        bots: [BotSummary] = [],
        messagesByBotID: [String: [BotMessage]] = [:],
        onNavigateDeepLink: (@MainActor (FDBDeepLink) -> Void)? = nil
    ) {
        self.bots = bots
        self.messagesByBotID = messagesByBotID
        self.selectedBotID = bots.first?.id
        self.onNavigateDeepLink = onNavigateDeepLink
    }

    public var filteredBots: [BotSummary] {
        switch filter {
        case .all:
            return bots
        case .needsYou:
            return bots.filter { $0.requiresUserAction }
        case .groups:
            return bots.filter { $0.isGroup }
        }
    }

    public var selectedBot: BotSummary? {
        guard let selectedBotID else { return nil }
        return bots.first { $0.id == selectedBotID }
    }

    public var activeMessages: [BotMessage] {
        guard let selectedBotID else { return [] }
        return messagesByBotID[selectedBotID] ?? []
    }

    /// Strict badge count: counts ONLY `Needs you` items across all Bots.
    public var needsYouBadgeCount: Int {
        bots.reduce(0) { partial, bot in
            guard bot.notificationTier.countsTowardBadge || bot.requiresUserAction else {
                return partial
            }
            if bot.pendingApprovalCount > 0 {
                return partial + bot.pendingApprovalCount
            }
            return partial + (bot.status == .needsYou ? 1 : 0)
        }
    }

    public func selectBot(_ botID: String) {
        selectedBotID = botID
    }

    public func setNotificationTier(_ tier: BotNotificationTier, for botID: String) {
        guard let idx = bots.firstIndex(where: { $0.id == botID }) else { return }
        bots[idx].notificationTier = tier
        feedbackBanner = "\(bots[idx].name) 通知已设为「\(tier.displayTitle)」"
    }

    /// Idempotent message send tagged with `clientNonce` and `isPastedContext` memory isolation.
    @discardableResult
    public func sendMessage(
        to botID: String? = nil,
        text: String? = nil,
        clientNonce: String = UUID().uuidString,
        isPasted: Bool? = nil
    ) -> Bool {
        let targetID = botID ?? selectedBotID
        guard let targetID, let idx = bots.firstIndex(where: { $0.id == targetID }) else {
            return false
        }
        let body = (text ?? composerText).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty else { return false }
        guard !sentClientNonces.contains(clientNonce) else { return false }

        sentClientNonces.insert(clientNonce)
        let pastedFlag = isPasted ?? isComposerFromPaste
        let msg = BotMessage(
            botID: targetID,
            senderName: "我",
            isFromUser: true,
            text: body,
            timestamp: Date(),
            clientNonce: clientNonce,
            isPastedContext: pastedFlag
        )
        messagesByBotID[targetID, default: []].append(msg)
        bots[idx].lastSummary = body
        bots[idx].updatedAt = msg.timestamp

        if text == nil {
            composerText = ""
            isComposerFromPaste = false
        }
        return true
    }

    /// Resolves an inline approval card inside a Bot conversation and updates `Needs you` state.
    public func resolveApproval(botID: String, approvalID: String, approve: Bool) {
        guard var list = messagesByBotID[botID] else { return }
        var didUpdate = false
        for i in list.indices {
            if var approval = list[i].approval, approval.id == approvalID, approval.state == .pending {
                approval.state = approve ? .approved : .rejected
                list[i].approval = approval
                didUpdate = true
                break
            }
        }
        guard didUpdate else { return }
        messagesByBotID[botID] = list

        if let idx = bots.firstIndex(where: { $0.id == botID }) {
            let remainingPending = list.compactMap(\.approval).filter { $0.state == .pending }.count
            bots[idx].pendingApprovalCount = remainingPending
            if remainingPending == 0 && bots[idx].status == .needsYou {
                bots[idx].status = .running
            }
            feedbackBanner = approve ? "已批准执行" : "已拒绝该请求"
        }
    }

    /// Starts a new dictation generation so late callbacks from cancelled sessions are ignored,
    /// while preserving any existing draft text for `X` undo restoration.
    @discardableResult
    public func beginDictation() -> UInt64 {
        dictationGeneration &+= 1
        dictationBaseDraft = composerText
        dictationSegment = ""
        dictationPhase = .listening
        return dictationGeneration
    }

    public func applyDictationResult(_ transcript: String, generation: UInt64, isFinal: Bool) {
        guard generation == dictationGeneration else { return }
        let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            dictationSegment = trimmed
            composerText = Self.joinDictationDraft(base: dictationBaseDraft, segment: trimmed)
            isComposerFromPaste = false
        }
        if isFinal {
            dictationBaseDraft = composerText
            dictationSegment = ""
            dictationPhase = .idle
        }
    }

    public func confirmDictation() {
        dictationBaseDraft = composerText
        dictationSegment = ""
        dictationPhase = .idle
    }

    public func cancelDictation() {
        dictationGeneration &+= 1
        composerText = dictationBaseDraft
        dictationSegment = ""
        dictationPhase = .idle
    }

    private static func joinDictationDraft(base: String, segment: String) -> String {
        guard !base.isEmpty else { return segment }
        if let last = base.last, !last.isWhitespace,
           let first = segment.first, last.isASCII, first.isASCII {
            return base + " " + segment
        }
        return base + segment
    }

    public func openApprovalDeepLink(_ approvalID: String) {
        onNavigateDeepLink?(.approvalDetail(approvalID: approvalID))
    }
}
