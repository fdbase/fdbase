import FDBCore
import FDBSecurity
import Foundation
import os

/// Coordinates foreground/background lifecycle (`ScenePhase`) for ``URLSessionSSEClient``
/// so SSE streams suspend cleanly in background and resume with `Last-Event-ID` on foreground.
public actor SSELifecycleController {
    private var foreground: Bool
    private var foregroundWaiters: [UUID: CheckedContinuation<Void, Never>] = [:]
    private var backgroundWaiters: [UUID: CheckedContinuation<Void, Never>] = [:]

    public init(isForeground: Bool = true) {
        self.foreground = isForeground
    }

    public var isForeground: Bool {
        foreground
    }

    public func setForeground(_ isForeground: Bool) {
        guard foreground != isForeground else { return }
        foreground = isForeground
        if isForeground {
            let waiters = foregroundWaiters
            foregroundWaiters.removeAll()
            for continuation in waiters.values {
                continuation.resume()
            }
        } else {
            let waiters = backgroundWaiters
            backgroundWaiters.removeAll()
            for continuation in waiters.values {
                continuation.resume()
            }
        }
    }

    public func waitUntilForeground() async {
        if foreground || Task.isCancelled { return }
        let id = UUID()
        await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                if foreground || Task.isCancelled {
                    continuation.resume()
                } else {
                    foregroundWaiters[id] = continuation
                }
            }
        } onCancel: {
            Task { await self.cancelForegroundWaiter(id: id) }
        }
    }

    public func waitUntilBackground() async {
        if !foreground || Task.isCancelled { return }
        let id = UUID()
        await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                if !foreground || Task.isCancelled {
                    continuation.resume()
                } else {
                    backgroundWaiters[id] = continuation
                }
            }
        } onCancel: {
            Task { await self.cancelBackgroundWaiter(id: id) }
        }
    }

    private func cancelForegroundWaiter(id: UUID) {
        if let continuation = foregroundWaiters.removeValue(forKey: id) {
            continuation.resume()
        }
    }

    private func cancelBackgroundWaiter(id: UUID) {
        if let continuation = backgroundWaiters.removeValue(forKey: id) {
            continuation.resume()
        }
    }
}

/// Computes reconnect backoff delay (in nanoseconds) for a 0-based retry `attempt`.
public protocol SSEReconnectBackoffProtocol: Sendable {
    func nextDelayNanoseconds(attempt: Int) -> UInt64
}

/// Full-jitter exponential backoff (`1s -> 2s -> 4s -> 8s -> max 30s`).
public struct FullJitterExponentialBackoff: SSEReconnectBackoffProtocol, Sendable {
    public typealias JitterProvider = @Sendable () -> Double

    private let initialDelayMs: UInt64
    private let maxDelayMs: UInt64
    private let jitterProvider: JitterProvider

    public init(
        initialDelayMs: UInt64 = 1_000,
        maxDelayMs: UInt64 = 30_000,
        jitterProvider: @escaping JitterProvider = { Double.random(in: 0.5...1.0) }
    ) {
        self.initialDelayMs = initialDelayMs
        self.maxDelayMs = maxDelayMs
        self.jitterProvider = jitterProvider
    }

    public func nextDelayNanoseconds(attempt: Int) -> UInt64 {
        let clampedAttempt = min(max(attempt, 0), 10)
        let multiplier = UInt64(1) << UInt64(clampedAttempt)
        let rawMs = min(maxDelayMs, initialDelayMs.multipliedReportingOverflow(by: multiplier).overflow ? maxDelayMs : initialDelayMs * multiplier)
        let jitter = min(max(jitterProvider(), 0.0), 1.0)
        let delayMs = max(UInt64(1), UInt64(Double(rawMs) * jitter))
        return delayMs * 1_000_000
    }
}

/// Chunked UTF-8 byte scanner implementing WHATWG EventSource §9.2.5 / §9.2.6 framing:
/// - Scans incoming `Data` chunks in bulk without single-byte async iterator overhead.
/// - Strips optional leading UTF-8 BOM (`0xEF 0xBB 0xBF`) even when split across chunks.
/// - Splits lines on `\r\n`, `\n`, and standalone `\r` (including cross-chunk `\r` + `\n`).
/// - Preserves multi-byte UTF-8 CJK/Emoji scalars split across arbitrary TCP chunk boundaries.
/// - Enforces a strict `maxLineBytes` (default `1 MiB`) cap against memory exhaustion.
/// - Strictly discards incomplete trailing bytes at EOF per WHATWG §9.2.6.
public struct SSEChunkScanner: Sendable {
    public static let defaultMaxLineBytes = 1_048_576

    private let maxLineBytes: Int
    private var lineBytes: [UInt8] = []
    private var bomBuffer: [UInt8] = []
    private var bomChecked = false
    private var pendingCR = false

    public init(maxLineBytes: Int = SSEChunkScanner.defaultMaxLineBytes) {
        self.maxLineBytes = max(64, maxLineBytes)
        self.lineBytes.reserveCapacity(512)
    }

    /// Scans a raw `Data` chunk and returns all complete UTF-8 lines (without `\r`/`\n` terminators).
    /// Throws `FDBAppError.httpStatus(413, ...)` if any single line exceeds `maxLineBytes`.
    public mutating func feedChunk(_ chunk: Data) throws -> [String] {
        guard !chunk.isEmpty else { return [] }
        var lines: [String] = []

        return try chunk.withUnsafeBytes { rawBuffer -> [String] in
            let ptr = rawBuffer.bindMemory(to: UInt8.self)
            var index = 0
            let count = ptr.count

            while index < count {
                let byte = ptr[index]
                index += 1

                if !bomChecked {
                    bomBuffer.append(byte)
                    if bomBuffer.count == 1 && bomBuffer[0] == 0xEF {
                        continue
                    }
                    if bomBuffer.count == 2 && bomBuffer[0] == 0xEF && bomBuffer[1] == 0xBB {
                        continue
                    }
                    bomChecked = true
                    let buffered = bomBuffer
                    bomBuffer.removeAll(keepingCapacity: false)
                    if buffered.count == 3 && buffered[0] == 0xEF && buffered[1] == 0xBB && buffered[2] == 0xBF {
                        // Leading UTF-8 BOM stripped cleanly
                        continue
                    }
                    for b in buffered {
                        try processPostBOMByte(b, lines: &lines)
                    }
                    continue
                }

                try processPostBOMByte(byte, lines: &lines)
            }
            return lines
        }
    }

    /// Finalizes any 1–2 buffered non-BOM bytes at stream end and discards incomplete lines per WHATWG §9.2.6.
    public mutating func discardIncompleteAtEOF() {
        bomBuffer.removeAll(keepingCapacity: false)
        lineBytes.removeAll(keepingCapacity: false)
        pendingCR = false
        bomChecked = true
    }

    private mutating func processPostBOMByte(_ byte: UInt8, lines: inout [String]) throws {
        if pendingCR {
            pendingCR = false
            if byte == 0x0A {
                // Second byte of cross-chunk CRLF whose CR already emitted the line
                return
            }
        }

        if byte == 0x0D {
            lines.append(String(decoding: lineBytes, as: UTF8.self))
            lineBytes.removeAll(keepingCapacity: true)
            pendingCR = true
        } else if byte == 0x0A {
            lines.append(String(decoding: lineBytes, as: UTF8.self))
            lineBytes.removeAll(keepingCapacity: true)
        } else {
            if lineBytes.count >= maxLineBytes {
                throw FDBAppError.httpStatus(413, rawBody: "sse_line_exceeds_max_bytes")
            }
            lineBytes.append(byte)
        }
    }
}

