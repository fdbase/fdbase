import CryptoKit
import FDBCore
@testable import FDBVoiceCapture
import Foundation
import Testing

// MARK: - Deterministic Test Doubles

private actor MockAudioSessionConfigurator: AudioSessionConfiguring {
    var configuredHistory: [AudioSessionConfiguration] = []
    var deactivateCount: Int = 0
    var rebindCount: Int = 0
    var activeRoute: AudioRouteDescriptor = .builtInDefault
    var nextRebindRoute: AudioRouteDescriptor?
    var shouldFailActivate: Bool = false

    func setNextRebindRoute(_ route: AudioRouteDescriptor) {
        nextRebindRoute = route
    }

    func setShouldFailActivate(_ fail: Bool) {
        shouldFailActivate = fail
    }

    func configureAndActivate(_ configuration: AudioSessionConfiguration) async throws -> AudioRouteDescriptor {
        if shouldFailActivate {
            throw FDBAppError.unexpected(typeName: "AudioSessionError", detail: "activation_failed")
        }
        configuredHistory.append(configuration)
        return activeRoute
    }

    func deactivate() async throws {
        deactivateCount += 1
    }

    func currentInputRoute() async -> AudioRouteDescriptor {
        activeRoute
    }

    func rebindPreferredInputRoute() async throws -> AudioRouteDescriptor {
        rebindCount += 1
        if let next = nextRebindRoute {
            activeRoute = next
            nextRebindRoute = nil
        }
        return activeRoute
    }

    func recordedConfigurations() -> [AudioSessionConfiguration] {
        configuredHistory
    }

    func recordedDeactivateCount() -> Int {
        deactivateCount
    }

    func recordedRebindCount() -> Int {
        rebindCount
    }
}

private actor MockVoiceProcessingInput: VoiceProcessingAudioInputProtocol {
    var startCount: Int = 0
    var pauseCount: Int = 0
    var resumeCount: Int = 0
    var stopCount: Int = 0
    var reboundRoutes: [AudioRouteDescriptor] = []
    var lastMode: AudioSessionModeChoice = .voiceChat
    var lastVoiceProcessingEnabled: Bool = false

    func startCapture(
        sampleRate: Double,
        enableVoiceProcessing: Bool,
        mode: AudioSessionModeChoice
    ) async throws -> VoiceProcessingCapabilities {
        startCount += 1
        lastMode = mode
        lastVoiceProcessingEnabled = enableVoiceProcessing
        let dsp = enableVoiceProcessing && mode == .voiceChat
        return VoiceProcessingCapabilities(
            hardwareAECEnabled: dsp,
            hardwareAGCEnabled: dsp,
            hardwareNSEnabled: dsp,
            mode: mode
        )
    }

    func pauseCapture() async {
        pauseCount += 1
    }

    func resumeCapture() async throws {
        resumeCount += 1
    }

    func rebindInputRoute(_ route: AudioRouteDescriptor) async throws {
        reboundRoutes.append(route)
    }

    func stopCapture() async {
        stopCount += 1
    }

    func counts() -> (start: Int, pause: Int, resume: Int, stop: Int) {
        (startCount, pauseCount, resumeCount, stopCount)
    }

    func routes() -> [AudioRouteDescriptor] {
        reboundRoutes
    }
}

private actor MockCaptureSyncClient: CaptureSessionSyncClientProtocol {
    var createCalls: [CreateCaptureSessionRequest] = []
    var vfsUploads: [(sessionID: String, spaceSlug: String?, fileName: String, sha256: String, byteCount: Int)] = []
    var segmentCalls: [(sessionID: String, request: UploadCaptureSegmentRequest)] = []
    var finalizeCalls: [(sessionID: String, request: FinalizeCaptureSessionRequest)] = []
    var promoteCalls: [(meetingID: String, request: PromoteMeetingRequest)] = []

    var failCreate: Bool = false
    var failVFSAttemptsRemaining: Int = 0
    var failSegmentAttemptsRemaining: Int = 0
    var duplicateSeqNos: Set<Int> = []
    var nextRemoteSessionID: String = "cs_remote_001"

    func setFailCreate(_ value: Bool) { failCreate = value }
    func setFailVFSAttempts(_ count: Int) { failVFSAttemptsRemaining = count }
    func setFailSegmentAttempts(_ count: Int) { failSegmentAttemptsRemaining = count }
    func setDuplicateSeqNos(_ seqs: Set<Int>) { duplicateSeqNos = seqs }

    func uploadSegmentAudioToVFS(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        sessionID: String,
        fileName: String,
        sha256: String,
        wavData: Data
    ) async throws -> String {
        vfsUploads.append((sessionID, spaceSlug, fileName, sha256, wavData.count))
        if failVFSAttemptsRemaining > 0 {
            failVFSAttemptsRemaining -= 1
            throw FDBAppError.networkUnavailable(detail: "simulated_vfs_stream_failure")
        }
        return "vfs_file_\(fileName)"
    }

    func recordedVFSUploads() -> [(sessionID: String, spaceSlug: String?, fileName: String, sha256: String, byteCount: Int)] {
        vfsUploads
    }

    func createCaptureSession(
        endpoint: ServerEndpoint,
        request: CreateCaptureSessionRequest
    ) async throws -> CaptureSessionDTO {
        createCalls.append(request)
        if failCreate {
            throw FDBAppError.networkUnavailable(detail: "offline")
        }
        return CaptureSessionDTO(
            id: nextRemoteSessionID,
            spaceID: request.spaceID ?? "space_personal",
            spaceSlug: request.spaceSlug ?? "personal-user",
            deviceID: request.deviceID,
            sourceType: request.sourceType.rawValue,
            channelLayout: request.channelLayout.rawValue,
            startedAt: request.startedAt,
            status: "recording",
            isPrimary: true,
            qualityScore: request.qualityScore
        )
    }

    func uploadSegment(
        endpoint: ServerEndpoint,
        sessionID: String,
        request: UploadCaptureSegmentRequest
    ) async throws -> CaptureAudioSegmentDTO {
        segmentCalls.append((sessionID, request))
        if failSegmentAttemptsRemaining > 0 {
            failSegmentAttemptsRemaining -= 1
            throw FDBAppError.networkUnavailable(detail: "simulated_weak_network")
        }
        let isDup = duplicateSeqNos.contains(request.seqNo)
        return CaptureAudioSegmentDTO(
            id: "seg_\(request.seqNo)",
            sessionID: sessionID,
            seqNo: request.seqNo,
            startMs: request.startMs,
            endMs: request.endMs,
            sha256: request.sha256,
            audioFingerprint: request.audioFingerprint,
            durationMs: request.durationMs,
            sizeBytes: request.sizeBytes,
            dedupStatus: isDup ? "dup_exact" : "unique",
            duplicateOfSegmentID: isDup ? "seg_existing_\(request.seqNo)" : nil,
            isDuplicate: isDup
        )
    }

    func finalizeCaptureSession(
        endpoint: ServerEndpoint,
        sessionID: String,
        request: FinalizeCaptureSessionRequest
    ) async throws -> CaptureSessionDTO {
        finalizeCalls.append((sessionID, request))
        return CaptureSessionDTO(
            id: sessionID,
            status: "finalized",
            meetingID: "mtg_created_001",
            dedupGroupID: "dg_001",
            primarySessionID: sessionID,
            isPrimary: true,
            qualityScore: request.qualityScore,
            transcriptionEnqueued: true,
            dedupDecision: "primary"
        )
    }

    func fetchCaptureSession(
        endpoint: ServerEndpoint,
        sessionID: String
    ) async throws -> CaptureSessionDTO {
        CaptureSessionDTO(id: sessionID, status: "recording", segments: [])
    }

    func promoteMeeting(
        endpoint: ServerEndpoint,
        meetingID: String,
        request: PromoteMeetingRequest
    ) async throws -> PromotedMeetingDTO {
        promoteCalls.append((meetingID, request))
        return PromotedMeetingDTO(
            id: "mtg_team_002",
            spaceID: request.targetSpaceID ?? "space_team",
            spaceSlug: request.targetSpaceSlug ?? "eng-team",
            title: "Weekly Sync",
            status: "ready",
            promotedFromMeetingID: meetingID,
            promotedBy: "usr_01",
            promotedAt: "2026-12-25T10:00:00Z",
            audioFileID: request.stripRawAudio ? nil : "vfs_audio_01"
        )
    }

    func snapshotCounts() -> (creates: Int, segments: Int, finalizes: Int, promotes: Int) {
        (createCalls.count, segmentCalls.count, finalizeCalls.count, promoteCalls.count)
    }

    func recordedSegments() -> [(sessionID: String, request: UploadCaptureSegmentRequest)] {
        segmentCalls
    }

    func recordedFinalizes() -> [(sessionID: String, request: FinalizeCaptureSessionRequest)] {
        finalizeCalls
    }
}

