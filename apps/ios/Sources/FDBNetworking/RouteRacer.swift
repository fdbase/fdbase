import FDBCore
import FDBSecurity
import Foundation
import os
#if canImport(Network)
import Network
#endif

/// Transport class for multi-path route racing (`Tailscale > LAN > Public`).
public enum RouteTransportKind: String, Sendable, Equatable, Hashable, CaseIterable {
    case tailscale
    case lan
    case publicEndpoint

    public var isDirect: Bool {
        switch self {
        case .tailscale, .lan:
            return true
        case .publicEndpoint:
            return false
        }
    }

    public var preferenceRank: Int {
        switch self {
        case .tailscale:
            return 0
        case .lan:
            return 1
        case .publicEndpoint:
            return 2
        }
    }
}

/// Validated server endpoint candidate participating in parallel route racing.
public struct RouteCandidate: Sendable, Equatable, Hashable {
    public let origin: String
    public let kind: RouteTransportKind

    public init(origin: String, kind: RouteTransportKind) {
        self.origin = origin
        self.kind = kind
    }
}

/// Successful handshake probe measurement for a route candidate.
public struct RouteProbeOutcome: Sendable, Equatable {
    public let candidate: RouteCandidate
    public let latencyMs: Int
    public let statusCode: Int

    public init(candidate: RouteCandidate, latencyMs: Int, statusCode: Int = 200) {
        self.candidate = candidate
        self.latencyMs = latencyMs
        self.statusCode = statusCode
    }
}

/// Failure modes produced by [`RouteRacer`].
public enum RouteRaceError: Error, Sendable, Equatable {
    case noCandidates
    case allRoutesFailed
    case cancelled
}

/// Abstraction for probing a candidate route (e.g. `GET /api/v1/capabilities`), injectable for tests.
public protocol RouteProbing: Sendable {
    func probe(candidate: RouteCandidate, timeout: Duration) async throws -> RouteProbeOutcome
}

/// Abstraction for local LAN `_fdbase._tcp` mDNS discovery, injectable for deterministic tests.
public protocol LANServiceDiscovering: Sendable {
    func discoverServices(timeout: Duration) async -> [String]
}

/// Default HTTP prober targeting `/api/v1/capabilities` over `URLSession`.
public struct URLSessionRouteProber: RouteProbing, Sendable {
    private let session: URLSession
    private let probePath: String

    public init(session: URLSession = .shared, probePath: String = "/api/v1/capabilities") {
        self.session = session
        self.probePath = probePath
    }

