import FDBCore
import Foundation

/// Explicit state-machine transition error (never crashes; mapped cleanly via `HumanError`).
public enum CaptureStateTransitionError: Error, Sendable, Equatable, Hashable {
    case invalidTransition(from: CaptureSessionLifecycleState, to: CaptureSessionLifecycleState)
}

/// Immutable audit record of a lifecycle state transition.
public struct CaptureStateTransitionRecord: Sendable, Equatable, Hashable {
    public let from: CaptureSessionLifecycleState
    public let to: CaptureSessionLifecycleState
    public let reason: String
    public let timestampMs: Int64

    public init(
        from: CaptureSessionLifecycleState,
        to: CaptureSessionLifecycleState,
        reason: String,
        timestampMs: Int64
    ) {
        self.from = from
        self.to = to
        self.reason = reason
        self.timestampMs = timestampMs
    }
}

/// Deterministic Layer 1 lifecycle state machine governing:
/// `idle` -> `recording` <-> `interrupted` -> `reconnecting` -> `recording` -> `finalizing` -> `idle`
/// plus controlled recovery from `error`.
public struct CaptureSessionStateMachine: Sendable, Equatable {
    public private(set) var state: CaptureSessionLifecycleState
    public private(set) var history: [CaptureStateTransitionRecord]

    public init(initialState: CaptureSessionLifecycleState = .idle) {
        self.state = initialState
        self.history = []
    }

    /// Valid transitions per ADR-0011 Step 2 anti-interference specification.
    public static func canTransition(
        from: CaptureSessionLifecycleState,
        to: CaptureSessionLifecycleState
    ) -> Bool {
        if from == to {
            return from == .reconnecting || from == .error
        }
        switch from {
        case .idle:
            return to == .recording || to == .error
        case .recording:
            return to == .interrupted || to == .reconnecting || to == .finalizing || to == .error
        case .interrupted:
            return to == .reconnecting || to == .recording || to == .finalizing || to == .error
        case .reconnecting:
            return to == .recording || to == .interrupted || to == .finalizing || to == .error
        case .finalizing:
            return to == .idle || to == .error
        case .error:
            return to == .idle || to == .reconnecting || to == .recording
        }
    }

    @discardableResult
    public mutating func transition(
        to next: CaptureSessionLifecycleState,
        reason: String,
        timestampMs: Int64
    ) throws -> CaptureStateTransitionRecord {
        guard Self.canTransition(from: state, to: next) else {
            throw CaptureStateTransitionError.invalidTransition(from: state, to: next)
        }
        let record = CaptureStateTransitionRecord(
            from: state,
            to: next,
            reason: reason,
            timestampMs: timestampMs
        )
        state = next
        history.append(record)
        return record
    }

    public mutating func reset() {
        state = .idle
        history.removeAll(keepingCapacity: false)
    }
}