private actor InMemoryCredentialVault: CredentialVaultProtocol {
    var storage: [String: ServerCredentials] = [:]

    func saveCredentials(_ credentials: ServerCredentials, for serverID: String) async throws {
        storage[serverID] = credentials
    }

    func readCredentials(for serverID: String) async throws -> ServerCredentials? {
        storage[serverID]
    }

    func saveBearerToken(_ token: String, for serverID: String) async throws {
        storage[serverID] = ServerCredentials(bearerToken: token)
    }

    func readBearerToken(for serverID: String) async throws -> String? {
        storage[serverID]?.bearerToken
    }

    func saveSessionCookie(_ cookie: String, for serverID: String) async throws {
        storage[serverID] = ServerCredentials(sessionCookie: cookie)
    }

    func readSessionCookie(for serverID: String) async throws -> String? {
        storage[serverID]?.sessionCookie
    }

    func saveSPKIPins(_ pins: Set<String>, for serverID: String) async throws {}
    func readSPKIPins(for serverID: String) async throws -> Set<String> { [] }
    func clearServer(_ serverID: String) async throws { storage.removeValue(forKey: serverID) }
}

private final class StubCaptureURLProtocol: URLProtocol, @unchecked Sendable {
    struct RecordedRequest: Sendable {
        let method: String
        let path: String
        let authorization: String?
        let userAgent: String?
        let origin: String?
        let body: Data
    }

    final class State: @unchecked Sendable {
        private let lock = NSLock()
        var recorded: [RecordedRequest] = []
        var handler: (@Sendable (RecordedRequest) -> (Int, String, Data))?

        func reset(handler: @escaping @Sendable (RecordedRequest) -> (Int, String, Data)) {
            lock.lock()
            defer { lock.unlock() }
            recorded = []
            self.handler = handler
        }

        func handle(_ req: RecordedRequest) -> (Int, String, Data) {
            lock.lock()
            defer { lock.unlock() }
            recorded.append(req)
            if let handler {
                return handler(req)
            }
            return (200, "application/json", Data("{}".utf8))
        }

        func snapshot() -> [RecordedRequest] {
            lock.lock()
            defer { lock.unlock() }
            return recorded
        }
    }

    static let state = State()

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let body = readBody(from: request)
        let recorded = RecordedRequest(
            method: request.httpMethod ?? "",
            path: request.url?.path ?? "",
            authorization: request.value(forHTTPHeaderField: "Authorization"),
            userAgent: request.value(forHTTPHeaderField: "User-Agent"),
            origin: request.value(forHTTPHeaderField: "Origin"),
            body: body
        )
        let (status, contentType, responseData) = Self.state.handle(recorded)
        let url = request.url ?? URL(string: "https://box.example.com")!
        let response = HTTPURLResponse(
            url: url,
            statusCode: status,
            httpVersion: nil,
            headerFields: ["Content-Type": contentType]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: responseData)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}

    private func readBody(from request: URLRequest) -> Data {
        if let body = request.httpBody {
            return body
        }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open()
        defer { stream.close() }
        var out = Data()
        let bufferSize = 4096
        let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: bufferSize)
        defer { buffer.deallocate() }
        while stream.hasBytesAvailable {
            let n = stream.read(buffer, maxLength: bufferSize)
            if n <= 0 { break }
            out.append(buffer, count: n)
        }
        return out
    }
}

private final class MutableTestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var epochSeconds: Double

    init(epochSeconds: Double) {
        self.epochSeconds = epochSeconds
    }

    func nowSeconds() -> Double {
        lock.lock()
        defer { lock.unlock() }
        return epochSeconds
    }

    func nowMs() -> Int64 {
        Int64(nowSeconds() * 1000.0)
    }

    func advance(by seconds: Double) {
        lock.lock()
        defer { lock.unlock() }
        epochSeconds += seconds
    }
}

