import Foundation

// MARK: - Capture Source, Layout & Lifecycle Enums

/// Canonical Step 2 capture source types matching FDBase control-plane dedup priorities:
/// `desktop_dual_track(100) > mobile_ios(80) = mobile_android(80) > usb_watch(70) > omi_ble(60) > webhook(50)`.
public enum CaptureSourceType: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case desktopDualTrack = "desktop_dual_track"
    case mobileIOS = "mobile_ios"
    case mobileAndroid = "mobile_android"
    case usbWatch = "usb_watch"
    case omiBLE = "omi_ble"
    case webhook = "webhook"
}

/// Canonical audio channel layouts accepted by `POST /api/v1/ext/routes/workspace-meetings/capture-sessions`.
public enum CaptureChannelLayout: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case mono = "mono"
    case stereo = "stereo"
    case dualTrack = "dual_track"
    case dualTrackLR = "dual_track_lr"
}

/// Canonical upstream route segments for the `workspace-meetings` extension and host VFS binary stream upload.
public enum FDBMeetingsRoutes: Sendable {
    public static let extensionRouteSegments: [String] = ["api", "v1", "ext", "routes", FDBExtensionSlugs.workspaceMeetings]
    public static let captureSessionsSegments: [String] = extensionRouteSegments + ["capture-sessions"]
    public static let vfsStreamSegments: [String] = ["api", "v1", "ext", "vfs-stream"]
}

/// Layer 1 anti-interference recording lifecycle state machine states.
public enum CaptureSessionLifecycleState: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case idle
    case recording
    case interrupted
    case reconnecting
    case finalizing
    case error
}

/// Audio session mode choices for `AVAudioSession` (`.voiceChat` for AEC/AGC/NS, `.measurement` for raw linear capture).
public enum AudioSessionModeChoice: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case voiceChat = "voice_chat"
    case measurement = "measurement"
}

/// Classified audio input route kinds recorded on hot-swap without dropping segments.
public enum AudioRouteKind: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case builtInMic = "built_in_mic"
    case bluetoothHFP = "bluetooth_hfp"
    case bluetoothLE = "bluetooth_le"
    case wiredHeadset = "wired_headset"
    case usbAudio = "usb_audio"
    case unknown = "unknown"

    public var humanLabel: String {
        switch self {
        case .builtInMic:
            return "内置麦克风"
        case .bluetoothHFP:
            return "蓝牙耳机"
        case .bluetoothLE:
            return "低功耗蓝牙麦克风"
        case .wiredHeadset:
            return "有线耳机麦克风"
        case .usbAudio:
            return "外接麦克风"
        case .unknown:
            return "系统音频输入"
        }
    }
}

/// Snapshot descriptor of the active audio input route.
public struct AudioRouteDescriptor: Sendable, Codable, Equatable, Hashable {
    public let uid: String
    public let name: String
    public let kind: AudioRouteKind
    public let sampleRate: Double
    public let channelCount: Int

    public init(
        uid: String,
        name: String,
        kind: AudioRouteKind,
        sampleRate: Double = 16_000,
        channelCount: Int = 1
    ) {
        self.uid = uid
        self.name = name
        self.kind = kind
        self.sampleRate = sampleRate
        self.channelCount = channelCount
    }

    public static let builtInDefault = AudioRouteDescriptor(
        uid: "built-in-mic",
        name: "内置麦克风",
        kind: .builtInMic,
        sampleRate: 16_000,
        channelCount: 1
    )
}

/// System audio interruption events (phone call, Siri, alarm, other media app).
public enum AudioInterruptionEvent: Sendable, Equatable, Hashable {
    case began
    case ended(shouldResume: Bool)
}

/// System audio route change reasons (Bluetooth / wired mic plug & unplug).
public enum AudioRouteChangeReason: String, Sendable, Codable, Equatable, Hashable {
    case newDeviceAvailable = "new_device_available"
    case oldDeviceUnavailable = "old_device_unavailable"
    case categoryChange = "category_change"
    case override = "override"
    case wakeFromSleep = "wake_from_sleep"
    case noSuitableRouteForCategory = "no_suitable_route_for_category"
    case routeConfigurationChange = "route_configuration_change"
    case unknown = "unknown"
}

/// Recorded route transition metadata attached to the capture session without interrupting recording.
public struct AudioRouteTransition: Sendable, Codable, Equatable, Hashable {
    public let previousRoute: AudioRouteDescriptor?
    public let currentRoute: AudioRouteDescriptor
    public let reason: AudioRouteChangeReason
    public let timestampMs: Int64

    public init(
        previousRoute: AudioRouteDescriptor?,
        currentRoute: AudioRouteDescriptor,
        reason: AudioRouteChangeReason,
        timestampMs: Int64
    ) {
        self.previousRoute = previousRoute
        self.currentRoute = currentRoute
        self.reason = reason
        self.timestampMs = timestampMs
    }

    enum CodingKeys: String, CodingKey {
        case previousRoute = "previous_route"
        case currentRoute = "current_route"
        case reason
        case timestampMs = "timestamp_ms"
    }
}

