import FDBAppShell
import FDBCore
import FDBNetworking
import FDBPersistence
import FDBSecurity
import FDBVoiceCapture
import Foundation
import Testing
import ToneUI

private actor TestMockAudioSession: AudioSessionConfiguring {
    private(set) var deactivateCount = 0

    func configureAndActivate(_ configuration: AudioSessionConfiguration) async throws -> AudioRouteDescriptor {
        .builtInDefault
    }

    func deactivate() async throws {
        deactivateCount += 1
    }

    func currentInputRoute() async -> AudioRouteDescriptor {
        .builtInDefault
    }

    func rebindPreferredInputRoute() async throws -> AudioRouteDescriptor {
        .builtInDefault
    }
}

private actor TestMockAudioInput: VoiceProcessingAudioInputProtocol {
    private(set) var isCapturing = false
    private(set) var stopCount = 0

    func startCapture(
        sampleRate: Double,
        enableVoiceProcessing: Bool,
        mode: AudioSessionModeChoice
    ) async throws -> VoiceProcessingCapabilities {
        isCapturing = true
        return VoiceProcessingCapabilities(
            hardwareAECEnabled: true,
            hardwareAGCEnabled: true,
            hardwareNSEnabled: true
        )
    }

    func pauseCapture() async {}

    func resumeCapture() async throws {}

    func rebindInputRoute(_ route: AudioRouteDescriptor) async throws {}

    func stopCapture() async {
        isCapturing = false
        stopCount += 1
    }
}

