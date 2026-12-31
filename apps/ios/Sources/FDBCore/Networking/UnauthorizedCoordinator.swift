import Foundation
import os

/// Single-flight per-server HTTP 401 gate that coalesces concurrent unauthorized failures
/// into a single credential refresh / token-rotation callback across REST, SSE, and Voice clients.
public actor UnauthorizedCoordinator {
    public typealias Handler = @Sendable (String) async -> Bool

    private struct ServerFlightState {
        var generation: UInt64 = 0
        var lastResult: Bool = false
        var inFlightTask: Task<Bool, Never>?
    }

    private let handlerStorage: OSAllocatedUnfairLock<Handler>
    private var states: [String: ServerFlightState] = [:]

    public init(handler: @escaping Handler = { _ in false }) {
        self.handlerStorage = OSAllocatedUnfairLock<Handler>(initialState: handler)
    }

    /// Updates or attaches a live token-rotation / refresh handler synchronously (race-free from `init`).
    public nonisolated func setHandlerSync(_ newHandler: @escaping Handler) {
        handlerStorage.withLock { $0 = newHandler }
    }

    /// Updates or attaches a live token-rotation / refresh handler after initialization.
    public func setHandler(_ newHandler: @escaping Handler) {
        handlerStorage.withLock { $0 = newHandler }
    }

    /// Captures the current 401 generation for `serverID` before issuing a network call.
    public func currentGeneration(for serverID: String) -> UInt64 {
        states[serverID]?.generation ?? 0
    }

    /// Clears stored flight state for a removed server profile.
    public func resetServer(_ serverID: String) {
        if let flight = states.removeValue(forKey: serverID) {
            flight.inFlightTask?.cancel()
        }
    }

    /// Coordinates recovery for an HTTP 401 observed against `seenGeneration`.
    /// - If another request for the same `serverID` already advanced `generation`, returns that
    ///   flight's outcome immediately without invoking `handler` again.
    /// - If a flight is currently running, joins the same `Task` and returns its result.
    /// - Otherwise launches a single `handler(serverID)` execution and broadcasts the result.
    public func handleUnauthorized(
        serverID: String,
        seenGeneration: UInt64
    ) async -> Bool {
        var state = states[serverID] ?? ServerFlightState()

        if state.generation != seenGeneration {
            return state.lastResult
        }

        if let existing = state.inFlightTask {
            return await existing.value
        }

        let callback = handlerStorage.withLock { $0 }
        let task = Task<Bool, Never> {
            await callback(serverID)
        }
        state.inFlightTask = task
        states[serverID] = state

        let recovered = await task.value

        var completed = states[serverID] ?? ServerFlightState()
        completed.inFlightTask = nil
        completed.lastResult = recovered
        completed.generation &+= 1
        states[serverID] = completed
        return recovered
    }
}
