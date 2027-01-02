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
    case directWss
    case relay

    public var isDirect: Bool { self != .relay }
    public var isLocalDirect: Bool { self == .tailscale || self == .lan }
    public var isRelay: Bool { self == .relay }

    public var preferenceRank: Int {
        switch self {
        case .tailscale: return 0
        case .lan: return 1
        case .directWss: return 2
        case .relay: return 3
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
    public let verifiedHostID: String?

    public init(candidate: RouteCandidate, latencyMs: Int, statusCode: Int = 200, verifiedHostID: String? = nil) {
        self.candidate = candidate
        self.latencyMs = latencyMs
        self.statusCode = statusCode
        self.verifiedHostID = verifiedHostID
    }
}

/// Failure modes produced by [`RouteRacer`].
public enum RouteRaceError: Error, Sendable, Equatable {
    case noCandidates
    case allRoutesFailed
    case captivePortalOrIdentityMismatch
    case cancelled
}

/// Rejects Captive Portal 200 HTML / 302 redirects by requiring 2xx JSON containing expected `host_id`.
public enum RouteProbeResponseValidator: Sendable {
    private struct IdentityPayload: Decodable {
        let hostID: String?, serverID: String?, hostIdentityProof: String?
        enum CodingKeys: String, CodingKey { case hostID = "host_id", serverID = "server_id", hostIdentityProof = "host_identity_proof" }
    }
    public static func validate(statusCode: Int, body: Data, expectedHostID: String?) throws -> String {
        guard (200...299).contains(statusCode), !body.isEmpty,
              let d = try? JSONDecoder().decode(IdentityPayload.self, from: body),
              let id = (d.hostID ?? d.serverID ?? d.hostIdentityProof)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !id.isEmpty else { throw RouteRaceError.captivePortalOrIdentityMismatch }
        if let exp = expectedHostID?.trimmingCharacters(in: .whitespacesAndNewlines), !exp.isEmpty, id != exp {
            throw RouteRaceError.captivePortalOrIdentityMismatch
        }
        return id
    }
}

/// Abstraction for probing a candidate route (e.g. `GET /api/v1/capabilities`), injectable for tests.
public protocol RouteProbing: Sendable {
    func probe(candidate: RouteCandidate, timeout: Duration) async throws -> RouteProbeOutcome
}

/// Abstraction for local LAN `_fdbase._tcp` mDNS discovery, injectable for deterministic tests.
public protocol LANServiceDiscovering: Sendable {
    func discoverServices(timeout: Duration) async -> [String]
    func discoverServicesStream(timeout: Duration) -> AsyncStream<String>
}

public extension LANServiceDiscovering {
    func discoverServicesStream(timeout: Duration) -> AsyncStream<String> {
        AsyncStream { cont in
            let task = Task {
                for origin in await self.discoverServices(timeout: timeout) where !Task.isCancelled { cont.yield(origin) }
                cont.finish()
            }
            cont.onTermination = { _ in task.cancel() }
        }
    }
}

/// Default HTTP prober targeting `/api/v1/capabilities` over `URLSession`.
public struct URLSessionRouteProber: RouteProbing, Sendable {
    private let session: URLSession
    private let probePath: String
    private let expectedHostID: String?

    public init(session: URLSession = .shared, probePath: String = "/api/v1/capabilities", expectedHostID: String? = nil) {
        self.session = session
        self.probePath = probePath
        self.expectedHostID = expectedHostID
    }

    public func probe(candidate: RouteCandidate, timeout: Duration) async throws -> RouteProbeOutcome {
        let httpOrigin = candidate.origin.hasPrefix("wss://") ? "https://" + candidate.origin.dropFirst(6)
            : (candidate.origin.hasPrefix("ws://") ? "http://" + candidate.origin.dropFirst(5) : candidate.origin)
        let normalizedBase = httpOrigin.hasSuffix("/")
            ? String(httpOrigin.dropLast())
            : httpOrigin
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
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw RouteRaceError.allRoutesFailed
        }
        let verifiedID = try RouteProbeResponseValidator.validate(statusCode: http.statusCode, body: data, expectedHostID: expectedHostID)
        let elapsed = started.duration(to: clock.now)
        let ms = Int(elapsed.components.seconds * 1000)
            + Int(elapsed.components.attoseconds / 1_000_000_000_000_000)
        return RouteProbeOutcome(
            candidate: candidate,
            latencyMs: max(0, ms),
            statusCode: http.statusCode,
            verifiedHostID: verifiedID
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
    public static let defaultDirectUpgradeProbeInterval: Duration = .seconds(300)
    public static let defaultDirectUpgradeHysteresis: Duration = .seconds(30)

    private let prober: any RouteProbing
    private let lanDiscoverer: (any LANServiceDiscovering)?
    private let pathObserver: (any NetworkPathObserving)?
    private let directRaceWindow: Duration
    private let probeTimeout: Duration
    private let directUpgradeProbeInterval: Duration
    private let directUpgradeHysteresis: Duration
    private let expectedHostID: String?
    private let allowDebugLoopbackHTTP: Bool
    private let allowE2EEWebSocket: Bool

    private var activeWinner: RouteProbeOutcome?
    private var networkWatchTask: Task<Void, Never>?
    private var directUpgradeTask: Task<Void, Never>?

    public init(
        prober: any RouteProbing = URLSessionRouteProber(),
        lanDiscoverer: (any LANServiceDiscovering)? = nil,
        pathObserver: (any NetworkPathObserving)? = nil,
        directRaceWindow: Duration = RouteRacer.defaultDirectRaceWindow,
        probeTimeout: Duration = RouteRacer.defaultProbeTimeout,
        directUpgradeProbeInterval: Duration = RouteRacer.defaultDirectUpgradeProbeInterval,
        directUpgradeHysteresis: Duration = RouteRacer.defaultDirectUpgradeHysteresis,
        expectedHostID: String? = nil,
        allowDebugLoopbackHTTP: Bool = false,
        allowE2EEWebSocket: Bool = false
    ) {
        self.prober = prober
        self.lanDiscoverer = lanDiscoverer
        self.pathObserver = pathObserver
        self.directRaceWindow = directRaceWindow
        self.probeTimeout = probeTimeout
        self.directUpgradeProbeInterval = directUpgradeProbeInterval
        self.directUpgradeHysteresis = directUpgradeHysteresis
        self.expectedHostID = expectedHostID
        self.allowDebugLoopbackHTTP = allowDebugLoopbackHTTP
        self.allowE2EEWebSocket = allowE2EEWebSocket
    }

    public func currentWinner() -> RouteProbeOutcome? {
        activeWinner
    }

    /// Filters, validates, classifies, and deduplicates raw candidate origins (dropping container bridges).
    public static func sanitizeCandidates(
        rawOrigins: [String],
        relayOrigins: [String] = [],
        allowDebugLoopbackHTTP: Bool = false,
        allowE2EEWebSocket: Bool = false
    ) -> [RouteCandidate] {
        var seen: Set<String> = []
        var candidates: [RouteCandidate] = []
        for raw in rawOrigins {
            let result = PairCodeURIValidator.validateDirectRouteOrigin(
                raw,
                allowDebugLoopbackHTTP: allowDebugLoopbackHTTP,
                allowE2EEWebSocket: allowE2EEWebSocket
            )
            guard case let .valid(normalized) = result, seen.insert(normalized).inserted else { continue }
            candidates.append(RouteCandidate(origin: normalized, kind: mapPairKind(PairCodeURIValidator.classifyRouteKind(origin: normalized))))
        }
        for rawRelay in relayOrigins {
            let result = PairCodeURIValidator.validateOrigin(
                rawRelay,
                allowDebugLoopbackHTTP: allowDebugLoopbackHTTP,
                allowE2EEWebSocket: allowE2EEWebSocket
            )
            guard case let .valid(normalized) = result, seen.insert(normalized).inserted else { continue }
            candidates.append(RouteCandidate(origin: normalized, kind: .relay))
        }
        return candidates.sorted { lhs, rhs in
            lhs.kind.preferenceRank != rhs.kind.preferenceRank
                ? lhs.kind.preferenceRank < rhs.kind.preferenceRank
                : lhs.origin < rhs.origin
        }
    }

    /// Runs a single parallel 4-tier race with streaming mDNS injection (zero serial wait).
    public func race(rawOrigins: [String], relayOrigins: [String] = [], discoveryWindow: Duration = .milliseconds(500)) async throws -> RouteProbeOutcome {
        let candidates = Self.sanitizeCandidates(
            rawOrigins: rawOrigins,
            relayOrigins: relayOrigins,
            allowDebugLoopbackHTTP: allowDebugLoopbackHTTP,
            allowE2EEWebSocket: allowE2EEWebSocket
        )
        return try await race(candidates: candidates, discoveryWindow: discoveryWindow, enableMDNS: true)
    }

    /// Executes the core **1.5s 4-tier parallel race** across Tailscale / LAN / Direct WSS / Relay.
    public func race(candidates: [RouteCandidate], discoveryWindow: Duration = .milliseconds(500), enableMDNS: Bool = false) async throws -> RouteProbeOutcome {
        if Task.isCancelled { throw RouteRaceError.cancelled }
        let isCellular = pathObserver?.interfaceKind == .cellular
        let sanitized = filterCandidates(candidates, pruneLANOnCellular: isCellular)
        let activeDiscoverer: (any LANServiceDiscovering)? = (enableMDNS && !isCellular) ? lanDiscoverer : nil
        guard !sanitized.isEmpty || activeDiscoverer != nil else { throw RouteRaceError.noCandidates }
        guard let outcome = await executeRace(candidates: sanitized, discoverer: activeDiscoverer, discoveryWindow: discoveryWindow) else {
            throw RouteRaceError.allRoutesFailed
        }
        activeWinner = outcome
        return outcome
    }

    public func startBackgroundDirectUpgrade(rawOrigins: [String], onUpgrade: @escaping @Sendable (RouteProbeOutcome) async -> Void) {
        stopBackgroundDirectUpgrade()
        let interval = directUpgradeProbeInterval, hysteresis = directUpgradeHysteresis
        directUpgradeTask = Task { [weak self] in
            while !Task.isCancelled {
                guard (try? await Task.sleep(for: interval)) != nil, let self, !Task.isCancelled else { break }
                guard await self.isOnRelayAndOnline(), await self.probeBestDirect(rawOrigins: rawOrigins) != nil else { continue }
                guard (try? await Task.sleep(for: hysteresis)) != nil, !Task.isCancelled else { break }
                guard await self.isOnRelayAndOnline(), let confirmed = await self.probeBestDirect(rawOrigins: rawOrigins) else { continue }
                await self.setWinner(confirmed)
                await onUpgrade(confirmed)
            }
        }
    }

    public func stopBackgroundDirectUpgrade() { directUpgradeTask?.cancel(); directUpgradeTask = nil }

    private func isOnRelayAndOnline() -> Bool { activeWinner?.candidate.kind == .relay && (pathObserver?.isOnline ?? true) }
    private func setWinner(_ outcome: RouteProbeOutcome) { activeWinner = outcome }

    private func probeBestDirect(rawOrigins: [String]) async -> RouteProbeOutcome? {
        let isCellular = pathObserver?.interfaceKind == .cellular
        let direct = filterCandidates(
            Self.sanitizeCandidates(rawOrigins: rawOrigins, allowDebugLoopbackHTTP: allowDebugLoopbackHTTP, allowE2EEWebSocket: allowE2EEWebSocket),
            pruneLANOnCellular: isCellular
        ).filter { $0.kind.isDirect }
        let disc: (any LANServiceDiscovering)? = isCellular ? nil : lanDiscoverer
        guard !direct.isEmpty || disc != nil else { return nil }
        return await executeRace(candidates: direct, discoverer: disc, discoveryWindow: min(directRaceWindow, .milliseconds(500)))
    }

    private func filterCandidates(_ candidates: [RouteCandidate], pruneLANOnCellular: Bool) -> [RouteCandidate] {
        var seen: Set<String> = []
        return candidates.filter { c in
            if pruneLANOnCellular && c.kind == .lan { return false }
            guard seen.insert(c.origin).inserted else { return false }
            let res = c.kind == .relay
                ? PairCodeURIValidator.validateOrigin(c.origin, allowDebugLoopbackHTTP: allowDebugLoopbackHTTP, allowE2EEWebSocket: allowE2EEWebSocket)
                : PairCodeURIValidator.validateDirectRouteOrigin(c.origin, allowDebugLoopbackHTTP: allowDebugLoopbackHTTP, allowE2EEWebSocket: allowE2EEWebSocket)
            if case .valid = res { return true }
            return false
        }
    }

    private func executeRace(candidates: [RouteCandidate], discoverer: (any LANServiceDiscovering)?, discoveryWindow: Duration) async -> RouteProbeOutcome? {
        enum Ev: Sendable { case disc(RouteCandidate), discDone, done(RouteCandidate, Result<RouteProbeOutcome, RouteRaceError>), timeout }
        let prober = self.prober, timeout = self.probeTimeout, window = self.directRaceWindow
        let expID = self.expectedHostID, allowHTTP = self.allowDebugLoopbackHTTP, allowWS = self.allowE2EEWebSocket
        let hasPotDirect = candidates.contains { $0.kind.isDirect } || discoverer != nil
        let (stream, cont) = AsyncStream<Ev>.makeStream()
        let bag = RaceTaskBag()
        for c in candidates { bag.add(Task { cont.yield(.done(c, await Self.runProbe(c, prober: prober, timeout: timeout, expectedHostID: expID))) }) }
        if let discoverer {
            let initSet = Set(candidates.map(\.origin))
            bag.add(Task {
                var seen = initSet
                for await raw in discoverer.discoverServicesStream(timeout: discoveryWindow) where !Task.isCancelled {
                    guard case let .valid(n) = PairCodeURIValidator.validateDirectRouteOrigin(raw, allowDebugLoopbackHTTP: allowHTTP, allowE2EEWebSocket: allowWS),
                          seen.insert(n).inserted else { continue }
                    let c = RouteCandidate(origin: n, kind: Self.mapPairKind(PairCodeURIValidator.classifyRouteKind(origin: n)))
                    cont.yield(.disc(c))
                    bag.add(Task { cont.yield(.done(c, await Self.runProbe(c, prober: prober, timeout: timeout, expectedHostID: expID))) })
                }
                cont.yield(.discDone)
            })
        }
        if hasPotDirect { bag.add(Task { if (try? await Task.sleep(for: window)) != nil { cont.yield(.timeout) } }) }

        var remLocal = candidates.filter { $0.kind.isLocalDirect }.count, remDirect = candidates.filter { $0.kind.isDirect }.count, remTotal = candidates.count
        var discActive = discoverer != nil, expired = !hasPotDirect, bufWss: RouteProbeOutcome?, bufRelay: RouteProbeOutcome?
        defer { bag.cancelAll(); cont.finish() }
        for await ev in stream {
            if Task.isCancelled { return nil }
            switch ev {
            case let .disc(c): remTotal += 1; if c.kind.isDirect { remDirect += 1 }; if c.kind.isLocalDirect { remLocal += 1 }
            case .discDone:
                discActive = false
                if remLocal == 0, let w = bufWss { return w }
                if remDirect == 0, let r = bufRelay { return r }
                if remTotal == 0 { return bufWss ?? bufRelay }
            case .timeout: expired = true; if let w = bufWss ?? bufRelay { return w }
            case let .done(c, res):
                remTotal -= 1; if c.kind.isDirect { remDirect -= 1 }; if c.kind.isLocalDirect { remLocal -= 1 }
                if case let .success(out) = res {
                    if c.kind.isLocalDirect { return out }
                    if c.kind == .directWss {
                        if expired || (!discActive && remLocal == 0) { return out }
                        if bufWss == nil { bufWss = out }
                    } else {
                        if expired || (!discActive && remDirect == 0) { return out }
                        if bufRelay == nil { bufRelay = out }
                    }
                } else {
                    if !discActive && remLocal == 0, let w = bufWss { return w }
                    if !discActive && remDirect == 0, let r = bufRelay { return r }
                }
                if !discActive && remTotal == 0 { return bufWss ?? bufRelay }
            }
        }
        return bufWss ?? bufRelay
    }

    private static func runProbe(_ c: RouteCandidate, prober: any RouteProbing, timeout: Duration, expectedHostID: String?) async -> Result<RouteProbeOutcome, RouteRaceError> {
        do {
            let out = try await prober.probe(candidate: c, timeout: timeout)
            if let exp = expectedHostID?.trimmingCharacters(in: .whitespacesAndNewlines), !exp.isEmpty, out.verifiedHostID != exp {
                return .failure(.captivePortalOrIdentityMismatch)
            }
            return .success(out)
        } catch let e as RouteRaceError { return .failure(e) } catch { return .failure(.allRoutesFailed) }
    }

    private static func mapPairKind(_ kind: PairRouteKind) -> RouteTransportKind {
        switch kind { case .tailscale: return .tailscale; case .lan: return .lan; case .directWss: return .directWss; case .relay: return .relay }
    }

    /// Starts observing network handovers (Wi-Fi <-> 5G) and automatically re-runs the race
    /// whenever connectivity switches or recovers.
    public func startObservingNetworkChanges(
        rawOrigins: [String],
        relayOrigins: [String] = [],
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
                if let winner = try? await self.race(rawOrigins: rawOrigins, relayOrigins: relayOrigins) {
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

private final class RaceTaskBag: Sendable {
    private let state = OSAllocatedUnfairLock(initialState: (tasks: [Task<Void, Never>](), cancelled: false))
    func add(_ t: Task<Void, Never>) { if state.withLock({ s in if s.cancelled { return true }; s.tasks.append(t); return false }) { t.cancel() } }
    func cancelAll() { state.withLock { s -> [Task<Void, Never>] in s.cancelled = true; let a = s.tasks; s.tasks.removeAll(); return a }.forEach { $0.cancel() } }
}

#if canImport(Network)
/// Live Bonjour / mDNS browser discovering `_fdbase._tcp` LAN instances advertised by NSH.
public struct BonjourLANServiceDiscoverer: LANServiceDiscovering, Sendable {
    private let serviceType: String

    public init(serviceType: String = RouteRacer.mdnsServiceType) {
        self.serviceType = serviceType
    }

    public func discoverServicesStream(timeout: Duration) -> AsyncStream<String> {
        let serviceType = self.serviceType
        return AsyncStream { cont in
            let browser = NWBrowser(for: .bonjourWithTXTRecord(type: serviceType, domain: "local."), using: .tcp)
            let queue = DispatchQueue(label: "com.fdbase.networking.mdns-stream", qos: .utility)
            let seen = OSAllocatedUnfairLock(initialState: Set<String>()), done = OSAllocatedUnfairLock(initialState: false)
            browser.browseResultsChangedHandler = { results, _ in
                for r in results {
                    guard case let .service(name, _, domain, _) = r.endpoint else { continue }
                    var scheme = "https", port = 8443
                    if case let .bonjour(rec) = r.metadata {
                        if let s = rec.dictionary["scheme"], s == "http" || s == "ws" || s == "wss" { scheme = s }
                        if let p = rec.dictionary["port"], let n = Int(p), (1...65_535).contains(n) { port = n }
                    }
                    let url = "\(scheme)://\(name).\(domain.hasSuffix(".") ? String(domain.dropLast()) : domain):\(port)"
                    if seen.withLock({ $0.insert(url).inserted }) { cont.yield(url) }
                }
            }
            browser.start(queue: queue)
            let secs = Double(timeout.components.seconds) + Double(timeout.components.attoseconds) / 1e18
            queue.asyncAfter(deadline: .now() + max(0.05, secs)) {
                if done.withLock({ d -> Bool in if d { return false }; d = true; return true }) { browser.cancel(); cont.finish() }
            }
            cont.onTermination = { _ in done.withLock { $0 = true }; browser.cancel() }
        }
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
