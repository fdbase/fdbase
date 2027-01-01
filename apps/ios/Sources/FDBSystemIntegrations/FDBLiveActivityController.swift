import FDBCore
import Foundation
#if canImport(ActivityKit) && os(iOS)
import ActivityKit
#endif

/// Zero-leak lock-screen & Dynamic Island state for an active meeting voice capture session.
/// Intentionally omits `liveTranscriptPreview`, server URLs, session IDs, and user identifiers
/// so lock-screen bystanders never see spoken transcript content.
public struct FDBVoiceCaptureLiveState: Sendable, Codable, Equatable, Hashable {
    public let workspaceName: String
    public let durationSeconds: Int
    public let isVoiceDetected: Bool
    public let pendingUploadCount: Int
    public let isInterrupted: Bool
    public let startedAt: Date
    public let isFinished: Bool

    public init(
        workspaceName: String,
        durationSeconds: Int,
        isVoiceDetected: Bool,
        pendingUploadCount: Int,
        isInterrupted: Bool = false,
        startedAt: Date? = nil,
        isFinished: Bool = false
    ) {
        self.workspaceName = String(workspaceName.trimmingCharacters(in: .whitespacesAndNewlines).prefix(64))
        self.durationSeconds = max(0, durationSeconds)
        self.isVoiceDetected = isVoiceDetected
        self.pendingUploadCount = max(0, pendingUploadCount)
        self.isInterrupted = isInterrupted
        self.startedAt = startedAt ?? Date().addingTimeInterval(-TimeInterval(max(0, durationSeconds)))
        self.isFinished = isFinished
    }
}

/// Coarse risk tier summary safe for lock-screen display without exposing confidential approval payloads.
public enum FDBApprovalRiskSummaryTier: String, Sendable, Codable, Equatable, Hashable, Comparable {
    case low
    case medium
    case high
    case critical

    private var rank: Int {
        switch self {
        case .low: return 0
        case .medium: return 1
        case .high: return 2
        case .critical: return 3
        }
    }

    public static func < (lhs: FDBApprovalRiskSummaryTier, rhs: FDBApprovalRiskSummaryTier) -> Bool {
        lhs.rank < rhs.rank
    }

    public static func from(_ riskLevel: ApprovalRiskLevel) -> FDBApprovalRiskSummaryTier {
        switch riskLevel {
        case .l0: return .low
        case .l1: return .medium
        case .l2: return .high
        case .l3: return .critical
        }
    }
}

/// Zero-leak lock-screen & Dynamic Island state for pending HITL approvals.
/// Intentionally omits approval titles, diffs, parameters, and requester names.
public struct FDBApprovalCountdownLiveState: Sendable, Codable, Equatable, Hashable {
    public let workspaceName: String
    public let pendingCount: Int
    public let highestRiskTier: FDBApprovalRiskSummaryTier
    public let nearestExpiryEpochSeconds: Int64?

    public var nearestExpiryDate: Date? {
        guard let epoch = nearestExpiryEpochSeconds, epoch > 0 else { return nil }
        return Date(timeIntervalSince1970: TimeInterval(epoch))
    }

    public init(
        workspaceName: String,
        pendingCount: Int,
        highestRiskTier: FDBApprovalRiskSummaryTier = .medium,
        nearestExpiryEpochSeconds: Int64? = nil
    ) {
        self.workspaceName = String(workspaceName.trimmingCharacters(in: .whitespacesAndNewlines).prefix(64))
        self.pendingCount = max(0, pendingCount)
        self.highestRiskTier = highestRiskTier
        self.nearestExpiryEpochSeconds = nearestExpiryEpochSeconds
    }
}

#if canImport(ActivityKit) && os(iOS)
public struct FDBVoiceCaptureActivityAttributes: ActivityAttributes, Sendable, Equatable {
    public typealias ContentState = FDBVoiceCaptureLiveState

    public let serverID: String
    public let workspaceName: String

    public init(serverID: String, workspaceName: String) {
        self.serverID = serverID
        self.workspaceName = String(workspaceName.trimmingCharacters(in: .whitespacesAndNewlines).prefix(64))
    }
}