/// Hardware VoiceProcessingIO DSP capabilities (AEC / AGC / NS).
public struct VoiceProcessingCapabilities: Sendable, Codable, Equatable, Hashable {
    public let hardwareAECEnabled: Bool
    public let hardwareAGCEnabled: Bool
    public let hardwareNSEnabled: Bool
    public let mode: AudioSessionModeChoice

    public init(
        hardwareAECEnabled: Bool = true,
        hardwareAGCEnabled: Bool = true,
        hardwareNSEnabled: Bool = true,
        mode: AudioSessionModeChoice = .voiceChat
    ) {
        self.hardwareAECEnabled = hardwareAECEnabled
        self.hardwareAGCEnabled = hardwareAGCEnabled
        self.hardwareNSEnabled = hardwareNSEnabled
        self.mode = mode
    }

    enum CodingKeys: String, CodingKey {
        case hardwareAECEnabled = "hardware_aec_enabled"
        case hardwareAGCEnabled = "hardware_agc_enabled"
        case hardwareNSEnabled = "hardware_ns_enabled"
        case mode
    }
}

// MARK: - Local Atomic Segment & Capture Configuration

/// Configuration for the 6-layer pure-native voice capture engine.
public struct VoiceCaptureConfig: Sendable, Codable, Equatable, Hashable {
    public static let recommendedMinSegmentDurationSeconds: TimeInterval = 30.0
    public static let recommendedMaxSegmentDurationSeconds: TimeInterval = 60.0

    public let sampleRate: Double
    public let channelCount: Int
    public let segmentDurationSeconds: TimeInterval
    public let sessionMode: AudioSessionModeChoice
    public let allowBluetoothHFP: Bool
    public let defaultToSpeaker: Bool
    public let enableVoiceProcessingIO: Bool
    public let baseRetryDelaySeconds: TimeInterval
    public let maxRetryDelaySeconds: TimeInterval
    public let maxUploadAttempts: Int

    public init(
        sampleRate: Double = 16_000,
        channelCount: Int = 1,
        segmentDurationSeconds: TimeInterval = 30.0,
        sessionMode: AudioSessionModeChoice = .voiceChat,
        allowBluetoothHFP: Bool = true,
        defaultToSpeaker: Bool = true,
        enableVoiceProcessingIO: Bool = true,
        baseRetryDelaySeconds: TimeInterval = 2.0,
        maxRetryDelaySeconds: TimeInterval = 60.0,
        maxUploadAttempts: Int = 8
    ) {
        self.sampleRate = max(8_000, sampleRate)
        self.channelCount = max(1, channelCount)
        self.segmentDurationSeconds = max(0.05, segmentDurationSeconds)
        self.sessionMode = sessionMode
        self.allowBluetoothHFP = allowBluetoothHFP
        self.defaultToSpeaker = defaultToSpeaker
        self.enableVoiceProcessingIO = enableVoiceProcessingIO
        self.baseRetryDelaySeconds = max(0.0, baseRetryDelaySeconds)
        self.maxRetryDelaySeconds = max(baseRetryDelaySeconds, maxRetryDelaySeconds)
        self.maxUploadAttempts = max(1, maxUploadAttempts)
    }

    /// Production default enforcing 30s–60s rolling atomic segments.
    public static func production(
        segmentDurationSeconds: TimeInterval = 30.0,
        sessionMode: AudioSessionModeChoice = .voiceChat
    ) -> VoiceCaptureConfig {
        let clampedDuration = min(
            max(segmentDurationSeconds, recommendedMinSegmentDurationSeconds),
            recommendedMaxSegmentDurationSeconds
        )
        return VoiceCaptureConfig(
            segmentDurationSeconds: clampedDuration,
            sessionMode: sessionMode
        )
    }
}

/// Persisted local audio segment metadata with cryptographic integrity & `env32:v1` fingerprint.
public struct PersistedAudioSegment: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let localSessionID: String
    public let seqNo: Int
    public let startMs: Int64
    public let endMs: Int64
    public let durationMs: Int64
    public let sizeBytes: Int64
    public let sha256: String
    public let audioFingerprint: String
    public let fileName: String
    public let sampleRate: Double
    public let speechRatio: Double
    public let route: AudioRouteDescriptor
    public let createdAtISO8601: String

    public init(
        id: String,
        localSessionID: String,
        seqNo: Int,
        startMs: Int64,
        endMs: Int64,
        durationMs: Int64,
        sizeBytes: Int64,
        sha256: String,
        audioFingerprint: String,
        fileName: String,
        sampleRate: Double = 16_000,
        speechRatio: Double = 0.0,
        route: AudioRouteDescriptor = .builtInDefault,
        createdAtISO8601: String
    ) {
        self.id = id
        self.localSessionID = localSessionID
        self.seqNo = seqNo
        self.startMs = startMs
        self.endMs = endMs
        self.durationMs = durationMs
        self.sizeBytes = sizeBytes
        self.sha256 = sha256
        self.audioFingerprint = audioFingerprint
        self.fileName = fileName
        self.sampleRate = sampleRate
        self.speechRatio = speechRatio
        self.route = route
        self.createdAtISO8601 = createdAtISO8601
    }

    enum CodingKeys: String, CodingKey {
        case id
        case localSessionID = "local_session_id"
        case seqNo = "seq_no"
        case startMs = "start_ms"
        case endMs = "end_ms"
        case durationMs = "duration_ms"
        case sizeBytes = "size_bytes"
        case sha256
        case audioFingerprint = "audio_fingerprint"
        case fileName = "file_name"
        case sampleRate = "sample_rate"
        case speechRatio = "speech_ratio"
        case route
        case createdAtISO8601 = "created_at"
    }
}

