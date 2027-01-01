import FDBCore
@testable import FDBVoiceCapture
import Foundation
import os
import Testing

@Suite("Audit Hardening — VoiceCapture vDSP WAV, Observer Deinit, Narrowed TLS & 401 Retry", .serialized)
struct AuditHardeningVoiceCaptureTests {
    private actor StubSessionConfig: AudioSessionConfiguring {
        func configureAndActivate(_ configuration: AudioSessionConfiguration) async throws -> AudioRouteDescriptor {
            _ = configuration
            return .builtInDefault
        }
        func deactivate() async throws {}
        func currentInputRoute() async -> AudioRouteDescriptor { .builtInDefault }
        func rebindPreferredInputRoute() async throws -> AudioRouteDescriptor { .builtInDefault }
    }

    private actor StubAudioInput: VoiceProcessingAudioInputProtocol {
        func startCapture(
            sampleRate: Double,
            enableVoiceProcessing: Bool,
            mode: AudioSessionModeChoice
        ) async throws -> VoiceProcessingCapabilities {
            _ = (sampleRate, enableVoiceProcessing)
            return VoiceProcessingCapabilities(mode: mode)
        }
        func pauseCapture() async {}
        func resumeCapture() async throws {}
        func rebindInputRoute(_ route: AudioRouteDescriptor) async throws { _ = route }
        func stopCapture() async {}
    }

    private actor StubSyncClient: CaptureSessionSyncClientProtocol {
        func createCaptureSession(endpoint: ServerEndpoint, request: CreateCaptureSessionRequest) async throws -> CaptureSessionDTO {
            _ = (endpoint, request)
            return CaptureSessionDTO(id: "cs_deinit", status: "in_progress")
        }
        func uploadSegment(endpoint: ServerEndpoint, sessionID: String, request: UploadCaptureSegmentRequest) async throws -> CaptureAudioSegmentDTO {
            _ = (endpoint, sessionID, request)
            return CaptureAudioSegmentDTO(id: "seg_1", sessionID: sessionID, seqNo: 1, startMs: 0, endMs: 1000, sha256: String(repeating: "0", count: 64), dedupStatus: "unique", isDuplicate: false)
        }
        func finalizeCaptureSession(endpoint: ServerEndpoint, sessionID: String, request: FinalizeCaptureSessionRequest) async throws -> CaptureSessionDTO {
            _ = (endpoint, request)
            return CaptureSessionDTO(id: sessionID, status: "completed")
        }
        func fetchCaptureSession(endpoint: ServerEndpoint, sessionID: String) async throws -> CaptureSessionDTO {
            _ = endpoint
            return CaptureSessionDTO(id: sessionID, status: "in_progress")
        }
        func promoteMeeting(endpoint: ServerEndpoint, meetingID: String, request: PromoteMeetingRequest) async throws -> PromotedMeetingDTO {
            _ = (endpoint, request)
            return PromotedMeetingDTO(id: "mtg_p", status: "ready", promotedFromMeetingID: meetingID)
        }
    }

    private final class AuditCaptureURLProtocol: URLProtocol, @unchecked Sendable {
        enum Action: Sendable {
            case status(Int, Data)
            case error(URLError.Code)
        }

        final class Box: @unchecked Sendable {
            private let lock = NSLock()
            var actions: [Action] = []
            var callCount: Int = 0

            func configure(_ next: [Action]) {
                lock.lock()
                defer { lock.unlock() }
                actions = next
                callCount = 0
            }

            func nextAction() -> Action {
                lock.lock()
                defer { lock.unlock() }
                callCount += 1
                if actions.isEmpty {
                    return .status(200, Data("{}".utf8))
                }
                return actions.removeFirst()
            }

            func recordedCount() -> Int {
                lock.lock()
                defer { lock.unlock() }
                return callCount
            }
        }

        static let box = Box()

        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

        override func startLoading() {
            let action = Self.box.nextAction()
            switch action {
            case let .error(code):
                client?.urlProtocol(self, didFailWithError: URLError(code))
            case let .status(code, data):
                let url = request.url ?? URL(string: "https://box.example.com")!
                let resp = HTTPURLResponse(
                    url: url,
                    statusCode: code,
                    httpVersion: nil,
                    headerFields: ["Content-Type": "application/json"]
                )!
                client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: data)
                client?.urlProtocolDidFinishLoading(self)
            }
        }

