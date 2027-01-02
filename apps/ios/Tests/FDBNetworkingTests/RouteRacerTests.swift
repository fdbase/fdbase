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
        let winner = try await racer.race(
            rawOrigins: [
                "https://100.88.12.3:8443",
                "https://192.168.1.42:8443",
                "https://172.17.0.1:8443", // Docker bridge must be filtered out
            ],
            relayOrigins: [
                "wss://relay.fdbase.com",
            ]
        )
        let elapsed = started.duration(to: clock.now)
        let elapsedMs = Int(elapsed.components.seconds * 1000)
            + Int(elapsed.components.attoseconds / 1_000_000_000_000_000)

        #expect(winner.candidate.kind == .relay)
        #expect(winner.candidate.origin == "wss://relay.fdbase.com")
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
                if candidate.kind == .directWss {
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
        #expect(recorded.first == .directWss)
        let latest = await racer.currentWinner()
        #expect(latest?.candidate.kind == .directWss)
    }

    @Test("4-tier ranking, Direct WSS > Relay, Captive Portal rejection, cellular LAN pruning, streaming mDNS & Relay upgrade hysteresis")
    func adr0009FourTierCaptivePortalCellularStreamingAndUpgrade() async throws {
        // 1. 4-tier classification & Direct WSS > faster Relay
        let ranked = RouteRacer.sanitizeCandidates(
            rawOrigins: ["wss://fdbase.example.com", "https://192.168.1.42:8443", "https://172.17.0.1:8443", "https://100.88.12.3:8443"],
            relayOrigins: ["wss://relay.fdbase.com"]
        )
        #expect(ranked.map(\.kind) == [.tailscale, .lan, .directWss, .relay])
        let wssProber = MockRouteProber { c, _ in
            switch c.kind {
            case .tailscale, .lan: throw RouteRaceError.allRoutesFailed
            case .directWss: try await Task.sleep(for: .milliseconds(70)); return RouteProbeOutcome(candidate: c, latencyMs: 70, verifiedHostID: "h1")
            case .relay: try await Task.sleep(for: .milliseconds(15)); return RouteProbeOutcome(candidate: c, latencyMs: 15, verifiedHostID: "h1")
            }
        }
        let wssWin = try await RouteRacer(prober: wssProber, directRaceWindow: .milliseconds(350), expectedHostID: "h1")
            .race(rawOrigins: ["https://192.168.1.42:8443", "wss://direct.fdbase.example"], relayOrigins: ["wss://relay.fdbase.com"])
        #expect(wssWin.candidate.kind == .directWss)

        // 2. Captive Portal rejection (200 HTML, 302 redirect, mismatched host_id JSON)
        let htmlH = "captive-html.local", redirH = "captive-302.local", wrongH = "wrong-host.local", okH = "valid-host.fdbase.test"
        StubURLProtocol.register(host: htmlH) { _ in StubHTTPResponse(statusCode: 200, headers: ["Content-Type": "text/html"], body: Data("<html>Portal</html>".utf8)) }
        StubURLProtocol.register(host: redirH) { _ in StubHTTPResponse(statusCode: 302, headers: ["Location": "https://portal.invalid"]) }
        StubURLProtocol.register(host: wrongH) { _ in StubHTTPResponse(statusCode: 200, json: #"{"host_id":"host_imposter"}"#) }
        StubURLProtocol.register(host: okH) { _ in StubHTTPResponse(statusCode: 200, json: #"{"host_id":"host_expected"}"#) }
        defer { [htmlH, redirH, wrongH, okH].forEach(StubURLProtocol.unregister(host:)) }
        let httpProber = URLSessionRouteProber(session: StubURLProtocol.makeSession(), expectedHostID: "host_expected")
        for bad in [htmlH, redirH, wrongH] {
            await #expect(throws: RouteRaceError.captivePortalOrIdentityMismatch) {
                _ = try await httpProber.probe(candidate: RouteCandidate(origin: "https://\(bad)", kind: .lan), timeout: .seconds(1))
            }
        }
        let cpWin = try await RouteRacer(prober: httpProber, directRaceWindow: .milliseconds(250), expectedHostID: "host_expected")
            .race(rawOrigins: ["https://\(htmlH)", "https://\(redirH)", "https://\(wrongH)", "wss://\(okH)"])
        #expect(cpWin.candidate.kind == .directWss && cpWin.verifiedHostID == "host_expected")

        // 3. Cellular pruning skips LAN & mDNS immediately (no 1.5s stall)
        let cellObs = ManualNetworkPathObserver(isOnline: true, interfaceKind: .cellular)
        let probedKinds = OSAllocatedUnfairLock(initialState: [RouteTransportKind]())
        let cellProber = MockRouteProber { c, _ in
            probedKinds.withLock { $0.append(c.kind) }
            if c.kind == .lan { try await Task.sleep(for: .seconds(10)); return RouteProbeOutcome(candidate: c, latencyMs: 10_000) }
            try await Task.sleep(for: .milliseconds(20)); return RouteProbeOutcome(candidate: c, latencyMs: 20)
        }
        struct StreamDisc: LANServiceDiscovering {
            let events: [(Int, String)], holdMs: Int
            func discoverServices(timeout: Duration) async -> [String] { _ = timeout; return events.map(\.1) }
            func discoverServicesStream(timeout: Duration) -> AsyncStream<String> {
                let evs = events, hold = holdMs
                return AsyncStream { cont in
                    let t = Task {
                        for (ms, u) in evs where !Task.isCancelled { if ms > 0 { try? await Task.sleep(for: .milliseconds(ms)) }; cont.yield(u) }
                        if hold > 0 && !Task.isCancelled { try? await Task.sleep(for: .milliseconds(hold)) }
                        cont.finish()
                    }
                    cont.onTermination = { _ in t.cancel() }
                }
            }
        }
        let clock = ContinuousClock(), tCell = clock.now
        let cellWin = try await RouteRacer(prober: cellProber, lanDiscoverer: StreamDisc(events: [(10, "https://192.168.1.99:8443")], holdMs: 1000), pathObserver: cellObs)
            .race(rawOrigins: ["https://192.168.1.42:8443"], relayOrigins: ["wss://relay.fdbase.com"])
        let cellMs = Int(tCell.duration(to: clock.now).components.seconds * 1000) + Int(tCell.duration(to: clock.now).components.attoseconds / 1_000_000_000_000_000)
        #expect(cellWin.candidate.kind == .relay && cellMs < 400 && !probedKinds.withLock { $0.contains(.lan) })

        // 4. Streaming mDNS injects concurrently without 500ms/1200ms serial wait
        let tMDNS = clock.now
        let mdnsWin = try await RouteRacer(
            prober: MockRouteProber { c, _ in let d = c.kind == .lan ? 20 : 80; try await Task.sleep(for: .milliseconds(d)); return RouteProbeOutcome(candidate: c, latencyMs: d) },
            lanDiscoverer: StreamDisc(events: [(10, "https://172.17.0.1:8443"), (15, "https://192.168.1.88:8443")], holdMs: 1200)
        ).race(rawOrigins: ["wss://fdbase.example.com"], relayOrigins: ["wss://relay.fdbase.com"], discoveryWindow: .milliseconds(1200))
        let mdnsMs = Int(tMDNS.duration(to: clock.now).components.seconds * 1000) + Int(tMDNS.duration(to: clock.now).components.attoseconds / 1_000_000_000_000_000)
        #expect(mdnsWin.candidate.kind == .lan && mdnsWin.candidate.origin == "https://192.168.1.88:8443" && mdnsMs < 350)

        // 5. Background direct upgrade from Relay enforces hysteresis debounce & ignores flapping direct routes
        let mode = OSAllocatedUnfairLock(initialState: 0), flapHits = OSAllocatedUnfairLock(initialState: 0)
        let upRacer = RouteRacer(
            prober: MockRouteProber { c, _ in
                if c.kind == .relay { return RouteProbeOutcome(candidate: c, latencyMs: 30) }
                switch mode.withLock({ $0 }) {
                case 0: throw RouteRaceError.allRoutesFailed
                case 1: let n = flapHits.withLock { $0 += 1; return $0 }; if n == 1 { return RouteProbeOutcome(candidate: c, latencyMs: 12) }; throw RouteRaceError.allRoutesFailed
                default: return RouteProbeOutcome(candidate: c, latencyMs: 10)
                }
            },
            directRaceWindow: .milliseconds(80), directUpgradeProbeInterval: .milliseconds(50), directUpgradeHysteresis: .milliseconds(80)
        )
        #expect((try await upRacer.race(rawOrigins: ["https://192.168.1.42:8443"], relayOrigins: ["wss://relay.fdbase.com"])).candidate.kind == .relay)
        let upgrades = OSAllocatedUnfairLock(initialState: [RouteTransportKind]())
        await upRacer.startBackgroundDirectUpgrade(rawOrigins: ["https://192.168.1.42:8443"]) { u in upgrades.withLock { $0.append(u.candidate.kind) } }
        mode.withLock { $0 = 1 }; try await Task.sleep(for: .milliseconds(190))
        let flapWinner = await upRacer.currentWinner()?.candidate.kind
        #expect(upgrades.withLock { $0.isEmpty } && flapWinner == .relay)
        mode.withLock { $0 = 2 }
        for _ in 0..<40 { if !upgrades.withLock({ $0.isEmpty }) { break }; try await Task.sleep(for: .milliseconds(25)) }
        await upRacer.stopBackgroundDirectUpgrade()
        let upgradedWinner = await upRacer.currentWinner()?.candidate.kind
        #expect(upgrades.withLock { $0.first } == .lan && upgradedWinner == .lan)
    }
}