/// Durable queued segment upload record surviving app termination and weak networks.
public struct PendingSegmentUpload: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { segment.id }
    public let segment: PersistedAudioSegment
    public let serverID: String?
    public let spaceSlug: String?
    public let remoteSessionID: String?
    public let vfsFileID: String?
    public let attemptCount: Int
    public let nextAttemptAtEpochSeconds: Double
    public let lastErrorDiagnostic: String?

    public init(
        segment: PersistedAudioSegment,
        serverID: String? = nil,
        spaceSlug: String? = nil,
        remoteSessionID: String? = nil,
        vfsFileID: String? = nil,
        attemptCount: Int = 0,
        nextAttemptAtEpochSeconds: Double = 0,
        lastErrorDiagnostic: String? = nil
    ) {
        self.segment = segment
        self.serverID = serverID
        self.spaceSlug = spaceSlug
        self.remoteSessionID = remoteSessionID
        self.vfsFileID = vfsFileID
        self.attemptCount = attemptCount
        self.nextAttemptAtEpochSeconds = nextAttemptAtEpochSeconds
        self.lastErrorDiagnostic = lastErrorDiagnostic
    }

    public func withRemoteSessionID(_ sessionID: String) -> PendingSegmentUpload {
        PendingSegmentUpload(
            segment: segment,
            serverID: serverID,
            spaceSlug: spaceSlug,
            remoteSessionID: sessionID,
            vfsFileID: vfsFileID,
            attemptCount: attemptCount,
            nextAttemptAtEpochSeconds: nextAttemptAtEpochSeconds,
            lastErrorDiagnostic: lastErrorDiagnostic
        )
    }

    public func withServerScope(serverID: String?, spaceSlug: String?) -> PendingSegmentUpload {
        PendingSegmentUpload(
            segment: segment,
            serverID: serverID ?? self.serverID,
            spaceSlug: spaceSlug ?? self.spaceSlug,
            remoteSessionID: remoteSessionID,
            vfsFileID: vfsFileID,
            attemptCount: attemptCount,
            nextAttemptAtEpochSeconds: nextAttemptAtEpochSeconds,
            lastErrorDiagnostic: lastErrorDiagnostic
        )
    }

    public func withVFSFileID(_ resolvedVFSFileID: String) -> PendingSegmentUpload {
        PendingSegmentUpload(
            segment: segment,
            serverID: serverID,
            spaceSlug: spaceSlug,
            remoteSessionID: remoteSessionID,
            vfsFileID: resolvedVFSFileID,
            attemptCount: attemptCount,
            nextAttemptAtEpochSeconds: nextAttemptAtEpochSeconds,
            lastErrorDiagnostic: lastErrorDiagnostic
        )
    }

    public func recordingFailure(nextAttemptAt: Double, diagnostic: String?) -> PendingSegmentUpload {
        PendingSegmentUpload(
            segment: segment,
            serverID: serverID,
            spaceSlug: spaceSlug,
            remoteSessionID: remoteSessionID,
            vfsFileID: vfsFileID,
            attemptCount: attemptCount + 1,
            nextAttemptAtEpochSeconds: nextAttemptAt,
            lastErrorDiagnostic: diagnostic
        )
    }

    enum CodingKeys: String, CodingKey {
        case segment
        case serverID = "server_id"
        case spaceSlug = "space_slug"
        case remoteSessionID = "remote_session_id"
        case vfsFileID = "vfs_file_id"
        case attemptCount = "attempt_count"
        case nextAttemptAtEpochSeconds = "next_attempt_at_epoch_seconds"
        case lastErrorDiagnostic = "last_error_diagnostic"
    }
}

// MARK: - Step 2 Control-Plane Wire DTOs (100% Aligned with workspace-meetings & VFS Scoped Ticket)

/// Request body for `POST /api/v1/spaces/{slug}/files/scoped-ticket`.
public struct VFSScopedTicketRequest: Sendable, Codable, Equatable, Hashable {
    public let relPath: String
    public let pluginID: String
    public let mode: String
    public let ttlSeconds: Int

    public init(
        relPath: String,
        pluginID: String = FDBExtensionSlugs.workspaceMeetings,
        mode: String = "write",
        ttlSeconds: Int = 300
    ) {
        self.relPath = relPath
        self.pluginID = pluginID
        self.mode = mode
        self.ttlSeconds = ttlSeconds
    }

    enum CodingKeys: String, CodingKey {
        case relPath = "rel_path"
        case pluginID = "plugin_id"
        case mode
        case ttlSeconds = "ttl_seconds"
    }
}