private func makeTempDir() throws -> URL {
    let dir = FileManager.default.temporaryDirectory
        .appendingPathComponent("fdb-voice-capture-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
}

private func makeSineWave(frequencyHz: Double = 440.0, amplitude: Float = 0.25, sampleRate: Double = 16_000, count: Int) -> [Float] {
    (0..<count).map { i in
        amplitude * Float(Foundation.sin(2.0 * Double.pi * frequencyHz * Double(i) / sampleRate))
    }
}

private func makeStubURLSession() -> URLSession {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [StubCaptureURLProtocol.self]
    return URLSession(configuration: config)
}

// MARK: - Test Suites

@Suite("AudioFingerprint env32:v1 Cross-Repo Golden Vectors & Similarity")
struct AudioFingerprintTests {
    @Test("Matches all 5 locked cross-repo golden vectors character-for-character")
    func lockedGoldenVectors() {
        // 1. Empty input -> 32 zeros
        #expect(AudioFingerprint.computeEnv32V1(samples: []) == AudioFingerprint.zeroFingerprint)

        // 2. 32 zeros -> 32 zeros
        #expect(
            AudioFingerprint.computeEnv32V1(samples: Array(repeating: 0.0, count: 32))
                == AudioFingerprint.zeroFingerprint
        )

        // 3. 32 constant 0.5 -> 32 x 255
        let all255 = "env32:v1:" + Array(repeating: "255", count: 32).joined(separator: ",")
        #expect(AudioFingerprint.computeEnv32V1(samples: Array(repeating: 0.5, count: 32)) == all255)

        // 4. 64 samples: first 32 x 0.5, next 32 x 0.25 -> first 16 x 255, next 16 x 128
        let twoStepSamples = Array(repeating: Float(0.5), count: 32) + Array(repeating: Float(0.25), count: 32)
        let expectedTwoStep = "env32:v1:"
            + (Array(repeating: "255", count: 16) + Array(repeating: "128", count: 16)).joined(separator: ",")
        #expect(AudioFingerprint.computeEnv32V1(samples: twoStepSamples) == expectedTwoStep)

        // 5. 64 samples: bucket i has 2 x (Float(i) / 31.0)
        var ramp64: [Float] = []
        ramp64.reserveCapacity(64)
        for i in 0..<32 {
            let v = Float(i) / 31.0
            ramp64.append(v)
            ramp64.append(v)
        }
        let expectedRamp =
            "env32:v1:0,8,16,25,33,41,49,58,66,74,82,90,99,107,115,123,132,140,148,156,165,173,181,189,197,206,214,222,230,239,247,255"
        #expect(AudioFingerprint.computeEnv32V1(samples: ramp64) == expectedRamp)
    }

    @Test("Handles n < 32, non-finite NaN/Inf, un-clamped scale invariance, PCM16 & stereo mixdown")
    func edgeCasesAndScaleInvariance() {
        // n < 32 single sample
        let all255 = "env32:v1:" + Array(repeating: "255", count: 32).joined(separator: ",")
        #expect(AudioFingerprint.computeEnv32V1(samples: [0.5]) == all255)

        // Non-finite samples treated as 0.0 without crashing or producing NaN
        let withNaN: [Float] = [.nan, .infinity, -.infinity, 0.0]
        #expect(AudioFingerprint.computeEnv32V1(samples: withNaN) == AudioFingerprint.zeroFingerprint)

        // Scale invariance (finite values > 1.0 are NOT clamped)
        let unscaled = Array(repeating: Float(2.0), count: 32) + Array(repeating: Float(1.0), count: 32)
        let normalized = Array(repeating: Float(0.5), count: 32) + Array(repeating: Float(0.25), count: 32)
        #expect(AudioFingerprint.computeEnv32V1(samples: unscaled) == AudioFingerprint.computeEnv32V1(samples: normalized))

        // PCM16 LE conversion parity
        let pcm16: [Int16] = Array(repeating: 16384, count: 32) + Array(repeating: 8192, count: 32)
        #expect(AudioFingerprint.computeEnv32V1(pcm16Samples: pcm16) == AudioFingerprint.computeEnv32V1(samples: normalized))

        // Stereo interleaved downmix parity
        var stereo: [Float] = []
        for i in 0..<64 {
            let monoVal: Float = i < 32 ? 0.5 : 0.25
            stereo.append(monoVal)
            stereo.append(monoVal)
        }
        #expect(AudioFingerprint.computeEnv32V1(interleavedSamples: stereo, channelCount: 2) == AudioFingerprint.computeEnv32V1(samples: normalized))
    }

    @Test("Parses valid env32:v1, rejects malformed inputs, and computes cosine similarity")
    func parseAndCosineSimilarity() {
        let ramp = "env32:v1:0,8,16,25,33,41,49,58,66,74,82,90,99,107,115,123,132,140,148,156,165,173,181,189,197,206,214,222,230,239,247,255"
        let parsed = AudioFingerprint.parseEnv32V1(ramp)
        #expect(parsed?.count == 32)
        #expect(parsed?.first == 0)
        #expect(parsed?.last == 255)

        #expect(AudioFingerprint.parseEnv32V1("env32:v2:0,0") == nil)
        #expect(AudioFingerprint.parseEnv32V1("env32:v1:0,1,2") == nil)
        #expect(AudioFingerprint.parseEnv32V1("env32:v1:" + Array(repeating: "256", count: 32).joined(separator: ",")) == nil)

        let simSame = AudioFingerprint.cosineSimilarity(ramp, ramp)
        #expect(simSame != nil && abs((simSame ?? 0) - 1.0) < 1e-9)
        #expect(AudioFingerprint.cosineSimilarity(AudioFingerprint.zeroFingerprint, ramp) == 0.0)
        #expect(AudioFingerprint.cosineSimilarity("invalid", ramp) == nil)
    }
}

@Suite("Layer 4 Pure-Swift Lightweight VAD")
struct LightweightVADTests {
    @Test("Detects speech energy, holds hangover frames, and rejects silence & high-ZCR static")
    func vadSpeechSilenceAndHangover() {
        var vad = LightweightVAD(
            config: LightweightVADConfig(
                minimumSpeechRMS: 0.02,
                noiseFloorMultiplier: 2.0,
                maxSpeechZeroCrossingRate: 0.40,
                onsetFrames: 1,
                hangoverFrames: 2
            )
        )

        // Silence
        let silence = vad.processFrame(Array(repeating: Float(0.0), count: 320))
        #expect(!silence.isSpeech)
        #expect(silence.dbfs == -120.0)

        // Voiced 440Hz speech-like tone
        let speechFrame = makeSineWave(frequencyHz: 440, amplitude: 0.25, sampleRate: 16_000, count: 320)
        let speech = vad.processFrame(speechFrame)
        #expect(speech.isSpeech)
        #expect(speech.rms > 0.1)

        // Hangover keeps speech active for 2 silent frames, then releases on the 3rd
        #expect(vad.processFrame(Array(repeating: 0.0, count: 320)).isSpeech)
        #expect(vad.processFrame(Array(repeating: 0.0, count: 320)).isSpeech)
        #expect(!vad.processFrame(Array(repeating: 0.0, count: 320)).isSpeech)

        // High-frequency alternating Nyquist static (ZCR == 1.0) rejected as non-speech
        let staticFrame: [Float] = (0..<320).map { $0.isMultiple(of: 2) ? 0.3 : -0.3 }
        let staticResult = vad.processFrame(staticFrame)
        #expect(!staticResult.isSpeech)
        #expect(staticResult.zeroCrossingRate > 0.9)
    }
}

@Suite("Layers 1-5 6-Defense Anti-Interference VoiceCaptureEngine")
struct VoiceCaptureEngineTests {
    @Test("State machine validates legal lifecycle paths and blocks illegal jumps")
    func stateMachineTransitions() throws {
        var sm = CaptureSessionStateMachine()
        #expect(sm.state == .idle)
        #expect(!CaptureSessionStateMachine.canTransition(from: .idle, to: .finalizing))
        #expect(!CaptureSessionStateMachine.canTransition(from: .idle, to: .interrupted))

        try sm.transition(to: .recording, reason: "start", timestampMs: 1_000)
        try sm.transition(to: .interrupted, reason: "call", timestampMs: 2_000)
        try sm.transition(to: .reconnecting, reason: "call_ended", timestampMs: 3_000)
        try sm.transition(to: .recording, reason: "resumed", timestampMs: 3_100)
        try sm.transition(to: .finalizing, reason: "stop", timestampMs: 4_000)
        try sm.transition(to: .idle, reason: "done", timestampMs: 4_500)
        #expect(sm.state == .idle)
        #expect(sm.history.count == 6)
    }