/// Pure RFC 8895 / WHATWG EventSource line-by-line SSE frame parser.
/// Handles multi-line `data:` joined by `\n`, `event:` (including empty reset to `"message"`),
/// `id:` (including empty `id:` reset and `\0` rejection), `retry:`, ignores `:` comments,
/// and extracts numeric `seq` without full JSON AST decoding overhead.
public struct SSELineParser: Sendable {
    public static let defaultEventType = "message"

    private var eventName: String = defaultEventType
    private var eventID: String?
    private var sawIDField = false
    private var retryMs: Int64?
    private var dataLines: [String] = []
    private var hasFieldsInFrame = false

    public init() {}

    /// Feeds one decoded UTF-8 line (without trailing `\r`/`\n`). Returns a completed ``SSEFrame``
    /// ONLY when an empty delimiter line closes a non-empty frame (WHATWG §9.2.6).
    public mutating func feedLine(_ line: String) -> SSEFrame? {
        var normalizedLine = line
        if normalizedLine.hasPrefix("\u{FEFF}") && !hasFieldsInFrame {
            normalizedLine.removeFirst()
        }

        if normalizedLine.isEmpty {
            return dispatchPendingFrame()
        }
        if normalizedLine.hasPrefix(":") {
            // Comment / heartbeat ping
            return nil
        }

        let field: String
        let value: String
        if let colonIndex = normalizedLine.firstIndex(of: ":") {
            field = String(normalizedLine[..<colonIndex])
            var afterColon = normalizedLine[normalizedLine.index(after: colonIndex)...]
            if afterColon.first == " " {
                afterColon = afterColon.dropFirst()
            }
            value = String(afterColon)
        } else {
            field = normalizedLine
            value = ""
        }

        switch field {
        case "event":
            // Empty `event:` resets the frame's event type back to default "message"
            eventName = value.isEmpty ? Self.defaultEventType : value
            hasFieldsInFrame = true
        case "data":
            dataLines.append(value)
            hasFieldsInFrame = true
        case "id":
            if !value.contains("\0") {
                // Empty `id:` explicitly emits `""` so cursor tracking clears `Last-Event-ID`
                eventID = value
                sawIDField = true
                hasFieldsInFrame = true
            }
        case "retry":
            if !value.isEmpty, value.allSatisfy({ $0 >= "0" && $0 <= "9" }), let parsed = Int64(value), parsed > 0 {
                retryMs = parsed
                hasFieldsInFrame = true
            }
        default:
            break
        }
        return nil
    }

    /// Discards any buffered partial frame on unexpected EOF per WHATWG §9.2.6
    /// (never dispatches truncated frames or advances `Last-Event-ID`).
    public mutating func resetOnEOF() {
        resetFrame()
    }

    private mutating func dispatchPendingFrame() -> SSEFrame? {
        guard hasFieldsInFrame && (!dataLines.isEmpty || eventName != Self.defaultEventType || sawIDField) else {
            resetFrame()
            return nil
        }
        let joinedData = dataLines.joined(separator: "\n")
        let numericIDSeq = (eventID?.isEmpty == false) ? eventID.flatMap(Int64.init) : nil
        let seq = numericIDSeq ?? Self.extractSeqFromJSON(joinedData)
        let frame = SSEFrame(
            id: sawIDField ? (eventID ?? "") : nil,
            event: eventName,
            data: joinedData,
            retryMs: retryMs,
            seq: seq
        )
        resetFrame()
        return frame
    }

    private mutating func resetFrame() {
        eventName = Self.defaultEventType
        eventID = nil
        sawIDField = false
        retryMs = nil
        dataLines.removeAll(keepingCapacity: true)
        hasFieldsInFrame = false
    }

    /// Allocation-free top-level `"seq"` scanner avoiding `JSONDecoder()` overhead on every
    /// non-`seq` token streaming frame (120Hz delta frames).
    public static func extractSeqFromJSON(_ data: String) -> Int64? {
        if let result = data.utf8.withContiguousStorageIfAvailable({ extractSeqFromUTF8Buffer($0) }) {
            return result
        }
        let copy = Array(data.utf8)
        return copy.withUnsafeBufferPointer { extractSeqFromUTF8Buffer($0) }
    }

    private static func extractSeqFromUTF8Buffer(_ bytes: UnsafeBufferPointer<UInt8>) -> Int64? {
        var start = 0
        let count = bytes.count
        while start < count && (bytes[start] == 0x20 || bytes[start] == 0x09 || bytes[start] == 0x0A || bytes[start] == 0x0D) {
            start += 1
        }
        guard start < count, bytes[start] == 0x7B else { // '{'
            return nil
        }
        return fastScanTopLevelSeq(in: bytes, from: start)
    }

    private static func fastScanTopLevelSeq(in bytes: UnsafeBufferPointer<UInt8>, from rootBraceIndex: Int) -> Int64? {
        var i = rootBraceIndex + 1
        let n = bytes.count
        var depth = 1

        while i < n {
            let b = bytes[i]
            if b == 0x22 { // '"'
                let strStart = i + 1
                i += 1
                var hasEscape = false
                while i < n {
                    if bytes[i] == 0x5C { // '\\'
                        hasEscape = true
                        i += 2
                        continue
                    }
                    if bytes[i] == 0x22 {
                        break
                    }
                    i += 1
                }
                let strEnd = i
                i += 1 // past closing '"'

                if depth == 1 && !hasEscape && (strEnd - strStart) == 3
                    && (
                        (bytes[strStart] == 0x73 && bytes[strStart + 1] == 0x65 && bytes[strStart + 2] == 0x71) // "seq"
                        || (bytes[strStart] == 0x72 && bytes[strStart + 1] == 0x65 && bytes[strStart + 2] == 0x76) // "rev"
                    ) {
                    while i < n && (bytes[i] == 0x20 || bytes[i] == 0x09 || bytes[i] == 0x0A || bytes[i] == 0x0D) {
                        i += 1
                    }
                    if i < n && bytes[i] == 0x3A { // ':'
                        i += 1
                        while i < n && (bytes[i] == 0x20 || bytes[i] == 0x09 || bytes[i] == 0x0A || bytes[i] == 0x0D) {
                            i += 1
                        }
                        let isNegative: Bool
                        if i < n && bytes[i] == 0x2D {
                            isNegative = true
                            i += 1
                        } else {
                            isNegative = false
                        }
                        let digitStart = i
                        var parsed: Int64 = 0
                        var overflow = false
                        while i < n && bytes[i] >= 0x30 && bytes[i] <= 0x39 {
                            let digit = Int64(bytes[i] - 0x30)
                            let (mul, ov1) = parsed.multipliedReportingOverflow(by: 10)
                            let (next, ov2) = isNegative
                                ? mul.subtractingReportingOverflow(digit)
                                : mul.addingReportingOverflow(digit)
                            if ov1 || ov2 {
                                overflow = true
                            } else {
                                parsed = next
                            }
                            i += 1
                        }
                        if i > digitStart && !overflow {
                            return parsed
                        }
                    }
                }
                continue
            }
            if b == 0x7B || b == 0x5B { // '{' or '['
                depth += 1
            } else if b == 0x7D || b == 0x5D { // '}' or ']'
                depth -= 1
                if depth <= 0 {
                    break
                }
            }
            i += 1
        }
        return nil
    }
}

