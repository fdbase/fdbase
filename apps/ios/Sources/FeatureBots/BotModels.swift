import FDBCore
import Foundation

/// Live execution state for an individual Bot or multi-Bot Group Chat.
public enum BotRunStatus: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case idle
    case running
    case needsYou
    case paused

    public var displayLabel: String {
        switch self {
        case .idle: return "空闲"
        case .running: return "运行中"
        case .needsYou: return "待确认"
        case .paused: return "已暂停"
        }
    }
}

/// Inline approval item surfaced directly inside a Bot conversation.
public struct BotInlineApproval: Identifiable, Sendable, Codable, Equatable, Hashable {
    public enum DecisionState: String, Sendable, Codable, Equatable, Hashable {
        case pending
        case approved
        case rejected
    }

    public let id: String
    public let title: String
    public let summary: String
    public let scopeLabel: String
    public var state: DecisionState

    public init(
        id: String,
        title: String,
        summary: String,
        scopeLabel: String,
        state: DecisionState = .pending
    ) {
        self.id = id
        self.title = title
        self.summary = summary
        self.scopeLabel = scopeLabel
        self.state = state
    }
}

/// Local/offline Bot or multi-Bot Group Chat summary model (distinct from `FDBCore.BotSummary`).
public struct BotLocalSummary: Identifiable, Sendable, Codable, Equatable, Hashable {
    public let id: String
    public let name: String
    public let roleDescription: String
    public let avatarSymbol: String
    public let isGroup: Bool
    public let memberNames: [String]
    public var status: BotRunStatus
    public var notificationTier: BotNotificationTier
    public var lastSummary: String
    public var updatedAt: Date
    public var pendingApprovalCount: Int

    public init(
        id: String,
        name: String,
        roleDescription: String,
        avatarSymbol: String = "cpu",
        isGroup: Bool = false,
        memberNames: [String] = [],
        status: BotRunStatus = .idle,
        notificationTier: BotNotificationTier = .needsYou,
        lastSummary: String = "",
        updatedAt: Date = Date(),
        pendingApprovalCount: Int = 0
    ) {
        self.id = id
        self.name = name
        self.roleDescription = roleDescription
        self.avatarSymbol = avatarSymbol
        self.isGroup = isGroup
        self.memberNames = memberNames
        self.status = status
        self.notificationTier = notificationTier
        self.lastSummary = lastSummary
        self.updatedAt = updatedAt
        self.pendingApprovalCount = max(0, pendingApprovalCount)
    }

    /// True when this Bot requires user intervention (`Needs you`).
    public var requiresUserAction: Bool {
        status == .needsYou || pendingApprovalCount > 0
    }
}

/// Message item inside a Bot or Group Chat thread with idempotency `clientNonce`
/// and `isPastedContext` memory-isolation tagging.
public struct BotMessage: Identifiable, Sendable, Codable, Equatable, Hashable {
    public let id: String
    public let botID: String
    public let senderName: String
    public let isFromUser: Bool
    public let text: String
    public let timestamp: Date
    public let clientNonce: String?
    public let isPastedContext: Bool
    public var approval: BotInlineApproval?

    public init(
        id: String = UUID().uuidString,
        botID: String,
        senderName: String,
        isFromUser: Bool,
        text: String,
        timestamp: Date = Date(),
        clientNonce: String? = nil,
        isPastedContext: Bool = false,
        approval: BotInlineApproval? = nil
    ) {
        self.id = id
        self.botID = botID
        self.senderName = senderName
        self.isFromUser = isFromUser
        self.text = text
        self.timestamp = timestamp
        self.clientNonce = clientNonce
        self.isPastedContext = isPastedContext
        self.approval = approval
    }
}

/// Filter tabs for the Bot command list.
public enum BotListFilter: String, Sendable, CaseIterable, Hashable {
    case all
    case needsYou
    case groups

    public var title: String {
        switch self {
        case .all: return "全部"
        case .needsYou: return "需要你"
        case .groups: return "群聊"
        }
    }
}

/// Remote APNs enum-driven phase for `BotTaskLiveActivity` (zero-content-leak on Lock Screen).
public enum BotTaskActivityPhase: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case queued
    case running
    case needsYou = "needs_you"
    case completed
    case failed

    public var displayLabel: String {
        switch self {
        case .queued: return "排队中"
        case .running: return "执行中"
        case .needsYou: return "需要你确认"
        case .completed: return "已完成"
        case .failed: return "执行失败"
        }
    }

    public var isTerminal: Bool {
        self == .completed || self == .failed
    }
}

/// Zero-leak Live Activity content state updated via remote APNs enum payloads.
public struct BotTaskLiveActivityState: Sendable, Codable, Equatable, Hashable {
    public let botName: String
    public let phase: BotTaskActivityPhase
    public let completedSteps: Int
    public let totalSteps: Int
    public let updatedAt: Date

    public init(
        botName: String,
        phase: BotTaskActivityPhase,
        completedSteps: Int = 0,
        totalSteps: Int = 0,
        updatedAt: Date = Date()
    ) {
        self.botName = botName
        self.phase = phase
        self.completedSteps = max(0, completedSteps)
        self.totalSteps = max(0, totalSteps)
        self.updatedAt = updatedAt
    }
}
