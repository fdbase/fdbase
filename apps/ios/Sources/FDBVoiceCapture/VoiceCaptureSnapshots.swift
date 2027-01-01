import FDBCore
import Foundation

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
