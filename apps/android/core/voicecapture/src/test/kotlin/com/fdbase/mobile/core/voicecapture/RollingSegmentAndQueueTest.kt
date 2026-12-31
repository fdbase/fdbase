package com.fdbase.mobile.core.voicecapture

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorCause
import com.fdbase.mobile.core.common.ErrorLocale
import com.fdbase.mobile.core.common.HumanErrorPresenter
import com.fdbase.mobile.core.model.CaptureAudioSegmentInfo
import com.fdbase.mobile.core.model.CaptureSessionInfo
import com.fdbase.mobile.core.model.ProblemError
import com.fdbase.mobile.core.model.PromotedMeetingInfo
import com.fdbase.mobile.core.model.SegmentDedupStatus
import com.fdbase.mobile.core.network.CaptureSessionSyncClient
import com.fdbase.mobile.core.network.CreateCaptureSessionRequest
import com.fdbase.mobile.core.network.FinalizeCaptureSessionRequest
import com.fdbase.mobile.core.network.PromoteMeetingRequest
import com.fdbase.mobile.core.network.ServerEndpoint
import com.fdbase.mobile.core.network.UploadCaptureSegmentRequest
import com.fdbase.mobile.core.network.UploadedAudioBlobInfo
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class RollingSegmentAndQueueTest {

    private fun pcm16Frame(durationMs: Int, sampleRateHz: Int = 16_000, amplitude: Short = 4000): ByteArray {
        val sampleCount = (sampleRateHz * durationMs) / 1000
        val buf = ByteBuffer.allocate(sampleCount * 2).order(ByteOrder.LITTLE_ENDIAN)
        for (i in 0 until sampleCount) {
            buf.putShort(if (i % 2 == 0) amplitude else (-amplitude).toShort())
        }
        return buf.array()
    }

    private open class BaseFakeSyncClient : CaptureSessionSyncClient {
        override suspend fun createCaptureSession(
            endpoint: ServerEndpoint,
            request: CreateCaptureSessionRequest,
        ): AppResult<CaptureSessionInfo> = AppResult.Success(CaptureSessionInfo(id = "remote-cs-9"))

        override suspend fun uploadAudioSegmentFile(
            endpoint: ServerEndpoint,
            spaceSlug: String,
            relPath: String,
            audioFile: File,
            mimeType: String,
        ): AppResult<UploadedAudioBlobInfo> = AppResult.Success(
            UploadedAudioBlobInfo(
                vfsFileId = "11111111-1111-4111-8111-111111111111",
                spaceSlug = spaceSlug,
                relPath = relPath,
                sizeBytes = audioFile.length(),
            ),
        )

        override suspend fun uploadCaptureSegment(
            endpoint: ServerEndpoint,
            sessionId: String,
            request: UploadCaptureSegmentRequest,
            idempotencyKey: String?,
        ): AppResult<CaptureAudioSegmentInfo> = AppResult.Success(
            CaptureAudioSegmentInfo(
                id = "srv-seg-${request.seqNo}",
                sessionId = sessionId,
                seqNo = request.seqNo,
                startMs = request.startMs,
                endMs = request.endMs,
                sha256 = request.sha256,
                vfsFileId = request.vfsFileId,
                dedupStatus = SegmentDedupStatus.UNIQUE,
                isDuplicate = false,
            ),
        )

        override suspend fun finalizeCaptureSession(
            endpoint: ServerEndpoint,
            sessionId: String,
            request: FinalizeCaptureSessionRequest,
        ): AppResult<CaptureSessionInfo> = AppResult.Success(CaptureSessionInfo(id = sessionId))

        override suspend fun fetchCaptureSession(
            endpoint: ServerEndpoint,
            sessionId: String,
        ): AppResult<CaptureSessionInfo> = AppResult.Success(CaptureSessionInfo(id = sessionId))

        override suspend fun promoteMeeting(
            endpoint: ServerEndpoint,
            meetingId: String,
            request: PromoteMeetingRequest,
            idempotencyKey: String?,
        ): AppResult<PromotedMeetingInfo> = AppResult.Success(PromotedMeetingInfo(id = "mtg-2"))
    }

    @Test
    fun `RollingSegmentWriter atomically writes WAV with valid RIFF header, 64-hex SHA-256, and env32 v1 fingerprint`(@TempDir tempDir: File) {
        val writer = RollingSegmentWriter(
            segmentsDir = tempDir,
            sessionId = "sess-1",
            config = SegmentWriterConfig(
                sampleRateHz = 16_000,
                minSegmentDurationMs = 30_000L,
                maxSegmentDurationMs = 60_000L,
                minFreeStorageBytes = 1024L,
            ),
            storageSpaceProvider = object : StorageSpaceProvider {
                override fun usableBytes(directory: File): Long = 100L * 1024L * 1024L
            },
        )

        // Append 29 seconds of speech -> should not roll yet
        repeat(29) {
            assertNull(writer.appendPcm16Le(pcm16Frame(1_000), isSpeechFrame = true))
        }
        // 30th second is silence -> rolls cleanly at 30s silence boundary
        val sealed = writer.appendPcm16Le(pcm16Frame(1_000, amplitude = 0), isSpeechFrame = false)
        assertNotNull(sealed)
        val seg = sealed!!
        assertEquals(1, seg.seqNo)
        assertEquals(0L, seg.startMs)
        assertEquals(30_000L, seg.endMs)
        assertEquals(30_000L, seg.durationMs)
        assertEquals(64, seg.sha256.length)
        assertTrue(seg.sha256.matches(Regex("[0-9a-f]{64}")))
        assertNotNull(AudioFingerprint.parseEnv32V1(seg.audioFingerprint))

        // Verify atomic WAV file on disk and zero residual .tmp files
        val wavFile = File(seg.filePath)
        assertTrue(wavFile.isFile)
        val raw = wavFile.readBytes()
        assertEquals("RIFF", String(raw, 0, 4, Charsets.US_ASCII))
        assertEquals("WAVE", String(raw, 8, 4, Charsets.US_ASCII))
        assertEquals(seg.sha256, RollingSegmentWriter.sha256Hex(raw))
        val leftoverTmp = tempDir.listFiles()?.filter { it.name.endsWith(".tmp") }.orEmpty()
        assertTrue(leftoverTmp.isEmpty(), "Expected zero leftover .tmp files after atomic rename")
    }

    @Test
    fun `RollingSegmentWriter hard-rolls at 60s continuous speech and protects against low storage`(@TempDir tempDir: File) {
        var usable = 200L * 1024L * 1024L
        val writer = RollingSegmentWriter(
            segmentsDir = tempDir,
            sessionId = "sess-2",
            config = SegmentWriterConfig(
                sampleRateHz = 16_000,
                minSegmentDurationMs = 30_000L,
                maxSegmentDurationMs = 60_000L,
                minFreeStorageBytes = 50L * 1024L * 1024L,
            ),
            storageSpaceProvider = object : StorageSpaceProvider {
                override fun usableBytes(directory: File): Long = usable
            },
        )

        var sealedAtSecond = -1
        for (sec in 1..60) {
            val res = writer.appendPcm16Le(pcm16Frame(1_000), isSpeechFrame = true)
            if (res != null) {
                sealedAtSecond = sec
                assertEquals(60_000L, res.durationMs)
            }
        }
        assertEquals(60, sealedAtSecond, "Continuous speech must hard-roll at 60s")

        // Simulate low storage -> throws LowStorageException
        usable = 10L * 1024L * 1024L
        assertThrows(LowStorageException::class.java) {
            writer.appendPcm16Le(pcm16Frame(1_000), isSpeechFrame = true)
        }
    }

    @Test
    fun `PersistentSegmentUploadQueue uploads WAV binary first, registers segment with real vfsFileId, then deletes local WAV`(@TempDir tempDir: File) =
        runTest {
            val clock = AtomicLong(1_000_000L)
            val queueDir = File(tempDir, "queue")

            val wav1 = File(tempDir, "seg_00001.wav").apply { writeBytes(byteArrayOf(1, 2, 3, 4)) }
            val wav2 = File(tempDir, "seg_00002.wav").apply { writeBytes(byteArrayOf(5, 6, 7, 8)) }

            val seg1 = SealedAudioSegment(
                sessionId = "local-1",
                seqNo = 1,
                startMs = 0L,
                endMs = 30_000L,
                durationMs = 30_000L,
                sizeBytes = 4L,
                sha256 = "b".repeat(64),
                audioFingerprint = AudioFingerprint.ALL_ZERO_ENV32_V1,
                filePath = wav1.absolutePath,
                speechRatio = 0.8,
            )
            val seg2 = seg1.copy(
                seqNo = 2,
                startMs = 30_000L,
                endMs = 60_000L,
                sha256 = "c".repeat(64),
                filePath = wav2.absolutePath,
            )

            // Enqueue offline (remoteSessionId = null)
            val queue1 = PersistentSegmentUploadQueue(queueDir, clockMs = { clock.get() })
            queue1.enqueue(seg1, remoteSessionId = null, spaceSlug = "personal-u1")
            queue1.enqueue(seg2, remoteSessionId = null, spaceSlug = "personal-u1")
            queue1.enqueue(seg1, remoteSessionId = null, spaceSlug = "personal-u1") // idempotent duplicate
            assertEquals(2, queue1.pendingCount())

            // Simulate process restart by re-instantiating from disk
            val queue2 = PersistentSegmentUploadQueue(
                queueDir = queueDir,
                baseBackoffMs = 2_000L,
                maxBackoffMs = 30_000L,
                clockMs = { clock.get() },
            )
            assertEquals(2, queue2.pendingCount())
            queue2.bindRemoteSessionId("local-1", "remote-cs-9", spaceSlug = "personal-u1")

            var failCalls = true
            val events = CopyOnWriteArrayList<String>()
            val capturedVfsIds = mutableMapOf<Int, String?>()

            val fakeClient = object : BaseFakeSyncClient() {
                override suspend fun uploadAudioSegmentFile(
                    endpoint: ServerEndpoint,
                    spaceSlug: String,
                    relPath: String,
                    audioFile: File,
                    mimeType: String,
                ): AppResult<UploadedAudioBlobInfo> {
                    assertTrue(audioFile.isFile, "WAV file MUST still exist on disk during binary upload")
                    events.add("blob:${audioFile.name}:$spaceSlug")
                    if (failCalls) {
                        return AppResult.Failure(
                            HumanErrorPresenter.present(ErrorCause.NetworkUnavailable("offline"), ErrorLocale.ZH),
                        )
                    }
                    val vfsId = if (audioFile.name.contains("00001")) {
                        "11111111-1111-4111-8111-111111111111"
                    } else {
                        "22222222-2222-4222-8222-222222222222"
                    }
                    return AppResult.Success(
                        UploadedAudioBlobInfo(
                            vfsFileId = vfsId,
                            spaceSlug = spaceSlug,
                            relPath = relPath,
                            sizeBytes = audioFile.length(),
                        ),
                    )
                }

                override suspend fun uploadCaptureSegment(
                    endpoint: ServerEndpoint,
                    sessionId: String,
                    request: UploadCaptureSegmentRequest,
                    idempotencyKey: String?,
                ): AppResult<CaptureAudioSegmentInfo> {
                    events.add("register:${request.seqNo}:${request.vfsFileId}")
                    capturedVfsIds[request.seqNo] = request.vfsFileId
                    // Local WAV MUST still exist until register returns Success
                    val fileForSeq = if (request.seqNo == 1) wav1 else wav2
                    assertTrue(fileForSeq.exists(), "Local WAV must not be deleted before segment registration succeeds")
                    val isDup = request.seqNo == 2
                    return AppResult.Success(
                        CaptureAudioSegmentInfo(
                            id = "srv-seg-${request.seqNo}",
                            sessionId = sessionId,
                            seqNo = request.seqNo,
                            startMs = request.startMs,
                            endMs = request.endMs,
                            sha256 = request.sha256,
                            vfsFileId = request.vfsFileId,
                            dedupStatus = if (isDup) SegmentDedupStatus.DUP_EXACT else SegmentDedupStatus.UNIQUE,
                            duplicateOfSegmentId = if (isDup) "srv-seg-existing" else null,
                            isDuplicate = isDup,
                        ),
                    )
                }
            }

            val endpoint = ServerEndpoint("srv-1", "https://box.example.com")

            // Attempt 1 fails on VFS binary upload -> backoff scheduled, local WAVs 100% preserved
            val r1 = queue2.flushDue(endpoint, fakeClient)
            assertEquals(2, r1.failedCount)
            assertEquals(2, r1.remainingCount)
            assertTrue(wav1.exists(), "WAV 1 must be preserved when VFS upload fails")
            assertTrue(wav2.exists(), "WAV 2 must be preserved when VFS upload fails")

            // Before backoff elapses -> 0 attempts made
            failCalls = false
            events.clear()
            clock.addAndGet(1_000L)
            val rNotDue = queue2.flushDue(endpoint, fakeClient)
            assertEquals(0, rNotDue.uploadedCount)
            assertEquals(2, rNotDue.remainingCount)
            assertTrue(events.isEmpty())

            // After backoff elapses -> VFS binary uploaded first, then segment registered with real vfsFileId, then WAV deleted
            clock.addAndGet(1_500L)
            val r2 = queue2.flushDue(endpoint, fakeClient)
            assertEquals(1, r2.uploadedCount)
            assertEquals(1, r2.deduplicatedCount)
            assertEquals(0, r2.failedCount)
            assertEquals(0, r2.remainingCount)
            assertEquals("11111111-1111-4111-8111-111111111111", capturedVfsIds[1])
            assertEquals("22222222-2222-4222-8222-222222222222", capturedVfsIds[2])
            assertEquals(
                listOf(
                    "blob:seg_00001.wav:personal-u1",
                    "register:1:11111111-1111-4111-8111-111111111111",
                    "blob:seg_00002.wav:personal-u1",
                    "register:2:22222222-2222-4222-8222-222222222222",
                ),
                events,
            )
            assertFalse(wav1.exists(), "ACKed UNIQUE segment WAV file must be deleted after both steps succeed")
            assertFalse(wav2.exists(), "ACKed DUP_EXACT segment WAV file must be deleted after both steps succeed")
        }

    @Test
    fun `PersistentSegmentUploadQueue preserves local WAV when VFS upload succeeds but segment registration fails, and resumes without re-uploading blob`(@TempDir tempDir: File) =
        runTest {
            val clock = AtomicLong(10_000L)
            val queueDir = File(tempDir, "queue")
            val wavFile = File(tempDir, "seg_00001.wav").apply { writeBytes(byteArrayOf(11, 22, 33, 44)) }
            val seg = SealedAudioSegment(
                sessionId = "local-2",
                seqNo = 1,
                startMs = 0L,
                endMs = 15_000L,
                durationMs = 15_000L,
                sizeBytes = 4L,
                sha256 = "e".repeat(64),
                audioFingerprint = AudioFingerprint.ALL_ZERO_ENV32_V1,
                filePath = wavFile.absolutePath,
                speechRatio = 0.7,
            )

            val queue = PersistentSegmentUploadQueue(queueDir, clockMs = { clock.get() })
            queue.enqueue(seg, remoteSessionId = "cs-1", spaceSlug = "personal-u1")

            val blobUploads = AtomicInteger(0)
            var failRegister = true
            val client = object : BaseFakeSyncClient() {
                override suspend fun uploadAudioSegmentFile(
                    endpoint: ServerEndpoint,
                    spaceSlug: String,
                    relPath: String,
                    audioFile: File,
                    mimeType: String,
                ): AppResult<UploadedAudioBlobInfo> {
                    blobUploads.incrementAndGet()
                    return AppResult.Success(
                        UploadedAudioBlobInfo(
                            vfsFileId = "33333333-3333-4333-8333-333333333333",
                            spaceSlug = spaceSlug,
                            relPath = relPath,
                            sizeBytes = audioFile.length(),
                        ),
                    )
                }

                override suspend fun uploadCaptureSegment(
                    endpoint: ServerEndpoint,
                    sessionId: String,
                    request: UploadCaptureSegmentRequest,
                    idempotencyKey: String?,
                ): AppResult<CaptureAudioSegmentInfo> {
                    assertEquals("33333333-3333-4333-8333-333333333333", request.vfsFileId)
                    if (failRegister) {
                        return AppResult.Failure(
                            HumanErrorPresenter.present(ErrorCause.HttpStatus(503, "busy"), ErrorLocale.ZH),
                        )
                    }
                    return super.uploadCaptureSegment(endpoint, sessionId, request, idempotencyKey)
                }
            }

            val endpoint = ServerEndpoint("srv-1", "https://box.example.com")
            val r1 = queue.flushDue(endpoint, client)
            assertEquals(1, r1.failedCount)
            assertEquals(1, r1.remainingCount)
            assertEquals(1, blobUploads.get())
            assertTrue(wavFile.exists(), "Local WAV MUST NOT be deleted when segment registration fails")

            // Retry after backoff -> reuses persisted vfsFileId without re-uploading blob, then deletes WAV
            failRegister = false
            clock.addAndGet(5_000L)
            val r2 = queue.flushDue(endpoint, client)
            assertEquals(1, r2.uploadedCount)
            assertEquals(0, r2.remainingCount)
            assertEquals(1, blobUploads.get(), "Already-uploaded VFS blob should not be uploaded twice")
            assertFalse(wavFile.exists(), "Local WAV should be deleted once segment registration succeeds")
        }

    @Test
    fun `concurrent flushDue calls are serialized by Mutex and never double-upload`(@TempDir tempDir: File) =
        runTest {
            val queueDir = File(tempDir, "queue")
            val wavFile = File(tempDir, "seg_00001.wav").apply { writeBytes(byteArrayOf(1, 2, 3, 4)) }
            val seg = SealedAudioSegment(
                sessionId = "local-mutex",
                seqNo = 1,
                startMs = 0L,
                endMs = 10_000L,
                durationMs = 10_000L,
                sizeBytes = 4L,
                sha256 = "f".repeat(64),
                audioFingerprint = AudioFingerprint.ALL_ZERO_ENV32_V1,
                filePath = wavFile.absolutePath,
                speechRatio = 0.6,
            )

            val queue = PersistentSegmentUploadQueue(queueDir)
            queue.enqueue(seg, remoteSessionId = "cs-mutex", spaceSlug = "personal-u1")

            val blobCount = AtomicInteger(0)
            val registerCount = AtomicInteger(0)
            val slowClient = object : BaseFakeSyncClient() {
                override suspend fun uploadAudioSegmentFile(
                    endpoint: ServerEndpoint,
                    spaceSlug: String,
                    relPath: String,
                    audioFile: File,
                    mimeType: String,
                ): AppResult<UploadedAudioBlobInfo> {
                    blobCount.incrementAndGet()
                    delay(40)
                    return super.uploadAudioSegmentFile(endpoint, spaceSlug, relPath, audioFile, mimeType)
                }

                override suspend fun uploadCaptureSegment(
                    endpoint: ServerEndpoint,
                    sessionId: String,
                    request: UploadCaptureSegmentRequest,
                    idempotencyKey: String?,
                ): AppResult<CaptureAudioSegmentInfo> {
                    registerCount.incrementAndGet()
                    delay(40)
                    return super.uploadCaptureSegment(endpoint, sessionId, request, idempotencyKey)
                }
            }

            val endpoint = ServerEndpoint("srv-1", "https://box.example.com")
            val reports = listOf(
                async(Dispatchers.Default) { queue.flushDue(endpoint, slowClient, forceAll = true) },
                async(Dispatchers.Default) { queue.flushDue(endpoint, slowClient, forceAll = true) },
                async(Dispatchers.Default) { queue.flushDue(endpoint, slowClient, forceAll = true) },
            ).awaitAll()

            assertEquals(1, blobCount.get(), "Mutex must prevent concurrent duplicate binary uploads")
            assertEquals(1, registerCount.get(), "Mutex must prevent concurrent duplicate segment registrations")
            assertEquals(1, reports.sumOf { it.uploadedCount })
            assertEquals(0, queue.pendingCount())
            assertFalse(wavFile.exists())
        }

    @Test
    fun `permanent 4xx errors trip circuit breaker to FAILED_PERMANENT, stop retrying, and keep local WAV intact`(@TempDir tempDir: File) =
        runTest {
            val clock = AtomicLong(100_000L)
            val queueDir = File(tempDir, "queue")
            val wavFile = File(tempDir, "seg_4xx.wav").apply { writeBytes(byteArrayOf(7, 7, 7, 7)) }
            val seg = SealedAudioSegment(
                sessionId = "local-4xx",
                seqNo = 1,
                startMs = 0L,
                endMs = 12_000L,
                durationMs = 12_000L,
                sizeBytes = 4L,
                sha256 = "9".repeat(64),
                audioFingerprint = AudioFingerprint.ALL_ZERO_ENV32_V1,
                filePath = wavFile.absolutePath,
                speechRatio = 0.5,
            )

            val queue = PersistentSegmentUploadQueue(queueDir, clockMs = { clock.get() })
            queue.enqueue(seg, remoteSessionId = "cs-4xx", spaceSlug = "personal-u1")

            val calls = AtomicInteger(0)
            val client403 = object : BaseFakeSyncClient() {
                override suspend fun uploadAudioSegmentFile(
                    endpoint: ServerEndpoint,
                    spaceSlug: String,
                    relPath: String,
                    audioFile: File,
                    mimeType: String,
                ): AppResult<UploadedAudioBlobInfo> {
                    calls.incrementAndGet()
                    return AppResult.Failure(
                        HumanErrorPresenter.present(
                            ErrorCause.Problem(
                                ProblemError(
                                    status = 403,
                                    code = "forbidden",
                                    title = "Forbidden",
                                    detail = "no write access",
                                ),
                            ),
                            ErrorLocale.ZH,
                        ),
                    )
                }
            }

            val endpoint = ServerEndpoint("srv-1", "https://box.example.com")
            val r1 = queue.flushDue(endpoint, client403)
            assertEquals(1, r1.failedCount)
            assertEquals(1, r1.permanentFailedCount)
            assertEquals(0, r1.remainingCount)
            assertEquals(1, queue.permanentFailedCount())
            assertEquals(PendingSegmentUploadStatus.FAILED_PERMANENT, queue.pendingItems().single().status)
            assertTrue(wavFile.exists(), "Local WAV MUST remain intact on permanent 4xx failure")

            // Subsequent flushDue (even with forceAll=true) must NOT retry permanently failed entries
            clock.addAndGet(1_000_000L)
            val r2 = queue.flushDue(endpoint, client403, forceAll = true)
            assertEquals(0, r2.failedCount)
            assertEquals(1, calls.get(), "Permanently failed item must not burn battery with infinite retries")
            assertTrue(wavFile.exists())

            // Explicit manual retry resets status back to PENDING
            assertEquals(1, queue.retryPermanentFailures())
            assertEquals(1, queue.pendingCount())
            assertEquals(0, queue.permanentFailedCount())
        }

    @Test
    fun `PersistentSegmentUploadQueue clearAllAndDeleteFiles wipes queued WAV files and manifest`(@TempDir tempDir: File) {
        val queueDir = File(tempDir, "queue")
        val wavFile = File(tempDir, "pending_seg.wav").apply { writeBytes(byteArrayOf(9, 8, 7, 6)) }
        val seg = SealedAudioSegment(
            sessionId = "local-purge",
            seqNo = 1,
            startMs = 0L,
            endMs = 15_000L,
            durationMs = 15_000L,
            sizeBytes = 4L,
            sha256 = "d".repeat(64),
            audioFingerprint = AudioFingerprint.ALL_ZERO_ENV32_V1,
            filePath = wavFile.absolutePath,
            speechRatio = 0.5,
        )

        val queue = PersistentSegmentUploadQueue(queueDir)
        queue.enqueue(seg, remoteSessionId = "cs-1", spaceSlug = "personal-u1")
        assertTrue(wavFile.exists())
        assertTrue(File(queueDir, PersistentSegmentUploadQueue.MANIFEST_FILE_NAME).exists())

        queue.clearAllAndDeleteFiles()
        assertEquals(0, queue.pendingCount())
        assertFalse(wavFile.exists(), "Purged WAV file must be removed from disk")
        assertFalse(File(queueDir, PersistentSegmentUploadQueue.MANIFEST_FILE_NAME).exists())
    }
}