/// Response body returned by `POST /api/v1/spaces/{slug}/files/scoped-ticket`.
public struct VFSScopedTicketResponse: Sendable, Codable, Equatable, Hashable, CustomStringConvertible {
    public let ticket: String
    public let mode: String?
    public let spaceSlug: String?
    public let relPath: String?
    public let pluginID: String?
    public let streamURL: String?

    public init(
        ticket: String,
        mode: String? = "write",
        spaceSlug: String? = nil,
        relPath: String? = nil,
        pluginID: String? = nil,
        streamURL: String? = nil
    ) {
        self.ticket = ticket
        self.mode = mode
        self.spaceSlug = spaceSlug
        self.relPath = relPath
        self.pluginID = pluginID
        self.streamURL = streamURL
    }

    enum CodingKeys: String, CodingKey {
        case ticket
        case mode
        case spaceSlug = "space_slug"
        case relPath = "rel_path"
        case pluginID = "plugin_id"
        case streamURL = "stream_url"
    }

    public var description: String {
        "VFSScopedTicketResponse(ticket=[REDACTED], spaceSlug=\(spaceSlug ?? "nil"), relPath=\(relPath ?? "nil"))"
    }
}

/// Response body returned by `PUT /api/v1/ext/vfs-stream/{ticket}`.
public struct VFSStreamWriteResponse: Sendable, Codable, Equatable, Hashable {
    public let id: String?
    public let vfsFileID: String?
    public let relPath: String?
    public let sha256: String?
    public let sizeBytes: Int64?
    public let mimeType: String?

    public init(
        id: String? = nil,
        vfsFileID: String? = nil,
        relPath: String? = nil,
        sha256: String? = nil,
        sizeBytes: Int64? = nil,
        mimeType: String? = nil
    ) {
        self.id = id
        self.vfsFileID = vfsFileID
        self.relPath = relPath
        self.sha256 = sha256
        self.sizeBytes = sizeBytes
        self.mimeType = mimeType
    }

    enum CodingKeys: String, CodingKey {
        case id
        case fileID = "file_id"
        case vfsFileID = "vfs_file_id"
        case relPath = "rel_path"
        case sha256
        case sizeBytes = "size_bytes"
        case mimeType = "mime_type"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id)
            ?? ResilientDecode.stringOrInt(from: container, forKey: .fileID)
        vfsFileID = ResilientDecode.stringOrInt(from: container, forKey: .vfsFileID)
        relPath = try container.decodeIfPresent(String.self, forKey: .relPath)
        sha256 = try container.decodeIfPresent(String.self, forKey: .sha256)
        sizeBytes = try container.decodeIfPresent(Int64.self, forKey: .sizeBytes)
        mimeType = try container.decodeIfPresent(String.self, forKey: .mimeType)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(id, forKey: .id)
        try container.encodeIfPresent(vfsFileID, forKey: .vfsFileID)
        try container.encodeIfPresent(relPath, forKey: .relPath)
        try container.encodeIfPresent(sha256, forKey: .sha256)
        try container.encodeIfPresent(sizeBytes, forKey: .sizeBytes)
        try container.encodeIfPresent(mimeType, forKey: .mimeType)
    }
}

/// Request body for `POST /api/v1/ext/routes/workspace-meetings/capture-sessions`.
public struct CreateCaptureSessionRequest: Sendable, Codable, Equatable, Hashable {
    public let spaceID: String?
    public let spaceSlug: String?
    public let deviceID: String
    public let sourceType: CaptureSourceType
    public let channelLayout: CaptureChannelLayout
    public let startedAt: String?
    public let qualityScore: Double?
    public let title: String?
    public let metadata: [String: AnyJSONValue]?

    public init(
        spaceID: String? = nil,
        spaceSlug: String? = nil,
        deviceID: String,
        sourceType: CaptureSourceType = .mobileIOS,
        channelLayout: CaptureChannelLayout = .mono,
        startedAt: String? = nil,
        qualityScore: Double? = nil,
        title: String? = nil,
        metadata: [String: AnyJSONValue]? = nil
    ) {
        self.spaceID = spaceID
        self.spaceSlug = spaceSlug
        self.deviceID = deviceID
        self.sourceType = sourceType
        self.channelLayout = channelLayout
        self.startedAt = startedAt
        self.qualityScore = qualityScore
        self.title = title
        self.metadata = metadata
    }

    enum CodingKeys: String, CodingKey {
        case spaceID = "space_id"
        case spaceSlug = "space_slug"
        case deviceID = "device_id"
        case sourceType = "source_type"
        case channelLayout = "channel_layout"
        case startedAt = "started_at"
        case qualityScore = "quality_score"
        case title
        case metadata
    }
}

