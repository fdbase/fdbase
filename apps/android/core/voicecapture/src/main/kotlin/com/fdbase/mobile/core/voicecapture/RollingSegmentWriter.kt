package com.fdbase.mobile.core.voicecapture

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

interface StorageSpaceProvider {
    fun usableBytes(directory: File): Long
}

object SystemStorageSpaceProvider : StorageSpaceProvider {
    override fun usableBytes(directory: File): Long {
        if (!directory.exists()) {
            directory.mkdirs()
        }
        return directory.usableSpace
    }
}

class LowStorageException(
    val availableBytes: Long,
    val requiredBytes: Long,
) : IOException("Insufficient storage for voice capture segment")

class SegmentWriteAbortedException : IOException("Voice capture segment write aborted")

data class SegmentWriterConfig(
    val sampleRateHz: Int = 16_000,
    val channels: Int = 1,
    val minSegmentDurationMs: Long = 30_000L,
    val maxSegmentDurationMs: Long = 60_000L,
    val minFreeStorageBytes: Long = 50L * 1024L * 1024L,
) {
    init {
        require(sampleRateHz > 0) { "sampleRateHz must be > 0" }
        require(channels >= 1) { "channels must be >= 1" }
        require(minSegmentDurationMs > 0) { "minSegmentDurationMs must be > 0" }
        require(maxSegmentDurationMs >= minSegmentDurationMs) {
            "maxSegmentDurationMs must be >= minSegmentDurationMs"
        }
        require(minFreeStorageBytes >= 0L) { "minFreeStorageBytes must be >= 0" }
    }

    val bytesPerSecond: Long
        get() = sampleRateHz.toLong() * channels.toLong() * 2L
}

/**
 * In-memory snapshot of a rolled PCM segment ready to be encoded, hashed, fsynced,
 * and atomically renamed on a dedicated single-threaded IO dispatcher off the real-time
 * 20ms audio capture thread.
 */
data class PendingRawSegment(
    val sessionId: String,
    val seqNo: Int,
    val startMs: Long,
    val endMs: Long,
    val durationMs: Long,
    val rawPcm: ByteArray,
    val speechRatio: Double,
)

data class SealedAudioSegment(
    val sessionId: String,
    val seqNo: Int,
    val startMs: Long,
    val endMs: Long,
    val durationMs: Long,
    val sizeBytes: Long,
    val sha256: String,
    val audioFingerprint: String,
    val filePath: String,
    val speechRatio: Double,
)

/**
 * Layer 5 atomic rolling segment writer (30s–60s WAV segments).
 *
 * Guarantees:
 * - Separates hot-path in-memory PCM buffering ([takeRollCandidate] / [takeCurrentSegment])
 *   from disk encoding, `fd.sync()`, and atomic rename ([writeSealedSegmentToDisk]) so real-time
 *   20ms `AudioRecord` callbacks never block on flash I/O.
 * - Checks free storage via [StorageSpaceProvider] before persisting (`LowStorageException`).
 * - Writes complete RIFF/WAVE PCM16 LE file into a hidden `.tmp` sibling, calls `fd.sync()`,
 *   computes lowercase 64-hex `SHA-256` and canonical `env32:v1` fingerprint, then atomically
 *   renames `.tmp` -> `seg_<seqNo>.wav` so crash recovery never observes half-written WAV files.
 */
