import FDBCore
import FDBSecurity
import Foundation

public enum E2EEWebSocketMessage: Sendable, Equatable { case data(Data), text(String) }
public protocol E2EEWebSocketConnection: Sendable {
    func send(_ message: E2EEWebSocketMessage) async throws
    func receive() async throws -> E2EEWebSocketMessage
    func close(code: URLSessionWebSocketTask.CloseCode, reason: Data?) async
}
public protocol E2EEWebSocketConnecting: Sendable {
    func connect(url: URL, headers: [String: String]) async throws -> any E2EEWebSocketConnection
}

public final class URLSessionE2EEWebSocketConnection: E2EEWebSocketConnection, Sendable {
    private let task: URLSessionWebSocketTask
    public init(task: URLSessionWebSocketTask) { self.task = task; self.task.resume() }
    public func send(_ message: E2EEWebSocketMessage) async throws {
        let m: URLSessionWebSocketTask.Message = switch message { case let .data(d): .data(d); case let .text(s): .string(s) }; try await task.send(m)
    }
    public func receive() async throws -> E2EEWebSocketMessage {
        switch try await task.receive() { case let .data(d): return .data(d); case let .string(s): return .text(s); @unknown default: throw E2EEChannelError.invalidFrame("Unsupported WebSocket message") }
    }
    public func close(code: URLSessionWebSocketTask.CloseCode, reason: Data?) async { task.cancel(with: code, reason: reason) }
}

public struct URLSessionE2EEWebSocketConnector: E2EEWebSocketConnecting, Sendable {
    private let session: URLSession
    public init(session: URLSession = .shared) { self.session = session }
    public func connect(url: URL, headers: [String: String]) async throws -> any E2EEWebSocketConnection {
        var req = URLRequest(url: url); headers.forEach { req.setValue($1, forHTTPHeaderField: $0) }
        return URLSessionE2EEWebSocketConnection(task: session.webSocketTask(with: req))
    }
}

public enum E2EEUpgradeTarget: String, Sendable, Equatable, Hashable { case client, host, protocolVersion }
public enum E2EEChannelState: Sendable, Equatable { case idle, connecting, connected(RouteProbeOutcome), suspendedBackground, upgrading(RouteProbeOutcome), closed }
public enum E2EEScenePhase: Sendable, Equatable { case foreground, background }
public enum E2EESendPriority: Int, Sendable, Equatable, Hashable, Codable { case high = 0, low = 1 }
public enum E2EEControlKind: String, Codable, Sendable, Equatable { case ping, pong, approval, stop, chat }

public enum E2EEChannelError: Error, Sendable, Equatable {
    case notConnected, sendQueueFull, disconnected, cancelled
    case routeRaceFailed(RouteRaceError), handshakeFailed(String), invalidFrame(String)
    case upgradeRequired(target: E2EEUpgradeTarget, currentVersion: String, minimumVersion: String, message: String)
    case payloadTooLarge(maxBytes: Int, actualBytes: Int), rpcFailed(status: Int, message: String)

    public var localizedUserMessage: String {
        switch self {
        case let .upgradeRequired(_, _, _, msg): return msg
        case .routeRaceFailed(.captivePortalOrIdentityMismatch): return "Unable to verify host identity (possible captive portal)."
        case .routeRaceFailed: return "Unable to reach host on any direct or relay route."
        case let .handshakeFailed(d): return "Encrypted channel handshake failed: \(d)"
        case let .payloadTooLarge(m, _): return "Attachment chunk exceeds \(m / 1024) KiB frame limit."
        case .sendQueueFull: return "Outgoing channel queue is full."
        case let .rpcFailed(st, m): return "Request failed (HTTP \(st)): \(m)"
        case .notConnected, .disconnected: return "Encrypted channel is not connected."
        case .invalidFrame: return "Received invalid encrypted channel frame."
        case .cancelled: return "Request was cancelled."
        }
    }
}