@Suite("FDBAppShell VoiceCapture Tone Bridge & Security Hardening")
struct VoiceCaptureBridgeTests {
    @Test("Maps VoiceCaptureSnapshot and ToneMeetingPromotionDraft cleanly across layer boundaries")
    func mapsSnapshotAndPromotionDraft() {
        let snapshot = VoiceCaptureSnapshot(
            state: .interrupted,
            localSessionID: "cap-1",
            remoteSessionID: "cs_1",
            elapsedMs: 65_400,
            sealedSegmentCount: 2,
            pendingUploadCount: 1,
            currentRoute: AudioRouteDescriptor(uid: "bt-1", name: "BT", kind: .bluetoothHFP),
            interruptionCount: 1,
            isVoiceDetected: false
        )
        let model = VoiceCaptureToneBridge.statusBarModel(from: snapshot)
        #expect(model.phase == .interrupted)
        #expect(model.elapsedSeconds == 65)
        #expect(model.formattedElapsedTime == "01:05")
        #expect(model.routeLabel == "蓝牙耳机")
        #expect(model.pendingUploadCount == 1)
        #expect(model.canResume)

        let spaces = [
            TonePromotionSpaceOption(id: "sp_team", slug: "engineering", name: "研发团队"),
        ]
        let emptyDraft = ToneMeetingPromotionDraft()
        #expect(VoiceCaptureToneBridge.promotionRequest(from: emptyDraft, spaces: spaces) == nil)

        let readyDraft = ToneMeetingPromotionDraft(
            selectedSpaceID: "sp_team",
            stripRawAudio: true,
            redactSpeakers: true,
            includeVoiceprintMatches: false,
            note: "  已审阅  "
        )
        let req = VoiceCaptureToneBridge.promotionRequest(from: readyDraft, spaces: spaces)
        #expect(req?.targetSpaceID == "sp_team")
        #expect(req?.targetSpaceSlug == "engineering")
        #expect(req?.stripRawAudio == true)
        #expect(req?.redactSpeakers == true)
        #expect(req?.includeVoiceprintMatches == false)
        #expect(req?.note == "已审阅")

        // Verify preferredCaptureSpace selects real UUID active space and falls back to personal UUID space
        let personalUUID = "11111111-1111-4111-8111-111111111111"
        let teamUUID = "22222222-2222-4222-8222-222222222222"
        let personalSpace = SpaceSummary(id: personalUUID, slug: "personal-demo", name: "个人空间", fileCount: 0)
        let teamSpace = SpaceSummary(id: teamUUID, slug: "engineering", name: "研发团队", fileCount: 0)
        #expect(
            VoiceCaptureToneBridge.preferredCaptureSpace(
                activeSpace: teamSpace,
                availableSpaces: [personalSpace, teamSpace]
            )?.id == teamUUID
        )
        #expect(
            VoiceCaptureToneBridge.preferredCaptureSpace(
                activeSpace: nil,
                availableSpaces: [teamSpace, personalSpace]
            )?.id == personalUUID
        )
    }

    @MainActor
    @Test("VoiceCaptureShellController forwards active space UUID into VoiceCaptureEngine createCaptureSession")
    func shellControllerForwardsRealSpaceUUIDOnStartRecording() async throws {
        actor RecordingCaptureSyncClient: CaptureSessionSyncClientProtocol {
            var lastCreateRequest: CreateCaptureSessionRequest?
            func createCaptureSession(endpoint: ServerEndpoint, request: CreateCaptureSessionRequest) async throws -> CaptureSessionDTO {
                lastCreateRequest = request
                return CaptureSessionDTO(id: "mtg_shell_01", spaceID: request.spaceID, spaceSlug: request.spaceSlug, status: "in_progress")
            }
            func uploadSegment(endpoint: ServerEndpoint, sessionID: String, request: UploadCaptureSegmentRequest) async throws -> CaptureAudioSegmentDTO {
                CaptureAudioSegmentDTO(id: "seg_1", sessionID: sessionID, seqNo: request.seqNo)
            }
            func finalizeCaptureSession(endpoint: ServerEndpoint, sessionID: String, request: FinalizeCaptureSessionRequest) async throws -> CaptureSessionDTO {
                CaptureSessionDTO(id: sessionID, status: "completed", meetingID: sessionID)
            }
            func fetchCaptureSession(endpoint: ServerEndpoint, sessionID: String) async throws -> CaptureSessionDTO {
                CaptureSessionDTO(id: sessionID, status: "in_progress")
            }
            func promoteMeeting(endpoint: ServerEndpoint, meetingID: String, request: PromoteMeetingRequest) async throws -> PromotedMeetingDTO {
                PromotedMeetingDTO(id: "mtg_p", status: "completed", promotedFromMeetingID: meetingID)
            }
            func capturedCreateRequest() -> CreateCaptureSessionRequest? { lastCreateRequest }
        }

        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let pinning = SPKIPinningDelegate(credentialVault: vault)
        let lifecycle = SSELifecycleController(isForeground: true)
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("fdbase_shell_space_uuid_\(UUID().uuidString)", isDirectory: true)
        let cache = SQLiteOfflineCacheStore(baseDirectory: tempDir.appendingPathComponent("cache", isDirectory: true))
        defer { Task { await cache.closeAll() }; try? FileManager.default.removeItem(at: tempDir) }

        let recordingSync = RecordingCaptureSyncClient()
        let container = AppContainer(
            credentialVault: vault,
            spkiPinningDelegate: pinning,
            oidcAuthenticator: OIDCAuthenticator(allowDebugLoopbackHTTP: true),
            biometricAuth: BiometricAuthHelper(),
            logger: SafeLogger(),
            sseLifecycleController: lifecycle,
            apiClient: URLSessionFDBAPIClient(credentialVault: vault, pinningDelegate: pinning),
            sseClient: URLSessionSSEClient(credentialVault: vault, pinningDelegate: pinning, lifecycleController: lifecycle),
            offlineCacheStore: cache,
            themePreferenceStore: UserDefaultsThemePreferenceStore(suiteName: "com.fdbase.tests.\(UUID().uuidString)"),
            voiceCaptureBaseDirectory: tempDir.appendingPathComponent("voice", isDirectory: true)
        )
        let server = ServerProfile(id: "srv_uuid", name: "工作区", baseURL: "https://box.example.com", isActive: true)
        let engineDir = tempDir.appendingPathComponent("voice/srv_uuid", isDirectory: true)
        let engine = VoiceCaptureEngine(
            config: VoiceCaptureConfig(sampleRate: 16_000, segmentDurationSeconds: 1.0),
            serverID: server.id,
            sessionConfigurator: TestMockAudioSession(),
            audioInput: TestMockAudioInput(),
            segmentStore: AtomicSegmentStore(baseDirectory: engineDir),
            uploadQueue: OfflineSegmentUploadQueue(directory: engineDir),
            syncClient: recordingSync
        )
        container.registerVoiceCaptureEngine(engine, for: server.id)

        let spaceUUID = "44444444-4444-4444-8444-444444444444"
        let controller = VoiceCaptureShellController()
        await controller.startRecording(
            server: server,
            preferredSpaceID: spaceUUID,
            preferredSpaceSlug: "personal-demo",
            using: container
        )

        let createReq = await recordingSync.capturedCreateRequest()
        #expect(createReq?.spaceID == spaceUUID)
        #expect(createReq?.spaceSlug == "personal-demo")
        controller.stopPolling()
        await engine.abortAndPurgeStorage()
    }

    @MainActor
    @Test("AppContainer wires SPKIPinningDelegate into CaptureSessionSyncClient")
    func containerWiresSPKIPinningIntoCaptureSyncClient() {
        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let pinning = SPKIPinningDelegate(credentialVault: vault)
        let lifecycle = SSELifecycleController(isForeground: true)
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("fdbase_pin_test_\(UUID().uuidString)", isDirectory: true)
        let cache = SQLiteOfflineCacheStore(baseDirectory: tempDir)
        defer {
            Task { await cache.closeAll() }
            try? FileManager.default.removeItem(at: tempDir)
        }

        let container = AppContainer(
            credentialVault: vault,
            spkiPinningDelegate: pinning,
            oidcAuthenticator: OIDCAuthenticator(allowDebugLoopbackHTTP: true),
            biometricAuth: BiometricAuthHelper(),
            logger: SafeLogger(),
            sseLifecycleController: lifecycle,
            apiClient: URLSessionFDBAPIClient(credentialVault: vault, pinningDelegate: pinning),
            sseClient: URLSessionSSEClient(credentialVault: vault, pinningDelegate: pinning, lifecycleController: lifecycle),
            offlineCacheStore: cache,
            themePreferenceStore: UserDefaultsThemePreferenceStore(suiteName: "com.fdbase.tests.\(UUID().uuidString)"),
            voiceCaptureBaseDirectory: tempDir.appendingPathComponent("voice", isDirectory: true)
        )

        let syncClient = container.captureSyncClient as? CaptureSessionSyncClient
        #expect(syncClient != nil)
        #expect((syncClient?.pinnedURLSessionDelegate as AnyObject?) === pinning)
    }

    @MainActor
    @Test("Logout, session expiration, and server switch abort live capture and isolate/purge per-server WAV storage")
    func logoutAndSessionExpiredAbortCaptureAndPurgePerServerStorage() async throws {
        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let pinning = SPKIPinningDelegate(credentialVault: vault)
        let lifecycle = SSELifecycleController(isForeground: true)
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("fdbase_voice_purge_\(UUID().uuidString)", isDirectory: true)
        let voiceBaseDir = tempDir.appendingPathComponent("voice", isDirectory: true)
        let cache = SQLiteOfflineCacheStore(baseDirectory: tempDir.appendingPathComponent("cache", isDirectory: true))
        defer {
            Task { await cache.closeAll() }
            try? FileManager.default.removeItem(at: tempDir)
        }

        let container = AppContainer(
            credentialVault: vault,
            spkiPinningDelegate: pinning,
            oidcAuthenticator: OIDCAuthenticator(allowDebugLoopbackHTTP: true),
            biometricAuth: BiometricAuthHelper(),
            logger: SafeLogger(),
            sseLifecycleController: lifecycle,
            apiClient: URLSessionFDBAPIClient(credentialVault: vault, pinningDelegate: pinning),
            sseClient: URLSessionSSEClient(credentialVault: vault, pinningDelegate: pinning, lifecycleController: lifecycle),
            offlineCacheStore: cache,
            themePreferenceStore: UserDefaultsThemePreferenceStore(suiteName: "com.fdbase.tests.\(UUID().uuidString)"),
            voiceCaptureBaseDirectory: voiceBaseDir
        )

        let serverA = ServerProfile(id: "srv_a", name: "工作区 A", baseURL: "https://a.example.com", isActive: true)
        let serverB = ServerProfile(id: "srv_b", name: "工作区 B", baseURL: "https://b.example.com", isActive: false)
        try await cache.upsertServerProfile(serverA)
        try await cache.upsertServerProfile(serverB)
        try await vault.saveCredentials(ServerCredentials(bearerToken: "tok_a"), for: serverA.id)
        try await vault.saveCredentials(ServerCredentials(bearerToken: "tok_b"), for: serverB.id)

        let dirA = AtomicSegmentStore.serverDirectory(for: serverA.id, rootDirectory: voiceBaseDir)
        let dirB = AtomicSegmentStore.serverDirectory(for: serverB.id, rootDirectory: voiceBaseDir)
        #expect(dirA.path != dirB.path)

        let mockInputA = TestMockAudioInput()
        let mockSessionA = TestMockAudioSession()
        let engineA = VoiceCaptureEngine(
            config: VoiceCaptureConfig(sampleRate: 16_000, segmentDurationSeconds: 1.0),
            sessionConfigurator: mockSessionA,
            audioInput: mockInputA,
            segmentStore: AtomicSegmentStore(baseDirectory: dirA),
            uploadQueue: OfflineSegmentUploadQueue(directory: dirA),
            syncClient: container.captureSyncClient
        )
        container.registerVoiceCaptureEngine(engineA, for: serverA.id)

        let mockInputB = TestMockAudioInput()
        let mockSessionB = TestMockAudioSession()
        let engineB = VoiceCaptureEngine(
            config: VoiceCaptureConfig(sampleRate: 16_000, segmentDurationSeconds: 1.0),
            sessionConfigurator: mockSessionB,
            audioInput: mockInputB,
            segmentStore: AtomicSegmentStore(baseDirectory: dirB),
            uploadQueue: OfflineSegmentUploadQueue(directory: dirB),
            syncClient: container.captureSyncClient
        )
        container.registerVoiceCaptureEngine(engineB, for: serverB.id)

        // Start recording on server A & persist 1 segment to server A's isolated directory
        let speechFrame = [Float](repeating: 0.25, count: 16_000)
        _ = try await engineA.startSession(endpoint: nil, deviceID: "ios-a")
        let segA = try await engineA.ingestAudioBuffer(speechFrame)
        #expect(segA != nil)
        #expect(FileManager.default.fileExists(atPath: dirA.path))

        // Start recording on server B & persist 1 segment to server B's isolated directory
        _ = try await engineB.startSession(endpoint: nil, deviceID: "ios-b")
        let segB = try await engineB.ingestAudioBuffer(speechFrame)
        #expect(segB != nil)
        #expect(FileManager.default.fileExists(atPath: dirB.path))

        let router = FDBAppShellRouter()
        router.activeServer = serverA

        // 1. Server switch A -> B aborts live mic on A while keeping A's isolated storage intact
        await router.handleServerSwitched(serverB, using: container)
        #expect(await engineA.snapshot().state == .idle)
        #expect(await mockInputA.isCapturing == false)
        #expect(FileManager.default.fileExists(atPath: dirA.path))

        // 2. Session expired on B MUST abort live mic on B and physically wipe B's directory, leaving A untouched
        await router.handleSessionExpired(using: container)
        #expect(await engineB.snapshot().state == .idle)
        #expect(await mockInputB.isCapturing == false)
        #expect(FileManager.default.fileExists(atPath: dirB.path) == false)
        // Late PCM frame after abort MUST be ignored and MUST NOT recreate B's directory
        #expect(try await engineB.ingestAudioBuffer(speechFrame) == nil)
        #expect(FileManager.default.fileExists(atPath: dirB.path) == false)
        #expect(FileManager.default.fileExists(atPath: dirA.path) == true)

        // 3. Restart capture on A, then full logout on A MUST abort live mic & wipe A's directory completely
        router.activeServer = serverA
        _ = try await engineA.startSession(endpoint: nil, deviceID: "ios-a")
        _ = try await engineA.ingestAudioBuffer(speechFrame)
        await router.handleLoggedOut(using: container)
        #expect(await engineA.snapshot().state == .idle)
        #expect(await mockInputA.isCapturing == false)
        #expect(FileManager.default.fileExists(atPath: dirA.path) == false)
    }

    @Test("Actor reentrancy: abortAndPurgeStorage during suspended startSession and concurrent ingestAudioBuffer leaves zero files")
    func reentrantAbortDuringStartAndSealLeavesZeroFiles() async throws {
        actor GatedStartAudioInput: VoiceProcessingAudioInputProtocol {
            private(set) var isCapturing = false
            private(set) var stopCount = 0
            private var startEnteredContinuation: CheckedContinuation<Void, Never>?
            private var releaseStartContinuation: CheckedContinuation<Void, Never>?
            private var startEntered = false
            private var releaseRequested = false

            func waitUntilStartEntered() async {
                if startEntered { return }
                await withCheckedContinuation { cont in
                    startEnteredContinuation = cont
                }
            }

            func releaseStart() {
                releaseRequested = true
                releaseStartContinuation?.resume()
                releaseStartContinuation = nil
            }

            func startCapture(
                sampleRate: Double,
                enableVoiceProcessing: Bool,
                mode: AudioSessionModeChoice
            ) async throws -> VoiceProcessingCapabilities {
                startEntered = true
                startEnteredContinuation?.resume()
                startEnteredContinuation = nil
                if !releaseRequested {
                    await withCheckedContinuation { cont in
                        releaseStartContinuation = cont
                    }
                }
                isCapturing = true
                return VoiceProcessingCapabilities(hardwareAECEnabled: true)
            }

            func pauseCapture() async {}
            func resumeCapture() async throws {}
            func rebindInputRoute(_ route: AudioRouteDescriptor) async throws {}

            func stopCapture() async {
                isCapturing = false
                stopCount += 1
            }
        }

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("fdbase_reentrancy_\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        // Case 1: abortCapture while startSession is suspended inside audioInput.startCapture()
        let gatedInput = GatedStartAudioInput()
        let gatedSession = TestMockAudioSession()
        let startRaceEngine = VoiceCaptureEngine(
            config: VoiceCaptureConfig(sampleRate: 16_000, segmentDurationSeconds: 1.0),
            sessionConfigurator: gatedSession,
            audioInput: gatedInput,
            segmentStore: AtomicSegmentStore(baseDirectory: tempDir.appendingPathComponent("start_race", isDirectory: true)),
            uploadQueue: OfflineSegmentUploadQueue(directory: tempDir.appendingPathComponent("start_race", isDirectory: true))
        )

        let startTask = Task {
            try await startRaceEngine.startSession(endpoint: nil, deviceID: "ios-start-race")
        }
        await gatedInput.waitUntilStartEntered()
        let abortTask = Task {
            await startRaceEngine.abortAndPurgeStorage(reason: "logout_during_start")
        }
        await Task.yield()
        await gatedInput.releaseStart()
        _ = try await startTask.value
        await abortTask.value

        #expect(await startRaceEngine.snapshot().state == .idle)
        #expect(await gatedInput.isCapturing == false)
        #expect(await gatedInput.stopCount >= 1)

        // Case 2: concurrent ingestAudioBuffer (sealing WAV + enqueue) racing with abortAndPurgeStorage
        let sealDir = tempDir.appendingPathComponent("seal_race", isDirectory: true)
        let sealInput = TestMockAudioInput()
        let sealEngine = VoiceCaptureEngine(
            config: VoiceCaptureConfig(sampleRate: 16_000, segmentDurationSeconds: 1.0),
            sessionConfigurator: TestMockAudioSession(),
            audioInput: sealInput,
            segmentStore: AtomicSegmentStore(baseDirectory: sealDir),
            uploadQueue: OfflineSegmentUploadQueue(directory: sealDir)
        )
        let frame = [Float](repeating: 0.3, count: 16_000)

        for _ in 0..<8 {
            _ = try await sealEngine.startSession(endpoint: nil, deviceID: "ios-seal-race")
            async let ingest1 = sealEngine.ingestAudioBuffer(frame)
            async let ingest2 = sealEngine.ingestAudioBuffer(frame)
            async let purge: Void = sealEngine.abortAndPurgeStorage(reason: "logout_during_seal")
            _ = try? await ingest1
            _ = try? await ingest2
            _ = await purge

            let snap = await sealEngine.snapshot()
            #expect(snap.state == .idle)
            #expect(snap.pendingUploadCount == 0)
            let files = (try? FileManager.default.contentsOfDirectory(atPath: sealDir.path)) ?? []
            #expect(files.isEmpty, "Expected zero leftover WAV/manifest files after reentrant abortAndPurgeStorage, found \(files)")
        }
    }
}