    public func probe(candidate: RouteCandidate, timeout: Duration) async throws -> RouteProbeOutcome {
        let normalizedBase = candidate.origin.hasSuffix("/")
            ? String(candidate.origin.dropLast())
            : candidate.origin
        let normalizedPath = probePath.hasPrefix("/") ? probePath : "/\(probePath)"
        guard let url = URL(string: "\(normalizedBase)\(normalizedPath)") else {
            throw RouteRaceError.allRoutesFailed
        }

        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        let components = timeout.components
        let timeoutSeconds = Double(components.seconds) + Double(components.attoseconds) / 1e18
        request.timeoutInterval = max(0.25, timeoutSeconds)

        let clock = ContinuousClock()
        let started = clock.now
        let (_, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse,
              (200...399).contains(http.statusCode) else {
            throw RouteRaceError.allRoutesFailed
        }
        let elapsed = started.duration(to: clock.now)
        let ms = Int(elapsed.components.seconds * 1000)
            + Int(elapsed.components.attoseconds / 1_000_000_000_000_000)
        return RouteProbeOutcome(
            candidate: candidate,
            latencyMs: max(0, ms),
            statusCode: http.statusCode
        )
    }
}

/// Parallel multi-route racer implementing C14:
/// - Validates & filters out container-bridge IPv4 addresses via `PairCodeURIValidator`.
/// - Races Tailscale, LAN (including `_fdbase._tcp` mDNS discoveries), and Public endpoints concurrently.
/// - Enforces a strict **1.5s direct race window**: any direct route (Tailscale/LAN) that succeeds
///   within 1.5s wins immediately; if direct routes blackhole, switches cleanly to Public at 1.5s.
/// - Re-races automatically on network handovers (Wi-Fi <-> 5G) via `NetworkPathObserving`.
public actor RouteRacer {
    /// Canonical 1.5-second direct route race window before falling back to public relay.
    public static let defaultDirectRaceWindow: Duration = .milliseconds(1500)
    /// Per-probe hard timeout for individual handshake checks.
    public static let defaultProbeTimeout: Duration = .milliseconds(3000)
    /// Canonical Bonjour / mDNS service type advertised by NSH.
    public static let mdnsServiceType: String = "_fdbase._tcp"

    private let prober: any RouteProbing
    private let lanDiscoverer: (any LANServiceDiscovering)?
    private let pathObserver: (any NetworkPathObserving)?
    private let directRaceWindow: Duration
    private let probeTimeout: Duration
    private let allowDebugLoopbackHTTP: Bool

    private var activeWinner: RouteProbeOutcome?
    private var networkWatchTask: Task<Void, Never>?

    public init(
        prober: any RouteProbing = URLSessionRouteProber(),
        lanDiscoverer: (any LANServiceDiscovering)? = nil,
        pathObserver: (any NetworkPathObserving)? = nil,
        directRaceWindow: Duration = RouteRacer.defaultDirectRaceWindow,
        probeTimeout: Duration = RouteRacer.defaultProbeTimeout,
        allowDebugLoopbackHTTP: Bool = false
    ) {
        self.prober = prober
        self.lanDiscoverer = lanDiscoverer
        self.pathObserver = pathObserver
        self.directRaceWindow = directRaceWindow
        self.probeTimeout = probeTimeout
        self.allowDebugLoopbackHTTP = allowDebugLoopbackHTTP
    }

    public func currentWinner() -> RouteProbeOutcome? {
        activeWinner
    }

    /// Filters, validates, classifies, and deduplicates raw candidate origins (dropping container bridges).
    public static func sanitizeCandidates(
        rawOrigins: [String],
        allowDebugLoopbackHTTP: Bool = false
    ) -> [RouteCandidate] {
        var seen: Set<String> = []
        var candidates: [RouteCandidate] = []
        for raw in rawOrigins {
            let result = PairCodeURIValidator.validateDirectRouteOrigin(
                raw,
                allowDebugLoopbackHTTP: allowDebugLoopbackHTTP
            )
            guard case let .valid(normalized) = result else {
                continue
            }
            guard seen.insert(normalized).inserted else {
                continue
            }
            let pairKind = PairCodeURIValidator.classifyRouteKind(origin: normalized)
            let transportKind: RouteTransportKind
            switch pairKind {
            case .tailscale:
                transportKind = .tailscale
            case .lan:
                transportKind = .lan
            case .publicEndpoint:
                transportKind = .publicEndpoint
            }
            candidates.append(RouteCandidate(origin: normalized, kind: transportKind))
        }
        return candidates.sorted { lhs, rhs in
            if lhs.kind.preferenceRank != rhs.kind.preferenceRank {
                return lhs.kind.preferenceRank < rhs.kind.preferenceRank
            }
            return lhs.origin < rhs.origin
        }
    }

    /// Runs a single parallel race across explicit origins plus any mDNS-discovered LAN endpoints.
    public func race(rawOrigins: [String], discoveryWindow: Duration = .milliseconds(500)) async throws -> RouteProbeOutcome {
        var combined = rawOrigins
        if let discoverer = lanDiscoverer {
            let discovered = await discoverer.discoverServices(timeout: discoveryWindow)
            combined.append(contentsOf: discovered)
        }
        let candidates = Self.sanitizeCandidates(
            rawOrigins: combined,
            allowDebugLoopbackHTTP: allowDebugLoopbackHTTP
        )
        return try await race(candidates: candidates)
    }

    /// Executes the core **1.5s parallel race** across Tailscale / LAN / Public candidates:
    /// - Any direct route succeeding before the 1.5s deadline wins immediately.
    /// - A faster public route is buffered until either all direct probes fail or the 1.5s direct
    ///   window elapses (auto-switching at 1.5s when direct routes blackhole).
    public func race(candidates: [RouteCandidate]) async throws -> RouteProbeOutcome {
        if Task.isCancelled {
            throw RouteRaceError.cancelled
        }
        let sanitized = candidates.filter { candidate in
            if case .valid = PairCodeURIValidator.validateDirectRouteOrigin(
                candidate.origin,
                allowDebugLoopbackHTTP: allowDebugLoopbackHTTP
            ) {
                return true
            }
            return false
        }
        guard !sanitized.isEmpty else {
            throw RouteRaceError.noCandidates
        }

        let hasDirect = sanitized.contains { $0.kind.isDirect }
        let prober = self.prober
        let probeTimeout = self.probeTimeout
        let directWindow = self.directRaceWindow

        enum RaceEvent: Sendable {
            case probeFinished(RouteCandidate, Result<RouteProbeOutcome, RouteRaceError>)
            case directWindowElapsed
        }

        let outcome: RouteProbeOutcome? = await withTaskGroup(of: RaceEvent.self) { group -> RouteProbeOutcome? in
            for candidate in sanitized {
                group.addTask {
                    do {
                        let res = try await prober.probe(candidate: candidate, timeout: probeTimeout)
                        return .probeFinished(candidate, .success(res))
                    } catch {
                        return .probeFinished(candidate, .failure(.allRoutesFailed))
                    }
                }
            }

            if hasDirect {
                group.addTask {
                    try? await Task.sleep(for: directWindow)
                    return .directWindowElapsed
                }
            }

            var remainingDirect = sanitized.filter { $0.kind.isDirect }.count
            var remainingTotal = sanitized.count
            var directWindowExpired = !hasDirect
            var bufferedPublic: RouteProbeOutcome?

            while let event = await group.next() {
                switch event {
                case .directWindowElapsed:
                    directWindowExpired = true
                    if let pub = bufferedPublic {
                        group.cancelAll()
                        return pub
                    }
                case let .probeFinished(candidate, result):
                    remainingTotal -= 1
                    if candidate.kind.isDirect {
                        remainingDirect -= 1
                    }
                    switch result {
                    case let .success(probeOutcome):
                        if candidate.kind.isDirect {
                            group.cancelAll()
                            return probeOutcome
                        }
                        if directWindowExpired || remainingDirect == 0 {
                            group.cancelAll()
                            return probeOutcome
                        }
                        if bufferedPublic == nil {
                            bufferedPublic = probeOutcome
                        }
                    case .failure:
                        if remainingDirect == 0, let pub = bufferedPublic {
                            group.cancelAll()
                            return pub
                        }
                    }

                    if remainingTotal == 0 {
                        group.cancelAll()
                        return bufferedPublic
                    }
                }
            }

            return bufferedPublic
        }

        guard let outcome else {
            throw RouteRaceError.allRoutesFailed
        }
        activeWinner = outcome
        return outcome
    }

    /// Starts observing network handovers (Wi-Fi <-> 5G) and automatically re-runs the race
    /// whenever connectivity switches or recovers.
    public func startObservingNetworkChanges(
        rawOrigins: [String],
        onWinner: @escaping @Sendable (RouteProbeOutcome) async -> Void
    ) {
        stopObservingNetworkChanges()
        guard let observer = pathObserver else {
            return
        }
        let initialGeneration = observer.pathGeneration
        networkWatchTask = Task { [weak self] in
            var lastGen = initialGeneration
            while !Task.isCancelled {
                await observer.waitForPathChange(since: lastGen)
                if Task.isCancelled {
                    break
                }
                lastGen = observer.pathGeneration
                guard observer.isOnline, let self else {
                    continue
                }
                if let winner = try? await self.race(rawOrigins: rawOrigins) {
                    await onWinner(winner)
                }
            }
        }
    }

    /// Stops automatic network-change re-racing.
    public func stopObservingNetworkChanges() {
        networkWatchTask?.cancel()
        networkWatchTask = nil
    }
}

#if canImport(Network)
/// Live Bonjour / mDNS browser discovering `_fdbase._tcp` LAN instances advertised by NSH.
public struct BonjourLANServiceDiscoverer: LANServiceDiscovering, Sendable {
    private let serviceType: String

