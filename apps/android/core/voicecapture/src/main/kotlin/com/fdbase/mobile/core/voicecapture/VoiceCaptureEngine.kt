package com.fdbase.mobile.core.voicecapture

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorCause
import com.fdbase.mobile.core.common.ErrorLocale
import com.fdbase.mobile.core.common.FdbLogger
import com.fdbase.mobile.core.common.HumanErrorPresenter
import com.fdbase.mobile.core.model.AudioRouteChangeEvent
import com.fdbase.mobile.core.model.CaptureChannelLayout
import com.fdbase.mobile.core.model.CaptureInterruptionReason
import com.fdbase.mobile.core.model.CaptureSessionInfo
import com.fdbase.mobile.core.model.CaptureSessionState
import com.fdbase.mobile.core.model.CaptureSourceType
import com.fdbase.mobile.core.model.MeetingPromotionOptions
import com.fdbase.mobile.core.model.PromotedMeetingInfo
import com.fdbase.mobile.core.model.VoiceCaptureErrorCode
import com.fdbase.mobile.core.network.CaptureSessionSyncClient
import com.fdbase.mobile.core.network.CreateCaptureSessionRequest
import com.fdbase.mobile.core.network.FinalizeCaptureSessionRequest
import com.fdbase.mobile.core.network.PromoteMeetingRequest
import com.fdbase.mobile.core.network.ServerEndpoint
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import java.io.File
import java.time.Instant
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

data class VoiceCaptureStartRequest(
    val endpoint: ServerEndpoint? = null,
    val spaceId: String? = null,
    val spaceSlug: String? = null,
    val deviceId: String,
    val title: String? = null,
    val hasMicrophonePermission: Boolean = true,
)

data class VoiceCaptureFinalizeOutcome(
    val localSessionId: String,
    val remoteSessionId: String?,
    val sealedSegments: Int,
    val sessionFingerprint: String,
    val uploadReport: SegmentUploadFlushReport?,
    val serverSession: CaptureSessionInfo?,
)

private data class DiskSealTask(
    val generation: Long,
    val writer: RollingSegmentWriter,
    val candidate: PendingRawSegment,
    val completion: CompletableDeferred<SealedAudioSegment?> = CompletableDeferred(),
    val latch: CountDownLatch = CountDownLatch(1),
)

private sealed interface DiskWriteOp {
    data class Seal(val task: DiskSealTask) : DiskWriteOp
    class Barrier(
        val completion: CompletableDeferred<Unit> = CompletableDeferred(),
        val latch: CountDownLatch = CountDownLatch(1),
    ) : DiskWriteOp
}

/**
 * Pure-native 6-layer anti-interference voice capture orchestrator (Stage 3B):
 *
 * - **Layer 1**: `CaptureSessionStateMachine` + `AudioFocus` + safe `AudioRecord` pre-validation
 *   before `FOREGROUND_SERVICE_MICROPHONE` startup (eliminating Android 14–16 FGS timing crashes)
 * - **Layer 2**: Phone call / `AUDIOFOCUS_LOSS_TRANSIENT` automatic segment seal + explicit focus
 *   re-acquisition on manual resume after permanent `AUDIOFOCUS_LOSS`
 * - **Layer 3**: `AudioRouteMonitor` hot-swap & real Bluetooth/USB/Wired communication routing
 * - **Layer 4**: Thread-safe hardware AEC/NS/AGC + pure-Kotlin `EnergyVad` + `env32:v1` fingerprint
 * - **Layer 5**: Off-thread single-lane `Dispatchers.IO` atomic WAV rolling writer (`fd.sync()`)
 *   + persistent offline queue with real VFS binary upload before segment registration & deletion
 * - **Layer 6**: Stage 3B `workspace-meetings` proxy sync + explicit `personal-*` promotion gate
 */