private enum SSEDataStreamEvent: Sendable {
    case response(HTTPURLResponse)
    case chunk(Data)
    case completed((any Error)?)
}

// safety-audit: NSObject URLSessionDataDelegate serializing response, chunk, and completion events into a bounded AsyncStream.
private final class SSETaskStreamDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    // safety-audit: HTTPURLResponse is immutable and accessed strictly under deliveryState OSAllocatedUnfairLock.
    private struct DeliveryState: @unchecked Sendable {
        var didYieldResponse = false
        var didFinish = false
        var receivedHTTPResponse: HTTPURLResponse?
    }

    private let continuation: AsyncStream<SSEDataStreamEvent>.Continuation
    private let pinningDelegate: SPKIPinningDelegate?
    private let activityTimestampNs: OSAllocatedUnfairLock<UInt64>
    private let deliveryState = OSAllocatedUnfairLock<DeliveryState>(initialState: DeliveryState())

    init(
        continuation: AsyncStream<SSEDataStreamEvent>.Continuation,
        pinningDelegate: SPKIPinningDelegate?,
        activityTimestampNs: OSAllocatedUnfairLock<UInt64>
    ) {
        self.continuation = continuation
        self.pinningDelegate = pinningDelegate
        self.activityTimestampNs = activityTimestampNs
        super.init()
    }

    var latestHTTPResponse: HTTPURLResponse? {
        deliveryState.withLock { $0.receivedHTTPResponse }
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        if let pinningDelegate {
            pinningDelegate.urlSession(session, didReceive: challenge, completionHandler: completionHandler)
        } else {
            completionHandler(.performDefaultHandling, nil)
        }
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        bumpActivity()
        deliveryState.withLock { state in
            guard !state.didFinish else { return }
            if !state.didYieldResponse, let http = response as? HTTPURLResponse {
                state.didYieldResponse = true
                state.receivedHTTPResponse = http
                continuation.yield(.response(http))
            }
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        bumpActivity()
        guard !data.isEmpty else { return }
        deliveryState.withLock { state in
            guard !state.didFinish else { return }
            if !state.didYieldResponse, let http = dataTask.response as? HTTPURLResponse {
                state.didYieldResponse = true
                state.receivedHTTPResponse = http
                continuation.yield(.response(http))
            }
            continuation.yield(.chunk(data))
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        bumpActivity()
        deliveryState.withLock { state in
            guard !state.didFinish else { return }
            state.didFinish = true
            if !state.didYieldResponse, let http = task.response as? HTTPURLResponse {
                state.didYieldResponse = true
                state.receivedHTTPResponse = http
                continuation.yield(.response(http))
            }
            continuation.yield(.completed(error))
            continuation.finish()
        }
    }

    private func bumpActivity() {
        let now = DispatchTime.now().uptimeNanoseconds
        activityTimestampNs.withLock { $0 = now }
    }
}

/// Debounced SSE connection health state (`dropGrace = 5s`, `initialGrace = 1s`, `401` at `0ms`).
public enum SSEConnectionState: String, Sendable, Equatable {
    case connecting
    case connected
    case reconnecting
    case offline
    case unauthorized
}

/// Zero-dependency chunked `URLSession` SSE engine conforming to ``FDBSSEClientProtocol`` with:
/// - WHATWG §9.2.6 strict framing (zero partial-frame emission on mid-stream disconnect)
/// - Chunked `Data` scanning (`1 MiB` line guard, `\r\n`/`\n`/`\r`, UTF-8 BOM, split multi-byte UTF-8)
/// - Single-flight 401 token refresh via ``UnauthorizedCoordinator``
/// - `45s` heartbeat idle watchdog against half-open Wi-Fi/5G sockets
/// - `NWPathMonitor` instant backoff wakeup on network switch
/// - `5s` dropGrace / `1s` initialGrace connection-state debouncing (`401` surfaces at `0ms`)
public final class URLSessionSSEClient: FDBSSEClientProtocol, Sendable {
    public typealias SleepClosure = @Sendable (UInt64) async throws -> Void
    public typealias ConnectionStateHandler = @Sendable (SSEConnectionState) -> Void

    public static let eventAuthRevoked = "auth_revoked"
    public static let eventSessionRevoked = "session_revoked"
    public static let eventKillSwitch = "kill_switch"
    public static let eventShutdown = "shutdown"

    public static let terminalEvents: Set<String> = [
        eventAuthRevoked,
        eventSessionRevoked,
        eventKillSwitch,
        eventShutdown,
    ]

    public static let defaultBackgroundGraceNanoseconds: UInt64 = 15_000_000_000
    public static let defaultHeartbeatTimeoutNanoseconds: UInt64 = 45_000_000_000
    public static let defaultDropGraceNanoseconds: UInt64 = 5_000_000_000
    public static let defaultInitialGraceNanoseconds: UInt64 = 1_000_000_000
    public static let defaultMaxBufferedFrames: Int = 2_048

    private let session: URLSession
    private let ownsSession: Bool
    private let credentialVault: any CredentialVaultProtocol
    private let pinningDelegate: SPKIPinningDelegate?
    private let unauthorizedCoordinator: UnauthorizedCoordinator
    private let lifecycleController: SSELifecycleController
    private let pathObserver: (any NetworkPathObserving)?
    private let ownsPathObserver: Bool
    private let backoff: any SSEReconnectBackoffProtocol
    private let sleep: SleepClosure
    private let backgroundGraceNanoseconds: UInt64
    private let heartbeatTimeoutNanoseconds: UInt64
    private let dropGraceNanoseconds: UInt64
    private let initialGraceNanoseconds: UInt64
    private let onConnectionStateChange: ConnectionStateHandler?
    private let maxLineBytes: Int
    private let maxBufferedFrames: Int
    private let userAgent: String
    private let logger: any SafeLoggerProtocol

    public init(
        session: URLSession? = nil,
        credentialVault: any CredentialVaultProtocol,
        pinningDelegate: SPKIPinningDelegate? = nil,
        unauthorizedCoordinator: UnauthorizedCoordinator = UnauthorizedCoordinator(),
        lifecycleController: SSELifecycleController = SSELifecycleController(isForeground: true),
        pathObserver: (any NetworkPathObserving)? = nil,
        enableSystemPathMonitor: Bool = true,
        backoff: any SSEReconnectBackoffProtocol = FullJitterExponentialBackoff(),
        sleep: @escaping SleepClosure = { try await Task.sleep(nanoseconds: $0) },
        backgroundGraceNanoseconds: UInt64 = URLSessionSSEClient.defaultBackgroundGraceNanoseconds,
        heartbeatTimeoutNanoseconds: UInt64 = URLSessionSSEClient.defaultHeartbeatTimeoutNanoseconds,
        dropGraceNanoseconds: UInt64 = URLSessionSSEClient.defaultDropGraceNanoseconds,
        initialGraceNanoseconds: UInt64 = URLSessionSSEClient.defaultInitialGraceNanoseconds,
        onConnectionStateChange: ConnectionStateHandler? = nil,
        maxLineBytes: Int = SSEChunkScanner.defaultMaxLineBytes,
        maxBufferedFrames: Int = URLSessionSSEClient.defaultMaxBufferedFrames,
        userAgent: String = URLSessionFDBAPIClient.defaultUserAgent,
        clientVersion: String? = nil,
        logger: any SafeLoggerProtocol = SafeLogger()
    ) {
        if let session {
            self.session = session
            self.ownsSession = false
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.httpShouldSetCookies = false
            config.httpCookieAcceptPolicy = .never
            config.timeoutIntervalForRequest = 300
            config.timeoutIntervalForResource = 0
            self.session = URLSession(configuration: config, delegate: pinningDelegate, delegateQueue: nil)
            self.ownsSession = true
        }
        self.credentialVault = credentialVault
        self.pinningDelegate = pinningDelegate
        self.unauthorizedCoordinator = unauthorizedCoordinator
        self.lifecycleController = lifecycleController
        if let pathObserver {
            self.pathObserver = pathObserver
            self.ownsPathObserver = false
        } else if enableSystemPathMonitor && session == nil {
            self.pathObserver = SystemNetworkPathObserver()
            self.ownsPathObserver = true
        } else {
            self.pathObserver = nil
            self.ownsPathObserver = false
        }
        self.backoff = backoff
        self.sleep = sleep
        self.backgroundGraceNanoseconds = backgroundGraceNanoseconds
        self.heartbeatTimeoutNanoseconds = heartbeatTimeoutNanoseconds
        self.dropGraceNanoseconds = dropGraceNanoseconds
        self.initialGraceNanoseconds = initialGraceNanoseconds
        self.onConnectionStateChange = onConnectionStateChange
        self.maxLineBytes = max(64, maxLineBytes)
        self.maxBufferedFrames = max(16, maxBufferedFrames)
        if let clientVersion, userAgent == URLSessionFDBAPIClient.defaultUserAgent {
            self.userAgent = URLSessionFDBAPIClient.makeUserAgent(clientVersion: clientVersion)
        } else {
            self.userAgent = userAgent
        }
        self.logger = logger
    }

    /// Explicitly invalidates owned URLSession and NWPathMonitor resources during teardown.
    public func invalidate() {
        if ownsPathObserver {
            pathObserver?.stop()
        }
        if ownsSession {
            session.invalidateAndCancel()
        }
    }

    public func streamConversationEvents(
        endpoint: ServerEndpoint,
        conversationID: String,
        afterSeq: Int64?,
        runID: String?
    ) -> AsyncThrowingStream<SSEFrame, any Error> {
        let safeID: String
        do {
            safeID = try URLSessionFDBAPIClient.validateSinglePathSegment(conversationID, fieldName: "conversation_id")
        } catch {
            return AsyncThrowingStream { continuation in
                continuation.finish(throwing: error)
            }
        }
        var extraQuery: [URLQueryItem] = []
        if let runID, !runID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            extraQuery.append(URLQueryItem(name: "run_id", value: runID))
        }
        return streamExtensionEvents(
            endpoint: endpoint,
            slug: FDBExtensionSlugs.workspaceHubChat,
            path: "conversations/\(safeID)/events",
            initialLastEventID: afterSeq.map(String.init),
            initialAfterSeq: afterSeq,
            extraQueryItems: extraQuery
        )
    }

    public func streamAgentRunEvents(
        endpoint: ServerEndpoint,
        runID: String,
        lastEventID: String?,
        afterSeq: Int64?
    ) -> AsyncThrowingStream<SSEFrame, any Error> {
        let safeRunID: String
        do {
            safeRunID = try URLSessionFDBAPIClient.validateSinglePathSegment(runID, fieldName: "run_id")
        } catch {
            return AsyncThrowingStream { continuation in
                continuation.finish(throwing: error)
            }
        }
        let effectiveLastEventID = lastEventID ?? afterSeq.map(String.init)
        return stream(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "agent", "runs", safeRunID, "events"],
            initialLastEventID: effectiveLastEventID,
            initialAfterSeq: afterSeq,
            extraQueryItems: [],
            extensionSlug: nil
        )
    }

    public func streamExtensionEvents(
        endpoint: ServerEndpoint,
        slug: String,
        path: String,
        initialLastEventID: String? = nil,
        initialAfterSeq: Int64? = nil,
        extraQueryItems: [URLQueryItem] = []
    ) -> AsyncThrowingStream<SSEFrame, any Error> {
        let pathSegments: [String]
        do {
            pathSegments = try URLSessionFDBAPIClient.resolveExtensionRouteSegments(slug: slug, path: path)
        } catch {
            return AsyncThrowingStream { continuation in
                continuation.finish(throwing: error)
            }
        }
        return stream(
            endpoint: endpoint,
            pathSegments: pathSegments,
            initialLastEventID: initialLastEventID,
            initialAfterSeq: initialAfterSeq,
            extraQueryItems: extraQueryItems,
            extensionSlug: slug.trimmingCharacters(in: .whitespacesAndNewlines)
        )
    }

    /// Streams a native `fdbase` chat turn via `POST /api/v1/conversations/{id}/messages/stream`.
    /// Sends the JSON `StreamMessageRequest` payload and streams `event: chat` frames until EOF
    /// without re-POSTing on normal stream completion.
    public func streamConversationMessage(
        endpoint: ServerEndpoint,
        conversationID: String,
        request: StreamMessageRequest
    ) -> AsyncThrowingStream<SSEFrame, any Error> {
        let safeID: String
        let bodyData: Data
        do {
            safeID = try URLSessionFDBAPIClient.validateSinglePathSegment(conversationID, fieldName: "conversation_id")
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys]
            bodyData = try encoder.encode(request)
        } catch {
            return AsyncThrowingStream { continuation in
                continuation.finish(throwing: error)
            }
        }
        return stream(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "conversations", safeID, "messages", "stream"],
            initialLastEventID: nil,
            initialAfterSeq: nil,
            extraQueryItems: [],
            extensionSlug: nil,
            httpMethod: "POST",
            bodyData: bodyData,
            cursorQueryParam: nil,
            reconnectOnEOF: false
        )
    }

    /// Streams realtime organization- and space-scoped `SequencedEvent` notifications via
    /// `fdbase` native `GET /api/v1/events/stream?since=<rev>&space_id=<spaceID>`,
    /// reconnecting seamlessly with both `Last-Event-ID` and `?since=<rev>`.
    public func streamSystemEvents(
        endpoint: ServerEndpoint,
        sinceRev: Int64?,
        spaceID: String?
    ) -> AsyncThrowingStream<SSEFrame, any Error> {
        var extraQuery: [URLQueryItem] = []
        if let spaceID = spaceID?.trimmingCharacters(in: .whitespacesAndNewlines), !spaceID.isEmpty {
            extraQuery.append(URLQueryItem(name: "space_id", value: spaceID))
        }
        return stream(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "events", "stream"],
            initialLastEventID: sinceRev.map(String.init),
            initialAfterSeq: sinceRev,
            extraQueryItems: extraQuery,
            extensionSlug: nil,
            httpMethod: "GET",
            bodyData: nil,
            cursorQueryParam: "since",
            reconnectOnEOF: true
        )
    }

    public func streamAuthEvents(
        endpoint: ServerEndpoint,
        lastEventID: String?
    ) -> AsyncThrowingStream<SSEFrame, any Error> {
        stream(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "auth", "events"],
            initialLastEventID: lastEventID,
            initialAfterSeq: lastEventID.flatMap(Int64.init),
            extraQueryItems: [],
            extensionSlug: nil
        )
    }

    public func stream(
        endpoint: ServerEndpoint,
        pathSegments: [String],
        initialLastEventID: String? = nil,
        initialAfterSeq: Int64? = nil,
        extraQueryItems: [URLQueryItem] = [],
        extensionSlug: String? = nil,
        httpMethod: String = "GET",
        bodyData: Data? = nil,
        cursorQueryParam: String? = "after_seq",
        reconnectOnEOF: Bool = true
    ) -> AsyncThrowingStream<SSEFrame, any Error> {
        AsyncThrowingStream(bufferingPolicy: .bufferingNewest(maxBufferedFrames)) { continuation in
            let task = Task {
                await self.runStreamLoop(
                    endpoint: endpoint,
                    pathSegments: pathSegments,
                    initialLastEventID: initialLastEventID,
                    initialAfterSeq: initialAfterSeq,
                    extraQueryItems: extraQueryItems,
                    extensionSlug: extensionSlug,
                    httpMethod: httpMethod,
                    bodyData: bodyData,
                    cursorQueryParam: cursorQueryParam,
                    reconnectOnEOF: reconnectOnEOF,
                    continuation: continuation
                )
            }
            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }

    // MARK: - Internal Reconnect Loop

    private enum AttemptOutcome: Sendable {
        case terminalEvent
        case unauthorized(Int, seenGeneration: UInt64)
        case forbidden(Int)
        case pluginUnavailable(String, Int)
        case unrecoverableError(FDBAppError)
        case backgroundSuspended(lastEventID: String?, lastSeq: Int64?, lastBootID: String?)
        case disconnected(
            lastEventID: String?,
            lastSeq: Int64?,
            lastBootID: String?,
            serverRetryMs: Int64?,
            retryAfterNs: UInt64?,
            receivedFrame: Bool
        )
    }

    private actor DropGraceTracker {
        private let dropGraceNs: UInt64
        private let initialGraceNs: UInt64
        private let sleep: SleepClosure
        private let onChange: ConnectionStateHandler?
        private var state: SSEConnectionState = .connecting
        private var hasConnectedOnce = false
        private var graceTask: Task<Void, Never>?

        init(
            dropGraceNs: UInt64,
            initialGraceNs: UInt64,
            sleep: @escaping SleepClosure,
            onChange: ConnectionStateHandler?
        ) {
            self.dropGraceNs = dropGraceNs
            self.initialGraceNs = initialGraceNs
            self.sleep = sleep
            self.onChange = onChange
        }

        func markConnected() {
            graceTask?.cancel()
            graceTask = nil
            hasConnectedOnce = true
            transition(to: .connected)
        }

        func markUnauthorizedImmediately() {
            graceTask?.cancel()
            graceTask = nil
            transition(to: .unauthorized)
        }

        func markDisconnected() {
            if state != .offline {
                transition(to: .reconnecting)
            }
            guard graceTask == nil && state != .offline else { return }
            let graceNs = hasConnectedOnce ? dropGraceNs : initialGraceNs
            if graceNs == 0 {
                transition(to: .offline)
                return
            }
            let sleepFn = sleep
            graceTask = Task { [weak self] in
                do {
                    try await sleepFn(graceNs)
                } catch {
                    return
                }
                guard !Task.isCancelled else { return }
                await self?.promoteToOffline()
            }
        }

        func cancelGrace() {
            graceTask?.cancel()
            graceTask = nil
        }

        private func promoteToOffline() {
            graceTask = nil
            if state == .reconnecting || state == .connecting {
                transition(to: .offline)
            }
        }

        private func transition(to next: SSEConnectionState) {
            guard state != next else { return }
            state = next
            onChange?(next)
        }
    }

    private func runStreamLoop(
        endpoint: ServerEndpoint,
        pathSegments: [String],
        initialLastEventID: String?,
        initialAfterSeq: Int64?,
        extraQueryItems: [URLQueryItem],
        extensionSlug: String?,
        httpMethod: String,
        bodyData: Data?,
        cursorQueryParam: String?,
        reconnectOnEOF: Bool,
        continuation: AsyncThrowingStream<SSEFrame, any Error>.Continuation
    ) async {
        var lastEventID = initialLastEventID
        var lastSeq = initialAfterSeq
        var lastBootID: String? = nil
        var retryAttempt = 0
        var consecutive401AfterRefresh = false
        let graceTracker = DropGraceTracker(
            dropGraceNs: dropGraceNanoseconds,
            initialGraceNs: initialGraceNanoseconds,
            sleep: sleep,
            onChange: onConnectionStateChange
        )
        defer {
            Task { await graceTracker.cancelGrace() }
        }

        while !Task.isCancelled {
            if await !lifecycleController.isForeground {
                await graceTracker.cancelGrace()
                await lifecycleController.waitUntilForeground()
                if Task.isCancelled { break }
                retryAttempt = 0
            }

            let pathGenBeforeAttempt = pathObserver?.pathGeneration ?? 0
            let outcome = await connectOnceWithLifecycle(
                endpoint: endpoint,
                pathSegments: pathSegments,
                extraQueryItems: extraQueryItems,
                lastEventID: lastEventID,
                lastSeq: lastSeq,
                lastBootID: lastBootID,
                extensionSlug: extensionSlug,
                httpMethod: httpMethod,
                bodyData: bodyData,
                cursorQueryParam: cursorQueryParam,
                graceTracker: graceTracker,
                continuation: continuation
            )

            if Task.isCancelled {
                break
            }

            switch outcome {
            case .terminalEvent:
                await graceTracker.cancelGrace()
                continuation.finish()
                return

            case let .unauthorized(status, seenGeneration):
                if !consecutive401AfterRefresh {
                    let recovered = await unauthorizedCoordinator.handleUnauthorized(
                        serverID: endpoint.serverID,
                        seenGeneration: seenGeneration
                    )
                    if recovered {
                        consecutive401AfterRefresh = true
                        retryAttempt = 0
                        continue
                    }
                }
                await graceTracker.markUnauthorizedImmediately()
                continuation.yield(
                    SSEFrame(
                        id: lastEventID,
                        event: Self.eventAuthRevoked,
                        data: "{\"status\":\(status)}",
                        seq: lastSeq
                    )
                )
                continuation.finish()
                return

            case let .forbidden(status):
                await graceTracker.markUnauthorizedImmediately()
                continuation.yield(
                    SSEFrame(
                        id: lastEventID,
                        event: Self.eventAuthRevoked,
                        data: "{\"status\":\(status)}",
                        seq: lastSeq
                    )
                )
                continuation.finish()
                return

            case let .pluginUnavailable(slug, status):
                await graceTracker.cancelGrace()
                continuation.finish(
                    throwing: FDBAppError.pluginUnavailable(slug: slug, detail: "HTTP \(status)")
                )
                return

            case let .unrecoverableError(appError):
                await graceTracker.cancelGrace()
                continuation.finish(throwing: appError)
                return

            case let .backgroundSuspended(updatedID, updatedSeq, updatedBootID):
                lastEventID = updatedID
                lastSeq = updatedSeq
                lastBootID = updatedBootID
                await graceTracker.cancelGrace()
                if !reconnectOnEOF {
                    continuation.finish()
                    return
                }
                retryAttempt = 0
                consecutive401AfterRefresh = false
                continue

            case let .disconnected(updatedID, updatedSeq, updatedBootID, serverRetryMs, retryAfterNs, receivedFrame):
                lastEventID = updatedID
                lastSeq = updatedSeq
                lastBootID = updatedBootID
                if !reconnectOnEOF {
                    await graceTracker.cancelGrace()
                    // Single-turn POST SSE (e.g. POST /api/v1/conversations/{id}/messages/stream)
                    // terminates cleanly on EOF without re-POSTing user prompts.
                    continuation.finish()
                    return
                }
                if receivedFrame {
                    retryAttempt = 0
                    consecutive401AfterRefresh = false
                }
                if await !lifecycleController.isForeground {
                    await graceTracker.cancelGrace()
                    continue
                }
                await graceTracker.markDisconnected()
                let waitNs: UInt64
                if let retryAfterNs {
                    waitNs = retryAfterNs
                } else if let serverRetryMs, serverRetryMs > 0 {
                    waitNs = UInt64(serverRetryMs) * 1_000_000
                } else {
                    waitNs = backoff.nextDelayNanoseconds(attempt: retryAttempt)
                }
                retryAttempt += 1
                let sleptOrWoken = await waitBackoffOrNetworkWakeup(
                    waitNs: waitNs,
                    sincePathGeneration: pathGenBeforeAttempt
                )
                if !sleptOrWoken {
                    break
                }
            }
        }

        await graceTracker.cancelGrace()
        continuation.finish()
    }

    /// Races backoff sleep against `NWPathMonitor` network restoration / Wi-Fi<->5G interface handover,
    /// checking `sincePathGeneration` atomically so handovers occurring during disconnect or before
    /// continuation registration are never missed.
    private func waitBackoffOrNetworkWakeup(waitNs: UInt64, sincePathGeneration: UInt64) async -> Bool {
        guard let pathObserver else {
            do {
                try await sleep(waitNs)
                return !Task.isCancelled
            } catch {
                return false
            }
        }

        if pathObserver.isOnline && pathObserver.pathGeneration != sincePathGeneration {
            return !Task.isCancelled
        }

        return await withTaskGroup(of: Bool.self) { group in
            group.addTask {
                await pathObserver.waitForPathChange(since: sincePathGeneration)
                return !Task.isCancelled
            }
            group.addTask {
                do {
                    try await self.sleep(waitNs)
                    return !Task.isCancelled
                } catch {
                    return false
                }
            }
            let first = await group.next() ?? false
            group.cancelAll()
            return first
        }
    }

    private enum LifecycleRaceResult: Sendable {
        case attempt(AttemptOutcome)
        case backgroundGraceElapsed
    }

    private func connectOnceWithLifecycle(
        endpoint: ServerEndpoint,
        pathSegments: [String],
        extraQueryItems: [URLQueryItem],
        lastEventID: String?,
        lastSeq: Int64?,
        lastBootID: String?,
        extensionSlug: String?,
        httpMethod: String,
        bodyData: Data?,
        cursorQueryParam: String?,
        graceTracker: DropGraceTracker,
        continuation: AsyncThrowingStream<SSEFrame, any Error>.Continuation
    ) async -> AttemptOutcome {
        await withTaskGroup(of: LifecycleRaceResult.self) { group in
            group.addTask {
                let outcome = await self.connectOnce(
                    endpoint: endpoint,
                    pathSegments: pathSegments,
                    extraQueryItems: extraQueryItems,
                    lastEventID: lastEventID,
                    lastSeq: lastSeq,
                    lastBootID: lastBootID,
                    extensionSlug: extensionSlug,
                    httpMethod: httpMethod,
                    bodyData: bodyData,
                    cursorQueryParam: cursorQueryParam,
                    graceTracker: graceTracker,
                    continuation: continuation
                )
                return .attempt(outcome)
            }

            group.addTask {
                while !Task.isCancelled {
                    await self.lifecycleController.waitUntilBackground()
                    if Task.isCancelled { return .backgroundGraceElapsed }
                    do {
                        try await self.sleep(self.backgroundGraceNanoseconds)
                    } catch {
                        return .backgroundGraceElapsed
                    }
                    if Task.isCancelled { return .backgroundGraceElapsed }
                    if await !self.lifecycleController.isForeground {
                        return .backgroundGraceElapsed
                    }
                }
                return .backgroundGraceElapsed
            }

            guard let first = await group.next() else {
                return .disconnected(
                    lastEventID: lastEventID,
                    lastSeq: lastSeq,
                    lastBootID: lastBootID,
                    serverRetryMs: nil,
                    retryAfterNs: nil,
                    receivedFrame: false
                )
            }

            switch first {
            case let .attempt(outcome):
                group.cancelAll()
                return outcome

            case .backgroundGraceElapsed:
                group.cancelAll()
                var attemptOutcome: AttemptOutcome?
                while let next = await group.next() {
                    if case let .attempt(outcome) = next {
                        attemptOutcome = outcome
                    }
                }
                let resolved = attemptOutcome ?? .disconnected(
                    lastEventID: lastEventID,
                    lastSeq: lastSeq,
                    lastBootID: lastBootID,
                    serverRetryMs: nil,
                    retryAfterNs: nil,
                    receivedFrame: false
                )
                if !Task.isCancelled,
                   case let .disconnected(updatedID, updatedSeq, updatedBootID, _, _, _) = resolved {
                    return .backgroundSuspended(
                        lastEventID: updatedID,
                        lastSeq: updatedSeq,
                        lastBootID: updatedBootID
                    )
                }
                return resolved
            }
        }
    }

    private static let maxRawChunkBufferEvents = 1_024

    private func connectOnce(
        endpoint: ServerEndpoint,
        pathSegments: [String],
        extraQueryItems: [URLQueryItem],
        lastEventID: String?,
        lastSeq: Int64?,
        lastBootID: String?,
        extensionSlug: String?,
        httpMethod: String,
        bodyData: Data?,
        cursorQueryParam: String?,
        graceTracker: DropGraceTracker,
        continuation: AsyncThrowingStream<SSEFrame, any Error>.Continuation
    ) async -> AttemptOutcome {
        var currentID = lastEventID
        var currentSeq = lastSeq
        var currentBootID = lastBootID
        var serverRetryMs: Int64?
        var receivedFrame = false

        if Task.isCancelled {
            return .disconnected(
                lastEventID: currentID,
                lastSeq: currentSeq,
                lastBootID: currentBootID,
                serverRetryMs: serverRetryMs,
                retryAfterNs: nil,
                receivedFrame: false
            )
        }

        let seenGeneration = await unauthorizedCoordinator.currentGeneration(for: endpoint.serverID)

        guard let request = await buildSSERequest(
            endpoint: endpoint,
            pathSegments: pathSegments,
            extraQueryItems: extraQueryItems,
            lastEventID: currentID,
            lastSeq: currentSeq,
            lastBootID: currentBootID,
            httpMethod: httpMethod,
            bodyData: bodyData,
            cursorQueryParam: cursorQueryParam
        ) else {
            return .unrecoverableError(.unexpected(typeName: "InvalidBaseURL", detail: "Malformed SSE base URL"))
        }

        if Task.isCancelled {
            return .disconnected(
                lastEventID: currentID,
                lastSeq: currentSeq,
                lastBootID: currentBootID,
                serverRetryMs: serverRetryMs,
                retryAfterNs: nil,
                receivedFrame: false
            )
        }

        let activityNs = OSAllocatedUnfairLock<UInt64>(initialState: DispatchTime.now().uptimeNanoseconds)
        let timedOutByWatchdog = OSAllocatedUnfairLock<Bool>(initialState: false)

        let (eventStream, eventContinuation) = AsyncStream<SSEDataStreamEvent>.makeStream(
            bufferingPolicy: .bufferingNewest(Self.maxRawChunkBufferEvents)
        )
        let taskDelegate = SSETaskStreamDelegate(
            continuation: eventContinuation,
            pinningDelegate: pinningDelegate,
            activityTimestampNs: activityNs
        )
        let dataTask = session.dataTask(with: request)
        dataTask.delegate = taskDelegate

        let resumeTimeNs = DispatchTime.now().uptimeNanoseconds
        activityNs.withLock { $0 = resumeTimeNs }
        dataTask.resume()

        let watchdogIntervalNs = max(UInt64(10_000_000), min(heartbeatTimeoutNanoseconds / 3, 5_000_000_000))
        let heartbeatLimitNs = heartbeatTimeoutNanoseconds
        let watchdogTask = Task {
            while !Task.isCancelled && heartbeatLimitNs > 0 {
                do {
                    try await Task.sleep(nanoseconds: watchdogIntervalNs)
                } catch {
                    return
                }
                if Task.isCancelled { return }
                let lastActive = activityNs.withLock { $0 }
                let now = DispatchTime.now().uptimeNanoseconds
                if now >= lastActive && (now - lastActive) >= heartbeatLimitNs {
                    timedOutByWatchdog.withLock { $0 = true }
                    dataTask.cancel()
                    return
                }
            }
        }

        defer {
            watchdogTask.cancel()
            dataTask.cancel()
            eventContinuation.finish()
        }

        var httpResponse: HTTPURLResponse?
        var errorBodyData = Data()
        var scanner = SSEChunkScanner(maxLineBytes: maxLineBytes)
        var parser = SSELineParser()

        return await withTaskCancellationHandler {
            for await event in eventStream {
                if Task.isCancelled {
                    return .disconnected(
                        lastEventID: currentID,
                        lastSeq: currentSeq,
                        lastBootID: currentBootID,
                        serverRetryMs: serverRetryMs,
                        retryAfterNs: nil,
                        receivedFrame: receivedFrame
                    )
                }

                switch event {
                case let .response(resp):
                    httpResponse = resp
                    let status = resp.statusCode
                    if status == 401 {
                        return .unauthorized(status, seenGeneration: seenGeneration)
                    }
                    if status == 403 {
                        return .forbidden(status)
                    }
                    if (200...299).contains(status) {
                        await graceTracker.markConnected()
                    }

                case let .chunk(chunk):
                    if httpResponse == nil, let recovered = taskDelegate.latestHTTPResponse {
                        httpResponse = recovered
                        let status = recovered.statusCode
                        if status == 401 {
                            return .unauthorized(status, seenGeneration: seenGeneration)
                        }
                        if status == 403 {
                            return .forbidden(status)
                        }
                        if (200...299).contains(status) {
                            await graceTracker.markConnected()
                        }
                    }
                    guard let resp = httpResponse else { continue }
                    let status = resp.statusCode
                    if (200...299).contains(status) {
                        do {
                            let lines = try scanner.feedChunk(chunk)
                            for line in lines {
                                if let frame = parser.feedLine(line) {
                                    receivedFrame = true
                                    updateCursors(
                                        from: frame,
                                        lastEventID: &currentID,
                                        lastSeq: &currentSeq,
                                        lastBootID: &currentBootID,
                                        serverRetryMs: &serverRetryMs
                                    )
                                    continuation.yield(frame)
                                    if Self.terminalEvents.contains(frame.event) {
                                        if frame.event == Self.eventAuthRevoked || frame.event == Self.eventSessionRevoked {
                                            await graceTracker.markUnauthorizedImmediately()
                                        }
                                        return .terminalEvent
                                    }
                                }
                            }
                        } catch let appError as FDBAppError {
                            return .unrecoverableError(appError)
                        } catch {
                            return .unrecoverableError(.unexpected(typeName: "SSEFramingError", detail: nil))
                        }
                    } else if errorBodyData.count < 16_384 {
                        let remaining = 16_384 - errorBodyData.count
                        errorBodyData.append(chunk.prefix(remaining))
                    }

                case let .completed(transportError):
                    // WHATWG §9.2.6: discard any unterminated line or incomplete frame on EOF / disconnect!
                    scanner.discardIncompleteAtEOF()
                    parser.resetOnEOF()

                    if httpResponse == nil {
                        httpResponse = taskDelegate.latestHTTPResponse
                    }
                    if let resp = httpResponse, !(200...299).contains(resp.statusCode) {
                        return classifyNon2xxResponse(
                            resp,
                            bodyData: errorBodyData,
                            extensionSlug: extensionSlug,
                            lastEventID: currentID,
                            lastSeq: currentSeq,
                            lastBootID: currentBootID,
                            serverRetryMs: serverRetryMs
                        )
                    }

                    if timedOutByWatchdog.withLock({ $0 }) {
                        logger.log(.debug, category: "FDBNetworking", message: "SSE heartbeat watchdog fired; reconnecting")
                        return .disconnected(
                            lastEventID: currentID,
                            lastSeq: currentSeq,
                            lastBootID: currentBootID,
                            serverRetryMs: serverRetryMs,
                            retryAfterNs: nil,
                            receivedFrame: receivedFrame
                        )
                    }

                    if let transportError {
                        if transportError is CancellationError || Task.isCancelled {
                            return .disconnected(
                                lastEventID: currentID,
                                lastSeq: currentSeq,
                                lastBootID: currentBootID,
                                serverRetryMs: serverRetryMs,
                                retryAfterNs: nil,
                                receivedFrame: receivedFrame
                            )
                        }
                        let mapped = FDBNetworkErrorMapper.mapTransportError(
                            transportError,
                            host: request.url?.host,
                            pinningDelegate: pinningDelegate
                        )
                        switch mapped {
                        case .spkiPinMismatch, .tlsError:
                            logger.log(.warning, category: "FDBNetworking", message: "SSE aborted fail-closed due to TLS/SPKI validation error")
                            return .unrecoverableError(mapped)
                        default:
                            logger.log(.debug, category: "FDBNetworking", message: "SSE connection closed; scheduling reconnect")
                            return .disconnected(
                                lastEventID: currentID,
                                lastSeq: currentSeq,
                                lastBootID: currentBootID,
                                serverRetryMs: serverRetryMs,
                                retryAfterNs: nil,
                                receivedFrame: receivedFrame
                            )
                        }
                    }

                    return .disconnected(
                        lastEventID: currentID,
                        lastSeq: currentSeq,
                        lastBootID: currentBootID,
                        serverRetryMs: serverRetryMs,
                        retryAfterNs: nil,
                        receivedFrame: receivedFrame
                    )
                }
            }

            return .disconnected(
                lastEventID: currentID,
                lastSeq: currentSeq,
                lastBootID: currentBootID,
                serverRetryMs: serverRetryMs,
                retryAfterNs: nil,
                receivedFrame: receivedFrame
            )
        } onCancel: {
            watchdogTask.cancel()
            dataTask.cancel()
            eventContinuation.finish()
        }
    }

    private func classifyNon2xxResponse(
        _ response: HTTPURLResponse,
        bodyData: Data,
        extensionSlug: String?,
        lastEventID: String?,
        lastSeq: Int64?,
        lastBootID: String?,
        serverRetryMs: Int64?
    ) -> AttemptOutcome {
        let status = response.statusCode
        let contentType = response.value(forHTTPHeaderField: "Content-Type")

        if let extensionSlug {
            if status == 501 {
                return .pluginUnavailable(extensionSlug, status)
            }
            if status == 404 {
                // Distinguish plain-text router 404 (extension unmounted) from JSON ProblemDetail 404 (deleted conversation/session)!
                let mapped = FDBNetworkErrorMapper.mapHTTPFailure(
                    status: status,
                    contentType: contentType,
                    bodyData: bodyData
                )
                switch mapped {
                case let .problem(problem):
                    let code = (problem.code ?? "").lowercased()
                    if code == "plugin_unavailable" || code == "extension_not_found" || code == "extension_unavailable" {
                        return .pluginUnavailable(extensionSlug, status)
                    }
                    return .unrecoverableError(mapped)
                default:
                    let trimmedBody = String(data: bodyData, encoding: .utf8)?
                        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    if !trimmedBody.hasPrefix("{") {
                        return .pluginUnavailable(extensionSlug, status)
                    }
                    return .unrecoverableError(mapped)
                }
            }
        }

        if status == 429 || status == 503 {
            let retryAfterNs = FDBNetworkErrorMapper.parseRetryAfterNanoseconds(
                response.value(forHTTPHeaderField: "Retry-After")
            )
            return .disconnected(
                lastEventID: lastEventID,
                lastSeq: lastSeq,
                lastBootID: lastBootID,
                serverRetryMs: serverRetryMs,
                retryAfterNs: retryAfterNs,
                receivedFrame: false
            )
        }

        // Transient server or gateway timeout errors reconnect with backoff
        if status == 408 || (500...599).contains(status) {
            return .disconnected(
                lastEventID: lastEventID,
                lastSeq: lastSeq,
                lastBootID: lastBootID,
                serverRetryMs: serverRetryMs,
                retryAfterNs: nil,
                receivedFrame: false
            )
        }

        // Deterministic 4xx client errors (400, 404, 405, 409, 410, 413, 422, etc.) MUST NOT infinite-loop!
        let mapped = FDBNetworkErrorMapper.mapHTTPFailure(
            status: status,
            contentType: contentType,
            bodyData: bodyData
        )
        return .unrecoverableError(mapped)
    }

    private func updateCursors(
        from frame: SSEFrame,
        lastEventID: inout String?,
        lastSeq: inout Int64?,
        lastBootID: inout String?,
        serverRetryMs: inout Int64?
    ) {
        if let jsonData = frame.data.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: jsonData) as? [String: Any],
           let eventType = obj["type"] as? String {
            if let bootID = obj["boot_id"] as? String,
               !bootID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                lastBootID = bootID.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if eventType == "resync_required" {
                let currentRev = (obj["current_rev"] as? NSNumber)?.int64Value ?? 0
                lastSeq = currentRev
                lastEventID = currentRev > 0 ? String(currentRev) : nil
                if let retry = frame.retryMs, retry > 0 {
                    serverRetryMs = retry
                }
                return
            }
            if eventType == "hello" {
                let catchUp = (obj["catch_up_count"] as? NSNumber)?.int64Value ?? 0
                if lastSeq == nil, catchUp == 0, let currentRev = (obj["current_rev"] as? NSNumber)?.int64Value {
                    lastSeq = currentRev
                    lastEventID = currentRev > 0 ? String(currentRev) : nil
                }
                if let retry = frame.retryMs, retry > 0 {
                    serverRetryMs = retry
                }
                return
            }
        }

        var didExplicitlyResetID = false
        if let id = frame.id {
            if id.isEmpty {
                // WHATWG empty `id:` line clears Last-Event-ID
                lastEventID = nil
                didExplicitlyResetID = true
            } else {
                lastEventID = id
            }
        }
        let nonEmptyIDSeq = (frame.id?.isEmpty == false) ? frame.id.flatMap(Int64.init) : nil
        if let seq = frame.seq ?? nonEmptyIDSeq ?? SSELineParser.extractSeqFromJSON(frame.data) {
            lastSeq = seq
            if frame.id == nil && !didExplicitlyResetID {
                if lastEventID == nil || (lastEventID.flatMap(Int64.init).map { $0 < seq } ?? false) {
                    lastEventID = String(seq)
                }
            }
        }
        if let retry = frame.retryMs, retry > 0 {
            serverRetryMs = retry
        }
    }

    private func buildSSERequest(
        endpoint: ServerEndpoint,
        pathSegments: [String],
        extraQueryItems: [URLQueryItem],
        lastEventID: String?,
        lastSeq: Int64?,
        lastBootID: String?,
        httpMethod: String,
        bodyData: Data?,
        cursorQueryParam: String?
    ) async -> URLRequest? {
        let trimmed = endpoint.baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, var components = URLComponents(string: trimmed) else {
            return nil
        }
        var basePath = components.path
        while basePath.hasSuffix("/") {
            basePath.removeLast()
        }
        let encoded = pathSegments.map {
            $0.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? $0
        }
        components.percentEncodedPath = basePath + "/" + encoded.joined(separator: "/")

        var query = extraQueryItems
        if let lastSeq, let cursorQueryParam, !cursorQueryParam.isEmpty {
            query.append(URLQueryItem(name: cursorQueryParam, value: String(lastSeq)))
        }
        if cursorQueryParam == "since", let lastBootID, !lastBootID.isEmpty {
            query.append(URLQueryItem(name: "boot_id", value: lastBootID))
        }
        if !query.isEmpty {
            components.queryItems = query
        }

        guard let url = components.url else { return nil }
        var request = URLRequest(url: url)
        request.httpMethod = httpMethod
        request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")

        if let bodyData {
            request.httpBody = bodyData
            request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        }

        if let lastEventID, !lastEventID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            request.setValue(lastEventID, forHTTPHeaderField: "Last-Event-ID")
        }

        if let creds = try? await credentialVault.readCredentials(for: endpoint.serverID) {
            let bearerRaw = creds.bearerToken?.trimmingCharacters(in: .whitespacesAndNewlines)
            let bearer = (bearerRaw?.isEmpty == false) ? bearerRaw : nil
            let cookieRaw = creds.sessionCookie?.trimmingCharacters(in: .whitespacesAndNewlines)
            let cookie = (cookieRaw?.isEmpty == false) ? cookieRaw : nil
            if let bearer {
                request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
            } else if let cookie {
                let formatted = cookie.contains("=") ? cookie : "\(URLSessionFDBAPIClient.sessionCookieName)=\(cookie)"
                request.setValue(formatted, forHTTPHeaderField: "Cookie")
            }
        }

        return request
    }
}
