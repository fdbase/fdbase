package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.model.CaptureChannelLayout
import com.fdbase.mobile.core.model.CaptureSourceType
import kotlinx.serialization.EncodeDefault
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

/**
 * Stage 3B wire DTOs for `/api/v1/ext/routes/workspace-meetings/capture-sessions*`,
 * `/api/v1/ext/routes/workspace-meetings/meetings/{id}/promote`, and KB Space VFS chunked uploads
 * (`/api/v1/spaces/{slug}/uploads/init|parts|complete`).
 */

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class CreateCaptureSessionRequest(
    @SerialName("space_id")
    val spaceId: String? = null,
    @SerialName("space_slug")
    val spaceSlug: String? = null,
    @SerialName("device_id")
    val deviceId: String,
    @EncodeDefault
    @SerialName("source_type")
    val sourceType: CaptureSourceType = CaptureSourceType.MOBILE_ANDROID,
    @EncodeDefault
    @SerialName("channel_layout")
    val channelLayout: CaptureChannelLayout = CaptureChannelLayout.MONO,
    @SerialName("started_at")
    val startedAt: String? = null,
    @SerialName("quality_score")
    val qualityScore: Double? = null,
    val title: String? = null,
    val metadata: JsonObject? = null,
)

@Serializable
data class UploadCaptureSegmentRequest(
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
    val durationMs: Long? = null,
    @SerialName("size_bytes")
    val sizeBytes: Long? = null,
    @SerialName("transcript_text")
    val transcriptText: String? = null,
    val speaker: String? = null,
    val metadata: JsonObject? = null,
)

@Serializable
data class FinalizeCaptureSessionRequest(
    @SerialName("ended_at")
    val endedAt: String? = null,
    @SerialName("audio_fingerprint")
    val audioFingerprint: String? = null,
    @SerialName("quality_score")
    val qualityScore: Double? = null,
    @SerialName("total_segments")
    val totalSegments: Int? = null,
    @SerialName("total_duration_ms")
    val totalDurationMs: Long? = null,
    val title: String? = null,
    val summary: String? = null,
    @SerialName("transcript_raw")
    val transcriptRaw: String? = null,
    @SerialName("consent_mode")
    val consentMode: String? = null,
    @SerialName("consent_ack")
    val consentAck: Boolean? = null,
    @SerialName("retention_policy")
    val retentionPolicy: String? = null,
    @SerialName("auto_transcribe")
    val autoTranscribe: Boolean? = null,
    val metadata: JsonObject? = null,
)

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class PromoteMeetingRequest(
    @SerialName("target_space_id")
    val targetSpaceId: String? = null,
    @SerialName("target_space_slug")
    val targetSpaceSlug: String? = null,
    @EncodeDefault
    @SerialName("strip_raw_audio")
    val stripRawAudio: Boolean = false,
    @EncodeDefault
    @SerialName("redact_speakers")
    val redactSpeakers: Boolean = false,
    @EncodeDefault
    @SerialName("include_voiceprint_matches")
    val includeVoiceprintMatches: Boolean = false,
    val note: String? = null,
)

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class VfsUploadInitRequest(
    val path: String,
    @SerialName("size_bytes")
    val sizeBytes: Long,
    @EncodeDefault
    @SerialName("mime_type")
    val mimeType: String = "audio/wav",
)

@Serializable
data class VfsUploadInitResponse(
    @SerialName("upload_id")
    val uploadId: String,
    @SerialName("space_slug")
    val spaceSlug: String? = null,
    @SerialName("rel_path")
    val relPath: String? = null,
    @SerialName("total_size")
    val totalSize: Long = 0L,
    @SerialName("part_size")
    val partSize: Long = 0L,
    @SerialName("part_size_bytes")
    val partSizeBytes: Long = 0L,
    @SerialName("total_parts")
    val totalParts: Int = 1,
    @SerialName("disk_warning")
    val diskWarning: Boolean = false,
) {
    fun effectivePartSizeBytes(defaultPartSizeBytes: Long = DEFAULT_PART_SIZE_BYTES): Long =
        when {
            partSizeBytes > 0L -> partSizeBytes
            partSize > 0L -> partSize
            else -> defaultPartSizeBytes
        }

    companion object {
        const val DEFAULT_PART_SIZE_BYTES: Long = 5L * 1024L * 1024L
    }
}

@Serializable
data class VfsSpaceFileDto(
    val id: String,
    @SerialName("space_id")
    val spaceId: String? = null,
    @SerialName("space_slug")
    val spaceSlug: String? = null,
    @SerialName("rel_path")
    val relPath: String? = null,
    @SerialName("size_bytes")
    val sizeBytes: Long = 0L,
    @SerialName("mime_type")
    val mimeType: String? = null,
    val sha256: String? = null,
)

@Serializable
data class VfsUploadCompleteResponse(
    val file: VfsSpaceFileDto? = null,
    @SerialName("rel_path")
    val relPath: String? = null,
    val name: String? = null,
    @SerialName("size_bytes")
    val sizeBytes: Long = 0L,
    val sha256: String? = null,
    @SerialName("refinery_status")
    val refineryStatus: String? = null,
    @SerialName("refinery_warning")
    val refineryWarning: String? = null,
    @SerialName("chunks_indexed")
    val chunksIndexed: Int? = null,
)

data class UploadedAudioBlobInfo(
    val vfsFileId: String,
    val spaceSlug: String,
    val relPath: String,
    val sizeBytes: Long,
    val sha256: String? = null,
)
