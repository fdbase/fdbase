import FDBCore
import Foundation
import os

/// Immutable runtime snapshot published by ``VoiceCaptureEngine`` for UI binding and testing.
public struct VoiceCaptureSnapshot: Sendable, Equatable, Hashable {
    public let state: CaptureSessionLifecycleState
    public let localSessionID: String?
    public let remoteSessionID: String?
    public let elapsedMs: Int64
    public let sealedSegmentCount: Int
    public let pendingUploadCount: Int
    public let currentRoute: AudioRouteDescriptor
    public let routeHistory: [AudioRouteTransition]
    public let interruptionCount: Int
    public let isVoiceDetected: Bool
    public let voiceProcessingCapabilities: VoiceProcessingCapabilities
    public let lastError: HumanError?
    public let liveTranscriptPreview: String?

    public init(
        state: CaptureSessionLifecycleState = .idle,
        localSessionID: String? = nil,
        remoteSessionID: String? = nil,
        elapsedMs: Int64 = 0,
        sealedSegmentCount: Int = 0,
        pendingUploadCount: Int = 0,
        currentRoute: AudioRouteDescriptor = .builtInDefault,
        routeHistory: [AudioRouteTransition] = [],
        interruptionCount: Int = 0,
        isVoiceDetected: Bool = false,
        voiceProcessingCapabilities: VoiceProcessingCapabilities = VoiceProcessingCapabilities(),
        lastError: HumanError? = nil,
        liveTranscriptPreview: String? = nil
    ) {
        self.state = state
        self.localSessionID = localSessionID
        self.remoteSessionID = remoteSessionID
        self.elapsedMs = elapsedMs
        self.sealedSegmentCount = sealedSegmentCount
        self.pendingUploadCount = pendingUploadCount
        self.currentRoute = currentRoute
        self.routeHistory = routeHistory
        self.interruptionCount = interruptionCount
        self.isVoiceDetected = isVoiceDetected
        self.voiceProcessingCapabilities = voiceProcessingCapabilities
        self.lastError = lastError
        self.liveTranscriptPreview = liveTranscriptPreview
    }
}

/// Result returned when finalizing a capture session.
public struct VoiceCaptureFinalizeResult: Sendable, Equatable, Hashable {
    public let localSessionID: String
    public let remoteSession: CaptureSessionDTO?
    public let sealedSegments: [PersistedAudioSegment]
    public let sessionAudioFingerprint: String
    public let queueFlushSummary: SegmentQueueFlushSummary?
    public let remainingPendingUploads: Int

    public init(
        localSessionID: String,
        remoteSession: CaptureSessionDTO?,
        sealedSegments: [PersistedAudioSegment],
        sessionAudioFingerprint: String,
        queueFlushSummary: SegmentQueueFlushSummary?,
        remainingPendingUploads: Int
    ) {
        self.localSessionID = localSessionID
        self.remoteSession = remoteSession
        self.sealedSegments = sealedSegments
        self.sessionAudioFingerprint = sessionAudioFingerprint
        self.queueFlushSummary = queueFlushSummary
        self.remainingPendingUploads = remainingPendingUploads
    }
}

