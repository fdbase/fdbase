package com.fdbase.mobile.core.voicecapture

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.FdbLogger
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.model.SegmentDedupStatus
import com.fdbase.mobile.core.network.CaptureSessionSyncClient
import com.fdbase.mobile.core.network.FdbNetworkJson
import com.fdbase.mobile.core.network.ServerEndpoint
import com.fdbase.mobile.core.network.UploadCaptureSegmentRequest
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.File
import java.io.FileOutputStream
import java.util.UUID

@Serializable
enum class PendingSegmentUploadStatus {
    PENDING,
    FAILED_PERMANENT,
}

@Serializable
data class PendingUploadSegment(
    val localId: String,
    val localSessionId: String,
    val remoteSessionId: String?,
    val seqNo: Int,
    val startMs: Long,
    val endMs: Long,
    val durationMs: Long,
    val sizeBytes: Long,
    val sha256: String,
    val audioFingerprint: String,
    val filePath: String,
    val attemptCount: Int = 0,
    val nextRetryAtMs: Long = 0L,
    val lastErrorCode: String? = null,
    val spaceSlug: String? = null,
    val uploadedVfsFileId: String? = null,
    val status: PendingSegmentUploadStatus = PendingSegmentUploadStatus.PENDING,
)

@Serializable
private data class UploadQueueManifest(
    val version: Int = 2,
    val items: List<PendingUploadSegment> = emptyList(),
)

data class SegmentUploadFlushReport(
    val uploadedCount: Int,
    val deduplicatedCount: Int,
    val failedCount: Int,
    val remainingCount: Int,
    val permanentFailedCount: Int = 0,
)

/**
 * Layer 5 persistent offline segment upload queue with atomic manifest persistence,
 * real VFS binary WAV upload BEFORE segment metadata registration, coroutine-level
 * reentrancy protection (`Mutex`), permanent 4xx circuit breaking, and bounded exponential backoff.
 *
 * Data-loss invariant: a local `.wav` file is NEVER deleted unless BOTH:
 * 1. The binary WAV bytes were uploaded to Space VFS and yielded a non-blank `vfs_file_id`, AND
 * 2. The control-plane segment registration (`POST .../capture-sessions/{id}/segments`) succeeded.
 */