public struct E2EEHandshakeHello: Codable, Sendable, Equatable {
    public let protocolVersion: UInt16
    public let clientVersion, hostVersion, minClientVersion, minHostVersion, hostID, deviceID, routeMode: String?
    public let lastRev: Int64?
    enum CodingKeys: String, CodingKey { case protocolVersion = "protocol_version", clientVersion = "client_version", hostVersion = "host_version", minClientVersion = "min_client_version", minHostVersion = "min_host_version", hostID = "host_id", deviceID = "device_id", routeMode = "route_mode", lastRev = "last_rev" }
    public init(protocolVersion: UInt16 = RemoteChannelProtocol.protocolVersion, clientVersion: String? = nil, hostVersion: String? = nil, minClientVersion: String? = nil, minHostVersion: String? = nil, hostID: String? = nil, deviceID: String? = nil, routeMode: String? = nil, lastRev: Int64? = nil) {
        self.protocolVersion = protocolVersion; self.clientVersion = clientVersion; self.hostVersion = hostVersion; self.minClientVersion = minClientVersion; self.minHostVersion = minHostVersion; self.hostID = hostID; self.deviceID = deviceID; self.routeMode = routeMode; self.lastRev = lastRev
    }
}

public enum E2EEVersionFloorChecker: Sendable {
    public static func compareSemver(_ lhs: String, _ rhs: String) -> Int? { guard let a = parse(lhs), let b = parse(rhs) else { return nil }; return a == b ? 0 : (a < b ? -1 : 1) }
    public static func validate(serverHello: E2EEHandshakeHello, localProtocolVersion: UInt16, localClientVersion: String, minHostVersion: String) throws {
        if serverHello.protocolVersion < localProtocolVersion {
            throw E2EEChannelError.upgradeRequired(target: .protocolVersion, currentVersion: "v\(serverHello.protocolVersion)", minimumVersion: "v\(localProtocolVersion)", message: "Host protocol v\(serverHello.protocolVersion) is older than required v\(localProtocolVersion). Please update FDBase on your host.")
        }
        if let req = serverHello.minClientVersion, let cmp = compareSemver(localClientVersion, req), cmp < 0 {
            throw E2EEChannelError.upgradeRequired(target: .client, currentVersion: localClientVersion, minimumVersion: req, message: "FDBase iOS \(localClientVersion) is older than the host minimum \(req). Please update the app.")
        }
        if let hv = serverHello.hostVersion, let cmp = compareSemver(hv, minHostVersion), cmp < 0 {
            throw E2EEChannelError.upgradeRequired(target: .host, currentVersion: hv, minimumVersion: minHostVersion, message: "Host version \(hv) is older than required \(minHostVersion). Please upgrade fdbased on your host.")
        }
    }
    private static func parse(_ raw: String) -> (Int, Int, Int)? {
        let p = (raw.trimmingCharacters(in: .whitespacesAndNewlines).split(whereSeparator: { $0 == "-" || $0 == "+" }).first.map(String.init) ?? "").split(separator: ".").compactMap { Int($0) }
        return p.count == 3 ? (p[0], p[1], p[2]) : nil
    }
}

public struct E2EERPCResponse: Codable, Sendable, Equatable {
    public let reqID: UInt64; public let status: Int; public let headers: [String: String]?; public let bodyBase64, error: String?
    enum CodingKeys: String, CodingKey { case reqID = "req_id", status, headers, bodyBase64 = "body_b64", error }
    public init(reqID: UInt64, status: Int, headers: [String: String]? = nil, bodyBase64: String? = nil, error: String? = nil) { self.reqID = reqID; self.status = status; self.headers = headers; self.bodyBase64 = bodyBase64; self.error = error }
    public var bodyData: Data? { bodyBase64.flatMap { Data(base64Encoded: $0) } }
}

public struct E2EEEventFrame: Codable, Sendable, Equatable {
    public let rev: Int64; public let event, data: String
    public init(rev: Int64, event: String, data: String) { self.rev = rev; self.event = event; self.data = data }
}