@OptIn(ExperimentalCoroutinesApi::class)
class VoiceCaptureEngine(
    private val storageRootDir: File,
    private val foregroundController: MicrophoneForegroundController,
    private val audioFocusController: AudioFocusController,
    private val audioRouteMonitor: AudioRouteMonitor,
    private val hardwareEffectsController: HardwareAudioEffectsController,
    private val audioInputSource: AudioInputSource,
    private val syncClient: CaptureSessionSyncClient,
    private val phoneCallObserver: PhoneCallStateObserver = NoOpPhoneCallStateObserver,
    private val storageSpaceProvider: StorageSpaceProvider = SystemStorageSpaceProvider,
    private val writerConfig: SegmentWriterConfig = SegmentWriterConfig(),
    private val vadConfig: VadConfig = VadConfig(),
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val sessionIdGenerator: () -> String = { "local-${UUID.randomUUID()}" },
    ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) {
    private val stateMachine = CaptureSessionStateMachine(clockMs = clockMs)
    private val vad = EnergyVad(config = vadConfig)
    private val captureIoLock = Any()
    private val captureGeneration = AtomicLong(0L)

    // Single-threaded ordered IO pipeline keeping WAV encoding & fd.sync() off the 20ms audio thread.
    private val diskWriteDispatcher: CoroutineDispatcher = ioDispatcher.limitedParallelism(1)
    private val diskWriteScope = CoroutineScope(SupervisorJob() + diskWriteDispatcher)
    private val diskWriteChannel = Channel<DiskWriteOp>(Channel.UNLIMITED)
    private val inFlightDiskWrites = ConcurrentHashMap.newKeySet<DiskSealTask>()

    val uploadQueue: PersistentSegmentUploadQueue = PersistentSegmentUploadQueue(
        queueDir = File(storageRootDir, "queue"),
        clockMs = clockMs,
    )

    val snapshot: StateFlow<CaptureSessionSnapshot> = stateMachine.snapshot
    val transitions: List<CaptureTransitionRecord>
        get() = stateMachine.transitions

    @Volatile
    private var activeWriter: RollingSegmentWriter? = null

    @Volatile
    private var activeGeneration: Long = 0L

    @Volatile
    private var activeEndpoint: ServerEndpoint? = null

    @Volatile
    private var activeSpaceId: String? = null

    @Volatile
    private var activeSpaceSlug: String? = null

    @Volatile
    private var activeDeviceId: String = "android-device"

    @Volatile
    private var activeTitle: String? = null

    @Volatile
    private var activeDevice: AudioInputDevice = AndroidAudioRouteMonitor.DEFAULT_BUILTIN_DEVICE

    @Volatile
    private var inPhoneCall: Boolean = false

    @Volatile
    private var hasAudioFocus: Boolean = false

    init {
        if (audioInputSource is AndroidAudioRecordInputSource && audioRouteMonitor is AndroidAudioRouteMonitor) {
            audioInputSource.bindAudioManagerIfUnset(audioRouteMonitor.platformAudioManager)
        }
        startDiskWriterLoop()
        val initialDevices = runCatching { audioRouteMonitor.availableInputDevices() }
            .getOrDefault(listOf(AndroidAudioRouteMonitor.DEFAULT_BUILTIN_DEVICE))
        val initialCurrent = runCatching { audioRouteMonitor.currentInputDevice() }
            .getOrDefault(AndroidAudioRouteMonitor.DEFAULT_BUILTIN_DEVICE)
        activeDevice = initialCurrent
        stateMachine.updateSnapshot { snap ->
            snap.copy(
                pendingUploadCount = uploadQueue.pendingCount(),
                permanentFailedUploadCount = uploadQueue.permanentFailedCount(),
                activeRoute = initialCurrent.kind,
                activeDeviceLabel = initialCurrent.label,
                availableInputDevices = initialDevices,
            )
        }
    }

    private fun startDiskWriterLoop() {
        diskWriteScope.launch {
            for (op in diskWriteChannel) {
                when (op) {
                    is DiskWriteOp.Barrier -> {
                        op.completion.complete(Unit)
                        op.latch.countDown()
                    }

                    is DiskWriteOp.Seal -> {
                        val task = op.task
                        var lowStorage = false
                        var writeFailed = false
                        var sealedResult: SealedAudioSegment? = null
                        try {
                            if (task.generation == captureGeneration.get() && !task.writer.isAborted) {
                                try {
                                    val sealed = task.writer.writeSealedSegmentToDisk(task.candidate)
                                    val accepted = synchronized(captureIoLock) {
                                        if (task.generation != captureGeneration.get() ||
                                            task.writer.isAborted ||
                                            activeWriter !== task.writer
                                        ) {
                                            false
                                        } else {
                                            onSegmentSealedLocked(sealed)
                                            true
                                        }
                                    }
                                    if (accepted) {
                                        sealedResult = sealed
                                    } else {
                                        // Session was aborted concurrently while writing -> discard newly created file
                                        runCatching { File(sealed.filePath).delete() }
                                    }
                                } catch (_: SegmentWriteAbortedException) {
                                    // Writer was aborted concurrently; any temp/final file was cleaned up before abort.
                                } catch (_: LowStorageException) {
                                    lowStorage = true
                                } catch (ex: Exception) {
                                    FdbLogger.e(TAG, "Off-thread segment write failed", ex)
                                    writeFailed = true
                                }

                                if (lowStorage && task.generation == captureGeneration.get() && !task.writer.isAborted) {
                                    handleLowStorage(task.generation)
                                } else if (writeFailed && task.generation == captureGeneration.get() && !task.writer.isAborted) {
                                    handleSegmentWriteError(task.generation)
                                }
                            }
                        } finally {
                            inFlightDiskWrites.remove(task)
                            task.completion.complete(sealedResult)
                            task.latch.countDown()
                        }
                    }
                }
            }
        }
    }

    suspend fun startCapture(request: VoiceCaptureStartRequest): Boolean {
        if (!request.hasMicrophonePermission) {
            stateMachine.transition(CaptureSessionState.ERROR, "permission_denied") {
                it.copy(errorCode = VoiceCaptureErrorCode.PERMISSION_DENIED)
            }
            return false
        }

        val current = stateMachine.currentState
        if (current != CaptureSessionState.IDLE && current != CaptureSessionState.ERROR) {
            return false
        }

        val localSessionId = sessionIdGenerator()
        val sessionDir = File(storageRootDir, "sessions/$localSessionId")
        val availableDevices = audioRouteMonitor.availableInputDevices()
        val initialDevice = if (activeDevice.id != 0 && availableDevices.any { it.id == activeDevice.id }) {
            activeDevice
        } else {
            audioRouteMonitor.currentInputDevice()
        }

        // Step 1: Acquire AudioFocus before touching hardware or starting FGS
        val focusGranted = audioFocusController.requestFocus(::onAudioFocusEvent)
        if (!focusGranted) {
            hasAudioFocus = false
            stateMachine.transition(CaptureSessionState.ERROR, "audio_focus_denied") {
                it.copy(errorCode = VoiceCaptureErrorCode.AUDIO_FOCUS_DENIED)
            }
            return false
        }
        hasAudioFocus = true

        // Step 2: Validate and start AudioRecord BEFORE startForegroundService() so Android 14–16
        // never sees a foreground service started and immediately cancelled on AudioRecord failure.
        val inputStarted = audioInputSource.start(
            sampleRateHz = writerConfig.sampleRateHz,
            preferredDevice = initialDevice,
            onPcmFrame = ::onPcmFrame,
        )
        if (!inputStarted) {
            hasAudioFocus = false
            audioFocusController.abandonFocus()
            stateMachine.transition(CaptureSessionState.ERROR, "audio_input_init_failed") {
                it.copy(errorCode = VoiceCaptureErrorCode.RECORDER_INIT_FAILED)
            }
            return false
        }

        // Step 3: AudioRecord is verified active -> now promote FOREGROUND_SERVICE_MICROPHONE
        val fgStarted = foregroundController.startForegroundCapture(
            ForegroundCaptureNotification(
                title = "正在录音",
                detail = "当前通道：${initialDevice.label}",
                pendingSegments = uploadQueue.pendingCount(),
            ),
        )
        if (!fgStarted) {
            audioInputSource.stop()
            hasAudioFocus = false
            audioFocusController.abandonFocus()
            stateMachine.transition(CaptureSessionState.ERROR, "foreground_service_failed") {
                it.copy(errorCode = VoiceCaptureErrorCode.RECORDER_INIT_FAILED)
            }
            return false
        }

        val gen = captureGeneration.incrementAndGet()
        val hwStatus = hardwareEffectsController.attach(audioInputSource.audioSessionId)
        val writer = RollingSegmentWriter(
            segmentsDir = sessionDir,
            sessionId = localSessionId,
            config = writerConfig,
            storageSpaceProvider = storageSpaceProvider,
        )

        synchronized(captureIoLock) {
            if (captureGeneration.get() != gen) {
                audioInputSource.stop()
                hardwareEffectsController.release()
                foregroundController.stopForegroundCapture()
                hasAudioFocus = false
                audioFocusController.abandonFocus()
                return false
            }
            activeWriter = writer
            activeGeneration = gen
            activeEndpoint = request.endpoint
            activeSpaceId = request.spaceId
            activeSpaceSlug = request.spaceSlug?.trim()?.takeIf { it.isNotEmpty() }
            activeDeviceId = request.deviceId
            activeTitle = request.title
            activeDevice = initialDevice
            vad.reset()
        }

        audioRouteMonitor.startMonitoring(::onRouteChanged)
        phoneCallObserver.startObserving(::onPhoneCallStateChanged)

        // Best-effort remote session registration (offline-first: capture starts even if offline).
        var remoteId: String? = null
        var resolvedSpaceSlug = request.spaceSlug?.trim()?.takeIf { it.isNotEmpty() }
        val endpoint = request.endpoint
        if (endpoint != null) {
            val createReq = CreateCaptureSessionRequest(
                spaceId = request.spaceId,
                spaceSlug = resolvedSpaceSlug,
                deviceId = request.deviceId,
                sourceType = CaptureSourceType.MOBILE_ANDROID,
                channelLayout = CaptureChannelLayout.MONO,
                startedAt = Instant.ofEpochMilli(clockMs()).toString(),
                title = request.title,
            )
            when (val res = syncClient.createCaptureSession(endpoint, createReq)) {
                is AppResult.Success -> {
                    remoteId = res.value.id
                    resolvedSpaceSlug = res.value.spaceSlug?.trim()?.takeIf { it.isNotEmpty() } ?: resolvedSpaceSlug
                    activeSpaceSlug = resolvedSpaceSlug
                }

                is AppResult.Failure -> {
                    FdbLogger.w(TAG, "Offline-first capture start: control plane unavailable, will sync later")
                }
            }
        }

        val startedAt = clockMs()
        val transitioned = synchronized(captureIoLock) {
            if (captureGeneration.get() != gen || activeWriter !== writer) {
                false
            } else {
                stateMachine.transition(CaptureSessionState.RECORDING, "capture_started") {
                    CaptureSessionSnapshot(
                        state = CaptureSessionState.RECORDING,
                        localSessionId = localSessionId,
                        remoteSessionId = remoteId,
                        sourceSpaceSlug = resolvedSpaceSlug,
                        startedAtMs = startedAt,
                        elapsedMs = 0L,
                        currentSeqNo = writer.currentSeqNo,
                        sealedSegmentCount = 0,
                        pendingUploadCount = uploadQueue.pendingCount(),
                        permanentFailedUploadCount = uploadQueue.permanentFailedCount(),
                        activeRoute = initialDevice.kind,
                        activeDeviceLabel = initialDevice.label,
                        availableInputDevices = availableDevices,
                        hardwareEffects = hwStatus,
                        errorCode = null,
                    )
                }
            }
        }
        if (!transitioned && captureGeneration.get() != gen) {
            audioInputSource.stop()
            hardwareEffectsController.release()
            audioRouteMonitor.stopMonitoring()
            phoneCallObserver.stopObserving()
            hasAudioFocus = false
            audioFocusController.abandonFocus()
            foregroundController.stopForegroundCapture()
        }
        return transitioned
    }

    /**
     * Feeds a PCM16 LE mono frame into Layer 4 (VAD) and Layer 5 (in-memory rolling buffer).
     *
     * Real-time audio thread invariant: NEVER performs WAV file writes or `fd.sync()` inline.
     * When a 30s–60s segment rolls, the raw PCM snapshot is immediately handed off to the
     * dedicated single-threaded `Dispatchers.IO` writer channel so `AudioRecord` ring buffers
     * never overrun.
     */
    fun onPcmFrame(pcm16Le: ByteArray): SealedAudioSegment? {
        if (stateMachine.currentState != CaptureSessionState.RECORDING) return null

        synchronized(captureIoLock) {
            if (stateMachine.currentState != CaptureSessionState.RECORDING) return null
            val writer = activeWriter ?: return null
            if (writer.isAborted) return null
            val gen = activeGeneration
            if (gen <= 0L || gen != captureGeneration.get()) return null

            val vadDecision = vad.analyzePcm16Le(pcm16Le)
            val rollCandidate = writer.takeRollCandidate(pcm16Le, isSpeechFrame = vadDecision.isSpeech)
            if (rollCandidate != null) {
                val task = DiskSealTask(
                    generation = gen,
                    writer = writer,
                    candidate = rollCandidate,
                )
                inFlightDiskWrites.add(task)
                val sent = diskWriteChannel.trySend(DiskWriteOp.Seal(task))
                if (sent.isFailure) {
                    inFlightDiskWrites.remove(task)
                    task.completion.complete(null)
                    task.latch.countDown()
                }
            }

            stateMachine.updateSnapshot { snap ->
                snap.copy(
                    elapsedMs = writer.totalElapsedMs,
                    currentSeqNo = writer.currentSeqNo,
                    isSpeechActive = vadDecision.isSpeech,
                    vadLevel = vadDecision.normalizedLevel,
                    pendingUploadCount = uploadQueue.pendingCount(),
                    permanentFailedUploadCount = uploadQueue.permanentFailedCount(),
                )
            }
        }
        return null
    }

    /**
     * Suspends until all currently queued off-thread WAV disk writes complete.
     */
    suspend fun awaitPendingDiskWrites() {
        val barrier = DiskWriteOp.Barrier()
        val sent = synchronized(captureIoLock) {
            if (inFlightDiskWrites.isEmpty()) {
                false
            } else {
                diskWriteChannel.trySend(barrier).isSuccess
            }
        }
        if (sent) {
            runCatching { barrier.completion.await() }
        }
        val pending = inFlightDiskWrites.toList()
        for (task in pending) {
            runCatching { task.completion.await() }
        }
    }

    /**
     * Non-blocking handoff of any currently buffered PCM segment to the FIFO off-thread IO
     * pipeline. Safe to call directly from Android main-thread AudioFocus, Telephony, or
     * AudioDeviceCallback listeners without risking ANR.
     */
    private fun enqueueCurrentSegmentSealAsync() {
        synchronized(captureIoLock) {
            val state = stateMachine.currentState
            if (state == CaptureSessionState.IDLE) return
            val writer = activeWriter ?: return
            if (writer.isAborted) return
            val gen = activeGeneration
            if (gen <= 0L || gen != captureGeneration.get()) return
            val candidate = writer.takeCurrentSegment() ?: return
            val task = DiskSealTask(
                generation = gen,
                writer = writer,
                candidate = candidate,
            )
            inFlightDiskWrites.add(task)
            val sent = diskWriteChannel.trySend(DiskWriteOp.Seal(task))
            if (sent.isFailure) {
                inFlightDiskWrites.remove(task)
                task.completion.complete(null)
                task.latch.countDown()
            }
        }
    }

    /**
     * Layer 2: Handles Android AudioFocus changes without losing any in-flight segment.
     */
    fun onAudioFocusEvent(event: AudioFocusEvent) {
        when (event) {
            AudioFocusEvent.LOSS_TRANSIENT -> {
                interruptCapture(
                    reason = CaptureInterruptionReason.AUDIOFOCUS_LOSS_TRANSIENT,
                    transitionReason = "audiofocus_loss_transient",
                )
            }

            AudioFocusEvent.LOSS_TRANSIENT_CAN_DUCK -> {
                FdbLogger.i(TAG, "AudioFocus transient duck received; maintaining uninterrupted capture")
            }

            AudioFocusEvent.LOSS -> {
                hasAudioFocus = false
                interruptCapture(
                    reason = CaptureInterruptionReason.AUDIOFOCUS_LOSS,
                    transitionReason = "audiofocus_loss",
                )
            }

            AudioFocusEvent.GAIN -> {
                hasAudioFocus = true
                if (!inPhoneCall && stateMachine.currentState == CaptureSessionState.INTERRUPTED) {
                    resumeAfterInterruption("audiofocus_gain")
                }
            }
        }
    }

    /**
     * Layer 2: Handles incoming/outgoing telephony interruptions without losing segments.
     */
    fun onPhoneCallStateChanged(inCall: Boolean) {
        inPhoneCall = inCall
        if (inCall) {
            interruptCapture(
                reason = CaptureInterruptionReason.PHONE_CALL,
                transitionReason = "phone_call_started",
            )
        } else if (stateMachine.currentState == CaptureSessionState.INTERRUPTED) {
            resumeAfterInterruption("phone_call_ended")
        }
    }

    /**
     * Refreshes the list of currently connected audio input devices into UI snapshot.
     */
    fun refreshAvailableInputDevices(): List<AudioInputDevice> {
        val devices = audioRouteMonitor.availableInputDevices()
        stateMachine.updateSnapshot { it.copy(availableInputDevices = devices) }
        return devices
    }

    /**
     * User-initiated or system-triggered input device route switch.
     */
    fun selectInputDevice(device: AudioInputDevice): Boolean = onRouteChanged(device)

    /**
     * Layer 3: Handles Bluetooth SCO/BLE/Wired/USB microphone hot-swap without dropping segments.
     */
    fun onRouteChanged(newDevice: AudioInputDevice): Boolean {
        val availableDevices = audioRouteMonitor.availableInputDevices()
        val currentState = stateMachine.currentState
        if (currentState != CaptureSessionState.RECORDING) {
            activeDevice = newDevice
            stateMachine.updateSnapshot {
                it.copy(
                    activeRoute = newDevice.kind,
                    activeDeviceLabel = newDevice.label,
                    availableInputDevices = availableDevices,
                )
            }
            return false
        }

        val previous = activeDevice
        if (previous.kind == newDevice.kind && previous.id == newDevice.id) {
            stateMachine.updateSnapshot { it.copy(availableInputDevices = availableDevices) }
            return false
        }

        val seqAtChange = activeWriter?.currentSeqNo ?: stateMachine.snapshot.value.currentSeqNo
        val routeEvent = AudioRouteChangeEvent(
            fromRoute = previous.kind,
            toRoute = newDevice.kind,
            deviceLabel = newDevice.label,
            timestampMs = clockMs(),
            segmentSeqNo = seqAtChange,
        )

        if (!stateMachine.transition(CaptureSessionState.RECONNECTING, "route_hot_swap_begin") { snap ->
                snap.copy(
                    activeRoute = newDevice.kind,
                    activeDeviceLabel = newDevice.label,
                    availableInputDevices = availableDevices,
                    routeHistory = snap.routeHistory + routeEvent,
                )
            }
        ) {
            return false
        }

        activeDevice = newDevice
        hardwareEffectsController.release()
        val rebound = audioInputSource.rebind(newDevice)
        if (!rebound) {
            enqueueCurrentSegmentSealAsync()
            stateMachine.transition(CaptureSessionState.INTERRUPTED, "route_rebind_failed") {
                it.copy(
                    interruptionReason = CaptureInterruptionReason.ROUTE_UNAVAILABLE,
                    currentSeqNo = activeWriter?.currentSeqNo ?: it.currentSeqNo,
                )
            }
            return false
        }

        val hwStatus = hardwareEffectsController.attach(audioInputSource.audioSessionId)
        foregroundController.updateNotification(
            ForegroundCaptureNotification(
                title = "正在录音",
                detail = "当前通道：${newDevice.label}",
                pendingSegments = uploadQueue.pendingCount(),
            ),
        )
        return stateMachine.transition(CaptureSessionState.RECORDING, "route_hot_swap_complete") {
            it.copy(hardwareEffects = hwStatus, errorCode = null)
        }
    }

    /**
     * Manually resumes an interrupted capture session (e.g., after permanent focus loss),
     * explicitly re-requesting Android AudioFocus when focus was previously lost.
     */
    fun resumeFromInterruption(): Boolean {
        if (stateMachine.currentState != CaptureSessionState.INTERRUPTED) return false
        return resumeAfterInterruption("manual_resume")
    }

    /**
     * Layer 5 & 6: Flushes due offline segments to the FDBase VFS + control plane, lazily creating
     * the remote capture session if recording began offline.
     */
    suspend fun flushPendingUploads(
        endpoint: ServerEndpoint? = activeEndpoint,
        forceAll: Boolean = false,
    ): SegmentUploadFlushReport {
        awaitPendingDiskWrites()
        val target = endpoint ?: return SegmentUploadFlushReport(
            uploadedCount = 0,
            deduplicatedCount = 0,
            failedCount = 0,
            remainingCount = uploadQueue.pendingCount(),
            permanentFailedCount = uploadQueue.permanentFailedCount(),
        )
        ensureRemoteSessionRegistered(target)
        val fallbackSpace = activeSpaceSlug ?: stateMachine.snapshot.value.sourceSpaceSlug
        val report = uploadQueue.flushDue(
            endpoint = target,
            syncClient = syncClient,
            forceAll = forceAll,
            defaultSpaceSlug = fallbackSpace,
        )
        stateMachine.updateSnapshot {
            it.copy(
                pendingUploadCount = report.remainingCount,
                permanentFailedUploadCount = uploadQueue.permanentFailedCount(),
            )
        }
        return report
    }

    /**
     * Resets permanently failed segments (whose local WAV原件 were preserved) back to PENDING
     * and immediately triggers a flush attempt.
     */
    suspend fun retryPermanentFailedUploads(
        endpoint: ServerEndpoint? = activeEndpoint,
    ): SegmentUploadFlushReport {
        uploadQueue.retryPermanentFailures()
        stateMachine.updateSnapshot {
            it.copy(
                pendingUploadCount = uploadQueue.pendingCount(),
                permanentFailedUploadCount = uploadQueue.permanentFailedCount(),
            )
        }
        return flushPendingUploads(endpoint = endpoint, forceAll = true)
    }

    /**
     * Layer 6: Drains off-thread disk writes, seals final audio segment, flushes pending segments
     * through Space VFS + `workspace-meetings`, calls finalize, and cleans up all session state.
     */
    suspend fun finalizeCapture(
        endpoint: ServerEndpoint? = activeEndpoint,
        title: String? = activeTitle,
        consentAck: Boolean = false,
    ): VoiceCaptureFinalizeOutcome {
        val snap = stateMachine.snapshot.value
        val localSessionId = snap.localSessionId ?: "unknown"
        val resolvedSpaceSlug = activeSpaceSlug ?: snap.sourceSpaceSlug
        stateMachine.transition(CaptureSessionState.FINALIZING, "finalize_requested")

        audioInputSource.stop()
        hardwareEffectsController.release()
        audioRouteMonitor.stopMonitoring()
        phoneCallObserver.stopObserving()
        hasAudioFocus = false
        audioFocusController.abandonFocus()

        awaitPendingDiskWrites()
        sealAndEnqueueSafely()

        val writer = activeWriter
        val sessionFingerprint = writer?.computeSessionFingerprint() ?: AudioFingerprint.ALL_ZERO_ENV32_V1
        val totalDurationMs = writer?.totalElapsedMs ?: snap.elapsedMs
        val sealedCount = stateMachine.snapshot.value.sealedSegmentCount

        var flushReport: SegmentUploadFlushReport? = null
        var serverSession: CaptureSessionInfo? = null
        var remoteSessionId = stateMachine.snapshot.value.remoteSessionId

        if (endpoint != null) {
            remoteSessionId = ensureRemoteSessionRegistered(endpoint) ?: remoteSessionId
            val effectiveSpace = activeSpaceSlug ?: resolvedSpaceSlug
            flushReport = uploadQueue.flushDue(
                endpoint = endpoint,
                syncClient = syncClient,
                forceAll = true,
                defaultSpaceSlug = effectiveSpace,
            )
            if (!remoteSessionId.isNullOrBlank()) {
                val finalizeReq = FinalizeCaptureSessionRequest(
                    endedAt = Instant.ofEpochMilli(clockMs()).toString(),
                    audioFingerprint = sessionFingerprint,
                    totalSegments = sealedCount,
                    totalDurationMs = totalDurationMs,
                    title = title,
                    consentAck = consentAck,
                    autoTranscribe = true,
                )
                when (val res = syncClient.finalizeCaptureSession(endpoint, remoteSessionId, finalizeReq)) {
                    is AppResult.Success -> serverSession = res.value
                    is AppResult.Failure -> {
                        FdbLogger.w(TAG, "Finalize remote call failed; local segments preserved in queue")
                    }
                }
            }
        }

        foregroundController.stopForegroundCapture()
        synchronized(captureIoLock) {
            activeWriter = null
            activeGeneration = 0L
            activeEndpoint = null
            activeSpaceId = null
            activeSpaceSlug = null
            activeTitle = null
            inPhoneCall = false
            hasAudioFocus = false
            vad.reset()
        }

        stateMachine.transition(CaptureSessionState.IDLE, "finalize_complete") { current ->
            current.copy(
                localSessionId = null,
                remoteSessionId = null,
                startedAtMs = null,
                meetingId = serverSession?.meetingId ?: current.meetingId,
                pendingUploadCount = uploadQueue.pendingCount(),
                permanentFailedUploadCount = uploadQueue.permanentFailedCount(),
                isSpeechActive = false,
                vadLevel = 0f,
                interruptionReason = null,
                lastFingerprint = sessionFingerprint,
            )
        }

        return VoiceCaptureFinalizeOutcome(
            localSessionId = localSessionId,
            remoteSessionId = remoteSessionId,
            sealedSegments = sealedCount,
            sessionFingerprint = sessionFingerprint,
            uploadReport = flushReport,
            serverSession = serverSession,
        )
    }

    /**
     * Layer 6 explicit `personal-*` promotion gate
     * (`POST /api/v1/ext/routes/workspace-meetings/meetings/{id}/promote`).
     */
    suspend fun promoteMeetingExplicitly(
        endpoint: ServerEndpoint,
        meetingId: String,
        options: MeetingPromotionOptions,
        userConfirmed: Boolean,
    ): AppResult<PromotedMeetingInfo> {
        if (!userConfirmed) {
            return AppResult.Failure(
                HumanErrorPresenter.present(
                    ErrorCause.Unexpected(IllegalStateException("Explicit confirmation required")),
                    ErrorLocale.ZH,
                ),
            )
        }
        val hasTarget = !options.targetSpaceId.isNullOrBlank() || !options.targetSpaceSlug.isNullOrBlank()
        if (meetingId.isBlank() || !hasTarget) {
            return AppResult.Failure(
                HumanErrorPresenter.present(
                    ErrorCause.Unexpected(IllegalArgumentException("Target space is required for promotion")),
                    ErrorLocale.ZH,
                ),
            )
        }

        val req = PromoteMeetingRequest(
            targetSpaceId = options.targetSpaceId?.trim()?.takeIf { it.isNotEmpty() },
            targetSpaceSlug = options.targetSpaceSlug?.trim()?.takeIf { it.isNotEmpty() },
            stripRawAudio = options.stripRawAudio,
            redactSpeakers = options.redactSpeakers,
            includeVoiceprintMatches = options.includeVoiceprintMatches,
            note = options.note?.trim()?.takeIf { it.isNotEmpty() },
        )
        val idempotencyKey = "promote-${meetingId}-${options.targetSpaceSlug ?: options.targetSpaceId}"
        return syncClient.promoteMeeting(
            endpoint = endpoint,
            meetingId = meetingId,
            request = req,
            idempotencyKey = idempotencyKey,
        )
    }

    private fun interruptCapture(
        reason: CaptureInterruptionReason,
        transitionReason: String,
    ) {
        val state = stateMachine.currentState
        if (state != CaptureSessionState.RECORDING && state != CaptureSessionState.RECONNECTING) {
            return
        }

        audioInputSource.stop()
        hardwareEffectsController.release()
        // Enqueue current buffered segment onto the FIFO off-thread IO pipeline without blocking
        // the caller (Android AudioFocus / TelephonyCallback run on the main thread).
        enqueueCurrentSegmentSealAsync()

        foregroundController.updateNotification(
            ForegroundCaptureNotification(
                title = "录音已暂停",
                detail = "已安全封存当前片段，等待恢复",
                isInterrupted = true,
                pendingSegments = uploadQueue.pendingCount(),
            ),
        )

        stateMachine.transition(CaptureSessionState.INTERRUPTED, transitionReason) { snap ->
            snap.copy(
                interruptionCount = snap.interruptionCount + 1,
                interruptionReason = reason,
                isSpeechActive = false,
                vadLevel = 0f,
                pendingUploadCount = uploadQueue.pendingCount(),
                permanentFailedUploadCount = uploadQueue.permanentFailedCount(),
                currentSeqNo = activeWriter?.currentSeqNo ?: snap.currentSeqNo,
            )
        }
    }

    private fun resumeAfterInterruption(transitionReason: String): Boolean {
        val previousReason = stateMachine.snapshot.value.interruptionReason
        if (!stateMachine.transition(CaptureSessionState.RECONNECTING, "${transitionReason}_reconnecting")) {
            return false
        }

        // Explicitly re-acquire Android AudioFocus after permanent AUDIOFOCUS_LOSS (or when focus is not held)
        if (!hasAudioFocus || previousReason == CaptureInterruptionReason.AUDIOFOCUS_LOSS) {
            val focusReacquired = audioFocusController.requestFocus(::onAudioFocusEvent)
            if (!focusReacquired) {
                hasAudioFocus = false
                stateMachine.transition(CaptureSessionState.INTERRUPTED, "${transitionReason}_focus_denied") { snap ->
                    snap.copy(
                        interruptionReason = previousReason ?: CaptureInterruptionReason.AUDIOFOCUS_LOSS,
                        errorCode = VoiceCaptureErrorCode.AUDIO_FOCUS_DENIED,
                    )
                }
                return false
            }
            hasAudioFocus = true
        }

        val device = audioRouteMonitor.currentInputDevice()
        val availableDevices = audioRouteMonitor.availableInputDevices()
        activeDevice = device
        val restarted = audioInputSource.start(
            sampleRateHz = writerConfig.sampleRateHz,
            preferredDevice = device,
            onPcmFrame = ::onPcmFrame,
        )
        if (!restarted) {
            stateMachine.transition(CaptureSessionState.INTERRUPTED, "${transitionReason}_restart_failed")
            return false
        }

        val hwStatus = hardwareEffectsController.attach(audioInputSource.audioSessionId)
        foregroundController.updateNotification(
            ForegroundCaptureNotification(
                title = "正在录音",
                detail = "当前通道：${device.label}",
                isInterrupted = false,
                pendingSegments = uploadQueue.pendingCount(),
            ),
        )

        return stateMachine.transition(CaptureSessionState.RECORDING, "${transitionReason}_resumed") { snap ->
            snap.copy(
                activeRoute = device.kind,
                activeDeviceLabel = device.label,
                availableInputDevices = availableDevices,
                hardwareEffects = hwStatus,
                interruptionReason = null,
                errorCode = null,
                currentSeqNo = activeWriter?.currentSeqNo ?: snap.currentSeqNo,
            )
        }
    }

    private fun sealAndEnqueueSafely(): SealedAudioSegment? = synchronized(captureIoLock) {
        val state = stateMachine.currentState
        if (state == CaptureSessionState.IDLE) return null
        val writer = activeWriter ?: return null
        val sealed = runCatching { writer.sealCurrentSegment() }.getOrElse { ex ->
            FdbLogger.w(TAG, "Failed to seal buffered audio segment", ex)
            null
        }
        if (sealed != null) {
            onSegmentSealedLocked(sealed)
        }
        sealed
    }

    private fun onSegmentSealedLocked(segment: SealedAudioSegment) {
        val snap = stateMachine.snapshot.value
        val remoteId = snap.remoteSessionId
        val spaceSlug = activeSpaceSlug ?: snap.sourceSpaceSlug
        uploadQueue.enqueue(segment, remoteSessionId = remoteId, spaceSlug = spaceSlug)
        stateMachine.updateSnapshot { current ->
            current.copy(
                sealedSegmentCount = current.sealedSegmentCount + 1,
                currentSeqNo = activeWriter?.currentSeqNo ?: (segment.seqNo + 1),
                pendingUploadCount = uploadQueue.pendingCount(),
                permanentFailedUploadCount = uploadQueue.permanentFailedCount(),
                lastFingerprint = segment.audioFingerprint,
            )
        }
    }

    private fun handleLowStorage(expectedGeneration: Long) {
        if (captureGeneration.get() != expectedGeneration) return
        audioInputSource.stop()
        hardwareEffectsController.release()
        foregroundController.stopForegroundCapture()
        hasAudioFocus = false
        audioFocusController.abandonFocus()
        synchronized(captureIoLock) {
            if (captureGeneration.get() != expectedGeneration) return
            stateMachine.transition(CaptureSessionState.ERROR, "low_storage") {
                it.copy(
                    errorCode = VoiceCaptureErrorCode.LOW_STORAGE,
                    isSpeechActive = false,
                    vadLevel = 0f,
                )
            }
        }
    }

    private fun handleSegmentWriteError(expectedGeneration: Long) {
        if (captureGeneration.get() != expectedGeneration) return
        audioInputSource.stop()
        hardwareEffectsController.release()
        foregroundController.stopForegroundCapture()
        hasAudioFocus = false
        audioFocusController.abandonFocus()
        synchronized(captureIoLock) {
            if (captureGeneration.get() != expectedGeneration) return
            stateMachine.transition(CaptureSessionState.ERROR, "segment_write_failed") {
                it.copy(
                    errorCode = VoiceCaptureErrorCode.SEGMENT_WRITE_FAILED,
                    isSpeechActive = false,
                    vadLevel = 0f,
                )
            }
        }
    }

    private suspend fun ensureRemoteSessionRegistered(endpoint: ServerEndpoint): String? {
        val snap = stateMachine.snapshot.value
        val existing = snap.remoteSessionId
        if (!existing.isNullOrBlank()) return existing
        val localId = snap.localSessionId ?: return null

        val createReq = CreateCaptureSessionRequest(
            spaceId = activeSpaceId,
            spaceSlug = activeSpaceSlug ?: snap.sourceSpaceSlug,
            deviceId = activeDeviceId,
            sourceType = CaptureSourceType.MOBILE_ANDROID,
            channelLayout = CaptureChannelLayout.MONO,
            startedAt = snap.startedAtMs?.let { Instant.ofEpochMilli(it).toString() },
            title = activeTitle,
        )
        return when (val res = syncClient.createCaptureSession(endpoint, createReq)) {
            is AppResult.Success -> {
                val createdId = res.value.id
                val resolvedSpace = res.value.spaceSlug?.trim()?.takeIf { it.isNotEmpty() }
                    ?: activeSpaceSlug
                    ?: snap.sourceSpaceSlug
                activeSpaceSlug = resolvedSpace
                uploadQueue.bindRemoteSessionId(localId, createdId, spaceSlug = resolvedSpace)
                stateMachine.updateSnapshot {
                    it.copy(
                        remoteSessionId = createdId,
                        sourceSpaceSlug = resolvedSpace ?: it.sourceSpaceSlug,
                    )
                }
                createdId
            }

            is AppResult.Failure -> null
        }
    }

    /**
     * Immediately aborts any active recording without sealing or uploading tail audio,
     * atomically fencing new PCM frames and draining all in-flight off-thread disk writers
     * before returning so subsequent directory purges can never race with delayed WAV writes.
     */
    fun abortCapture(reason: String = "aborted") {
        val drainBarrier = DiskWriteOp.Barrier()
        val barrierSent: Boolean
        synchronized(captureIoLock) {
            captureGeneration.incrementAndGet()
            activeGeneration = 0L
            activeWriter?.markAborted()
            activeWriter = null
            activeEndpoint = null
            activeSpaceId = null
            activeSpaceSlug = null
            activeTitle = null
            inPhoneCall = false
            hasAudioFocus = false
            vad.reset()
            stateMachine.forceResetToIdle(reason)
            barrierSent = diskWriteChannel.trySend(drainBarrier).isSuccess
        }
        // Stop audio input and drain the FIFO IO writer pipeline OUTSIDE captureIoLock
        // so any in-flight writer task cannot deadlock waiting for captureIoLock.
        audioInputSource.stop()
        if (barrierSent) {
            runCatching {
                drainBarrier.latch.await(DISK_WRITE_DRAIN_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            }
        }
        val remaining = inFlightDiskWrites.toList()
        for (task in remaining) {
            runCatching { task.latch.await(DISK_WRITE_DRAIN_TIMEOUT_MS, TimeUnit.MILLISECONDS) }
        }
        hardwareEffectsController.release()
        audioRouteMonitor.stopMonitoring()
        phoneCallObserver.stopObserving()
        audioFocusController.abandonFocus()
        foregroundController.stopForegroundCapture()
    }

    /**
     * Aborts any active recording first (fencing new frames, stopping the mic, and draining IO writers
     * before touching disk) and then physically wipes the offline upload queue and all local WAV files
     * under `captureIoLock`.
     */
    fun abortAndPurgeStorage(reason: String = "logout_purge") {
        abortCapture(reason)
        synchronized(captureIoLock) {
            activeGeneration = 0L
            activeWriter?.markAborted()
            activeWriter = null
            stateMachine.forceResetToIdle(reason)
            uploadQueue.clearAllAndDeleteFiles()
            runCatching {
                if (storageRootDir.exists()) {
                    storageRootDir.deleteRecursively()
                }
            }
        }
    }

    /**
     * Releases the background disk-writer coroutine pipeline after aborting and draining
     * any active capture session. Safe to invoke multiple times.
     */
    fun close() {
        abortCapture(reason = "engine_closed")
        diskWriteChannel.close()
        diskWriteScope.cancel()
    }

    internal fun pendingDiskWriteCountForTest(): Int = inFlightDiskWrites.size

    companion object {
        private const val TAG = "VoiceCaptureEngine"
        private const val DISK_WRITE_DRAIN_TIMEOUT_MS = 15_000L
        private val SAFE_SERVER_ID_CHARS = Regex("[^A-Za-z0-9_-]")

        /**
         * Resolves a physically isolated per-server voice capture root directory under `baseDir`.
         */
        fun serverStorageDir(baseDir: File, serverId: String): File {
            val cleaned = serverId.trim().replace(SAFE_SERVER_ID_CHARS, "_")
            val folder = if (cleaned.isEmpty()) "default" else cleaned
            return File(baseDir, folder)
        }
    }
}