/// Flat Huma JSON response for `POST /api/v1/ext/routes/workspace-meetings/capture-sessions`,
/// `POST /api/v1/ext/routes/workspace-meetings/capture-sessions/{id}/finalize`, and
/// `GET /api/v1/ext/routes/workspace-meetings/capture-sessions/{id}`.
public struct CaptureSessionDTO: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let orgID: String?
    public let spaceID: String?
    public let spaceSlug: String?
    public let userID: String?
    public let deviceID: String?
    public let sourceType: String
    public let channelLayout: String
    public let startedAt: String?
    public let endedAt: String?
    public let status: String
    public let meetingID: String?
    public let dedupGroupID: String?
    public let primarySessionID: String?
    public let isPrimary: Bool?
    public let qualityScore: Double?
    public let metadata: [String: AnyJSONValue]?
    public let createdAt: String?
    public let updatedAt: String?
    // Finalize-specific fields
    public let transcriptionEnqueued: Bool?
    public let dedupDecision: String?
    public let fingerprintSimilarity: Double?
    public let mergedSessionIDs: [String]?
    // Get-session detail field
    public let segments: [CaptureAudioSegmentDTO]?

    public init(
        id: String,
        orgID: String? = nil,
        spaceID: String? = nil,
        spaceSlug: String? = nil,
        userID: String? = nil,
        deviceID: String? = nil,
        sourceType: String = CaptureSourceType.mobileIOS.rawValue,
        channelLayout: String = CaptureChannelLayout.mono.rawValue,
        startedAt: String? = nil,
        endedAt: String? = nil,
        status: String = "recording",
        meetingID: String? = nil,
        dedupGroupID: String? = nil,
        primarySessionID: String? = nil,
        isPrimary: Bool? = nil,
        qualityScore: Double? = nil,
        metadata: [String: AnyJSONValue]? = nil,
        createdAt: String? = nil,
        updatedAt: String? = nil,
        transcriptionEnqueued: Bool? = nil,
        dedupDecision: String? = nil,
        fingerprintSimilarity: Double? = nil,
        mergedSessionIDs: [String]? = nil,
        segments: [CaptureAudioSegmentDTO]? = nil
    ) {
        self.id = id
        self.orgID = orgID
        self.spaceID = spaceID
        self.spaceSlug = spaceSlug
        self.userID = userID
        self.deviceID = deviceID
        self.sourceType = sourceType
        self.channelLayout = channelLayout
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.status = status
        self.meetingID = meetingID
        self.dedupGroupID = dedupGroupID
        self.primarySessionID = primarySessionID
        self.isPrimary = isPrimary
        self.qualityScore = qualityScore
        self.metadata = metadata
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.transcriptionEnqueued = transcriptionEnqueued
        self.dedupDecision = dedupDecision
        self.fingerprintSimilarity = fingerprintSimilarity
        self.mergedSessionIDs = mergedSessionIDs
        self.segments = segments
    }

    enum CodingKeys: String, CodingKey {
        case id
        case sessionID = "session_id"
        case orgID = "org_id"
        case spaceID = "space_id"
        case spaceSlug = "space_slug"
        case userID = "user_id"
        case deviceID = "device_id"
        case sourceType = "source_type"
        case channelLayout = "channel_layout"
        case startedAt = "started_at"
        case endedAt = "ended_at"
        case status
        case meetingID = "meeting_id"
        case dedupGroupID = "dedup_group_id"
        case primarySessionID = "primary_session_id"
        case isPrimary = "is_primary"
        case qualityScore = "quality_score"
        case metadata
        case createdAt = "created_at"
        case updatedAt = "updated_at"
        case transcriptionEnqueued = "transcription_enqueued"
        case dedupDecision = "dedup_decision"
        case fingerprintSimilarity = "fingerprint_similarity"
        case mergedSessionIDs = "merged_session_ids"
        case segments
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .id))
            ?? ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .sessionID))
            ?? ""
        orgID = ResilientDecode.stringOrInt(from: container, forKey: .orgID)
        spaceID = ResilientDecode.stringOrInt(from: container, forKey: .spaceID)
        spaceSlug = try container.decodeIfPresent(String.self, forKey: .spaceSlug)
        userID = ResilientDecode.stringOrInt(from: container, forKey: .userID)
        deviceID = try container.decodeIfPresent(String.self, forKey: .deviceID)
        sourceType = try container.decodeIfPresent(String.self, forKey: .sourceType) ?? CaptureSourceType.mobileIOS.rawValue
        channelLayout = try container.decodeIfPresent(String.self, forKey: .channelLayout) ?? CaptureChannelLayout.mono.rawValue
        startedAt = try container.decodeIfPresent(String.self, forKey: .startedAt)
        endedAt = try container.decodeIfPresent(String.self, forKey: .endedAt)
        status = try container.decodeIfPresent(String.self, forKey: .status) ?? "recording"
        meetingID = ResilientDecode.stringOrInt(from: container, forKey: .meetingID)
        dedupGroupID = ResilientDecode.stringOrInt(from: container, forKey: .dedupGroupID)
        primarySessionID = ResilientDecode.stringOrInt(from: container, forKey: .primarySessionID)
        isPrimary = try container.decodeIfPresent(Bool.self, forKey: .isPrimary)
        qualityScore = try container.decodeIfPresent(Double.self, forKey: .qualityScore)
        metadata = try container.decodeIfPresent([String: AnyJSONValue].self, forKey: .metadata)
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt)
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
        transcriptionEnqueued = try container.decodeIfPresent(Bool.self, forKey: .transcriptionEnqueued)
        dedupDecision = try container.decodeIfPresent(String.self, forKey: .dedupDecision)
        fingerprintSimilarity = try container.decodeIfPresent(Double.self, forKey: .fingerprintSimilarity)
        mergedSessionIDs = try container.decodeIfPresent([String].self, forKey: .mergedSessionIDs)
        segments = try container.decodeIfPresent([CaptureAudioSegmentDTO].self, forKey: .segments)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encodeIfPresent(orgID, forKey: .orgID)
        try container.encodeIfPresent(spaceID, forKey: .spaceID)
        try container.encodeIfPresent(spaceSlug, forKey: .spaceSlug)
        try container.encodeIfPresent(userID, forKey: .userID)
        try container.encodeIfPresent(deviceID, forKey: .deviceID)
        try container.encode(sourceType, forKey: .sourceType)
        try container.encode(channelLayout, forKey: .channelLayout)
        try container.encodeIfPresent(startedAt, forKey: .startedAt)
        try container.encodeIfPresent(endedAt, forKey: .endedAt)
        try container.encode(status, forKey: .status)
        try container.encodeIfPresent(meetingID, forKey: .meetingID)
        try container.encodeIfPresent(dedupGroupID, forKey: .dedupGroupID)
        try container.encodeIfPresent(primarySessionID, forKey: .primarySessionID)
        try container.encodeIfPresent(isPrimary, forKey: .isPrimary)
        try container.encodeIfPresent(qualityScore, forKey: .qualityScore)
        try container.encodeIfPresent(metadata, forKey: .metadata)
        try container.encodeIfPresent(createdAt, forKey: .createdAt)
        try container.encodeIfPresent(updatedAt, forKey: .updatedAt)
        try container.encodeIfPresent(transcriptionEnqueued, forKey: .transcriptionEnqueued)
        try container.encodeIfPresent(dedupDecision, forKey: .dedupDecision)
        try container.encodeIfPresent(fingerprintSimilarity, forKey: .fingerprintSimilarity)
        try container.encodeIfPresent(mergedSessionIDs, forKey: .mergedSessionIDs)
        try container.encodeIfPresent(segments, forKey: .segments)
    }
}