    @Test("Layers 1-3: Interruption seals active audio atomically, route hot-swap rebinds without dropping session")
    func interruptionAntiLossAndRouteHotSwap() async throws {
        let tempDir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let clock = MutableTestClock(epochSeconds: 1_766_563_200)
        let sessionConfig = MockAudioSessionConfigurator()
        let audioInput = MockVoiceProcessingInput()
        let syncClient = MockCaptureSyncClient()
        let store = AtomicSegmentStore(baseDirectory: tempDir)
        let queue = OfflineSegmentUploadQueue(
            directory: tempDir,
            baseRetryDelaySeconds: 2.0,
            maxRetryDelaySeconds: 30.0,
            nowEpochSeconds: { clock.nowSeconds() }
        )

        let engine = VoiceCaptureEngine(
            config: VoiceCaptureConfig(
                sampleRate: 16_000,
                channelCount: 1,
                segmentDurationSeconds: 1.0,
                sessionMode: .voiceChat,
                allowBluetoothHFP: true,
                defaultToSpeaker: true,
                enableVoiceProcessingIO: true
            ),
            sessionConfigurator: sessionConfig,
            audioInput: audioInput,
            segmentStore: store,
            uploadQueue: queue,
            syncClient: syncClient,
            nowEpochMs: { clock.nowMs() }
        )

        let endpoint = ServerEndpoint(serverID: "srv_1", baseURL: "https://box.example.com")
        let startSnap = try await engine.startSession(
            endpoint: endpoint,
            spaceSlug: "personal-demo",
            deviceID: "iphone-test-01",
            title: "Standup"
        )
        #expect(startSnap.state == .recording)
        #expect(startSnap.remoteSessionID == "cs_remote_001")
        #expect(startSnap.voiceProcessingCapabilities.hardwareAECEnabled)

        let recordedSessionConfigs = await sessionConfig.recordedConfigurations()
        #expect(recordedSessionConfigs.count == 1)
        #expect(recordedSessionConfigs.first?.mode == .voiceChat)
        #expect(recordedSessionConfigs.first?.allowBluetoothHFP == true)
        #expect(recordedSessionConfigs.first?.defaultToSpeaker == true)

        // Feed 0.5s audio (below 1.0s rolling window)
        let halfSec = makeSineWave(count: 8_000)
        let autoSealed = try await engine.ingestAudioBuffer(halfSec)
        #expect(autoSealed == nil)

        // Layer 2: Phone call interruption begins -> MUST immediately seal the 0.5s buffer atomically!
        let sealedOnInterrupt = try await engine.handleInterruption(.began)
        #expect(sealedOnInterrupt != nil)
        #expect(sealedOnInterrupt?.seqNo == 1)
        #expect(sealedOnInterrupt?.sha256.count == 64)
        #expect(sealedOnInterrupt?.audioFingerprint.hasPrefix("env32:v1:") == true)
        if let sealedOnInterrupt {
            let validHash = await store.verifyIntegrity(of: sealedOnInterrupt)
            #expect(validHash)
        }

        let interruptedSnap = await engine.snapshot()
        #expect(interruptedSnap.state == .interrupted)
        #expect(interruptedSnap.interruptionCount == 1)

        // Interruption ends with shouldResume == false -> stays safely interrupted
        _ = try await engine.handleInterruption(.ended(shouldResume: false))
        #expect((await engine.snapshot()).state == .interrupted)

        // Interruption ends with shouldResume == true -> seamlessly reconnects and resumes recording
        _ = try await engine.handleInterruption(.ended(shouldResume: true))
        #expect((await engine.snapshot()).state == .recording)

        // Layer 3: Hot-swap to Bluetooth HFP headset mid-recording without dropping session
        let btRoute = AudioRouteDescriptor(uid: "bt-hfp-1", name: "AirPods Pro", kind: .bluetoothHFP)
        await sessionConfig.setNextRebindRoute(btRoute)
        let transition = try await engine.handleRouteChange(reason: .newDeviceAvailable)
        #expect(transition.previousRoute?.kind == .builtInMic)
        #expect(transition.currentRoute.kind == .bluetoothHFP)
        let afterSwapSnap = await engine.snapshot()
        #expect(afterSwapSnap.state == .recording)
        #expect(afterSwapSnap.currentRoute.kind == .bluetoothHFP)
        #expect(afterSwapSnap.routeHistory.count == 1)
        #expect(afterSwapSnap.localSessionID == startSnap.localSessionID)

        // Feed 1.0s audio -> triggers rolling atomic segment #2 on the Bluetooth route
        let fullSec = makeSineWave(frequencyHz: 600, amplitude: 0.35, count: 16_000)
        let rollingSeg = try await engine.ingestAudioBuffer(fullSec)
        #expect(rollingSeg != nil)
        #expect(rollingSeg?.seqNo == 2)
        #expect(rollingSeg?.route.kind == .bluetoothHFP)

        // Finalize session -> flushes queue & calls finalize API
        let finalized = try await engine.finalizeSession(title: "Standup Final")
        #expect(finalized.sealedSegments.count == 2)
        #expect(finalized.remoteSession?.meetingID == "mtg_created_001")
        #expect(finalized.remainingPendingUploads == 0)
        #expect(AudioFingerprint.parseEnv32V1(finalized.sessionAudioFingerprint)?.count == 32)
        #expect((await engine.snapshot()).state == .idle)
        #expect(await sessionConfig.recordedDeactivateCount() == 1)
    }

