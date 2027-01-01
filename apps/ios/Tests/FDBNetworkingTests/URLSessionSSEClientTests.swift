import FDBCore
import FDBNetworking
import FDBSecurity
import Foundation
import os
import Testing

@Suite("URLSessionSSEClient & SSELineParser")
struct URLSessionSSEClientTests {
    @Test("SSELineParser parses multi-line data, event, id, retry, ignores pings, and extracts seq")
    func lineParserMultiLineAndComments() {
        var parser = SSELineParser()
        #expect(parser.feedLine(": ping heartbeat") == nil)
        #expect(parser.feedLine("id: 42") == nil)
        #expect(parser.feedLine("event: text_delta") == nil)
        #expect(parser.feedLine("retry: 2500") == nil)
        #expect(parser.feedLine("data: line one") == nil)
        #expect(parser.feedLine("data: line two") == nil)

        let frame = parser.feedLine("")
        #expect(
            frame == SSEFrame(
                id: "42",
                event: "text_delta",
                data: "line one\nline two",
                retryMs: 2500,
                seq: 42
            )
        )

        // JSON payload seq extraction when id header is absent
        #expect(parser.feedLine("event: message.created") == nil)
        #expect(parser.feedLine(#"data: {"seq": 99, "text": "hello"}"#) == nil)
        let jsonFrame = parser.feedLine("")
        #expect(jsonFrame?.seq == 99)
        #expect(jsonFrame?.event == "message.created")
    }

    @Test("FullJitterExponentialBackoff scales 1s -> 2s -> 4s -> 8s -> max 30s")
    func exponentialBackoffBounds() {
        let backoff = FullJitterExponentialBackoff(
            initialDelayMs: 1_000,
            maxDelayMs: 30_000,
            jitterProvider: { 1.0 }
        )
        #expect(backoff.nextDelayNanoseconds(attempt: 0) == 1_000_000_000)
        #expect(backoff.nextDelayNanoseconds(attempt: 1) == 2_000_000_000)
        #expect(backoff.nextDelayNanoseconds(attempt: 2) == 4_000_000_000)
        #expect(backoff.nextDelayNanoseconds(attempt: 3) == 8_000_000_000)
        #expect(backoff.nextDelayNanoseconds(attempt: 4) == 16_000_000_000)
        #expect(backoff.nextDelayNanoseconds(attempt: 5) == 30_000_000_000)
        #expect(backoff.nextDelayNanoseconds(attempt: 9) == 30_000_000_000)
    }

    @Test("SSE streams multi-line frames and reconnects with Last-Event-ID + after_seq")
    func sseReconnectCarriesLastEventIDAndAfterSeq() async throws {
        let host = "sse-\(UUID().uuidString.lowercased()).fdbase.test"
        let endpoint = ServerEndpoint(serverID: "srv-\(host)", baseURL: "https://\(host)")
        let requests = OSAllocatedUnfairLock<[CapturedHTTPRequest]>(initialState: [])

        StubURLProtocol.register(host: host) { req in
            let attempt = requests.withLock { list -> Int in
                list.append(req)
                return list.count
            }
            if attempt == 1 {
                return StubHTTPResponse(
                    statusCode: 200,
                    headers: ["Content-Type": "text/event-stream"],
                    chunks: [
                        ": ping\n\n",
                        "id: 10\nevent: text_delta\ndata: Hello\ndata: World\n\n",
                    ]
                )
            }
            return StubHTTPResponse(
                statusCode: 200,
                headers: ["Content-Type": "text/event-stream"],
                chunks: [
                    "id: 11\nevent: text_delta\ndata: Resumed\n\n",
                    "id: 12\nevent: shutdown\ndata: {}\n\n",
                ]
            )
        }
        defer { StubURLProtocol.unregister(host: host) }

        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        try await vault.saveBearerToken("fdb_sse_tok", for: endpoint.serverID)

        let sseClient = URLSessionSSEClient(
            session: StubURLProtocol.makeSession(),
            credentialVault: vault,
            backoff: FullJitterExponentialBackoff(initialDelayMs: 1, maxDelayMs: 5, jitterProvider: { 1.0 }),
            sleep: { _ in }
        )

        var frames: [SSEFrame] = []
        for try await frame in sseClient.streamConversationEvents(
            endpoint: endpoint,
            conversationID: "conv_1",
            afterSeq: 5,
            runID: "run_9"
        ) {
            frames.append(frame)
        }

        #expect(frames.count == 3)
        #expect(frames[0].data == "Hello\nWorld")
        #expect(frames[0].id == "10")
        #expect(frames[1].data == "Resumed")
        #expect(frames[2].event == "shutdown")

        let captured = requests.withLock { $0 }
        #expect(captured.count == 2)
        #expect(captured[0].url.path == "/api/v1/ext/routes/workspace-hub-chat/conversations/conv_1/events")
        #expect(captured[0].header("Authorization") == "Bearer fdb_sse_tok")
        #expect(captured[0].header("Last-Event-ID") == "5")
        #expect(captured[0].url.query?.contains("after_seq=5") == true)
        #expect(captured[0].url.query?.contains("run_id=run_9") == true)

        // Second attempt must resume from id=10 / after_seq=10 on the plugin proxy path
        #expect(captured[1].url.path == "/api/v1/ext/routes/workspace-hub-chat/conversations/conv_1/events")
        #expect(captured[1].header("Last-Event-ID") == "10")
        #expect(captured[1].url.query?.contains("after_seq=10") == true)
    }

    @Test("SSE immediately terminates without retrying on HTTP 401 and event: auth_revoked")
    func sseImmediateStopOn401AndAuthRevoked() async throws {
        // 1. HTTP 401 terminates immediately without retry
        let host401 = "sse401-\(UUID().uuidString.lowercased()).fdbase.test"
        let endpoint401 = ServerEndpoint(serverID: "srv-\(host401)", baseURL: "https://\(host401)")
        let attempts401 = OSAllocatedUnfairLock<Int>(initialState: 0)

        StubURLProtocol.register(host: host401) { _ in
            attempts401.withLock { $0 += 1 }
            return StubHTTPResponse(statusCode: 401, json: #"{"status":401}"#)
        }
        defer { StubURLProtocol.unregister(host: host401) }

        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let sseClient = URLSessionSSEClient(
            session: StubURLProtocol.makeSession(),
            credentialVault: vault,
            sleep: { _ in }
        )

        var frames401: [SSEFrame] = []
        for try await frame in sseClient.streamAuthEvents(endpoint: endpoint401, lastEventID: nil) {
            frames401.append(frame)
        }
        #expect(attempts401.withLock { $0 } == 1)
        #expect(frames401.count == 1)
        #expect(frames401[0].event == URLSessionSSEClient.eventAuthRevoked)
        #expect(frames401[0].data.contains("401"))

        // 2. event: auth_revoked terminates immediately without retry
        let hostRevoked = "sserev-\(UUID().uuidString.lowercased()).fdbase.test"
        let endpointRevoked = ServerEndpoint(serverID: "srv-\(hostRevoked)", baseURL: "https://\(hostRevoked)")
        let attemptsRevoked = OSAllocatedUnfairLock<Int>(initialState: 0)

        StubURLProtocol.register(host: hostRevoked) { _ in
            attemptsRevoked.withLock { $0 += 1 }
            return StubHTTPResponse(
                statusCode: 200,
                headers: ["Content-Type": "text/event-stream"],
                chunks: ["id: 1\nevent: auth_revoked\ndata: {\"reason\":\"kicked\"}\n\n"]
            )
        }
        defer { StubURLProtocol.unregister(host: hostRevoked) }

        var framesRevoked: [SSEFrame] = []
        for try await frame in sseClient.streamAuthEvents(endpoint: endpointRevoked, lastEventID: nil) {
            framesRevoked.append(frame)
        }
        #expect(attemptsRevoked.withLock { $0 } == 1)
        #expect(framesRevoked.count == 1)
        #expect(framesRevoked[0].event == "auth_revoked")
    }

    @Test("SSELifecycleController pauses stream in background and resumes when foreground returns")
    func sseLifecyclePauseAndResume() async throws {
        let host = "sselifecycle-\(UUID().uuidString.lowercased()).fdbase.test"
        let endpoint = ServerEndpoint(serverID: "srv-\(host)", baseURL: "https://\(host)")
        let attempts = OSAllocatedUnfairLock<Int>(initialState: 0)

        StubURLProtocol.register(host: host) { _ in
            attempts.withLock { $0 += 1 }
            return StubHTTPResponse(
                statusCode: 200,
                headers: ["Content-Type": "text/event-stream"],
                chunks: ["id: 1\nevent: kill_switch\ndata: {}\n\n"]
            )
        }
        defer { StubURLProtocol.unregister(host: host) }

        let lifecycle = SSELifecycleController(isForeground: false)
        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let sseClient = URLSessionSSEClient(
            session: StubURLProtocol.makeSession(),
            credentialVault: vault,
            lifecycleController: lifecycle,
            sleep: { _ in }
        )

        let consumer = Task<[SSEFrame], any Error> {
            var collected: [SSEFrame] = []
            for try await frame in sseClient.streamAuthEvents(endpoint: endpoint, lastEventID: nil) {
                collected.append(frame)
            }
            return collected
        }

        // While backgrounded, zero network calls should fire
        try await Task.sleep(nanoseconds: 25_000_000)
        #expect(attempts.withLock { $0 } == 0)

        // Return to foreground -> stream immediately connects and delivers frame
        await lifecycle.setForeground(true)
        let received = try await consumer.value
        #expect(attempts.withLock { $0 } == 1)
        #expect(received.first?.event == "kill_switch")
    }

    @Test("SSE fails closed immediately with 0 retries on SPKI pin mismatch and untrusted certificate")
    func sseFailsClosedOnSPKIPinMismatchAndUntrustedCertificate() async throws {
        // 1. SPKI pin mismatch throws FDBAppError.spkiPinMismatch with 0 retries
        let hostPin = "ssepin-\(UUID().uuidString.lowercased()).fdbase.test"
        let endpointPin = ServerEndpoint(serverID: "srv-\(hostPin)", baseURL: "https://\(hostPin)")
        let attemptsPin = OSAllocatedUnfairLock<Int>(initialState: 0)

        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let pinningDelegate = SPKIPinningDelegate(credentialVault: vault)
        let expectedPin = "sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
        let actualPin = "sha256/BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB="

        StubURLProtocol.register(host: hostPin) { _ in
            attemptsPin.withLock { $0 += 1 }
            pinningDelegate.recordTLSError(
                .pinMismatch(
                    SPKIPinMismatchInfo(
                        host: hostPin,
                        subject: "CN=mitm",
                        expectedPins: [expectedPin],
                        actualSPKISHA256: actualPin
                    )
                ),
                forHost: hostPin
            )
            return StubHTTPResponse.failure(URLError(.cancelled))
        }
        defer { StubURLProtocol.unregister(host: hostPin) }

        let sseClient = URLSessionSSEClient(
            session: StubURLProtocol.makeSession(delegate: pinningDelegate),
            credentialVault: vault,
            pinningDelegate: pinningDelegate,
            sleep: { _ in }
        )

        do {
            for try await _ in sseClient.streamAuthEvents(endpoint: endpointPin, lastEventID: nil) {}
            Issue.record("Expected SSE stream to throw spkiPinMismatch")
        } catch let error as FDBAppError {
            #expect(error == .spkiPinMismatch(expected: expectedPin, actual: actualPin))
        }
        #expect(attemptsPin.withLock { $0 } == 1)

        // 2. Untrusted certificate (TOFU) throws FDBAppError.tlsError with 0 retries
        let hostTOFU = "ssetofu-\(UUID().uuidString.lowercased()).fdbase.test"
        let endpointTOFU = ServerEndpoint(serverID: "srv-\(hostTOFU)", baseURL: "https://\(hostTOFU)")
        let attemptsTOFU = OSAllocatedUnfairLock<Int>(initialState: 0)

        StubURLProtocol.register(host: hostTOFU) { _ in
            attemptsTOFU.withLock { $0 += 1 }
            pinningDelegate.recordTLSError(
                .untrustedCertificate(
                    UntrustedCertificateInfo(host: hostTOFU, subject: "CN=selfsigned", spkiSHA256: actualPin)
                ),
                forHost: hostTOFU
            )
            return StubHTTPResponse.failure(URLError(.serverCertificateUntrusted))
        }
        defer { StubURLProtocol.unregister(host: hostTOFU) }

        do {
            for try await _ in sseClient.streamAuthEvents(endpoint: endpointTOFU, lastEventID: nil) {}
            Issue.record("Expected SSE stream to throw tlsError")
        } catch let error as FDBAppError {
            if case let .tlsError(detail) = error {
                #expect(detail?.contains("untrusted_certificate") == true)
            } else {
                Issue.record("Expected FDBAppError.tlsError, got \(error)")
            }
        }
        #expect(attemptsTOFU.withLock { $0 } == 1)
    }

    @Test("Conversation SSE rejects path traversal with 0 network hits and fails immediately with pluginUnavailable on HTTP 404/501")
    func sseRejectsTraversalAndFailsClosedWhenHubChatAbsent() async throws {
        let host = "sse404-\(UUID().uuidString.lowercased()).fdbase.test"
        let endpoint = ServerEndpoint(serverID: "srv-\(host)", baseURL: "https://\(host)")
        let attempts = OSAllocatedUnfairLock<Int>(initialState: 0)

        StubURLProtocol.register(host: host) { _ in
            attempts.withLock { $0 += 1 }
            return StubHTTPResponse(statusCode: 404, body: Data("404 page not found\n".utf8))
        }
        defer { StubURLProtocol.unregister(host: host) }

        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let sseClient = URLSessionSSEClient(
            session: StubURLProtocol.makeSession(),
            credentialVault: vault,
            sleep: { _ in }
        )

        // 1. Path traversal / injection conversationID MUST fail closed with 0 network calls
        for badID in ["../admin", "%2e%2e", "c1/events", "c1?x=1", ""] {
            do {
                for try await _ in sseClient.streamConversationEvents(
                    endpoint: endpoint,
                    conversationID: badID,
                    afterSeq: nil,
                    runID: nil
                ) {}
                Issue.record("Expected validation error for conversationID=\(badID)")
            } catch let error as FDBAppError {
                if case let .problem(problem) = error {
                    #expect(problem.status == 422)
                } else {
                    Issue.record("Expected 422 validation problem, got \(error)")
                }
            }
        }
        #expect(attempts.withLock { $0 } == 0)

        // 2. HTTP 404 on /api/v1/ext/routes/workspace-hub-chat/... MUST terminate immediately with 0 retries
        do {
            for try await _ in sseClient.streamConversationEvents(
                endpoint: endpoint,
                conversationID: "conv_missing",
                afterSeq: nil,
                runID: nil
            ) {}
            Issue.record("Expected pluginUnavailable error on 404")
        } catch let error as FDBAppError {
            if case let .pluginUnavailable(slug, _) = error {
                #expect(slug == FDBExtensionSlugs.workspaceHubChat)
            } else {
                Issue.record("Expected pluginUnavailable, got \(error)")
            }
        }
        #expect(attempts.withLock { $0 } == 1)
    }

    @Test("WHATWG §9.2.6: mid-frame TCP drop discards incomplete frame without advancing Last-Event-ID or after_seq")
    func sseMidFrameDisconnectDiscardsTruncatedFrameAndPreservesCursor() async throws {
        let host = "sse-eof-\(UUID().uuidString.lowercased()).fdbase.test"
        let endpoint = ServerEndpoint(serverID: "srv-\(host)", baseURL: "https://\(host)")
        let requests = OSAllocatedUnfairLock<[CapturedHTTPRequest]>(initialState: [])
        let dropTrigger = OSAllocatedUnfairLock<(@Sendable () -> Void)?>(initialState: nil)

        SynchronizedMidFrameDropURLProtocol.register(host: host) { req, protocolInstance in
            let attempt = requests.withLock { list -> Int in
                list.append(req)
                return list.count
            }
            guard let response = HTTPURLResponse(
                url: req.url,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/event-stream"]
            ) else {
                protocolInstance.emitFailure(URLError(.badServerResponse))
                return
            }

            protocolInstance.emitResponse(response)
            if attempt == 1 {
                // Deliver complete frame 7 + truncated mid-frame 8 in one TCP chunk so observing
                // frame 7 guarantees partial frame 8 is buffered in the parser before TCP RST fires
                // (zero wall-clock sleep / CFNetwork handshake race under loaded CI).
                let combinedChunk = Data(
                    (
                        "id: 7\nevent: text_delta\ndata: complete_seven\n\n" +
                        "id: 8\nevent: text_delta\ndata: truncated_half_json_{\"x\":"
                    ).utf8
                )
                protocolInstance.emitChunk(combinedChunk)
                dropTrigger.withLock { trigger in
                    trigger = { [weak protocolInstance] in
                        protocolInstance?.emitFailure(URLError(.networkConnectionLost))
                    }
                }
                return
            }

            protocolInstance.emitChunk(Data("id: 8\nevent: text_delta\ndata: replayed_full_eight\n\n".utf8))
            protocolInstance.emitChunk(Data("id: 9\nevent: shutdown\ndata: {}\n\n".utf8))
            protocolInstance.emitFinish()
        }
        defer { SynchronizedMidFrameDropURLProtocol.unregister(host: host) }

        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let sseClient = URLSessionSSEClient(
            session: SynchronizedMidFrameDropURLProtocol.makeSession(),
            credentialVault: vault,
            sleep: { _ in }
        )

        var frames: [SSEFrame] = []
        for try await frame in sseClient.streamConversationEvents(
            endpoint: endpoint,
            conversationID: "conv_eof",
            afterSeq: 6,
            runID: nil
        ) {
            frames.append(frame)
            if frame.data == "complete_seven" {
                let fireDrop = dropTrigger.withLock { trigger -> (@Sendable () -> Void)? in
                    let pending = trigger
                    trigger = nil
                    return pending
                }
                fireDrop?()
            }
        }

        #expect(frames.map(\.data) == ["complete_seven", "replayed_full_eight", "{}"])
        let captured = requests.withLock { $0 }
        #expect(captured.count == 2)
        #expect(captured[1].header("Last-Event-ID") == "7")
        #expect(captured[1].url.query?.contains("after_seq=7") == true)
    }

    @Test("SSEChunkScanner handles split multi-byte UTF-8 CJK/Emoji, BOM, CRLF/CR, empty id/event reset, and line byte cap")
    func sseChunkScannerSplitUTF8AndFramingEdgeCases() throws {
        let rawWire = "\u{FEFF}id: 21\r\nevent: custom\r\nevent:\rdata: 你好🚀世界\r\n\r\nid:\nevent: delta\ndata: {\"nested\":{\"seq\":999},\"seq\":22}\n\n"
        let bytes = Array(rawWire.utf8)

        // Slice arbitrarily across the 3-byte BOM, 3-byte CJK, 4-byte Emoji, and CRLF boundary
        var chunks: [Data] = []
        let cutPoints = [2, 11, 29, 36, 40, 42, 45, 49, bytes.count]
        var prev = 0
        for cut in cutPoints where cut <= bytes.count && cut > prev {
            chunks.append(Data(bytes[prev..<cut]))
            prev = cut
        }
        if prev < bytes.count {
            chunks.append(Data(bytes[prev..<bytes.count]))
        }

        var scanner = SSEChunkScanner(maxLineBytes: 4096)
        var parser = SSELineParser()
        var decodedFrames: [SSEFrame] = []
        for chunk in chunks {
            let lines = try scanner.feedChunk(chunk)
            for line in lines {
                if let frame = parser.feedLine(line) {
                    decodedFrames.append(frame)
                }
            }
        }

        #expect(decodedFrames.count == 2)
        #expect(decodedFrames[0].id == "21")
        // Empty `event:` resets back to default "message"
        #expect(decodedFrames[0].event == "message")
        #expect(decodedFrames[0].data == "你好🚀世界")
        #expect(decodedFrames[0].seq == 21)

        // Empty `id:` emits "" to clear Last-Event-ID, and fast top-level seq ignores nested.seq=999
        #expect(decodedFrames[1].id == "")
        #expect(decodedFrames[1].event == "delta")
        #expect(decodedFrames[1].seq == 22)

        // Oversized single line without newline fails closed with 413
        var cappedScanner = SSEChunkScanner(maxLineBytes: 128)
        let oversized = Data(repeating: 0x61, count: 200)
        #expect(throws: FDBAppError.httpStatus(413, rawBody: "sse_line_exceeds_max_bytes")) {
            _ = try cappedScanner.feedChunk(oversized)
        }
    }

    @Test("Conversation SSE maps JSON ProblemDetail 404 to FDBAppError.problem and terminates non-extension 4xx immediately")
    func sseJSON404ProblemVsPlain404AndDeterministic4xxStop() async throws {
        let hostJSON404 = "sse-json404-\(UUID().uuidString.lowercased()).fdbase.test"
        let endpointJSON404 = ServerEndpoint(serverID: "srv-\(hostJSON404)", baseURL: "https://\(hostJSON404)")
        let attemptsJSON404 = OSAllocatedUnfairLock<Int>(initialState: 0)

        StubURLProtocol.register(host: hostJSON404) { _ in
            attemptsJSON404.withLock { $0 += 1 }
            return StubHTTPResponse(
                statusCode: 404,
                headers: ["Content-Type": "application/problem+json"],
                json: #"{"status":404,"code":"conversation_not_found","title":"Not Found","detail":"Conversation was deleted"}"#
            )
        }
        defer { StubURLProtocol.unregister(host: hostJSON404) }

        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let sseClient = URLSessionSSEClient(
            session: StubURLProtocol.makeSession(),
            credentialVault: vault,
            sleep: { _ in }
        )

        do {
            for try await _ in sseClient.streamConversationEvents(
                endpoint: endpointJSON404,
                conversationID: "conv_deleted",
                afterSeq: nil,
                runID: nil
            ) {}
            Issue.record("Expected JSON 404 to throw FDBAppError.problem")
        } catch let error as FDBAppError {
            if case let .problem(problem) = error {
                #expect(problem.status == 404)
                #expect(problem.code == "conversation_not_found")
            } else {
                Issue.record("Expected .problem, got \(error)")
            }
        }
        #expect(attemptsJSON404.withLock { $0 } == 1)

        // Non-extension stream receiving HTTP 400 terminates immediately without infinite retry loop
        let host400 = "sse-400-\(UUID().uuidString.lowercased()).fdbase.test"
        let endpoint400 = ServerEndpoint(serverID: "srv-\(host400)", baseURL: "https://\(host400)")
        let attempts400 = OSAllocatedUnfairLock<Int>(initialState: 0)
        StubURLProtocol.register(host: host400) { _ in
            attempts400.withLock { $0 += 1 }
            return StubHTTPResponse(statusCode: 400, json: #"{"status":400,"code":"bad_cursor","title":"Bad Request"}"#)
        }
        defer { StubURLProtocol.unregister(host: host400) }

        do {
            for try await _ in sseClient.streamAuthEvents(endpoint: endpoint400, lastEventID: "bad") {}
            Issue.record("Expected 400 error")
        } catch let error as FDBAppError {
            if case let .problem(problem) = error {
                #expect(problem.status == 400)
            } else {
                Issue.record("Expected .problem(400), got \(error)")
            }
        }
        #expect(attempts400.withLock { $0 } == 1)
    }

    @Test("SSE 401 triggers single-flight UnauthorizedCoordinator refresh and reconnects without emitting auth_revoked")
    func sse401SingleFlightRefreshAndSeamlessResume() async throws {
        let host = "sse-refresh-\(UUID().uuidString.lowercased()).fdbase.test"
        let endpoint = ServerEndpoint(serverID: "srv-\(host)", baseURL: "https://\(host)")
        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        try await vault.saveBearerToken("fdb_old_expired_tok", for: endpoint.serverID)

        let refreshCount = OSAllocatedUnfairLock<Int>(initialState: 0)
        let coordinator = UnauthorizedCoordinator { serverID in
            refreshCount.withLock { $0 += 1 }
            try? await vault.saveBearerToken("fdb_fresh_rotated_tok", for: serverID)
            return true
        }

        StubURLProtocol.register(host: host) { req in
            if req.header("Authorization") == "Bearer fdb_fresh_rotated_tok" {
                return StubHTTPResponse(
                    statusCode: 200,
                    headers: ["Content-Type": "text/event-stream"],
                    chunks: [
                        "id: 1\nevent: text_delta\ndata: recovered_after_401\n\n",
                        "id: 2\nevent: shutdown\ndata: {}\n\n",
                    ]
                )
            }
            return StubHTTPResponse(statusCode: 401, json: #"{"status":401}"#)
        }
        defer { StubURLProtocol.unregister(host: host) }

        let sseClient = URLSessionSSEClient(
            session: StubURLProtocol.makeSession(),
            credentialVault: vault,
            unauthorizedCoordinator: coordinator,
            sleep: { _ in }
        )

        var frames: [SSEFrame] = []
        for try await frame in sseClient.streamConversationEvents(
            endpoint: endpoint,
            conversationID: "conv_401",
            afterSeq: nil,
            runID: nil
        ) {
            frames.append(frame)
        }

        #expect(refreshCount.withLock { $0 } == 1)
        #expect(frames.map(\.event) == ["text_delta", "shutdown"])
        #expect(frames[0].data == "recovered_after_401")
    }

    @Test("SSE heartbeat watchdog cancels half-open hung stream and ManualNetworkPathObserver wakes backoff immediately")
    func sseHeartbeatWatchdogAndPathHandoverWakeup() async throws {
        let host = "sse-watchdog-\(UUID().uuidString.lowercased()).fdbase.test"
        let endpoint = ServerEndpoint(serverID: "srv-\(host)", baseURL: "https://\(host)")
        let attempts = OSAllocatedUnfairLock<Int>(initialState: 0)
        let backoffEntries = OSAllocatedUnfairLock<Int>(initialState: 0)

        StubURLProtocol.register(host: host) { _ in
            let n = attempts.withLock { count -> Int in
                count += 1
                return count
            }
            if n == 1 {
                // Simulate half-open hung socket that sends headers + comment then goes silent forever
                return StubHTTPResponse(
                    statusCode: 200,
                    headers: ["Content-Type": "text/event-stream"],
                    dataChunks: [Data(": connected\n\n".utf8)],
                    hangAfterChunks: true
                )
            }
            return StubHTTPResponse(
                statusCode: 200,
                headers: ["Content-Type": "text/event-stream"],
                chunks: [
                    "id: 50\nevent: text_delta\ndata: switched_to_5g\n\n",
                    "id: 51\nevent: shutdown\ndata: {}\n\n",
                ]
            )
        }
        defer { StubURLProtocol.unregister(host: host) }

        let pathObserver = ManualNetworkPathObserver(isOnline: true)
        let vault = KeychainStore(backend: InMemoryKeychainBackend())

        // Use 250ms idle watchdog so loaded CI VMs never suffer false-positive CFNetwork scheduling timeouts
        // on Attempt 2, while triggering interface handover deterministically on Attempt 1's 30s backoff entry.
        let sseClient = URLSessionSSEClient(
            session: StubURLProtocol.makeSession(),
            credentialVault: vault,
            pathObserver: pathObserver,
            backoff: FullJitterExponentialBackoff(initialDelayMs: 30_000, maxDelayMs: 30_000, jitterProvider: { 1.0 }),
            sleep: { ns in
                let entryNumber = backoffEntries.withLock { count -> Int in
                    count += 1
                    return count
                }
                if entryNumber == 1 {
                    // Simulate Wi-Fi -> 5G handover cancelling the 30s backoff immediately (race-free via pathGeneration)
                    Task {
                        pathObserver.simulateInterfaceSwitch()
                    }
                }
                try await Task.sleep(nanoseconds: ns)
            },
            heartbeatTimeoutNanoseconds: 400_000_000,
            dropGraceNanoseconds: 0,
            initialGraceNanoseconds: 0
        )

        let startedAt = ContinuousClock.now
        var frames: [SSEFrame] = []
        for try await frame in sseClient.streamConversationEvents(
            endpoint: endpoint,
            conversationID: "conv_5g",
            afterSeq: nil,
            runID: nil
        ) {
            frames.append(frame)
        }
        let elapsed = ContinuousClock.now - startedAt

        #expect(attempts.withLock { $0 } == 2)
        #expect(backoffEntries.withLock { $0 } == 1)
        #expect(elapsed < .seconds(5))
        #expect(frames.first?.data == "switched_to_5g")
    }

    @Test("POST /api/v1/conversations/{id}/messages/stream sends JSON body, streams event: chat frames, and stops cleanly on EOF without re-POSTing")
    func ssePostConversationMessageStreamSingleTurn() async throws {
        let host = "ssepost-\(UUID().uuidString.lowercased()).fdbase.test"
        let endpoint = ServerEndpoint(serverID: "srv-\(host)", baseURL: "https://\(host)")
        let captured = OSAllocatedUnfairLock<[CapturedHTTPRequest]>(initialState: [])

        StubURLProtocol.register(host: host) { req in
            captured.withLock { $0.append(req) }
            return StubHTTPResponse(
                statusCode: 200,
                headers: ["Content-Type": "text/event-stream"],
                chunks: [
                    "event: chat\ndata: {\"type\":\"message_started\",\"conversation_id\":\"conv_9\",\"message_id\":\"m_1\"}\n\n",
                    "event: chat\ndata: {\"type\":\"delta\",\"text\":\"Hello \"}\n\n",
                    "event: chat\ndata: {\"type\":\"delta\",\"text\":\"Rust\"}\n\n",
                    "event: chat\ndata: {\"type\":\"message_completed\",\"message_id\":\"m_1\"}\n\n",
                ]
            )
        }
        defer { StubURLProtocol.unregister(host: host) }

        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        try await vault.saveBearerToken("fdb_post_sse", for: endpoint.serverID)

        let sseClient = URLSessionSSEClient(
            session: StubURLProtocol.makeSession(),
            credentialVault: vault,
            sleep: { _ in }
        )

        var frames: [SSEFrame] = []
        for try await frame in sseClient.streamConversationMessage(
            endpoint: endpoint,
            conversationID: "conv_9",
            request: StreamMessageRequest(
                content: "总结架构",
                modelOverride: "deepseek-chat",
                referencedDocIDs: ["doc_1"]
            )
        ) {
            frames.append(frame)
        }

        #expect(frames.count == 4)
        #expect(frames.allSatisfy { $0.event == "chat" })
        #expect(frames[1].data.contains("Hello "))
        #expect(frames[3].data.contains("message_completed"))

        let reqs = captured.withLock { $0 }
        #expect(reqs.count == 1)
        #expect(reqs[0].method == "POST")
        #expect(reqs[0].url.path == "/api/v1/conversations/conv_9/messages/stream")
        #expect(reqs[0].header("Authorization") == "Bearer fdb_post_sse")
        #expect(reqs[0].header("Accept") == "text/event-stream")
        #expect(reqs[0].header("Content-Type")?.contains("application/json") == true)
        #expect(reqs[0].bodyString.contains("\"content\":\"总结架构\""))
        #expect(reqs[0].bodyString.contains("\"referenced_doc_ids\":[\"doc_1\"]"))
    }

    @Test("GET /api/v1/events/stream?since=<rev> replays and advances since=<rev> + Last-Event-ID on reconnect")
    func sseSystemEventsStreamAdvancesSinceRev() async throws {
        let host = "sseevents-\(UUID().uuidString.lowercased()).fdbase.test"
        let endpoint = ServerEndpoint(serverID: "srv-\(host)", baseURL: "https://\(host)")
        let captured = OSAllocatedUnfairLock<[CapturedHTTPRequest]>(initialState: [])

        StubURLProtocol.register(host: host) { req in
            let attempt = captured.withLock { list -> Int in
                list.append(req)
                return list.count
            }
            if attempt == 1 {
                return StubHTTPResponse(
                    statusCode: 200,
                    headers: ["Content-Type": "text/event-stream"],
                    chunks: [
                        "event: system\ndata: {\"rev\":14,\"type\":\"approval_created\"}\n\n",
                    ]
                )
            }
            return StubHTTPResponse(
                statusCode: 200,
                headers: ["Content-Type": "text/event-stream"],
                chunks: [
                    "id: 15\nevent: system\ndata: {\"rev\":15,\"type\":\"conversation_updated\"}\n\n",
                    "id: 16\nevent: shutdown\ndata: {}\n\n",
                ]
            )
        }
        defer { StubURLProtocol.unregister(host: host) }

        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        try await vault.saveBearerToken("fdb_ev_tok", for: endpoint.serverID)

        let sseClient = URLSessionSSEClient(
            session: StubURLProtocol.makeSession(),
            credentialVault: vault,
            backoff: FullJitterExponentialBackoff(initialDelayMs: 1, maxDelayMs: 5, jitterProvider: { 1.0 }),
            sleep: { _ in }
        )

        var frames: [SSEFrame] = []
        for try await frame in sseClient.streamSystemEvents(
            endpoint: endpoint,
            sinceRev: 10,
            spaceID: "sp_42"
        ) {
            frames.append(frame)
        }

        #expect(frames.count == 3)
        #expect(frames[0].seq == 14)
        #expect(frames[1].seq == 15)
        #expect(frames[2].event == "shutdown")

        let reqs = captured.withLock { $0 }
        #expect(reqs.count == 2)
        #expect(reqs[0].method == "GET")
        #expect(reqs[0].url.path == "/api/v1/events/stream")
        #expect(reqs[0].url.query?.contains("since=10") == true)
        #expect(reqs[0].url.query?.contains("space_id=sp_42") == true)
        #expect(reqs[0].header("Last-Event-ID") == "10")

        // Second attempt must advance both ?since=14 and Last-Event-ID: 14 (extracted from JSON rev)
        #expect(reqs[1].url.path == "/api/v1/events/stream")
        #expect(reqs[1].url.query?.contains("since=14") == true)
        #expect(reqs[1].url.query?.contains("after_seq=") != true)
        #expect(reqs[1].header("Last-Event-ID") == "14")
    }
}

/// Deterministic `URLProtocol` for mid-frame TCP drop tests: emits chunks synchronously and lets
/// the test trigger `didFailWithError` only after the consumer observes the preceding complete frame.
// safety-audit: URLProtocol subclass synchronized via OSAllocatedUnfairLock for isolated per-host test runs.
private final class SynchronizedMidFrameDropURLProtocol: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (CapturedHTTPRequest, SynchronizedMidFrameDropURLProtocol) -> Void

    private static let handlers = OSAllocatedUnfairLock<[String: Handler]>(initialState: [:])
    private let stopped = OSAllocatedUnfairLock<Bool>(initialState: false)

    static func register(host: String, handler: @escaping Handler) {
        handlers.withLock { $0[host.lowercased()] = handler }
    }

    static func unregister(host: String) {
        _ = handlers.withLock { $0.removeValue(forKey: host.lowercased()) }
    }

    static func makeSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SynchronizedMidFrameDropURLProtocol.self]
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        return URLSession(configuration: config, delegate: nil, delegateQueue: nil)
    }

    override class func canInit(with request: URLRequest) -> Bool {
        true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        guard let url = request.url, let host = url.host?.lowercased() else {
            emitFailure(URLError(.badURL))
            return
        }
        guard let handler = Self.handlers.withLock({ $0[host] }) else {
            emitFailure(URLError(.cannotFindHost))
            return
        }
        let captured = CapturedHTTPRequest(
            method: request.httpMethod ?? "GET",
            url: url,
            headers: request.allHTTPHeaderFields ?? [:],
            body: request.httpBody ?? Data()
        )
        handler(captured, self)
    }

    override func stopLoading() {
        stopped.withLock { $0 = true }
    }

    func emitResponse(_ response: HTTPURLResponse) {
        guard !stopped.withLock({ $0 }) else { return }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    }

    func emitChunk(_ data: Data) {
        guard !stopped.withLock({ $0 }) else { return }
        client?.urlProtocol(self, didLoad: data)
    }

    func emitFinish() {
        guard !stopped.withLock({ $0 }) else { return }
        client?.urlProtocolDidFinishLoading(self)
    }

    func emitFailure(_ error: any Error) {
        guard !stopped.withLock({ $0 }) else { return }
        client?.urlProtocol(self, didFailWithError: error)
    }
}