/// Request body for `POST /api/v1/ext/routes/workspace-meetings/capture-sessions/{id}/segments`.
public struct UploadCaptureSegmentRequest: Sendable, Codable, Equatable, Hashable {
    public let seqNo: Int
    public let startMs: Int64
    public let endMs: Int64
    public let sha256: String
    public let audioFingerprint: String
    public let vfsFileID: String?
    public let durationMs: Int64?
    public let sizeBytes: Int64?
    public let transcriptText: String?
    public let speaker: String?
    public let metadata: [String: AnyJSONValue]?

    public init(
        seqNo: Int,
        startMs: Int64,
        endMs: Int64,
        sha256: String,
        audioFingerprint: String,
        vfsFileID: String? = nil,
        durationMs: Int64? = nil,
        sizeBytes: Int64? = nil,
        transcriptText: String? = nil,
        speaker: String? = nil,
        metadata: [String: AnyJSONValue]? = nil
    ) {
        self.seqNo = seqNo
        self.startMs = startMs
        self.endMs = endMs
        self.sha256 = sha256
        self.audioFingerprint = audioFingerprint
        self.vfsFileID = vfsFileID
        self.durationMs = durationMs
        self.sizeBytes = sizeBytes
        self.transcriptText = transcriptText
        self.speaker = speaker
        self.metadata = metadata
    }

    enum CodingKeys: String, CodingKey {
        case seqNo = "seq_no"
        case startMs = "start_ms"
        case endMs = "end_ms"
        case sha256
        case audioFingerprint = "audio_fingerprint"
        case vfsFileID = "vfs_file_id"
        case durationMs = "duration_ms"
        case sizeBytes = "size_bytes"
        case transcriptText = "transcript_text"
        case speaker
        case metadata
    }
}