    @Test("Layer 5: Durable offline queue survives app restart, enforces exponential backoff, and handles dup_exact")
    func durableOfflineQueueCrashRecoveryAndBackoff() async throws {
        let tempDir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let clock = MutableTestClock(epochSeconds: 10_000)
        let store = AtomicSegmentStore(baseDirectory: tempDir)

        let seg1 = try await store.persistSegment(
            localSessionID: "cap-offline-1",
            seqNo: 1,
            startMs: 0,
            endMs: 30_000,
            samples: makeSineWave(count: 1_600),
            sampleRate: 16_000,
            route: .builtInDefault,
            speechRatio: 0.8
        )
        let seg2 = try await store.persistSegment(
            localSessionID: "cap-offline-1",
            seqNo: 2,
            startMs: 30_000,
            endMs: 60_000,
            samples: makeSineWave(frequencyHz: 520, count: 1_600),
            sampleRate: 16_000,
            route: .builtInDefault,
            speechRatio: 0.7
        )

        // Verify valid RIFF/WAVE header + SHA-256
        let wavBytes = try await store.readSegmentData(for: seg1)
        #expect(wavBytes.count == 44 + 1_600 * 2)
        #expect(String(data: wavBytes.prefix(4), encoding: .ascii) == "RIFF")
        #expect(String(data: wavBytes.subdata(in: 8..<12), encoding: .ascii) == "WAVE")
        #expect(await store.verifyIntegrity(of: seg1))

        // Enqueue while offline (no remoteSessionID yet)
        do {
            let queueBeforeCrash = OfflineSegmentUploadQueue(
                directory: tempDir,
                baseRetryDelaySeconds: 2.0,
                maxRetryDelaySeconds: 32.0,
                nowEpochSeconds: { clock.nowSeconds() }
            )
            try await queueBeforeCrash.enqueue(seg1, remoteSessionID: nil)
            try await queueBeforeCrash.enqueue(seg2, remoteSessionID: nil)
            #expect(await queueBeforeCrash.pendingCount() == 2)
        }

        // Simulate App relaunch by constructing a brand-new OfflineSegmentUploadQueue from disk
        let recoveredQueue = OfflineSegmentUploadQueue(
            directory: tempDir,
            baseRetryDelaySeconds: 2.0,
            maxRetryDelaySeconds: 32.0,
            nowEpochSeconds: { clock.nowSeconds() }
        )
        #expect(await recoveredQueue.pendingCount() == 2)

        let endpoint = ServerEndpoint(serverID: "srv_1", baseURL: "https://box.example.com")
        let syncClient = MockCaptureSyncClient()
        // Fail both segments on attempt 1 -> backoff delay = 2s
        await syncClient.setFailSegmentAttempts(2)

        let firstFlush = try await recoveredQueue.flush(
            endpoint: endpoint,
            syncClient: syncClient,
            segmentStore: store,
            resolveRemoteSessionID: { _ in "cs_recovered_01" }
        )
        #expect(firstFlush.failedCount == 2)
        #expect(firstFlush.remainingCount == 2)

        // Immediate retry before 2s backoff expires -> deferred, zero extra network calls
        clock.advance(by: 1.0)
        let deferredFlush = try await recoveredQueue.flush(
            endpoint: endpoint,
            syncClient: syncClient,
            segmentStore: store,
            resolveRemoteSessionID: { _ in "cs_recovered_01" }
        )
        #expect(deferredFlush.deferredCount == 2)
        #expect(deferredFlush.uploadedCount == 0)

        // Verify exponential backoff progression formula
        #expect(OfflineSegmentUploadQueue.backoffDelay(attempt: 1, baseDelaySeconds: 2, maxDelaySeconds: 60) == 2)
        #expect(OfflineSegmentUploadQueue.backoffDelay(attempt: 2, baseDelaySeconds: 2, maxDelaySeconds: 60) == 4)
        #expect(OfflineSegmentUploadQueue.backoffDelay(attempt: 3, baseDelaySeconds: 2, maxDelaySeconds: 60) == 8)
        #expect(OfflineSegmentUploadQueue.backoffDelay(attempt: 6, baseDelaySeconds: 2, maxDelaySeconds: 60) == 60)

        // Advance past backoff window; server responds dup_exact for seg1 and unique for seg2
        clock.advance(by: 1.5)
        await syncClient.setDuplicateSeqNos([1])
        let recoveredFlush = try await recoveredQueue.flush(
            endpoint: endpoint,
            syncClient: syncClient,
            segmentStore: store,
            resolveRemoteSessionID: { _ in "cs_recovered_01" }
        )
        #expect(recoveredFlush.deduplicatedCount == 1)
        #expect(recoveredFlush.uploadedCount == 1)
        #expect(recoveredFlush.remainingCount == 0)

        // Verify real WAV bytes were uploaded to VFS before segment metadata registration and local WAVs cleaned up after 2xx
        let vfsUploads = await syncClient.recordedVFSUploads()
        #expect(vfsUploads.count == 2)
        #expect(vfsUploads.allSatisfy { $0.byteCount == 44 + 1_600 * 2 })
        let registeredSegments = await syncClient.recordedSegments()
        #expect(registeredSegments.last?.request.vfsFileID?.hasPrefix("vfs_file_") == true)
        #expect(FileManager.default.fileExists(atPath: await store.fileURL(for: seg1).path) == false)
        #expect(FileManager.default.fileExists(atPath: await store.fileURL(for: seg2).path) == false)
    }

    @Test("Layer 5 & Per-Server Isolation: Retains WAV on VFS failure and refuses cross-server flush leakage")
    func retainsWAVOnFailureAndEnforcesServerIsolation() async throws {
        let tempDir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let store = AtomicSegmentStore(baseDirectory: tempDir)
        let segA = try await store.persistSegment(
            localSessionID: "cap-srv-a",
            seqNo: 1,
            startMs: 0,
            endMs: 10_000,
            samples: makeSineWave(count: 800),
            sampleRate: 16_000,
            route: .builtInDefault,
            speechRatio: 0.9
        )

        let queue = OfflineSegmentUploadQueue(directory: tempDir)
        try await queue.enqueue(segA, remoteSessionID: "cs_a", serverID: "srv_a", spaceSlug: "personal-a")

        let syncClient = MockCaptureSyncClient()
        // 1. Flushing against srv_b MUST skip srv_a's queued item without uploading or deleting WAV
        let wrongServerFlush = try await queue.flush(
            endpoint: ServerEndpoint(serverID: "srv_b", baseURL: "https://b.example.com"),
            syncClient: syncClient,
            segmentStore: store
        )
        #expect(wrongServerFlush.deferredCount == 1)
        #expect(wrongServerFlush.uploadedCount == 0)
        #expect(await syncClient.recordedVFSUploads().isEmpty)
        #expect(FileManager.default.fileExists(atPath: await store.fileURL(for: segA).path) == true)

        // 2. VFS binary upload failure on srv_a MUST keep local WAV intact on disk
        await syncClient.setFailVFSAttempts(1)
        let failedVFSFlush = try await queue.flush(
            endpoint: ServerEndpoint(serverID: "srv_a", baseURL: "https://a.example.com"),
            syncClient: syncClient,
            segmentStore: store
        )
        #expect(failedVFSFlush.failedCount == 1)
        #expect(failedVFSFlush.remainingCount == 1)
        #expect(FileManager.default.fileExists(atPath: await store.fileURL(for: segA).path) == true)
    }