public struct FDBApprovalCountdownActivityAttributes: ActivityAttributes, Sendable, Equatable {
    public typealias ContentState = FDBApprovalCountdownLiveState

    public let serverID: String
    public let workspaceName: String

    public init(serverID: String, workspaceName: String) {
        self.serverID = serverID
        self.workspaceName = String(workspaceName.trimmingCharacters(in: .whitespacesAndNewlines).prefix(64))
    }
}
#endif

/// Cross-platform contract managing zero-leak `ActivityKit` Live Activities per workspace.
public protocol LiveActivityPublishing: Sendable {
    /// Starts or updates the voice capture Live Activity when `state != nil`; ends it immediately when `state == nil`.
    func syncVoiceCaptureActivity(
        serverID: String,
        workspaceName: String,
        state: FDBVoiceCaptureLiveState?
    ) async

    /// Starts or updates the pending-approvals Live Activity when `state.pendingCount > 0`; ends it when `nil` or `0`.
    func syncApprovalCountdownActivity(
        serverID: String,
        workspaceName: String,
        state: FDBApprovalCountdownLiveState?
    ) async

    /// Immediately ends all Live Activities for `serverID` (or all servers when `serverID == nil`).
    func endAllActivities(forServerID serverID: String?) async
}

/// Deterministic in-memory Live Activity controller for unit tests and `--uitest-hermetic` verification.
public actor MockLiveActivityController: LiveActivityPublishing {
    public enum Event: Sendable, Equatable {
        case voiceUpdated(serverID: String, state: FDBVoiceCaptureLiveState)
        case voiceEnded(serverID: String)
        case approvalsUpdated(serverID: String, state: FDBApprovalCountdownLiveState)
        case approvalsEnded(serverID: String)
    }

    private var activeVoiceByServer: [String: FDBVoiceCaptureLiveState] = [:]
    private var activeApprovalsByServer: [String: FDBApprovalCountdownLiveState] = [:]
    private var history: [Event] = []

    public init() {}

    public func syncVoiceCaptureActivity(
        serverID: String,
        workspaceName: String,
        state: FDBVoiceCaptureLiveState?
    ) async {
        _ = workspaceName
        if let state {
            activeVoiceByServer[serverID] = state
            history.append(.voiceUpdated(serverID: serverID, state: state))
        } else if activeVoiceByServer.removeValue(forKey: serverID) != nil {
            history.append(.voiceEnded(serverID: serverID))
        }
    }

    public func syncApprovalCountdownActivity(
        serverID: String,
        workspaceName: String,
        state: FDBApprovalCountdownLiveState?
    ) async {
        _ = workspaceName
        if let state, state.pendingCount > 0 {
            activeApprovalsByServer[serverID] = state
            history.append(.approvalsUpdated(serverID: serverID, state: state))
        } else if activeApprovalsByServer.removeValue(forKey: serverID) != nil {
            history.append(.approvalsEnded(serverID: serverID))
        }
    }

    public func endAllActivities(forServerID serverID: String?) async {
        if let serverID {
            if activeVoiceByServer.removeValue(forKey: serverID) != nil {
                history.append(.voiceEnded(serverID: serverID))
            }
            if activeApprovalsByServer.removeValue(forKey: serverID) != nil {
                history.append(.approvalsEnded(serverID: serverID))
            }
        } else {
            for key in activeVoiceByServer.keys.sorted() {
                history.append(.voiceEnded(serverID: key))
            }
            for key in activeApprovalsByServer.keys.sorted() {
                history.append(.approvalsEnded(serverID: key))
            }
            activeVoiceByServer.removeAll()
            activeApprovalsByServer.removeAll()
        }
    }

    public func activeVoiceState(for serverID: String) -> FDBVoiceCaptureLiveState? {
        activeVoiceByServer[serverID]
    }

    public func activeApprovalState(for serverID: String) -> FDBApprovalCountdownLiveState? {
        activeApprovalsByServer[serverID]
    }

    public func recordedEvents() -> [Event] {
        history
    }
}