/// Response body for `POST /api/v1/ext/routes/workspace-meetings/capture-sessions/{id}/segments`.
public struct CaptureAudioSegmentDTO: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let sessionID: String?
    public let orgID: String?
    public let seqNo: Int
    public let startMs: Int64
    public let endMs: Int64
    public let sha256: String
    public let audioFingerprint: String?
    public let vfsFileID: String?
    public let durationMs: Int64?
    public let sizeBytes: Int64?
    public let dedupStatus: String
    public let duplicateOfSegmentID: String?
    public let isDuplicate: Bool
    public let createdAt: String?

    public init(
        id: String,
        sessionID: String? = nil,
        orgID: String? = nil,
        seqNo: Int,
        startMs: Int64 = 0,
        endMs: Int64 = 0,
        sha256: String = "",
        audioFingerprint: String? = nil,
        vfsFileID: String? = nil,
        durationMs: Int64? = nil,
        sizeBytes: Int64? = nil,
        dedupStatus: String = "unique",
        duplicateOfSegmentID: String? = nil,
        isDuplicate: Bool = false,
        createdAt: String? = nil
    ) {
        self.id = id
        self.sessionID = sessionID
        self.orgID = orgID
        self.seqNo = seqNo
        self.startMs = startMs
        self.endMs = endMs
        self.sha256 = sha256
        self.audioFingerprint = audioFingerprint
        self.vfsFileID = vfsFileID
        self.durationMs = durationMs
        self.sizeBytes = sizeBytes
        self.dedupStatus = dedupStatus
        self.duplicateOfSegmentID = duplicateOfSegmentID
        self.isDuplicate = isDuplicate
        self.createdAt = createdAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case sessionID = "session_id"
        case orgID = "org_id"
        case seqNo = "seq_no"
        case startMs = "start_ms"
        case endMs = "end_ms"
        case sha256
        case audioFingerprint = "audio_fingerprint"
        case vfsFileID = "vfs_file_id"
        case durationMs = "duration_ms"
        case sizeBytes = "size_bytes"
        case dedupStatus = "dedup_status"
        case duplicateOfSegmentID = "duplicate_of_segment_id"
        case isDuplicate = "is_duplicate"
        case createdAt = "created_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        sessionID = ResilientDecode.stringOrInt(from: container, forKey: .sessionID)
        orgID = ResilientDecode.stringOrInt(from: container, forKey: .orgID)
        seqNo = try container.decodeIfPresent(Int.self, forKey: .seqNo) ?? 0
        startMs = try container.decodeIfPresent(Int64.self, forKey: .startMs) ?? 0
        endMs = try container.decodeIfPresent(Int64.self, forKey: .endMs) ?? 0
        sha256 = try container.decodeIfPresent(String.self, forKey: .sha256) ?? ""
        audioFingerprint = try container.decodeIfPresent(String.self, forKey: .audioFingerprint)
        vfsFileID = ResilientDecode.stringOrInt(from: container, forKey: .vfsFileID)
        durationMs = try container.decodeIfPresent(Int64.self, forKey: .durationMs)
        sizeBytes = try container.decodeIfPresent(Int64.self, forKey: .sizeBytes)
        let status = try container.decodeIfPresent(String.self, forKey: .dedupStatus) ?? "unique"
        dedupStatus = status
        duplicateOfSegmentID = ResilientDecode.stringOrInt(from: container, forKey: .duplicateOfSegmentID)
        isDuplicate = try container.decodeIfPresent(Bool.self, forKey: .isDuplicate)
            ?? (status == "dup_exact")
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt)
    }
}

/// Request body for `POST /api/v1/ext/routes/workspace-meetings/capture-sessions/{id}/finalize`.
public struct FinalizeCaptureSessionRequest: Sendable, Codable, Equatable, Hashable {
    public let endedAt: String?
    public let audioFingerprint: String?
    public let qualityScore: Double?
    public let totalSegments: Int?
    public let totalDurationMs: Int64?
    public let title: String?
    public let summary: String?
    public let transcriptRaw: String?
    public let consentMode: String?
    public let consentAck: Bool?
    public let retentionPolicy: String?
    public let autoTranscribe: Bool?
    public let metadata: [String: AnyJSONValue]?

    public init(
        endedAt: String? = nil,
        audioFingerprint: String? = nil,
        qualityScore: Double? = nil,
        totalSegments: Int? = nil,
        totalDurationMs: Int64? = nil,
        title: String? = nil,
        summary: String? = nil,
        transcriptRaw: String? = nil,
        consentMode: String? = nil,
        consentAck: Bool? = nil,
        retentionPolicy: String? = nil,
        autoTranscribe: Bool? = nil,
        metadata: [String: AnyJSONValue]? = nil
    ) {
        self.endedAt = endedAt
        self.audioFingerprint = audioFingerprint
        self.qualityScore = qualityScore
        self.totalSegments = totalSegments
        self.totalDurationMs = totalDurationMs
        self.title = title
        self.summary = summary
        self.transcriptRaw = transcriptRaw
        self.consentMode = consentMode
        self.consentAck = consentAck
        self.retentionPolicy = retentionPolicy
        self.autoTranscribe = autoTranscribe
        self.metadata = metadata
    }

    enum CodingKeys: String, CodingKey {
        case endedAt = "ended_at"
        case audioFingerprint = "audio_fingerprint"
        case qualityScore = "quality_score"
        case totalSegments = "total_segments"
        case totalDurationMs = "total_duration_ms"
        case title
        case summary
        case transcriptRaw = "transcript_raw"
        case consentMode = "consent_mode"
        case consentAck = "consent_ack"
        case retentionPolicy = "retention_policy"
        case autoTranscribe = "auto_transcribe"
        case metadata
    }
}

/// Request body for `POST /api/v1/ext/routes/workspace-meetings/{id}/promote` (explicit personal -> team space gate).
public struct PromoteMeetingRequest: Sendable, Codable, Equatable, Hashable {
    public let targetSpaceID: String?
    public let targetSpaceSlug: String?
    public let stripRawAudio: Bool
    public let redactSpeakers: Bool
    public let includeVoiceprintMatches: Bool
    public let note: String?

    public init(
        targetSpaceID: String? = nil,
        targetSpaceSlug: String? = nil,
        stripRawAudio: Bool = false,
        redactSpeakers: Bool = false,
        includeVoiceprintMatches: Bool = false,
        note: String? = nil
    ) {
        self.targetSpaceID = targetSpaceID
        self.targetSpaceSlug = targetSpaceSlug
        self.stripRawAudio = stripRawAudio
        self.redactSpeakers = redactSpeakers
        self.includeVoiceprintMatches = includeVoiceprintMatches
        self.note = note
    }

