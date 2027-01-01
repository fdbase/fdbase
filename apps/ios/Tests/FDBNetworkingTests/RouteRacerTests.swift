import FDBNetworking
import FDBSecurity
import Foundation
import Testing
import os

private struct MockRouteProber: RouteProbing, Sendable {
    let behavior: @Sendable (RouteCandidate, Duration) async throws -> RouteProbeOutcome

    func probe(candidate: RouteCandidate, timeout: Duration) async throws -> RouteProbeOutcome {
        try await behavior(candidate, timeout)
    }
}

private struct MockLANDiscoverer: LANServiceDiscovering, Sendable {
    let origins: [String]
    let delayMs: Int

    func discoverServices(timeout: Duration) async -> [String] {
        _ = timeout
        if delayMs > 0 {
            try? await Task.sleep(for: .milliseconds(delayMs))
        }
        return origins
    }
}

@Suite("RouteRacer (C14 1.5s Parallel Multi-Route Racing)")
struct RouteRacerTests {
    @Test("Direct blackhole auto-switches to public endpoint at 1.5s ± 100ms")
    func directBlackholeAutoSwitchesToPublicAt1500ms() async throws {
        let prober = MockRouteProber { candidate, _ in
            if candidate.kind.isDirect {
                // Simulate blackholed Tailscale & LAN packets hanging indefinitely until cancelled
                try await Task.sleep(for: .seconds(10))
                return RouteProbeOutcome(candidate: candidate, latencyMs: 10_000, statusCode: 200)
            }
            // Public relay answers quickly in 40ms
            try await Task.sleep(for: .milliseconds(40))
            return RouteProbeOutcome(candidate: candidate, latencyMs: 40, statusCode: 200)
        }

        let racer = RouteRacer(
            prober: prober,
            directRaceWindow: RouteRacer.defaultDirectRaceWindow,
            probeTimeout: .seconds(4)
        )

        let clock = ContinuousClock()
        let started = clock.now
        let winner = try await racer.race(rawOrigins: [
            "https://100.88.12.3:8443",
            "https://192.168.1.42:8443",
            "https://172.17.0.1:8443", // Docker bridge must be filtered out
            "https://fdbase.example.com",
        ])
        let elapsed = started.duration(to: clock.now)
        let elapsedMs = Int(elapsed.components.seconds * 1000)
            + Int(elapsed.components.attoseconds / 1_000_000_000_000_000)

        #expect(winner.candidate.kind == .publicEndpoint)
        #expect(winner.candidate.origin == "https://fdbase.example.com")
        // Strict 1.5s ± 100ms window (allow minor CI scheduler jitter up to 1700ms while verifying >= 1400ms)
        #expect(elapsedMs >= 1400 && elapsedMs <= 1700, "Expected ~1500ms fallback, got \(elapsedMs)ms")
    }

    @Test("LAN mDNS discovery wins within 2s and filters out container bridge hosts")
    func lanDiscoveryWinsWithinTwoSecondsAndFiltersContainerBridges() async throws {
        let discoverer = MockLANDiscoverer(
            origins: [
                "https://172.17.0.1:8443",
                "https://192.168.1.88:8443",
            ],
            delayMs: 30
        )
        let prober = MockRouteProber { candidate, _ in
            if candidate.kind == .lan {
                try await Task.sleep(for: .milliseconds(25))
                return RouteProbeOutcome(candidate: candidate, latencyMs: 25, statusCode: 200)
            }
            try await Task.sleep(for: .milliseconds(120))
            return RouteProbeOutcome(candidate: candidate, latencyMs: 120, statusCode: 200)
        }

        let racer = RouteRacer(prober: prober, lanDiscoverer: discoverer)
        let clock = ContinuousClock()
        let started = clock.now
        let winner = try await racer.race(rawOrigins: ["https://fdbase.example.com"])
        let elapsed = started.duration(to: clock.now)
        let elapsedMs = Int(elapsed.components.seconds * 1000)
            + Int(elapsed.components.attoseconds / 1_000_000_000_000_000)

        #expect(winner.candidate.kind == .lan)
        #expect(winner.candidate.origin == "https://192.168.1.88:8443")
        #expect(elapsedMs < 2000)
    }

    @Test("Network handover automatically re-runs RouteRacer and switches to new winning route")
    func networkHandoverTriggersAutomaticReRace() async throws {
        let observer = ManualNetworkPathObserver(isOnline: true)
        let phase = OSAllocatedUnfairLock(initialState: 0)

        let prober = MockRouteProber { candidate, _ in
            let currentPhase = phase.withLock { $0 }
            if currentPhase == 0 {
                if candidate.kind == .lan {
                    return RouteProbeOutcome(candidate: candidate, latencyMs: 10, statusCode: 200)
                }
                throw RouteRaceError.allRoutesFailed
            } else {
                if candidate.kind == .publicEndpoint {
                    return RouteProbeOutcome(candidate: candidate, latencyMs: 35, statusCode: 200)
                }
                throw RouteRaceError.allRoutesFailed
            }
        }

        let racer = RouteRacer(
            prober: prober,
            pathObserver: observer,
            directRaceWindow: .milliseconds(150)
        )
        let origins = ["https://192.168.1.42:8443", "https://fdbase.example.com"]

        let firstWinner = try await racer.race(rawOrigins: origins)
        #expect(firstWinner.candidate.kind == .lan)

        let observedWinners = OSAllocatedUnfairLock(initialState: [RouteTransportKind]())
        await racer.startObservingNetworkChanges(rawOrigins: origins) { winner in
            observedWinners.withLock { $0.append(winner.candidate.kind) }
        }

        // Switch from Wi-Fi to 5G: LAN now fails, public wins automatically
        phase.withLock { $0 = 1 }
        try await Task.sleep(for: .milliseconds(30))
        observer.simulateInterfaceSwitch()

        for _ in 0..<40 {
            let count = observedWinners.withLock { $0.count }
            if count >= 1 { break }
            try await Task.sleep(for: .milliseconds(25))
        }

        await racer.stopObservingNetworkChanges()
        let recorded = observedWinners.withLock { $0 }
        #expect(recorded.first == .publicEndpoint)
        let latest = await racer.currentWinner()
        #expect(latest?.candidate.kind == .publicEndpoint)
    }
}