/// 6-Layer Pure-Native Anti-Interference Voice Capture Engine (ADR-0011 Step 2):
/// 1. `AudioSessionConfiguring` + lifecycle state machine (`idle`/`recording`/`interrupted`/`reconnecting`/`finalizing`/`error`)
/// 2. System interruption auto-seal & seamless resume without audio loss
/// 3. Audio route hot-swap (Bluetooth / wired mic) with metadata logging & zero session reset
/// 4. Hardware VoiceProcessingIO (AEC/AGC/NS) + pure-Swift lightweight VAD & `env32:v1` fingerprint
/// 5. 30s–60s atomic rolling segment persistence + `SHA-256` + crash-safe offline upload retry queue
/// 6. Step 2 control-plane sync (`capture-sessions`, `segments`, `finalize`) & explicit `promote` gate
public actor VoiceCaptureEngine {
    public let config: VoiceCaptureConfig

    private let sessionConfigurator: any AudioSessionConfiguring
    private let audioInput: any VoiceProcessingAudioInputProtocol
    private let segmentStore: AtomicSegmentStore
    private let uploadQueue: OfflineSegmentUploadQueue
    private let syncClient: any CaptureSessionSyncClientProtocol
    private let liveTranscriber: (any LiveSpeechTranscriberProtocol)?
    private let notificationCenter: NotificationCenter
    private let scopedServerID: String?
    private let nowEpochMs: @Sendable () -> Int64
    private let idGenerator: @Sendable () -> String

    private var stateMachine = CaptureSessionStateMachine()
    private var vad: LightweightVAD
    // safety-audit: NotificationCenter block observer tokens are exclusively mutated and drained inside OSAllocatedUnfairLock so nonisolated deinit can always deregister them.
    private final class ObserverTokenBox: @unchecked Sendable {
        var tokens: [any NSObjectProtocol]
        init(tokens: [any NSObjectProtocol] = []) {
            self.tokens = tokens
        }
    }

    /// Monotonic generation token incremented on every new capture start or abort,
    /// eliminating actor-reentrancy races across `await` suspension points.
    private var captureGeneration: UInt64 = 0
    private let observerTokenLock = OSAllocatedUnfairLock<ObserverTokenBox>(initialState: ObserverTokenBox())

    private var activeEndpoint: ServerEndpoint?
    private var activeSpaceID: String?
    private var activeSpaceSlug: String?
    private var activeDeviceID: String = "ios-device"
    private var activeTitle: String?
    private var localSessionID: String?
    private var remoteSessionID: String?
    private var sessionStartedAtISO: String?
    private var liveTranscriptPreview: String?

    private var currentRoute: AudioRouteDescriptor = .builtInDefault
    private var routeHistory: [AudioRouteTransition] = []
    private var voiceProcessingCapabilities = VoiceProcessingCapabilities()
    private var interruptionCount: Int = 0
    private var isVoiceDetected: Bool = false
    private var lastError: HumanError?

    private var activeSamplesBuffer: [Float] = []
    private var activeSegmentStartMs: Int64 = 0
    private var activeSegmentSpeechFrames: Int = 0
    private var activeSegmentTotalFrames: Int = 0
    private var totalCapturedSamples: Int64 = 0
    private var nextSeqNo: Int = 1
    private var sealedSegments: [PersistedAudioSegment] = []
    /// Compact downsampled energy trace across the whole session for session-level `env32:v1`.
    private var sessionEnergyEnvelopeSamples: [Float] = []

    public init(
        config: VoiceCaptureConfig = .production(),
        serverID: String? = nil,
        sessionConfigurator: any AudioSessionConfiguring = AVAudioSessionAdapter(),
        audioInput: any VoiceProcessingAudioInputProtocol = AVAudioEngineVoiceProcessingAdapter(),
        segmentStore: AtomicSegmentStore? = nil,
        uploadQueue: OfflineSegmentUploadQueue? = nil,
        syncClient: any CaptureSessionSyncClientProtocol = CaptureSessionSyncClient(),
        liveTranscriber: (any LiveSpeechTranscriberProtocol)? = nil,
        notificationCenter: NotificationCenter = .default,
        vadConfig: LightweightVADConfig = LightweightVADConfig(),
        nowEpochMs: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) },
        idGenerator: @escaping @Sendable () -> String = { UUID().uuidString.lowercased() }
    ) {
        self.config = config
        self.scopedServerID = serverID
        self.sessionConfigurator = sessionConfigurator
        self.audioInput = audioInput
        let resolvedBaseDir = AtomicSegmentStore.serverDirectory(for: serverID ?? "default")
        self.segmentStore = segmentStore ?? AtomicSegmentStore(baseDirectory: resolvedBaseDir)
        self.uploadQueue = uploadQueue ?? OfflineSegmentUploadQueue(
            directory: resolvedBaseDir,
            baseRetryDelaySeconds: config.baseRetryDelaySeconds,
            maxRetryDelaySeconds: config.maxRetryDelaySeconds,
            maxAttempts: config.maxUploadAttempts
        )
        self.syncClient = syncClient
        self.liveTranscriber = liveTranscriber
        self.notificationCenter = notificationCenter
        self.vad = LightweightVAD(config: vadConfig)
        self.nowEpochMs = nowEpochMs
        self.idGenerator = idGenerator
    }

    deinit {
        let center = notificationCenter
        let drained = observerTokenLock.withLock { box -> ObserverTokenBox in
            let snapshot = box.tokens
            box.tokens.removeAll(keepingCapacity: false)
            return ObserverTokenBox(tokens: snapshot)
        }
        for token in drained.tokens {
            center.removeObserver(token)
        }
    }

    // MARK: - Layer 1: Session Lifecycle

    /// Starts a new capture session. If the control plane is temporarily unreachable (offline),
    /// recording STILL begins immediately and segments are persisted durably for deferred sync.
    @discardableResult
    public func startSession(
        endpoint: ServerEndpoint?,
        spaceID: String? = nil,
        spaceSlug: String? = nil,
        deviceID: String,
        title: String? = nil
    ) async throws -> VoiceCaptureSnapshot {
        guard stateMachine.state == .idle || stateMachine.state == .error else {
            throw CaptureStateTransitionError.invalidTransition(from: stateMachine.state, to: .recording)
        }

        let nowMs = nowEpochMs()
        let audioConfig = AudioSessionConfiguration.from(config)
        captureGeneration &+= 1
        let startGeneration = captureGeneration

        do {
            await audioInput.setCapturedFrameHandler { [weak self] samples in
                guard let self else { return }
                _ = try? await self.ingestAudioBuffer(samples)
            }
            let route = try await sessionConfigurator.configureAndActivate(audioConfig)
            guard captureGeneration == startGeneration else {
                await audioInput.setCapturedFrameHandler(nil)
                try? await sessionConfigurator.deactivate()
                return await snapshot()
            }
            let caps = try await audioInput.startCapture(
                sampleRate: config.sampleRate,
                enableVoiceProcessing: config.enableVoiceProcessingIO,
                mode: config.sessionMode
            )
            guard captureGeneration == startGeneration else {
                await audioInput.setCapturedFrameHandler(nil)
                await audioInput.stopCapture()
                try? await sessionConfigurator.deactivate()
                return await snapshot()
            }

            if stateMachine.state == .error {
                try stateMachine.transition(to: .idle, reason: "reset_before_start", timestampMs: nowMs)
            }
            try stateMachine.transition(to: .recording, reason: "user_started", timestampMs: nowMs)

            let newLocalID = "cap-\(idGenerator())"
            let startedISO = Self.isoString(fromEpochMs: nowMs)

            activeEndpoint = endpoint
            activeSpaceID = spaceID
            activeSpaceSlug = spaceSlug
            activeDeviceID = deviceID
            activeTitle = title
            localSessionID = newLocalID
            remoteSessionID = nil
            sessionStartedAtISO = startedISO
            liveTranscriptPreview = nil
            currentRoute = route
            routeHistory = []
            voiceProcessingCapabilities = caps
            interruptionCount = 0
            isVoiceDetected = false
            lastError = nil
            activeSamplesBuffer = []
            activeSegmentStartMs = 0
            activeSegmentSpeechFrames = 0
            activeSegmentTotalFrames = 0
            totalCapturedSamples = 0
            nextSeqNo = 1
            sealedSegments = []
            sessionEnergyEnvelopeSamples = []
            vad.reset()
            installSystemAudioObservers(forGeneration: startGeneration)

            if let liveTranscriber {
                await liveTranscriber.startTranscribing(sampleRate: config.sampleRate) { [weak self] partial in
                    guard let self else { return }
                    Task { await self.updateLiveTranscriptPreview(partial, expectedGeneration: startGeneration) }
                }
            }

            // Best-effort remote session registration (offline-first: failure never blocks recording).
            if let endpoint {
                let createReq = makeCreateSessionRequest(startedAtISO: startedISO)
                if let remote = try? await syncClient.createCaptureSession(endpoint: endpoint, request: createReq),
                   captureGeneration == startGeneration,
                   !remote.id.isEmpty {
                    remoteSessionID = remote.id
                    if let resolvedID = remote.spaceID, !resolvedID.isEmpty {
                        activeSpaceID = resolvedID
                    }
                    if let resolvedSlug = remote.spaceSlug, !resolvedSlug.isEmpty {
                        activeSpaceSlug = resolvedSlug
                    }
                }
            }

            return await snapshot()
        } catch {
            await audioInput.setCapturedFrameHandler(nil)
            guard captureGeneration == startGeneration else {
                return await snapshot()
            }
            let human = HumanError.present(anyError: error)
            lastError = human
            _ = try? stateMachine.transition(to: .error, reason: "start_failed", timestampMs: nowMs)
            throw error
        }
    }

    /// Feeds incoming mono PCM float audio frames into VAD + rolling atomic segment buffer.
    /// Automatically seals and enqueues an atomic segment whenever the rolling threshold is met.
    @discardableResult
    public func ingestAudioBuffer(_ samples: [Float]) async throws -> PersistedAudioSegment? {
        guard stateMachine.state == .recording, !samples.isEmpty else {
            return nil
        }

        let vadResult = vad.processFrame(samples)
        isVoiceDetected = vadResult.isSpeech
        activeSegmentTotalFrames += 1
        if vadResult.isSpeech {
            activeSegmentSpeechFrames += 1
        }

        activeSamplesBuffer.append(contentsOf: samples)
        totalCapturedSamples += Int64(samples.count)
        appendToSessionEnvelope(samples)
        if let liveTranscriber {
            await liveTranscriber.appendAudioSamples(samples, sampleRate: config.sampleRate)
        }

        let targetSamplesPerSegment = max(1, Int(config.sampleRate * config.segmentDurationSeconds))
        if activeSamplesBuffer.count >= targetSamplesPerSegment {
            return try await sealCurrentSegment(reason: "rolling_window_reached")
        }
        return nil
    }

    // MARK: - Layer 2: System Interruption Anti-Loss

    /// Handles phone call / Siri / system audio interruptions without dropping buffered audio.
    @discardableResult
    public func handleInterruption(_ event: AudioInterruptionEvent) async throws -> PersistedAudioSegment? {
        let nowMs = nowEpochMs()
        switch event {
        case .began:
            guard stateMachine.state == .recording || stateMachine.state == .reconnecting else {
                return nil
            }
            interruptionCount += 1
            // Immediately seal any buffered audio atomically to disk BEFORE suspending IO.
            let sealed = try await sealCurrentSegment(reason: "system_interruption_began")
            await audioInput.pauseCapture()
            isVoiceDetected = false
            try stateMachine.transition(to: .interrupted, reason: "interruption_began", timestampMs: nowMs)
            return sealed

        case let .ended(shouldResume):
            guard stateMachine.state == .interrupted else {
                return nil
            }
            guard shouldResume else {
                // Keep session safely parked in `.interrupted` until user manually resumes or finalizes.
                return nil
            }
            try await resumeAfterInterruption()
            return nil
        }
    }

    /// Explicitly resumes a previously interrupted session (also called on `.ended(shouldResume: true)`).
    public func resumeAfterInterruption() async throws {
        guard stateMachine.state == .interrupted else {
            return
        }
        let nowMs = nowEpochMs()
        try stateMachine.transition(to: .reconnecting, reason: "interruption_resuming", timestampMs: nowMs)
        do {
            let route = try await sessionConfigurator.configureAndActivate(AudioSessionConfiguration.from(config))
            if route != currentRoute {
                let transition = AudioRouteTransition(
                    previousRoute: currentRoute,
                    currentRoute: route,
                    reason: .wakeFromSleep,
                    timestampMs: nowMs
                )
                routeHistory.append(transition)
                currentRoute = route
                try await audioInput.rebindInputRoute(route)
            }
            try await audioInput.resumeCapture()
            try stateMachine.transition(to: .recording, reason: "interruption_resumed", timestampMs: nowEpochMs())
        } catch {
            lastError = HumanError.present(anyError: error)
            _ = try? stateMachine.transition(to: .error, reason: "resume_failed", timestampMs: nowEpochMs())
            throw error
        }
    }

    // MARK: - Layer 3: Audio Route Hot-Swap

    /// Handles Bluetooth headset / wired microphone plug & unplug dynamically without terminating
    /// the recording session or discarding buffered samples.
    @discardableResult
    public func handleRouteChange(
        reason: AudioRouteChangeReason,
        observedRoute: AudioRouteDescriptor? = nil
    ) async throws -> AudioRouteTransition {
        let nowMs = nowEpochMs()
        let previous = currentRoute
        let reboundRoute = try await sessionConfigurator.rebindPreferredInputRoute()
        let resolvedRoute = observedRoute ?? reboundRoute

        if stateMachine.state == .recording {
            try stateMachine.transition(to: .reconnecting, reason: "route_change_\(reason.rawValue)", timestampMs: nowMs)
            do {
                try await audioInput.rebindInputRoute(resolvedRoute)
                try stateMachine.transition(to: .recording, reason: "route_rebound", timestampMs: nowEpochMs())
            } catch {
                lastError = HumanError.present(anyError: error)
                _ = try? stateMachine.transition(to: .error, reason: "route_rebind_failed", timestampMs: nowEpochMs())
                throw error
            }
        } else {
            try? await audioInput.rebindInputRoute(resolvedRoute)
        }

        currentRoute = resolvedRoute
        let transition = AudioRouteTransition(
            previousRoute: previous,
            currentRoute: resolvedRoute,
            reason: reason,
            timestampMs: nowMs
        )
        routeHistory.append(transition)
        return transition
    }

    // MARK: - Layer 5 & Layer 6: Offline Flush, Finalize & Explicit Promotion

    /// Flushes pending offline segments to the control plane, registering the remote session first
    /// if capture began while offline.
    public func flushPendingUploads(endpoint overrideEndpoint: ServerEndpoint? = nil) async throws -> SegmentQueueFlushSummary {
        let flushGeneration = captureGeneration
        guard let endpoint = overrideEndpoint ?? activeEndpoint else {
            let remaining = await uploadQueue.pendingCount()
            return SegmentQueueFlushSummary(
                uploadedCount: 0,
                deduplicatedCount: 0,
                deferredCount: remaining,
                failedCount: 0,
                remainingCount: remaining
            )
        }

        let pendingForServer = await uploadQueue.pendingCount(serverID: endpoint.serverID)
        guard captureGeneration == flushGeneration, pendingForServer > 0 else {
            return SegmentQueueFlushSummary(
                uploadedCount: 0,
                deduplicatedCount: 0,
                deferredCount: 0,
                failedCount: 0,
                remainingCount: 0
            )
        }

        if let localSessionID, remoteSessionID == nil {
            let startedISO = sessionStartedAtISO ?? Self.isoString(fromEpochMs: nowEpochMs())
            let created = try await syncClient.createCaptureSession(
                endpoint: endpoint,
                request: makeCreateSessionRequest(startedAtISO: startedISO)
            )
            guard captureGeneration == flushGeneration else {
                return SegmentQueueFlushSummary(
                    uploadedCount: 0,
                    deduplicatedCount: 0,
                    deferredCount: 0,
                    failedCount: 0,
                    remainingCount: 0
                )
            }
            if !created.id.isEmpty {
                remoteSessionID = created.id
                if let resolvedID = created.spaceID, !resolvedID.isEmpty {
                    activeSpaceID = resolvedID
                }
                if let resolvedSlug = created.spaceSlug, !resolvedSlug.isEmpty {
                    activeSpaceSlug = resolvedSlug
                }
                try await uploadQueue.attachRemoteSessionID(
                    created.id,
                    forLocalSessionID: localSessionID,
                    serverID: endpoint.serverID,
                    spaceSlug: activeSpaceSlug
                )
                guard captureGeneration == flushGeneration else {
                    return SegmentQueueFlushSummary(
                        uploadedCount: 0,
                        deduplicatedCount: 0,
                        deferredCount: 0,
                        failedCount: 0,
                        remainingCount: 0
                    )
                }
            }
        }

        let currentRemoteID = remoteSessionID
        let createReq = makeCreateSessionRequest(startedAtISO: sessionStartedAtISO ?? Self.isoString(fromEpochMs: nowEpochMs()))
        let syncClientRef = syncClient
        let isActivelyCapturing = stateMachine.state == .recording
            || stateMachine.state == .interrupted
            || stateMachine.state == .reconnecting
        let activeCaptureSessionToDefer = isActivelyCapturing ? localSessionID : nil

        return try await uploadQueue.flush(
            endpoint: endpoint,
            syncClient: syncClientRef,
            segmentStore: segmentStore,
            activeRecordingLocalSessionID: activeCaptureSessionToDefer,
            resolveRemoteSessionID: { _ in
                if let currentRemoteID, !currentRemoteID.isEmpty {
                    return currentRemoteID
                }
                let remote = try await syncClientRef.createCaptureSession(endpoint: endpoint, request: createReq)
                return remote.id
            }
        )
    }

    /// Seals any remaining buffered audio, flushes pending segments, calls `POST .../finalize`,
    /// deactivates the audio session, and transitions cleanly back to `.idle`.
    public func finalizeSession(
        title: String? = nil,
        summary: String? = nil,
        autoTranscribe: Bool? = true
    ) async throws -> VoiceCaptureFinalizeResult {
        guard stateMachine.state == .recording
            || stateMachine.state == .interrupted
            || stateMachine.state == .reconnecting else {
            throw CaptureStateTransitionError.invalidTransition(from: stateMachine.state, to: .finalizing)
        }

        let nowMs = nowEpochMs()
        let finalizeGeneration = captureGeneration
        removeSystemAudioObservers()
        try stateMachine.transition(to: .finalizing, reason: "user_finalized", timestampMs: nowMs)

        await audioInput.stopCapture()
        await audioInput.setCapturedFrameHandler(nil)
        await liveTranscriber?.stopTranscribing()
        guard captureGeneration == finalizeGeneration else {
            return VoiceCaptureFinalizeResult(
                localSessionID: "cap-aborted",
                remoteSession: nil,
                sealedSegments: [],
                sessionAudioFingerprint: AudioFingerprint.zeroFingerprint,
                queueFlushSummary: nil,
                remainingPendingUploads: await uploadQueue.pendingCount()
            )
        }
        isVoiceDetected = false

        // Seal final tail buffer if non-empty.
        _ = try await sealCurrentSegment(reason: "session_finalizing")
        guard captureGeneration == finalizeGeneration else {
            return VoiceCaptureFinalizeResult(
                localSessionID: "cap-aborted",
                remoteSession: nil,
                sealedSegments: [],
                sessionAudioFingerprint: AudioFingerprint.zeroFingerprint,
                queueFlushSummary: nil,
                remainingPendingUploads: await uploadQueue.pendingCount()
            )
        }

        let finishedLocalID = localSessionID ?? "cap-unknown"
        let sessionFingerprint = computeSessionFingerprint()
        let totalDurationMs = currentElapsedMs()

        var flushSummary: SegmentQueueFlushSummary?
        var remoteFinalized: CaptureSessionDTO?

        if let endpoint = activeEndpoint {
            flushSummary = try? await flushPendingUploads(endpoint: endpoint)
            if let remoteID = remoteSessionID, !remoteID.isEmpty {
                let trimmedTranscript = liveTranscriptPreview?.trimmingCharacters(in: .whitespacesAndNewlines)
                let finalizeReq = FinalizeCaptureSessionRequest(
                    endedAt: Self.isoString(fromEpochMs: nowEpochMs()),
                    audioFingerprint: sessionFingerprint,
                    qualityScore: computeQualityScore(),
                    totalSegments: sealedSegments.count,
                    totalDurationMs: totalDurationMs,
                    title: title ?? activeTitle,
                    summary: summary,
                    transcriptRaw: (trimmedTranscript?.isEmpty == false) ? trimmedTranscript : nil,
                    autoTranscribe: autoTranscribe,
                    metadata: buildSessionMetadata()
                )
                remoteFinalized = try? await syncClient.finalizeCaptureSession(
                    endpoint: endpoint,
                    sessionID: remoteID,
                    request: finalizeReq
                )
            }
        }

        try? await sessionConfigurator.deactivate()
        if captureGeneration == finalizeGeneration {
            try stateMachine.transition(to: .idle, reason: "finalized", timestampMs: nowEpochMs())
        }

        let resultSegments = sealedSegments
        let remainingPending = await uploadQueue.pendingCount()
        return VoiceCaptureFinalizeResult(
            localSessionID: finishedLocalID,
            remoteSession: remoteFinalized,
            sealedSegments: resultSegments,
            sessionAudioFingerprint: sessionFingerprint,
            queueFlushSummary: flushSummary,
            remainingPendingUploads: remainingPending
        )
    }

    /// Explicit user-confirmed promotion from personal space to a team space.
    /// Never called automatically on finalize.
    public func promoteMeeting(
        endpoint: ServerEndpoint,
        meetingID: String,
        request: PromoteMeetingRequest
    ) async throws -> PromotedMeetingDTO {
        try await syncClient.promoteMeeting(endpoint: endpoint, meetingID: meetingID, request: request)
    }

    /// Returns the `serverID` currently associated with an active capture session, if any.
    public func activeServerID() -> String? {
        activeEndpoint?.serverID
    }

    /// Immediately aborts any active capture session, invalidates any suspended actor operations
    /// via `captureGeneration` BEFORE awaiting hardware teardown, resets to `.idle`, discards
    /// buffered tail audio without sealing or writing to disk, and stops microphone input.
    public func abortCapture(reason: String = "aborted") async {
        _ = reason
        captureGeneration &+= 1
        removeSystemAudioObservers()
        stateMachine.reset()
        activeSamplesBuffer = []
        activeSegmentStartMs = 0
        activeSegmentSpeechFrames = 0
        activeSegmentTotalFrames = 0
        totalCapturedSamples = 0
        nextSeqNo = 1
        sealedSegments = []
        sessionEnergyEnvelopeSamples = []
        activeEndpoint = nil
        activeSpaceID = nil
        activeSpaceSlug = nil
        activeTitle = nil
        localSessionID = nil
        remoteSessionID = nil
        sessionStartedAtISO = nil
        liveTranscriptPreview = nil
        isVoiceDetected = false
        lastError = nil
        vad.reset()

        await audioInput.setCapturedFrameHandler(nil)
        await audioInput.stopCapture()
        await liveTranscriber?.stopTranscribing()
        try? await sessionConfigurator.deactivate()
    }

    /// Aborts any active capture first (invalidating generation & resetting to `.idle` before
    /// any suspension point so reentrant `sealCurrentSegment`/`startSession` cannot recreate files)
    /// and then physically wipes queued manifests and WAV files.
    public func abortAndPurgeStorage(reason: String = "logout") async {
        await abortCapture(reason: reason)
        await uploadQueue.purgeAllAndRemoveManifest()
        await segmentStore.purgeAllFiles()
    }

    // MARK: - Observability & Snapshots

    public func snapshot() async -> VoiceCaptureSnapshot {
        let targetServer = activeEndpoint?.serverID ?? scopedServerID
        let pending = await uploadQueue.pendingCount(serverID: targetServer)
        return VoiceCaptureSnapshot(
            state: stateMachine.state,
            localSessionID: localSessionID,
            remoteSessionID: remoteSessionID,
            elapsedMs: currentElapsedMs(),
            sealedSegmentCount: sealedSegments.count,
            pendingUploadCount: pending,
            currentRoute: currentRoute,
            routeHistory: routeHistory,
            interruptionCount: interruptionCount,
            isVoiceDetected: isVoiceDetected,
            voiceProcessingCapabilities: voiceProcessingCapabilities,
            lastError: lastError,
            liveTranscriptPreview: liveTranscriptPreview
        )
    }

    public func stateHistory() -> [CaptureStateTransitionRecord] {
        stateMachine.history
    }

    public func currentSealedSegments() -> [PersistedAudioSegment] {
        sealedSegments
    }

    // MARK: - Private Helpers

    @discardableResult
    private func sealCurrentSegment(reason: String) async throws -> PersistedAudioSegment? {
        guard !activeSamplesBuffer.isEmpty, let localSessionID else {
            return nil
        }

        let sealGeneration = captureGeneration
        let targetRemoteID = remoteSessionID
        let samplesToSeal = activeSamplesBuffer
        activeSamplesBuffer = []

        let startMs = activeSegmentStartMs
        let durationMs = Int64((Double(samplesToSeal.count) / config.sampleRate) * 1000.0)
        let endMs = startMs + max(1, durationMs)
        let speechRatio = activeSegmentTotalFrames > 0
            ? Double(activeSegmentSpeechFrames) / Double(activeSegmentTotalFrames)
            : LightweightVAD.speechRatio(in: samplesToSeal)

        let seqNo = nextSeqNo
        nextSeqNo += 1
        activeSegmentStartMs = endMs
        activeSegmentSpeechFrames = 0
        activeSegmentTotalFrames = 0

        let persisted = try await segmentStore.persistSegment(
            localSessionID: localSessionID,
            seqNo: seqNo,
            startMs: startMs,
            endMs: endMs,
            samples: samplesToSeal,
            sampleRate: config.sampleRate,
            route: currentRoute,
            speechRatio: speechRatio
        )
        guard captureGeneration == sealGeneration else {
            await segmentStore.removeSegmentFile(for: persisted)
            if stateMachine.state == .idle {
                await segmentStore.purgeAllFiles()
            }
            return nil
        }
        try await uploadQueue.enqueue(
            persisted,
            remoteSessionID: targetRemoteID,
            serverID: activeEndpoint?.serverID ?? scopedServerID,
            spaceSlug: activeSpaceSlug
        )
        guard captureGeneration == sealGeneration else {
            await uploadQueue.purgeAllAndRemoveManifest()
            await segmentStore.removeSegmentFile(for: persisted)
            if stateMachine.state == .idle {
                await segmentStore.purgeAllFiles()
            }
            return nil
        }
        sealedSegments.append(persisted)
        return persisted
    }

    private func currentElapsedMs() -> Int64 {
        guard config.sampleRate > 0 else { return 0 }
        return Int64((Double(totalCapturedSamples) / config.sampleRate) * 1000.0)
    }

    private func appendToSessionEnvelope(_ samples: [Float]) {
        // Store compact 160-sample (~10ms @ 16kHz) RMS summaries so multi-hour sessions stay tiny in RAM.
        let stride = max(1, Int(config.sampleRate * 0.01))
        var idx = 0
        while idx < samples.count {
            let end = min(idx + stride, samples.count)
            var sumSq: Double = 0.0
            for i in idx..<end {
                let s = samples[i].isFinite ? Double(samples[i]) : 0.0
                sumSq += s * s
            }
            let rms = Float(Foundation.sqrt(sumSq / Double(end - idx)))
            sessionEnergyEnvelopeSamples.append(rms)
            idx = end
        }
    }

    private func computeSessionFingerprint() -> String {
        if sealedSegments.count == 1, let only = sealedSegments.first {
            return only.audioFingerprint
        }
        return AudioFingerprint.computeEnv32V1(samples: sessionEnergyEnvelopeSamples)
    }

    private func computeQualityScore() -> Double {
        var score = 80.0
        if voiceProcessingCapabilities.hardwareAECEnabled {
            score += 5.0
        }
        if currentRoute.kind == .wiredHeadset || currentRoute.kind == .usbAudio {
            score += 5.0
        } else if currentRoute.kind == .bluetoothHFP {
            score -= 5.0
        }
        score -= Double(min(interruptionCount * 3, 15))
        return min(100.0, max(10.0, score))
    }

    private func makeCreateSessionRequest(startedAtISO: String) -> CreateCaptureSessionRequest {
        CreateCaptureSessionRequest(
            spaceID: activeSpaceID,
            spaceSlug: activeSpaceSlug,
            deviceID: activeDeviceID,
            sourceType: .mobileIOS,
            channelLayout: config.channelCount == 1 ? .mono : .stereo,
            startedAt: startedAtISO,
            qualityScore: computeQualityScore(),
            title: activeTitle,
            metadata: buildSessionMetadata()
        )
    }

    private func buildSessionMetadata() -> [String: AnyJSONValue] {
        [
            "route_kind": .string(currentRoute.kind.rawValue),
            "route_name": .string(currentRoute.name),
            "route_changes": .int(Int64(routeHistory.count)),
            "interruptions": .int(Int64(interruptionCount)),
            "hardware_aec": .bool(voiceProcessingCapabilities.hardwareAECEnabled),
            "hardware_agc": .bool(voiceProcessingCapabilities.hardwareAGCEnabled),
            "hardware_ns": .bool(voiceProcessingCapabilities.hardwareNSEnabled),
            "audio_mode": .string(config.sessionMode.rawValue),
        ]
    }

    private static func isoString(fromEpochMs epochMs: Int64) -> String {
        HumanFormat.formatISO8601(Date(timeIntervalSince1970: Double(epochMs) / 1000.0))
    }

    private func updateLiveTranscriptPreview(_ text: String, expectedGeneration: UInt64) {
        guard captureGeneration == expectedGeneration, stateMachine.state == .recording else {
            return
        }
        liveTranscriptPreview = text
    }

    /// Rebuilds the audio session & hardware input engine after an iOS `mediaServicesWereResetNotification`
    /// without losing previously sealed segments or resetting the session identity.
    public func handleMediaServicesWereReset() async {
        guard stateMachine.state == .recording || stateMachine.state == .interrupted else {
            return
        }
        let resetGeneration = captureGeneration
        let nowMs = nowEpochMs()
        _ = try? await sealCurrentSegment(reason: "media_services_reset")
        guard captureGeneration == resetGeneration else { return }

        if stateMachine.state == .recording {
            _ = try? stateMachine.transition(to: .reconnecting, reason: "media_services_reset", timestampMs: nowMs)
        }
        await audioInput.stopCapture()
        do {
            let route = try await sessionConfigurator.configureAndActivate(AudioSessionConfiguration.from(config))
            let caps = try await audioInput.startCapture(
                sampleRate: config.sampleRate,
                enableVoiceProcessing: config.enableVoiceProcessingIO,
                mode: config.sessionMode
            )
            guard captureGeneration == resetGeneration else { return }
            currentRoute = route
            voiceProcessingCapabilities = caps
            if stateMachine.state == .reconnecting || stateMachine.state == .interrupted {
                _ = try? stateMachine.transition(to: .recording, reason: "media_services_rebuilt", timestampMs: nowEpochMs())
            }
        } catch {
            lastError = HumanError.present(anyError: error)
            _ = try? stateMachine.transition(to: .error, reason: "media_services_rebuild_failed", timestampMs: nowEpochMs())
        }
    }

    private func installSystemAudioObservers(forGeneration generation: UInt64) {
        removeSystemAudioObservers()

        let interruptionToken = notificationCenter.addObserver(
            forName: SystemAudioNotifications.interruptionName,
            object: nil,
            queue: nil
        ) { [weak self] notification in
            guard let event = SystemAudioNotifications.parseInterruption(notification),
                  let self else {
                return
            }
            Task {
                guard await self.matchesGeneration(generation) else { return }
                _ = try? await self.handleInterruption(event)
            }
        }

        let routeToken = notificationCenter.addObserver(
            forName: SystemAudioNotifications.routeChangeName,
            object: nil,
            queue: nil
        ) { [weak self] notification in
            guard let reason = SystemAudioNotifications.parseRouteChangeReason(notification),
                  let self else {
                return
            }
            Task {
                guard await self.matchesGeneration(generation) else { return }
                _ = try? await self.handleRouteChange(reason: reason)
            }
        }

        let resetToken = notificationCenter.addObserver(
            forName: SystemAudioNotifications.mediaServicesWereResetName,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            guard let self else { return }
            Task {
                guard await self.matchesGeneration(generation) else { return }
                await self.handleMediaServicesWereReset()
            }
        }

        let incoming = ObserverTokenBox(tokens: [interruptionToken, routeToken, resetToken])
        observerTokenLock.withLock { box in
            box.tokens = incoming.tokens
        }
    }

    private func removeSystemAudioObservers() {
        let drained = observerTokenLock.withLock { box -> ObserverTokenBox in
            let snapshot = box.tokens
            box.tokens.removeAll(keepingCapacity: false)
            return ObserverTokenBox(tokens: snapshot)
        }
        for token in drained.tokens {
            notificationCenter.removeObserver(token)
        }
    }

    private func matchesGeneration(_ expected: UInt64) -> Bool {
        captureGeneration == expected
    }
}