    public init(serviceType: String = RouteRacer.mdnsServiceType) {
        self.serviceType = serviceType
    }

    public func discoverServices(timeout: Duration) async -> [String] {
        let browser = NWBrowser(
            for: .bonjourWithTXTRecord(type: serviceType, domain: "local."),
            using: .tcp
        )
        let queue = DispatchQueue(label: "com.fdbase.networking.mdns-browser", qos: .utility)

        let collected = await withCheckedContinuation { (continuation: CheckedContinuation<[String], Never>) in
            let state = BoxedDiscoveryState(continuation: continuation)
            browser.browseResultsChangedHandler = { results, _ in
                var urls: [String] = []
                for result in results {
                    if case let .service(name, _, domain, _) = result.endpoint {
                        var scheme = "https"
                        var port = 8443
                        if case let .bonjour(record) = result.metadata {
                            if let rawScheme = record.dictionary["scheme"], rawScheme == "http" {
                                scheme = "http"
                            }
                            if let rawPort = record.dictionary["port"], let parsed = Int(rawPort), (1...65_535).contains(parsed) {
                                port = parsed
                            }
                        }
                        let cleanDomain = domain.hasSuffix(".") ? String(domain.dropLast()) : domain
                        urls.append("\(scheme)://\(name).\(cleanDomain):\(port)")
                    }
                }
                state.record(urls)
            }
            browser.start(queue: queue)
            let secs = Double(timeout.components.seconds)
                + Double(timeout.components.attoseconds) / 1e18
            queue.asyncAfter(deadline: .now() + max(0.1, secs)) {
                browser.cancel()
                state.finish()
            }
        }
        return collected
    }
}

private final class BoxedDiscoveryState: Sendable {
    private struct Inner: Sendable {
        var urls: [String] = []
        var finished: Bool = false
    }

    private let lock = OSAllocatedUnfairLock(initialState: Inner())
    private let continuationLock: OSAllocatedUnfairLock<CheckedContinuation<[String], Never>?>

    init(continuation: CheckedContinuation<[String], Never>) {
        self.continuationLock = OSAllocatedUnfairLock(initialState: continuation)
    }

    func record(_ newURLs: [String]) {
        lock.withLock { inner in
            guard !inner.finished else { return }
            inner.urls = newURLs
        }
    }

    func finish() {
        let urls = lock.withLock { inner -> [String]? in
            guard !inner.finished else { return nil }
            inner.finished = true
            return inner.urls
        }
        guard let urls else { return }
        let cont = continuationLock.withLock { stored -> CheckedContinuation<[String], Never>? in
            let current = stored
            stored = nil
            return current
        }
        cont?.resume(returning: urls)
    }
}
#endif
