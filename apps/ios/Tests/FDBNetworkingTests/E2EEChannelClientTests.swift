import FDBCore
import FDBNetworking
import FDBSecurity
import Foundation
import Testing
import os

private final class MockE2EEServerPeer: Sendable {
    private struct State: Sendable {
        var handshake: NoiseIKHandshakeState; var transport: NoiseTransportState?; var closed = false
        var incoming: [E2EEWebSocketMessage] = []; var waiters: [CheckedContinuation<E2EEWebSocketMessage, any Error>] = []
        var envelopes: [E2EEMultiplexEnvelope] = []; var frameTypes: [RelayBinaryFrameType] = []; var linkIDs: [UInt32] = []; var subscribeRevs: [Int64?] = []
        var sendDelay: Duration; var serverHello: E2EEHandshakeHello; var rpcHandler: (@Sendable (E2EEMultiplexEnvelope) -> E2EERPCResponse)?
    }
    let routeMode: RemoteRouteMode; let linkID: UInt32
    private let state: OSAllocatedUnfairLock<State>

    init(
        routeMode: RemoteRouteMode, hostStaticDH: RemoteDHKeyPair, linkID: UInt32 = 1,
        serverHello: E2EEHandshakeHello = E2EEHandshakeHello(protocolVersion: 1, hostVersion: "1.2.0", minClientVersion: "1.0.0", minHostVersion: "1.0.0", hostID: "fdb_host_alpha"),
        sendDelay: Duration = .zero, rpcHandler: (@Sendable (E2EEMultiplexEnvelope) -> E2EERPCResponse)? = nil
    ) throws {
        self.routeMode = routeMode; self.linkID = linkID
        let hs = try NoiseIKHandshakeState(isInitiator: false, routeMode: routeMode, localStatic: hostStaticDH)
        self.state = OSAllocatedUnfairLock(initialState: State(handshake: hs, sendDelay: sendDelay, serverHello: serverHello, rpcHandler: rpcHandler))
        if routeMode == .relay { deliver(.text(#"{"type":"presence","host_id":"fdb_host_alpha","online":true,"session_epoch":1,"active_links":1}"#)); deliver(.text(#"{"type":"open","link_id":\#(linkID),"device_pub":"dev","protocol_version":1,"client_version":"1.0.0"}"#)) }
    }

    var isClosed: Bool { state.withLock { $0.closed } }
    var receivedEnvelopes: [E2EEMultiplexEnvelope] { state.withLock { $0.envelopes } }
    var receivedFrameTypes: [RelayBinaryFrameType] { state.withLock { $0.frameTypes } }
    var receivedLinkIDs: [UInt32] { state.withLock { $0.linkIDs } }
    var receivedSubscribeRevs: [Int64?] { state.withLock { $0.subscribeRevs } }
    func makeConnection() -> MockWS { MockWS(peer: self) }
    func pushEvent(rev: Int64, event: String, data: String) throws { try push(E2EEMultiplexEnvelope(kind: "sse_event", rev: rev, event: event, data: data), frameType: .data) }

    private func push(_ env: E2EEMultiplexEnvelope, frameType: RelayBinaryFrameType) throws {
        let pt = try JSONEncoder().encode(env)
        let wire: Data = try state.withLock { s in guard var t = s.transport else { throw E2EEChannelError.notConnected }; let ct = try t.encrypt(plaintext: pt); s.transport = t; return try RelayBinaryFrameCodec.encode(frameType: frameType, linkID: linkID, payload: ct) }
        deliver(.data(wire))
    }

    fileprivate func handleSend(_ message: E2EEWebSocketMessage) async throws {
        let d = state.withLock { $0.sendDelay }; if d > .zero { try await Task.sleep(for: d) }
        guard case let .data(raw) = message else { return }
        let f = try RelayBinaryFrameCodec.decode(raw); state.withLock { $0.linkIDs.append(f.linkID) }
        if f.frameType == .handshake {
            let reply: Data = try state.withLock { s in _ = try s.handshake.readMessage1(f.payload); let (m2, t) = try s.handshake.writeMessage2(payload: try JSONEncoder().encode(s.serverHello)); s.transport = t; return try RelayBinaryFrameCodec.encode(frameType: .handshake, linkID: f.linkID, payload: m2) }
            deliver(.data(reply)); return
        }
        let (env, rpcHandler) = try state.withLock { s -> (E2EEMultiplexEnvelope, (@Sendable (E2EEMultiplexEnvelope) -> E2EERPCResponse)?) in
            guard var t = s.transport else { throw E2EEChannelError.notConnected }; let pt = try t.decrypt(ciphertext: f.payload); s.transport = t
            let env = try JSONDecoder().decode(E2EEMultiplexEnvelope.self, from: pt); s.envelopes.append(env); s.frameTypes.append(f.frameType); if env.kind == "sse_sub" { s.subscribeRevs.append(env.lastRev) }; return (env, s.rpcHandler)
        }
        if env.kind == "rpc_req", let id = env.reqID {
            let r = rpcHandler?(env) ?? E2EERPCResponse(reqID: id, status: 200, bodyBase64: Data(#"{"ok":true}"#.utf8).base64EncodedString())
            try push(E2EEMultiplexEnvelope(kind: "rpc_res", reqID: r.reqID, status: r.status, headers: r.headers, bodyBase64: r.bodyBase64, error: r.error), frameType: .data)
        }
    }

    fileprivate func receiveNext() async throws -> E2EEWebSocketMessage {
        try await withCheckedThrowingContinuation { cont in
            let imm: Result<E2EEWebSocketMessage, any Error>? = state.withLock { s in if !s.incoming.isEmpty { return .success(s.incoming.removeFirst()) }; if s.closed { return .failure(E2EEChannelError.disconnected) }; s.waiters.append(cont); return nil }
            if let imm { cont.resume(with: imm) }
        }
    }

    fileprivate func markClosed() {
        let ws = state.withLock { s -> [CheckedContinuation<E2EEWebSocketMessage, any Error>] in s.closed = true; let out = s.waiters; s.waiters.removeAll(); return out }
        ws.forEach { $0.resume(throwing: E2EEChannelError.disconnected) }
    }

    private func deliver(_ msg: E2EEWebSocketMessage) {
        let w = state.withLock { s -> CheckedContinuation<E2EEWebSocketMessage, any Error>? in if !s.waiters.isEmpty { return s.waiters.removeFirst() }; s.incoming.append(msg); return nil }
        w?.resume(returning: msg)
    }
}

private final class MockWS: E2EEWebSocketConnection, Sendable {
    private let peer: MockE2EEServerPeer; init(peer: MockE2EEServerPeer) { self.peer = peer }
    func send(_ message: E2EEWebSocketMessage) async throws { try await peer.handleSend(message) }
    func receive() async throws -> E2EEWebSocketMessage { try await peer.receiveNext() }
    func close(code: URLSessionWebSocketTask.CloseCode, reason: Data?) async { _ = (code, reason); peer.markClosed() }
}

private final class MockConnector: E2EEWebSocketConnecting, Sendable {
    private let factory: @Sendable (URL) throws -> MockE2EEServerPeer; private let store = OSAllocatedUnfairLock(initialState: [MockE2EEServerPeer]())
    init(_ factory: @escaping @Sendable (URL) throws -> MockE2EEServerPeer) { self.factory = factory }
    func connect(url: URL, headers: [String: String]) async throws -> any E2EEWebSocketConnection { _ = headers; let p = try factory(url); store.withLock { $0.append(p) }; return p.makeConnection() }
    var peers: [MockE2EEServerPeer] { store.withLock { $0 } }
}

private struct StaticProber: RouteProbing, Sendable {
    let fn: @Sendable (RouteCandidate, Duration) async throws -> RouteProbeOutcome
    func probe(candidate: RouteCandidate, timeout: Duration) async throws -> RouteProbeOutcome { try await fn(candidate, timeout) }
}

@Suite("E2EEChannelClient (ADR-0009 4-Tier Racing -> Noise_IK -> Binary WS Multiplexing)")
struct E2EEChannelClientTests {
    @Test("End-to-end encrypted RPC and SSE event streaming over winning 4-tier route")
    func endToEndEncryptedRPCAndEventStreaming() async throws {
        let hostDH = RemoteDHKeyPair(), clientDH = RemoteDHKeyPair()
        let prober = StaticProber { c, _ in
            if c.kind == .tailscale { return RouteProbeOutcome(candidate: c, latencyMs: 6, verifiedHostID: "fdb_host_alpha") }
            try await Task.sleep(for: .milliseconds(80)); return RouteProbeOutcome(candidate: c, latencyMs: 80, verifiedHostID: "fdb_host_alpha")
        }
        let connector = MockConnector { _ in
            try MockE2EEServerPeer(routeMode: .directTailscale, hostStaticDH: hostDH) { req in
                E2EERPCResponse(reqID: req.reqID ?? 0, status: 200, bodyBase64: Data(#"{"echo_path":"\#(req.path ?? "")","method":"\#(req.method ?? "")"}"#.utf8).base64EncodedString())
            }
        }
        let client = E2EEChannelClient(configuration: E2EEChannelConfiguration(hostID: "fdb_host_alpha", deviceID: "dev_ios_01", directOrigins: ["https://100.88.1.9:8443", "https://192.168.1.42:8443"], relayOrigins: ["wss://relay.fdbase.com"], localStaticDHKeyPair: clientDH, hostStaticDHPublicKey: hostDH.publicKeyData), routeRacer: RouteRacer(prober: prober, expectedHostID: "fdb_host_alpha"), connector: connector)
        let winner = try await client.connect(); #expect(winner.candidate.kind == .tailscale && connector.peers.count == 1)
        let rpcRes = try await client.sendRPC(method: "POST", path: "/api/v1/chat/send", body: Data("{\"text\":\"hi\"}".utf8))
        let bodyStr = rpcRes.bodyData.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        #expect(rpcRes.status == 200 && bodyStr.contains("/api/v1/chat/send") && bodyStr.contains("POST"))
        let stream = await client.subscribeEvents(sinceRev: 10)
        guard let peer = connector.peers.first else { Issue.record("Missing peer"); return }
        try peer.pushEvent(rev: 11, event: "chat.delta", data: #"{"delta":"hello"}"#); try peer.pushEvent(rev: 12, event: "approval.created", data: #"{"id":"apr-1"}"#)
        var collected: [E2EEEventFrame] = []; for await ev in stream { collected.append(ev); if collected.count == 2 { break } }
        let latest = await client.latestRev(); #expect(collected.map(\.rev) == [11, 12] && collected.map(\.event) == ["chat.delta", "approval.created"] && latest == 12)
        await client.disconnect(); #expect(peer.isClosed)
    }

    @Test("Two-tier priority scheduler preempts <=256 KiB low-priority chunks with high-priority stop/approval/ping frames")
    func priorityPreemptionAndChunkSizeLimit() async throws {
        var sched = E2EEPrioritySendScheduler<String>()
        try sched.enqueue(priority: .low, item: "c1", byteSize: 1024); try sched.enqueue(priority: .low, item: "c2", byteSize: 1024)
        try sched.enqueue(priority: .high, item: "approval", byteSize: 64); try sched.enqueue(priority: .high, item: "stop", byteSize: 32)
        #expect([sched.dequeue()?.1, sched.dequeue()?.1, sched.dequeue()?.1, sched.dequeue()?.1] == ["approval", "stop", "c1", "c2"])
        #expect(throws: E2EEChannelError.payloadTooLarge(maxBytes: 256 * 1024, actualBytes: 256 * 1024 + 1)) { try sched.enqueue(priority: .low, item: "big", byteSize: 256 * 1024 + 1) }

        let hostDH = RemoteDHKeyPair(), clientDH = RemoteDHKeyPair()
        let connector = MockConnector { _ in try MockE2EEServerPeer(routeMode: .directLan, hostStaticDH: hostDH, sendDelay: .milliseconds(35)) }
        let client = E2EEChannelClient(configuration: E2EEChannelConfiguration(hostID: "fdb_host_alpha", deviceID: "dev_ios_02", directOrigins: ["https://192.168.1.50:8443"], localStaticDHKeyPair: clientDH, hostStaticDHPublicKey: hostDH.publicKeyData), routeRacer: RouteRacer(prober: StaticProber { c, _ in RouteProbeOutcome(candidate: c, latencyMs: 5, verifiedHostID: "fdb_host_alpha") }, expectedHostID: "fdb_host_alpha"), connector: connector)
        _ = try await client.connect(); let chunk = Data(repeating: 0x41, count: 4096)
        for s in 1...3 { try await client.sendLowPriorityChunk(reqID: 100, seq: s, total: 3, data: chunk) }
        try await client.sendControl(kind: .stop, payload: ["run_id": "run-7"]); try await client.sendControl(kind: .approval, payload: ["req_id": "apr-9", "decision": "allow"])
        await #expect(throws: E2EEChannelError.payloadTooLarge(maxBytes: 256 * 1024, actualBytes: 260 * 1024)) { try await client.sendLowPriorityChunk(reqID: 101, seq: 1, total: 1, data: Data(repeating: 0x42, count: 260 * 1024)) }
        guard let peer = connector.peers.first else { Issue.record("Missing peer"); return }
        for _ in 0..<60 where peer.receivedEnvelopes.count < 5 { try await Task.sleep(for: .milliseconds(25)) }
        let kinds = peer.receivedEnvelopes.map { $0.controlKind?.rawValue ?? "\($0.kind)#\($0.seq ?? 0)" }
        #expect(kinds.count == 5 && (kinds.firstIndex(of: "stop") ?? 99) < (kinds.firstIndex(of: "chunk#3") ?? -1) && (kinds.firstIndex(of: "approval") ?? 99) < (kinds.firstIndex(of: "chunk#3") ?? -1) && peer.receivedFrameTypes.contains(.control))
        await client.disconnect()
    }

    @Test("Version floor check surfaces readable upgradeRequired error for old client, host, or protocol version")
    func versionFloorUpgradeRequiredError() async throws {
        let hostDH = RemoteDHKeyPair(), clientDH = RemoteDHKeyPair()
        let connector = MockConnector { _ in try MockE2EEServerPeer(routeMode: .directWss, hostStaticDH: hostDH, serverHello: E2EEHandshakeHello(protocolVersion: 1, hostVersion: "2.0.0", minClientVersion: "2.0.0", minHostVersion: "1.0.0", hostID: "fdb_host_alpha")) }
        let client = E2EEChannelClient(configuration: E2EEChannelConfiguration(hostID: "fdb_host_alpha", deviceID: "dev_ios_03", directOrigins: ["wss://host.fdbase.example"], localStaticDHKeyPair: clientDH, hostStaticDHPublicKey: hostDH.publicKeyData, clientVersion: "1.0.0", minHostVersion: "1.0.0"), routeRacer: RouteRacer(prober: StaticProber { c, _ in RouteProbeOutcome(candidate: c, latencyMs: 8, verifiedHostID: "fdb_host_alpha") }, expectedHostID: "fdb_host_alpha"), connector: connector)
        do { _ = try await client.connect(); Issue.record("Expected .upgradeRequired") }
        catch let err as E2EEChannelError { guard case let .upgradeRequired(t, c, m, msg) = err else { Issue.record("Unexpected \(err)"); return }; #expect(t == .client && c == "1.0.0" && m == "2.0.0" && msg.contains("2.0.0") && err.localizedUserMessage == msg) }
        #expect(throws: E2EEChannelError.upgradeRequired(target: .host, currentVersion: "0.9.0", minimumVersion: "1.0.0", message: "Host version 0.9.0 is older than required 1.0.0. Please upgrade fdbased on your host.")) { try E2EEVersionFloorChecker.validate(serverHello: E2EEHandshakeHello(protocolVersion: 1, hostVersion: "0.9.0", minClientVersion: "1.0.0"), localProtocolVersion: 1, localClientVersion: "1.1.0", minHostVersion: "1.0.0") }
    }

    @Test("Background lifecycle suspends WS within <=20s grace and foreground resume re-races + catches up from rev")
    func backgroundSuspendAndForegroundCatchUpFromRev() async throws {
        let hostDH = RemoteDHKeyPair(), clientDH = RemoteDHKeyPair()
        let connector = MockConnector { _ in try MockE2EEServerPeer(routeMode: .directLan, hostStaticDH: hostDH) }
        let client = E2EEChannelClient(configuration: E2EEChannelConfiguration(hostID: "fdb_host_alpha", deviceID: "dev_ios_04", directOrigins: ["https://192.168.1.44:8443"], localStaticDHKeyPair: clientDH, hostStaticDHPublicKey: hostDH.publicKeyData, backgroundSuspendGrace: .milliseconds(60)), routeRacer: RouteRacer(prober: StaticProber { c, _ in RouteProbeOutcome(candidate: c, latencyMs: 10, verifiedHostID: "fdb_host_alpha") }, expectedHostID: "fdb_host_alpha"), connector: connector)
        _ = try await client.connect(); let events = await client.subscribeEvents(sinceRev: 5)
        guard let firstPeer = connector.peers.first else { Issue.record("Missing initial peer"); return }
        try firstPeer.pushEvent(rev: 42, event: "chat.message", data: #"{"id":"m1"}"#); var it = events.makeAsyncIterator()
        let r1 = await it.next()?.rev; let l1 = await client.latestRev(); #expect(r1 == 42 && l1 == 42)
        await client.handleScenePhase(.background)
        for _ in 0..<30 where await client.currentState() != .suspendedBackground { try await Task.sleep(for: .milliseconds(20)) }
        #expect(await client.currentState() == .suspendedBackground && firstPeer.isClosed)
        await client.handleScenePhase(.foreground); #expect(connector.peers.count == 2)
        guard let secondPeer = connector.peers.last else { Issue.record("Missing resumed peer"); return }
        for _ in 0..<30 where secondPeer.receivedSubscribeRevs.isEmpty { try await Task.sleep(for: .milliseconds(15)) }
        #expect(secondPeer.receivedSubscribeRevs.contains(42)); try secondPeer.pushEvent(rev: 43, event: "approval.created", data: #"{"id":"apr-43"}"#)
        let r2 = await it.next()?.rev; let l2 = await client.latestRev(); #expect(r2 == 43 && l2 == 43); await client.disconnect()
    }

    @Test("Background direct upgrade adopts relay link_id and hot-switches active .relay session to direct .lan route")
    func backgroundDirectUpgradeFromRelay() async throws {
        let hostDH = RemoteDHKeyPair(), clientDH = RemoteDHKeyPair()
        let directReady = OSAllocatedUnfairLock(initialState: false)
        let prober = StaticProber { c, _ in
            if c.kind == .lan {
                if directReady.withLock({ $0 }) { return RouteProbeOutcome(candidate: c, latencyMs: 4, verifiedHostID: "fdb_host_alpha") }
                throw RouteRaceError.allRoutesFailed
            }
            return RouteProbeOutcome(candidate: c, latencyMs: 35, verifiedHostID: "fdb_host_alpha")
        }
        let connector = MockConnector { url in
            let isRelay = url.absoluteString.contains("/v1/relay/device/")
            return try MockE2EEServerPeer(routeMode: isRelay ? .relay : .directLan, hostStaticDH: hostDH, linkID: isRelay ? 7 : 1)
        }
        let client = E2EEChannelClient(
            configuration: E2EEChannelConfiguration(hostID: "fdb_host_alpha", deviceID: "dev_ios_05", directOrigins: ["https://192.168.1.77:8443"], relayOrigins: ["wss://relay.fdbase.com"], localStaticDHKeyPair: clientDH, hostStaticDHPublicKey: hostDH.publicKeyData, enableBackgroundDirectUpgrade: true),
            routeRacer: RouteRacer(prober: prober, directRaceWindow: .milliseconds(100), directUpgradeProbeInterval: .milliseconds(40), directUpgradeHysteresis: .milliseconds(30), expectedHostID: "fdb_host_alpha"),
            connector: connector
        )
        let initial = try await client.connect()
        #expect(initial.candidate.kind == .relay && connector.peers.count == 1 && connector.peers[0].routeMode == .relay)
        let relayPeer = connector.peers[0]; #expect(relayPeer.receivedLinkIDs.first == 7)
        directReady.withLock { $0 = true }
        for _ in 0..<50 where await client.currentRoute()?.candidate.kind != .lan { try await Task.sleep(for: .milliseconds(25)) }
        #expect(await client.currentRoute()?.candidate.kind == .lan && connector.peers.count == 2 && connector.peers[1].routeMode == .directLan && relayPeer.isClosed)
        #expect((try await client.sendRPC(method: "GET", path: "/api/v1/connect/status")).status == 200)
        await client.disconnect()
    }
}
