package com.fdbase.mobile.core.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * Pure Kotlin JVM domain models for ADR-0011 Step 2 pure-native voice capture,
 * cross-device deduplication, and explicit `personal-*` promotion gate.
 *
 * Strictly zero `android.*` / `androidx.*` imports (enforced by `ArchitectureConstitutionTest`).
 */

@Serializable
enum class CaptureSourceType(val wireValue: String) {
    @SerialName("desktop_dual_track")
    DESKTOP_DUAL_TRACK("desktop_dual_track"),

    @SerialName("mobile_ios")
    MOBILE_IOS("mobile_ios"),

    @SerialName("mobile_android")
    MOBILE_ANDROID("mobile_android"),

    @SerialName("usb_watch")
    USB_WATCH("usb_watch"),

    @SerialName("omi_ble")
    OMI_BLE("omi_ble"),

    @SerialName("webhook")
    WEBHOOK("webhook"),
}

@Serializable
enum class CaptureChannelLayout(val wireValue: String) {
    @SerialName("mono")
    MONO("mono"),

    @SerialName("stereo")
    STEREO("stereo"),

    @SerialName("dual_track")
    DUAL_TRACK("dual_track"),

    @SerialName("dual_track_lr")
    DUAL_TRACK_LR("dual_track_lr"),
}

/**
 * Layer 1 anti-interference capture lifecycle states.
 */
@Serializable
enum class CaptureSessionState {
    IDLE,
    RECORDING,
    INTERRUPTED,
    RECONNECTING,
    FINALIZING,
    ERROR,
}

@Serializable
enum class SegmentDedupStatus(val wireValue: String) {
    @SerialName("unique")
    UNIQUE("unique"),

    @SerialName("dup_exact")
    DUP_EXACT("dup_exact"),
}

/**
 * Layer 3 active audio input route classification.
 */
@Serializable
enum class AudioRouteKind {
    BUILTIN_MIC,
    BLUETOOTH_SCO,
    BLUETOOTH_BLE,
    WIRED_HEADSET,
    USB_AUDIO,
    UNKNOWN,
}

/**
 * Layer 2 interruption cause tracked for auditability & UI messaging.
 */
@Serializable
enum class CaptureInterruptionReason {
    AUDIOFOCUS_LOSS_TRANSIENT,
    AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK,
    AUDIOFOCUS_LOSS,
    PHONE_CALL,
    ROUTE_UNAVAILABLE,
}

@Serializable
data class AudioRouteChangeEvent(
    val fromRoute: AudioRouteKind,
    val toRoute: AudioRouteKind,
    val deviceLabel: String,
    val timestampMs: Long,
    val segmentSeqNo: Int,
)

/**
 * Layer 4 hardware audio preprocessing attachment telemetry (AEC / NS / AGC).
 */
@Serializable
data class HardwareEffectsStatus(
    val aecAvailable: Boolean = false,
    val aecEnabled: Boolean = false,
    val nsAvailable: Boolean = false,
    val nsEnabled: Boolean = false,
    val agcAvailable: Boolean = false,
    val agcEnabled: Boolean = false,
)

/**
 * Typed voice capture domain errors (mapped to L0-safe copy via UI / HumanError; never raw stack traces).
 */
@Serializable
enum class VoiceCaptureErrorCode {
    PERMISSION_DENIED,
    AUDIO_FOCUS_DENIED,
    RECORDER_INIT_FAILED,
    LOW_STORAGE,
    SEGMENT_WRITE_FAILED,
    SYNC_FAILED,
    INVALID_STATE,
}