    @Test("Hardware Pipeline Primitives: Lock-free SPSC ring buffer, 48kHz->16kHz AVAudioConverter, permission gate, NotificationCenter & live transcript")
    func spscResamplerPermissionAndSystemNotifications() async throws {
        // 1. Lock-free SPSC ring buffer wrap-around + stereo downmix + overflow counter
        let ring = SPSCAudioRingBuffer(minimumCapacity: 256)
        #expect(ring.capacity == 256)
        let chunk1 = (0..<200).map { Float($0) / 200.0 }
        #expect(ring.write(chunk1) == 200)
        let read1 = ring.read(maxCount: 150)
        #expect(read1.count == 150)
        #expect(read1[0] == chunk1[0])
        // Wrap around boundary
        let chunk2 = (0..<180).map { Float($0) / 180.0 }
        #expect(ring.write(chunk2) == 180)
        #expect(ring.availableToRead == 230)
        // Overflow accounting
        let overflow = [Float](repeating: 0.5, count: 100)
        let writtenOverflow = ring.write(overflow)
        #expect(writtenOverflow == 26)
        #expect(ring.droppedSampleCount == 74)
        let drained = ring.read(maxCount: 512)
        #expect(drained.count == 256)

        // Non-interleaved stereo -> mono mixdown
        ring.reset()
        var left = [Float](repeating: 0.6, count: 64)
        var right = [Float](repeating: 0.2, count: 64)
        left.withUnsafeMutableBufferPointer { lBuf in
            right.withUnsafeMutableBufferPointer { rBuf in
                guard let lBase = lBuf.baseAddress, let rBase = rBuf.baseAddress else { return }
                let ptrs: [UnsafeMutablePointer<Float>] = [lBase, rBase]
                ptrs.withUnsafeBufferPointer { chanArray in
                    guard let chBase = chanArray.baseAddress else { return }
                    _ = ring.writeNonInterleavedMonoMix(channels: chBase, channelCount: 2, frameCount: 64)
                }
            }
        }
        let mixed = ring.read(maxCount: 64)
        #expect(mixed.count == 64)
        #expect(abs(mixed[0] - 0.4) < 1e-5)

        // 2. Hardware AVAudioConverter 48kHz -> 16kHz resampler (~3:1 downsampling)
        let resampler = MonoAudioResampler(sourceSampleRate: 48_000, targetSampleRate: 16_000)
        let input48k = makeSineWave(frequencyHz: 440, amplitude: 0.5, sampleRate: 48_000, count: 4_800)
        let output16k = resampler.convert(monoSamples: input48k)
        #expect(output16k.count >= 1_500 && output16k.count <= 1_700)

        // 3. Microphone permission denial maps cleanly to calm HumanError
        let deniedSession = AVAudioSessionAdapter(permissionChecker: { false })
        do {
            _ = try await deniedSession.configureAndActivate(AudioSessionConfiguration())
            Issue.record("Expected microphone permission denied error")
        } catch {
            let human = HumanError.present(anyError: error, locale: .zh)
            #expect(human.title == "需要开启麦克风权限")
            #expect(human.recoveryAction == .fixInput)
        }

        // 4. NotificationCenter interruption/route/reset observers + live transcript preview hook
        actor StubLiveTranscriber: LiveSpeechTranscriberProtocol {
            var handler: (@Sendable (String) -> Void)?
            func startTranscribing(
                sampleRate: Double,
                onPartialTranscript: @escaping @Sendable (String) -> Void
            ) async {
                handler = onPartialTranscript
            }
            func appendAudioSamples(_ samples: [Float], sampleRate: Double) async {
                if !samples.isEmpty {
                    handler?("正在讨论架构方案")
                }
            }
            func stopTranscribing() async {
                handler = nil
            }
        }

        let tempDir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: tempDir) }
        let center = NotificationCenter()
        let engine = VoiceCaptureEngine(
            config: VoiceCaptureConfig(sampleRate: 16_000, segmentDurationSeconds: 2.0),
            serverID: "srv_notif",
            sessionConfigurator: MockAudioSessionConfigurator(),
            audioInput: MockVoiceProcessingInput(),
            segmentStore: AtomicSegmentStore(baseDirectory: tempDir),
            uploadQueue: OfflineSegmentUploadQueue(directory: tempDir),
            syncClient: MockCaptureSyncClient(),
            liveTranscriber: StubLiveTranscriber(),
            notificationCenter: center
        )

        _ = try await engine.startSession(endpoint: nil, deviceID: "ios-notif")
        _ = try await engine.ingestAudioBuffer(makeSineWave(count: 1_600))
        try? await Task.sleep(for: .milliseconds(30))
        #expect(await engine.snapshot().liveTranscriptPreview == "正在讨论架构方案")

        center.post(
            name: SystemAudioNotifications.interruptionName,
            object: nil,
            userInfo: [SystemAudioNotifications.interruptionTypeKey: "began"]
        )
        try? await Task.sleep(for: .milliseconds(50))
        #expect(await engine.snapshot().state == .interrupted)

        center.post(
            name: SystemAudioNotifications.interruptionName,
            object: nil,
            userInfo: [
                SystemAudioNotifications.interruptionTypeKey: "ended",
                SystemAudioNotifications.interruptionShouldResumeKey: true,
            ]
        )
        try? await Task.sleep(for: .milliseconds(50))
        #expect(await engine.snapshot().state == .recording)

        await engine.abortAndPurgeStorage()
    }
}