/// Production iOS 18 `ActivityKit` controller gracefully no-oping when Live Activities are disabled or unsupported.
public actor SystemLiveActivityController: LiveActivityPublishing {
    /// Uniform 15-minute staleness horizon so Lock Screen cards honestly indicate delayed updates.
    public static let staleInterval: TimeInterval = 15 * 60
    /// Terminal retention window (60 seconds) before auto-dismissing completed activities.
    public static let terminalDismissalInterval: TimeInterval = 60

    public init() {}

    public func syncVoiceCaptureActivity(
        serverID: String,
        workspaceName: String,
        state: FDBVoiceCaptureLiveState?
    ) async {
        #if canImport(ActivityKit) && os(iOS)
        let matching = Activity<FDBVoiceCaptureActivityAttributes>.activities.filter {
            $0.attributes.serverID == serverID
        }
        guard let state else {
            for activity in matching {
                let terminal = FDBVoiceCaptureLiveState(
                    workspaceName: activity.content.state.workspaceName,
                    durationSeconds: activity.content.state.durationSeconds,
                    isVoiceDetected: false,
                    pendingUploadCount: activity.content.state.pendingUploadCount,
                    isInterrupted: false,
                    startedAt: activity.content.state.startedAt,
                    isFinished: true
                )
                let finalContent = ActivityContent(
                    state: terminal,
                    staleDate: Date().addingTimeInterval(Self.staleInterval)
                )
                await activity.end(
                    finalContent,
                    dismissalPolicy: .after(Date().addingTimeInterval(Self.terminalDismissalInterval))
                )
            }
            return
        }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        let content = ActivityContent(
            state: state,
            staleDate: Date().addingTimeInterval(Self.staleInterval)
        )
        if let existing = matching.first {
            await existing.update(content)
        } else {
            let attrs = FDBVoiceCaptureActivityAttributes(serverID: serverID, workspaceName: workspaceName)
            _ = try? Activity.request(attributes: attrs, content: content, pushType: nil)
        }
        #else
        _ = (serverID, workspaceName, state)
        #endif
    }

    public func syncApprovalCountdownActivity(
        serverID: String,
        workspaceName: String,
        state: FDBApprovalCountdownLiveState?
    ) async {
        #if canImport(ActivityKit) && os(iOS)
        let matching = Activity<FDBApprovalCountdownActivityAttributes>.activities.filter {
            $0.attributes.serverID == serverID
        }
        guard let state, state.pendingCount > 0 else {
            for activity in matching {
                let terminal = FDBApprovalCountdownLiveState(
                    workspaceName: activity.content.state.workspaceName,
                    pendingCount: 0,
                    highestRiskTier: .low,
                    nearestExpiryEpochSeconds: nil
                )
                let finalContent = ActivityContent(
                    state: terminal,
                    staleDate: Date().addingTimeInterval(Self.staleInterval)
                )
                await activity.end(
                    finalContent,
                    dismissalPolicy: .after(Date().addingTimeInterval(Self.terminalDismissalInterval))
                )
            }
            return
        }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        let content = ActivityContent(
            state: state,
            staleDate: Date().addingTimeInterval(Self.staleInterval)
        )
        if let existing = matching.first {
            await existing.update(content)
        } else {
            let attrs = FDBApprovalCountdownActivityAttributes(serverID: serverID, workspaceName: workspaceName)
            _ = try? Activity.request(attributes: attrs, content: content, pushType: nil)
        }
        #else
        _ = (serverID, workspaceName, state)
        #endif
    }

    public func endAllActivities(forServerID serverID: String?) async {
        #if canImport(ActivityKit) && os(iOS)
        for activity in Activity<FDBVoiceCaptureActivityAttributes>.activities {
            if serverID == nil || activity.attributes.serverID == serverID {
                await activity.end(nil, dismissalPolicy: .immediate)
            }
        }
        for activity in Activity<FDBApprovalCountdownActivityAttributes>.activities {
            if serverID == nil || activity.attributes.serverID == serverID {
                await activity.end(nil, dismissalPolicy: .immediate)
            }
        }
        #else
        _ = serverID
        #endif
    }
}