    enum CodingKeys: String, CodingKey {
        case targetSpaceID = "target_space_id"
        case targetSpaceSlug = "target_space_slug"
        case stripRawAudio = "strip_raw_audio"
        case redactSpeakers = "redact_speakers"
        case includeVoiceprintMatches = "include_voiceprint_matches"
        case note
    }
}

/// Flat Huma JSON response for `POST /api/v1/ext/routes/workspace-meetings/{id}/promote`.
public struct PromotedMeetingDTO: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let spaceID: String?
    public let spaceSlug: String?
    public let title: String?
    public let status: String?
    public let promotedFromMeetingID: String?
    public let promotedBy: String?
    public let promotedAt: String?
    public let captureSessionID: String?
    public let audioFileID: String?

    public init(
        id: String,
        spaceID: String? = nil,
        spaceSlug: String? = nil,
        title: String? = nil,
        status: String? = nil,
        promotedFromMeetingID: String? = nil,
        promotedBy: String? = nil,
        promotedAt: String? = nil,
        captureSessionID: String? = nil,
        audioFileID: String? = nil
    ) {
        self.id = id
        self.spaceID = spaceID
        self.spaceSlug = spaceSlug
        self.title = title
        self.status = status
        self.promotedFromMeetingID = promotedFromMeetingID
        self.promotedBy = promotedBy
        self.promotedAt = promotedAt
        self.captureSessionID = captureSessionID
        self.audioFileID = audioFileID
    }

    enum CodingKeys: String, CodingKey {
        case id
        case meetingID = "meeting_id"
        case spaceID = "space_id"
        case spaceSlug = "space_slug"
        case title
        case status
        case promotedFromMeetingID = "promoted_from_meeting_id"
        case promotedBy = "promoted_by"
        case promotedAt = "promoted_at"
        case captureSessionID = "capture_session_id"
        case audioFileID = "audio_file_id"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .id))
            ?? ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .meetingID))
            ?? ""
        spaceID = ResilientDecode.stringOrInt(from: container, forKey: .spaceID)
        spaceSlug = try container.decodeIfPresent(String.self, forKey: .spaceSlug)
        title = try container.decodeIfPresent(String.self, forKey: .title)
        status = try container.decodeIfPresent(String.self, forKey: .status)
        promotedFromMeetingID = ResilientDecode.stringOrInt(from: container, forKey: .promotedFromMeetingID)
        promotedBy = ResilientDecode.stringOrInt(from: container, forKey: .promotedBy)
        promotedAt = try container.decodeIfPresent(String.self, forKey: .promotedAt)
        captureSessionID = ResilientDecode.stringOrInt(from: container, forKey: .captureSessionID)
        audioFileID = ResilientDecode.stringOrInt(from: container, forKey: .audioFileID)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encodeIfPresent(spaceID, forKey: .spaceID)
        try container.encodeIfPresent(spaceSlug, forKey: .spaceSlug)
        try container.encodeIfPresent(title, forKey: .title)
        try container.encodeIfPresent(status, forKey: .status)
        try container.encodeIfPresent(promotedFromMeetingID, forKey: .promotedFromMeetingID)
        try container.encodeIfPresent(promotedBy, forKey: .promotedBy)
        try container.encodeIfPresent(promotedAt, forKey: .promotedAt)
        try container.encodeIfPresent(captureSessionID, forKey: .captureSessionID)
        try container.encodeIfPresent(audioFileID, forKey: .audioFileID)
    }
}

// MARK: - Layer 1 Sync Client Protocol (Zero Infra Imports in FDBCore)

/// Step 2 control-plane capture session & explicit meeting promotion client protocol.
public protocol CaptureSessionSyncClientProtocol: Sendable {
    func createCaptureSession(
        endpoint: ServerEndpoint,
        request: CreateCaptureSessionRequest
    ) async throws -> CaptureSessionDTO

    func uploadSegment(
        endpoint: ServerEndpoint,
        sessionID: String,
        request: UploadCaptureSegmentRequest
    ) async throws -> CaptureAudioSegmentDTO

    func finalizeCaptureSession(
        endpoint: ServerEndpoint,
        sessionID: String,
        request: FinalizeCaptureSessionRequest
    ) async throws -> CaptureSessionDTO

    func fetchCaptureSession(
        endpoint: ServerEndpoint,
        sessionID: String
    ) async throws -> CaptureSessionDTO

    func promoteMeeting(
        endpoint: ServerEndpoint,
        meetingID: String,
        request: PromoteMeetingRequest
    ) async throws -> PromotedMeetingDTO

    func uploadSegmentAudioToVFS(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        sessionID: String,
        fileName: String,
        sha256: String,
        wavData: Data
    ) async throws -> String
}

public extension CaptureSessionSyncClientProtocol {
    func uploadSegmentAudioToVFS(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        sessionID: String,
        fileName: String,
        sha256: String,
        wavData: Data
    ) async throws -> String {
        _ = (endpoint, spaceSlug, sha256, wavData)
        return ".meetings/captures/\(sessionID)/\(fileName)"
    }
}