class PersistentSegmentUploadQueue(
    private val queueDir: File,
    private val json: Json = FdbNetworkJson.instance,
    private val baseBackoffMs: Long = 2_000L,
    private val maxBackoffMs: Long = 60_000L,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
    private val lock = Any()
    private val flushMutex = Mutex()
    private val manifestFile = File(queueDir, MANIFEST_FILE_NAME)
    private val entries = mutableListOf<PendingUploadSegment>()

    init {
        loadFromDisk()
    }

    fun pendingItems(): List<PendingUploadSegment> = synchronized(lock) { entries.toList() }

    fun pendingCount(): Int = synchronized(lock) {
        entries.count { it.status == PendingSegmentUploadStatus.PENDING }
    }

    fun permanentFailedCount(): Int = synchronized(lock) {
        entries.count { it.status == PendingSegmentUploadStatus.FAILED_PERMANENT }
    }

    fun pendingCountForSession(localSessionId: String): Int = synchronized(lock) {
        entries.count {
            it.localSessionId == localSessionId && it.status == PendingSegmentUploadStatus.PENDING
        }
    }

    /**
     * Enqueues a sealed audio segment idempotently by `(localSessionId, seqNo)` and atomically
     * persists the queue manifest to disk so crashes/restarts never lose unuploaded audio.
     */
    fun enqueue(
        segment: SealedAudioSegment,
        remoteSessionId: String?,
        spaceSlug: String? = null,
    ): PendingUploadSegment = synchronized(lock) {
        val existing = entries.firstOrNull {
            it.localSessionId == segment.sessionId && it.seqNo == segment.seqNo
        }
        if (existing != null) return existing

        val item = PendingUploadSegment(
            localId = "${segment.sessionId}:${segment.seqNo}",
            localSessionId = segment.sessionId,
            remoteSessionId = remoteSessionId,
            seqNo = segment.seqNo,
            startMs = segment.startMs,
            endMs = segment.endMs,
            durationMs = segment.durationMs,
            sizeBytes = segment.sizeBytes,
            sha256 = segment.sha256,
            audioFingerprint = segment.audioFingerprint,
            filePath = segment.filePath,
            attemptCount = 0,
            nextRetryAtMs = 0L,
            spaceSlug = spaceSlug?.trim()?.takeIf { it.isNotEmpty() },
            status = PendingSegmentUploadStatus.PENDING,
        )
        entries.add(item)
        persistLocked()
        item
    }

    /**
     * Backfills a newly obtained `remoteSessionId` (and optional `spaceSlug`) for offline-captured
     * segments belonging to `localSessionId` once connectivity returns.
     */
    fun bindRemoteSessionId(
        localSessionId: String,
        remoteSessionId: String,
        spaceSlug: String? = null,
    ) = synchronized(lock) {
        val cleanSpace = spaceSlug?.trim()?.takeIf { it.isNotEmpty() }
        var changed = false
        for (i in entries.indices) {
            val item = entries[i]
            if (item.localSessionId == localSessionId) {
                val needsSession = item.remoteSessionId.isNullOrBlank()
                val needsSpace = cleanSpace != null && item.spaceSlug.isNullOrBlank()
                if (needsSession || needsSpace) {
                    entries[i] = item.copy(
                        remoteSessionId = if (needsSession) remoteSessionId else item.remoteSessionId,
                        spaceSlug = if (needsSpace) cleanSpace else item.spaceSlug,
                        nextRetryAtMs = 0L,
                    )
                    changed = true
                }
            }
        }
        if (changed) {
            persistLocked()
        }
    }

    /**
     * Re-queues permanently failed items whose local WAV file (or uploaded VFS file ID) is still
     * intact so the user can manually retry after fixing permissions/space/network issues.
     */
    fun retryPermanentFailures(): Int = synchronized(lock) {
        var resetCount = 0
        for (i in entries.indices) {
            val item = entries[i]
            if (item.status == PendingSegmentUploadStatus.FAILED_PERMANENT) {
                val hasUploadedBlob = !item.uploadedVfsFileId.isNullOrBlank()
                val localFile = File(item.filePath)
                if (hasUploadedBlob || (localFile.isFile && localFile.canRead() && localFile.length() > 0L)) {
                    entries[i] = item.copy(
                        status = PendingSegmentUploadStatus.PENDING,
                        attemptCount = 0,
                        nextRetryAtMs = 0L,
                        lastErrorCode = null,
                    )
                    resetCount++
                }
            }
        }
        if (resetCount > 0) {
            persistLocked()
        }
        resetCount
    }

    /**
     * Attempts to upload all due pending segments (`status == PENDING && nextRetryAtMs <= nowMs`).
     *
     * Serialized via [flushMutex] so concurrent callers never upload the same segment twice.
     * Local `.wav` files are deleted ONLY after both binary VFS upload and segment registration succeed.
     */
    suspend fun flushDue(
        endpoint: ServerEndpoint,
        syncClient: CaptureSessionSyncClient,
        forceAll: Boolean = false,
        defaultSpaceSlug: String? = null,
    ): SegmentUploadFlushReport = flushMutex.withLock {
        val now = clockMs()
        val snapshot = synchronized(lock) {
            entries.filter { item ->
                item.status == PendingSegmentUploadStatus.PENDING &&
                    !item.remoteSessionId.isNullOrBlank() &&
                    (forceAll || item.nextRetryAtMs <= now)
            }
        }

        var uploaded = 0
        var deduplicated = 0
        var failed = 0
        var permanentFailed = 0

        for (candidate in snapshot) {
            // Re-read latest state under lock in case queue was purged or updated before this item ran
            val item = synchronized(lock) {
                entries.firstOrNull {
                    it.localId == candidate.localId && it.status == PendingSegmentUploadStatus.PENDING
                }
            } ?: continue

            val remoteId = item.remoteSessionId?.trim()?.takeIf { it.isNotEmpty() } ?: continue

            // Step 1: Ensure real WAV audio bytes are uploaded to Space VFS and obtain non-empty vfsFileId
            var vfsFileId = item.uploadedVfsFileId?.trim()?.takeIf { it.isNotEmpty() }
            if (vfsFileId == null) {
                val audioFile = File(item.filePath)
                if (!audioFile.isFile || !audioFile.canRead() || audioFile.length() <= 0L) {
                    failed++
                    permanentFailed++
                    markPermanentFailure(item.localId, item.attemptCount + 1, "LOCAL_FILE_MISSING")
                    FdbLogger.w(
                        TAG,
                        "Segment seq=${item.seqNo} local WAV missing or unreadable; marked FAILED_PERMANENT",
                    )
                    continue
                }

                val targetSpaceSlug = item.spaceSlug?.trim()?.takeIf { it.isNotEmpty() }
                    ?: defaultSpaceSlug?.trim()?.takeIf { it.isNotEmpty() }
                if (targetSpaceSlug == null) {
                    failed++
                    val nextAttempt = item.attemptCount + 1
                    val backoff = computeBackoffMs(nextAttempt)
                    recordRetryFailure(
                        localId = item.localId,
                        attemptCount = nextAttempt,
                        nextRetryAtMs = clockMs() + backoff,
                        errorCode = "MISSING_SPACE_SLUG",
                    )
                    FdbLogger.w(
                        TAG,
                        "Segment seq=${item.seqNo} missing spaceSlug for VFS upload; preserving local WAV",
                    )
                    continue
                }

                val relPath = buildVfsAudioRelPath(remoteId, item.seqNo)
                when (
                    val blobRes = syncClient.uploadAudioSegmentFile(
                        endpoint = endpoint,
                        spaceSlug = targetSpaceSlug,
                        relPath = relPath,
                        audioFile = audioFile,
                    )
                ) {
                    is AppResult.Success -> {
                        val returnedId = blobRes.value.vfsFileId.trim()
                        if (returnedId.isEmpty()) {
                            failed++
                            val nextAttempt = item.attemptCount + 1
                            val backoff = computeBackoffMs(nextAttempt)
                            recordRetryFailure(
                                localId = item.localId,
                                attemptCount = nextAttempt,
                                nextRetryAtMs = clockMs() + backoff,
                                errorCode = "EMPTY_VFS_FILE_ID",
                            )
                            continue
                        }
                        vfsFileId = returnedId
                        recordUploadedVfsFileId(item.localId, returnedId, targetSpaceSlug)
                    }

                    is AppResult.Failure -> {
                        failed++
                        val permanent = handleUploadError(item, blobRes.error, stage = "vfs_upload")
                        if (permanent) permanentFailed++
                        // Local WAV file MUST remain intact on disk!
                        continue
                    }
                }
            }

            // Step 2: Register the segment metadata with the real non-empty vfsFileId
            val req = UploadCaptureSegmentRequest(
                seqNo = item.seqNo,
                startMs = item.startMs,
                endMs = item.endMs,
                sha256 = item.sha256,
                audioFingerprint = item.audioFingerprint,
                vfsFileId = vfsFileId,
                durationMs = item.durationMs,
                sizeBytes = item.sizeBytes,
            )
            val idempotencyKey = "seg-${remoteId}-${item.seqNo}-${item.sha256.take(12)}"
            when (val res = syncClient.uploadCaptureSegment(endpoint, remoteId, req, idempotencyKey)) {
                is AppResult.Success -> {
                    val ack = res.value
                    if (ack.isDuplicate || ack.dedupStatus == SegmentDedupStatus.DUP_EXACT) {
                        deduplicated++
                    } else {
                        uploaded++
                    }
                    // ONLY now (both binary upload AND segment registration succeeded) remove & delete WAV
                    removeById(item.localId)
                    deleteSegmentFileSafely(item.filePath)
                }

                is AppResult.Failure -> {
                    failed++
                    val permanent = handleUploadError(item, res.error, stage = "segment_register")
                    if (permanent) permanentFailed++
                    // Local WAV file MUST remain intact on disk!
                }
            }
        }

        SegmentUploadFlushReport(
            uploadedCount = uploaded,
            deduplicatedCount = deduplicated,
            failedCount = failed,
            remainingCount = pendingCount(),
            permanentFailedCount = permanentFailed,
        )
    }

    private fun handleUploadError(
        item: PendingUploadSegment,
        error: HumanError,
        stage: String,
    ): Boolean {
        val nextAttempt = item.attemptCount + 1
        val codeTag = extractHttpStatusCode(error)?.let { "HTTP_$it" } ?: error.recoveryAction.name
        return if (isPermanentClientFailure(error)) {
            markPermanentFailure(item.localId, nextAttempt, codeTag)
            FdbLogger.w(
                TAG,
                "Segment seq=${item.seqNo} $stage permanent failure ($codeTag); marked FAILED_PERMANENT and kept local WAV",
            )
            true
        } else {
            val backoff = computeBackoffMs(nextAttempt)
            val retryAt = clockMs() + backoff
            recordRetryFailure(
                localId = item.localId,
                attemptCount = nextAttempt,
                nextRetryAtMs = retryAt,
                errorCode = codeTag,
            )
            FdbLogger.w(
                TAG,
                "Segment seq=${item.seqNo} $stage failed (attempt=$nextAttempt, backoffMs=$backoff, code=$codeTag)",
            )
            false
        }
    }

    fun computeBackoffMs(attempt: Int): Long {
        if (attempt <= 1) return baseBackoffMs
        val shift = minOf(attempt - 1, 16)
        val raw = baseBackoffMs shl shift
        return minOf(raw, maxBackoffMs)
    }

    /**
     * Clears all pending and permanently failed entries, removes the persisted queue manifest,
     * and deletes all referenced local WAV files on disk (used on logout / session invalidation purge).
     */
    fun clearAllAndDeleteFiles() = synchronized(lock) {
        val filePaths = entries.map { it.filePath }
        entries.clear()
        for (path in filePaths) {
            deleteSegmentFileSafely(path)
        }
        runCatching {
            if (manifestFile.exists()) {
                manifestFile.delete()
            }
            queueDir.listFiles()?.forEach { child ->
                if (child.name.endsWith(".tmp")) {
                    child.delete()
                }
            }
        }
    }

    private fun deleteSegmentFileSafely(filePath: String) {
        val trimmed = filePath.trim()
        if (trimmed.isEmpty()) return
        runCatching {
            val file = File(trimmed)
            if (file.isFile) {
                file.delete()
            }
        }
    }

    private fun removeById(localId: String) = synchronized(lock) {
        if (entries.removeAll { it.localId == localId }) {
            persistLocked()
        }
    }

    private fun recordUploadedVfsFileId(
        localId: String,
        vfsFileId: String,
        spaceSlug: String,
    ) = synchronized(lock) {
        val idx = entries.indexOfFirst { it.localId == localId }
        if (idx >= 0) {
            entries[idx] = entries[idx].copy(
                uploadedVfsFileId = vfsFileId,
                spaceSlug = entries[idx].spaceSlug ?: spaceSlug,
            )
            persistLocked()
        }
    }

    private fun recordRetryFailure(
        localId: String,
        attemptCount: Int,
        nextRetryAtMs: Long,
        errorCode: String?,
    ) = synchronized(lock) {
        val idx = entries.indexOfFirst { it.localId == localId }
        if (idx >= 0) {
            entries[idx] = entries[idx].copy(
                attemptCount = attemptCount,
                nextRetryAtMs = nextRetryAtMs,
                lastErrorCode = errorCode,
            )
            persistLocked()
        }
    }

    private fun markPermanentFailure(
        localId: String,
        attemptCount: Int,
        errorCode: String?,
    ) = synchronized(lock) {
        val idx = entries.indexOfFirst { it.localId == localId }
        if (idx >= 0) {
            entries[idx] = entries[idx].copy(
                status = PendingSegmentUploadStatus.FAILED_PERMANENT,
                attemptCount = attemptCount,
                nextRetryAtMs = Long.MAX_VALUE,
                lastErrorCode = errorCode,
            )
            persistLocked()
        }
    }

    private fun loadFromDisk() {
        synchronized(lock) {
            entries.clear()
            if (!manifestFile.isFile) return
            val parsed = runCatching {
                val raw = manifestFile.readText(Charsets.UTF_8)
                json.decodeFromString(UploadQueueManifest.serializer(), raw)
            }.getOrNull()
            if (parsed != null) {
                entries.addAll(parsed.items)
            }
        }
    }

    private fun persistLocked() {
        if (!queueDir.exists()) {
            queueDir.mkdirs()
        }
        val payload = json.encodeToString(
            UploadQueueManifest.serializer(),
            UploadQueueManifest(items = entries.toList()),
        ).toByteArray(Charsets.UTF_8)
        val tmpFile = File(queueDir, ".queue_${UUID.randomUUID().toString().take(8)}.tmp")
        try {
            FileOutputStream(tmpFile).use { fos ->
                fos.write(payload)
                fos.flush()
                runCatching { fos.fd.sync() }
            }
            RollingSegmentWriter.atomicMove(tmpFile, manifestFile)
        } catch (ex: Exception) {
            runCatching { tmpFile.delete() }
            FdbLogger.e(TAG, "Failed to persist offline segment upload queue", ex)
        }
    }

    companion object {
        private const val TAG = "SegmentUploadQueue"
        const val MANIFEST_FILE_NAME = "upload_queue.json"

        private val HTTP_STATUS_REGEX = Regex("""status[=_\s]+(\d{3})""", RegexOption.IGNORE_CASE)
        private val PERMANENT_HTTP_STATUSES = setOf(400, 403, 404, 413, 422)

        fun buildVfsAudioRelPath(remoteSessionId: String, seqNo: Int): String {
            val safeSession = remoteSessionId.trim().replace(Regex("[^A-Za-z0-9_-]"), "_")
            return ".meetings/capture-sessions/$safeSession/seg_${seqNo.toString().padStart(5, '0')}.wav"
        }

        internal fun extractHttpStatusCode(error: HumanError): Int? {
            val diag = error.diagnostic ?: return null
            return HTTP_STATUS_REGEX.find(diag)?.groupValues?.getOrNull(1)?.toIntOrNull()
        }

        internal fun isPermanentClientFailure(error: HumanError): Boolean {
            val status = extractHttpStatusCode(error)
            if (status != null) {
                return status in PERMANENT_HTTP_STATUSES
            }
            return error.recoveryAction in setOf(
                ErrorRecoveryAction.FIX_INPUT,
                ErrorRecoveryAction.CONTACT_ADMIN,
                ErrorRecoveryAction.DISMISS,
            )
        }
    }
}
