package com.fdbase.mobile.core.voicecapture

import android.telephony.TelephonyManager
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorCause
import com.fdbase.mobile.core.common.ErrorLocale
import com.fdbase.mobile.core.common.HumanErrorPresenter
import com.fdbase.mobile.core.model.AudioRouteKind
import com.fdbase.mobile.core.model.CaptureAudioSegmentInfo
import com.fdbase.mobile.core.model.CaptureInterruptionReason
import com.fdbase.mobile.core.model.CaptureSessionInfo
import com.fdbase.mobile.core.model.CaptureSessionState
import com.fdbase.mobile.core.model.HardwareEffectsStatus
import com.fdbase.mobile.core.model.MeetingPromotionOptions
import com.fdbase.mobile.core.model.PromotedMeetingInfo
import com.fdbase.mobile.core.model.SegmentDedupStatus
import com.fdbase.mobile.core.model.VoiceCaptureErrorCode
import com.fdbase.mobile.core.network.CaptureSessionSyncClient
import com.fdbase.mobile.core.network.CreateCaptureSessionRequest
import com.fdbase.mobile.core.network.FinalizeCaptureSessionRequest
import com.fdbase.mobile.core.network.PromoteMeetingRequest
import com.fdbase.mobile.core.network.ServerEndpoint
import com.fdbase.mobile.core.network.UploadCaptureSegmentRequest
import com.fdbase.mobile.core.network.UploadedAudioBlobInfo
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class VoiceCaptureEngineSixLayerTest {

    private class FakeForegroundController(
        private val events: MutableList<String> = mutableListOf(),
    ) : MicrophoneForegroundController {
        override var isRunning: Boolean = false
        val notifications = mutableListOf<ForegroundCaptureNotification>()
        override fun startForegroundCapture(notification: ForegroundCaptureNotification): Boolean {
            isRunning = true
            notifications.add(notification)
            events.add("fgs_start")
            return true
        }
        override fun updateNotification(notification: ForegroundCaptureNotification) {
            notifications.add(notification)
        }
        override fun stopForegroundCapture() {
            isRunning = false
            events.add("fgs_stop")
        }
    }

    private class FakeAudioFocusController(
        var grantFocus: Boolean = true,
        private val events: MutableList<String> = mutableListOf(),
    ) : AudioFocusController {
        var listener: ((AudioFocusEvent) -> Unit)? = null
        var abandoned: Boolean = false
        var requestCount: Int = 0

        override fun requestFocus(listener: (AudioFocusEvent) -> Unit): Boolean {
            requestCount++
            events.add("focus_request")
            if (!grantFocus) return false
            this.listener = listener
            abandoned = false
            return true
        }
        override fun abandonFocus() {
            abandoned = true
            listener = null
            events.add("focus_abandon")
        }
    }

    private class FakeAudioRouteMonitor(
        var device: AudioInputDevice = AndroidAudioRouteMonitor.DEFAULT_BUILTIN_DEVICE,
        var allDevices: List<AudioInputDevice> = listOf(device),
    ) : AudioRouteMonitor {
        var listener: ((AudioInputDevice) -> Unit)? = null
        override fun currentInputDevice(): AudioInputDevice = device
        override fun availableInputDevices(): List<AudioInputDevice> = allDevices
        override fun startMonitoring(onRouteChanged: (AudioInputDevice) -> Unit) {
            listener = onRouteChanged
        }
        override fun stopMonitoring() {
            listener = null
        }
        fun simulateSwitch(next: AudioInputDevice) {
            device = next
            if (allDevices.none { it.id == next.id }) {
                allDevices = allDevices + next
            }
            listener?.invoke(next)
        }
    }

    private class FakeHardwareEffectsController : HardwareAudioEffectsController {
        var attachCount: Int = 0
        var releaseCount: Int = 0
        override fun attach(audioSessionId: Int): HardwareEffectsStatus {
            attachCount++
            return HardwareEffectsStatus(
                aecAvailable = true,
                aecEnabled = true,
                nsAvailable = true,
                nsEnabled = true,
                agcAvailable = true,
                agcEnabled = true,
            )
        }
        override fun release() {
            releaseCount++
        }
    }

    private class FakeAudioInputSource(
        var startSucceeds: Boolean = true,
        var rebindSucceeds: Boolean = true,
        private val events: MutableList<String> = mutableListOf(),
    ) : AudioInputSource {
        override var audioSessionId: Int = 42
        override var isCapturing: Boolean = false
        var rebindCount: Int = 0
        var lastDevice: AudioInputDevice? = null

        override fun start(
            sampleRateHz: Int,
            preferredDevice: AudioInputDevice?,
            onPcmFrame: (ByteArray) -> Unit,
        ): Boolean {
            events.add("audio_start")
            if (!startSucceeds) return false
            isCapturing = true
            lastDevice = preferredDevice
            return true
        }

        override fun rebind(preferredDevice: AudioInputDevice): Boolean {
            rebindCount++
            if (!rebindSucceeds) {
                isCapturing = false
                return false
            }
            audioSessionId++
            lastDevice = preferredDevice
            isCapturing = true
            return true
        }

        override fun stop() {
            isCapturing = false
            events.add("audio_stop")
        }
    }

    private class RecordingSyncClient(var offline: Boolean = false) : CaptureSessionSyncClient {
        val createdRequests = mutableListOf<CreateCaptureSessionRequest>()
        val uploadedAudioBlobs = mutableListOf<String>()
        val uploadedSegments = mutableListOf<UploadCaptureSegmentRequest>()
        val finalizedRequests = mutableListOf<FinalizeCaptureSessionRequest>()
        val promotedRequests = mutableListOf<Pair<String, PromoteMeetingRequest>>()
        private val vfsSeq = AtomicInteger(0)

        override suspend fun createCaptureSession(
            endpoint: ServerEndpoint,
            request: CreateCaptureSessionRequest,
        ): AppResult<CaptureSessionInfo> {
            if (offline) {
                return AppResult.Failure(
                    HumanErrorPresenter.present(ErrorCause.NetworkUnavailable("offline"), ErrorLocale.ZH),
                )
            }
            createdRequests.add(request)
            return AppResult.Success(
                CaptureSessionInfo(
                    id = "cs_srv_01",
                    spaceSlug = request.spaceSlug ?: "personal-default",
                    deviceId = request.deviceId,
                    sourceType = request.sourceType,
                    channelLayout = request.channelLayout,
                    status = "recording",
                ),
            )
        }

        override suspend fun uploadAudioSegmentFile(
            endpoint: ServerEndpoint,
            spaceSlug: String,
            relPath: String,
            audioFile: File,
            mimeType: String,
        ): AppResult<UploadedAudioBlobInfo> {
            if (offline) {
                return AppResult.Failure(
                    HumanErrorPresenter.present(ErrorCause.NetworkUnavailable("offline"), ErrorLocale.ZH),
                )
            }
            assertTrue(audioFile.isFile && audioFile.length() > 0L)
            uploadedAudioBlobs.add(relPath)
            val idx = vfsSeq.incrementAndGet()
            return AppResult.Success(
                UploadedAudioBlobInfo(
                    vfsFileId = "00000000-0000-4000-8000-${idx.toString().padStart(12, '0')}",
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
            if (offline) {
                return AppResult.Failure(
                    HumanErrorPresenter.present(ErrorCause.NetworkUnavailable("offline"), ErrorLocale.ZH),
                )
            }
            assertFalse(request.vfsFileId.isNullOrBlank(), "Segment registration must include real vfs_file_id")
            uploadedSegments.add(request)
            return AppResult.Success(
                CaptureAudioSegmentInfo(
                    id = "seg_srv_${request.seqNo}",
                    sessionId = sessionId,
                    seqNo = request.seqNo,
                    startMs = request.startMs,
                    endMs = request.endMs,
                    sha256 = request.sha256,
                    audioFingerprint = request.audioFingerprint,
                    vfsFileId = request.vfsFileId,
                    dedupStatus = SegmentDedupStatus.UNIQUE,
                    isDuplicate = false,
                ),
            )
        }

        override suspend fun finalizeCaptureSession(
            endpoint: ServerEndpoint,
            sessionId: String,
            request: FinalizeCaptureSessionRequest,
        ): AppResult<CaptureSessionInfo> {
            if (offline) {
                return AppResult.Failure(
                    HumanErrorPresenter.present(ErrorCause.NetworkUnavailable("offline"), ErrorLocale.ZH),
                )
            }
            finalizedRequests.add(request)
            return AppResult.Success(
                CaptureSessionInfo(
                    id = sessionId,
                    status = "finalized",
                    meetingId = "mtg_srv_99",
                    dedupGroupId = "dg_99",
                    primarySessionId = sessionId,
                    isPrimary = true,
                    transcriptionEnqueued = true,
                ),
            )
        }

        override suspend fun fetchCaptureSession(
            endpoint: ServerEndpoint,
            sessionId: String,
        ): AppResult<CaptureSessionInfo> = AppResult.Success(CaptureSessionInfo(id = sessionId))

        override suspend fun promoteMeeting(
            endpoint: ServerEndpoint,
            meetingId: String,
            request: PromoteMeetingRequest,
            idempotencyKey: String?,
        ): AppResult<PromotedMeetingInfo> {
            promotedRequests.add(meetingId to request)
            return AppResult.Success(
                PromotedMeetingInfo(
                    id = "mtg_promoted_200",
                    spaceSlug = request.targetSpaceSlug,
                    promotedFromMeetingId = meetingId,
                    promotedBy = "u_01",
                    promotedAt = "2026-12-25T09:00:00Z",
                ),
            )
        }
    }

    private fun pcmChunk(durationMs: Int, amplitude: Short = 6000): ByteArray {
        val samples = (16_000 * durationMs) / 1000
        val buf = ByteBuffer.allocate(samples * 2).order(ByteOrder.LITTLE_ENDIAN)
        for (i in 0 until samples) {
            buf.putShort(if (i % 2 == 0) amplitude else (-amplitude).toShort())
        }
        return buf.array()
    }

    @Test
    fun `CaptureSessionStateMachine enforces strict legal transition table`() {
        val sm = CaptureSessionStateMachine()
        assertEquals(CaptureSessionState.IDLE, sm.currentState)
        assertFalse(sm.transition(CaptureSessionState.FINALIZING, "illegal_from_idle"))
        assertTrue(sm.transition(CaptureSessionState.RECORDING, "start"))
        assertTrue(sm.transition(CaptureSessionState.INTERRUPTED, "call"))
        assertFalse(sm.transition(CaptureSessionState.RECORDING, "must_go_via_reconnecting"))
        assertTrue(sm.transition(CaptureSessionState.RECONNECTING, "focus_gain"))
        assertTrue(sm.transition(CaptureSessionState.RECORDING, "rebound"))
        assertTrue(sm.transition(CaptureSessionState.FINALIZING, "stop"))
        assertTrue(sm.transition(CaptureSessionState.IDLE, "done"))
    }

    @Test
    fun `startCapture validates AudioRecord before starting foreground service and uses Chinese notification copy`(@TempDir tempDir: File) =
        runTest {
            // Case 1: AudioRecord init fails -> FGS MUST NEVER be started (avoids Android 14–16 crash)
            val failEvents = mutableListOf<String>()
            val fgFail = FakeForegroundController(failEvents)
            val engineFail = VoiceCaptureEngine(
                storageRootDir = File(tempDir, "fail"),
                foregroundController = fgFail,
                audioFocusController = FakeAudioFocusController(events = failEvents),
                audioRouteMonitor = FakeAudioRouteMonitor(),
                hardwareEffectsController = FakeHardwareEffectsController(),
                audioInputSource = FakeAudioInputSource(startSucceeds = false, events = failEvents),
                syncClient = RecordingSyncClient(),
            )
            assertFalse(engineFail.startCapture(VoiceCaptureStartRequest(deviceId = "d1")))
            assertEquals(listOf("focus_request", "audio_start", "focus_abandon"), failEvents)
            assertFalse(fgFail.isRunning)
            assertTrue(fgFail.notifications.isEmpty())

            // Case 2: AudioRecord succeeds -> audio_start happens strictly before fgs_start, Chinese notification copy
            val okEvents = mutableListOf<String>()
            val fgOk = FakeForegroundController(okEvents)
            val engineOk = VoiceCaptureEngine(
                storageRootDir = File(tempDir, "ok"),
                foregroundController = fgOk,
                audioFocusController = FakeAudioFocusController(events = okEvents),
                audioRouteMonitor = FakeAudioRouteMonitor(),
                hardwareEffectsController = FakeHardwareEffectsController(),
                audioInputSource = FakeAudioInputSource(startSucceeds = true, events = okEvents),
                syncClient = RecordingSyncClient(),
            )
            assertTrue(engineOk.startCapture(VoiceCaptureStartRequest(deviceId = "d1")))
            assertEquals(listOf("focus_request", "audio_start", "fgs_start"), okEvents)
            assertEquals("正在录音", fgOk.notifications.first().title)
            assertTrue(fgOk.notifications.first().detail.contains("本机麦克风"))
        }

    @Test
    fun `permanent AUDIOFOCUS_LOSS requires explicit focus re-acquisition on resumeFromInterruption`(@TempDir tempDir: File) =
        runTest {
            val focus = FakeAudioFocusController()
            val engine = VoiceCaptureEngine(
                storageRootDir = tempDir,
                foregroundController = FakeForegroundController(),
                audioFocusController = focus,
                audioRouteMonitor = FakeAudioRouteMonitor(),
                hardwareEffectsController = FakeHardwareEffectsController(),
                audioInputSource = FakeAudioInputSource(),
                syncClient = RecordingSyncClient(),
                storageSpaceProvider = object : StorageSpaceProvider {
                    override fun usableBytes(directory: File): Long = 500L * 1024L * 1024L
                },
            )

            assertTrue(engine.startCapture(VoiceCaptureStartRequest(deviceId = "d1")))
            assertEquals(1, focus.requestCount)

            // Permanent focus loss
            focus.listener?.invoke(AudioFocusEvent.LOSS)
            assertEquals(CaptureSessionState.INTERRUPTED, engine.snapshot.value.state)

            // Re-acquire rejected -> stays INTERRUPTED with AUDIO_FOCUS_DENIED
            focus.grantFocus = false
            assertFalse(engine.resumeFromInterruption())
            assertEquals(2, focus.requestCount)
            assertEquals(CaptureSessionState.INTERRUPTED, engine.snapshot.value.state)
            assertEquals(VoiceCaptureErrorCode.AUDIO_FOCUS_DENIED, engine.snapshot.value.errorCode)

            // Re-acquire granted -> resumes RECORDING cleanly
            focus.grantFocus = true
            assertTrue(engine.resumeFromInterruption())
            assertEquals(3, focus.requestCount)
            assertEquals(CaptureSessionState.RECORDING, engine.snapshot.value.state)
            assertNull(engine.snapshot.value.errorCode)
        }

    @Test
    fun `rolling segment disk write executes off the real-time onPcmFrame thread on single-threaded IO pipeline`(@TempDir tempDir: File) =
        runTest {
            val writerThreads = CopyOnWriteArrayList<String>()
            val writeLatch = CountDownLatch(1)
            val syncClient = RecordingSyncClient()
            val endpoint = ServerEndpoint("srv-io", "https://box.example.com")

            val engine = VoiceCaptureEngine(
                storageRootDir = tempDir,
                foregroundController = FakeForegroundController(),
                audioFocusController = FakeAudioFocusController(),
                audioRouteMonitor = FakeAudioRouteMonitor(),
                hardwareEffectsController = FakeHardwareEffectsController(),
                audioInputSource = FakeAudioInputSource(),
                syncClient = syncClient,
                writerConfig = SegmentWriterConfig(
                    sampleRateHz = 16_000,
                    minSegmentDurationMs = 1_000L,
                    maxSegmentDurationMs = 1_000L,
                    minFreeStorageBytes = 1024L,
                ),
                storageSpaceProvider = object : StorageSpaceProvider {
                    override fun usableBytes(directory: File): Long {
                        writerThreads.add(Thread.currentThread().name)
                        writeLatch.countDown()
                        return 500L * 1024L * 1024L
                    }
                },
            )

            assertTrue(
                engine.startCapture(
                    VoiceCaptureStartRequest(
                        endpoint = endpoint,
                        spaceSlug = "personal-u1",
                        deviceId = "d-io",
                    ),
                ),
            )

            val callerThreadName = Thread.currentThread().name
            // Feed 1s PCM -> triggers roll, offloaded to Dispatchers.IO.limitedParallelism(1)
            engine.onPcmFrame(pcmChunk(1_000))
            assertTrue(writeLatch.await(3, TimeUnit.SECONDS), "Off-thread disk write should execute")
            engine.awaitPendingDiskWrites()

            assertTrue(writerThreads.isNotEmpty())
            assertTrue(
                writerThreads.all { it != callerThreadName },
                "WAV encoding & fd.sync() must run off the real-time audio caller thread ($callerThreadName vs $writerThreads)",
            )
            assertEquals(1, engine.snapshot.value.sealedSegmentCount)
            assertEquals(1, engine.uploadQueue.pendingCount())

            val outcome = engine.finalizeCapture(endpoint = endpoint, title = "Off-thread test")
            assertEquals(1, outcome.sealedSegments)
            assertEquals(1, syncClient.uploadedAudioBlobs.size)
            assertEquals(1, syncClient.uploadedSegments.size)
            assertNull(engine.snapshot.value.localSessionId)
            assertNull(engine.snapshot.value.remoteSessionId)
        }

    @Test
    fun `Layers 1 to 6 end-to-end interruption sealing, BT route hot-swap, hardware effects, finalize, and explicit promotion`(@TempDir tempDir: File) =
        runTest {
            val clock = AtomicLong(1_766_650_000_000L)
            val fg = FakeForegroundController()
            val focus = FakeAudioFocusController()
            val routeMonitor = FakeAudioRouteMonitor()
            val hwEffects = FakeHardwareEffectsController()
            val audioInput = FakeAudioInputSource()
            val syncClient = RecordingSyncClient()
            val endpoint = ServerEndpoint("srv-1", "https://box.example.com")

            val engine = VoiceCaptureEngine(
                storageRootDir = tempDir,
                foregroundController = fg,
                audioFocusController = focus,
                audioRouteMonitor = routeMonitor,
                hardwareEffectsController = hwEffects,
                audioInputSource = audioInput,
                syncClient = syncClient,
                storageSpaceProvider = object : StorageSpaceProvider {
                    override fun usableBytes(directory: File): Long = 500L * 1024L * 1024L
                },
                clockMs = { clock.get() },
                sessionIdGenerator = { "local-e2e-1" },
            )

            // Layer 1: Start recording
            assertTrue(
                engine.startCapture(
                    VoiceCaptureStartRequest(
                        endpoint = endpoint,
                        spaceSlug = "personal-user1",
                        deviceId = "android-test-01",
                        title = "Product Review",
                    ),
                ),
            )
            assertEquals(CaptureSessionState.RECORDING, engine.snapshot.value.state)
            assertTrue(fg.isRunning)
            assertTrue(engine.snapshot.value.hardwareEffects.aecEnabled)
            assertTrue(engine.snapshot.value.hardwareEffects.nsEnabled)
            assertTrue(engine.snapshot.value.hardwareEffects.agcEnabled)

            // Feed 4 seconds of speech
            repeat(4) { engine.onPcmFrame(pcmChunk(1_000)) }
            assertTrue(engine.snapshot.value.isSpeechActive)
            assertEquals(4_000L, engine.snapshot.value.elapsedMs)

            // Layer 2: AUDIOFOCUS_LOSS_TRANSIENT seals segment #1 asynchronously off the main thread and pauses
            focus.listener?.invoke(AudioFocusEvent.LOSS_TRANSIENT)
            assertEquals(CaptureSessionState.INTERRUPTED, engine.snapshot.value.state)
            assertEquals(CaptureInterruptionReason.AUDIOFOCUS_LOSS_TRANSIENT, engine.snapshot.value.interruptionReason)
            assertEquals(2, engine.snapshot.value.currentSeqNo)
            engine.awaitPendingDiskWrites()
            assertEquals(1, engine.snapshot.value.sealedSegmentCount)
            assertEquals(1, engine.uploadQueue.pendingCount())

            // Layer 2: AUDIOFOCUS_GAIN seamlessly resumes at seq_no = 2
            focus.listener?.invoke(AudioFocusEvent.GAIN)
            assertEquals(CaptureSessionState.RECORDING, engine.snapshot.value.state)
            assertEquals(1, engine.snapshot.value.interruptionCount)

            // Layer 3: Bluetooth BLE headset hot-swap records event, rebinds input + effects without losing segment
            routeMonitor.simulateSwitch(
                AudioInputDevice(id = 7, kind = AudioRouteKind.BLUETOOTH_BLE, label = "LE Earbuds"),
            )
            assertEquals(CaptureSessionState.RECORDING, engine.snapshot.value.state)
            assertEquals(AudioRouteKind.BLUETOOTH_BLE, engine.snapshot.value.activeRoute)
            assertEquals(1, engine.snapshot.value.routeHistory.size)
            assertEquals(AudioRouteKind.BUILTIN_MIC, engine.snapshot.value.routeHistory.first().fromRoute)
            assertEquals(AudioRouteKind.BLUETOOTH_BLE, engine.snapshot.value.routeHistory.first().toRoute)
            assertEquals(1, audioInput.rebindCount)
            assertEquals(3, hwEffects.attachCount) // start + resume + route rebind

            // Feed 3 more seconds after hot-swap, then incoming phone call seals segment #2 off-thread
            repeat(3) { engine.onPcmFrame(pcmChunk(1_000, amplitude = 3000)) }
            engine.onPhoneCallStateChanged(inCall = true)
            assertEquals(CaptureSessionState.INTERRUPTED, engine.snapshot.value.state)
            assertEquals(CaptureInterruptionReason.PHONE_CALL, engine.snapshot.value.interruptionReason)
            engine.awaitPendingDiskWrites()
            assertEquals(2, engine.snapshot.value.sealedSegmentCount)
            engine.onPhoneCallStateChanged(inCall = false)
            assertEquals(CaptureSessionState.RECORDING, engine.snapshot.value.state)

            // Feed 2 final seconds and finalize -> seals segment #3, uploads all 3 WAV blobs + registers, calls finalize
            repeat(2) { engine.onPcmFrame(pcmChunk(1_000, amplitude = 5000)) }
            val outcome = engine.finalizeCapture(endpoint = endpoint, title = "Product Review")
            assertEquals(CaptureSessionState.IDLE, engine.snapshot.value.state)
            assertFalse(fg.isRunning)
            assertTrue(focus.abandoned)
            assertEquals(3, outcome.sealedSegments)
            assertEquals(3, syncClient.uploadedAudioBlobs.size)
            assertEquals(3, syncClient.uploadedSegments.size)
            assertEquals(listOf(1, 2, 3), syncClient.uploadedSegments.map { it.seqNo })
            assertEquals(0, engine.uploadQueue.pendingCount())
            assertEquals("mtg_srv_99", outcome.serverSession?.meetingId)
            assertNotNull(AudioFingerprint.parseEnv32V1(outcome.sessionFingerprint))

            // Layer 6: Explicit promotion gate rejects unconfirmed promotion
            val rejected = engine.promoteMeetingExplicitly(
                endpoint = endpoint,
                meetingId = "mtg_srv_99",
                options = MeetingPromotionOptions(targetSpaceSlug = "team-product"),
                userConfirmed = false,
            )
            assertTrue(rejected is AppResult.Failure)
            assertTrue(syncClient.promotedRequests.isEmpty())

            // Explicit promotion succeeds with privacy options preserved
            val promoted = engine.promoteMeetingExplicitly(
                endpoint = endpoint,
                meetingId = "mtg_srv_99",
                options = MeetingPromotionOptions(
                    targetSpaceSlug = "team-product",
                    stripRawAudio = true,
                    redactSpeakers = true,
                    includeVoiceprintMatches = false,
                    note = "Approved for team space",
                ),
                userConfirmed = true,
            )
            assertTrue(promoted is AppResult.Success)
            assertEquals(1, syncClient.promotedRequests.size)
            val (_, req) = syncClient.promotedRequests.single()
            assertEquals("team-product", req.targetSpaceSlug)
            assertTrue(req.stripRawAudio)
            assertTrue(req.redactSpeakers)
            assertFalse(req.includeVoiceprintMatches)
        }

    @Test
    fun `Offline capture queues segments locally and lazily syncs once connectivity returns`(@TempDir tempDir: File) =
        runTest {
            val fg = FakeForegroundController()
            val focus = FakeAudioFocusController()
            val routeMonitor = FakeAudioRouteMonitor()
            val hwEffects = FakeHardwareEffectsController()
            val audioInput = FakeAudioInputSource()
            val syncClient = RecordingSyncClient(offline = true)
            val endpoint = ServerEndpoint("srv-1", "https://box.example.com")

            val engine = VoiceCaptureEngine(
                storageRootDir = tempDir,
                foregroundController = fg,
                audioFocusController = focus,
                audioRouteMonitor = routeMonitor,
                hardwareEffectsController = hwEffects,
                audioInputSource = audioInput,
                syncClient = syncClient,
                storageSpaceProvider = object : StorageSpaceProvider {
                    override fun usableBytes(directory: File): Long = 500L * 1024L * 1024L
                },
            )

            assertTrue(
                engine.startCapture(
                    VoiceCaptureStartRequest(
                        endpoint = endpoint,
                        spaceSlug = "personal-user1",
                        deviceId = "android-offline-01",
                    ),
                ),
            )
            assertEquals(null, engine.snapshot.value.remoteSessionId)
            repeat(2) { engine.onPcmFrame(pcmChunk(1_000)) }
            focus.listener?.invoke(AudioFocusEvent.LOSS_TRANSIENT)
            engine.awaitPendingDiskWrites()
            assertEquals(1, engine.uploadQueue.pendingCount())

            // Network recovers -> flush lazily registers remote session, uploads WAV blob & registers segment
            syncClient.offline = false
            val report = engine.flushPendingUploads(endpoint = endpoint, forceAll = true)
            assertEquals(1, report.uploadedCount)
            assertEquals(0, report.remainingCount)
            assertEquals("cs_srv_01", engine.snapshot.value.remoteSessionId)
            assertEquals(1, syncClient.createdRequests.size)
            assertEquals(1, syncClient.uploadedAudioBlobs.size)
        }

    @Test
    fun `Permission denied and AudioFocus denied transition cleanly to ERROR`(@TempDir tempDir: File) = runTest {
        val engine = VoiceCaptureEngine(
            storageRootDir = tempDir,
            foregroundController = FakeForegroundController(),
            audioFocusController = FakeAudioFocusController(grantFocus = false),
            audioRouteMonitor = FakeAudioRouteMonitor(),
            hardwareEffectsController = FakeHardwareEffectsController(),
            audioInputSource = FakeAudioInputSource(),
            syncClient = RecordingSyncClient(),
        )

        assertFalse(
            engine.startCapture(
                VoiceCaptureStartRequest(deviceId = "d1", hasMicrophonePermission = false),
            ),
        )
        assertEquals(CaptureSessionState.ERROR, engine.snapshot.value.state)
        assertEquals(VoiceCaptureErrorCode.PERMISSION_DENIED, engine.snapshot.value.errorCode)

        assertFalse(
            engine.startCapture(
                VoiceCaptureStartRequest(deviceId = "d1", hasMicrophonePermission = true),
            ),
        )
        assertEquals(CaptureSessionState.ERROR, engine.snapshot.value.state)
        assertEquals(VoiceCaptureErrorCode.AUDIO_FOCUS_DENIED, engine.snapshot.value.errorCode)
    }

    @Test
    fun `abortAndPurgeStorage stops mic first, ignores late PCM frames, and isolates storage per serverId`(@TempDir tempDir: File) =
        runTest {
            val dirA = VoiceCaptureEngine.serverStorageDir(tempDir, "srv/a:1")
            val dirB = VoiceCaptureEngine.serverStorageDir(tempDir, "srv-b")
            assertTrue(dirA.absolutePath != dirB.absolutePath)

            val fgA = FakeForegroundController()
            val focusA = FakeAudioFocusController()
            val audioInputA = FakeAudioInputSource()
            val syncA = RecordingSyncClient(offline = true)
            val engineA = VoiceCaptureEngine(
                storageRootDir = dirA,
                foregroundController = fgA,
                audioFocusController = focusA,
                audioRouteMonitor = FakeAudioRouteMonitor(),
                hardwareEffectsController = FakeHardwareEffectsController(),
                audioInputSource = audioInputA,
                syncClient = syncA,
                storageSpaceProvider = object : StorageSpaceProvider {
                    override fun usableBytes(directory: File): Long = 500L * 1024L * 1024L
                },
            )

            // Seed isolated server B file to verify server A purge cannot touch server B
            dirB.mkdirs()
            val serverBMarker = File(dirB, "keep.wav").apply { writeBytes(byteArrayOf(42)) }

            assertTrue(
                engineA.startCapture(
                    VoiceCaptureStartRequest(
                        endpoint = ServerEndpoint("srv/a:1", "https://a.example.com"),
                        deviceId = "android-a",
                    ),
                ),
            )
            repeat(2) { engineA.onPcmFrame(pcmChunk(1_000)) }
            focusA.listener?.invoke(AudioFocusEvent.LOSS_TRANSIENT)
            engineA.awaitPendingDiskWrites()
            assertEquals(1, engineA.uploadQueue.pendingCount())
            assertTrue(dirA.exists())

            // Abort & purge on logout
            engineA.abortAndPurgeStorage(reason = "logout")
            assertEquals(CaptureSessionState.IDLE, engineA.snapshot.value.state)
            assertFalse(audioInputA.isCapturing)
            assertFalse(fgA.isRunning)
            assertTrue(focusA.abandoned)
            assertEquals(0, engineA.uploadQueue.pendingCount())
            assertFalse(dirA.exists(), "Server A voice-capture directory must be wiped on logout")

            // Late PCM frame arriving after logout MUST be dropped and MUST NOT recreate files
            assertEquals(null, engineA.onPcmFrame(pcmChunk(1_000)))
            assertFalse(dirA.exists(), "Late PCM frames after abort must not rewrite disk")
            assertTrue(serverBMarker.isFile, "Server B isolated storage must remain untouched")
        }

    @Test
    fun `finalizeCapture defaults consentAck to false and respects explicit opt-in`(@TempDir tempDir: File) =
        runTest {
            val syncClient = RecordingSyncClient()
            val endpoint = ServerEndpoint("srv-1", "https://box.example.com")
            val engine = VoiceCaptureEngine(
                storageRootDir = tempDir,
                foregroundController = FakeForegroundController(),
                audioFocusController = FakeAudioFocusController(),
                audioRouteMonitor = FakeAudioRouteMonitor(),
                hardwareEffectsController = FakeHardwareEffectsController(),
                audioInputSource = FakeAudioInputSource(),
                syncClient = syncClient,
                storageSpaceProvider = object : StorageSpaceProvider {
                    override fun usableBytes(directory: File): Long = 500L * 1024L * 1024L
                },
            )

            assertTrue(engine.startCapture(VoiceCaptureStartRequest(endpoint = endpoint, deviceId = "d1")))
            engine.finalizeCapture(endpoint = endpoint, title = "Default Consent")
            assertEquals(false, syncClient.finalizedRequests.last().consentAck)

            assertTrue(engine.startCapture(VoiceCaptureStartRequest(endpoint = endpoint, deviceId = "d1")))
            engine.finalizeCapture(endpoint = endpoint, title = "Explicit Consent", consentAck = true)
            assertEquals(true, syncClient.finalizedRequests.last().consentAck)
        }

    @Test
    fun `AndroidMicrophoneForegroundService uses START_NOT_STICKY, Chinese defaults, and safe post-promotion stop guard`() {
        assertEquals(
            android.app.Service.START_NOT_STICKY,
            AndroidMicrophoneForegroundService.SERVICE_START_MODE,
        )
        assertEquals("会议收音", AndroidMicrophoneForegroundService.CHANNEL_NAME)
        assertEquals("正在进行会议收音", AndroidMicrophoneForegroundService.DEFAULT_TITLE)
        assertEquals(
            AndroidMicrophoneForegroundService.MicServiceStartDisposition.STOP_SELF,
            AndroidMicrophoneForegroundService.resolveStartDisposition(null),
        )
        assertEquals(
            AndroidMicrophoneForegroundService.MicServiceStartDisposition.STOP_SELF,
            AndroidMicrophoneForegroundService.resolveStartDisposition(AndroidMicrophoneForegroundService.ACTION_STOP),
        )
        assertEquals(
            AndroidMicrophoneForegroundService.MicServiceStartDisposition.START_FOREGROUND,
            AndroidMicrophoneForegroundService.resolveStartDisposition(AndroidMicrophoneForegroundService.ACTION_START),
        )
        assertEquals(
            AndroidMicrophoneForegroundService.MicServiceStartDisposition.START_FOREGROUND,
            AndroidMicrophoneForegroundService.resolveStartDisposition(AndroidMicrophoneForegroundService.ACTION_UPDATE),
        )
        assertTrue(AndroidMicrophoneForegroundService.shouldStopImmediatelyAfterPromotion(intentToken = 5L, currentToken = 6L))
        assertFalse(AndroidMicrophoneForegroundService.shouldStopImmediatelyAfterPromotion(intentToken = 6L, currentToken = 6L))
    }

    @Test
    fun `AndroidPhoneCallStateObserver maps telephony call states deterministically`() {
        assertTrue(AndroidPhoneCallStateObserver.mapCallStateToInCall(TelephonyManager.CALL_STATE_RINGING))
        assertTrue(AndroidPhoneCallStateObserver.mapCallStateToInCall(TelephonyManager.CALL_STATE_OFFHOOK))
        assertFalse(AndroidPhoneCallStateObserver.mapCallStateToInCall(TelephonyManager.CALL_STATE_IDLE))
    }

    @Test
    fun `AndroidAudioRecordInputSource activates preferredDevice routing and releases on failure or stop`() {
        val activatedDevices = mutableListOf<AudioInputDevice?>()
        val releaseCalls = AtomicInteger(0)
        val fakeBridge = object : AudioRoutingBridge {
            override fun activatePreferredRoute(preferredDevice: AudioInputDevice?): android.media.AudioDeviceInfo? {
                activatedDevices.add(preferredDevice)
                return null
            }

            override fun releaseRoute() {
                releaseCalls.incrementAndGet()
            }
        }
        val source = AndroidAudioRecordInputSource(audioManager = null, customRoutingBridge = fakeBridge)
        val btDevice = AudioInputDevice(id = 9, kind = AudioRouteKind.BLUETOOTH_SCO, label = "蓝牙耳机")
        // In JVM unit test environment AudioRecord.getMinBufferSize returns 0 -> start returns false,
        // verifying both preferredDevice activation and immediate route cleanup on init failure.
        val started = source.start(sampleRateHz = 16_000, preferredDevice = btDevice, onPcmFrame = {})
        assertFalse(started)
        assertEquals(listOf(btDevice), activatedDevices)
        assertTrue(releaseCalls.get() >= 2, "Expected stop()+init-failure route cleanup")
    }

    @Test
    fun `concurrent onPcmFrame and abortAndPurgeStorage leaves zero WAV or queue files on disk`(@TempDir tempDir: File) =
        runTest {
            val serverDir = VoiceCaptureEngine.serverStorageDir(tempDir, "srv-race")
            val engine = VoiceCaptureEngine(
                storageRootDir = serverDir,
                foregroundController = FakeForegroundController(),
                audioFocusController = FakeAudioFocusController(),
                audioRouteMonitor = FakeAudioRouteMonitor(),
                hardwareEffectsController = FakeHardwareEffectsController(),
                audioInputSource = FakeAudioInputSource(), // stop() returns immediately without joining producer thread
                syncClient = RecordingSyncClient(offline = true),
                writerConfig = SegmentWriterConfig(
                    sampleRateHz = 16_000,
                    minSegmentDurationMs = 1_000L,
                    maxSegmentDurationMs = 1_000L,
                    minFreeStorageBytes = 1024L,
                ),
                storageSpaceProvider = object : StorageSpaceProvider {
                    override fun usableBytes(directory: File): Long = 500L * 1024L * 1024L
                },
            )

            assertTrue(
                engine.startCapture(
                    VoiceCaptureStartRequest(
                        endpoint = ServerEndpoint("srv-race", "https://race.example.com"),
                        deviceId = "android-race",
                    ),
                ),
            )

            val startedLatch = CountDownLatch(1)
            val stopProducer = java.util.concurrent.atomic.AtomicBoolean(false)
            val chunk = pcmChunk(500, amplitude = 4000)

            val audioThread = Thread {
                startedLatch.countDown()
                var frames = 0
                while (!stopProducer.get() && frames < 120) {
                    engine.onPcmFrame(chunk)
                    frames++
                    try {
                        Thread.sleep(1)
                    } catch (_: InterruptedException) {
                        break
                    }
                }
            }
            try {
                audioThread.start()
                assertTrue(startedLatch.await(2, TimeUnit.SECONDS))
                Thread.sleep(25)

                // Concurrently abort & purge while zombie audio thread continues invoking onPcmFrame
                engine.abortAndPurgeStorage(reason = "logout_race")
                Thread.sleep(25)
                stopProducer.set(true)
                audioThread.join(2_000)

                assertEquals(CaptureSessionState.IDLE, engine.snapshot.value.state)
                assertEquals(0, engine.uploadQueue.pendingCount())
                assertEquals(0, engine.pendingDiskWriteCountForTest())
                assertFalse(serverDir.exists(), "Concurrent onPcmFrame must never recreate WAV or queue files after purge")
            } finally {
                stopProducer.set(true)
                audioThread.join(2_000)
                engine.close()
            }
        }

    @Test
    fun `repeated concurrent onPcmFrame and abortAndPurgeStorage with slow disk IO leaves zero residual files`(@TempDir tempDir: File) =
        runTest {
            repeat(15) { round ->
                val serverDir = VoiceCaptureEngine.serverStorageDir(tempDir, "srv-race-stress-$round")
                val writeEnteredLatch = CountDownLatch(1)
                val engine = VoiceCaptureEngine(
                    storageRootDir = serverDir,
                    foregroundController = FakeForegroundController(),
                    audioFocusController = FakeAudioFocusController(),
                    audioRouteMonitor = FakeAudioRouteMonitor(),
                    hardwareEffectsController = FakeHardwareEffectsController(),
                    audioInputSource = FakeAudioInputSource(),
                    syncClient = RecordingSyncClient(offline = true),
                    writerConfig = SegmentWriterConfig(
                        sampleRateHz = 16_000,
                        minSegmentDurationMs = 1_000L,
                        maxSegmentDurationMs = 1_000L,
                        minFreeStorageBytes = 1024L,
                    ),
                    storageSpaceProvider = object : StorageSpaceProvider {
                        override fun usableBytes(directory: File): Long {
                            writeEnteredLatch.countDown()
                            // Simulate slow flash/CI I/O while abortAndPurgeStorage races with off-thread writer
                            Thread.sleep(3)
                            return 500L * 1024L * 1024L
                        }
                    },
                )

                val stopProducer = java.util.concurrent.atomic.AtomicBoolean(false)
                val chunk = pcmChunk(500, amplitude = 4000)
                val audioThread = Thread {
                    var frames = 0
                    while (!stopProducer.get() && frames < 120) {
                        engine.onPcmFrame(chunk)
                        frames++
                        try {
                            Thread.sleep(1)
                        } catch (_: InterruptedException) {
                            break
                        }
                    }
                }
                try {
                    assertTrue(
                        engine.startCapture(
                            VoiceCaptureStartRequest(
                                endpoint = ServerEndpoint("srv-race-stress-$round", "https://race.example.com"),
                                deviceId = "android-race-$round",
                            ),
                        ),
                    )

                    audioThread.start()
                    assertTrue(writeEnteredLatch.await(2, TimeUnit.SECONDS))

                    engine.abortAndPurgeStorage(reason = "logout_race_round_$round")
                    Thread.sleep(10)
                    stopProducer.set(true)
                    audioThread.join(2_000)

                    assertEquals(CaptureSessionState.IDLE, engine.snapshot.value.state)
                    assertEquals(0, engine.uploadQueue.pendingCount())
                    assertEquals(0, engine.pendingDiskWriteCountForTest())
                    assertFalse(
                        serverDir.exists(),
                        "Round $round: serverDir must not exist after abortAndPurgeStorage",
                    )
                } finally {
                    stopProducer.set(true)
                    audioThread.join(2_000)
                    engine.close()
                }
            }
        }

    @Test
    fun `interruption and failed route hot-swap dispatch disk sealing off caller thread without blocking`(
        @TempDir tempDir: File,
    ) = runTest {
        val writerThreads = CopyOnWriteArrayList<String>()
        val focus = FakeAudioFocusController()
        val routeMonitor = FakeAudioRouteMonitor()
        val audioInput = FakeAudioInputSource(rebindSucceeds = false)
        val engine = VoiceCaptureEngine(
            storageRootDir = tempDir,
            foregroundController = FakeForegroundController(),
            audioFocusController = focus,
            audioRouteMonitor = routeMonitor,
            hardwareEffectsController = FakeHardwareEffectsController(),
            audioInputSource = audioInput,
            syncClient = RecordingSyncClient(offline = true),
            storageSpaceProvider = object : StorageSpaceProvider {
                override fun usableBytes(directory: File): Long {
                    writerThreads.add(Thread.currentThread().name)
                    Thread.sleep(250)
                    return 500L * 1024L * 1024L
                }
            },
        )
        try {
            val callerThread = Thread.currentThread().name
            assertTrue(engine.startCapture(VoiceCaptureStartRequest(deviceId = "d-anr")))
            engine.onPcmFrame(pcmChunk(1_000))

            val focusStartNs = System.nanoTime()
            focus.listener?.invoke(AudioFocusEvent.LOSS_TRANSIENT)
            val focusElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - focusStartNs)
            assertTrue(
                focusElapsedMs < 150L,
                "AudioFocus callback must never block on disk I/O (took ${focusElapsedMs}ms)",
            )
            assertEquals(CaptureSessionState.INTERRUPTED, engine.snapshot.value.state)
            engine.awaitPendingDiskWrites()
            assertEquals(1, engine.snapshot.value.sealedSegmentCount)

            // Resume and verify failed route hot-swap also dispatches sealing off-thread
            focus.listener?.invoke(AudioFocusEvent.GAIN)
            assertEquals(CaptureSessionState.RECORDING, engine.snapshot.value.state)
            engine.onPcmFrame(pcmChunk(1_000))

            val routeStartNs = System.nanoTime()
            val switched = engine.onRouteChanged(
                AudioInputDevice(id = 99, kind = AudioRouteKind.BLUETOOTH_SCO, label = "BT"),
            )
            val routeElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - routeStartNs)
            assertFalse(switched)
            assertTrue(
                routeElapsedMs < 150L,
                "Route change callback must never block on disk I/O (took ${routeElapsedMs}ms)",
            )
            assertEquals(CaptureSessionState.INTERRUPTED, engine.snapshot.value.state)
            assertEquals(CaptureInterruptionReason.ROUTE_UNAVAILABLE, engine.snapshot.value.interruptionReason)
            engine.awaitPendingDiskWrites()
            assertEquals(2, engine.snapshot.value.sealedSegmentCount)
            assertTrue(writerThreads.isNotEmpty())
            assertTrue(
                writerThreads.all { it != callerThread },
                "Disk writes must execute off caller thread ($callerThread vs $writerThreads)",
            )
        } finally {
            engine.close()
        }
    }
}