public struct E2EEMultiplexEnvelope: Codable, Sendable, Equatable {
    public let kind: String; public let reqID: UInt64?; public let method, path, bodyBase64, error, event, data: String?
    public let status, seq, total: Int?; public let headers, payload: [String: String]?; public let rev, lastRev: Int64?; public let controlKind: E2EEControlKind?
    enum CodingKeys: String, CodingKey { case kind, reqID = "req_id", method, path, status, headers, bodyBase64 = "body_b64", error, rev, lastRev = "last_rev", event, data, seq, total, controlKind = "control_kind", payload }
    public init(kind: String, reqID: UInt64? = nil, method: String? = nil, path: String? = nil, status: Int? = nil, headers: [String: String]? = nil, bodyBase64: String? = nil, error: String? = nil, rev: Int64? = nil, lastRev: Int64? = nil, event: String? = nil, data: String? = nil, seq: Int? = nil, total: Int? = nil, controlKind: E2EEControlKind? = nil, payload: [String: String]? = nil) {
        self.kind = kind; self.reqID = reqID; self.method = method; self.path = path; self.status = status; self.headers = headers; self.bodyBase64 = bodyBase64; self.error = error; self.rev = rev; self.lastRev = lastRev; self.event = event; self.data = data; self.seq = seq; self.total = total; self.controlKind = controlKind; self.payload = payload
    }
}

/// Two-tier priority queue enforcing High (ping/approval/stop/chat) > Low (<= 256 KiB chunks).
public struct E2EEPrioritySendScheduler<Item: Sendable>: Sendable {
    private struct Entry: Sendable { let item: Item; let byteSize: Int }
    private var highQueue: [Entry] = [], lowQueue: [Entry] = []
    public let maxFrames, maxBytes: Int; public private(set) var queuedBytes: Int = 0
    public init(maxFrames: Int = 256, maxBytes: Int = 4 * 1024 * 1024) { self.maxFrames = max(1, maxFrames); self.maxBytes = max(RelayBinaryFrameCodec.maxPayloadByteCount, maxBytes) }
    public var count: Int { highQueue.count + lowQueue.count }; public var isEmpty: Bool { highQueue.isEmpty && lowQueue.isEmpty }
    public mutating func enqueue(priority: E2EESendPriority, item: Item, byteSize: Int) throws {
        if priority == .low && byteSize > RelayBinaryFrameCodec.maxPayloadByteCount { throw E2EEChannelError.payloadTooLarge(maxBytes: RelayBinaryFrameCodec.maxPayloadByteCount, actualBytes: byteSize) }
        guard count < maxFrames, queuedBytes + byteSize <= maxBytes else { throw E2EEChannelError.sendQueueFull }
        if priority == .high { highQueue.append(Entry(item: item, byteSize: byteSize)) } else { lowQueue.append(Entry(item: item, byteSize: byteSize)) }
        queuedBytes += byteSize
    }
    public mutating func dequeue() -> (E2EESendPriority, Item)? {
        if !highQueue.isEmpty { let e = highQueue.removeFirst(); queuedBytes = max(0, queuedBytes - e.byteSize); return (.high, e.item) }
        if !lowQueue.isEmpty { let e = lowQueue.removeFirst(); queuedBytes = max(0, queuedBytes - e.byteSize); return (.low, e.item) }
        return nil
    }
    public mutating func removeAll() { highQueue.removeAll(); lowQueue.removeAll(); queuedBytes = 0 }
}

public struct E2EEChannelConfiguration: Sendable {
    public static let maxBackgroundSuspendGrace: Duration = .seconds(20)
    public let hostID, deviceID, clientVersion, minHostVersion, directWebSocketPath, relayWebSocketPathPrefix: String
    public let directOrigins, relayOrigins: [String]; public let localStaticDHKeyPair: RemoteDHKeyPair; public let hostStaticDHPublicKey: Data
    public let protocolVersion: UInt16; public let linkID: UInt32; public let backgroundSuspendGrace: Duration
    public let enableBackgroundDirectUpgrade: Bool; public let requestHeaders: [String: String]
    public init(hostID: String, deviceID: String, directOrigins: [String], relayOrigins: [String] = [], localStaticDHKeyPair: RemoteDHKeyPair, hostStaticDHPublicKey: Data, clientVersion: String = RemoteChannelProtocol.minClientVersion, minHostVersion: String = RemoteChannelProtocol.minHostVersion, protocolVersion: UInt16 = RemoteChannelProtocol.protocolVersion, linkID: UInt32 = 1, directWebSocketPath: String = "/v1/connect/channel", relayWebSocketPathPrefix: String = "/v1/relay/device", backgroundSuspendGrace: Duration = .seconds(15), enableBackgroundDirectUpgrade: Bool = true, requestHeaders: [String: String] = [:]) {
        self.hostID = hostID; self.deviceID = deviceID; self.directOrigins = directOrigins; self.relayOrigins = relayOrigins; self.localStaticDHKeyPair = localStaticDHKeyPair; self.hostStaticDHPublicKey = hostStaticDHPublicKey; self.clientVersion = clientVersion; self.minHostVersion = minHostVersion; self.protocolVersion = protocolVersion; self.linkID = linkID; self.directWebSocketPath = directWebSocketPath; self.relayWebSocketPathPrefix = relayWebSocketPathPrefix; self.backgroundSuspendGrace = min(backgroundSuspendGrace, Self.maxBackgroundSuspendGrace); self.enableBackgroundDirectUpgrade = enableBackgroundDirectUpgrade; self.requestHeaders = requestHeaders
    }
}