        override func stopLoading() {}
    }

    private func makeSession() -> URLSession {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [AuditCaptureURLProtocol.self]
        return URLSession(configuration: cfg)
    }

    @Test("Vectorized vDSP encodeMonoPCM16WAV produces exact PCM16 LE samples with clipping and NaN safety")
    func vdspEncodeMonoPCM16WAVExactParity() {
        let samples: [Float] = [0.0, 0.5, -0.5, 1.0, -1.0, 2.5, -3.0, .nan, .infinity]
        let wav = AtomicSegmentStore.encodeMonoPCM16WAV(samples: samples, sampleRate: 16_000)
        #expect(wav.count == 44 + samples.count * 2)
        #expect(String(data: wav.prefix(4), encoding: .ascii) == "RIFF")
        #expect(String(data: wav.subdata(in: 8..<12), encoding: .ascii) == "WAVE")

        var decoded: [Int16] = []
        for idx in 0..<samples.count {
            let offset = 44 + idx * 2
            let lo = UInt16(wav[offset])
            let hi = UInt16(wav[offset + 1]) << 8
            decoded.append(Int16(bitPattern: lo | hi))
        }

        #expect(decoded[0] == 0)
        #expect(abs(Int(decoded[1]) - 16383) <= 1)
        #expect(abs(Int(decoded[2]) - (-16383)) <= 1)
        #expect(decoded[3] == 32767)
        #expect(decoded[4] == -32767)
        #expect(decoded[5] == 32767) // Clipped from +2.5
        #expect(decoded[6] == -32767) // Clipped from -3.0
        #expect(decoded[7] == 0) // Sanitized NaN
        #expect(decoded[8] == 0) // Sanitized Infinity
    }

    @Test("VoiceCaptureEngine deinit deregisters all NotificationCenter observer tokens cleanly")
    func voiceCaptureEngineDeinitDeregistersObservers() async throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("fdb-vc-deinit-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let center = NotificationCenter()
        do {
            let engine = VoiceCaptureEngine(
                config: VoiceCaptureConfig(sampleRate: 16_000, segmentDurationSeconds: 5.0),
                serverID: "srv_deinit",
                sessionConfigurator: StubSessionConfig(),
                audioInput: StubAudioInput(),
                segmentStore: AtomicSegmentStore(baseDirectory: dir),
                uploadQueue: OfflineSegmentUploadQueue(directory: dir),
                syncClient: StubSyncClient(),
                notificationCenter: center
            )
            _ = try await engine.startSession(endpoint: nil, deviceID: "ios-deinit")
            // Let engine go out of scope while recording -> deinit must remove observers safely
        }

        // Posting notifications after deinit must not crash or trigger stale handlers
        center.post(
            name: SystemAudioNotifications.interruptionName,
            object: nil,
            userInfo: [SystemAudioNotifications.interruptionTypeKey: "began"]
        )
        center.post(
            name: SystemAudioNotifications.routeChangeName,
            object: nil,
            userInfo: [SystemAudioNotifications.routeChangeReasonKey: "new_device"]
        )
        center.post(name: SystemAudioNotifications.mediaServicesWereResetName, object: nil)
    }

    @Test("CaptureSessionSyncClient narrows tlsErrorResolver to TLS codes only and retries once on 401 via UnauthorizedCoordinator")
    func captureSyncClientNarrowedTLSAndSingleFlight401Retry() async throws {
        let endpoint = ServerEndpoint(serverID: "srv_tls_401", baseURL: "https://box.example.com")

        // 1. Non-TLS error (.timedOut) MUST NOT consume tlsErrorResolver
        let counter = OSAllocatedUnfairLock<Int>(initialState: 0)
        AuditCaptureURLProtocol.box.configure([.error(.timedOut)])
        let clientTimeout = CaptureSessionSyncClient(
            session: makeSession(),
            tlsErrorResolver: { _ in
                counter.withLock { $0 += 1 }
                return .spkiPinMismatch(expected: "sha256/expected", actual: "sha256/actual")
            }
        )
        do {
            _ = try await clientTimeout.fetchCaptureSession(endpoint: endpoint, sessionID: "cs_01")
            Issue.record("Expected timeout error")
        } catch let err as FDBAppError {
            if case .spkiPinMismatch = err {
                Issue.record("Timeout error must NOT be misclassified as SPKI pin mismatch")
            }
        }
        #expect(counter.withLock { $0 } == 0)

        // 2. Actual TLS error (.serverCertificateUntrusted) DOES consult tlsErrorResolver
        AuditCaptureURLProtocol.box.configure([.error(.serverCertificateUntrusted)])
        do {
            _ = try await clientTimeout.fetchCaptureSession(endpoint: endpoint, sessionID: "cs_01")
            Issue.record("Expected SPKI pin mismatch error")
        } catch let err as FDBAppError {
            if case .spkiPinMismatch = err {
                // Expected
            } else {
                Issue.record("Expected spkiPinMismatch, got \(err)")
            }
        }
        #expect(counter.withLock { $0 } == 1)

        // 3. 401 triggers UnauthorizedCoordinator refresh and retries once cleanly
        let coordinator = UnauthorizedCoordinator { _ in true }
        let okPayload = Data(#"{"id":"cs_01","status":"in_progress"}"#.utf8)
        AuditCaptureURLProtocol.box.configure([
            .status(401, Data(#"{"status":401,"title":"Unauthorized"}"#.utf8)),
            .status(200, okPayload),
        ])
        let client401 = CaptureSessionSyncClient(
            session: makeSession(),
            unauthorizedCoordinator: coordinator
        )
        let fetched = try await client401.fetchCaptureSession(endpoint: endpoint, sessionID: "cs_01")
        #expect(fetched.id == "cs_01")
        #expect(AuditCaptureURLProtocol.box.recordedCount() == 2)
    }

    @Test("OnDeviceSpeechTranscriber safely handles non-interactive test hosts without crashing")
    func speechTranscriberSafeInTestHost() async {
        let transcriber = OnDeviceSpeechTranscriber()
        await transcriber.startTranscribing(sampleRate: 16_000) { _ in }
        await transcriber.appendAudioSamples([0.1, -0.1, 0.2], sampleRate: 16_000)
        await transcriber.stopTranscribing()
    }
}
