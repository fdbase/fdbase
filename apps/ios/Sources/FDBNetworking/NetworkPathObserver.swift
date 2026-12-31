import Foundation
import os
#if canImport(Network)
import Network
#endif

/// Observes system network path reachability and active interface handovers (Wi-Fi <-> Cellular/5G)
/// so SSE and retry backoffs wake up in `<100ms` instead of sleeping through stale timers.
public protocol NetworkPathObserving: Sendable {
    var isOnline: Bool { get }
    /// Monotonically increasing counter incremented whenever connectivity returns or active interface switches.
    var pathGeneration: UInt64 { get }
    /// Suspends until the network becomes satisfied or switches active primary interface
    /// (e.g. Wi-Fi to 5G handover), or completes immediately on task cancellation.
    func waitForPathWakeup() async
    /// Race-free wakeup returning immediately if `isOnline && pathGeneration != generation`,
    /// preventing lost wakeups when an interface handover occurs just before backoff registration.
    func waitForPathChange(since generation: UInt64) async
    func stop()
}

public extension NetworkPathObserving {
    var pathGeneration: UInt64 { 0 }

    func waitForPathChange(since generation: UInt64) async {
        _ = generation
        await waitForPathWakeup()
    }
}

#if canImport(Network)
// safety-audit: NWPathMonitor is confined to a dedicated serial DispatchQueue; shared state & continuations are guarded by OSAllocatedUnfairLock.
public final class SystemNetworkPathObserver: NetworkPathObserving, @unchecked Sendable {
    private struct State {
        var online: Bool = true
        var generation: UInt64 = 0
        var interfaceSignature: String = ""
        var hasInitialSnapshot: Bool = false
        var stopped: Bool = false
        var waiters: [UUID: CheckedContinuation<Void, Never>] = [:]
    }

    private let monitor: NWPathMonitor
    private let queue: DispatchQueue
    private let state = OSAllocatedUnfairLock<State>(initialState: State())

    public init() {
        self.monitor = NWPathMonitor()
        self.queue = DispatchQueue(label: "com.fdbase.networking.path-monitor", qos: .utility)
        monitor.pathUpdateHandler = { [weak self] path in
            self?.handlePathUpdate(path)
        }
        monitor.start(queue: queue)
    }

    deinit {
        stop()
    }

    public var isOnline: Bool {
        state.withLock { $0.online }
    }

    public var pathGeneration: UInt64 {
        state.withLock { $0.generation }
    }

    public func waitForPathWakeup() async {
        let snap = pathGeneration
        await waitForPathChange(since: snap)
    }

    public func waitForPathChange(since generation: UInt64) async {
        if Task.isCancelled { return }
        let id = UUID()
        await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                let resumeNow = state.withLock { s -> Bool in
                    if Task.isCancelled || s.stopped || (s.online && s.generation != generation) {
                        return true
                    }
                    s.waiters[id] = continuation
                    return false
                }
                if resumeNow {
                    continuation.resume()
                }
            }
        } onCancel: {
            let removed = state.withLock { $0.waiters.removeValue(forKey: id) }
            removed?.resume()
        }
    }

    public func stop() {
        let toResume: [CheckedContinuation<Void, Never>] = state.withLock { s in
            guard !s.stopped else { return [] }
            s.stopped = true
            let values = Array(s.waiters.values)
            s.waiters.removeAll()
            return values
        }
        monitor.cancel()
        for continuation in toResume {
            continuation.resume()
        }
    }

    private func handlePathUpdate(_ path: NWPath) {
        let isSatisfied = (path.status == .satisfied)
        let signature = path.availableInterfaces
            .map { "\($0.type):\($0.name)" }
            .sorted()
            .joined(separator: "|")

        let toWake: [CheckedContinuation<Void, Never>] = state.withLock { s in
            let wasOnline = s.online
            let prevSig = s.interfaceSignature
            let hadInitial = s.hasInitialSnapshot

            s.online = isSatisfied
            s.interfaceSignature = signature
            s.hasInitialSnapshot = true

            // Wake backoff sleepers when connectivity returns OR active interface switches while satisfied
            let becameOnline = !wasOnline && isSatisfied
            let interfaceSwitched = hadInitial && isSatisfied && (signature != prevSig)
            guard becameOnline || interfaceSwitched else {
                return []
            }
            s.generation &+= 1
            let waiters = Array(s.waiters.values)
            s.waiters.removeAll()
            return waiters
        }

        for continuation in toWake {
            continuation.resume()
        }
    }
}
#else
public final class SystemNetworkPathObserver: NetworkPathObserving, Sendable {
    public init() {}
    public var isOnline: Bool { true }
    public func waitForPathWakeup() async {
        try? await Task.sleep(nanoseconds: 60_000_000_000)
    }
    public func stop() {}
}
#endif

/// Deterministic controllable network path observer for unit testing Wi-Fi <-> 5G handovers
/// and offline circuit-breaking without hardware radio dependencies.
public final class ManualNetworkPathObserver: NetworkPathObserving, Sendable {
    private struct State: Sendable {
        var online: Bool
        var generation: UInt64 = 0
        var stopped: Bool = false
        var waiters: [UUID: CheckedContinuation<Void, Never>] = [:]
    }

    private let state: OSAllocatedUnfairLock<State>

    public init(isOnline: Bool = true) {
        self.state = OSAllocatedUnfairLock(initialState: State(online: isOnline))
    }

    public var isOnline: Bool {
        state.withLock { $0.online }
    }

    public var pathGeneration: UInt64 {
        state.withLock { $0.generation }
    }

    public func setOnline(_ online: Bool, triggerWakeup: Bool = true) {
        let toWake: [CheckedContinuation<Void, Never>] = state.withLock { s in
            s.online = online
            guard online && triggerWakeup else { return [] }
            s.generation &+= 1
            let list = Array(s.waiters.values)
            s.waiters.removeAll()
            return list
        }
        for continuation in toWake {
            continuation.resume()
        }
    }

    public func simulateInterfaceSwitch() {
        let toWake: [CheckedContinuation<Void, Never>] = state.withLock { s in
            s.online = true
            s.generation &+= 1
            let list = Array(s.waiters.values)
            s.waiters.removeAll()
            return list
        }
        for continuation in toWake {
            continuation.resume()
        }
    }

    public func waitForPathWakeup() async {
        let snap = pathGeneration
        await waitForPathChange(since: snap)
    }

    public func waitForPathChange(since generation: UInt64) async {
        if Task.isCancelled { return }
        let id = UUID()
        await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                let resumeNow = state.withLock { s -> Bool in
                    if Task.isCancelled || s.stopped || (s.online && s.generation != generation) {
                        return true
                    }
                    s.waiters[id] = continuation
                    return false
                }
                if resumeNow {
                    continuation.resume()
                }
            }
        } onCancel: {
            let removed = state.withLock { $0.waiters.removeValue(forKey: id) }
            removed?.resume()
        }
    }

    public func stop() {
        let toWake: [CheckedContinuation<Void, Never>] = state.withLock { s in
            s.stopped = true
            let list = Array(s.waiters.values)
            s.waiters.removeAll()
            return list
        }
        for continuation in toWake {
            continuation.resume()
        }
    }
}