@Serializable
data class CaptureAudioSegmentInfo(
    val id: String,
    @SerialName("session_id")
    val sessionId: String,
    @SerialName("org_id")
    val orgId: String? = null,
    @SerialName("seq_no")
    val seqNo: Int,
    @SerialName("start_ms")
    val startMs: Long,
    @SerialName("end_ms")
    val endMs: Long,
    val sha256: String,
    @SerialName("audio_fingerprint")
    val audioFingerprint: String? = null,
    @SerialName("vfs_file_id")
    val vfsFileId: String? = null,
    @SerialName("duration_ms")
    val durationMs: Long = 0L,
    @SerialName("size_bytes")
    val sizeBytes: Long = 0L,
    @SerialName("dedup_status")
    val dedupStatus: SegmentDedupStatus = SegmentDedupStatus.UNIQUE,
    @SerialName("duplicate_of_segment_id")
    val duplicateOfSegmentId: String? = null,
    @SerialName("is_duplicate")
    val isDuplicate: Boolean = false,
    @SerialName("created_at")
    val createdAt: String? = null,
)

@Serializable
data class CaptureSessionInfo(
    val id: String,
    @SerialName("org_id")
    val orgId: String? = null,
    @SerialName("space_id")
    val spaceId: String? = null,
    @SerialName("space_slug")
    val spaceSlug: String? = null,
    @SerialName("user_id")
    val userId: String? = null,
    @SerialName("device_id")
    val deviceId: String? = null,
    @SerialName("source_type")
    val sourceType: CaptureSourceType = CaptureSourceType.MOBILE_ANDROID,
    @SerialName("channel_layout")
    val channelLayout: CaptureChannelLayout = CaptureChannelLayout.MONO,
    @SerialName("started_at")
    val startedAt: String? = null,
    @SerialName("ended_at")
    val endedAt: String? = null,
    val status: String = "recording",
    @SerialName("meeting_id")
    val meetingId: String? = null,
    @SerialName("dedup_group_id")
    val dedupGroupId: String? = null,
    @SerialName("primary_session_id")
    val primarySessionId: String? = null,
    @SerialName("is_primary")
    val isPrimary: Boolean = true,
    @SerialName("quality_score")
    val qualityScore: Double = 0.0,
    @SerialName("created_at")
    val createdAt: String? = null,
    @SerialName("updated_at")
    val updatedAt: String? = null,
    @SerialName("transcription_enqueued")
    val transcriptionEnqueued: Boolean = false,
    @SerialName("dedup_decision")
    val dedupDecision: String? = null,
    @SerialName("fingerprint_similarity")
    val fingerprintSimilarity: Double? = null,
    @SerialName("merged_session_ids")
    val mergedSessionIds: List<String> = emptyList(),
    val segments: List<CaptureAudioSegmentInfo> = emptyList(),
)

/**
 * Explicit `personal-*` promotion options (ADR-0011 Step 2 privacy gate).
 * Must ONLY be triggered by an explicit user action; never implicitly auto-promoted.
 */
@Serializable
data class MeetingPromotionOptions(
    @SerialName("target_space_id")
    val targetSpaceId: String? = null,
    @SerialName("target_space_slug")
    val targetSpaceSlug: String? = null,
    @SerialName("strip_raw_audio")
    val stripRawAudio: Boolean = false,
    @SerialName("redact_speakers")
    val redactSpeakers: Boolean = false,
    @SerialName("include_voiceprint_matches")
    val includeVoiceprintMatches: Boolean = false,
    val note: String? = null,
)

@Serializable
data class PromotedMeetingInfo(
    val id: String,
    @SerialName("org_id")
    val orgId: String? = null,
    @SerialName("space_id")
    val spaceId: String? = null,
    @SerialName("space_slug")
    val spaceSlug: String? = null,
    val title: String? = null,
    val status: String? = null,
    @SerialName("promoted_from_meeting_id")
    val promotedFromMeetingId: String? = null,
    @SerialName("promoted_by")
    val promotedBy: String? = null,
    @SerialName("promoted_at")
    val promotedAt: String? = null,
    @SerialName("capture_session_id")
    val captureSessionId: String? = null,
    @SerialName("audio_file_id")
    val audioFileId: String? = null,
    @SerialName("created_at")
    val createdAt: String? = null,
    @SerialName("updated_at")
    val updatedAt: String? = null,
)