@Suite("Layer 6 Step 2 Control-Plane Sync Client Wire Parity", .serialized)
struct CaptureSessionSyncClientTests {
    @Test("Encodes and decodes all 5 Step 2 endpoints matching FDBase flat Huma JSON contract")
    func step2WireContractRoundTrip() async throws {
        let vault = InMemoryCredentialVault()
        try await vault.saveBearerToken("fdb_test_token_123", for: "srv_live")
        let client = CaptureSessionSyncClient(
            session: makeStubURLSession(),
            credentialVault: vault
        )
        let endpoint = ServerEndpoint(serverID: "srv_live", baseURL: "https://box.example.com")

        StubCaptureURLProtocol.state.reset { req in
            switch (req.method, req.path) {
            case ("POST", "/api/v1/ext/routes/workspace-meetings/capture-sessions"):
                return (
                    201,
                    "application/json",
                    Data("""
                    {
                      "id": "cs_01",
                      "org_id": "org_1",
                      "space_id": "sp_personal",
                      "space_slug": "personal-demo",
                      "user_id": "usr_1",
                      "device_id": "ios-dev-1",
                      "source_type": "mobile_ios",
                      "channel_layout": "mono",
                      "started_at": "2026-12-25T10:00:00Z",
                      "status": "recording",
                      "is_primary": true,
                      "quality_score": 85.0
                    }
                    """.utf8)
                )

            case ("POST", "/api/v1/spaces/personal-demo/files/scoped-ticket"):
                return (
                    200,
                    "application/json",
                    Data("""
                    {
                      "ticket": "fdft_v1.test_payload.test_sig",
                      "mode": "write",
                      "space_slug": "personal-demo",
                      "rel_path": ".meetings/captures/cs_01/seg_00001.wav",
                      "plugin_id": "workspace-meetings",
                      "stream_url": "/api/v1/ext/vfs-stream/fdft_v1.test_payload.test_sig"
                    }
                    """.utf8)
                )

            case ("PUT", "/api/v1/ext/vfs-stream/fdft_v1.test_payload.test_sig"):
                return (
                    200,
                    "application/json",
                    Data("""
                    {
                      "vfs_file_id": "vfs_wav_01",
                      "rel_path": ".meetings/captures/cs_01/seg_00001.wav",
                      "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                      "size_bytes": 128,
                      "mime_type": "audio/wav"
                    }
                    """.utf8)
                )

            case ("POST", "/api/v1/ext/routes/workspace-meetings/capture-sessions/cs_01/segments"):
                return (
                    201,
                    "application/json",
                    Data("""
                    {
                      "id": "seg_01",
                      "session_id": "cs_01",
                      "org_id": "org_1",
                      "seq_no": 1,
                      "start_ms": 0,
                      "end_ms": 30000,
                      "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                      "audio_fingerprint": "env32:v1:0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0",
                      "vfs_file_id": "vfs_wav_01",
                      "duration_ms": 30000,
                      "size_bytes": 960044,
                      "dedup_status": "dup_exact",
                      "duplicate_of_segment_id": "seg_00",
                      "is_duplicate": true
                    }
                    """.utf8)
                )

            case ("POST", "/api/v1/ext/routes/workspace-meetings/capture-sessions/cs_01/finalize"):
                return (
                    200,
                    "application/json",
                    Data("""
                    {
                      "id": "cs_01",
                      "source_type": "mobile_ios",
                      "channel_layout": "mono",
                      "status": "finalized",
                      "meeting_id": "mtg_01",
                      "dedup_group_id": "dg_01",
                      "primary_session_id": "cs_01",
                      "is_primary": true,
                      "transcription_enqueued": true,
                      "dedup_decision": "primary",
                      "fingerprint_similarity": 0.96,
                      "merged_session_ids": ["cs_01", "cs_02"]
                    }
                    """.utf8)
                )

            case ("GET", "/api/v1/ext/routes/workspace-meetings/capture-sessions/cs_01"):
                return (
                    200,
                    "application/json",
                    Data("""
                    {
                      "id": "cs_01",
                      "source_type": "mobile_ios",
                      "channel_layout": "mono",
                      "status": "finalized",
                      "segments": [
                        {
                          "id": "seg_01",
                          "seq_no": 1,
                          "start_ms": 0,
                          "end_ms": 30000,
                          "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                          "dedup_status": "unique",
                          "is_duplicate": false
                        }
                      ]
                    }
                    """.utf8)
                )

            case ("POST", "/api/v1/ext/routes/workspace-meetings/meetings/mtg_01/promote"):
                return (
                    201,
                    "application/json",
                    Data("""
                    {
                      "id": "mtg_team_99",
                      "space_id": "sp_team",
                      "space_slug": "engineering",
                      "title": "Design Review",
                      "status": "ready",
                      "promoted_from_meeting_id": "mtg_01",
                      "promoted_by": "usr_1",
                      "promoted_at": "2026-12-25T10:35:00Z",
                      "capture_session_id": "cs_01"
                    }
                    """.utf8)
                )

            default:
                return (404, "application/problem+json", Data("{\"status\":404,\"title\":\"Not Found\"}".utf8))
            }
        }

        // 1. Create capture session
        let created = try await client.createCaptureSession(
            endpoint: endpoint,
            request: CreateCaptureSessionRequest(
                spaceSlug: "personal-demo",
                deviceID: "ios-dev-1",
                sourceType: .mobileIOS,
                channelLayout: .mono,
                startedAt: "2026-12-25T10:00:00Z"
            )
        )
        #expect(created.id == "cs_01")
        #expect(created.sourceType == "mobile_ios")
        #expect(created.channelLayout == "mono")

        // 2. Upload WAV binary stream via VFS scoped ticket, then register segment
        let vfsFileID = try await client.uploadSegmentAudioToVFS(
            endpoint: endpoint,
            spaceSlug: created.spaceSlug,
            sessionID: created.id,
            fileName: "seg_00001.wav",
            sha256: String(repeating: "a", count: 64),
            wavData: Data([0x52, 0x49, 0x46, 0x46])
        )
        #expect(vfsFileID == "vfs_wav_01")

        let seg = try await client.uploadSegment(
            endpoint: endpoint,
            sessionID: created.id,
            request: UploadCaptureSegmentRequest(
                seqNo: 1,
                startMs: 0,
                endMs: 30_000,
                sha256: String(repeating: "a", count: 64),
                audioFingerprint: AudioFingerprint.zeroFingerprint,
                vfsFileID: vfsFileID,
                durationMs: 30_000,
                sizeBytes: 960_044
            )
        )
        #expect(seg.dedupStatus == "dup_exact")
        #expect(seg.duplicateOfSegmentID == "seg_00")
        #expect(seg.vfsFileID == "vfs_wav_01")
        #expect(seg.isDuplicate)

        // 3. Finalize session
        let finalized = try await client.finalizeCaptureSession(
            endpoint: endpoint,
            sessionID: created.id,
            request: FinalizeCaptureSessionRequest(
                endedAt: "2026-12-25T10:30:00Z",
                audioFingerprint: AudioFingerprint.zeroFingerprint,
                qualityScore: 85.0,
                totalSegments: 1,
                totalDurationMs: 30_000
            )
        )
        #expect(finalized.meetingID == "mtg_01")
        #expect(finalized.dedupGroupID == "dg_01")
        #expect(finalized.primarySessionID == "cs_01")
        #expect(finalized.transcriptionEnqueued == true)
        #expect(finalized.mergedSessionIDs == ["cs_01", "cs_02"])

        // 4. Fetch session detail
        let fetched = try await client.fetchCaptureSession(endpoint: endpoint, sessionID: created.id)
        #expect(fetched.segments?.count == 1)

        // 5. Explicit promote with strip_raw_audio, redact_speakers, include_voiceprint_matches
        let promoted = try await client.promoteMeeting(
            endpoint: endpoint,
            meetingID: "mtg_01",
            request: PromoteMeetingRequest(
                targetSpaceID: "sp_team",
                targetSpaceSlug: "engineering",
                stripRawAudio: true,
                redactSpeakers: true,
                includeVoiceprintMatches: false,
                note: "Shared after review"
            )
        )
        #expect(promoted.id == "mtg_team_99")
        #expect(promoted.promotedFromMeetingID == "mtg_01")
        #expect(promoted.spaceSlug == "engineering")

        // Verify exact outgoing wire payloads & headers
        let recorded = StubCaptureURLProtocol.state.snapshot()
        #expect(recorded.count == 7)
        #expect(recorded[0].authorization == "Bearer fdb_test_token_123")
        #expect(recorded[0].origin == "https://box.example.com")

        let createJSON = try JSONDecoder().decode([String: AnyJSONValue].self, from: recorded[0].body)
        #expect(createJSON["source_type"]?.stringValue == "mobile_ios")
        #expect(createJSON["channel_layout"]?.stringValue == "mono")
        #expect(createJSON["device_id"]?.stringValue == "ios-dev-1")

        // recorded[1] = POST scoped-ticket, recorded[2] = PUT vfs-stream, recorded[3] = POST segments
        #expect(recorded[2].method == "PUT")
        #expect(recorded[2].body == Data([0x52, 0x49, 0x46, 0x46]))

        let segmentJSON = try JSONDecoder().decode([String: AnyJSONValue].self, from: recorded[3].body)
        #expect(segmentJSON["seq_no"]?.intValue == 1)
        #expect(segmentJSON["start_ms"]?.intValue == 0)
        #expect(segmentJSON["end_ms"]?.intValue == 30_000)
        #expect(segmentJSON["sha256"]?.stringValue?.count == 64)
        #expect(segmentJSON["vfs_file_id"]?.stringValue == "vfs_wav_01")
        #expect(segmentJSON["audio_fingerprint"]?.stringValue == AudioFingerprint.zeroFingerprint)

        let promoteJSON = try JSONDecoder().decode([String: AnyJSONValue].self, from: recorded[6].body)
        #expect(promoteJSON["target_space_id"]?.stringValue == "sp_team")
        #expect(promoteJSON["target_space_slug"]?.stringValue == "engineering")
        #expect(promoteJSON["strip_raw_audio"]?.boolValue == true)
        #expect(promoteJSON["redact_speakers"]?.boolValue == true)
        #expect(promoteJSON["include_voiceprint_matches"]?.boolValue == false)

        // Verify path-traversal rejection on sessionID / meetingID locally before network
        await #expect(throws: FDBAppError.self) {
            _ = try await client.fetchCaptureSession(endpoint: endpoint, sessionID: "../admin")
        }
        await #expect(throws: FDBAppError.self) {
            _ = try await client.fetchCaptureSession(endpoint: endpoint, sessionID: "cs%2f01")
        }
    }

    @Test("Explicit promotion rejects empty target space locally without hitting network")
    func promoteRejectsMissingTargetSpace() async {
        let client = CaptureSessionSyncClient(session: makeStubURLSession())
        let endpoint = ServerEndpoint(serverID: "srv_1", baseURL: "https://box.example.com")

        do {
            _ = try await client.promoteMeeting(
                endpoint: endpoint,
                meetingID: "mtg_01",
                request: PromoteMeetingRequest(
                    targetSpaceID: nil,
                    targetSpaceSlug: "   ",
                    stripRawAudio: true,
                    redactSpeakers: false
                )
            )
            Issue.record("Expected validation_failed error when target space is missing")
        } catch let appErr as FDBAppError {
            if case let .problem(problem) = appErr {
                #expect(problem.status == 422)
                #expect(problem.code == "validation_failed")
            } else {
                Issue.record("Expected ProblemDetail error, got \(appErr)")
            }
        } catch {
            Issue.record("Unexpected error type: \(error)")
        }
    }

    @Test("teardownHardwareEngine resamples residual 48kHz SPSC tail frames to 16kHz before delivering")
    func teardownHardwareEngineResamplesResidualTailFrames() async throws {
        actor FrameSink {
            var chunks: [[Float]] = []
            func append(_ frames: [Float]) {
                chunks.append(frames)
            }
            func allSamples() -> [Float] {
                chunks.flatMap { $0 }
            }
        }

        let sink = FrameSink()
        let adapter = AVAudioEngineVoiceProcessingAdapter(enableHardwareEngine: false)
        await adapter.setCapturedFrameHandler { frames in
            await sink.append(frames)
        }
        _ = try await adapter.startCapture(
            sampleRate: 16_000,
            enableVoiceProcessing: true,
            mode: .voiceChat
        )

        // Stage 4,800 frames (100 ms at 48 kHz) of 440 Hz tone in the SPSC ring buffer
        let hwRate = 48_000.0
        let hwTail = (0..<4_800).map { i in
            Float(0.4 * sin(2.0 * Double.pi * 440.0 * Double(i) / hwRate))
        }
        await adapter.stageHardwareFramesForTesting(hwTail, hardwareSampleRate: hwRate)

        // stopCapture() invokes teardownHardwareEngine(), which MUST resample 4,800 @ 48kHz -> ~1,600 @ 16kHz
        await adapter.stopCapture()

        let delivered = await sink.allSamples()
        #expect(delivered.count >= 1_550 && delivered.count <= 1_650)
        let peak = delivered.map { abs($0) }.max() ?? 0
        #expect(peak > 0.15)
    }

    @Test("Actor reentrancy: abortAndPurgeStorage while flushPendingUploads is suspended mid-network never resurrects purged directory or manifest")
    func abortAndPurgeStorageDuringInFlightFlushNeverResurrectsDirectory() async throws {
        actor GatedFailingSyncClient: CaptureSessionSyncClientProtocol {
            private var createEntered = false
            private var releaseRequested = false
            private var createEnteredCont: CheckedContinuation<Void, Never>?
            private var releaseCont: CheckedContinuation<Void, Never>?

            func waitUntilCreateEntered() async {
                if createEntered { return }
                await withCheckedContinuation { cont in
                    createEnteredCont = cont
                }
            }

            func releaseWithNetworkFailure() {
                releaseRequested = true
                releaseCont?.resume()
                releaseCont = nil
            }

            func createCaptureSession(
                endpoint: ServerEndpoint,
                request: CreateCaptureSessionRequest
            ) async throws -> CaptureSessionDTO {
                createEntered = true
                createEnteredCont?.resume()
                createEnteredCont = nil
                if !releaseRequested {
                    await withCheckedContinuation { cont in
                        releaseCont = cont
                    }
                }
                throw FDBAppError.networkUnavailable(detail: "Simulated instant NXDOMAIN on CI")
            }

            func uploadSegment(
                endpoint: ServerEndpoint,
                sessionID: String,
                request: UploadCaptureSegmentRequest
            ) async throws -> CaptureAudioSegmentDTO {
                throw FDBAppError.networkUnavailable(detail: "unreachable")
            }

            func finalizeCaptureSession(
                endpoint: ServerEndpoint,
                sessionID: String,
                request: FinalizeCaptureSessionRequest
            ) async throws -> CaptureSessionDTO {
                throw FDBAppError.networkUnavailable(detail: "unreachable")
            }

            func fetchCaptureSession(endpoint: ServerEndpoint, sessionID: String) async throws -> CaptureSessionDTO {
                throw FDBAppError.networkUnavailable(detail: "unreachable")
            }

            func promoteMeeting(
                endpoint: ServerEndpoint,
                meetingID: String,
                request: PromoteMeetingRequest
            ) async throws -> PromotedMeetingDTO {
                throw FDBAppError.networkUnavailable(detail: "unreachable")
            }
        }

        let rootDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("fdbase_flush_purge_race_\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: rootDir) }

        let serverDir = AtomicSegmentStore.serverDirectory(for: "srv_race", rootDirectory: rootDir)
        let gatedSync = GatedFailingSyncClient()
        let engine = VoiceCaptureEngine(
            config: VoiceCaptureConfig(sampleRate: 16_000, segmentDurationSeconds: 1.0),
            serverID: "srv_race",
            sessionConfigurator: MockAudioSessionConfigurator(),
            audioInput: MockVoiceProcessingInput(),
            segmentStore: AtomicSegmentStore(baseDirectory: serverDir),
            uploadQueue: OfflineSegmentUploadQueue(directory: serverDir),
            syncClient: gatedSync
        )

        _ = try await engine.startSession(endpoint: nil, deviceID: "ios-race")
        let seg = try await engine.ingestAudioBuffer([Float](repeating: 0.25, count: 16_000))
        #expect(seg != nil)
        #expect(FileManager.default.fileExists(atPath: serverDir.path) == true)

        let endpoint = ServerEndpoint(serverID: "srv_race", baseURL: "https://nxdomain.example.com")
        let flushTask = Task {
            try await engine.flushPendingUploads(endpoint: endpoint)
        }

        // Wait until flushPendingUploads / uploadQueue.flush is suspended mid-HTTP request, then purge!
        await gatedSync.waitUntilCreateEntered()
        await engine.abortAndPurgeStorage(reason: "session_expired")
        #expect(FileManager.default.fileExists(atPath: serverDir.path) == false)

        // Release the failed HTTP request (just like instant CI NXDOMAIN) -> MUST NOT resurrect serverDir or manifest!
        await gatedSync.releaseWithNetworkFailure()
        _ = try? await flushTask.value

        #expect(FileManager.default.fileExists(atPath: serverDir.path) == false)
        #expect(await engine.snapshot().pendingUploadCount == 0)

        // Flushing an empty queue after purge MUST ALSO leave zero directories on disk
        _ = try await engine.flushPendingUploads(endpoint: endpoint)
        #expect(FileManager.default.fileExists(atPath: serverDir.path) == false)
    }
}