private struct QueuedOutboundItem: Sendable { let frameType: RelayBinaryFrameType; let plaintext: Data }

/// Live ADR-0009 E2EE Channel Client: 4-tier RouteRacer -> Noise_IK -> Relay Wire v1 Binary frames.
public actor E2EEChannelClient {
    private let config: E2EEChannelConfiguration; private let routeRacer: RouteRacer; private let connector: any E2EEWebSocketConnecting
    private let onStateChange: (@Sendable (E2EEChannelState) async -> Void)?
    private var state: E2EEChannelState = .idle, scenePhase: E2EEScenePhase = .foreground
    private var connection: (any E2EEWebSocketConnection)?, transport: NoiseTransportState?, activeOutcome: RouteProbeOutcome?
    private var nextReqID: UInt64 = 1, lastObservedRev: Int64?, isDrainingWriter = false, activeLinkID: UInt32 = 1
    private var scheduler = E2EEPrioritySendScheduler<QueuedOutboundItem>()
    private var pendingRPCs: [UInt64: CheckedContinuation<E2EERPCResponse, any Error>] = [:]
    private var eventSubscribers: [UUID: AsyncStream<E2EEEventFrame>.Continuation] = [:]
    private var readerTask, writerTask, backgroundSuspendTask: Task<Void, Never>?

    public init(configuration: E2EEChannelConfiguration, routeRacer: RouteRacer = RouteRacer(), connector: any E2EEWebSocketConnecting = URLSessionE2EEWebSocketConnector(), onStateChange: (@Sendable (E2EEChannelState) async -> Void)? = nil) {
        self.config = configuration; self.routeRacer = routeRacer; self.connector = connector; self.onStateChange = onStateChange
    }

    public func currentState() -> E2EEChannelState { state }; public func currentRoute() -> RouteProbeOutcome? { activeOutcome }; public func latestRev() -> Int64? { lastObservedRev }
    @discardableResult
    public func connect() async throws -> RouteProbeOutcome {
        cancelBackgroundSuspendTimer(); await transition(to: .connecting)
        let winner: RouteProbeOutcome
        do { winner = try await routeRacer.race(rawOrigins: config.directOrigins, relayOrigins: config.relayOrigins) }
        catch let err as RouteRaceError { await transition(to: .idle); throw E2EEChannelError.routeRaceFailed(err) }
        catch { await transition(to: .idle); throw E2EEChannelError.routeRaceFailed(.allRoutesFailed) }
        try await establishSession(for: winner); return winner
    }
    public func sendRPC(method: String, path: String, headers: [String: String]? = nil, body: Data? = nil, priority: E2EESendPriority = .high) async throws -> E2EERPCResponse {
        guard connection != nil, transport != nil else { throw E2EEChannelError.notConnected }
        let reqID = allocateReqID()
        let env = E2EEMultiplexEnvelope(kind: "rpc_req", reqID: reqID, method: method.uppercased(), path: path, headers: headers, bodyBase64: body?.base64EncodedString())
        try enqueueOutbound(priority: priority, frameType: .data, plaintext: try JSONEncoder().encode(env))
        return try await withTaskCancellationHandler { try await withCheckedThrowingContinuation { pendingRPCs[reqID] = $0 } } onCancel: { Task { await self.cancelPendingRPC(reqID: reqID) } }
    }
    public func sendControl(kind: E2EEControlKind, payload: [String: String]? = nil) async throws {
        guard connection != nil, transport != nil else { throw E2EEChannelError.notConnected }
        try enqueueOutbound(priority: .high, frameType: .control, plaintext: try JSONEncoder().encode(E2EEMultiplexEnvelope(kind: "control", reqID: allocateReqID(), controlKind: kind, payload: payload)))
    }
    public func sendLowPriorityChunk(reqID: UInt64, seq: Int, total: Int, data: Data) async throws {
        guard connection != nil, transport != nil else { throw E2EEChannelError.notConnected }
        guard data.count <= RelayBinaryFrameCodec.maxPayloadByteCount else { throw E2EEChannelError.payloadTooLarge(maxBytes: RelayBinaryFrameCodec.maxPayloadByteCount, actualBytes: data.count) }
        let pt = try JSONEncoder().encode(E2EEMultiplexEnvelope(kind: "chunk", reqID: reqID, bodyBase64: data.base64EncodedString(), seq: seq, total: total))
        guard pt.count + RemoteChannelProtocol.aeadTagByteCount <= RelayBinaryFrameCodec.maxPayloadByteCount else { throw E2EEChannelError.payloadTooLarge(maxBytes: RelayBinaryFrameCodec.maxPayloadByteCount, actualBytes: pt.count + RemoteChannelProtocol.aeadTagByteCount) }
        try enqueueOutbound(priority: .low, frameType: .data, plaintext: pt)
    }
    public func subscribeEvents(sinceRev: Int64? = nil) -> AsyncStream<E2EEEventFrame> {
        if let sinceRev { lastObservedRev = lastObservedRev.map { max($0, sinceRev) } ?? sinceRev }
        let subID = UUID(), resumeRev = sinceRev ?? lastObservedRev
        return AsyncStream { cont in eventSubscribers[subID] = cont; cont.onTermination = { [weak self] _ in Task { await self?.removeEventSubscriber(id: subID) } }; if connection != nil, transport != nil { try? sendEventSubscribeFrame(sinceRev: resumeRev) } }
    }
    public func handleScenePhase(_ phase: E2EEScenePhase) async { switch phase { case .background: await enterBackground(); case .foreground: _ = try? await enterForeground() } }
    public func enterBackground() async {
        scenePhase = .background; cancelBackgroundSuspendTimer()
        let grace = min(config.backgroundSuspendGrace, E2EEChannelConfiguration.maxBackgroundSuspendGrace)
        backgroundSuspendTask = Task { [weak self] in if (try? await Task.sleep(for: grace)) != nil, !Task.isCancelled, let self { await self.suspendForBackgroundIfNeeded() } }
    }
    @discardableResult
    public func enterForeground() async throws -> RouteProbeOutcome? { scenePhase = .foreground; cancelBackgroundSuspendTimer(); return (state == .suspendedBackground || state == .idle) ? try await connect() : activeOutcome }
    public func upgradeToRoute(_ directOutcome: RouteProbeOutcome) async throws { guard directOutcome.candidate.kind.isDirect else { return }; await transition(to: .upgrading(directOutcome)); try await establishSession(for: directOutcome) }
    public func disconnect() async {
        cancelBackgroundSuspendTimer(); await routeRacer.stopBackgroundDirectUpgrade()
        await tearDownActiveTransport(failPendingRPCsWith: E2EEChannelError.disconnected)
        eventSubscribers.values.forEach { $0.finish() }; eventSubscribers.removeAll(); await transition(to: .closed)
    }

    private struct RelayControlText: Decodable {
        let type: String; let linkID: UInt32?; let code, message: String?
        enum CodingKeys: String, CodingKey { case type, linkID = "link_id", code, message }
    }

    private func establishSession(for outcome: RouteProbeOutcome) async throws {
        let routeMode = Self.mapRouteMode(outcome.candidate.kind)
        let newConn = try await connector.connect(url: try Self.makeWebSocketURL(outcome: outcome, hostID: config.hostID, directPath: config.directWebSocketPath, relayPathPrefix: config.relayWebSocketPathPrefix), headers: config.requestHeaders)
        do {
            var negotiatedLinkID = config.linkID
            if outcome.candidate.kind == .relay {
                for _ in 0..<4 {
                    let ctrl = try await newConn.receive()
                    guard case let .text(json) = ctrl, let parsed = try? JSONDecoder().decode(RelayControlText.self, from: Data(json.utf8)) else { break }
                    if parsed.type == "error" { throw E2EEChannelError.handshakeFailed(parsed.message ?? parsed.code ?? "relay_error") }
                    if parsed.type == "open", let lid = parsed.linkID { negotiatedLinkID = lid; break }
                }
            }
            var hs = try NoiseIKHandshakeState(isInitiator: true, routeMode: routeMode, localStatic: config.localStaticDHKeyPair, remoteStaticPublicKey: config.hostStaticDHPublicKey)
            let msg1 = try hs.writeMessage1(payload: try JSONEncoder().encode(E2EEHandshakeHello(protocolVersion: config.protocolVersion, clientVersion: config.clientVersion, hostID: config.hostID, deviceID: config.deviceID, routeMode: routeMode.rawValue, lastRev: lastObservedRev)))
            try await newConn.send(.data(try RelayBinaryFrameCodec.encode(frameType: .handshake, linkID: negotiatedLinkID, payload: msg1)))
            guard case let .data(raw2) = try await newConn.receive() else { throw E2EEChannelError.handshakeFailed("Expected binary Noise_IK msg2 frame") }
            let f2 = try RelayBinaryFrameCodec.decode(raw2)
            guard f2.frameType == .handshake, f2.linkID == negotiatedLinkID else { throw E2EEChannelError.handshakeFailed("Unexpected handshake frame") }
            let (serverPayload, noiseTransport) = try hs.readMessage2(f2.payload)
            let serverHello = try JSONDecoder().decode(E2EEHandshakeHello.self, from: serverPayload)
            if let host = serverHello.hostID?.trimmingCharacters(in: .whitespacesAndNewlines), !host.isEmpty, host != config.hostID { throw E2EEChannelError.handshakeFailed("Host identity mismatch") }
            try E2EEVersionFloorChecker.validate(serverHello: serverHello, localProtocolVersion: config.protocolVersion, localClientVersion: config.clientVersion, minHostVersion: config.minHostVersion)
            await tearDownActiveTransport(failPendingRPCsWith: nil)
            self.activeLinkID = negotiatedLinkID; self.connection = newConn; self.transport = noiseTransport; self.activeOutcome = outcome
            startReaderLoop(for: newConn); await transition(to: .connected(outcome))
            if !eventSubscribers.isEmpty || lastObservedRev != nil { try? sendEventSubscribeFrame(sinceRev: lastObservedRev) }
            if outcome.candidate.kind == .relay && config.enableBackgroundDirectUpgrade {
                await routeRacer.startBackgroundDirectUpgrade(rawOrigins: config.directOrigins) { [weak self] d in try? await self?.upgradeToRoute(d) }
            } else { await routeRacer.stopBackgroundDirectUpgrade() }
        } catch let e as E2EEChannelError { await newConn.close(code: .policyViolation, reason: nil); throw e }
        catch { await newConn.close(code: .abnormalClosure, reason: nil); throw E2EEChannelError.handshakeFailed(String(describing: error)) }
    }

    private func enqueueOutbound(priority: E2EESendPriority, frameType: RelayBinaryFrameType, plaintext: Data) throws {
        try scheduler.enqueue(priority: priority, item: QueuedOutboundItem(frameType: frameType, plaintext: plaintext), byteSize: plaintext.count)
        guard !isDrainingWriter else { return }; isDrainingWriter = true; writerTask = Task { [weak self] in await self?.drainOutboundQueue() }
    }

    private func drainOutboundQueue() async {
        defer { isDrainingWriter = false }
        while !Task.isCancelled {
            guard let (_, item) = scheduler.dequeue(), let conn = connection, var t = transport else { break }
            guard let ct = try? t.encrypt(plaintext: item.plaintext), let wire = try? RelayBinaryFrameCodec.encode(frameType: item.frameType, linkID: activeLinkID, payload: ct) else { continue }
            self.transport = t
            do { try await conn.send(.data(wire)) } catch { break }
        }
    }

    private func startReaderLoop(for conn: any E2EEWebSocketConnection) {
        readerTask?.cancel()
        readerTask = Task { [weak self] in
            while !Task.isCancelled { do { let m = try await conn.receive(); guard let self else { break }; await self.handleIncoming(m) } catch { break } }
        }
    }

    private func handleIncoming(_ message: E2EEWebSocketMessage) async {
        guard case let .data(raw) = message, let frame = try? RelayBinaryFrameCodec.decode(raw), frame.linkID == activeLinkID,
              frame.frameType == .data || frame.frameType == .control, var t = transport, let pt = try? t.decrypt(ciphertext: frame.payload) else { return }
        self.transport = t
        guard let env = try? JSONDecoder().decode(E2EEMultiplexEnvelope.self, from: pt) else { return }
        switch env.kind {
        case "rpc_res":
            guard let reqID = env.reqID, let cont = pendingRPCs.removeValue(forKey: reqID) else { return }
            cont.resume(returning: E2EERPCResponse(reqID: reqID, status: env.status ?? 200, headers: env.headers, bodyBase64: env.bodyBase64, error: env.error))
        case "sse_event":
            guard let rev = env.rev, let event = env.event else { return }
            lastObservedRev = lastObservedRev.map { max($0, rev) } ?? rev
            let ev = E2EEEventFrame(rev: rev, event: event, data: env.data ?? ""); eventSubscribers.values.forEach { $0.yield(ev) }
        case "control":
            if env.controlKind == .ping, let pt = try? JSONEncoder().encode(E2EEMultiplexEnvelope(kind: "control", reqID: env.reqID, controlKind: .pong)) { try? enqueueOutbound(priority: .high, frameType: .control, plaintext: pt) }
        default: break
        }
    }

    private func sendEventSubscribeFrame(sinceRev: Int64?) throws {
        try enqueueOutbound(priority: .high, frameType: .data, plaintext: try JSONEncoder().encode(E2EEMultiplexEnvelope(kind: "sse_sub", reqID: allocateReqID(), lastRev: sinceRev)))
    }
    private func suspendForBackgroundIfNeeded() async {
        guard scenePhase == .background else { return }
        await routeRacer.stopBackgroundDirectUpgrade(); await tearDownActiveTransport(failPendingRPCsWith: E2EEChannelError.disconnected); await transition(to: .suspendedBackground)
    }
    private func tearDownActiveTransport(failPendingRPCsWith error: E2EEChannelError?) async {
        readerTask?.cancel(); readerTask = nil; writerTask?.cancel(); writerTask = nil; isDrainingWriter = false; scheduler.removeAll()
        if let conn = connection { connection = nil; await conn.close(code: .goingAway, reason: nil) }; transport = nil
        if let error { let p = pendingRPCs; pendingRPCs.removeAll(); p.values.forEach { $0.resume(throwing: error) } }
    }
    private func cancelBackgroundSuspendTimer() { backgroundSuspendTask?.cancel(); backgroundSuspendTask = nil }
    private func cancelPendingRPC(reqID: UInt64) { pendingRPCs.removeValue(forKey: reqID)?.resume(throwing: E2EEChannelError.cancelled) }
    private func removeEventSubscriber(id: UUID) { eventSubscribers.removeValue(forKey: id) }
    private func allocateReqID() -> UInt64 { let id = nextReqID; nextReqID &+= 1; return id }
    private func transition(to next: E2EEChannelState) async { state = next; await onStateChange?(next) }
    private static func mapRouteMode(_ k: RouteTransportKind) -> RemoteRouteMode { switch k { case .tailscale: return .directTailscale; case .lan: return .directLan; case .directWss: return .directWss; case .relay: return .relay } }
    private static func makeWebSocketURL(outcome: RouteProbeOutcome, hostID: String, directPath: String, relayPathPrefix: String) throws -> URL {
        let o = outcome.candidate.origin.trimmingCharacters(in: .whitespacesAndNewlines), ws = o.hasPrefix("https://") ? "wss://" + o.dropFirst(8) : (o.hasPrefix("http://") ? "ws://" + o.dropFirst(7) : o), base = ws.hasSuffix("/") ? String(ws.dropLast()) : ws
        let suffix = outcome.candidate.kind == .relay ? "/\(relayPathPrefix.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/\(hostID)?v=\(RemoteChannelProtocol.protocolVersion)" : (directPath.hasPrefix("/") ? directPath : "/\(directPath)")
        guard let url = URL(string: "\(base)\(suffix)") else { throw E2EEChannelError.handshakeFailed("Malformed WebSocket URL") }
        return url
    }
}