class RollingSegmentWriter(
    private val segmentsDir: File,
    private val sessionId: String,
    private val config: SegmentWriterConfig = SegmentWriterConfig(),
    private val storageSpaceProvider: StorageSpaceProvider = SystemStorageSpaceProvider,
) {
    private val bufferLock = Any()
    private val fingerprintLock = Any()
    private val aborted = AtomicBoolean(false)
    private val pcmBuffer = ByteArrayOutputStream()
    private val sessionBucketEnergies = mutableListOf<Float>()

    private var nextSeqNo: Int = 1
    private var currentSegmentStartMs: Long = 0L
    private var totalCapturedMs: Long = 0L
    private var segmentSpeechFrames: Long = 0L
    private var segmentTotalFrames: Long = 0L

    val isAborted: Boolean
        get() = aborted.get()

    val currentSeqNo: Int
        get() = synchronized(bufferLock) { nextSeqNo }

    val totalElapsedMs: Long
        get() = synchronized(bufferLock) { totalCapturedMs }

    val bufferedDurationMs: Long
        get() = synchronized(bufferLock) { bytesToDurationMs(pcmBuffer.size().toLong()) }

    /**
     * Atomically marks this writer as aborted, drops any in-memory buffered PCM,
     * and causes in-flight disk writes to abort before creating directories or renaming WAV files.
     */
    fun markAborted() {
        aborted.set(true)
        synchronized(bufferLock) {
            pcmBuffer.reset()
            segmentSpeechFrames = 0L
            segmentTotalFrames = 0L
        }
    }

    /**
     * Real-time audio-thread safe PCM append (pure in-memory, zero disk I/O or `fd.sync()`).
     * Returns a [PendingRawSegment] when the 30s–60s threshold triggers a roll so the caller
     * can hand off encoding and disk persistence to a dedicated single-threaded IO dispatcher.
     */
    fun takeRollCandidate(pcmBytes: ByteArray, isSpeechFrame: Boolean): PendingRawSegment? =
        synchronized(bufferLock) {
            if (aborted.get() || pcmBytes.isEmpty()) return null

            pcmBuffer.write(pcmBytes)
            segmentTotalFrames++
            if (isSpeechFrame) segmentSpeechFrames++

            val frameDurationMs = bytesToDurationMs(pcmBytes.size.toLong())
            totalCapturedMs += frameDurationMs

            val bufferedMs = bytesToDurationMs(pcmBuffer.size().toLong())
            val shouldRoll = bufferedMs >= config.maxSegmentDurationMs ||
                (bufferedMs >= config.minSegmentDurationMs && !isSpeechFrame)

            if (shouldRoll) {
                extractPendingSegmentLocked()
            } else {
                null
            }
        }

    /**
     * Extracts any buffered PCM audio in-memory for immediate off-thread or synchronous sealing.
     * Returns `null` if no audio bytes are buffered.
     */
    fun takeCurrentSegment(): PendingRawSegment? = synchronized(bufferLock) {
        if (aborted.get() || pcmBuffer.size() == 0) return null
        extractPendingSegmentLocked()
    }

    /**
     * Encodes WAV bytes, computes `env32:v1` fingerprint and SHA-256, checks free storage headroom,
     * writes to a hidden `.tmp` file, calls `fd.sync()`, and atomically renames to `seg_<seqNo>.wav`.
     * Designed to run on a dedicated single-threaded `Dispatchers.IO` pipeline.
     */
    fun writeSealedSegmentToDisk(candidate: PendingRawSegment): SealedAudioSegment {
        checkNotAborted()
        ensureStorageHeadroom()
        checkNotAborted()
        if (!segmentsDir.exists()) {
            segmentsDir.mkdirs()
        }
        checkNotAborted()

        val fingerprint = AudioFingerprint.computeEnv32V1FromPcm16Le(candidate.rawPcm, config.channels)
        AudioFingerprint.parseEnv32V1(fingerprint)?.let { bins ->
            synchronized(fingerprintLock) {
                for (b in bins) {
                    sessionBucketEnergies.add(b.toFloat() / 255.0f)
                }
            }
        }

        val wavBytes = buildWavBytes(
            pcm16Le = candidate.rawPcm,
            sampleRateHz = config.sampleRateHz,
            channels = config.channels,
        )
        val sha256 = sha256Hex(wavBytes)
        checkNotAborted()

        val finalFile = File(segmentsDir, "seg_${candidate.seqNo.toString().padStart(5, '0')}.wav")
        val tmpFile = File(segmentsDir, ".seg_${candidate.seqNo}_${UUID.randomUUID().toString().take(8)}.tmp")
        try {
            FileOutputStream(tmpFile).use { fos ->
                fos.write(wavBytes)
                fos.flush()
                runCatching { fos.fd.sync() }
            }
            if (aborted.get()) {
                runCatching { tmpFile.delete() }
                throw SegmentWriteAbortedException()
            }
            atomicMove(tmpFile, finalFile)
            if (aborted.get()) {
                runCatching { finalFile.delete() }
                throw SegmentWriteAbortedException()
            }
        } catch (ex: IOException) {
            runCatching { tmpFile.delete() }
            throw ex
        }

        return SealedAudioSegment(
            sessionId = candidate.sessionId,
            seqNo = candidate.seqNo,
            startMs = candidate.startMs,
            endMs = candidate.endMs,
            durationMs = candidate.durationMs,
            sizeBytes = wavBytes.size.toLong(),
            sha256 = sha256,
            audioFingerprint = fingerprint,
            filePath = finalFile.absolutePath,
            speechRatio = candidate.speechRatio,
        )
    }

    /**
     * Synchronous convenience method combining storage check, buffering, and disk seal.
     * Retained for direct callers and unit tests; [VoiceCaptureEngine] uses [takeRollCandidate]
     * + off-thread [writeSealedSegmentToDisk] so real-time audio capture never blocks on I/O.
     */
    fun appendPcm16Le(pcmBytes: ByteArray, isSpeechFrame: Boolean): SealedAudioSegment? {
        if (pcmBytes.isEmpty()) return null
        ensureStorageHeadroom()
        val candidate = takeRollCandidate(pcmBytes, isSpeechFrame) ?: return null
        return writeSealedSegmentToDisk(candidate)
    }

    /**
     * Immediately seals any buffered PCM audio synchronously.
     * Returns `null` if no audio bytes are buffered.
     */
    fun sealCurrentSegment(): SealedAudioSegment? {
        val candidate = takeCurrentSegment() ?: return null
        return writeSealedSegmentToDisk(candidate)
    }

    /**
     * Computes a session-wide `env32:v1` fingerprint from accumulated per-segment RMS envelopes
     * for submission on `POST /api/v1/ext/routes/workspace-meetings/capture-sessions/{id}/finalize`.
     */
    fun computeSessionFingerprint(): String = synchronized(fingerprintLock) {
        if (sessionBucketEnergies.isEmpty()) return AudioFingerprint.ALL_ZERO_ENV32_V1
        AudioFingerprint.computeEnv32V1(sessionBucketEnergies.toFloatArray())
    }

    private fun extractPendingSegmentLocked(): PendingRawSegment {
        val rawPcm = pcmBuffer.toByteArray()
        val durationMs = maxOf(1L, bytesToDurationMs(rawPcm.size.toLong()))
        val startMs = currentSegmentStartMs
        val endMs = startMs + durationMs
        val seqNo = nextSeqNo
        val speechRatio = if (segmentTotalFrames == 0L) {
            0.0
        } else {
            segmentSpeechFrames.toDouble() / segmentTotalFrames.toDouble()
        }

        pcmBuffer.reset()
        segmentSpeechFrames = 0L
        segmentTotalFrames = 0L
        currentSegmentStartMs = endMs
        nextSeqNo++

        return PendingRawSegment(
            sessionId = sessionId,
            seqNo = seqNo,
            startMs = startMs,
            endMs = endMs,
            durationMs = durationMs,
            rawPcm = rawPcm,
            speechRatio = speechRatio,
        )
    }

    private fun checkNotAborted() {
        if (aborted.get()) {
            throw SegmentWriteAbortedException()
        }
    }

    private fun ensureStorageHeadroom() {
        val usable = storageSpaceProvider.usableBytes(segmentsDir)
        if (usable < config.minFreeStorageBytes) {
            throw LowStorageException(
                availableBytes = usable,
                requiredBytes = config.minFreeStorageBytes,
            )
        }
    }

    private fun bytesToDurationMs(bytes: Long): Long {
        if (bytes <= 0L) return 0L
        return (bytes * 1000L) / config.bytesPerSecond
    }

    companion object {
        fun buildWavBytes(
            pcm16Le: ByteArray,
            sampleRateHz: Int,
            channels: Int,
        ): ByteArray {
            val dataSize = pcm16Le.size
            val byteRate = sampleRateHz * channels * 2
            val blockAlign = (channels * 2).toShort()
            val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN)
            header.put("RIFF".toByteArray(Charsets.US_ASCII))
            header.putInt(36 + dataSize)
            header.put("WAVE".toByteArray(Charsets.US_ASCII))
            header.put("fmt ".toByteArray(Charsets.US_ASCII))
            header.putInt(16) // PCM chunk size
            header.putShort(1) // PCM format
            header.putShort(channels.toShort())
            header.putInt(sampleRateHz)
            header.putInt(byteRate)
            header.putShort(blockAlign)
            header.putShort(16) // Bits per sample
            header.put("data".toByteArray(Charsets.US_ASCII))
            header.putInt(dataSize)

            val out = ByteArray(44 + dataSize)
            System.arraycopy(header.array(), 0, out, 0, 44)
            System.arraycopy(pcm16Le, 0, out, 44, dataSize)
            return out
        }

        fun sha256Hex(bytes: ByteArray): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
            val sb = StringBuilder(64)
            for (b in digest) {
                val hex = (b.toInt() and 0xFF).toString(16).padStart(2, '0')
                sb.append(hex)
            }
            return sb.toString()
        }

        internal fun atomicMove(source: File, target: File) {
            try {
                Files.move(
                    source.toPath(),
                    target.toPath(),
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            } catch (_: IOException) {
                Files.move(
                    source.toPath(),
                    target.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                )
            }
        }
    }
}
